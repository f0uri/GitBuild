// GitBuild activation-code sync Worker.
// Source of truth for activation codes and per-device status, stored in KV.
// Codes are never stored in plain text: only their SHA-256 hashes are compared.
// Endpoints:
//   GET  /health                         -> { ok: true }
//   POST /activate  { code, device_id, device_name }
//                                        -> { ok, role: "owner"|"user" } or 401 / 403
//   GET  /devices                        (admin) -> list of devices
//   POST /device/:id/disable             (admin)
//   POST /device/:id/enable              (admin)
//   POST /change-user-code { new_code }   (admin)
//   POST /global { enabled: true|false } (admin)
// Admin endpoints require header: X-Admin-Secret: <ADMIN_SECRET>

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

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
      const code = String(body.code || "");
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

      return json({ ok: true, role, device_id: deviceId });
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
