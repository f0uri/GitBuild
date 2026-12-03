import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { strToU8, zipSync } from "fflate";
import worker from "../src/index.js";

class MockKV {
  constructor() { this.map = new Map(); }
  async get(key, type) {
    const value = this.map.get(key);
    if (value === undefined) return null;
    return type === "json" ? JSON.parse(value) : value;
  }
  async put(key, value) {
    this.map.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }
  async delete(key) { this.map.delete(key); }
  async list({ prefix = "", limit = 1000, cursor } = {}) {
    const names = [...this.map.keys()].filter(key => key.startsWith(prefix)).sort();
    const start = cursor ? Number(cursor) : 0;
    const keys = names.slice(start, start + limit).map(name => ({ name }));
    const next = start + keys.length;
    return { keys, list_complete: next >= names.length, cursor: next < names.length ? String(next) : undefined };
  }
}

function makeEnv() {
  return {
    KV: new MockKV(),
    JWT_SECRET: "test-jwt-secret-change-this",
    CODE_PEPPER: "test-code-pepper-change-this",
    TOKEN_ENCRYPTION_KEY: "test-encryption-key-change-this",
    GITHUB_CLIENT_ID: "Iv1.test-client-id",
    GITHUB_SCOPE: "repo workflow",
  };
}

function codeId(pepper, code) {
  const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
  return crypto.createHmac("sha256", pepper).update(normalized).digest("base64url");
}

async function issueActivation(env, code, deviceId, role = "owner") {
  const id = codeId(env.CODE_PEPPER, code);
  await env.KV.put(`code:${id}`, JSON.stringify({ role }));
  const response = await worker.fetch(new Request("https://worker.test/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": `activation-${deviceId}` },
    body: JSON.stringify({ code, device_id: deviceId, device_name: "Test Android" }),
  }), env);
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.equal(body.role, role);
  assert.equal(body.device_id, deviceId);
  assert.ok(body.token);
  return body.token;
}

async function storeGithubConnection(env, deviceId, login, accessToken) {
  const connectionId = crypto.createHmac("sha256", env.CODE_PEPPER).update(deviceId).digest("base64url");
  const iv = crypto.randomBytes(12);
  const keyMaterial = await crypto.webcrypto.subtle.digest("SHA-256", Buffer.from(env.TOKEN_ENCRYPTION_KEY));
  const aesKey = await crypto.webcrypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipher = await crypto.webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from(accessToken));
  await env.KV.put(`github:${connectionId}`, JSON.stringify({
    token: `${iv.toString("base64url")}.${Buffer.from(cipher).toString("base64url")}`,
    login,
    connectedAt: new Date().toISOString(),
  }));
}

