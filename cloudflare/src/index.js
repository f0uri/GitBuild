// GitBuild activation-code sync + GitHub backend Worker.
// Source of truth for activation codes and per-device status, stored in KV.
// Codes are never stored in plain text: only their SHA-256 hashes are compared.
// The GitHub access token is stored AES-GCM-encrypted in KV, never in plain text.
// Endpoints:
//   GET  /health                         -> { ok: true }
//   POST /activate  { code, device_id, device_name }
//                                        -> { ok, role: "owner"|"user", token } or 401 / 403
//   GET  /github/status                  -> { connected, account? }
//   POST /github/device/start            -> { flowId, userCode, verificationUri, expiresIn }
//   POST /github/device/poll { flowId }  -> { status: "connected"|"pending", ... }
//   POST /github/disconnect              -> { ok: true }
//   GET  /github/repos/check?name=       -> { available }
//   GET  /github/repos                   -> { repos: [...] }
//   POST /github/build { repoName, private, zipBase64 }
//                                        -> { repository, actionsUrl }
//   GET  /github/build-status?repo=      -> { state, run, jobs, actionsUrl, artifact? }
//   GET  /github/artifact?repo=&runId=   -> artifact ZIP bytes
//   GET  /github/files?repo=            -> { files, branch, truncated }
//   GET  /github/file?repo=&path=       -> { path, sha, size, content }
//   POST /github/file { repo, path, content, message }
//   POST /github/autofix { repoName, log? }
//                                        -> { fixed, fix?, message, actionsUrl? }
//   GET  /devices                        (admin) -> list of devices
//   POST /device/:id/disable             (admin)
//   POST /device/:id/enable              (admin)
//   POST /change-user-code { new_code }   (admin)
//   POST /global { enabled: true|false } (admin)
// Admin endpoints require header: X-Admin-Secret: <ADMIN_SECRET>
// or X-Admin-Code: <owner activation code>. /github/* endpoints require
// header: Authorization: Bearer <session token from /activate>.

const GH_API = "https://api.github.com";
const GH_DEVICE_CODE_URL = "https://github.com/login/oauth/device/code";
const GH_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GH_SCOPE = "repo workflow";
const SESSION_TTL_SECONDS = 30 * 24 * 3600; // 30 days; sliding refresh on every use keeps an active device signed in

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function randomHex(bytes) {
  const a = new Uint8Array(bytes);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(str) {
  const s = String(str).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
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

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization,X-Admin-Code,X-Admin-Secret",
};

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS },
  });
}

async function getUserCodeHash(env) {
  // A changed user code (stored in KV) takes precedence over the secret.
  const kvHash = await env.ACTIVATION_KV.get("config:user_code_hash");
  return kvHash || env.USER_CODE_HASH || "";
}

async function getGlobalEnabled(env) {
  const v = await env.ACTIVATION_KV.get("config:global_enabled");
  return v !== "false";
}

// ---- session tokens (issued by /activate, used by /github/*) ----
async function mintSession(env, deviceId, role) {
  const token = randomHex(32);
  await env.ACTIVATION_KV.put(
    `session:${token}`,
    JSON.stringify({ device_id: deviceId, role, exp: Date.now() + SESSION_TTL_SECONDS * 1000 }),
    { expirationTtl: SESSION_TTL_SECONDS }
  );
  return token;
}

async function getSession(request, env) {
  const auth = request.headers.get("Authorization") || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!token) return null;
  const s = await env.ACTIVATION_KV.get(`session:${token}`, "json");
  if (!s || !s.device_id || Date.now() > (s.exp || 0)) return null;
  // Sliding refresh: every successful use extends the session by the full TTL,
  // so a device that keeps using the app never has to re-enter the code.
  const refreshed = { device_id: s.device_id, role: s.role, exp: Date.now() + SESSION_TTL_SECONDS * 1000 };
  try {
    await env.ACTIVATION_KV.put(`session:${token}`, JSON.stringify(refreshed), { expirationTtl: SESSION_TTL_SECONDS });
  } catch { /* a refresh failure must not break the current call */ }
  return refreshed;
}

// ---- GitHub API helpers ----
async function ghFetch(token, path, options = {}) {
  const headers = new Headers(options.headers || {});
  headers.set("Authorization", `Bearer ${token}`);
  headers.set("Accept", "application/vnd.github+json");
  headers.set("User-Agent", "GitBuild/1.0");
  headers.set("X-GitHub-Api-Version", "2022-11-28");
  const res = await fetch(`${GH_API}${path}`, { ...options, headers });
  let data = null;
  const text = await res.text();
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  return { status: res.status, ok: res.ok, data };
}

function ghError(status, data) {
  if (status === 401) return { status: 401, error: "انتهى إذن GitHub — افصل الحساب ثم اربطه من جديد" };
  if (status === 403) return { status: 403, error: "رفض GitHub العملية. تأكد من أذونات repo وworkflow ومن تفعيل GitHub Actions للحساب" };
  if (status === 404) return { status: 404, error: "المستودع أو البناء غير موجود في حساب GitHub المرتبط" };
  if (status === 422) return { status: 422, error: (data && data.message) || "رفض GitHub البيانات المرسلة" };
  return { status: status || 502, error: "تعذّر تنفيذ الطلب عبر GitHub API" };
}

async function getGhConnection(env, deviceId) {
  const rec = await env.ACTIVATION_KV.get(`gh:${deviceId}`, "json");
  if (!rec || !rec.token_enc) return null;
  try {
    const token = await decryptString(env, rec.token_enc);
    return { token, login: rec.login || "" };
  } catch {
    return null;
  }
}

