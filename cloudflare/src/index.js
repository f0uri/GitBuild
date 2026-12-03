/**
 * GitBuild Cloudflare Worker
 *
 * Activation:
 *   POST /activate
 *   POST /verify
 *
 * GitHub Device Flow is performed by the Android native app; the access token
 * is sent once to this Worker over TLS and encrypted before storage:
 *   POST /github/connect
 *   GET  /github/status
 *   POST /github/disconnect
 *   GET  /github/repos
 *   GET  /github/repos/check?name=...
 *   GET  /github/files?repo=...
 *   GET  /github/file?repo=...&path=...
 *   POST /github/file         { repo, path, content: base64, message }
 *   POST /github/build        { repoName, private, zipBase64 }
 *   POST /github/rebuild      { repoName, zipBase64? }
 *   POST /github/autofix      { repoName }
 *   GET  /github/build-status?repo=...
 *   GET  /github/artifact?repo=...&runId=...
 *   GET  /github/source?repo=...   (source.zip خام لإعادة حقن الأيقونة)
 */

import { strFromU8, unzipSync } from "fflate";

const enc = new TextEncoder();
const dec = new TextDecoder();
const GH_API = "https://api.github.com";
const MAX_SOURCE_BYTES = 15 * 1024 * 1024;
const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_REFRESH_AFTER_SECONDS = 60 * 60;
const MAX_REPO_TEXT_FILE_BYTES = 1024 * 1024;
const MAX_REPO_UPLOAD_BYTES = 15 * 1024 * 1024;
const MAX_REPO_FILE_LIST = 3000;
const MAX_REPO_ZIP_FILES = 500;
const MAX_REPO_ZIP_ENTRIES = 600;
const MAX_REPO_ZIP_UNCOMPRESSED_BYTES = 30 * 1024 * 1024;
const MAX_REPO_ZIP_GIT_BLOBS = 40;
const MAX_REPO_GIT_TREE_REQUEST_BYTES = 20 * 1024 * 1024;
const MAX_REPO_GIT_INLINE_FILE_BYTES = 512 * 1024;
const MAX_JOB_LOG_ARCHIVE_BYTES = 16 * 1024 * 1024;
const MAX_STEP_LOG_BYTES = 4 * 1024 * 1024;
const MAX_FAILURE_LOG_LINES = 50;
const MAX_FAILURE_LOG_CHARS = 12000;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
  "Access-Control-Expose-Headers": "Content-Disposition,Content-Length,X-GitBuild-Token,X-GitBuild-Token-Expires",
  "Vary": "Origin",
};

const ANDROID_WORKFLOW = `name: GitBuild Android APK
on:
  workflow_dispatch:
permissions:
  contents: read
  actions: read
jobs:
  build:
    name: Build Android APK
    runs-on: ubuntu-latest
    steps:
      - name: Checkout uploaded project
        uses: actions/checkout@v4
      - name: Set up Java 17
        uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '17'
      - name: Set up Android SDK
        uses: android-actions/setup-android@v3
      - name: Set up Gradle
        uses: gradle/actions/setup-gradle@v4
        with:
          gradle-version: '8.7'
      - name: Build Android project from repository or ZIP
        shell: bash
        run: |
          set -o pipefail
          ROOT=""
          if [ -f "$GITHUB_WORKSPACE/gradlew" ] || [ -f "$GITHUB_WORKSPACE/settings.gradle" ] || [ -f "$GITHUB_WORKSPACE/settings.gradle.kts" ] || [ -f "$GITHUB_WORKSPACE/build.gradle" ] || [ -f "$GITHUB_WORKSPACE/build.gradle.kts" ]; then
            ROOT="$GITHUB_WORKSPACE"
          else
            while IFS= read -r file; do
              ROOT="$(dirname "$file")"
              break
            done < <(find "$GITHUB_WORKSPACE" -maxdepth 8 -type f -name gradlew -print)
            if [ -z "$ROOT" ]; then
              while IFS= read -r file; do
                ROOT="$(dirname "$file")"
                break
              done < <(find "$GITHUB_WORKSPACE" -maxdepth 8 -type f \\( -name settings.gradle -o -name settings.gradle.kts \\) -print)
            fi
            if [ -z "$ROOT" ] && [ -f "$GITHUB_WORKSPACE/source.zip" ]; then
              EXTRACTED_ROOT="$RUNNER_TEMP/gitbuild-source"
              mkdir -p "$EXTRACTED_ROOT"
              unzip -q "$GITHUB_WORKSPACE/source.zip" -d "$EXTRACTED_ROOT"
              while IFS= read -r -d '' file; do
                relative="$(realpath --relative-to="$GITHUB_WORKSPACE" "$file")"
                case "$relative" in
                  source.zip|.github/workflows/android.yml|.git/*) continue ;;
                esac
                mkdir -p "$EXTRACTED_ROOT/$(dirname "$relative")"
                cp -- "$file" "$EXTRACTED_ROOT/$relative"
              done < <(find "$GITHUB_WORKSPACE" -path "$GITHUB_WORKSPACE/.git" -prune -o -type f -print0)
              while IFS= read -r file; do
                ROOT="$(dirname "$file")"
                break
              done < <(find "$EXTRACTED_ROOT" -maxdepth 8 -type f -name gradlew -print)
              if [ -z "$ROOT" ]; then
                while IFS= read -r file; do
                  ROOT="$(dirname "$file")"
                  break
                done < <(find "$EXTRACTED_ROOT" -maxdepth 8 -type f \\( -name settings.gradle -o -name settings.gradle.kts \\) -print)
              fi
            fi
          fi
          if [ -z "$ROOT" ]; then
            echo "لم نجد ملفات مشروع أندرويد في هذا المستودع. أعد رفع ملف ZIP لإنشاء المشروع."
            echo "No Android project files were found in the repository or in source.zip. Upload the project ZIP again."
            exit 1
          fi
          echo "Building project in $ROOT"

          # local.properties: use the Android SDK that is installed on the runner.
          SDK_PATH="$ANDROID_SDK_ROOT"
          if [ -z "$SDK_PATH" ]; then SDK_PATH="$ANDROID_HOME"; fi
          if [ -n "$SDK_PATH" ]; then
            if ! grep -q "^sdk.dir=" "$ROOT/local.properties" 2>/dev/null; then
              printf 'sdk.dir=%s\n' "$SDK_PATH" >> "$ROOT/local.properties"
              echo "Prepared local.properties with sdk.dir=$SDK_PATH"
            fi
          fi

          # Windows line endings break ./gradlew on Linux runners.
          for gradle_file in "$ROOT/gradlew" "$ROOT/gradlew.bat" "$ROOT/settings.gradle" "$ROOT/settings.gradle.kts"; do
            if [ -f "$gradle_file" ] && grep -q $'\\r' "$gradle_file"; then
              sed -i 's/\\r$//' "$gradle_file" || true
              echo "Normalized CRLF line endings in $gradle_file"
            fi
          done

          if [ -f "$ROOT/gradlew" ]; then
            chmod +x "$ROOT/gradlew"
            if (cd "$ROOT" && ./gradlew assembleDebug --no-daemon --stacktrace); then
              echo "gradlew build succeeded"
            else
              echo "gradlew failed — retrying with the installed Gradle distribution"
              gradle --version || true
              if ! (cd "$ROOT" && gradle assembleDebug --no-daemon --stacktrace); then
                echo "Build failed with gradlew and with the installed Gradle distribution."
                exit 1
              fi
            fi
          else
            if ! (cd "$ROOT" && gradle assembleDebug --no-daemon --stacktrace); then
              echo "Build failed with the installed Gradle distribution."
              exit 1
            fi
          fi

          # APKs are not always debug-only and not always one level deep.
          APK="$(find "$ROOT" -type f -path '*/build/outputs/apk/*/*.apk' -print | sort | head -n 1)"
          if [ -z "$APK" ]; then
            APK="$(find "$ROOT" -type f -path '*/build/outputs/apk/*/*/*.apk' -print | sort | head -n 1)"
          fi
          if [ -z "$APK" ]; then
            echo "اكتمل Gradle دون إنتاج APK. تأكد أن موديول التطبيق ينتج APK ضمن build/outputs/apk."
            echo "Gradle finished without producing an APK under **/build/outputs/apk/."
            exit 1
          fi
          echo "Found APK: $APK"
          mkdir -p output
          cp "$APK" output/app-debug.apk
          ls -lh output/app-debug.apk
      - name: Save APK artifact
        uses: actions/upload-artifact@v4
        with:
          name: GitBuild-apk
          path: output/app-debug.apk
          if-no-files-found: error
          retention-days: 30
`;

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS,
      ...extraHeaders,
    },
  });
}

function b64(bytes) {
  let out = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(out);
}

function b64url(bytes) {
  return b64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value) {
  const normalized = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - normalized.length % 4) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function b64urlJson(value) {
  return b64url(enc.encode(JSON.stringify(value)));
}

async function hmac(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, enc.encode(value));
  return b64url(new Uint8Array(signature));
}

async function signJwt(payload, secret) {
  const header = b64urlJson({ alg: "HS256", typ: "JWT" });
  const body = b64urlJson(payload);
  const input = `${header}.${body}`;
  return `${input}.${await hmac(secret, input)}`;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let result = 0;
  for (let i = 0; i < a.length; i++) result |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return result === 0;
}

async function verifyJwt(token, secret) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) return null;
  const [headerPart, bodyPart, signature] = parts;
  const expected = await hmac(secret, `${headerPart}.${bodyPart}`);
  if (!constantTimeEqual(signature, expected)) return null;

  let header;
  let payload;
  try {
    header = JSON.parse(dec.decode(fromB64url(headerPart)));
    payload = JSON.parse(dec.decode(fromB64url(bodyPart)));
  } catch {
    return null;
  }
  if (header.alg !== "HS256" || header.typ !== "JWT") return null;
  const now = Math.floor(Date.now() / 1000);
  if (!Number.isInteger(payload.exp) || payload.exp <= now) return null;
  if (!payload.sub || !payload.cid || !["owner", "user"].includes(payload.role)) return null;
  return payload;
}

function normalizeCode(value) {
  return String(value || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

function validDeviceId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,128}$/.test(value);
}

async function codeId(env, code) {
  return hmac(env.CODE_PEPPER, normalizeCode(code));
}

async function storageId(env, value) {
  return hmac(env.CODE_PEPPER, value);
}

function requireCoreConfig(env) {
  return env.KV && env.JWT_SECRET && env.CODE_PEPPER && env.TOKEN_ENCRYPTION_KEY;
}

async function rateLimit(env, key, limit = 20) {
  const minute = Math.floor(Date.now() / 60000);
  const bucket = `rl:${await storageId(env, key)}:${minute}`;
  const count = Number.parseInt((await env.KV.get(bucket)) || "0", 10);
  if (count >= limit) return false;
  await env.KV.put(bucket, String(count + 1), { expirationTtl: 120 });
  return true;
}