function authorized(token, path, { method = "GET", body } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return new Request(`https://worker.test${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function jsonResponse(data, status = 200, extraHeaders = {}) {
  return new Response(status === 204 ? null : JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...extraHeaders },
  });
}

function withFetch(stub, fn) {
  const old = globalThis.fetch;
  globalThis.fetch = stub;
  return Promise.resolve().then(fn).finally(() => { globalThis.fetch = old; });
}

test("health reports worker and OAuth configuration", async () => {
  const env = makeEnv();
  const response = await worker.fetch(new Request("https://worker.test/health"), env);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    service: "gitbuild-activation",
  });
});

test("server activation binds a code to one device and verifies JWT", async () => {
  const env = makeEnv();
  const token = await issueActivation(env, "GB-OWNER-TEST", "dev-device-0001");
  const verify = await worker.fetch(authorized(token, "/verify", { method: "POST", body: {} }), env);
  assert.equal(verify.status, 200);
  assert.equal((await verify.json()).valid, true);

  const other = await worker.fetch(new Request("https://worker.test/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "other-device" },
    body: JSON.stringify({
      code: "GB-OWNER-TEST",
      device_id: "dev-device-0002",
      device_name: "Second test device",
    }),
  }), env);
  assert.equal(other.status, 403);
  assert.deepEqual(await other.json(), { ok: false, error: "device_blocked" });

  const id = codeId(env.CODE_PEPPER, "GB-OWNER-TEST");
  await env.KV.put(`code:${id}`, JSON.stringify({ role: "user" }));
  const staleOwner = await worker.fetch(authorized(token, "/verify", { method: "POST", body: {} }), env);
  assert.equal(staleOwner.status, 401);
});

test("rejects invalid activation and missing auth", async () => {
  const env = makeEnv();
  const invalid = await worker.fetch(new Request("https://worker.test/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "invalid-code" },
    body: JSON.stringify({
      code: "GB-NOT-FOUND",
      device_id: "dev-device-0001",
      device_name: "Test Android",
    }),
  }), env);
  assert.equal(invalid.status, 401);
  assert.deepEqual(await invalid.json(), { ok: false, error: "wrong_code" });

  const unauthenticated = await worker.fetch(new Request("https://worker.test/github/status"), env);
  assert.equal(unauthenticated.status, 401);
});

test("owner can list user devices without raw IDs, change the user code, and toggle access", async () => {
  const env = makeEnv();
  const ownerDeviceId = "dev-device-owner-admin";
  const ownerToken = await issueActivation(env, "GB-OWNER-ADMIN", ownerDeviceId, "owner");
  const userDeviceId = "dev-device-user-child";
  const oldUserToken = await issueActivation(env, "GB-USER-OLD-CODE", userDeviceId, "user");

  const userList = await worker.fetch(authorized(oldUserToken, "/owner/devices"), env);
  assert.equal(userList.status, 403);

  const listed = await worker.fetch(authorized(ownerToken, "/owner/devices"), env);
  assert.equal(listed.status, 200);
  const listBody = await listed.json();
  assert.equal(listBody.devices.length, 1);
  assert.equal(listBody.devices[0].name, "Test Android");
  assert.equal(listBody.devices[0].enabled, true);
  assert.equal("deviceId" in listBody.devices[0], false);
  assert.equal(JSON.stringify(listBody).includes(userDeviceId), false);
  assert.match(listBody.devices[0].deviceKey, /^[A-Za-z0-9_-]{43}$/);

  const disabled = await worker.fetch(authorized(ownerToken, `/owner/devices/${listBody.devices[0].deviceKey}`, {
    method: "POST",
    body: { enabled: false },
  }), env);
  assert.deepEqual(await disabled.json(), { ok: true, enabled: false });
  const invalidated = await worker.fetch(authorized(oldUserToken, "/verify", { method: "POST", body: {} }), env);
  assert.equal(invalidated.status, 401);

  const reenabled = await worker.fetch(authorized(ownerToken, `/owner/devices/${listBody.devices[0].deviceKey}`, {
    method: "POST",
    body: { enabled: true },
  }), env);
  assert.deepEqual(await reenabled.json(), { ok: true, enabled: true });
  const restored = await worker.fetch(authorized(oldUserToken, "/verify", { method: "POST", body: {} }), env);
  assert.equal(restored.status, 200);

  const changedCode = await worker.fetch(authorized(ownerToken, "/owner/user-code", {
    method: "POST",
    body: { code: "GB-NEW-USER-CODE-123" },
  }), env);
  assert.deepEqual(await changedCode.json(), { ok: true });
  const activeId = await env.KV.get("user-code:active");
  assert.ok(activeId);

  const oldSession = await worker.fetch(authorized(oldUserToken, "/verify", { method: "POST", body: {} }), env);
  assert.equal(oldSession.status, 401);
  const oldCodeActivation = await worker.fetch(new Request("https://worker.test/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "owner-old-user-code" },
    body: JSON.stringify({ code: "GB-USER-OLD-CODE", device_id: "dev-device-another-user", device_name: "Another phone" }),
  }), env);
  assert.equal(oldCodeActivation.status, 401);

  const oldDeviceReenable = await worker.fetch(authorized(ownerToken, `/owner/devices/${listBody.devices[0].deviceKey}`, {
    method: "POST",
    body: { enabled: true },
  }), env);
  assert.equal(oldDeviceReenable.status, 409);
  const afterRotation = await worker.fetch(authorized(ownerToken, "/owner/devices"), env);
  const afterRotationBody = await afterRotation.json();
  assert.equal(afterRotationBody.devices[0].enabled, false);

  const newCodeActivation = await worker.fetch(new Request("https://worker.test/activate", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "owner-new-user-code" },
    body: JSON.stringify({ code: "GB-NEW-USER-CODE-123", device_id: "dev-device-new-user", device_name: "New phone" }),
  }), env);
  assert.equal(newCodeActivation.status, 200);
  const newUserToken = (await newCodeActivation.json()).token;
  const newSession = await worker.fetch(authorized(newUserToken, "/verify", { method: "POST", body: {} }), env);
  assert.equal(newSession.status, 200);
  const allDevices = await worker.fetch(authorized(ownerToken, "/owner/devices"), env);
  const allDevicesBody = await allDevices.json();
  assert.equal(allDevicesBody.devices.length, 2);
  assert.deepEqual(allDevicesBody.devices.map(device => device.enabled).sort(), [false, true]);
});

test("native GitHub Device Flow connects through /github/connect and stores only an encrypted token", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-oauth-1";
  const token = await issueActivation(env, "GB-OAUTH-TEST", deviceId);
  let userLookups = 0;

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    assert.equal(url, "https://api.github.com/user");
    assert.equal(init.method || "GET", "GET");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer gho-test-super-secret");
    userLookups++;
    return jsonResponse({ login: "actual-user", id: 123, avatar_url: "https://avatars.example/user.png", html_url: "https://github.com/actual-user" }, 200, {
      "X-OAuth-Scopes": "repo, workflow",
    });
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/connect", {
      method: "POST",
      body: { access_token: "gho-test-super-secret" },
    }), env);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, account: { login: "actual-user" } });
    assert.equal(userLookups, 1);

    const status = await worker.fetch(authorized(token, "/github/status"), env);
    const statusBody = await status.json();
    assert.equal(statusBody.connected, true);
    assert.equal(statusBody.account.login, "actual-user");

    const connectionEntry = [...env.KV.map.entries()].find(([key]) => key.startsWith("github:"));
    assert.ok(connectionEntry);
    assert.equal(connectionEntry[1].includes("gho-test-super-secret"), false);

    const legacy = await worker.fetch(authorized(token, "/github/device/start", { method: "POST", body: {} }), env);
    assert.equal(legacy.status, 404);
  });
});

test("creates a real GitHub repo, commits ZIP and workflow, then dispatches Actions", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-build-1";
  const token = await issueActivation(env, "GB-BUILD-TEST", deviceId);
  const connectionId = crypto.createHmac("sha256", env.CODE_PEPPER).update(deviceId).digest("base64url");
  await env.KV.put(`github:${connectionId}`, JSON.stringify({
    token: "encrypted-test-placeholder",
    login: "actual-user",
    avatarUrl: "",
    htmlUrl: "https://github.com/actual-user",
    connectedAt: new Date().toISOString(),
  }));
  // Use a deterministic AES-GCM value by exercising the real Device Flow first is unnecessary here;
  // the test below installs an encrypted connection using WebCrypto directly.
  const iv = crypto.randomBytes(12);
  const keyMaterial = await crypto.webcrypto.subtle.digest("SHA-256", Buffer.from(env.TOKEN_ENCRYPTION_KEY));
  const aesKey = await crypto.webcrypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipher = await crypto.webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("gho-build-token"));
  const ivB64 = iv.toString("base64url");
  const cipherB64 = Buffer.from(cipher).toString("base64url");
  await env.KV.put(`github:${connectionId}`, JSON.stringify({
    token: `${ivB64}.${cipherB64}`,
    login: "actual-user",
    avatarUrl: "",
    htmlUrl: "https://github.com/actual-user",
    connectedAt: new Date().toISOString(),
  }));

  const zipBase64 = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x47, 0x69, 0x74, 0x42, 0x75, 0x69, 0x6c, 0x64]).toString("base64");
  const requests = [];
  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    requests.push({ url, method, body: init.body });
    if (url === "https://api.github.com/user/repos" && method === "POST") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: true, default_branch: "main" }, 201);
    }
    if (url.includes("/contents/source.zip") && method === "PUT") return jsonResponse({ content: { path: "source.zip" } }, 201);
    if (url.includes("/contents/.github/workflows/android.yml") && method === "PUT") return jsonResponse({ content: { path: ".github/workflows/android.yml" } }, 201);
    if (url.includes("/actions/workflows/android.yml/dispatches") && method === "POST") return jsonResponse({}, 204);
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const invalidZip = await worker.fetch(authorized(token, "/github/build", {
      method: "POST",
      body: { repoName: "demo-app", private: true, zipBase64: Buffer.from("not a zip").toString("base64") },
    }), env);
    assert.equal(invalidZip.status, 400);
    assert.equal(requests.length, 0);

    const response = await worker.fetch(authorized(token, "/github/build", {
      method: "POST",
      body: { repoName: "demo-app", private: true, zipBase64 },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 201, JSON.stringify(result));
    assert.equal(result.repository.fullName, "actual-user/demo-app");
    assert.equal(result.repository.private, true);
    assert.equal(requests.length, 4);

    const workflowRequest = requests.find(item => item.url.includes(".github/workflows/android.yml"));
    assert.ok(workflowRequest);
    const workflow = JSON.parse(workflowRequest.body);
    const decodedWorkflow = Buffer.from(workflow.content, "base64").toString("utf8");
    assert.match(decodedWorkflow, /workflow_dispatch/);
    assert.match(decodedWorkflow, /assembleDebug/);
    assert.match(decodedWorkflow, /output\/app-debug\.apk/);
    assert.match(decodedWorkflow, /ROOT=""/);
    assert.ok(decodedWorkflow.includes('if [ -z "$ROOT" ]; then'));
    assert.match(decodedWorkflow, /Build Android project from repository or ZIP/);
    assert.match(decodedWorkflow, /\$GITHUB_WORKSPACE\/settings\.gradle\.kts/);
    assert.ok(decodedWorkflow.includes('find "$GITHUB_WORKSPACE" -maxdepth 8 -type f -name gradlew -print'));
    assert.ok(decodedWorkflow.includes('if [ -z "$ROOT" ] && [ -f "$GITHUB_WORKSPACE/source.zip" ]; then'));
    assert.ok(decodedWorkflow.includes('find "$EXTRACTED_ROOT" -maxdepth 8 -type f -name gradlew -print'));
    assert.ok(decodedWorkflow.includes('cp -- "$file" "$EXTRACTED_ROOT/$relative"'));
    assert.ok(requests.some(item => item.url.includes("/actions/workflows/android.yml/dispatches")));
  });
});

test("repository file APIs list files, read UTF-8 text, and save text or binary replacements with the same GitHub session", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-repo-files";
  const token = await issueActivation(env, "GB-REPO-FILES", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-repo-files-token");
  const text = "<resources>\n  <string name=\"app\">Before</string>\n</resources>\n";
  const textBase64 = Buffer.from(text, "utf8").toString("base64");
  const binary = Buffer.from([0x00, 0xff, 0x01, 0x80]);
  const binaryBase64 = binary.toString("base64");
  const requests = [];

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    const authorization = new Headers(init.headers).get("Authorization");
    requests.push({ url, method, body: init.body, authorization });
    assert.equal(authorization, "Bearer gho-repo-files-token");
    if (url === "https://api.github.com/repos/actual-user/demo-app" && method === "GET") {
      return jsonResponse({ name: "demo-app", owner: { login: "actual-user" }, default_branch: "main" });
    }
    if (url.includes("/git/trees/main?recursive=1") && method === "GET") {
      return jsonResponse({ truncated: false, tree: [
        { path: "app/src/main/strings.xml", type: "blob", size: Buffer.byteLength(text), sha: "text-sha" },
        { path: "assets/icon.bin", type: "blob", size: binary.length, sha: "binary-sha" },
        { path: "app", type: "tree", sha: "tree-sha" },
      ] });
    }
    if (url.includes("/contents/app/src/main/strings.xml?ref=main") && method === "GET") {
      return jsonResponse({ type: "file", encoding: "base64", content: textBase64, size: Buffer.byteLength(text), sha: "text-sha" });
    }
    if (url.includes("/contents/app/src/main/strings.xml") && method === "GET") {
      return jsonResponse({ sha: "text-sha" });
    }
    if (url.includes("/contents/assets/icon.bin") && method === "GET") {
      return jsonResponse({ sha: "binary-sha" });
    }
    if (url.includes("/contents/app/src/main/strings.xml") && method === "PUT") {
      return jsonResponse({ content: { sha: "text-sha-updated" }, commit: { sha: "commit-text", html_url: "https://github.com/actual-user/demo-app/commit/commit-text" } });
    }
    if (url.includes("/contents/assets/icon.bin") && method === "PUT") {
      return jsonResponse({ content: { sha: "binary-sha-updated" }, commit: { sha: "commit-binary", html_url: "https://github.com/actual-user/demo-app/commit/commit-binary" } });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const list = await worker.fetch(authorized(token, "/github/files?repo=demo-app"), env);
    assert.equal(list.status, 200);
    const listing = await list.json();
    assert.equal(listing.defaultBranch, "main");
    assert.equal(listing.files.length, 2);
    assert.deepEqual(listing.files.map(file => file.path), ["app/src/main/strings.xml", "assets/icon.bin"]);

    const read = await worker.fetch(authorized(token,
      "/github/file?repo=demo-app&path=" + encodeURIComponent("app/src/main/strings.xml")), env);
    assert.equal(read.status, 200);
    const readFile = await read.json();
    assert.equal(readFile.content, text);
    assert.equal(readFile.sha, "text-sha");

    const updateText = Buffer.from(text.replace("Before", "After"), "utf8").toString("base64");
    const saveText = await worker.fetch(authorized(token, "/github/file", {
      method: "POST",
      body: { repo: "demo-app", path: "app/src/main/strings.xml", content: updateText, message: "Update app text" },
    }), env);
    assert.equal(saveText.status, 200);
    assert.equal((await saveText.json()).saved, true);

    const saveBinary = await worker.fetch(authorized(token, "/github/file", {
      method: "POST",
      body: { repo: "demo-app", path: "assets/icon.bin", content: binaryBase64, message: "Replace binary asset" },
    }), env);
    assert.equal(saveBinary.status, 200);
    assert.equal((await saveBinary.json()).saved, true);

    const textUpdateRequest = requests.find(item => item.url.includes("/contents/app/src/main/strings.xml") && item.method === "PUT");
    assert.equal(JSON.parse(textUpdateRequest.body).content, updateText);
    assert.equal(JSON.parse(textUpdateRequest.body).sha, "text-sha");
    const binaryUpdateRequest = requests.find(item => item.url.includes("/contents/assets/icon.bin") && item.method === "PUT");
    assert.equal(JSON.parse(binaryUpdateRequest.body).content, binaryBase64);
    assert.equal(JSON.parse(binaryUpdateRequest.body).sha, "binary-sha");
    assert.ok(requests.every(item => item.authorization === "Bearer gho-repo-files-token"));
  });
});

test("repository file APIs reject unsafe paths, binary text edits, and repositories not owned by the GitHub account", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-repo-path";
  const token = await issueActivation(env, "GB-REPO-PATH", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-repo-path-token");
  let githubRequests = 0;
  await withFetch(async (input, init = {}) => {
    githubRequests++;
    const url = String(input);
    if (url === "https://api.github.com/repos/actual-user/demo-app") {
      return jsonResponse({ name: "demo-app", owner: { login: "actual-user" }, default_branch: "main" });
    }
    if (url.includes("/contents/assets/image.bin?ref=main")) {
      return jsonResponse({ type: "file", encoding: "base64", content: Buffer.from([0, 255, 1]).toString("base64"), size: 3, sha: "binary-sha" });
    }
    if (url === "https://api.github.com/repos/actual-user/foreign-repo") {
      return jsonResponse({ name: "foreign-repo", owner: { login: "someone-else" } });
    }
    throw new Error(`Unexpected ${init.method || "GET"} ${url}`);
  }, async () => {
    const unsafe = await worker.fetch(authorized(token,
      "/github/file?repo=demo-app&path=" + encodeURIComponent("../secrets.txt")), env);
    assert.equal(unsafe.status, 400);
    assert.equal(githubRequests, 0, "unsafe paths are rejected before any GitHub API request");

    const binary = await worker.fetch(authorized(token,
      "/github/file?repo=demo-app&path=" + encodeURIComponent("assets/image.bin")), env);
    assert.equal(binary.status, 415);

    const foreign = await worker.fetch(authorized(token, "/github/files?repo=foreign-repo"), env);
    assert.equal(foreign.status, 403);
    assert.match((await foreign.json()).error, /مستودع تملكه/);
  });
});

test("rebuild extracts a ZIP, commits matching repository files, and dispatches Actions", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-rebuild-1";
  const token = await issueActivation(env, "GB-REBUILD-TEST", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-rebuild-token");

  const binaryAsset = new Uint8Array([0x00, 0xff, 0x01, 0x80]);
  const binaryBase64 = Buffer.from(binaryAsset).toString("base64");
  const zipBytes = zipSync({
    "app/gradlew": strToU8("#!/bin/sh\n"),
    "app/settings.gradle": strToU8("rootProject.name = 'demo'\n"),
    "app/src/main/AndroidManifest.xml": strToU8("<manifest />\n"),
    "app/src/main/res/drawable/icon.png": binaryAsset,
  });
  const zipBase64 = Buffer.from(zipBytes).toString("base64");
  const requests = [];
  const blobBodies = [];
  let treeBody = null;
  let commitBody = null;
  let refUpdateBody = null;
  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    const authorization = new Headers(init.headers).get("Authorization");
    requests.push({ url, method, body: init.body, authorization });
    assert.equal(authorization, "Bearer gho-rebuild-token");
    if (url === "https://api.github.com/repos/actual-user/demo-app" && method === "GET") {
      return jsonResponse({
        name: "demo-app",
        full_name: "actual-user/demo-app",
        html_url: "https://github.com/actual-user/demo-app",
        private: true,
        default_branch: "main",
        owner: { login: "actual-user" },
      });
    }
    if (url.endsWith("/git/ref/heads/main") && method === "GET") {
      return jsonResponse({ object: { sha: "head-commit-sha" } });
    }
    if (url.endsWith("/git/commits/head-commit-sha") && method === "GET") {
      return jsonResponse({ tree: { sha: "base-tree-sha" } });
    }
    if (url.endsWith("/git/blobs") && method === "POST") {
      const blob = JSON.parse(init.body);
      blobBodies.push(blob);
      if (blob.content === binaryBase64) return jsonResponse({ sha: "icon-blob-sha" });
      throw new Error("Unexpected blob payload");
    }
    if (url.endsWith("/git/trees") && method === "POST") {
      treeBody = JSON.parse(init.body);
      return jsonResponse({ sha: "new-tree-sha" });
    }
    if (url.endsWith("/git/commits") && method === "POST") {
      commitBody = JSON.parse(init.body);
      return jsonResponse({ sha: "new-commit-sha" });
    }
    if (url.endsWith("/git/refs/heads/main") && method === "PATCH") {
      refUpdateBody = JSON.parse(init.body);
      return jsonResponse({ ref: "refs/heads/main", object: { sha: "new-commit-sha" } });
    }
    if (url.includes("/actions/workflows/android.yml/dispatches") && method === "POST") {
      return jsonResponse({}, 204);
    }
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/rebuild", {
      method: "POST",
      body: { repoName: "demo-app", zipBase64 },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.rebuilt, true);
    assert.equal(result.repository.fullName, "actual-user/demo-app");
    assert.equal(result.repository.htmlUrl, "https://github.com/actual-user/demo-app");
    assert.equal(result.updatedFiles, 4);
    assert.equal(result.sourceBytes, zipBytes.length);
    assert.equal(result.state, "queued");
    assert.equal(requests.length, 8);
    assert.equal(blobBodies.length, 1);
    assert.equal(blobBodies.every(blob => blob.encoding === "base64"), true);
    assert.equal(requests.some(item => item.url === "https://api.github.com/user/repos"), false);
    assert.ok(requests.some(item => item.url.includes("/actions/workflows/android.yml/dispatches")));

    assert.equal(treeBody.base_tree, "base-tree-sha");
    const entries = new Map(treeBody.tree.map(entry => [entry.path, entry]));
    assert.equal(entries.get("app/settings.gradle").content, "rootProject.name = 'demo'\n");
    assert.equal(entries.get("app/src/main/AndroidManifest.xml").content, "<manifest />\n");
    assert.equal(entries.get("app/src/main/res/drawable/icon.png").sha, "icon-blob-sha");
    assert.equal(entries.has("source.zip"), false, "the existing source.zip stays untouched as a fallback");
    assert.match(entries.get(".github/workflows/android.yml").content, /find "\$GITHUB_WORKSPACE" -maxdepth 8 -type f -name gradlew -print/);
    assert.equal(commitBody.tree, "new-tree-sha");
    assert.deepEqual(commitBody.parents, ["head-commit-sha"]);
    assert.deepEqual(refUpdateBody, { sha: "new-commit-sha", force: false });
  });
});

test("ZIP rebuild rejects traversal paths before making any GitHub API request", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-rebuild-zip-path";
  const token = await issueActivation(env, "GB-REBUILD-ZIP-PATH", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-rebuild-zip-path-token");
  const zipBase64 = Buffer.from(zipSync({ "../escape.txt": strToU8("not safe") })).toString("base64");
  let githubRequests = 0;

  await withFetch(async () => {
    githubRequests++;
    throw new Error("GitHub must not be called for an unsafe ZIP path");
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/rebuild", {
      method: "POST",
      body: { repoName: "demo-app", zipBase64 },
    }), env);
    assert.equal(response.status, 400);
    assert.match((await response.json()).error, /مسار/);
    assert.equal(githubRequests, 0);
  });
});

test("rebuild reuses committed repository files without requiring or uploading source.zip", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-rebuild-from-repo";
  const token = await issueActivation(env, "GB-REBUILD-FROM-REPO", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-rebuild-from-repo-token");
  const requests = [];
  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    const body = init.body;
    requests.push({ url, method, body });
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer gho-rebuild-from-repo-token");
    if (url === "https://api.github.com/repos/actual-user/demo-app" && method === "GET") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: false, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/contents/.github/workflows/android.yml?ref=main") && method === "GET") {
      return jsonResponse({ sha: "workflow-sha-old" });
    }
    if (url.includes("/git/trees/main?recursive=1") && method === "GET") {
      return jsonResponse({
        truncated: false,
        tree: [
          { path: "gradlew", type: "blob", mode: "100755", sha: "wrapper-sha", size: 900 },
          { path: "settings.gradle", type: "blob", mode: "100644", sha: "settings-sha", size: 200 },
          { path: "app/build.gradle", type: "blob", mode: "100644", sha: "app-sha", size: 400 },
        ],
      });
    }
    if (url.includes("/contents/.github/workflows/android.yml") && method === "PUT") {
      return jsonResponse({ content: { path: ".github/workflows/android.yml" } });
    }
    if (url.includes("/actions/workflows/android.yml/dispatches") && method === "POST") {
      return jsonResponse({}, 204);
    }
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/rebuild", {
      method: "POST",
      body: { repoName: "demo-app" },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.rebuilt, true);
    assert.equal(result.reusedExistingSource, true);
    assert.equal(result.sourceBytes, null);
    assert.equal(requests.filter(item => item.method === "PUT" && item.url.includes("source.zip")).length, 0);
    assert.ok(requests.some(item => item.method === "PUT" && item.url.includes(".github/workflows/android.yml")));
    assert.ok(requests.some(item => item.url.includes("/actions/workflows/android.yml/dispatches")));
  });
});

test("rebuild rejects repositories owned by a different GitHub account", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-rebuild-owner";
  const token = await issueActivation(env, "GB-REBUILD-OWNER", deviceId);
  const connectionId = crypto.createHmac("sha256", env.CODE_PEPPER).update(deviceId).digest("base64url");
  const iv = crypto.randomBytes(12);
  const keyMaterial = await crypto.webcrypto.subtle.digest("SHA-256", Buffer.from(env.TOKEN_ENCRYPTION_KEY));
  const aesKey = await crypto.webcrypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipher = await crypto.webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("gho-rebuild-owner-token"));
  await env.KV.put(`github:${connectionId}`, JSON.stringify({
    token: `${iv.toString("base64url")}.${Buffer.from(cipher).toString("base64url")}`,
    login: "actual-user",
    connectedAt: new Date().toISOString(),
  }));

  await withFetch(async (input, init = {}) => {
    assert.equal(String(input), "https://api.github.com/repos/actual-user/foreign-repo");
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer gho-rebuild-owner-token");
    return jsonResponse({ name: "foreign-repo", owner: { login: "someone-else" } });
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/rebuild", {
      method: "POST",
      body: { repoName: "foreign-repo", zipBase64: Buffer.from(zipSync({ "settings.gradle": strToU8("rootProject.name = 'foreign'") })).toString("base64") },
    }), env);
    assert.equal(response.status, 403);
    assert.match((await response.json()).error, /مستودع تملكه/);
  });
});

test("returns real workflow status, steps, and artifact metadata", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-status-1";
  const token = await issueActivation(env, "GB-STATUS-TEST", deviceId);
  const connectionId = crypto.createHmac("sha256", env.CODE_PEPPER).update(deviceId).digest("base64url");
  const iv = crypto.randomBytes(12);
  const keyMaterial = await crypto.webcrypto.subtle.digest("SHA-256", Buffer.from(env.TOKEN_ENCRYPTION_KEY));
  const aesKey = await crypto.webcrypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipher = await crypto.webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("gho-status-token"));
  await env.KV.put(`github:${connectionId}`, JSON.stringify({
    token: `${iv.toString("base64url")}.${Buffer.from(cipher).toString("base64url")}`,
    login: "actual-user",
    connectedAt: new Date().toISOString(),
  }));

  await withFetch(async input => {
    const url = String(input);
    if (url.includes("/actions/workflows/android.yml/runs?")) {
      return jsonResponse({ workflow_runs: [{ id: 987, run_number: 3, status: "completed", conclusion: "success", created_at: "2026-12-02T10:00:00Z", updated_at: "2026-12-02T10:02:00Z", html_url: "https://github.com/actual-user/demo-app/actions/runs/987" }] });
    }
    if (url.includes("/actions/runs/987/artifacts")) {
      return jsonResponse({ artifacts: [{ id: 444, name: "GitBuild-apk", size_in_bytes: 1024, expired: false, expires_at: "2026-12-30T00:00:00Z" }] });
    }
    if (url.includes("/actions/runs/987/jobs?")) {
      return jsonResponse({ jobs: [{ id: 654, name: "Build Android APK", status: "completed", conclusion: "success", steps: [{ name: "Checkout uploaded project", status: "completed", conclusion: "success" }, { name: "Extract and build uploaded Android project", status: "completed", conclusion: "success" }] }] });
    }
    throw new Error(`Unexpected ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/build-status?repo=demo-app"), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.state, "success");
    assert.equal(result.run.id, 987);
    assert.equal(result.jobs.length, 1);
    assert.equal(result.jobs[0].name, "Build Android APK");
    assert.equal(result.jobs[0].steps.length, 2);
    assert.equal(result.steps.length, 2);
    assert.equal(result.steps[0].jobName, "Build Android APK");
    assert.equal(result.artifact.id, 444);
  });
});