async function putGhConnection(env, deviceId, token, login) {
  await env.ACTIVATION_KV.put(
    `gh:${deviceId}`,
    JSON.stringify({ token_enc: await encryptString(env, token), login, connected_at: new Date().toISOString() })
  );
}

async function requireGh(env, deviceId) {
  const conn = await getGhConnection(env, deviceId);
  if (!conn) return { error: "اربط حساب GitHub أولًا", status: 401 };
  return { conn };
}

// ---- Build failure details (for /github/build-status) ----
// GitHub returns run logs as a ZIP archive (one .txt file per job).
// We parse the ZIP, extract the failed job's log and return the tail
// of the failed step, with secrets redacted. No npm dependency:
// ZIP entries are stored (method 0) or raw-deflated (method 8),
// and Workers provide DecompressionStream('deflate-raw').
function zipFindEocd(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const min = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (view.getUint32(i, true) === 0x06054b50) return i;
  }
  return -1;
}

async function zipExtract(bytes, wantName) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = zipFindEocd(bytes);
  if (eocd < 0) return null;
  const total = view.getUint16(eocd + 10, true);
  const cdOffset = view.getUint32(eocd + 16, true);
  let pos = cdOffset;
  let picked = null;
  for (let n = 0; n < total; n++) {
    if (view.getUint32(pos, true) !== 0x02014b50) break;
    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const uncompSize = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = new TextDecoder().decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    if (name.toLowerCase().endsWith(".txt")) {
      // The full job log is by far the largest text file in the archive;
      // prefer it over any smaller text entry, unless the exact name matches.
      if (name.toLowerCase() === wantName.toLowerCase()) { picked = { method, compSize, localOffset }; break; }
      if (!picked || uncompSize > picked.uncompSize) picked = { method, compSize, localOffset, uncompSize };
    }
    pos += 46 + nameLen + extraLen + commentLen;
  }
  if (!picked) return null;
  const lh = picked.localOffset;
  if (view.getUint32(lh, true) !== 0x04034b50) return null;
  const lhNameLen = view.getUint16(lh + 26, true);
  const lhExtraLen = view.getUint16(lh + 28, true);
  const dataStart = lh + 30 + lhNameLen + lhExtraLen;
  const comp = bytes.subarray(dataStart, dataStart + picked.compSize);
  let raw;
  if (picked.method === 0) raw = comp;
  else if (picked.method === 8) {
    const ds = new DecompressionStream("deflate-raw");
    const out = await new Response(new Blob([comp]).stream().pipeThrough(ds)).arrayBuffer();
    raw = new Uint8Array(out);
  } else return null;
  return new TextDecoder().decode(raw);
}

function redactSecrets(text, token) {
  let out = text || "";
  if (token) out = out.split(token).join("[redacted]");
  out = out.replace(/gho_[A-Za-z0-9_]{20,}/g, "[redacted]");
  out = out.replace(/ghp_[A-Za-z0-9]{20,}/g, "[redacted]");
  out = out.replace(/github_pat_[A-Za-z0-9_]{20,}/g, "[redacted]");
  out = out.replace(/ghu_[A-Za-z0-9_]{20,}/g, "[redacted]");
  out = out.replace(/ghs_[A-Za-z0-9_]{20,}/g, "[redacted]");
  out = out.replace(/ghr_[A-Za-z0-9_]{20,}/g, "[redacted]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._\-~+/=]{20,}/gi, "Bearer [redacted]");
  return out;
}

function failureLogTail(logText, stepName) {
  const lines = (logText || "").split(/\r?\n/).filter((l) => l.trim() !== "");
  if (!lines.length) return "";
  let start = 0;
  if (stepName) {
    const needle = stepName.toLowerCase();
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].toLowerCase().includes(needle)) { start = i; break; }
    }
  }
  // If the step name was not found, anchor the tail on the error line
  // so post-job cleanup does not push the real error out of view.
  if (start === 0) {
    for (let i = lines.length - 1; i >= 0; i--) {
      if (lines[i].includes("##[error]")) { start = Math.max(0, i - 15); break; }
    }
  }
  return lines.slice(start).slice(-50).join("\n").slice(-8000);
}

async function getFailureDetails(gh, repoName, run, rawJobs) {
  const failedJob = (rawJobs || []).find((j) => j.conclusion === "failure") || null;
  if (!failedJob) return null;
  const failedStep = ((failedJob.steps || []).find((s) => s.conclusion === "failure")) || null;
  const base = {
    jobName: failedJob.name || "",
    stepName: failedStep ? failedStep.name || "" : "",
    jobConclusion: failedJob.conclusion || "failure",
    stepConclusion: failedStep ? failedStep.conclusion || "failure" : "failure",
    log: "",
    logMessage: "لم يتوفر سجل هذه الخطوة من GitHub Actions.",
  };
  try {
    const res = await fetch(`${GH_API}/repos/${gh.login}/${encodeURIComponent(repoName)}/actions/runs/${run.id}/logs`, {
      headers: { Authorization: `Bearer ${gh.token}`, Accept: "application/vnd.github+json", "User-Agent": "GitBuild/1.0" },
      redirect: "follow",
    });
    if (!res.ok) return base;
    const buf = await res.arrayBuffer();
    if (!buf || buf.byteLength > 8 * 1024 * 1024) return base;
    const logText = await zipExtract(new Uint8Array(buf), `${failedJob.name}.txt`);
    if (!logText) return base;
    const tail = failureLogTail(logText, base.stepName);
    if (!tail) return base;
    base.log = redactSecrets(tail, gh.token);
    base.logMessage = "";
    return base;
  } catch {
    return base;
  }
}

