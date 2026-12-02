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
    assert.ok(requests.some(item => item.url.includes("/actions/workflows/android.yml/dispatches")));
  });
});

test("rebuild updates the existing owned repository files with their SHAs and dispatches Actions", async () => {
  const env = makeEnv();
  const deviceId = "dev-device-rebuild-1";
  const token = await issueActivation(env, "GB-REBUILD-TEST", deviceId);
  const connectionId = crypto.createHmac("sha256", env.CODE_PEPPER).update(deviceId).digest("base64url");
  const iv = crypto.randomBytes(12);
  const keyMaterial = await crypto.webcrypto.subtle.digest("SHA-256", Buffer.from(env.TOKEN_ENCRYPTION_KEY));
  const aesKey = await crypto.webcrypto.subtle.importKey("raw", keyMaterial, { name: "AES-GCM" }, false, ["encrypt"]);
  const cipher = await crypto.webcrypto.subtle.encrypt({ name: "AES-GCM", iv }, aesKey, Buffer.from("gho-rebuild-token"));
  await env.KV.put(`github:${connectionId}`, JSON.stringify({
    token: `${iv.toString("base64url")}.${Buffer.from(cipher).toString("base64url")}`,
    login: "actual-user",
    connectedAt: new Date().toISOString(),
  }));

  const zipBase64 = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x47, 0x69, 0x74, 0x42, 0x75, 0x69, 0x6c, 0x64]).toString("base64");
  const requests = [];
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
    if (url.includes("/contents/source.zip?ref=main") && method === "GET") {
      return jsonResponse({ sha: "source-sha-old" });
    }
    if (url.includes("/contents/.github/workflows/android.yml?ref=main") && method === "GET") {
      return jsonResponse({ sha: "workflow-sha-old" });
    }
    if (url.includes("/contents/source.zip") && method === "PUT") {
      return jsonResponse({ content: { path: "source.zip" } });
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
      body: { repoName: "demo-app", zipBase64 },
    }), env);
    const result = await response.json();
    assert.equal(response.status, 200, JSON.stringify(result));
    assert.equal(result.rebuilt, true);
    assert.equal(result.repository.fullName, "actual-user/demo-app");
    assert.equal(result.repository.htmlUrl, "https://github.com/actual-user/demo-app");
    assert.equal(result.state, "queued");
    assert.equal(requests.length, 6);
    assert.equal(requests.some(item => item.url === "https://api.github.com/user/repos"), false);
    const sourceUpdate = requests.find(item => item.url.includes("/contents/source.zip") && item.method === "PUT");
    const workflowUpdate = requests.find(item => item.url.includes("/contents/.github/workflows/android.yml") && item.method === "PUT");
    assert.equal(JSON.parse(sourceUpdate.body).sha, "source-sha-old");
    assert.equal(JSON.parse(sourceUpdate.body).content, zipBase64);
    assert.equal(JSON.parse(workflowUpdate.body).sha, "workflow-sha-old");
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
      body: { repoName: "foreign-repo", zipBase64: Buffer.from([0x50, 0x4b, 0x03, 0x04]).toString("base64") },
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
      return jsonResponse({ jobs: [{ steps: [{ name: "Checkout uploaded project", status: "completed", conclusion: "success" }, { name: "Extract and build uploaded Android project", status: "completed", conclusion: "success" }] }] });
    }
    throw new Error(`Unexpected ${url}`);
  }, async () => {
    const response = await worker.fetch(authorized(token, "/github/build-status?repo=demo-app"), env);
    const result = await response.json();
    assert.equal(response.status, 200);
    assert.equal(result.state, "success");
    assert.equal(result.run.id, 987);
    assert.equal(result.jobs.length, 2);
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
    assert.equal(result.jobs[1].jobName, "Build Android APK");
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