test("returns the failed job, step, and final lines from that GitHub Actions log", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-failure-1";
  const token = await issueActivation(env, "GB-FAILURE-TEST", deviceId);
  const connectionId = crypto.createHmac("sha256", env.CODE_PEPPER).update(deviceId).digest("base64url");
  const iv = crypto.randomBytes(12);
  const keyMaterial = await crypto.webcrypto.subtle.digest("SHA-256", Buffer.from(env.TOKEN_ENCRYPTION_KEY));
  const aesKey = await crypto.webcrypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipher = await crypto.webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("gho-failure-token"));
  await env.KV.put(`github:${connectionId}`, JSON.stringify({
    token: `${iv.toString("base64url")}.${Buffer.from(cipher).toString("base64url")}`,
    login: "actual-user",
    connectedAt: new Date().toISOString(),
  }));

  const failedStepName = "Extract and build uploaded Android project";
  const logLines = [
    "FIRST LINE THAT SHOULD BE TRIMMED",
    ...Array.from({ length: 60 }, (_, index) => `Gradle output line ${index + 1}`),
    "FAILURE: Build failed with an exception.",
    "* What went wrong:",
    "Execution failed for task ':app:assembleDebug'.",
    "Could not find com.android.tools.build:gradle:9.9.0.",
  ];
  const archive = zipSync({
    "Build Android APK/1_Checkout uploaded project.txt": strToU8("checkout completed"),
    [`Build Android APK/2_${failedStepName}.txt`]: strToU8(logLines.join(String.fromCharCode(10))),
    "Build Android APK/3_Save APK artifact.txt": strToU8("skipped"),
  });

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const authorization = new Headers(init.headers).get("Authorization");
    if (url.includes("/actions/workflows/android.yml/runs?")) {
      assert.equal(authorization, "Bearer gho-failure-token");
      return jsonResponse({ workflow_runs: [{
        id: 987,
        run_number: 4,
        status: "completed",
        conclusion: "failure",
        created_at: "2026-12-02T10:00:00Z",
        updated_at: "2026-12-02T10:02:00Z",
        html_url: "https://github.com/actual-user/demo-app/actions/runs/987",
      }] });
    }
    if (url.includes("/actions/runs/987/jobs?")) {
      assert.equal(authorization, "Bearer gho-failure-token");
      return jsonResponse({ jobs: [{
        id: 654,
        name: "Build Android APK",
        status: "completed",
        conclusion: "failure",
        steps: [
          { number: 1, name: "Checkout uploaded project", status: "completed", conclusion: "success" },
          { number: 2, name: failedStepName, status: "completed", conclusion: "failure" },
        ],
      }] });
    }
    if (url.includes("/actions/jobs/654/logs")) {
      assert.equal(authorization, "Bearer gho-failure-token");
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { Location: "https://logs.example/job.zip" } });
    }
    if (url === "https://logs.example/job.zip") {
      assert.equal(authorization, null, "OAuth token must not be forwarded to the signed archive host");
      return new Response(archive, {
        status: 200,
        headers: { "Content-Type": "application/zip", "Content-Length": String(archive.length) },
      });
    }
    throw new Error(`Unexpected ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/build-status?repo=demo-app"), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.state, "failure");
    assert.equal(result.steps[1].jobName, "Build Android APK");
    assert.deepEqual(result.failureDetails, {
      jobName: "Build Android APK",
      stepName: failedStepName,
      stepNumber: 2,
      jobConclusion: "failure",
      stepConclusion: "failure",
      log: result.failureDetails.log,
      logAvailable: true,
      logMessage: "",
    });
    assert.ok(result.failureDetails.log.includes("Could not find com.android.tools.build:gradle:9.9.0"));
    assert.match(result.failureDetails.log, /FAILURE: Build failed with an exception/);
    assert.doesNotMatch(result.failureDetails.log, /FIRST LINE THAT SHOULD BE TRIMMED/);
    assert.ok(result.failureDetails.log.split(String.fromCharCode(10)).length <= 50);
  });
});

test("streams the real GitHub Artifact ZIP through the Worker", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-artifact-1";
  const token = await issueActivation(env, "GB-ARTIFACT-TEST", deviceId);
  const connectionId = crypto.createHmac("sha256", env.CODE_PEPPER).update(deviceId).digest("base64url");
  const iv = crypto.randomBytes(12);
  const keyMaterial = await crypto.webcrypto.subtle.digest("SHA-256", Buffer.from(env.TOKEN_ENCRYPTION_KEY));
  const aesKey = await crypto.webcrypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipher = await crypto.webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("gho-artifact-token"));
  await env.KV.put(`github:${connectionId}`, JSON.stringify({
    token: `${iv.toString("base64url")}.${Buffer.from(cipher).toString("base64url")}`,
    login: "actual-user",
    connectedAt: new Date().toISOString(),
  }));

  const artifactZip = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x47, 0x69, 0x74, 0x42, 0x75, 0x69, 0x6c, 0x64]);
  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const authorization = new Headers(init.headers).get("Authorization");
    assert.equal(authorization, "Bearer gho-artifact-token");
    if (url.includes("/actions/runs/987/artifacts")) {
      return jsonResponse({ artifacts: [{ id: 444, name: "GitBuild-apk", expired: false }] });
    }
    if (url.includes("/actions/artifacts/444/zip")) {
      return new Response(artifactZip, { status: 200, headers: { "Content-Type": "application/zip" } });
    }
    throw new Error(`Unexpected ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/artifact?repo=demo-app&runId=987"), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "application/zip");
    assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
    assert.match(response.headers.get("Content-Disposition"), /demo-app-apk-artifact\.zip/);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), artifactZip);
  });
});