async function encryptString(env, plaintext) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(env.TOKEN_ENCRYPTION_KEY));
  const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext));
  return `${b64url(iv)}.${b64url(new Uint8Array(encrypted))}`;
}

async function decryptString(env, packed) {
  const [ivPart, dataPart] = String(packed || "").split(".");
  if (!ivPart || !dataPart) throw new Error("Invalid encrypted value");
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(env.TOKEN_ENCRYPTION_KEY));
  const key = await crypto.subtle.importKey("raw", digest, { name: "AES-GCM" }, false, ["decrypt"]);
  const plaintext = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromB64url(ivPart) },
    key,
    fromB64url(dataPart)
  );
  return dec.decode(plaintext);
}

async function jsonBody(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

async function authenticate(request, env) {
  if (!requireCoreConfig(env)) return { error: "الخادم غير مهيأ بعد" };
  const authorization = request.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const payload = await verifyJwt(token, env.JWT_SECRET);
  if (!payload) return { error: "انتهت جلسة التفعيل — أعد إدخال كود التفعيل", status: 401, code: "session_invalid" };

  const [record, binding] = await Promise.all([
    env.KV.get(`code:${payload.cid}`, "json"),
    env.KV.get(`bind:${payload.cid}`, "json"),
  ]);
  if (!record || record.disabled || record.role !== payload.role
      || !binding || binding.deviceId !== payload.sub || binding.role !== payload.role
      || binding.blocked === true || binding.disabled === true) {
    return { error: "تم إلغاء هذا التفعيل", status: 401, code: "session_invalid" };
  }
  if (payload.role === "user") {
    const activeUserCodeId = await env.KV.get("user-code:active");
    if (activeUserCodeId && activeUserCodeId !== payload.cid) {
      return { error: "تم إلغاء هذا التفعيل", status: 401, code: "session_invalid" };
    }
  }
  const now = Math.floor(Date.now() / 1000);
  const usedFor = now - Number(payload.iat || now);
  let renewedToken = null;
  if (!(usedFor < SESSION_REFRESH_AFTER_SECONDS)) {
    renewedToken = await signJwt({
      sub: payload.sub,
      role: payload.role,
      cid: payload.cid,
      iat: now,
      exp: now + SESSION_TTL_SECONDS,
    }, env.JWT_SECRET);
  }
  return {
    deviceId: payload.sub,
    codeId: payload.cid,
    role: payload.role,
    renewedToken,
    expiresAt: renewedToken ? now + SESSION_TTL_SECONDS : payload.exp,
  };
}

function withSessionRefresh(auth, response) {
  if (!auth || !auth.renewedToken || !response) return response;
  const headers = new Headers(response.headers);
  headers.set("X-GitBuild-Token", auth.renewedToken);
  headers.set("X-GitBuild-Token-Expires", String(auth.expiresAt || ""));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function activate(request, env) {
  if (!requireCoreConfig(env)) return json({ error: "خادم التفعيل غير مهيأ بعد" }, 500);
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await rateLimit(env, `activate:${ip}`, 20))) {
    return json({ error: "محاولات كثيرة — انتظر دقيقة ثم أعد المحاولة" }, 429);
  }

  const body = await jsonBody(request);
  if (!body) return json({ ok: false, error: "bad_request" }, 400);
  const normalized = normalizeCode(body.code);
  const deviceId = String(body.device_id || body.deviceId || "").trim();
  const deviceName = String(body.device_name || body.deviceName || "Android device").trim().slice(0, 120);
  if (normalized.length < 6 || normalized.length > 80) {
    return json({ ok: false, error: "wrong_code" }, 401);
  }
  if (!validDeviceId(deviceId)) return json({ ok: false, error: "invalid_device_id" }, 400);

  const id = await codeId(env, normalized);
  const record = await env.KV.get(`code:${id}`, "json");
  if (!record || record.disabled || !["owner", "user"].includes(record.role)) {
    return json({ ok: false, error: "wrong_code" }, 401);
  }
  if (record.role === "user") {
    const activeUserCodeId = await env.KV.get("user-code:active");
    if (activeUserCodeId && activeUserCodeId !== id) {
      return json({ ok: false, error: "wrong_code" }, 401);
    }
  }

  const bindingKey = `bind:${id}`;
  const existing = await env.KV.get(bindingKey, "json");
  if (existing && (existing.blocked === true || existing.disabled === true || existing.deviceId !== deviceId)) {
    return json({ ok: false, error: "device_blocked" }, 403);
  }
  if (!existing) {
    await env.KV.put(bindingKey, JSON.stringify({
      deviceId,
      deviceName,
      role: record.role,
      boundAt: new Date().toISOString(),
    }));
  } else if (existing.deviceName !== deviceName) {
    await env.KV.put(bindingKey, JSON.stringify({ ...existing, deviceName }));
  }

  const now = Math.floor(Date.now() / 1000);
  const expiresIn = SESSION_TTL_SECONDS;
  const token = await signJwt({
    sub: deviceId,
    role: record.role,
    cid: id,
    iat: now,
    exp: now + expiresIn,
  }, env.JWT_SECRET);

  return json({
    ok: true,
    role: record.role,
    device_id: deviceId,
    token,
    expiresIn,
  });
}

async function verifyActivation(request, env) {
  const auth = await authenticate(request, env);
  if (auth.error) return json({ valid: false, error: auth.error, code: auth.code || "session_invalid" }, auth.status || 500);
  const token = (request.headers.get("Authorization") || "").slice(7);
  const payload = await verifyJwt(token, env.JWT_SECRET);
  const body = {
    valid: true,
    role: payload.role,
    deviceId: payload.sub,
    exp: auth.expiresAt || payload.exp,
    expiresIn: SESSION_TTL_SECONDS,
  };
  if (auth.renewedToken) body.token = auth.renewedToken;
  return json(body);
}

async function listKvKeys(env, prefix) {
  const keys = [];
  let cursor;
  do {
    const options = { prefix, limit: 1000 };
    if (cursor) options.cursor = cursor;
    const page = await env.KV.list(options);
    keys.push(...(page.keys || []).map(key => key.name));
    if (page.list_complete !== false || !page.cursor) break;
    cursor = page.cursor;
  } while (cursor);
  return keys;
}

async function ownerDevices(env) {
  const [bindingKeys, activeUserCodeId] = await Promise.all([
    listKvKeys(env, "bind:"),
    env.KV.get("user-code:active"),
  ]);
  const devices = [];
  for (const bindingKey of bindingKeys) {
    const id = bindingKey.slice("bind:".length);
    const binding = await env.KV.get(bindingKey, "json");
    if (!binding || binding.role !== "user") continue;
    const record = await env.KV.get(`code:${id}`, "json");
    const isActiveCode = !activeUserCodeId || activeUserCodeId === id;
    devices.push({
      deviceKey: await hmac(env.CODE_PEPPER, `owner-device:${id}`),
      name: String(binding.deviceName || "Android device").slice(0, 120),
      enabled: isActiveCode && !binding.blocked && !binding.disabled && !(record && record.disabled),
    });
  }
  return devices.sort((a, b) => a.name.localeCompare(b.name));
}

async function listOwnerDevices(request, env, auth) {
  if (auth.role !== "owner") return json({ error: "هذه العملية متاحة للمالك فقط" }, 403);
  try {
    return json({ devices: await ownerDevices(env) });
  } catch {
    return json({ error: "تعذّر تحميل قائمة الأجهزة" }, 500);
  }
}

async function toggleOwnerDevice(request, env, auth, deviceKey) {
  if (auth.role !== "owner") return json({ error: "هذه العملية متاحة للمالك فقط" }, 403);
  if (!/^[A-Za-z0-9_-]{30,64}$/.test(deviceKey)) return json({ error: "الجهاز غير موجود" }, 404);
  const body = await jsonBody(request);
  if (!body || typeof body.enabled !== "boolean") return json({ error: "اختر حالة الجهاز" }, 400);

  try {
    const bindingKeys = await listKvKeys(env, "bind:");
    for (const bindingKey of bindingKeys) {
      const id = bindingKey.slice("bind:".length);
      const binding = await env.KV.get(bindingKey, "json");
      if (!binding || binding.role !== "user") continue;
      const candidate = await hmac(env.CODE_PEPPER, `owner-device:${id}`);
      if (!constantTimeEqual(candidate, deviceKey)) continue;
      if (body.enabled) {
        const [record, activeUserCodeId] = await Promise.all([
          env.KV.get(`code:${id}`, "json"),
          env.KV.get("user-code:active"),
        ]);
        if (!record || record.disabled || (activeUserCodeId && activeUserCodeId !== id)) {
          return json({ error: "كود هذا الجهاز غير نشط — عيّن كود مستخدم جديدًا" }, 409);
        }
      }
      await env.KV.put(bindingKey, JSON.stringify({
        ...binding,
        blocked: !body.enabled,
        disabled: !body.enabled,
      }));
      return json({ ok: true, enabled: body.enabled });
    }
  } catch {
    return json({ error: "تعذّر تحديث حالة الجهاز" }, 500);
  }
  return json({ error: "الجهاز غير موجود" }, 404);
}

async function changeUserCode(request, env, auth) {
  if (auth.role !== "owner") return json({ error: "هذه العملية متاحة للمالك فقط" }, 403);
  const body = await jsonBody(request);
  const normalized = normalizeCode(body && body.code);
  if (normalized.length < 6 || normalized.length > 80) {
    return json({ error: "أدخل كود مستخدم من 6 إلى 80 خانة" }, 400);
  }
  const id = await codeId(env, normalized);
  if (await env.KV.get(`code:${id}`, "json")) {
    return json({ error: "هذا الكود مستخدم بالفعل — اختر كودًا جديدًا" }, 409);
  }

  const changedAt = new Date().toISOString();
  await env.KV.put(`code:${id}`, JSON.stringify({
    role: "user",
    label: "كود المستخدم",
    createdAt: changedAt,
  }));
  // The active-code pointer immediately invalidates existing user JWTs, including
  // legacy installations whose initial user code had no pointer yet.
  await env.KV.put("user-code:active", id);
  const previousUserCodes = await listKvKeys(env, "code:");
  for (const key of previousUserCodes) {
    const previousId = key.slice("code:".length);
    if (previousId === id) continue;
    const record = await env.KV.get(key, "json");
    if (record && record.role === "user" && !record.disabled) {
      await env.KV.put(key, JSON.stringify({ ...record, disabled: true, disabledAt: changedAt }));
    }
  }
  return json({ ok: true });
}

