#!/usr/bin/env node
/** Generate a strong activation code and its private KV record command. */
import crypto from "node:crypto";

function arg(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const role = arg("role", "user");
const pepper = process.env.CODE_PEPPER || "";
if (!["owner", "user"].includes(role)) {
  console.error("--role must be owner or user");
  process.exit(1);
}
if (!pepper) {
  console.error("Set CODE_PEPPER to the same secret stored in Cloudflare: CODE_PEPPER='...' node scripts/new-code.mjs --role owner");
  process.exit(1);
}

const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const random = crypto.randomBytes(24);
let body = "";
for (let i = 0; i < 20; i++) body += alphabet[random[i] % alphabet.length];
const code = `GB-${body.slice(0, 5)}-${body.slice(5, 10)}-${body.slice(10, 15)}-${body.slice(15, 20)}`;
const normalized = code.toUpperCase().replace(/[^A-Z0-9]/g, "");
const id = crypto.createHmac("sha256", pepper).update(normalized).digest("base64url");
const key = `code:${id}`;
const value = JSON.stringify({ role, label: role === "owner" ? "كود المالك" : "كود المستخدم" });

console.log(`Activation code (copy now; it is not saved to the repository): ${code}`);
console.log(`KV key: ${key}`);
console.log("\nFrom cloudflare/ run:");
console.log(`npx wrangler kv key put --binding=KV '${key}' '${value}'`);