test("autofix repairs gradlew, local.properties, settings, memory, and the workflow then rebuilds", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-autofix-all";
  const token = await issueActivation(env, "GB-AUTOFIX-ALL", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-autofix-token");

  const files = {
    "gradlew": "#!/bin/sh\r\nexec gradle \"$@\"\r\n",
    "settings.gradle": "rootProject.name = \"demo-app\"\n",
    "app/build.gradle": "plugins { id 'com.android.application' }\n",
    "local.properties": "sdk.dir=C:\\\\Users\\\\dev\\\\AppData\\\\Local\\\\Android\\\\Sdk\n",
    "gradle.properties": "org.gradle.jvmargs=-Xmx1024m -XX:+UseParallelGC\n",
    ".github/workflows/android.yml": "name: Old workflow\n",
  };
  const written = [];
  let treeBody = null;

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    assert.equal(new Headers(init.headers).get("Authorization"), "Bearer gho-autofix-token");
    if (url === "https://api.github.com/repos/actual-user/demo-app" && method === "GET") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: false, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/git/trees/main?recursive=1") && method === "GET") {
      return jsonResponse({
        truncated: false,
        tree: Object.entries(files).map(([path, text], index) => ({
          path,
          type: "blob",
          mode: path === "gradlew" ? "100644" : "100644",
          sha: `sha-${index}`,
          size: text.length,
        })),
      });
    }
    if (url.includes("/contents/") && method === "GET") {
      const path = decodeURIComponent(url.split("/contents/")[1].split("?")[0]);
      if (!(path in files)) return jsonResponse({ message: "Not Found" }, 404);
      return jsonResponse({
        type: "file",
        encoding: "base64",
        content: Buffer.from(files[path], "utf8").toString("base64"),
      });
    }
    if (url.endsWith("/git/blobs") && method === "POST") {
      written.push(body);
      return jsonResponse({ sha: `blob-${written.length}` });
    }
    if (url.endsWith("/git/trees") && method === "POST") {
      treeBody = body;
      return jsonResponse({ sha: "new-tree" });
    }
    if (url.endsWith("/git/commits/head-sha") && method === "GET") {
      return jsonResponse({ sha: "head-sha", tree: { sha: "base-tree" } });
    }
    if (url.endsWith("/git/commits") && method === "POST") return jsonResponse({ sha: "new-commit" });
    if (url.includes("/git/ref/heads/main") && method === "GET") {
      return jsonResponse({ object: { sha: "head-sha" } });
    }
    if (url.includes("/git/refs/heads/main") && method === "PATCH") return jsonResponse({ object: { sha: "new-commit" } });
    if (url.includes("/actions/workflows/android.yml/dispatches") && method === "POST") return jsonResponse({}, 204);
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/autofix", {
      method: "POST",
      body: { repoName: "demo-app" },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.fixed, true);
    assert.equal(result.dispatched, true);
    assert.equal(result.commit, "new-commit");
    assert.equal(result.projectRoot, ".");
    const ids = result.fixes.map(fix => fix.id);
    for (const id of ["gradlew-crlf", "gradlew-executable", "local-properties-sdk", "settings-gradle", "gradle-memory", "workflow-update", "retry-build"]) {
      assert.ok(ids.includes(id), `missing fix ${id} in ${ids.join(",")}`);
    }
    assert.ok(result.fixes.every(fix => fix.title && fix.title.length > 3));

    const paths = treeBody.tree.map(entry => entry.path);
    for (const path of ["gradlew", "local.properties", "settings.gradle", "gradle.properties", ".github/workflows/android.yml"]) {
      assert.ok(paths.includes(path), `missing ${path} in ${paths.join(",")}`);
    }
    const gradlewEntry = treeBody.tree.find(entry => entry.path === "gradlew");
    assert.equal(gradlewEntry.mode, "100755");
    assert.equal(treeBody.base_tree, "base-tree");

    const decode = entry => Buffer.from(written[paths.indexOf(entry) >= 0 ? treeBody.tree.findIndex(item => item.path === entry) : 0].content, "base64").toString("utf8");
    const gradlewText = decode("gradlew");
    assert.ok(!gradlewText.includes("\r"), "gradlew must be normalized to LF");
    const settingsText = decode("settings.gradle");
    assert.ok(settingsText.includes("pluginManagement"));
    assert.ok(settingsText.includes("google()"));
    assert.ok(settingsText.includes("include ':app'"));
    const propertiesText = decode("gradle.properties");
    assert.ok(propertiesText.includes("-Xmx3072m"));
    assert.ok(propertiesText.includes("-XX:+UseParallelGC"));
    const workflowText = decode(".github/workflows/android.yml");
    assert.ok(workflowText.includes("assembleDebug"));
  });
});