async function githubApi(accessToken, path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("Accept", "application/vnd.github+json");
  headers.set("Authorization", `Bearer ${accessToken}`);
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  headers.set("User-Agent", "GitBuild-Cloudflare-Worker");
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const response = await fetch(`${GH_API}${path}`, { ...options, headers });
  let data = null;
  if (response.status !== 204) {
    try { data = await response.json(); } catch { data = null; }
  }
  if (!response.ok) {
    const error = new Error(data && data.message ? data.message : `GitHub API returned ${response.status}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return { response, data };
}

async function readLimitedResponse(response, maxBytes) {
  const declaredLength = Number(response.headers.get("Content-Length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    try { await response.body?.cancel(); } catch { /* ignore cancelled streams */ }
    throw new Error("log_archive_too_large");
  }

  const reader = response.body && response.body.getReader ? response.body.getReader() : null;
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > maxBytes) throw new Error("log_archive_too_large");
    return bytes;
  }

  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore cancelled streams */ }
      throw new Error("log_archive_too_large");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

async function fetchWorkflowJobLogArchive(accessToken, owner, repo, jobId) {
  const id = String(jobId || "");
  if (!/^\d{1,20}$/.test(id)) throw new Error("invalid_job_id");
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/jobs/${id}/logs`;
  const headers = new Headers({
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${accessToken}`,
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "GitBuild-Cloudflare-Worker",
  });

  // Keep the OAuth bearer token on api.github.com only; GitHub returns a signed
  // download URL for the log archive on a separate host.
  let response = await fetch(`${GH_API}${path}`, { headers, redirect: "manual" });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("Location");
    if (!location) throw new Error("missing_log_download_url");
    const downloadUrl = new URL(location);
    if (downloadUrl.protocol !== "https:" || downloadUrl.username || downloadUrl.password) {
      throw new Error("invalid_log_download_url");
    }
    try { await response.body?.cancel(); } catch { /* ignore redirect body */ }
    response = await fetch(downloadUrl.toString(), { redirect: "follow" });
  }
  if (!response.ok) throw Object.assign(new Error(`GitHub job logs HTTP ${response.status}`), { status: response.status });
  return readLimitedResponse(response, MAX_JOB_LOG_ARCHIVE_BYTES);
}

function normalizeLogName(value) {
  return String(value || "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/gi, "").toLowerCase();
}

function matchesFailedStepLog(fileName, step) {
  const baseName = String(fileName || "").replace(/\\/g, "/").split("/").pop() || "";
  if (!/\.txt$/i.test(baseName)) return false;
  const numbered = baseName.match(/^(\d+)[_ .-]/);
  const stepNumber = Number(step && step.number);
  if (numbered && Number.isInteger(stepNumber) && stepNumber > 0
      && Number(numbered[1]) === stepNumber) return true;

  const expectedName = normalizeLogName(step && step.name);
  const actualName = normalizeLogName(baseName.replace(/^\d+[_ .-]*/, "").replace(/\.txt$/i, ""));
  return expectedName.length >= 6 && actualName.includes(expectedName);
}

function tailFailureLog(text) {
  const cleaned = String(text || "")
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "[REDACTED]")
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/\r\n?/g, "\n");
  const lines = cleaned.split("\n");
  const tail = [];
  let charCount = 0;
  for (let index = lines.length - 1; index >= 0 && tail.length < MAX_FAILURE_LOG_LINES; index--) {
    let line = lines[index];
    const remaining = MAX_FAILURE_LOG_CHARS - charCount;
    if (remaining <= 0) break;
    if (line.length > remaining) line = line.slice(-remaining);
    tail.unshift(line);
    charCount += line.length + 1;
  }
  return tail.join("\n").trim();
}

function extractFailedStepLog(archive, step) {
  const entries = [];
  unzipSync(archive, {
    filter(file) {
      if (/\.txt$/i.test(file.name)) entries.push(file);
      return false;
    },
  });
  const candidates = entries.filter(file => matchesFailedStepLog(file.name, step));
  if (!candidates.length) {
    return { log: "", logMessage: "لم يعثر GitHub على ملف سجل منفصل لهذه الخطوة." };
  }
  const selected = candidates[0];
  if (selected.originalSize > MAX_STEP_LOG_BYTES) {
    return { log: "", logMessage: "سجل الخطوة أكبر من الحد الآمن للعرض داخل التطبيق." };
  }
  const extracted = unzipSync(archive, {
    filter(file) { return file.name === selected.name && file.originalSize <= MAX_STEP_LOG_BYTES; },
  });
  const bytes = extracted[selected.name];
  if (!bytes || !bytes.length) {
    return { log: "", logMessage: "ملف سجل الخطوة فارغ أو غير متاح من GitHub." };
  }
  const log = tailFailureLog(strFromU8(bytes));
  return log
    ? { log, logMessage: "" }
    : { log: "", logMessage: "لم يتضمن سجل الخطوة أي نص قابل للعرض." };
}

async function getWorkflowFailureDetails(accessToken, owner, repo, jobs, jobsUnavailable = false) {
  const records = Array.isArray(jobs) ? jobs : [];
  const failedJob = records.find(job => ["failure", "timed_out", "action_required"].includes(job.conclusion))
    || records.find(job => (job.steps || []).some(step => ["failure", "timed_out", "action_required"].includes(step.conclusion)));
  if (!failedJob) {
    return {
      jobName: "غير متاح",
      stepName: "غير محددة في استجابة GitHub",
      jobConclusion: "failure",
      stepConclusion: "failure",
      log: "",
      logAvailable: false,
      logMessage: jobsUnavailable
        ? "تعذّر جلب قائمة المهام من GitHub Actions."
        : "لم يُرجع GitHub مهمة بخطوة فاشلة محددة.",
    };
  }

  const failedStep = (failedJob.steps || []).find(step => ["failure", "timed_out", "action_required"].includes(step.conclusion));
  const details = {
    jobName: failedJob.name || "مهمة GitHub Actions",
    stepName: failedStep && failedStep.name || "غير محددة في استجابة GitHub",
    stepNumber: failedStep && failedStep.number || null,
    jobConclusion: failedJob.conclusion || "failure",
    stepConclusion: failedStep && failedStep.conclusion || "failure",
    log: "",
    logAvailable: false,
    logMessage: failedStep ? "جارٍ جلب سجل الخطوة من GitHub Actions…" : "لم يُرجع GitHub اسم الخطوة الفاشلة.",
  };
  if (!failedStep) return details;

  try {
    const archive = await fetchWorkflowJobLogArchive(accessToken, owner, repo, failedJob.id);
    Object.assign(details, extractFailedStepLog(archive, failedStep));
    details.logAvailable = Boolean(details.log);
  } catch (error) {
    details.logMessage = error && error.message === "log_archive_too_large"
      ? "حجم سجل المهمة أكبر من الحد الآمن للمعالجة."
      : "تعذّر جلب سجل الخطوة من GitHub Actions.";
  }
  return details;
}

function githubError(error) {
  if (error.status === 401) return json({ error: "انتهى إذن GitHub — افصل الحساب ثم اربطه من جديد", code: "github_unauthorized" }, 401);
  if (error.status === 403) {
    return json({ error: "رفض GitHub العملية. تأكد من أذونات repo وworkflow ومن تفعيل GitHub Actions للحساب" }, 403);
  }
  if (error.status === 404) return json({ error: "المستودع أو البناء غير موجود في حساب GitHub المرتبط" }, 404);
  if (error.status === 409) return json({ error: "المستودع غير جاهز بعد — حاول بعد لحظات" }, 409);
  if (error.status === 422) return json({ error: error.message || "رفض GitHub البيانات المرسلة" }, 422);
  return json({ error: "تعذّر تنفيذ الطلب عبر GitHub API", detail: error.status ? `HTTP ${error.status}` : "network" }, 502);
}

async function getGithubConnection(auth, env) {
  const key = `github:${await storageId(env, auth.deviceId)}`;
  const connection = await env.KV.get(key, "json");
  if (!connection || !connection.token) return { key, connection: null };
  try {
    const accessToken = await decryptString(env, connection.token);
    return { key, connection, accessToken };
  } catch {
    await env.KV.delete(key);
    return { key, connection: null };
  }
}

async function connectGithub(request, env, auth) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if (!(await rateLimit(env, `github-connect:${ip}`, 20))) {
    return json({ error: "محاولات ربط كثيرة — انتظر دقيقة" }, 429);
  }
  const body = await jsonBody(request);
  const accessToken = String(body && body.access_token || "").trim();
  if (accessToken.length < 20 || accessToken.length > 4096 || /\s/.test(accessToken)) {
    return json({ error: "رمز GitHub غير صالح" }, 400);
  }

  try {
    const result = await githubApi(accessToken, "/user");
    const user = result.data;
    if (!user || !user.login) return json({ error: "تعذّر التحقق من حساب GitHub" }, 502);

    const connectionKey = `github:${await storageId(env, auth.deviceId)}`;
    await env.KV.put(connectionKey, JSON.stringify({
      token: await encryptString(env, accessToken),
      login: user.login,
      id: user.id,
      avatarUrl: user.avatar_url || "",
      htmlUrl: user.html_url || `https://github.com/${user.login}`,
      scopes: result.response.headers.get("X-OAuth-Scopes") || "repo workflow",
      connectedAt: new Date().toISOString(),
    }));
    return json({ ok: true, account: { login: user.login } });
  } catch (error) {
    return githubError(error);
  }
}

async function githubStatus(request, env, auth) {
  const { connection } = await getGithubConnection(auth, env);
  if (!connection) return json({ connected: false });
  return json({ connected: true, account: {
    login: connection.login,
    avatarUrl: connection.avatarUrl,
    htmlUrl: connection.htmlUrl,
    connectedAt: connection.connectedAt,
  } });
}

async function disconnectGithub(request, env, auth) {
  const { key } = await getGithubConnection(auth, env);
  await env.KV.delete(key);
  return json({ disconnected: true });
}

function validRepoName(name) {
  return typeof name === "string" && name.length >= 2 && name.length <= 100
    && /^[A-Za-z0-9_.-]+$/.test(name) && name !== "." && name !== "..";
}

function validRepoPath(path) {
  if (typeof path !== "string" || !path || path.length > 1024 || path.startsWith("/")
      || path.includes("\\") || /[\u0000-\u001f\u007f]/.test(path)) return false;
  const parts = path.split("/");
  return parts.every(part => part && part !== "." && part !== "..");
}

function decodeStandardBase64(value) {
  if (typeof value !== "string") return null;
  const text = value.replace(/\s/g, "");
  if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return null;
  try {
    const binary = atob(text);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
    return bytes;
  } catch {
    return null;
  }
}

function repoEditorError(error) {
  if (error && error.repoNotOwned) {
    return json({ error: "لا يمكن تصفح أو تعديل أو إعادة بناء إلا مستودع تملكه في حساب GitHub المرتبط" }, 403);
  }
  if (error && (error.status === 400 || error.status === 413 || error.status === 415)) {
    return json({ error: error.message || "تعذّر قراءة ملف المستودع" }, error.status);
  }
  return githubError(error);
}

