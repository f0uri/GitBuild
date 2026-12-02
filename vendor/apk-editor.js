(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.GitBuildApkEditor = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var encoder = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
  var decoder = typeof TextDecoder !== "undefined" ? new TextDecoder("utf-8") : null;
  var SIGNATURE_PATH = /^META-INF\/(?:MANIFEST\.MF|[^/]+\.(?:SF|RSA|DSA|EC)|SIG-[^/]+)$/i;
  var TEXT_EXTENSION = /\.(?:txt|xml|json|properties|gradle|kts|md|js|mjs|html|css|yml|yaml|sh|cfg|conf|csv|svg|pro|mf|xml\.txt|kt|java|smali|toml|ini|gitignore|xml\.in)$/i;

  function bytesToBinary(bytes) {
    var result = "";
    var chunkSize = 0x8000;
    for (var i = 0; i < bytes.length; i += chunkSize) {
      var end = Math.min(bytes.length, i + chunkSize);
      var part = "";
      for (var j = i; j < end; j++) part += String.fromCharCode(bytes[j]);
      result += part;
    }
    return result;
  }

  function binaryToBytes(binary) {
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i) & 255;
    return bytes;
  }

  function utf8Bytes(value) {
    if (encoder) return encoder.encode(String(value));
    var escaped = unescape(encodeURIComponent(String(value)));
    return binaryToBytes(escaped);
  }

  function utf8String(bytes) {
    if (decoder) return decoder.decode(bytes);
    return decodeURIComponent(escape(bytesToBinary(bytes)));
  }

  function isPotentialTextPath(path) {
    if (/^(?:AndroidManifest\.xml|resources\.arsc)$/i.test(path)) return false;
    return TEXT_EXTENSION.test(path) || /(?:^|\/)(?:AndroidManifest\.xml)$/i.test(path);
  }

  async function readText(zip, path) {
    var entry = zip.files[path];
    if (!entry || entry.dir) throw new Error("الملف غير موجود داخل APK");
    var bytes = await entry.async("uint8array");
    if (bytes.length > 2 * 1024 * 1024) throw new Error("الملف النصي أكبر من الحد المسموح للتحرير (2 MiB)");
    for (var i = 0; i < Math.min(bytes.length, 65536); i++) {
      if (bytes[i] === 0) throw new Error("هذا الملف ثنائي ولا يمكن تحريره كنص");
    }
    var text = utf8String(bytes);
    if ((text.match(/\uFFFD/g) || []).length > Math.max(4, Math.floor(text.length / 1000))) {
      throw new Error("ترميز الملف غير مدعوم للتحرير النصي");
    }
    return text;
  }

  function sha256Base64(bytes, forge) {
    var md = forge.md.sha256.create();
    var chunkSize = 0x8000;
    for (var i = 0; i < bytes.length; i += chunkSize) {
      md.update(bytesToBinary(bytes.subarray(i, Math.min(bytes.length, i + chunkSize))));
    }
    return forge.util.encode64(md.digest().getBytes());
  }

  function wrapManifestLine(line) {
    var output = [];
    var current = "";
    var currentBytes = 0;
    var points = Array.from(String(line));
    for (var i = 0; i < points.length; i++) {
      var point = points[i];
      var pointBytes = utf8Bytes(point).length;
      if (currentBytes + pointBytes > 70 && current) {
        output.push(current);
        current = " " + point;
        currentBytes = 1 + pointBytes;
      } else {
        current += point;
        currentBytes += pointBytes;
      }
    }
    output.push(current);
    return output.join("\r\n") + "\r\n";
  }

  function renderManifestSection(attributes) {
    var section = "";
    for (var i = 0; i < attributes.length; i++) section += wrapManifestLine(attributes[i]);
    return section + "\r\n";
  }

  function stripSignatures(zip) {
    Object.keys(zip.files).forEach(function (path) {
      if (SIGNATURE_PATH.test(path)) zip.remove(path);
    });
  }

  function preserveCompression(zip) {
    Object.keys(zip.files).forEach(function (path) {
      var entry = zip.files[path];
      if (entry.dir || !entry._data) return;
      var originalMethod = entry._data.compression && entry._data.compression.magic === "\x00\x00"
        ? "STORE" : "DEFLATE";
      var method = path === "resources.arsc" || /\.so$/i.test(path) ? "STORE" : originalMethod;
      zip.file(path, entry._data, {
        binary: true,
        date: entry.date,
        dir: entry.dir,
        comment: entry.comment,
        unixPermissions: entry.unixPermissions,
        dosPermissions: entry.dosPermissions,
        compression: method,
        compressionOptions: entry.options && entry.options.compressionOptions
      });
    });
  }

  function createIdentity(forge) {
    return new Promise(function (resolve, reject) {
      forge.pki.rsa.generateKeyPair({ bits: 2048, e: 0x10001 }, function (error, keys) {
        if (error) return reject(error);
        try {
          var cert = forge.pki.createCertificate();
          cert.publicKey = keys.publicKey;
          cert.serialNumber = forge.util.bytesToHex(forge.random.getBytesSync(16)).replace(/^0+/, "") || "01";
          cert.validity.notBefore = new Date(Date.UTC(2020, 0, 1, 0, 0, 0));
          cert.validity.notAfter = new Date(Date.UTC(2050, 0, 1, 0, 0, 0));
          var subject = [
            { name: "commonName", value: "GitBuild APK Editor" },
            { name: "organizationName", value: "GitBuild" },
            { name: "countryName", value: "MA" }
          ];
          cert.setSubject(subject);
          cert.setIssuer(subject);
          cert.setExtensions([
            { name: "basicConstraints", cA: false },
            { name: "keyUsage", digitalSignature: true, keyEncipherment: true },
            { name: "subjectKeyIdentifier" }
          ]);
          cert.sign(keys.privateKey, forge.md.sha256.create());
          resolve({
            privateKeyPem: forge.pki.privateKeyToPem(keys.privateKey),
            certificatePem: forge.pki.certificateToPem(cert)
          });
        } catch (err) {
          reject(err);
        }
      });
    });
  }

  function signSignatureFile(signatureFile, forge, identity) {
    var privateKey = forge.pki.privateKeyFromPem(identity.privateKeyPem);
    var certificate = forge.pki.certificateFromPem(identity.certificatePem);
    var signedData = forge.pkcs7.createSignedData();
    signedData.content = forge.util.createBuffer(bytesToBinary(utf8Bytes(signatureFile)), "raw");
    signedData.addCertificate(certificate);
    signedData.addSigner({
      key: privateKey,
      certificate: certificate,
      digestAlgorithm: forge.pki.oids.sha256,
      authenticatedAttributes: [
        { type: forge.pki.oids.contentType, value: forge.pki.oids.data },
        { type: forge.pki.oids.messageDigest },
        { type: forge.pki.oids.signingTime }
      ]
    });
    signedData.sign({ detached: true });
    return forge.asn1.toDer(signedData.toAsn1()).getBytes();
  }

  async function signApk(zip, forge, identity) {
    if (!zip || !zip.files || !forge || !forge.pkcs7) throw new Error("مكتبة التوقيع غير متاحة");
    if (!identity || !identity.privateKeyPem || !identity.certificatePem) throw new Error("مفتاح التوقيع المحلي غير صالح");

    stripSignatures(zip);
    preserveCompression(zip);
    var names = Object.keys(zip.files).filter(function (path) {
      return !zip.files[path].dir && path !== "" && !SIGNATURE_PATH.test(path);
    }).sort();
    if (!names.length) throw new Error("لا يحتوي APK على ملفات قابلة للتوقيع");

    var entries = [];
    for (var i = 0; i < names.length; i++) {
      var path = names[i];
      if (/[\r\n\u0000]/.test(path)) throw new Error("يحتوي APK على اسم ملف غير صالح للتوقيع");
      var bytes = await zip.files[path].async("uint8array");
      entries.push({ path: path, digest: sha256Base64(bytes, forge) });
    }

    var manifestHeader = renderManifestSection([
      "Manifest-Version: 1.0",
      "Created-By: GitBuild APK Editor"
    ]);
    var sectionText = [];
    var manifest = manifestHeader;
    for (var j = 0; j < entries.length; j++) {
      var section = renderManifestSection([
        "Name: " + entries[j].path,
        "SHA-256-Digest: " + entries[j].digest
      ]);
      entries[j].manifestSection = section;
      sectionText.push(section);
      manifest += section;
    }

    var sf = renderManifestSection([
      "Signature-Version: 1.0",
      "Created-By: GitBuild APK Editor",
      "SHA-256-Digest-Manifest: " + sha256Base64(utf8Bytes(manifest), forge),
      "SHA-256-Digest-Manifest-Main-Attributes: " + sha256Base64(utf8Bytes(manifestHeader), forge)
    ]);
    for (var k = 0; k < entries.length; k++) {
      sf += renderManifestSection([
        "Name: " + entries[k].path,
        "SHA-256-Digest: " + sha256Base64(utf8Bytes(entries[k].manifestSection), forge)
      ]);
    }

    var signatureBlock = signSignatureFile(sf, forge, identity);
    zip.file("META-INF/MANIFEST.MF", manifest, { binary: false, compression: "DEFLATE" });
    zip.file("META-INF/GITBUILD.SF", sf, { binary: false, compression: "DEFLATE" });
    zip.file("META-INF/GITBUILD.RSA", binaryToBytes(signatureBlock), { binary: true, compression: "STORE" });

    var archive = await zip.generateAsync({
      type: "uint8array",
      compression: "DEFLATE",
      compressionOptions: { level: 6 },
      mimeType: "application/vnd.android.package-archive",
      platform: "DOS",
      streamFiles: false
    });
    return alignStoredApkEntries(archive);
  }

  function get16(bytes, offset) {
    return bytes[offset] | (bytes[offset + 1] << 8);
  }

  function get32(bytes, offset) {
    return (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;
  }

  function set16(bytes, offset, value) {
    bytes[offset] = value & 255;
    bytes[offset + 1] = (value >>> 8) & 255;
  }

  function set32(bytes, offset, value) {
    bytes[offset] = value & 255;
    bytes[offset + 1] = (value >>> 8) & 255;
    bytes[offset + 2] = (value >>> 16) & 255;
    bytes[offset + 3] = (value >>> 24) & 255;
  }

  function decodeZipName(bytes) {
    try { return utf8String(bytes); } catch (error) { return ""; }
  }

  function alignStoredApkEntries(input) {
    var bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
    var minEocd = Math.max(0, bytes.length - 22 - 0xffff);
    var eocd = -1;
    for (var i = bytes.length - 22; i >= minEocd; i--) {
      if (get32(bytes, i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("لم يُعثر على نهاية حزمة APK");

    var entryCount = get16(bytes, eocd + 10);
    var centralOffset = get32(bytes, eocd + 16);
    var centralPosition = centralOffset;
    var records = [];
    for (var recordIndex = 0; recordIndex < entryCount; recordIndex++) {
      if (get32(bytes, centralPosition) !== 0x02014b50) throw new Error("جدول ملفات APK غير صالح");
      var nameLength = get16(bytes, centralPosition + 28);
      var extraLength = get16(bytes, centralPosition + 30);
      var commentLength = get16(bytes, centralPosition + 32);
      var name = decodeZipName(bytes.subarray(centralPosition + 46, centralPosition + 46 + nameLength));
      records.push({
        centralOffset: centralPosition,
        name: name,
        method: get16(bytes, centralPosition + 10),
        localOffset: get32(bytes, centralPosition + 42)
      });
      centralPosition += 46 + nameLength + extraLength + commentLength;
    }

    var targets = records.filter(function (record) {
      return record.method === 0 && (record.name === "resources.arsc" || /\.so$/i.test(record.name));
    }).sort(function (a, b) { return a.localOffset - b.localOffset; });
    if (!targets.length) return bytes;

    var output = bytes;
    var totalInserted = 0;
    targets.forEach(function (target) {
      var localOffset = target.localOffset + totalInserted;
      if (get32(output, localOffset) !== 0x04034b50) throw new Error("ملف محلي داخل APK غير صالح");
      var localNameLength = get16(output, localOffset + 26);
      var localExtraLength = get16(output, localOffset + 28);
      var dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      var alignment = target.name === "resources.arsc" ? 4 : (/\.so$/i.test(target.name) ? 16384 : 1);
      var required = alignment > 1 ? (alignment - (dataOffset % alignment)) % alignment : 0;
      if (!required) {
        target.extraLength = 0;
        return;
      }
      var fieldLength = required < 4 ? required + alignment : required;
      target.extraLength = fieldLength;
      var extra = new Uint8Array(fieldLength);
      extra[0] = 0x35;
      extra[1] = 0xd9;
      extra[2] = (fieldLength - 4) & 255;
      extra[3] = ((fieldLength - 4) >>> 8) & 255;
      var expanded = new Uint8Array(output.length + fieldLength);
      expanded.set(output.subarray(0, dataOffset), 0);
      expanded.set(extra, dataOffset);
      expanded.set(output.subarray(dataOffset), dataOffset + fieldLength);
      set16(expanded, localOffset + 28, localExtraLength + fieldLength);
      output = expanded;
      totalInserted += fieldLength;
    });

    if (!totalInserted) return output;
    var newEocd = eocd + totalInserted;
    var newCentralOffset = centralOffset + totalInserted;
    centralPosition = newCentralOffset;
    for (var centralIndex = 0; centralIndex < entryCount; centralIndex++) {
      if (get32(output, centralPosition) !== 0x02014b50) throw new Error("جدول ملفات APK غير صالح بعد المحاذاة");
      var nameLen = get16(output, centralPosition + 28);
      var extraLen = get16(output, centralPosition + 30);
      var commentLen = get16(output, centralPosition + 32);
      var originalLocalOffset = get32(output, centralPosition + 42);
      var delta = 0;
      for (var targetIndex = 0; targetIndex < targets.length; targetIndex++) {
        if (targets[targetIndex].localOffset < originalLocalOffset) {
          delta += targets[targetIndex].extraLength;
        }
      }
      set32(output, centralPosition + 42, originalLocalOffset + delta);
      centralPosition += 46 + nameLen + extraLen + commentLen;
    }
    set32(output, newEocd + 16, newCentralOffset);
    return output;
  }

  return {
    createIdentity: createIdentity,
    readText: readText,
    isPotentialTextPath: isPotentialTextPath,
    signApk: signApk,
    alignStoredApkEntries: alignStoredApkEntries,
    stripSignatures: stripSignatures,
    _internals: {
      bytesToBinary: bytesToBinary,
      binaryToBytes: binaryToBytes,
      sha256Base64: sha256Base64,
      renderManifestSection: renderManifestSection
    }
  };
});