test("autofix asks for a new ZIP when the repository has no Android project files", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-autofix-missing";
  const token = await issueActivation(env, "GB-AUTOFIX-MISSING", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-autofix-missing-token");
  const requests = [];

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    requests.push({ url, method });
    if (url === "https://api.github.com/repos/actual-user/empty-repo" && method === "GET") {
      return jsonResponse({ name: "empty-repo", full_name: "actual-user/empty-repo", html_url: "https://github.com/actual-user/empty-repo", private: false, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/git/trees/main?recursive=1") && method === "GET") {
      return jsonResponse({ truncated: false, tree: [{ path: "README.md", type: "blob", mode: "100644", sha: "readme-sha" }] });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/autofix", {
      method: "POST",
      body: { repoName: "empty-repo" },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 409);
    assert.equal(result.code, "missing_project");
    assert.match(result.error, /أعد رفع ملف ZIP/);
    assert.equal(requests.filter(item => item.method !== "GET").length, 0);
  });
});

test("the Android workflow retries with installed Gradle, cleans CRLF, and finds any APK path", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-workflow-autofix";
  const token = await issueActivation(env, "GB-WORKFLOW-AUTOFIX", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-workflow-autofix-token");
  let workflow = null;

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    if (url === "https://api.github.com/repos/actual-user/demo-app" && method === "GET") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: false, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/contents/.github/workflows/android.yml") && method === "GET") {
      return jsonResponse({ message: "Not Found" }, 404);
    }
    if (url.includes("/contents/.github/workflows/android.yml") && method === "PUT") {
      workflow = Buffer.from(JSON.parse(init.body).content, "base64").toString("utf8");
      return jsonResponse({ content: { path: ".github/workflows/android.yml" } });
    }
    if (url.includes("/actions/workflows/android.yml/dispatches") && method === "POST") return jsonResponse({}, 204);
    if (url.includes("/git/trees/main?recursive=1") && method === "GET") {
      return jsonResponse({
        truncated: false,
        tree: [
          { path: "gradlew", type: "blob", mode: "100755", sha: "g" },
          { path: "settings.gradle", type: "blob", mode: "100644", sha: "s" },
        ],
      });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/rebuild", {
      method: "POST",
      body: { repoName: "demo-app" },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
  });

  assert.ok(workflow, "workflow must be uploaded");
  assert.ok(workflow.includes("sed -i 's/\\r$//'"), "workflow must normalize CRLF line endings");
  assert.ok(workflow.includes("chmod +x \"$ROOT/gradlew\""));
  assert.ok(workflow.includes("retrying with the installed Gradle distribution"));
  assert.ok(workflow.includes("gradle assembleDebug --no-daemon --stacktrace"));
  assert.ok(workflow.includes("*/build/outputs/apk/*/*.apk"));
  assert.ok(workflow.includes("أعد رفع ملف ZIP"));
  assert.ok(!workflow.includes("\r"));
});