async function getOwnedRepository(accessToken, owner, repoName) {
  const result = await githubApi(accessToken,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`);
  const repository = result.data;
  if (!repository || !repository.owner
      || String(repository.owner.login || "").toLowerCase() !== owner.toLowerCase()) {
    const error = new Error("repository_not_owned");
    error.status = 403;
    error.repoNotOwned = true;
    throw error;
  }
  return repository;
}

async function listRepoFiles(request, env, auth, url) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  const repoName = url.searchParams.get("repo") || "";
  if (!validRepoName(repoName)) return json({ error: "اسم المستودع غير صالح" }, 400);
  try {
    const repository = await getOwnedRepository(accessToken, connection.login, repoName);
    const branch = repository.default_branch || "main";
    const treeResult = await githubApi(accessToken,
      `/repos/${encodeURIComponent(connection.login)}/${encodeURIComponent(repoName)}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    const tree = Array.isArray(treeResult.data && treeResult.data.tree) ? treeResult.data.tree : [];
    const allFiles = tree.filter(item => item && item.type === "blob" && typeof item.path === "string");
    const files = allFiles.slice(0, MAX_REPO_FILE_LIST).map(item => ({
      path: item.path,
      size: Number.isFinite(Number(item.size)) ? Number(item.size) : null,
      sha: typeof item.sha === "string" ? item.sha : "",
    }));
    return json({
      repo: repository.name || repoName,
      owner: connection.login,
      defaultBranch: branch,
      files,
      truncated: Boolean(treeResult.data && treeResult.data.truncated) || allFiles.length > MAX_REPO_FILE_LIST,
    });
  } catch (error) {
    return repoEditorError(error);
  }
}

async function readRepoFile(request, env, auth, url) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  const repoName = url.searchParams.get("repo") || "";
  const path = url.searchParams.get("path") || "";
  if (!validRepoName(repoName)) return json({ error: "اسم المستودع غير صالح" }, 400);
  if (!validRepoPath(path)) return json({ error: "مسار الملف غير صالح" }, 400);
  try {
    const repository = await getOwnedRepository(accessToken, connection.login, repoName);
    const branch = repository.default_branch || "main";
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const result = await githubApi(accessToken,
      `/repos/${encodeURIComponent(connection.login)}/${encodeURIComponent(repoName)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`);
    const file = result.data;
    if (!file || file.type !== "file") {
      const error = new Error("المسار المحدد ليس ملفًا نصيًا في المستودع");
      error.status = 415;
      throw error;
    }
    if (Number(file.size) > MAX_REPO_TEXT_FILE_BYTES) {
      const error = new Error("الحد الأقصى لتحرير ملف المستودع هو 1 MiB");
      error.status = 413;
      throw error;
    }
    if (file.encoding !== "base64" || typeof file.content !== "string") {
      const error = new Error("تعذّرت قراءة محتوى الملف؛ قد يكون ثنائيًا أو أكبر من حد GitHub API");
      error.status = 415;
      throw error;
    }
    const bytes = decodeStandardBase64(file.content);
    if (!bytes || bytes.length > MAX_REPO_TEXT_FILE_BYTES) {
      const error = new Error("محتوى الملف غير صالح أو يتجاوز حد 1 MiB");
      error.status = bytes ? 413 : 415;
      throw error;
    }
    let content;
    try {
      content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      const error = new Error("هذا الملف ليس نص UTF-8 قابلًا للتحرير داخل التطبيق");
      error.status = 415;
      throw error;
    }
    if (content.includes("\0")) {
      const error = new Error("هذا الملف ثنائي ولا يمكن تحريره كنص");
      error.status = 415;
      throw error;
    }
    return json({ repo: repoName, path, content, sha: file.sha || "", size: bytes.length, branch });
  } catch (error) {
    return repoEditorError(error);
  }
}

async function saveRepoFile(request, env, auth) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  if (!(await rateLimit(env, `github-file-save:${auth.deviceId}`, 20))) {
    return json({ error: "وصلت إلى حد حفظ ملفات المستودع مؤقتًا — حاول بعد دقيقة" }, 429);
  }
  const body = await jsonBody(request);
  if (!body) return json({ error: "تعذّر قراءة بيانات الملف" }, 400);
  const repoName = String(body.repo || "");
  const path = String(body.path || "");
  if (!validRepoName(repoName)) return json({ error: "اسم المستودع غير صالح" }, 400);
  if (!validRepoPath(path)) return json({ error: "مسار الملف غير صالح" }, 400);
  if (typeof body.content !== "string"
      || body.content.length > Math.ceil(MAX_REPO_UPLOAD_BYTES * 4 / 3) + 4) {
    return json({ error: "الملف يتجاوز حد الرفع البالغ 15 MiB" }, 413);
  }
  const bytes = decodeStandardBase64(body.content);
  if (!bytes) return json({ error: "محتوى الملف يجب أن يكون Base64 صالحًا" }, 400);
  if (bytes.length > MAX_REPO_UPLOAD_BYTES) return json({ error: "الملف يتجاوز حد الرفع البالغ 15 MiB" }, 413);
  const message = String(body.message || "").trim();
  if (!message || message.length > 200) return json({ error: "رسالة الالتزام مطلوبة ويجب ألا تتجاوز 200 حرف" }, 400);

  try {
    const repository = await getOwnedRepository(accessToken, connection.login, repoName);
    const branch = repository.default_branch || "main";
    const sha = await getRepoContentSha(accessToken, connection.login, repoName, path, branch);
    if (!sha) return json({ error: "الملف غير موجود في المستودع؛ أعد تحميل القائمة" }, 404);
    const encodedPath = path.split("/").map(encodeURIComponent).join("/");
    const result = await githubApi(accessToken,
      `/repos/${encodeURIComponent(connection.login)}/${encodeURIComponent(repoName)}/contents/${encodedPath}`,
      {
        method: "PUT",
        body: JSON.stringify({ message, content: b64(bytes), branch, sha }),
      });
    return json({
      saved: true,
      repo: repoName,
      path,
      branch,
      sha: result.data && result.data.content && result.data.content.sha || "",
      commit: result.data && result.data.commit ? {
        sha: result.data.commit.sha || "",
        htmlUrl: result.data.commit.html_url || "",
      } : null,
    });
  } catch (error) {
    return repoEditorError(error);
  }
}

async function listRepos(request, env, auth) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  try {
    const result = await githubApi(accessToken,
      "/user/repos?per_page=100&sort=updated&direction=desc&affiliation=owner%2Ccollaborator%2Corganization_member&type=all");
    return json({ repos: (result.data || []).map(repo => ({
      name: repo.name,
      fullName: repo.full_name,
      htmlUrl: repo.html_url,
      private: Boolean(repo.private),
      updatedAt: repo.updated_at,
      defaultBranch: repo.default_branch,
      description: repo.description || "",
    })) });
  } catch (error) {
    return githubError(error);
  }
}

async function checkRepoName(request, env, auth, url) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  const name = url.searchParams.get("name") || "";
  if (!validRepoName(name)) return json({ available: false, error: "اسم المستودع غير صالح" }, 400);
  try {
    await githubApi(accessToken, `/repos/${encodeURIComponent(connection.login)}/${encodeURIComponent(name)}`);
    return json({ available: false });
  } catch (error) {
    if (error.status === 404) return json({ available: true });
    return githubError(error);
  }
}

