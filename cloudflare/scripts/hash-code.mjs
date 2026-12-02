#!/usr/bin/env node
/**
 * يولّد مفتاح KV لقيمة الكود دون تخزين الكود نفسه.
 *
 * Usage:
 *   CODE_PEPPER='...' node scripts/hash-code.mjs --code 'GB-....-....' --role owner --label 'كود المالك'
 */
import crypto from "node:crypto";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const pepper = process.env.CODE_PEPPER || arg("pepper");
const code = arg("code");
const role = arg("role", "user");
const label = arg("label", role === "owner" ? "كود المالك" : "كود المستخدم");

if (!pepper || !code) {
  console.error("استخدم: CODE_PEPPER='...' node scripts/hash-code.mjs --code 'GB-....-....' --role owner");
  process.exit(1);
}
if (!["owner", "user"].includes(role)) {
  console.error("--role يجب أن يكون owner أو user");
  process.exit(1);
}

const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const id = crypto.createHmac("sha256", pepper).update(normalized).digest("base64url");
const key = `code:${id}`;
const value = JSON.stringify({ role, label });

console.log(`KV key:   ${key}`);
console.log(`KV value: ${value}`);
console.log("\nنفّذ من مجلد cloudflare/:");
console.log(`npx wrangler kv key put --binding=KV '${key}' '${value}'`);