test("build status exposes per-job steps with names, statuses, and conclusions for progress tracking", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-status-steps";
  const token = await issueActivation(env, "GB-STATUS-STEPS", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-status-steps-token");
  await withFetch(async input => {
    const url = String(input);
    if (url.includes("/actions/workflows/android.yml/runs?")) {
      return jsonResponse({ workflow_runs: [{ id: 321, run_number: 9, status: "in_progress", conclusion: null, created_at: "2026-12-02T10:00:00Z", updated_at: "2026-12-02T10:01:00Z", html_url: "https://github.com/actual-user/demo-app/actions/runs/321" }] });
    }
    if (url.includes("/actions/runs/321/jobs?")) {
      return jsonResponse({ jobs: [{
        id: 900,
        name: "Build Android APK",
        status: "in_progress",
        conclusion: null,
        steps: [
          { number: 1, name: "Checkout uploaded project", status: "completed", conclusion: "success" },
          { number: 2, name: "Set up Java 17", status: "completed", conclusion: "success" },
          { number: 3, name: "Set up Android SDK", status: "completed", conclusion: "success" },
          { number: 4, name: "Set up Gradle", status: "in_progress", conclusion: null },
          { number: 5, name: "Build Android project from repository or ZIP", status: "queued", conclusion: null },
        ],
      }] });
    }
    throw new Error(`Unexpected ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/build-status?repo=demo-app"), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.state, "in_progress");
    assert.equal(result.jobs.length, 1);
    const job = result.jobs[0];
    assert.equal(job.name, "Build Android APK");
    assert.equal(job.steps.length, 5);
    assert.equal(job.steps.filter(step => step.status === "completed").length, 3);
    assert.equal(job.steps[3].status, "in_progress");
    assert.equal(job.steps[4].name, "Build Android project from repository or ZIP");
    assert.equal(result.steps.length, 5);
    assert.equal(result.steps[0].jobName, "Build Android APK");
  });
});

test("downloads the repository source.zip so the app can inject the chosen icon", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-source-zip";
  const token = await issueActivation(env, "GB-SOURCE-ZIP", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-source-zip-token");
  const archive = zipSync({ "settings.gradle": strToU8("rootProject.name = 'demo'\n") });
  const requests = [];

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    requests.push({ url, method, authorization: new Headers(init.headers).get("Authorization") });
    if (url === "https://api.github.com/repos/actual-user/demo-app" && method === "GET") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: true, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/contents/source.zip?ref=main") && method === "GET") {
      return jsonResponse({
        type: "file",
        size: archive.length,
        encoding: "base64",
        content: Buffer.from(archive).toString("base64"),
        download_url: "https://raw.example/source.zip",
      });
    }
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/source?repo=demo-app"), env);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("Content-Type"), "application/zip");
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.deepEqual(bytes, archive);
    assert.ok(requests.every(item => item.authorization === "Bearer gho-source-zip-token"), "token stays on GitHub API calls only");
  });
});

test("falls back to the signed download URL for large source.zip files and rejects missing ones", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-source-zip-large";
  const token = await issueActivation(env, "GB-SOURCE-ZIP-LARGE", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-source-zip-large-token");
  const archive = zipSync({ "app/build.gradle": strToU8("plugins { id 'com.android.application' }\n") });

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    if (url === "https://api.github.com/repos/actual-user/demo-app") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: true, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/contents/source.zip?ref=main")) {
      return jsonResponse({
        type: "file",
        size: archive.length,
        encoding: "none",
        content: "",
        download_url: "https://raw.example/source-large.zip",
      });
    }
    if (url === "https://raw.example/source-large.zip") {
      assert.equal(new Headers(init.headers).get("Authorization"), null, "the OAuth token must not leak to the signed download host");
      return new Response(archive, { status: 200, headers: { "Content-Type": "application/octet-stream" } });
    }
    throw new Error(`Unexpected ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/source?repo=demo-app"), env);
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), archive);
  });

  await withFetch(async input => {
    const url = String(input);
    if (url === "https://api.github.com/repos/actual-user/demo-app") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: true, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/contents/source.zip?ref=main")) return jsonResponse({ message: "Not Found" }, 404);
    throw new Error(`Unexpected ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/source?repo=demo-app"), env);
    const result = await response.json();
    assert.equal(response.status, 404);
    assert.equal(result.code, "missing_source_zip");
    assert.match(result.error, /أعد رفع ملف ZIP/);
  });
});

test("icon-only rebuild commits just the icon changes and never reverts newer repository files", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-icon-only";
  const token = await issueActivation(env, "GB-ICON-ONLY", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-icon-only-token");

  const binaryAsset = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 7, 7, 7]);
  const originalZip = zipSync({
    "settings.gradle": strToU8("rootProject.name = 'demo'\n"),
    "app/build.gradle": strToU8("plugins { id 'com.android.application' }\n"),
  });
  const iconZip = zipSync({
    "settings.gradle": strToU8("rootProject.name = 'demo'\n"),
    "app/build.gradle": strToU8("plugins { id 'com.android.application' }\n"),
    "app/src/main/res/mipmap-hdpi/ic_launcher.png": binaryAsset,
  });
  const iconZipBase64 = Buffer.from(iconZip).toString("base64");
  const binaryBase64 = Buffer.from(binaryAsset).toString("base64");
  let treeBody = null;

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    if (url === "https://api.github.com/repos/actual-user/demo-app" && method === "GET") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: true, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/contents/source.zip?ref=main") && method === "GET") {
      return jsonResponse({ type: "file", size: originalZip.length, encoding: "base64", content: Buffer.from(originalZip).toString("base64") });
    }
    if (url.endsWith("/git/ref/heads/main") && method === "GET") return jsonResponse({ object: { sha: "head-commit-sha" } });
    if (url.endsWith("/git/commits/head-commit-sha") && method === "GET") return jsonResponse({ tree: { sha: "base-tree-sha" } });
    if (url.endsWith("/git/blobs") && method === "POST") {
      const blob = JSON.parse(init.body);
      assert.equal(blob.content, binaryBase64, "only the new icon is uploaded as a blob");
      return jsonResponse({ sha: "icon-blob-sha" });
    }
    if (url.endsWith("/git/trees") && method === "POST") {
      treeBody = JSON.parse(init.body);
      return jsonResponse({ sha: "new-tree-sha" });
    }
    if (url.endsWith("/git/commits") && method === "POST") return jsonResponse({ sha: "new-commit-sha" });
    if (url.endsWith("/git/refs/heads/main") && method === "PATCH") return jsonResponse({ object: { sha: "new-commit-sha" } });
    if (url.includes("/actions/workflows/android.yml/dispatches") && method === "POST") return jsonResponse({}, 204);
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/rebuild", {
      method: "POST",
      body: { repoName: "demo-app", zipBase64: iconZipBase64, iconOnly: true },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.iconOnly, true);
    const paths = treeBody.tree.map(entry => entry.path);
    assert.ok(paths.includes("app/src/main/res/mipmap-hdpi/ic_launcher.png"), "the injected icon is committed");
    assert.ok(paths.includes(".github/workflows/android.yml"));
    assert.ok(!paths.includes("settings.gradle"), "unchanged files are skipped");
    assert.ok(!paths.includes("app/build.gradle"), "unchanged files are skipped");
    assert.equal(result.updatedFiles, 1);
  });
});

test("icon-only rebuild fails clearly when the repository has no source.zip", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-icon-only-missing";
  const token = await issueActivation(env, "GB-ICON-ONLY-MISSING", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-icon-only-missing-token");
  const iconZip = zipSync({ "settings.gradle": strToU8("rootProject.name = 'demo'\n") });
  const iconZipBase64 = Buffer.from(iconZip).toString("base64");

  await withFetch(async (input, init = {}) => {
    const url = String(input);
    const method = init.method || "GET";
    if (url === "https://api.github.com/repos/actual-user/demo-app" && method === "GET") {
      return jsonResponse({ name: "demo-app", full_name: "actual-user/demo-app", html_url: "https://github.com/actual-user/demo-app", private: true, default_branch: "main", owner: { login: "actual-user" } });
    }
    if (url.includes("/contents/source.zip?ref=main")) return jsonResponse({ message: "Not Found" }, 404);
    throw new Error(`Unexpected ${method} ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/rebuild", {
      method: "POST",
      body: { repoName: "demo-app", zipBase64: iconZipBase64, iconOnly: true },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 409);
    assert.equal(result.code, "missing_source_zip");
  });
});