// Generic Android workflow written into every user repo built by the app.
// It unzips source.zip, builds the debug APK and uploads it as GitBuild-apk.
const ANDROID_WORKFLOW_YML = [
  "name: android",
  "on:",
  "  workflow_dispatch:",
  "jobs:",
  "  build:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - name: Unzip source",
  "        run: |",
  "          unzip -o source.zip -d . || true",
  "          rm -f source.zip",
  "          find . -name local.properties -delete || true",
  "      - name: Set up JDK 17",
  "        uses: actions/setup-java@v4",
  "        with:",
  "          distribution: temurin",
  "          java-version: '17'",
  "      - name: Set up Gradle",
  "        uses: gradle/actions/setup-gradle@v3",
  "        with:",
  "          gradle-version: '8.10'",
  "      - name: Build debug APK",
  "        run: |",
  "          set -e",
  "          export GRADLE_OPTS=\"-Xmx4096m\"",
  "          GRADLEW=$(find . -maxdepth 3 -name gradlew -type f | head -n 1)",
  "          if [ -n \"$GRADLEW\" ]; then",
  "            echo \"Using Gradle wrapper: $GRADLEW\"",
  "            cd \"$(dirname \"$GRADLEW\")\"",
  "            chmod +x gradlew",
  "            sed -i 's/\\r$//' gradlew || true",
  "            if ! ./gradlew assembleDebug --stacktrace; then",
  "              echo \"Wrapper build failed - retrying with installed Gradle\"",
  "              gradle assembleDebug --stacktrace",
  "            fi",
  "          else",
  "            echo \"gradlew not found - building with installed Gradle\"",
  "            PROJ=$(dirname \"$(find . -maxdepth 3 -name 'settings.gradle*' -type f | head -n 1)\")",
  "            if [ -n \"$PROJ\" ] && [ \"$PROJ\" != \".\" ]; then cd \"$PROJ\"; fi",
  "            gradle assembleDebug --stacktrace",
  "          fi",
  "      - name: Upload APK",
  "        uses: actions/upload-artifact@v4",
  "        with:",
  "          name: GitBuild-apk",
  "          path: |",
  "            **/build/outputs/apk/*/*.apk",
  "          if-no-files-found: error",
  "",
].join("\n");

