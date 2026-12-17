import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

function loadDecodeRepoFileContent() {
  const start = html.indexOf("function decodeBase64Bytes");
  const end = html.indexOf("function openRepoTextEditor");
  assert.ok(start >= 0 && end > start, "decode helpers must exist before openRepoTextEditor");
  const code = html.slice(start, end);
  return new Function(code + "; return decodeRepoFileContent;")();
}

test("repo editor decodes Worker base64 instead of loading it as plain text", () => {
  assert.match(html, /decodeRepoFileContent\(res\.data\)/);
  assert.match(html, /repoEditorText"\)\.value = decoded\.text/);
  assert.doesNotMatch(html, /repoEditorText"\)\.value = String\(res\.data\.content/);
  assert.match(html, /unchanged \? target\.originalBase64/);
});

test("base64 round-trip preserves UTF-8 text and CRLF bytes", () => {
  const decode = loadDecodeRepoFileContent();
  const original = "مرحبا GitBuild\r\nsecond line — ✓\r\n";
  const base64 = Buffer.from(original, "utf8").toString("base64");
  const wrapped = base64.replace(/(.{8})/g, "$1\n");
  const decoded = decode({ content: wrapped, encoding: "base64" });
  assert.equal(decoded.text, original);
  assert.equal(decoded.base64, base64);
  assert.equal(Buffer.from(decoded.text, "utf8").toString("base64"), base64);
});

test("unchanged save can reuse original base64, preserving BOM bytes", () => {
  const decode = loadDecodeRepoFileContent();
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("hi\r\n", "utf8")]);
  const base64 = bytes.toString("base64");
  const decoded = decode({ content: base64, encoding: "base64" });
  assert.equal(decoded.text, "hi\r\n");
  assert.equal(decoded.base64, base64);
});

test("binary/non-UTF-8 base64 is refused by the text editor decoder", () => {
  const decode = loadDecodeRepoFileContent();
  const base64 = Buffer.from([0xff, 0xfe, 0x00, 0x01]).toString("base64");
  assert.throws(() => decode({ content: base64, encoding: "base64" }));
});