function b64urlJson(value) {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signTestJwt(payload, secret) {
  const input = `${b64urlJson({ alg: "HS256", typ: "JWT" })}.${b64urlJson(payload)}`;
  return `${input}.${crypto.createHmac("sha256", secret).update(input).digest("base64url")}`;
}

function decodeTestJwt(token) {
  return JSON.parse(Buffer.from(String(token).split(".")[1], "base64url").toString("utf8"));
}

test("activation issues a 30-day session and every reuse renews it silently", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-long-session";
  const token = await issueActivation(env, "GB-LONG-SESSION", deviceId);
  const payload = decodeTestJwt(token);
  const ttl = payload.exp - payload.iat;
  assert.equal(ttl, 30 * 24 * 60 * 60, "the session token must live 30 days");

  const oldPayload = {
    sub: payload.sub,
    role: payload.role,
    cid: payload.cid,
    iat: Math.floor(Date.now() / 1000) - 7200,
    exp: Math.floor(Date.now() / 1000) + ttl - 7200,
  };
  const oldToken = signTestJwt(oldPayload, env.JWT_SECRET);

  await withFetch(async () => jsonResponse({ connected: false }), async () => {
    const response = await worker.fetch(authorized(oldToken, "/github/status"), env);
    assert.equal(response.status, 200);
    const renewed = response.headers.get("X-GitBuild-Token");
    assert.ok(renewed, "an older session must come back with a renewed token");
    const renewedPayload = decodeTestJwt(renewed);
    const now = Math.floor(Date.now() / 1000);
    assert.equal(renewedPayload.exp - renewedPayload.iat, ttl);
    assert.ok(renewedPayload.exp - now > ttl - 120, "the renewed token must be valid for the full 30 days");
    assert.equal(renewedPayload.sub, payload.sub);
    assert.ok(response.headers.get("Access-Control-Expose-Headers").includes("X-GitBuild-Token"));

    const again = await worker.fetch(authorized(renewed, "/github/status"), env);
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("X-GitBuild-Token"), null, "a fresh token must not churn on every call");
  });
});

test("an invalid session is reported with a session code so the app only then asks for the activation code", async () => {
  const env = makeEnv();
  await withFetch(async () => jsonResponse({ connected: false }), async () => {
    const response = await worker.fetch(authorized("not-a-real-token", "/github/status"), env);
    const result = await response.json();
    assert.equal(response.status, 401);
    assert.equal(result.code, "session_invalid");
  });
});

test("a GitHub permission failure keeps its own code so the app never logs the device out for it", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-github-401";
  const token = await issueActivation(env, "GB-GITHUB-401", deviceId);
  await storeGithubConnection(env, deviceId, "actual-user", "gho-github-401-token");
  await withFetch(async input => {
    const url = String(input);
    if (url === "https://api.github.com/repos/actual-user/demo-app") {
      return jsonResponse({ message: "Bad credentials" }, 401);
    }
    throw new Error(`Unexpected ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/rebuild", {
      method: "POST",
      body: { repoName: "demo-app" },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 401);
    assert.equal(result.code, "github_unauthorized");
    assert.match(result.error, /GitHub/);
  });
});