async function getRepoContentSha(accessToken, owner, repo, path, branch) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  try {
    const result = await githubApi(accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`);
    return result.data && typeof result.data.sha === "string" ? result.data.sha : null;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function putRepoContent(accessToken, owner, repo, path, base64Content, message, branch, sha = null) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  const body = { message, content: base64Content, branch };
  if (sha) body.sha = sha;
  return githubApi(accessToken,
    `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodedPath}`,
    {
      method: "PUT",
      body: JSON.stringify(body),
    });
}

function encodeTextBase64(text) {
  return b64(enc.encode(text));
}

function estimateBase64Bytes(value) {
  const text = String(value || "").replace(/^data:[^,]*;base64,/i, "").replace(/\s/g, "");
  if (!text || !/^[A-Za-z0-9+/]*={0,2}$/.test(text) || text.length % 4 !== 0) return { text, size: 0, valid: false };
  const padding = text.endsWith("==") ? 2 : (text.endsWith("=") ? 1 : 0);
  return { text, size: Math.floor(text.length * 3 / 4) - padding, valid: true };
}

function invalidRepositoryZip(message, status = 400) {
  const error = new Error(message);
  error.status = status;
  return error;
}

function extractRepositoryZip(archiveBytes) {
  const seenPaths = new Set();
  let entryCount = 0;
  let fileCount = 0;
  let declaredBytes = 0;
  let extracted;
  try {
    extracted = unzipSync(archiveBytes, {
      filter(file) {
        entryCount++;
        if (entryCount > MAX_REPO_ZIP_ENTRIES) {
          throw invalidRepositoryZip("يحتوي ZIP على عدد إدخالات أكبر من الحد الآمن (600)", 413);
        }

        const isDirectory = String(file.name || "").endsWith("/");
        let path = String(file.name || "");
        while (path.startsWith("./")) path = path.slice(2);
        if (isDirectory && path.endsWith("/")) path = path.slice(0, -1);
        if (!path && isDirectory) return false;
        if (!validRepoPath(path) || /^[A-Za-z]:/.test(path)) {
          throw invalidRepositoryZip("يحتوي ZIP على مسار ملف غير آمن أو غير صالح", 400);
        }
        if (path === "__proto__" || path === "constructor" || path === "prototype") {
          throw invalidRepositoryZip("يحتوي ZIP على اسم ملف غير مدعوم", 400);
        }
        if (path.split("/").some(part => part.toLowerCase() === ".git")) return false;
        if (isDirectory) return false;
        if (file.compression !== 0 && file.compression !== 8) {
          throw invalidRepositoryZip("صيغة ضغط أحد ملفات ZIP غير مدعومة؛ استخدم Store أو Deflate", 415);
        }
        if (!Number.isSafeInteger(file.originalSize) || file.originalSize < 0) {
          throw invalidRepositoryZip("حجم أحد ملفات ZIP غير صالح", 400);
        }
        if (seenPaths.has(path)) {
          throw invalidRepositoryZip("يحتوي ZIP على مسار مكرر: " + path, 400);
        }
        if (fileCount >= MAX_REPO_ZIP_FILES) {
          throw invalidRepositoryZip("يتجاوز ZIP الحد الأقصى البالغ 500 ملف", 413);
        }
        declaredBytes += file.originalSize;
        if (declaredBytes > MAX_REPO_ZIP_UNCOMPRESSED_BYTES) {
          throw invalidRepositoryZip("حجم ملفات ZIP بعد فك الضغط يتجاوز الحد الآمن البالغ 30 MiB", 413);
        }
        seenPaths.add(path);
        fileCount++;
        return true;
      },
    });
  } catch (error) {
    if (error && [400, 413, 415].includes(error.status)) throw error;
    throw invalidRepositoryZip("ملف ZIP غير صالح أو تعذّر فك ضغطه", 400);
  }

  const entries = Object.keys(extracted).map(path => ({ path, bytes: extracted[path] }));
  const actualBytes = entries.reduce((total, entry) => total + entry.bytes.byteLength, 0);
  if (!entries.length) throw invalidRepositoryZip("ملف ZIP لا يحتوي ملفات قابلة للتحديث", 400);
  if (actualBytes > MAX_REPO_ZIP_UNCOMPRESSED_BYTES) {
    throw invalidRepositoryZip("حجم ملفات ZIP بعد فك الضغط يتجاوز الحد الآمن البالغ 30 MiB", 413);
  }
  return entries;
}

function repoArchiveText(bytes) {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

function repoTreeEntries(files, placeholderSha = "0000000000000000000000000000000000000000") {
  return files.map(file => file.useBlob
    ? { path: file.path, mode: "100644", type: "blob", sha: file.sha || placeholderSha }
    : { path: file.path, mode: "100644", type: "blob", content: file.text });
}

async function mapRepoFilesWithConcurrency(files, limit, callback) {
  let index = 0;
  let failure = null;
  const workers = Array.from({ length: Math.min(limit, files.length) }, async () => {
    while (!failure) {
      const current = index++;
      if (current >= files.length) return;
      try {
        await callback(files[current]);
      } catch (error) {
        failure = error;
        return;
      }
    }
  });
  await Promise.all(workers);
  if (failure) throw failure;
}

async function commitRepositoryZip(accessToken, owner, repoName, branch, archiveEntries) {
  const workflowPath = ".github/workflows/android.yml";
  const filesByPath = new Map();
  for (const entry of archiveEntries) {
    filesByPath.set(entry.path, {
      path: entry.path,
      bytes: entry.bytes,
      text: repoArchiveText(entry.bytes),
    });
  }
  filesByPath.set(workflowPath, {
    path: workflowPath,
    bytes: enc.encode(ANDROID_WORKFLOW),
    text: ANDROID_WORKFLOW,
    managedWorkflow: true,
  });
  const files = [...filesByPath.values()];
  const allPaths = new Set(files.map(file => file.path));
  for (const path of allPaths) {
    const parts = path.split("/");
    for (let index = 1; index < parts.length; index++) {
      if (allPaths.has(parts.slice(0, index).join("/"))) {
        throw invalidRepositoryZip("يتعارض مسار ملف مع مجلد آخر داخل ZIP: " + path, 400);
      }
    }
  }

  for (const file of files) {
    file.useBlob = Boolean(file.text === null || file.bytes.byteLength > MAX_REPO_GIT_INLINE_FILE_BYTES);
  }

  const apiRepo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  const refResult = await githubApi(accessToken, `${apiRepo}/git/ref/heads/${encodedBranch}`);
  const headSha = refResult.data && refResult.data.object && refResult.data.object.sha;
  if (!headSha) throw Object.assign(new Error("تعذّر تحديد آخر commit في الفرع الافتراضي للمستودع"), { status: 409 });
  const commitResult = await githubApi(accessToken, `${apiRepo}/git/commits/${encodeURIComponent(headSha)}`);
  const baseTreeSha = commitResult.data && commitResult.data.tree && commitResult.data.tree.sha;
  if (!baseTreeSha) throw Object.assign(new Error("تعذّر تحديد شجرة ملفات المستودع الحالية"), { status: 409 });

  let blobFiles = files.filter(file => file.useBlob);
  if (blobFiles.length > MAX_REPO_ZIP_GIT_BLOBS) {
    throw invalidRepositoryZip("يحتوي ZIP على أكثر من 40 ملفًا ثنائيًا أو كبيرًا؛ قلّل الملفات الكبيرة ثم أعد المحاولة", 413);
  }
  let treeEntries = repoTreeEntries(files);
  let treeBody = JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries });
  let treeBodyBytes = enc.encode(treeBody).byteLength;
  if (treeBodyBytes > MAX_REPO_GIT_TREE_REQUEST_BYTES) {
    const placeholderSha = "0000000000000000000000000000000000000000";
    const candidates = files.filter(file => !file.useBlob && !file.managedWorkflow).map(file => {
      const inline = { path: file.path, mode: "100644", type: "blob", content: file.text };
      const blob = { path: file.path, mode: "100644", type: "blob", sha: placeholderSha };
      return {
        file,
        savings: enc.encode(JSON.stringify(inline)).byteLength - enc.encode(JSON.stringify(blob)).byteLength,
      };
    }).filter(candidate => candidate.savings > 0).sort((a, b) => b.savings - a.savings);
    for (const candidate of candidates) {
      candidate.file.useBlob = true;
      blobFiles.push(candidate.file);
      treeBodyBytes -= candidate.savings;
      if (blobFiles.length > MAX_REPO_ZIP_GIT_BLOBS) {
        throw invalidRepositoryZip("حجم ملفات ZIP كبير جدًا لإرسالها بأمان؛ قلّل عدد الملفات الكبيرة ثم أعد المحاولة", 413);
      }
      if (treeBodyBytes <= MAX_REPO_GIT_TREE_REQUEST_BYTES) break;
    }
    treeEntries = repoTreeEntries(files, placeholderSha);
    treeBody = JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries });
    treeBodyBytes = enc.encode(treeBody).byteLength;
  }
  if (treeBodyBytes > MAX_REPO_GIT_TREE_REQUEST_BYTES) {
    throw invalidRepositoryZip("حجم بيانات ZIP المحدثة أكبر من الحد الآمن الذي يقبله GitHub", 413);
  }

  await mapRepoFilesWithConcurrency(blobFiles, 4, async file => {
    const result = await githubApi(accessToken, `${apiRepo}/git/blobs`, {
      method: "POST",
      body: JSON.stringify({ content: b64(file.bytes), encoding: "base64" }),
    });
    const sha = result.data && result.data.sha;
    if (typeof sha !== "string" || !sha) throw new Error("لم يُرجع GitHub بصمة Blob للملف " + file.path);
    file.sha = sha;
  });

  treeEntries = repoTreeEntries(files);
  treeBody = JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries });
  if (enc.encode(treeBody).byteLength > MAX_REPO_GIT_TREE_REQUEST_BYTES) {
    throw invalidRepositoryZip("حجم بيانات ZIP المحدثة أكبر من الحد الآمن الذي يقبله GitHub", 413);
  }
  const treeResult = await githubApi(accessToken, `${apiRepo}/git/trees`, {
    method: "POST",
    body: treeBody,
  });
  const newTreeSha = treeResult.data && treeResult.data.sha;
  if (!newTreeSha) throw new Error("لم يُرجع GitHub بصمة شجرة الملفات الجديدة");

  const newCommit = await githubApi(accessToken, `${apiRepo}/git/commits`, {
    method: "POST",
    body: JSON.stringify({
      message: "Update Android project files from ZIP via GitBuild",
      tree: newTreeSha,
      parents: [headSha],
    }),
  });
  const newCommitSha = newCommit.data && newCommit.data.sha;
  if (!newCommitSha) throw new Error("لم يُرجع GitHub بصمة commit تحديث ملفات ZIP");
  await githubApi(accessToken, `${apiRepo}/git/refs/heads/${encodedBranch}`, {
    method: "PATCH",
    body: JSON.stringify({ sha: newCommitSha, force: false }),
  });
  return { commitSha: newCommitSha, updatedFiles: archiveEntries.length };
}

const AUTOFIX_GRADLEW = [
  "#!/bin/sh",
  "# Added by GitBuild autofix: use the Gradle distribution installed on the build machine.",
  "if command -v gradle >/dev/null 2>&1; then",
  "  exec gradle \"$@\"",
  "fi",
  "echo \"Gradle is not installed on this machine; add the Gradle wrapper or install Gradle.\" >&2",
  "exit 1",
  "",
].join("\n");
const AUTOFIX_LOCAL_PROPERTIES = "# GitBuild: sdk.dir is provided by the build environment (ANDROID_HOME).\n";
const AUTOFIX_GRADLE_MEMORY_MB = 3072;

function repoPathJoin(root, name) {
  return root ? `${root}/${name}` : name;
}

function repoPathDepth(path) {
  return path ? path.split("/").filter(Boolean).length : 0;
}

function locateRepoProject(tree) {
  const files = (Array.isArray(tree) ? tree : [])
    .filter(item => item && item.type === "blob" && typeof item.path === "string");
  const paths = new Set(files.map(item => item.path));
  const roots = new Set();
  for (const path of paths) {
    const name = path.split("/").pop();
    if (/^(settings\.gradle(\.kts)?|gradlew|build\.gradle(\.kts)?)$/.test(name)) {
      roots.add(path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "");
    }
    if (/^(.*\/)?app\/build\.gradle(\.kts)?$/.test(path)) {
      roots.add(path.replace(/\/?app\/build\.gradle(\.kts)?$/, ""));
    }
  }
  const score = root => (["settings.gradle", "settings.gradle.kts", "gradlew"]
    .some(name => paths.has(repoPathJoin(root, name))) ? 1 : 0);
  const ordered = [...roots].sort((a, b) => {
    const depth = repoPathDepth(a) - repoPathDepth(b);
    return depth !== 0 ? depth : score(b) - score(a);
  });
  const root = ordered.length ? ordered[0] : "";
  const hasProject = ["settings.gradle", "settings.gradle.kts", "gradlew", "build.gradle", "build.gradle.kts",
    "app/build.gradle", "app/build.gradle.kts"].some(name => paths.has(repoPathJoin(root, name)));
  return { root, files, paths, hasProject };
}

async function readRepoFileText(accessToken, owner, repoName, path, branch) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  try {
    const result = await githubApi(accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/${encodedPath}?ref=${encodeURIComponent(branch)}`);
    const file = result.data;
    if (!file || file.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") return null;
    const bytes = decodeStandardBase64(file.content);
    if (!bytes || bytes.byteLength > MAX_REPO_TEXT_FILE_BYTES) return null;
    return dec.decode(bytes);
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

function ensureGradleMemory(text) {
  const current = typeof text === "string" ? text : "";
  const target = "-Xmx" + AUTOFIX_GRADLE_MEMORY_MB + "m";
  const encoding = "-Dfile.encoding=UTF-8";
  const line = /^org\.gradle\.jvmargs=(.*)$/m.exec(current);
  if (!line) {
    const base = current && !current.endsWith("\n") ? current + "\n" : current;
    return base + "org.gradle.jvmargs=" + target + " " + encoding + "\n";
  }
  const args = line[1].trim();
  const xmx = /-Xmx(\d+)([kKmMgG])?/.exec(args);
  let megabytes = 0;
  if (xmx) {
    const unit = (xmx[2] || "m").toLowerCase();
    const value = Number(xmx[1]);
    megabytes = unit === "g" ? value * 1024 : unit === "k" ? value / 1024 : value;
  }
  if (megabytes >= AUTOFIX_GRADLE_MEMORY_MB && args.includes("-Dfile.encoding")) return null;
  const rest = args.replace(/-Xmx\S*/g, "").replace(/-Dfile\.encoding=\S*/g, "").replace(/\s+/g, " ").trim();
  const merged = [target, encoding, rest].filter(Boolean).join(" ");
  return current.replace(/^org\.gradle\.jvmargs=.*$/m, "org.gradle.jvmargs=" + merged);
}

function autofixSettingsFile(rootPath, repoName, hasAppModule) {
  const lines = [
    "pluginManagement {",
    "    repositories {",
    "        google()",
    "        mavenCentral()",
    "        gradlePluginPortal()",
    "    }",
    "}",
    "dependencyResolutionManagement {",
    "    repositories {",
    "        google()",
    "        mavenCentral()",
    "    }",
    "}",
  ];
  if (!rootPath.includes("/")) {
    const name = String(repoName || "GitBuild").replace(/[^A-Za-z0-9_.-]/g, "_");
    lines.push("rootProject.name = \"" + name + "\"");
  }
  if (hasAppModule) lines.push("include ':app'");
  return lines.join("\n") + "\n";
}

async function commitRepoTextFiles(accessToken, owner, repoName, branch, changes, message) {
  if (!changes.length) return null;
  const apiRepo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}`;
  const encodedBranch = branch.split("/").map(encodeURIComponent).join("/");
  const refResult = await githubApi(accessToken, `${apiRepo}/git/ref/heads/${encodedBranch}`);
  const headSha = refResult.data && refResult.data.object && refResult.data.object.sha;
  if (!headSha) throw Object.assign(new Error("تعذّر تحديد آخر commit في الفرع الافتراضي"), { status: 409 });
  const commitResult = await githubApi(accessToken, `${apiRepo}/git/commits/${encodeURIComponent(headSha)}`);
  const baseTreeSha = commitResult.data && commitResult.data.tree && commitResult.data.tree.sha;
  if (!baseTreeSha) throw Object.assign(new Error("تعذّر تحديد شجرة ملفات المستودع"), { status: 409 });

  const blobs = await Promise.all(changes.map(change => githubApi(accessToken, `${apiRepo}/git/blobs`, {
    method: "POST",
    body: JSON.stringify({ content: b64(enc.encode(change.text)), encoding: "base64" }),
  })));
  const treeEntries = changes.map((change, index) => {
    const sha = blobs[index].data && blobs[index].data.sha;
    if (!sha) throw new Error("لم يُرجع GitHub بصمة Blob للملف " + change.path);
    return { path: change.path, mode: change.mode || "100644", type: "blob", sha };
  });
  const treeResult = await githubApi(accessToken, `${apiRepo}/git/trees`, {
    method: "POST",
    body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
  });
  const newTreeSha = treeResult.data && treeResult.data.sha;
  if (!newTreeSha) throw new Error("لم يُرجع GitHub بصمة شجرة الإصلاحات");
  const newCommit = await githubApi(accessToken, `${apiRepo}/git/commits`, {
    method: "POST",
    body: JSON.stringify({ message, tree: newTreeSha, parents: [headSha] }),
  });
  const newCommitSha = newCommit.data && newCommit.data.sha;
  if (!newCommitSha) throw new Error("لم يُرجع GitHub بصمة commit الإصلاحات");
  await githubApi(accessToken, `${apiRepo}/git/refs/heads/${encodedBranch}`, {
    method: "PATCH",
    body: JSON.stringify({ sha: newCommitSha, force: false }),
  });
  return newCommitSha;
}

async function autoFixRepository(accessToken, owner, repoName, branch, repository, tree) {
  const located = locateRepoProject(tree);
  const { root, paths, files } = located;
  const changes = [];
  const fixes = [];
  const addChange = (path, text, mode = "100644") => {
    const existing = changes.find(change => change.path === path);
    if (existing) {
      existing.text = text;
      existing.mode = mode;
      return;
    }
    changes.push({ path, text, mode });
  };
  const addFix = (id, title, detail) => fixes.push({ id, title, detail });

  const gradlewPath = repoPathJoin(root, "gradlew");
  const gradlewItem = files.find(item => item.path === gradlewPath);
  if (gradlewItem) {
    const gradlewText = await readRepoFileText(accessToken, owner, repoName, gradlewPath, branch);
    let normalized = gradlewText;
    if (typeof gradlewText === "string") {
      normalized = gradlewText.replace(/\r\n?/g, "\n");
      if (normalized !== gradlewText) addFix("gradlew-crlf", "تنظيف نهايات أسطر gradlew (CRLF)", gradlewPath);
    }
    if (gradlewItem.mode !== "100755") {
      addChange(gradlewPath, typeof normalized === "string" ? normalized : AUTOFIX_GRADLEW, "100755");
      addFix("gradlew-executable", "جعل gradlew قابلًا للتنفيذ", gradlewPath);
    } else if (typeof normalized === "string" && normalized !== gradlewText) {
      addChange(gradlewPath, normalized, "100755");
    }
  } else if (located.hasProject) {
    addChange(gradlewPath, AUTOFIX_GRADLEW, "100755");
    addFix("gradlew-create", "إنشاء gradlew يستخدم Gradle المثبّت", gradlewPath);
  }

  const localPropertiesPath = repoPathJoin(root, "local.properties");
  const localPropertiesText = paths.has(localPropertiesPath)
    ? await readRepoFileText(accessToken, owner, repoName, localPropertiesPath, branch) : null;
  if (paths.has(localPropertiesPath) && localPropertiesText == null) {
    // Binary or oversized file: leave it untouched.
  } else if (localPropertiesText == null) {
    addChange(localPropertiesPath, AUTOFIX_LOCAL_PROPERTIES, "100644");
    addFix("local-properties", "إضافة local.properties متوافق مع CI", localPropertiesPath);
  } else {
    const sdkLine = /^sdk\.dir=(.*)$/m.exec(localPropertiesText);
    if (sdkLine && !sdkLine[1].trim().startsWith("/")) {
      addChange(localPropertiesPath,
        localPropertiesText.replace(/^sdk\.dir=.*$/m, "# sdk.dir is provided by the build environment (ANDROID_HOME)."),
        "100644");
      addFix("local-properties-sdk", "تصحيح مسار sdk.dir غير الصالح", localPropertiesPath);
    }
  }

  const settingsKtsPath = repoPathJoin(root, "settings.gradle.kts");
  const settingsGroovyPath = repoPathJoin(root, "settings.gradle");
  const settingsPath = paths.has(settingsKtsPath) ? settingsKtsPath : (paths.has(settingsGroovyPath) ? settingsGroovyPath : null);
  const hasAppModule = paths.has(repoPathJoin(root, "app/build.gradle")) || paths.has(repoPathJoin(root, "app/build.gradle.kts"));
  if (!settingsPath && hasAppModule) {
    addChange(settingsGroovyPath, autofixSettingsFile(root, repository.name || repoName, true), "100644");
    addFix("settings-create", "إنشاء settings.gradle للمشروع", settingsGroovyPath);
  } else if (settingsPath) {
    const settingsText = await readRepoFileText(accessToken, owner, repoName, settingsPath, branch);
    if (typeof settingsText === "string") {
      let updated = settingsText;
      const isKts = settingsPath.endsWith(".kts");
      if (!/pluginManagement\s*\{/.test(updated)) {
        updated = "pluginManagement {\n    repositories {\n        google()\n        mavenCentral()\n        gradlePluginPortal()\n    }\n}\n" + updated;
      }
      if (!/dependencyResolutionManagement\s*\{/.test(updated)) {
        updated = updated.replace(/\s*$/, "") + "\n\ndependencyResolutionManagement {\n    repositories {\n        google()\n        mavenCentral()\n    }\n}\n";
      }
      const includesApp = /include\s*\(?\s*['"]:app['"]/.test(updated);
      if (hasAppModule && !includesApp) {
        updated = updated.replace(/\s*$/, "") + (isKts ? "\ninclude(\":app\")\n" : "\ninclude ':app'\n");
      }
      if (updated !== settingsText) {
        addChange(settingsPath, updated, "100644");
        addFix("settings-gradle", "إصلاح settings.gradle (المستودعات والموديولات)", settingsPath);
      }
    }
  }

  const gradlePropertiesPath = repoPathJoin(root, "gradle.properties");
  const propertiesText = paths.has(gradlePropertiesPath)
    ? await readRepoFileText(accessToken, owner, repoName, gradlePropertiesPath, branch) : null;
  const memoryFix = ensureGradleMemory(propertiesText);
  if (memoryFix && memoryFix !== propertiesText) {
    addChange(gradlePropertiesPath, memoryFix, "100644");
    addFix("gradle-memory", "رفع ذاكرة Gradle (JVM)", gradlePropertiesPath);
  }

  const workflowPath = ".github/workflows/android.yml";
  const workflowText = paths.has(workflowPath)
    ? await readRepoFileText(accessToken, owner, repoName, workflowPath, branch) : null;
  if (workflowText !== ANDROID_WORKFLOW) {
    addChange(workflowPath, ANDROID_WORKFLOW, "100644");
    addFix("workflow-update", workflowText == null
      ? "إضافة workflow بناء محدّث (gradlew، الذاكرة، اكتشاف APK)"
      : "تحديث workflow البناء بإصلاحات gradlew والذاكرة واكتشاف APK", workflowPath);
  }

  const commitSha = await commitRepoTextFiles(accessToken, owner, repoName, branch, changes,
    "Apply GitBuild autofix: gradlew, local.properties, settings, Gradle memory, workflow");
  return { commitSha, changes, fixes };
}

async function autoFixBuild(request, env, auth) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  if (!(await rateLimit(env, `github-autofix:${auth.deviceId}`, 5))) {
    return json({ error: "وصلت إلى حد الإصلاح التلقائي مؤقتًا — حاول بعد دقيقة" }, 429);
  }
  const body = await jsonBody(request);
  if (!body) return json({ error: "تعذّر قراءة بيانات الإصلاح التلقائي" }, 400);
  const repoName = String(body.repoName || "");
  if (!validRepoName(repoName)) return json({ error: "اسم المستودع غير صالح" }, 400);

  const owner = connection.login;
  let repository;
  try {
    repository = await getOwnedRepository(accessToken, owner, repoName);
  } catch (error) {
    return repoEditorError(error);
  }
  const branch = repository.default_branch || "main";

  let tree;
  try {
    const treeResult = await githubApi(accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
    tree = Array.isArray(treeResult.data && treeResult.data.tree) ? treeResult.data.tree : [];
  } catch (error) {
    return json({
      error: "تعذّر فحص ملفات المستودع لإصلاحها",
      detail: error.status ? `GitHub API HTTP ${error.status}` : "network",
    }, 502);
  }

  const located = locateRepoProject(tree);
  const hasSourceZip = located.paths.has("source.zip");
  if (!located.hasProject && !hasSourceZip) {
    return json({
      error: "لم نجد ملفات مشروع أندرويد في هذا المستودع. أعد رفع ملف ZIP ليبدأ البناء من جديد.",
      code: "missing_project",
      fixes: [],
    }, 409);
  }

  let result;
  try {
    result = await autoFixRepository(accessToken, owner, repoName, branch, repository, tree);
  } catch (error) {
    return json({
      error: "تعذّر حفظ إصلاحات المشروع في المستودع",
      detail: error.status ? `GitHub API HTTP ${error.status}` : "network",
      fixes: [],
    }, 502);
  }

  const fixes = result.fixes.map(fix => ({ ...fix, applied: true }));
  const requestedAt = new Date().toISOString();
  const buildKey = `build:${await storageId(env, `${auth.deviceId}:${owner}:${repoName}`)}`;
  await env.KV.put(buildKey, JSON.stringify({ requestedAt, runId: null, owner, repo: repoName }), { expirationTtl: 60 * 60 * 24 * 30 });

  fixes.push({ id: "retry-build", title: "إعادة تشغيل البناء بعد الإصلاح", detail: ".github/workflows/android.yml", applied: true });

  const actionsUrl = `${repository.html_url || `https://github.com/${owner}/${repoName}`}/actions`;
  try {
    await githubApi(accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/actions/workflows/android.yml/dispatches`,
      { method: "POST", body: JSON.stringify({ ref: branch }) });
  } catch (error) {
    return json({
      error: "طُبّقت الإصلاحات في المستودع، لكن تعذّر تشغيل GitHub Actions. افتح Actions وشغّل البناء يدويًا.",
      fixed: true,
      repo: repoName,
      fixes,
      commit: result.commitSha,
      files: result.changes.map(change => change.path),
      dispatched: false,
      actionsUrl,
      detail: error.status ? `GitHub API HTTP ${error.status}` : "network",
    }, 502);
  }

  return json({
    fixed: true,
    repo: repository.name || repoName,
    branch,
    projectRoot: located.root || ".",
    commit: result.commitSha,
    applied: fixes.length,
    files: result.changes.map(change => change.path),
    fixes,
    dispatched: true,
    actionsUrl,
    state: "queued",
  });
}