function b64encode(str) {
  return btoa(String(str).split("").map((c) => String.fromCharCode(c.charCodeAt(0) & 0xff)).join(""));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    // CORS preflight (the app calls from a file:// WebView, so the
    // browser sends OPTIONS first and blocks the call without these).
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS });
    }

    if (request.method === "GET" && path === "/health") {
      return json({ ok: true, service: "gitbuild-activation" });
    }

    if (request.method === "POST" && path === "/activate") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ ok: false, error: "bad_json" }, 400);
      }
      const code = String(body.code || "").trim().toUpperCase();
      const deviceId = String(body.device_id || "");
      const deviceName = String(body.device_name || "");
      if (!code || !deviceId) return json({ ok: false, error: "missing_fields" }, 400);

      if (!(await getGlobalEnabled(env))) {
        return json({ ok: false, error: "app_disabled" }, 403);
      }

      const deviceKey = `devices:${deviceId}`;
      const device = await env.ACTIVATION_KV.get(deviceKey, "json");

      // A device disabled by the owner stays locked, even with a correct code.
      if (device && device.status === "disabled") {
        return json({ ok: false, error: "device_blocked" }, 403);
      }

      // Brute-force guard: 5 wrong codes in 10 minutes locks the device for 30s.
      const failKey = `fails:${deviceId}`;
      const fails = (await env.ACTIVATION_KV.get(failKey, "json")) || { count: 0, until: 0 };
      if (Date.now() < fails.until) {
        return json({ ok: false, error: "locked_try_later" }, 429);
      }

      const codeHash = await sha256Hex(code);
      let role = null;
      if (env.OWNER_CODE_HASH && codeHash === env.OWNER_CODE_HASH) role = "owner";
      else if (codeHash === (await getUserCodeHash(env))) role = "user";

      if (!role) {
        const count = fails.count + 1;
        const until = count >= 5 ? Date.now() + 30000 : 0;
        await env.ACTIVATION_KV.put(failKey, JSON.stringify({ count: count >= 5 ? 0 : count, until }), {
          expirationTtl: 600,
        });
        return json({ ok: false, error: "wrong_code" }, 401);
      }

      await env.ACTIVATION_KV.put(failKey, JSON.stringify({ count: 0, until: 0 }), { expirationTtl: 600 });

      // Bind the code to the first device that activates with it.
      const now = new Date().toISOString();
      const record = device || { id: deviceId, name: deviceName, first_seen: now, status: "enabled" };
      record.last_seen = now;
      record.role = role;
      if (deviceName) record.name = deviceName;
      await env.ACTIVATION_KV.put(deviceKey, JSON.stringify(record));

      // Session token for the GitHub backend (the app sends it as Bearer).
      const token = await mintSession(env, deviceId, role);
      return json({ ok: true, role, device_id: deviceId, token });
    }

    // ---- GitHub backend (session token required) ----
    if (path.startsWith("/github/")) {
      const session = await getSession(request, env);
      if (!session) {
        return json({ ok: false, error: "انتهت جلسة التفعيل — أعد إدخال كود التفعيل" }, 401);
      }
      const deviceId = session.device_id;

      if (request.method === "GET" && path === "/github/status") {
        const conn = await getGhConnection(env, deviceId);
        if (!conn) return json({ connected: false });
        return json({ connected: true, account: { login: conn.login } });
      }

      // The app does the GitHub device flow itself (native Android HTTP, from
      // the phone) because github.com/login/oauth/* rejects requests from
      // cloud servers (HTTP 422). The app then sends the access token here.
      if (request.method === "POST" && path === "/github/connect") {
        const body = await request.json().catch(() => ({}));
        const accessToken = String(body.access_token || "");
        if (!accessToken) return json({ ok: false, error: "رمز GitHub مفقود" }, 400);
        const meRes = await ghFetch(accessToken, "/user");
        if (!meRes.ok || !meRes.data || !meRes.data.login) {
          return json({ ok: false, error: "رمز GitHub غير صالح — أعد الربط" }, 401);
        }
        await putGhConnection(env, deviceId, accessToken, meRes.data.login);
        return json({ ok: true, account: { login: meRes.data.login } });
      }

      if (request.method === "POST" && path === "/github/device/start") {
        if (!env.GITHUB_CLIENT_ID) return json({ ok: false, error: "خادم GitHub غير مهيأ" }, 500);
        const params = new URLSearchParams({ client_id: env.GITHUB_CLIENT_ID, scope: GH_SCOPE });
        const res = await fetch(GH_DEVICE_CODE_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "GitBuild/1.0" },
          body: params.toString(),
        });
        const rawBody = await res.text().catch(() => "");
        let data = {};
        try { data = JSON.parse(rawBody); } catch (_) {}
        if (!res.ok || !data.device_code) {
          return json({ ok: false, error: "لم يستطع GitHub بدء تفويض الجهاز (github_http_" + res.status + ")" }, 502);
        }
        const flowId = randomHex(16);
        await env.ACTIVATION_KV.put(
          `ghflow:${flowId}`,
          JSON.stringify({ device_code: data.device_code, device_id: deviceId, interval: data.interval || 5 }),
          { expirationTtl: Math.min(data.expires_in || 900, 900) }
        );
        return json({
          flowId,
          userCode: data.user_code,
          verificationUri: data.verification_uri || "https://github.com/login/device",
          expiresIn: data.expires_in || 900,
        });
      }

      if (request.method === "POST" && path === "/github/device/poll") {
        const body = await request.json().catch(() => ({}));
        const flowId = String(body.flowId || "");
        const flow = flowId ? await env.ACTIVATION_KV.get(`ghflow:${flowId}`, "json") : null;
        if (!flow || flow.device_id !== deviceId) {
          return json({ ok: false, error: "انتهت جلسة الربط — ابدأ الربط من جديد" }, 400);
        }
        const params = new URLSearchParams({
          client_id: env.GITHUB_CLIENT_ID,
          device_code: flow.device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        });
        const res = await fetch(GH_ACCESS_TOKEN_URL, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json", "User-Agent": "GitBuild/1.0" },
          body: params.toString(),
        });
        const data = await res.json().catch(() => ({}));
        if (data.error === "authorization_pending") {
          return json({ status: "pending", retryAfter: flow.interval || 5 });
        }
        if (data.error === "slow_down") {
          return json({ status: "pending", retryAfter: (flow.interval || 5) + 5 });
        }
        if (data.error === "expired_token") {
          await env.ACTIVATION_KV.delete(`ghflow:${flowId}`);
          return json({ ok: false, error: "انتهت صلاحية رمز الربط — ابدأ الربط من جديد" }, 400);
        }
        if (!data.access_token) {
          return json({ ok: false, error: "لم يكتمل ربط GitHub" }, 400);
        }
        if (!env.TOKEN_ENCRYPTION_KEY) {
          return json({ ok: false, error: "خادم GitHub غير مهيأ بعد" }, 500);
        }
        const me = await ghFetch(data.access_token, "/user");
        if (!me.ok) {
          const e = ghError(me.status, me.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        const login = me.data.login;
        await env.ACTIVATION_KV.put(
          `gh:${deviceId}`,
          JSON.stringify({ token_enc: await encryptString(env, data.access_token), login, connected_at: new Date().toISOString() })
        );
        await env.ACTIVATION_KV.delete(`ghflow:${flowId}`);
        return json({ status: "connected", account: { login } });
      }

      if (request.method === "POST" && path === "/github/disconnect") {
        await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
        return json({ ok: true });
      }

      // All remaining GitHub calls need a linked account.
      const need = await requireGh(env, deviceId);
      if (need.error) return json({ ok: false, error: need.error }, need.status);
      const gh = need.conn;

      if (request.method === "GET" && path === "/github/repos/check") {
        const name = String(url.searchParams.get("name") || "").trim();
        if (!name) return json({ ok: false, error: "bad_request" }, 400);
        const r = await ghFetch(gh.token, `/repos/${encodeURIComponent(gh.login)}/${encodeURIComponent(name)}`);
        if (r.status === 404) return json({ available: true });
        if (!r.ok) {
          const e = ghError(r.status, r.data);
          if (r.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        return json({ available: false });
      }

      if (request.method === "GET" && path === "/github/repos") {
        const r = await ghFetch(gh.token, "/user/repos?per_page=100&sort=updated");
        if (!r.ok) {
          const e = ghError(r.status, r.data);
          if (r.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        const repos = (r.data || []).map((repo) => ({
          name: repo.name,
          htmlUrl: repo.html_url,
          private: repo.private,
          updatedAt: repo.updated_at,
          defaultBranch: repo.default_branch,
          description: repo.description,
        }));
        return json({ repos });
      }

      if (request.method === "POST" && path === "/github/build") {
        const body = await request.json().catch(() => ({}));
        const repoName = String(body.repoName || "").trim();
        const isPrivate = body.private === true;
        const zipBase64 = String(body.zipBase64 || "");
        if (!repoName || !zipBase64) return json({ ok: false, error: "bad_request" }, 400);
        // 1) Create the repository.
        const created = await ghFetch(gh.token, "/user/repos", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: repoName, private: isPrivate, auto_init: true }),
        });
        if (!created.ok) {
          const e = ghError(created.status, created.data);
          if (created.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        const repo = created.data;
        const fullName = repo.full_name;
        // 2) Commit source.zip + the Android workflow.
        const putFile = async (filePath, contentB64, message) => {
          return ghFetch(gh.token, `/repos/${fullName}/contents/${filePath}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message, content: contentB64, branch: repo.default_branch || "main" }),
          });
        };
        const zipPut = await putFile("source.zip", zipBase64, "Add source.zip via GitBuild");
        if (!zipPut.ok) {
          const e = ghError(zipPut.status, zipPut.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        const ymlPut = await putFile(
          ".github/workflows/android.yml",
          b64encode(ANDROID_WORKFLOW_YML),
          "Add Android build workflow via GitBuild"
        );
        if (!ymlPut.ok) {
          const e = ghError(ymlPut.status, ymlPut.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        // 3) Dispatch the workflow (retry once: GitHub needs a moment to register it).
        let dispatched = await ghFetch(gh.token, `/repos/${fullName}/actions/workflows/android.yml/dispatches`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ref: repo.default_branch || "main" }),
        });
        if (!dispatched.ok && (dispatched.status === 404 || dispatched.status === 422)) {
          await sleep(4000);
          dispatched = await ghFetch(gh.token, `/repos/${fullName}/actions/workflows/android.yml/dispatches`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ref: repo.default_branch || "main" }),
          });
        }
        if (!dispatched.ok && dispatched.status !== 204) {
          const e = ghError(dispatched.status, dispatched.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        return json({
          repository: { name: repo.name, htmlUrl: repo.html_url, fullName, private: repo.private },
          actionsUrl: `https://github.com/${fullName}/actions`,
        });
      }

      // Rebuild an existing repo: replace source.zip + the workflow in the
      // same repo and re-dispatch. Used by the app's one-tap rebuild.
      if (request.method === "POST" && path === "/github/rebuild") {
        const body = await request.json().catch(() => ({}));
        const repoName = String(body.repoName || "").trim();
        const zipBase64 = String(body.zipBase64 || "");
        if (!repoName || !zipBase64) return json({ ok: false, error: "bad_request" }, 400);
        const fullName = `${gh.login}/${repoName}`;
        const repoRes = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}`);
        if (!repoRes.ok) {
          const e = ghError(repoRes.status, repoRes.data);
          if (repoRes.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        const branch = repoRes.data.default_branch || "main";
        const putFile = async (filePath, contentB64, message) => {
          const cur = await ghFetch(gh.token, `/repos/${fullName}/contents/${filePath}?ref=${encodeURIComponent(branch)}`);
          const sha = cur.ok && cur.data && cur.data.sha ? cur.data.sha : undefined;
          return ghFetch(gh.token, `/repos/${fullName}/contents/${filePath}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message, content: contentB64, branch, ...(sha ? { sha } : {}) }),
          });
        };
        const zipPut = await putFile("source.zip", zipBase64, "Rebuild source.zip via GitBuild");
        if (!zipPut.ok) {
          const e = ghError(zipPut.status, zipPut.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        const ymlPut = await putFile(
          ".github/workflows/android.yml",
          b64encode(ANDROID_WORKFLOW_YML),
          "Rebuild Android workflow via GitBuild"
        );
        if (!ymlPut.ok) {
          const e = ghError(ymlPut.status, ymlPut.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        let dispatched = await ghFetch(gh.token, `/repos/${fullName}/actions/workflows/android.yml/dispatches`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ref: branch }),
        });
        if (!dispatched.ok && (dispatched.status === 404 || dispatched.status === 422)) {
          await sleep(4000);
          dispatched = await ghFetch(gh.token, `/repos/${fullName}/actions/workflows/android.yml/dispatches`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ref: branch }),
          });
        }
        if (!dispatched.ok && dispatched.status !== 204) {
          const e = ghError(dispatched.status, dispatched.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        return json({
          repository: { name: repoRes.data.name, htmlUrl: repoRes.data.html_url, fullName, private: repoRes.data.private },
          actionsUrl: `https://github.com/${fullName}/actions`,
        });
      }

      // Auto-fix a failed build for an ordinary user: diagnose the repo
      // and the last failure, apply EVERY fix that applies, and
      // re-dispatch the build — so the user never has to debug Gradle.
      // POST /github/autofix { repoName, log? }
      // -> { fixed, fixes?, message, actionsUrl? }.
      // When nothing can be fixed automatically, message explains in
      // plain words what the user must change in their project.
      if (request.method === "POST" && path === "/github/autofix") {
        const body = await request.json().catch(() => ({}));
        const repoName = String(body.repoName || body.repo || "").trim();
        if (!repoName) return json({ ok: false, error: "bad_request" }, 400);
        const fullName = `${gh.login}/${repoName}`;
        const repoRes = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}`);
        if (!repoRes.ok) {
          const e = ghError(repoRes.status, repoRes.data);
          if (repoRes.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        const branch = repoRes.data.default_branch || "main";
        const actionsUrl = `https://github.com/${fullName}/actions`;
        let logText = String(body.log || "");
        if (!logText) {
          const runs = await ghFetch(gh.token, `/repos/${fullName}/actions/runs?per_page=5`);
          const run = (runs.ok && runs.data && runs.data.workflow_runs ? runs.data.workflow_runs : []).find((r) => r.conclusion === "failure") || null;
          if (run) {
            const jobsRes = await ghFetch(gh.token, `/repos/${fullName}/actions/runs/${run.id}/jobs?per_page=20`);
            const fd = await getFailureDetails(gh, repoName, run, jobsRes.ok ? jobsRes.data.jobs : []);
            logText = (fd && fd.log) || "";
          }
        }
        const log = logText || "";
        // Inspect the repo tree to find every fixable problem at once.
        const tree = await ghFetch(gh.token, `/repos/${fullName}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
        const paths = new Set((tree.ok && tree.data && tree.data.tree ? tree.data.tree : []).filter((t) => t.type === "blob").map((t) => t.path));
        const hasSettings = [...paths].some((p) => /(^|\/)settings\.gradle(\.kts)?$/.test(p));
        const hasApp = [...paths].some((p) => p.startsWith("app/"));
        const hasLocalProps = [...paths].some((p) => /(^|\/)local\.properties$/.test(p));
        const hasGradleFiles = [...paths].some((p) => /(^|\/)(settings\.gradle|build\.gradle|gradlew)(\.kts)?$/.test(p));
        const hasSourceZip = [...paths].some((p) => p === "source.zip");
        // No project files at all in the repo: nothing to build.
        if (!hasGradleFiles && !hasSourceZip) {
          return json({
            fixed: false,
            fix: null,
            message: "ملفات المشروع غير موجودة في المستودع. أعد رفع ملف ZIP للمشروع من التطبيق ثم أعد البناء.",
            actionsUrl,
          });
        }
        const putFile = async (filePath, contentB64, message) => {
          const cur = await ghFetch(gh.token, `/repos/${fullName}/contents/${filePath}?ref=${encodeURIComponent(branch)}`);
          const sha = cur.ok && cur.data && cur.data.sha ? cur.data.sha : undefined;
          return ghFetch(gh.token, `/repos/${fullName}/contents/${filePath}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message, content: contentB64, branch, ...(sha ? { sha } : {}) }),
          });
        };
        const deleteFile = async (filePath, message) => {
          const cur = await ghFetch(gh.token, `/repos/${fullName}/contents/${filePath}?ref=${encodeURIComponent(branch)}`);
          if (!cur.ok || !cur.data || !cur.data.sha) return { ok: false };
          return ghFetch(gh.token, `/repos/${fullName}/contents/${filePath}`, {
            method: "DELETE",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message, sha: cur.data.sha, branch }),
          });
        };
        const dispatchBuild = async () => {
          let dispatched = await ghFetch(gh.token, `/repos/${fullName}/actions/workflows/android.yml/dispatches`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ ref: branch }),
          });
          if (!dispatched.ok && (dispatched.status === 404 || dispatched.status === 422)) {
            await sleep(4000);
            dispatched = await ghFetch(gh.token, `/repos/${fullName}/actions/workflows/android.yml/dispatches`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ ref: branch }),
            });
          }
          return dispatched.ok || dispatched.status === 204;
        };
        const fixes = [];
        // Fix 1: gradlew missing, or the wrapper failing on a
        // Gradle/JDK version mismatch -> rebuild with the hardened
        // workflow (installed Gradle + wrapper-failure retry).
        if (/gradlew not found|Unsupported class file major version|Could not determine java version/i.test(log)) {
          const ymlPut = await putFile(
            ".github/workflows/android.yml",
            b64encode(ANDROID_WORKFLOW_YML),
            "Auto-fix: build with installed Gradle when gradlew is missing"
          );
          if (ymlPut.ok) fixes.push("gradlew");
        }
        // Fix 2: local.properties carries a wrong SDK path from the
        // user's PC and breaks CI builds -> remove it.
        if (hasLocalProps) {
          const del = await deleteFile("local.properties", "Auto-fix: remove local.properties (wrong SDK path breaks CI builds)");
          if (del.ok) fixes.push("local.properties");
        }
        // Fix 3: no settings.gradle but an app/ module exists ->
        // create a minimal settings.gradle.
        if (!hasSettings && hasApp) {
          const s = await putFile("settings.gradle", b64encode("include ':app'\n"), "Auto-fix: add missing settings.gradle");
          if (s.ok) fixes.push("settings.gradle");
        }
        // Fix 4: out of memory -> raise the Gradle heap.
        if (/OutOfMemory|GC overhead|Java heap space/i.test(log)) {
          const g = await putFile("gradle.properties", b64encode("org.gradle.jvmargs=-Xmx4096m\n"), "Auto-fix: raise Gradle heap to 4 GB");
          if (g.ok) fixes.push("gradle-heap");
        }
        // Fix 5: transient network/dependency failure -> retry the build.
        const isTransient = /Could not resolve|Failed to resolve|Connection refused|Read timed out|Connection reset/i.test(log);
        if (fixes.length) {
          await dispatchBuild();
          return json({
            fixed: true,
            fixes,
            message: "تم الإصلاح تلقائيًا (" + fixes.join("، ") + "). أُعيد البناء الآن.",
            actionsUrl,
          });
        }
        if (isTransient) {
          await dispatchBuild();
          return json({
            fixed: true,
            fixes: ["retry"],
            message: "الفشل كان عارضًا (مشكلة شبكة أو تحميل مكتبات). أُعيد البناء تلقائيًا.",
            actionsUrl,
          });
        }
        // Known causes that need a change in the project itself.
        const explanations = [
          [/AndroidManifest\.xml/i, "ملف AndroidManifest.xml ناقص أو فيه خطأ في مشروعك. أضفه أو صحّحه في مشروعك ثم أعد البناء من التطبيق."],
          [/settings\.gradle/i, "ملف settings.gradle ناقص أو فيه خطأ في مشروعك. تأكد أن مشروعك يحتوي عليه ثم أعد البناء."],
          [/SDK location not found|Android SDK not found|sdk\.dir/i, "تعذّر العثور على Android SDK أثناء البناء. تأكد من إعدادات مشروعك ثم أعد البناء."],
          [/compileSdk|namespace/i, "خطأ في إعدادات إصدار Android (compileSdk أو namespace) في ملفات Gradle. صحّحها في مشروعك ثم أعد البناء."],
        ];
        for (const [re, msg] of explanations) {
          if (re.test(log)) return json({ fixed: false, fix: null, message: msg, actionsUrl });
        }
        return json({
          fixed: false,
          fix: null,
          message: "لم نتمكن من تحديد سبب الفشل تلقائيًا. انسخ تفاصيل الخطأ وصحّحها في مشروعك ثم أعد البناء.",
          actionsUrl,
        });
      }

      // Repo file browser: list files, read one file, update/create one file.
      // Used by the app's in-app repo editor (edit without a new ZIP).
      if (request.method === "GET" && path === "/github/files") {
        const repoName = String(url.searchParams.get("repo") || "").trim();
        if (!repoName) return json({ ok: false, error: "bad_request" }, 400);
        const repoRes = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}`);
        if (!repoRes.ok) {
          const e = ghError(repoRes.status, repoRes.data);
          if (repoRes.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        const branch = repoRes.data.default_branch || "main";
        const tree = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}/git/trees/${encodeURIComponent(branch)}?recursive=1`);
        if (!tree.ok) {
          const e = ghError(tree.status, tree.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        const files = (tree.data.tree || [])
          .filter((t) => t.type === "blob" || t.type === "tree")
          .slice(0, 1000)
          .map((t) => ({ path: t.path, type: t.type === "tree" ? "dir" : "file", size: t.size || 0 }));
        return json({ files, branch, truncated: !!tree.data.truncated });
      }

      if (request.method === "GET" && path === "/github/file") {
        const repoName = String(url.searchParams.get("repo") || "").trim();
        const filePath = String(url.searchParams.get("path") || "").trim();
        if (!repoName || !filePath) return json({ ok: false, error: "bad_request" }, 400);
        const r = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}`);
        if (!r.ok) {
          const e = ghError(r.status, r.data);
          if (r.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        if (!r.data || r.data.type !== "file") return json({ ok: false, error: "not_a_file" }, 400);
        const content = String(r.data.content || "").replace(/\s/g, "");
        return json({ path: r.data.path, sha: r.data.sha, size: r.data.size || 0, content });
      }

      if (request.method === "POST" && path === "/github/file") {
        const body = await request.json().catch(() => ({}));
        const repoName = String(body.repo || "").trim();
        const filePath = String(body.path || "").trim();
        const contentB64 = String(body.content || "");
        const message = String(body.message || `Update ${filePath} via GitBuild`);
        if (!repoName || !filePath || !contentB64) return json({ ok: false, error: "bad_request" }, 400);
        const fullName = `${gh.login}/${repoName}`;
        const repoRes = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}`);
        if (!repoRes.ok) {
          const e = ghError(repoRes.status, repoRes.data);
          if (repoRes.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        const branch = repoRes.data.default_branch || "main";
        const cur = await ghFetch(gh.token, `/repos/${fullName}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(branch)}`);
        const sha = cur.ok && cur.data && cur.data.sha ? cur.data.sha : undefined;
        const put = await ghFetch(gh.token, `/repos/${fullName}/contents/${filePath.split("/").map(encodeURIComponent).join("/")}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ message, content: contentB64, branch, ...(sha ? { sha } : {}) }),
        });
        if (!put.ok) {
          const e = ghError(put.status, put.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        return json({ ok: true, sha: put.data && put.data.content ? put.data.content.sha : "", htmlUrl: put.data && put.data.content ? put.data.content.html_url : "" });
      }

      if (request.method === "GET" && path === "/github/build-status") {
        const repoName = String(url.searchParams.get("repo") || "").trim();
        if (!repoName) return json({ ok: false, error: "bad_request" }, 400);
        const runs = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}/actions/runs?per_page=1`);
        if (!runs.ok) {
          const e = ghError(runs.status, runs.data);
          if (runs.status === 401) await env.ACTIVATION_KV.delete(`gh:${deviceId}`);
          return json({ ok: false, error: e.error }, e.status);
        }
        const run = (runs.data.workflow_runs || [])[0];
        if (!run) return json({ state: "queued", run: null, jobs: [], actionsUrl: `https://github.com/${gh.login}/${repoName}/actions` });
        let state = run.status === "completed" ? (run.conclusion === "success" ? "success" : "failure") : run.status === "in_progress" ? "in_progress" : "queued";
        let jobs = [];
        let rawJobs = [];
        const jobsRes = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}/actions/runs/${run.id}/jobs?per_page=20`);
        if (jobsRes.ok) {
          rawJobs = jobsRes.data.jobs || [];
          jobs = rawJobs.map((j) => ({
            id: j.id, name: j.name, status: j.status, conclusion: j.conclusion,
            steps: (j.steps || []).map((s) => ({ name: s.name, status: s.status, conclusion: s.conclusion })),
          }));
        }
        let artifact = null;
        if (state === "success") {
          const arts = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}/actions/runs/${run.id}/artifacts?per_page=10`);
          if (arts.ok) {
            const list = arts.data.artifacts || [];
            const pick = list.find((a) => /apk/i.test(a.name)) || list[0];
            if (pick) artifact = { id: pick.id, name: pick.name };
          }
        }
        let failureDetails = null;
        if (state === "failure") {
          failureDetails = await getFailureDetails(gh, repoName, run, rawJobs);
        }
        return json({
          state,
          run: { id: run.id, status: run.status, conclusion: run.conclusion, htmlUrl: run.html_url, createdAt: run.created_at },
          jobs,
          actionsUrl: `https://github.com/${gh.login}/${repoName}/actions`,
          artifact,
          failureDetails,
        });
      }

      if (request.method === "GET" && path === "/github/artifact") {
        const repoName = String(url.searchParams.get("repo") || "").trim();
        const runId = String(url.searchParams.get("runId") || "").trim();
        if (!repoName || !runId) return json({ ok: false, error: "bad_request" }, 400);
        const arts = await ghFetch(gh.token, `/repos/${gh.login}/${encodeURIComponent(repoName)}/actions/runs/${encodeURIComponent(runId)}/artifacts?per_page=10`);
        if (!arts.ok) {
          const e = ghError(arts.status, arts.data);
          return json({ ok: false, error: e.error }, e.status);
        }
        const list = arts.data.artifacts || [];
        const pick = list.find((a) => /apk/i.test(a.name)) || list[0];
        if (!pick) return json({ ok: false, error: "لا يوجد Artifact بعد" }, 404);
        const dl = await fetch(`${GH_API}/repos/${gh.login}/${encodeURIComponent(repoName)}/actions/artifacts/${pick.id}/zip`, {
          headers: { Authorization: `Bearer ${gh.token}`, Accept: "application/vnd.github+json", "User-Agent": "GitBuild/1.0" },
        });
        if (!dl.ok) return json({ ok: false, error: "تعذّر تنزيل Artifact" }, 502);
        const bytes = await dl.arrayBuffer();
        return new Response(bytes, {
          status: 200,
          headers: { "Content-Type": "application/zip", "Content-Disposition": `attachment; filename="GitBuild-apk.zip"`, ...CORS },
        });
      }

      return json({ ok: false, error: "not_found" }, 404);
    }

    // ---- Admin endpoints ----
    // Admin auth: either the ADMIN_SECRET, or the owner activation code itself.
    const adminSecret = request.headers.get("X-Admin-Secret");
    const adminCode = request.headers.get("X-Admin-Code");
    let isAdmin = Boolean(adminSecret && env.ADMIN_SECRET && adminSecret === env.ADMIN_SECRET);
    if (!isAdmin && adminCode && env.OWNER_CODE_HASH) {
      isAdmin = (await sha256Hex(adminCode)) === env.OWNER_CODE_HASH;
    }
    if (!isAdmin) {
      if (path.startsWith("/devices") || path.startsWith("/device/") || path === "/change-user-code" || path === "/global") {
        return json({ ok: false, error: "unauthorized" }, 401);
      }
      return json({ ok: false, error: "not_found" }, 404);
    }

    if (request.method === "GET" && path === "/devices") {
      const list = await env.ACTIVATION_KV.list({ prefix: "devices:" });
      const devices = [];
      for (const key of list.keys) {
        const d = await env.ACTIVATION_KV.get(key.name, "json");
        if (d) devices.push(d);
      }
      return json({ ok: true, devices });
    }

    const deviceMatch = path.match(/^\/device\/([^/]+)\/(disable|enable)$/);
    if (request.method === "POST" && deviceMatch) {
      const id = decodeURIComponent(deviceMatch[1]);
      const action = deviceMatch[2];
      const key = `devices:${id}`;
      const device = await env.ACTIVATION_KV.get(key, "json");
      if (!device) return json({ ok: false, error: "device_not_found" }, 404);
      device.status = action === "disable" ? "disabled" : "enabled";
      await env.ACTIVATION_KV.put(key, JSON.stringify(device));
      return json({ ok: true, device });
    }

    if (request.method === "POST" && path === "/change-user-code") {
      const body = await request.json().catch(() => ({}));
      const newCode = String(body.new_code || "");
      if (!newCode) return json({ ok: false, error: "missing_code" }, 400);
      await env.ACTIVATION_KV.put("config:user_code_hash", await sha256Hex(newCode));
      return json({ ok: true });
    }

    if (request.method === "POST" && path === "/global") {
      const body = await request.json().catch(() => ({}));
      await env.ACTIVATION_KV.put("config:global_enabled", body.enabled === false ? "false" : "true");
      return json({ ok: true, enabled: body.enabled !== false });
    }

    return json({ ok: false, error: "not_found" }, 404);
  },
};
