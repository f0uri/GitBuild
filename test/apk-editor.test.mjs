import assert from "node:assert/strict";
import { createHash, createVerify, X509Certificate, webcrypto } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import JSZip from "../vendor/jszip.min.js";
import apkEditor from "../vendor/apk-editor.js";

function loadForge() {
  const context = vm.createContext({
    crypto: webcrypto,
    navigator: { appName: "Netscape" },
    console,
    setTimeout,
    clearTimeout,
    ArrayBuffer,
    Uint8Array,
    Uint16Array,
    DataView,
    TextEncoder,
    TextDecoder
  });
  context.window = context;
  context.self = context;
  context.globalThis = context;
  const source = readFile(new URL("../vendor/forge.min.js", import.meta.url), "utf8");
  return source.then((code) => {
    vm.runInContext(code, context, { filename: "forge.min.js" });
    return context.forge;
  });
}

function readDer(bytes, offset = 0) {
  const start = offset;
  const tag = bytes[offset++];
  const firstLengthByte = bytes[offset++];
  let length;
  if (firstLengthByte < 0x80) {
    length = firstLengthByte;
  } else {
    const lengthBytes = firstLengthByte & 0x7f;
    assert.ok(lengthBytes > 0 && lengthBytes <= 4, "unsupported DER length");
    length = 0;
    for (let i = 0; i < lengthBytes; i++) length = length * 256 + bytes[offset++];
  }
  const valueStart = offset;
  const end = valueStart + length;
  assert.ok(end <= bytes.length, "truncated DER value");
  return { tag, start, valueStart, end, raw: bytes.subarray(start, end), value: bytes.subarray(valueStart, end) };
}

function derChildren(bytes, parent) {
  const result = [];
  let offset = parent.valueStart;
  while (offset < parent.end) {
    const child = readDer(bytes, offset);
    result.push(child);
    offset = child.end;
  }
  assert.equal(offset, parent.end, "invalid DER child boundaries");
  return result;
}

function decodeOid(bytes) {
  const values = [];
  let value = 0;
  for (const byte of bytes) {
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      values.push(value);
      value = 0;
    }
  }
  const first = values.shift();
  return [Math.min(Math.floor(first / 40), 2), first < 80 ? first % 40 : first - 80, ...values].join(".");
}

function verifyDetachedCms(signatureBytes, detachedContent) {
  const contentInfo = readDer(signatureBytes);
  const contentInfoFields = derChildren(signatureBytes, contentInfo);
  assert.equal(decodeOid(contentInfoFields[0].value), "1.2.840.113549.1.7.2", "expected SignedData CMS");
  const signedData = derChildren(signatureBytes, contentInfoFields[1])[0];
  const signedDataFields = derChildren(signatureBytes, signedData);
  const certificatesField = signedDataFields.find((field) => field.tag === 0xa0);
  const signerInfosField = signedDataFields.filter((field) => field.tag === 0x31).at(-1);
  assert.ok(certificatesField, "CMS certificate set missing");
  assert.ok(signerInfosField, "CMS signer set missing");

  const signerInfos = derChildren(signatureBytes, signerInfosField);
  assert.equal(signerInfos.length, 1, "expected one CMS signer");
  const signerFields = derChildren(signatureBytes, signerInfos[0]);
  const authenticatedAttributes = signerFields.find((field) => field.tag === 0xa0);
  const signatureField = signerFields.filter((field) => field.tag === 0x04).at(-1);
  assert.ok(authenticatedAttributes, "CMS authenticated attributes missing");
  assert.ok(signatureField, "CMS RSA signature missing");

  const attributesAsSet = Buffer.from(authenticatedAttributes.raw);
  attributesAsSet[0] = 0x31; // CMS signs the DER SET encoding, not the context-specific on-wire tag.
  const attributesSetNode = readDer(attributesAsSet);
  const attributes = derChildren(attributesAsSet, attributesSetNode);
  const messageDigestAttribute = attributes
    .map((attribute) => derChildren(attributesAsSet, attribute))
    .find((fields) => decodeOid(fields[0].value) === "1.2.840.113549.1.9.4");
  assert.ok(messageDigestAttribute, "CMS messageDigest attribute missing");
  const digestNode = derChildren(attributesAsSet, messageDigestAttribute[1])[0];
  assert.deepEqual(
    Buffer.from(digestNode.value),
    createHash("sha256").update(detachedContent).digest(),
    "CMS must sign the emitted .SF bytes"
  );

  const certificateDer = derChildren(signatureBytes, certificatesField)[0].raw;
  const certificate = new X509Certificate(certificateDer);
  return createVerify("RSA-SHA256").update(attributesAsSet).verify(certificate.publicKey, signatureField.value);
}

function parseZipEntries(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let offset = bytes.length - 22; offset >= Math.max(0, bytes.length - 22 - 0xffff); offset--) {
    if (view.getUint32(offset, true) === 0x06054b50) {
      eocd = offset;
      break;
    }
  }
  assert.notEqual(eocd, -1, "ZIP end-of-central-directory not found");
  const count = view.getUint16(eocd + 10, true);
  let centralOffset = view.getUint32(eocd + 16, true);
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(centralOffset, true), 0x02014b50, "invalid ZIP central directory");
    const method = view.getUint16(centralOffset + 10, true);
    const nameLength = view.getUint16(centralOffset + 28, true);
    const extraLength = view.getUint16(centralOffset + 30, true);
    const commentLength = view.getUint16(centralOffset + 32, true);
    const localOffset = view.getUint32(centralOffset + 42, true);
    const name = Buffer.from(bytes.subarray(centralOffset + 46, centralOffset + 46 + nameLength)).toString("utf8");
    assert.equal(view.getUint32(localOffset, true), 0x04034b50, `invalid local header for ${name}`);
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
    entries.set(name, { method, localOffset, dataOffset });
    centralOffset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