async function startBuild(request, env, auth) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  if (!(await rateLimit(env, `github-build:${auth.deviceId}`, 5))) {
    return json({ error: "وصلت إلى حد بدء البناء مؤقتًا — حاول بعد دقيقة" }, 429);
  }

  const body = await jsonBody(request);
  if (!body) return json({ error: "تعذّر قراءة بيانات البناء" }, 400);
  const repoName = String(body.repoName || "");
  if (!validRepoName(repoName)) return json({ error: "اسم المستودع غير صالح" }, 400);
  const source = estimateBase64Bytes(body.zipBase64);
  if (!source.valid || source.size < 4 || !source.text.startsWith("UEs")) {
    return json({ error: "ملف ZIP غير صالح أو فارغ — ارفع أرشيف ZIP حقيقيًا" }, 400);
  }
  if (source.size > MAX_SOURCE_BYTES) {
    return json({ error: `حجم ZIP يتجاوز الحد الحالي (${Math.floor(MAX_SOURCE_BYTES / 1048576)} MiB)` }, 413);
  }

  let repo;
  try {
    const created = await githubApi(accessToken, "/user/repos", {
      method: "POST",
      body: JSON.stringify({
        name: repoName,
        description: "Android project uploaded with GitBuild",
        private: Boolean(body.private),
        auto_init: true,
      }),
    });
    repo = created.data;
  } catch (error) {
    if (error.status === 422) return json({ error: "اسم المستودع مستخدم بالفعل أو لا يمكن إنشاؤه" }, 409);
    return githubError(error);
  }

  const branch = repo.default_branch || "main";
  const owner = connection.login;
  try {
    await putRepoContent(accessToken, owner, repoName, "source.zip", source.text,
      "Upload Android project source with GitBuild", branch);
    await putRepoContent(accessToken, owner, repoName, ".github/workflows/android.yml",
      encodeTextBase64(ANDROID_WORKFLOW), "Add real Android APK workflow", branch);
  } catch (error) {
    return json({
      error: "أُنشئ المستودع، لكن رفع ملف المشروع أو workflow لم يكتمل",
      repository: repo.html_url,
      actionsUrl: `${repo.html_url}/actions`,
      detail: error.status ? `GitHub API HTTP ${error.status}` : "network",
    }, error.status === 422 ? 413 : 502);
  }

  const requestedAt = new Date().toISOString();
  const buildKey = `build:${await storageId(env, `${auth.deviceId}:${owner}:${repoName}`)}`;
  await env.KV.put(buildKey, JSON.stringify({ requestedAt, runId: null, owner, repo: repoName }), { expirationTtl: 60 * 60 * 24 * 30 });
  try {
    await githubApi(accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/actions/workflows/android.yml/dispatches`,
      { method: "POST", body: JSON.stringify({ ref: branch }) });
  } catch (error) {
    return json({
      error: "تم رفع المشروع والـ workflow، لكن تعذّر تشغيل GitHub Actions. تحقق من إعدادات Actions وصلاحية workflow.",
      repository: repo.html_url,
      actionsUrl: `${repo.html_url}/actions`,
      detail: error.status ? `GitHub API HTTP ${error.status}` : "network",
    }, 502);
  }

  return json({
    created: true,
    repository: { name: repoName, fullName: repo.full_name, htmlUrl: repo.html_url, private: repo.private, branch },
    actionsUrl: `${repo.html_url}/actions`,
    sourceBytes: source.size,
    state: "queued",
  }, 201);
}

async function rebuildBuild(request, env, auth) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  if (!(await rateLimit(env, `github-rebuild:${auth.deviceId}`, 5))) {
    return json({ error: "وصلت إلى حد إعادة البناء مؤقتًا — حاول بعد دقيقة" }, 429);
  }

  const body = await jsonBody(request);
  if (!body) return json({ error: "تعذّر قراءة بيانات إعادة البناء" }, 400);
  const repoName = String(body.repoName || "");
  if (!validRepoName(repoName)) return json({ error: "اسم المستودع غير صالح" }, 400);
  const hasZip = body.zipBase64 != null && String(body.zipBase64) !== "";
  const iconOnly = body.iconOnly === true;
  let source = null;
  let archiveEntries = null;
  if (hasZip) {
    source = estimateBase64Bytes(body.zipBase64);
    if (!source.valid || source.size < 4 || !source.text.startsWith("UEs")) {
      return json({ error: "ملف ZIP غير صالح أو فارغ — ارفع أرشيف ZIP حقيقيًا" }, 400);
    }
    if (source.size > MAX_SOURCE_BYTES) {
      return json({ error: `حجم ZIP يتجاوز الحد الحالي (${Math.floor(MAX_SOURCE_BYTES / 1048576)} MiB)` }, 413);
    }
    source.bytes = decodeStandardBase64(source.text);
    if (!source.bytes || source.bytes.byteLength !== source.size) {
      return json({ error: "ملف ZIP غير صالح أو فارغ — ارفع أرشيف ZIP حقيقيًا" }, 400);
    }
    try {
      archiveEntries = extractRepositoryZip(source.bytes);
    } catch (error) {
      return json({ error: error.message || "ملف ZIP غير صالح أو تعذّر فك ضغطه" }, error.status || 400);
    }
  }

  const owner = connection.login;
  let repository;
  try {
    repository = await getOwnedRepository(accessToken, owner, repoName);
  } catch (error) {
    return repoEditorError(error);
  }

  const branch = repository.default_branch || "main";
  const workflowPath = ".github/workflows/android.yml";
  let updatedFiles = 0;
  try {
    if (source) {
      let entries = archiveEntries;
      if (iconOnly) {
        const originalBytes = await readSourceZipBytes(accessToken, owner, repoName, branch);
        if (!originalBytes) {
          return json({ error: MISSING_SOURCE_ZIP, code: "missing_source_zip" }, 409);
        }
        let originalEntries = [];
        try {
          originalEntries = extractRepositoryZip(originalBytes);
        } catch {
          originalEntries = [];
        }
        const previousByPath = new Map(originalEntries.map(entry => [entry.path, entry.bytes]));
        entries = entries.filter(entry => {
          const previous = previousByPath.get(entry.path);
          return !previous || !sameBytes(previous, entry.bytes);
        });
      }
      const update = await commitRepositoryZip(
        accessToken, owner, repoName, branch, entries);
      updatedFiles = update.updatedFiles;
    } else {
      const workflowSha = await getRepoContentSha(accessToken, owner, repoName, workflowPath, branch);
      const treeResult = await githubApi(accessToken,
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
      const tree = Array.isArray(treeResult.data && treeResult.data.tree) ? treeResult.data.tree : [];
      const located = locateRepoProject(tree);
      const hasSourceZip = tree.some(item => item && item.type === "blob" && item.path === "source.zip");
      if (!located.hasProject && !hasSourceZip) {
        return json({
          error: "لم نجد ملفات مشروع أندرويد في هذا المستودع. أعد رفع ملف ZIP ليبدأ البناء من جديد.",
          code: "missing_project",
        }, 409);
      }
      await putRepoContent(accessToken, owner, repoName, workflowPath,
        encodeTextBase64(ANDROID_WORKFLOW), "Update GitBuild Android workflow", branch, workflowSha);
    }
  } catch (error) {
    if (error && [400, 413, 415].includes(error.status)) return repoEditorError(error);
    return json({
      error: "تعذّر تحديث ملفات المشروع في المستودع لإعادة البناء",
      repository: repository.html_url,
      actionsUrl: `${repository.html_url}/actions`,
      detail: error.status ? `GitHub API HTTP ${error.status}` : "network",
    }, error.status === 404 ? 404 : ([409, 422].includes(error.status) ? 409 : 502));
  }

  const requestedAt = new Date().toISOString();
  const buildKey = `build:${await storageId(env, `${auth.deviceId}:${owner}:${repoName}`)}`;
  await env.KV.put(buildKey, JSON.stringify({ requestedAt, runId: null, owner, repo: repoName }), { expirationTtl: 60 * 60 * 24 * 30 });
  try {
    await githubApi(accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/actions/workflows/android.yml/dispatches`,
      { method: "POST", body: JSON.stringify({ ref: branch }) });
  } catch (error) {
    return json({
      error: hasZip
        ? "حُدّثت ملفات المستودع، لكن تعذّر تشغيل GitHub Actions. تحقق من إعدادات Actions وصلاحية workflow."
        : "حُدّث workflow، لكن تعذّر تشغيل GitHub Actions. تحقق من إعدادات Actions وصلاحية workflow.",
      repository: repository.html_url,
      actionsUrl: `${repository.html_url}/actions`,
      detail: error.status ? `GitHub API HTTP ${error.status}` : "network",
    }, 502);
  }

  return json({
    rebuilt: true,
    reusedExistingSource: !source,
    iconOnly,
    repository: {
      name: repository.name || repoName,
      fullName: repository.full_name || `${owner}/${repoName}`,
      htmlUrl: repository.html_url || `https://github.com/${owner}/${repoName}`,
      private: Boolean(repository.private),
      branch,
    },
    actionsUrl: `${repository.html_url || `https://github.com/${owner}/${repoName}`}/actions`,
    sourceBytes: source ? source.size : null,
    updatedFiles: source ? updatedFiles : 0,
    state: "queued",
  });
}

