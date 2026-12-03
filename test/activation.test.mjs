import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const expectedApiBase = "https://gitbuild-activation.mansouriyoussef070.workers.dev";
const expectedActivationUrl = `${expectedApiBase}/activate`;
const apiMatch = html.match(/window\.GITBUILD_API\s*=\s*"([^"]+)"/);
assert.ok(apiMatch, "GITBUILD_API must be configured in index.html");

function sourceBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `Missing source marker: ${startMarker}`);
  assert.notEqual(end, -1, `Missing source marker: ${endMarker}`);
  return html.slice(start, end);
}

const activationHelpers = sourceBetween(
  "  function gbApi(){",
  "  function gbServerRequest("
);
const activationFlow = sourceBetween(
  "  function gbActivationErrorMessage(res){",
  '\n\n  $("#btnActivate").addEventListener("click"'
);

test("activation uses the exact API URL and POST JSON contract", async () => {
  assert.equal(apiMatch[1], expectedApiBase);

  const requests = [];
  const context = vm.createContext({
    window: {
      GITBUILD_API: apiMatch[1],
      GitBuildBridge: { getDeviceName: () => "Google Pixel 8" },
    },
    localStorage: {
      getItem: () => "fixture-device-id",
      setItem: () => {},
    },
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 15)" },
    fetch: (url, options) => {
      requests.push({ url, options });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({
          ok: true,
          role: "owner",
          device_id: "dev-fixture-device-id",
        }),
      });
    },
  });
  vm.runInContext(activationHelpers, context);

  const result = await context.gbActivationRequest("  gb-owner-1234  ");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, expectedActivationUrl);
  assert.equal(requests[0].options.method, "POST");
  assert.equal(requests[0].options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(requests[0].options.body), {
    code: "GB-OWNER-1234",
    device_id: "dev-fixture-device-id",
    device_name: "Google Pixel 8",
  });
  assert.equal(result.ok, true);
  assert.equal(result.data.role, "owner");
});

test("a successful owner activation opens the app without waiting for GitHub", async () => {
  const pages = [];
  const elements = {
    "#btnActivate": { innerHTML: "activate", disabled: false },
    "#connErr": { classList: { remove() {}, add() {} } },
    "#activateErr": { classList: { remove() {}, add() {} } },
    "#activateErrText": { textContent: "" },
    "#codeField": { classList: { remove() {}, add() {} } },
    "#tabbar": { style: {} },
  };
  const storage = {};
  const context = vm.createContext({
    window: {
      GITBUILD_API: apiMatch[1],
      GitBuildBridge: { getDeviceName: () => "Google Pixel 8" },
    },
    localStorage: {
      getItem: key => (key === "gb_device_id" ? "fixture-device-id" : storage[key] || null),
      setItem: (key, value) => { storage[key] = value; },
      removeItem: key => { delete storage[key]; },
    },
    navigator: { userAgent: "Mozilla/5.0 (Linux; Android 15)" },
    fetch: () => Promise.resolve({
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        ok: true,
        role: "owner",
        device_id: "dev-fixture-device-id",
        token: "tok-fixture-session",
        expiresIn: 2592000,
      }),
    }),
    $: (selector) => {
      assert.ok(elements[selector], `Unexpected UI selector ${selector}`);
      return elements[selector];
    },
    actInput: { value: "GB-OWNER-1234" },
    activationRetryCount: 0,
    activated: false,
    sessionRole: null,
    stopActivationRetry() {},
    showActivationConnectionError() { assert.fail("Unexpected connection error"); },
    gbShowActivateError(message) { assert.fail(`Unexpected activation error: ${message}`); },
    addSecEvent() {},
    renderDevices() {},
    applyRole() {},
    updateGithubAccount() {},
    showPage(page) { pages.push(page); },
    toast() {},
    gbLoadGithubStatus() {
      return new Promise(() => {});
    },
    loadGitHubRepos() {},
  });
  vm.runInContext(`${activationHelpers}\n${activationFlow}`, context);

  await context.gbServerActivate("GB-OWNER-1234");

  assert.equal(context.sessionRole, "owner");
  assert.equal(context.activated, true);
  assert.equal(elements["#tabbar"].style.display, "grid");
  assert.deepEqual(pages, ["page-home"]);
  assert.equal(context.window.__gbToken, "tok-fixture-session");
  const stored = JSON.parse(storage.gb_session_v1);
  assert.equal(stored.token, "tok-fixture-session", "the session token must be saved for the next launch");
  assert.equal(stored.role, "owner");
  assert.ok(stored.exp > Math.floor(Date.now() / 1000) + 29 * 24 * 3600, "the saved session must keep its 30-day expiry");
});

test("the activation lock contains no device identifier or device details", () => {
  const start = html.indexOf('<section class="page active" id="page-activate"');
  assert.notEqual(start, -1, "Activation lock section exists");
  const end = html.indexOf("</section>", start);
  assert.notEqual(end, -1, "Activation lock section closes");
  const lockMarkup = html.slice(start, end);

  assert.doesNotMatch(lockMarkup, /deviceChip|device-chip|device_id|device_name|GB-DEV/i);
  assert.doesNotMatch(lockMarkup, /معرّف|معرف الجهاز|هذا الجهاز|معلومات الجهاز/);
  assert.doesNotMatch(html, /id="deviceChip"/);
});