test("local APK editor reads text-only entries and rejects binary Android XML", async () => {
  assert.equal(apkEditor.isPotentialTextPath("res/values/strings.xml"), true);
  assert.equal(apkEditor.isPotentialTextPath("AndroidManifest.xml"), false);
  assert.equal(apkEditor.isPotentialTextPath("resources.arsc"), false);

  const zip = new JSZip();
  zip.file("res/values/strings.xml", "<resources><string name=\"app\">GitBuild</string></resources>");
  zip.file("res/layout/compiled.xml", new Uint8Array([0x03, 0x00, 0x08, 0x00]), { binary: true });
  assert.match(await apkEditor.readText(zip, "res/values/strings.xml"), /GitBuild/);
  await assert.rejects(apkEditor.readText(zip, "res/layout/compiled.xml"), /ثنائي/);
});

test("APK build strips stale signatures, creates a valid v1 signature, and aligns Android entries", async () => {
  const forge = await loadForge();
  const identity = await apkEditor.createIdentity(forge);
  const zip = new JSZip();
  const originalManifest = new Uint8Array([0x03, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00]);
  const originalResources = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);
  const originalDex = new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 1, 2, 3]);
  const originalLibrary = new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 9, 8, 7, 6]);
  zip.file("AndroidManifest.xml", originalManifest, { binary: true, compression: "STORE" });
  zip.file("resources.arsc", originalResources, { binary: true, compression: "STORE" });
  zip.file("classes.dex", originalDex, { binary: true, compression: "STORE" });
  zip.file("lib/arm64-v8a/libfixture.so", originalLibrary, { binary: true, compression: "STORE" });
  zip.file("res/values/strings.xml", "<resources><string name=\"app_name\">Before</string></resources>");
  zip.file("META-INF/OLD.SF", "stale signature metadata");
  zip.file("META-INF/OLD.RSA", new Uint8Array([0x01, 0x02, 0x03]), { binary: true, compression: "STORE" });

  const editableText = await apkEditor.readText(zip, "res/values/strings.xml");
  zip.file("res/values/strings.xml", editableText.replace("Before", "After"));
  const signedBytes = await apkEditor.signApk(zip, forge, identity);
  const signedZip = await JSZip.loadAsync(signedBytes);
  const names = Object.keys(signedZip.files).filter((name) => !signedZip.files[name].dir);
  assert.ok(names.includes("META-INF/MANIFEST.MF"));
  assert.ok(names.includes("META-INF/GITBUILD.SF"));
  assert.ok(names.includes("META-INF/GITBUILD.RSA"));
  assert.ok(!names.includes("META-INF/OLD.SF"));
  assert.ok(!names.includes("META-INF/OLD.RSA"));
  assert.match(await signedZip.file("res/values/strings.xml").async("string"), /After/);
  assert.deepEqual(await signedZip.file("AndroidManifest.xml").async("uint8array"), originalManifest);
  assert.deepEqual(await signedZip.file("resources.arsc").async("uint8array"), originalResources);
  assert.deepEqual(await signedZip.file("classes.dex").async("uint8array"), originalDex);
  assert.deepEqual(await signedZip.file("lib/arm64-v8a/libfixture.so").async("uint8array"), originalLibrary);

  const entries = parseZipEntries(signedBytes);
  assert.equal(entries.get("resources.arsc").method, 0, "resources.arsc must be stored uncompressed");
  assert.equal(entries.get("resources.arsc").dataOffset % 4, 0, "resources.arsc must be 4-byte aligned");
  assert.equal(entries.get("lib/arm64-v8a/libfixture.so").method, 0, "native library must be stored uncompressed");
  assert.equal(entries.get("lib/arm64-v8a/libfixture.so").dataOffset % 16384, 0, "native library must be 16 KiB aligned");

  const manifest = await signedZip.file("META-INF/MANIFEST.MF").async("string");
  const signatureFile = Buffer.from(await signedZip.file("META-INF/GITBUILD.SF").async("uint8array"));
  const signatureBlock = await signedZip.file("META-INF/GITBUILD.RSA").async("uint8array");
  const manifestDigest = createHash("sha256").update(manifest, "utf8").digest("base64");
  assert.ok((await signedZip.file("META-INF/GITBUILD.SF").async("string")).includes(`SHA-256-Digest-Manifest: ${manifestDigest}`));
  for (const name of names.filter((entry) => !entry.startsWith("META-INF/"))) {
    const bytes = await signedZip.file(name).async("uint8array");
    const digest = createHash("sha256").update(bytes).digest("base64");
    assert.ok(manifest.includes(`Name: ${name}\r\nSHA-256-Digest: ${digest}\r\n`), `manifest digest missing for ${name}`);
  }
  assert.equal(verifyDetachedCms(signatureBlock, signatureFile), true, "v1 RSA signature must verify over the .SF file");
});