const MISSING_SOURCE_ZIP = "لا يوجد source.zip في هذا المستودع. أعد رفع ملف ZIP لتطبيق الأيقونة.";

async function readSourceZipBytes(accessToken, owner, repoName, branch) {
  try {
    const result = await githubApi(accessToken,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/contents/source.zip?ref=${encodeURIComponent(branch)}`);
    const file = result.data;
    if (!file || file.type !== "file") return null;
    if (Number(file.size) > MAX_SOURCE_BYTES) return null;
    if (file.encoding === "base64" && typeof file.content === "string" && file.content) {
      return decodeStandardBase64(file.content);
    }
    if (typeof file.download_url === "string" && file.download_url) {
      const download = await fetch(file.download_url, {
        headers: { Accept: "application/octet-stream", "User-Agent": "GitBuild-Cloudflare-Worker" },
        redirect: "follow",
      });
      if (!download.ok) return null;
      const bytes = new Uint8Array(await download.arrayBuffer());
      return bytes.byteLength ? bytes : null;
    }
    return null;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

function sameBytes(left, right) {
  if (!left || !right || left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index++) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

async function downloadSourceZip(request, env, auth, url) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  const repoName = url.searchParams.get("repo") || "";
  if (!validRepoName(repoName)) return json({ error: "اسم المستودع غير صالح" }, 400);

  try {
    const repository = await getOwnedRepository(accessToken, connection.login, repoName);
    const branch = repository.default_branch || "main";
    const bytes = await readSourceZipBytes(accessToken, connection.login, repoName, branch);
    if (!bytes || !bytes.byteLength) return json({ error: MISSING_SOURCE_ZIP, code: "missing_source_zip" }, 404);
    if (bytes.byteLength > MAX_SOURCE_BYTES) {
      return json({ error: `حجم source.zip يتجاوز الحد الحالي (${Math.floor(MAX_SOURCE_BYTES / 1048576)} MiB)` }, 413);
    }
    return new Response(bytes, {
      status: 200,
      headers: {
        ...CORS,
        "Content-Type": "application/zip",
        "Content-Length": String(bytes.byteLength),
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return githubError(error);
  }
}

async function getWorkflowRuns(accessToken, owner, repo) {
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/workflows/android.yml/runs?per_page=10`;
  const result = await githubApi(accessToken, path);
  return result.data && Array.isArray(result.data.workflow_runs) ? result.data.workflow_runs : [];
}

async function buildStatus(request, env, auth, url) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  const repoName = url.searchParams.get("repo") || "";
  if (!validRepoName(repoName)) return json({ error: "اسم المستودع غير صالح" }, 400);
  const buildKey = `build:${await storageId(env, `${auth.deviceId}:${connection.login}:${repoName}`)}`;
  const buildInfo = await env.KV.get(buildKey, "json");
  try {
    const runs = await getWorkflowRuns(accessToken, connection.login, repoName);
    let run = null;
    if (buildInfo && buildInfo.runId) run = runs.find(candidate => candidate.id === buildInfo.runId) || null;
    if (!run && buildInfo && buildInfo.requestedAt) {
      const marker = Date.parse(buildInfo.requestedAt) - 10000;
      run = runs.find(candidate => Date.parse(candidate.created_at) >= marker) || null;
    }
    if (!run) run = runs[0] || null;
    if (!run) return json({ state: "queued", run: null, actionsUrl: `https://github.com/${connection.login}/${repoName}/actions` });

    if (buildInfo && !buildInfo.runId) {
      buildInfo.runId = run.id;
      await env.KV.put(buildKey, JSON.stringify(buildInfo), { expirationTtl: 60 * 60 * 24 * 30 });
    }

    let artifact = null;
    if (run.status === "completed" && run.conclusion === "success") {
      try {
        const artifacts = await githubApi(accessToken,
          `/repos/${encodeURIComponent(connection.login)}/${encodeURIComponent(repoName)}/actions/runs/${run.id}/artifacts`);
        const found = (artifacts.data && artifacts.data.artifacts || []).find(item => item.name === "GitBuild-apk" && !item.expired);
        if (found) artifact = { id: found.id, name: found.name, sizeInBytes: found.size_in_bytes, expiresAt: found.expires_at };
      } catch { /* status remains available if listing artifacts is temporarily unavailable */ }
    }

    let jobRecords = null;
    let jobs = [];
    let steps = [];
    if (run.id) {
      try {
        const jobResult = await githubApi(accessToken,
          `/repos/${encodeURIComponent(connection.login)}/${encodeURIComponent(repoName)}/actions/runs/${run.id}/jobs?per_page=50`);
        jobRecords = jobResult.data && Array.isArray(jobResult.data.jobs) ? jobResult.data.jobs : [];
        jobs = jobRecords.map(job => ({
          id: job.id,
          name: job.name,
          status: job.status,
          conclusion: job.conclusion,
          startedAt: job.started_at,
          completedAt: job.completed_at,
          htmlUrl: job.html_url,
          steps: (job.steps || []).map(step => ({
            number: step.number,
            name: step.name,
            status: step.status,
            conclusion: step.conclusion,
            startedAt: step.started_at,
            completedAt: step.completed_at,
          })),
        }));
        steps = jobs.flatMap(job => job.steps.map(step => ({
          ...step,
          jobName: job.name,
          jobStatus: job.status,
          jobConclusion: job.conclusion,
        })));
      } catch { /* workflow status can still be shown without per-step details */ }
    }

    const state = run.status === "completed" ? (run.conclusion || "completed") : run.status;
    let failureDetails = null;
    if (run.status === "completed" && state !== "success") {
      failureDetails = await getWorkflowFailureDetails(
        accessToken, connection.login, repoName, jobRecords, jobRecords === null);
    }

    return json({
      state,
      run: {
        id: run.id,
        number: run.run_number,
        status: run.status,
        conclusion: run.conclusion,
        createdAt: run.created_at,
        updatedAt: run.updated_at,
        htmlUrl: run.html_url,
      },
      jobs,
      steps,
      artifact,
      failureDetails,
      actionsUrl: run.html_url,
    });
  } catch (error) {
    return githubError(error);
  }
}

async function downloadArtifact(request, env, auth, url) {
  const { connection, accessToken } = await getGithubConnection(auth, env);
  if (!connection) return json({ error: "اربط حساب GitHub أولًا" }, 409);
  const repoName = url.searchParams.get("repo") || "";
  const runId = url.searchParams.get("runId") || "";
  if (!validRepoName(repoName) || !/^\d{1,20}$/.test(runId)) return json({ error: "بيانات تنزيل غير صالحة" }, 400);

  try {
    const artifactsResult = await githubApi(accessToken,
      `/repos/${encodeURIComponent(connection.login)}/${encodeURIComponent(repoName)}/actions/runs/${runId}/artifacts`);
    const artifact = (artifactsResult.data && artifactsResult.data.artifacts || []).find(item => item.name === "GitBuild-apk" && !item.expired);
    if (!artifact) return json({ error: "لم يُعثر على APK جاهز. قد يكون البناء فشل أو انتهت مدة حفظ الـ artifact" }, 404);

    const response = await fetch(`${GH_API}/repos/${encodeURIComponent(connection.login)}/${encodeURIComponent(repoName)}/actions/artifacts/${artifact.id}/zip`, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${accessToken}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "GitBuild-Cloudflare-Worker",
      },
    });
    if (!response.ok) throw Object.assign(new Error(`Artifact download HTTP ${response.status}`), { status: response.status });
    return new Response(response.body, {
      status: 200,
      headers: {
        ...CORS,
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${repoName}-apk-artifact.zip"`,
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    return githubError(error);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
    if (url.pathname === "/health" && request.method === "GET") {
      return json({ ok: true, service: "gitbuild-activation" });
    }
    if (url.pathname === "/activate" && request.method === "POST") return activate(request, env);
    if (url.pathname === "/verify" && request.method === "POST") return verifyActivation(request, env);

    if (url.pathname === "/owner/devices" || url.pathname === "/owner/user-code" || url.pathname.startsWith("/owner/devices/")) {
      const auth = await authenticate(request, env);
      if (auth.error) return json({ error: auth.error, code: auth.code || "session_invalid" }, auth.status || 500);
      let response;
      if (url.pathname === "/owner/devices" && request.method === "GET") response = await listOwnerDevices(request, env, auth);
      else if (url.pathname === "/owner/user-code" && request.method === "POST") response = await changeUserCode(request, env, auth);
      else {
        const deviceMatch = url.pathname.match(/^\/owner\/devices\/([A-Za-z0-9_-]{30,64})$/);
        if (deviceMatch && request.method === "POST") response = await toggleOwnerDevice(request, env, auth, deviceMatch[1]);
        else response = json({ error: "غير موجود" }, 404);
      }
      return withSessionRefresh(auth, response);
    }

    if (url.pathname.startsWith("/github/")) {
      const auth = await authenticate(request, env);
      if (auth.error) return json({ error: auth.error, code: auth.code || "session_invalid" }, auth.status || 500);
      let response;
      if (url.pathname === "/github/connect" && request.method === "POST") response = await connectGithub(request, env, auth);
      else if (url.pathname === "/github/status" && request.method === "GET") response = await githubStatus(request, env, auth);
      else if (url.pathname === "/github/disconnect" && request.method === "POST") response = await disconnectGithub(request, env, auth);
      else if (url.pathname === "/github/repos" && request.method === "GET") response = await listRepos(request, env, auth);
      else if (url.pathname === "/github/repos/check" && request.method === "GET") response = await checkRepoName(request, env, auth, url);
      else if (url.pathname === "/github/files" && request.method === "GET") response = await listRepoFiles(request, env, auth, url);
      else if (url.pathname === "/github/file" && request.method === "GET") response = await readRepoFile(request, env, auth, url);
      else if (url.pathname === "/github/file" && request.method === "POST") response = await saveRepoFile(request, env, auth);
      else if (url.pathname === "/github/build" && request.method === "POST") response = await startBuild(request, env, auth);
      else if (url.pathname === "/github/rebuild" && request.method === "POST") response = await rebuildBuild(request, env, auth);
      else if (url.pathname === "/github/autofix" && request.method === "POST") response = await autoFixBuild(request, env, auth);
      else if (url.pathname === "/github/build-status" && request.method === "GET") response = await buildStatus(request, env, auth, url);
      else if (url.pathname === "/github/artifact" && request.method === "GET") response = await downloadArtifact(request, env, auth, url);
      else if (url.pathname === "/github/source" && request.method === "GET") response = await downloadSourceZip(request, env, auth, url);
      else response = json({ error: "غير موجود" }, 404);
      return withSessionRefresh(auth, response);
    }
    return json({ error: "غير موجود" }, 404);
  },
};
