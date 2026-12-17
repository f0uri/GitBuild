import assert from "node:assert/strict";
import test from "node:test";
import JSZip from "../vendor/jszip.min.js";
import projectIcon from "../vendor/project-icon.js";

test("selected images are converted into density-specific PNG app-icon resources", async () => {
  const drawCalls = [];
  const fakeDocument = {
    createElement(name) {
      assert.equal(name, "canvas");
      return {
        width: 0,
        height: 0,
        getContext(kind) {
          assert.equal(kind, "2d");
          return { drawImage(...args) { drawCalls.push(args); } };
        },
        toDataURL(type) {
          assert.equal(type, "image/png");
          return "data:image/png;base64,AQID";
        },
      };
    },
  };
  class FakeImage {
    set src(value) {
      assert.equal(value, "data:image/jpeg;base64,fixture");
      this.naturalWidth = 400;
      this.naturalHeight = 200;
      this.onload();
    }
  }

  const resources = await projectIcon.createAndroidResources("data:image/jpeg;base64,fixture", {
    Image: FakeImage,
    document: fakeDocument,
    atob: (value) => Buffer.from(value, "base64").toString("binary"),
  });

  assert.deepEqual(Object.keys(resources).sort(), [
    "mipmap-hdpi/gitbuild_app_icon.png",
    "mipmap-mdpi/gitbuild_app_icon.png",
    "mipmap-xhdpi/gitbuild_app_icon.png",
    "mipmap-xxhdpi/gitbuild_app_icon.png",
    "mipmap-xxxhdpi/gitbuild_app_icon.png",
  ]);
  for (const bytes of Object.values(resources)) assert.deepEqual([...bytes], [1, 2, 3]);
  assert.equal(drawCalls.length, 5);
  for (const args of drawCalls) {
    assert.deepEqual(args.slice(1, 5), [100, 0, 200, 200], "wide images are center-cropped to a square");
    assert.equal(args[7], args[8], "each density output is square");
  }
  assert.deepEqual(drawCalls.map((args) => args[7]).sort((a, b) => a - b), [48, 72, 96, 144, 192]);
});

test("project archive manifests point at the selected icon and receive its Android resources", async () => {
  const zip = new JSZip();
  const manifestPath = "sample/app/src/main/AndroidManifest.xml";
  zip.file("sample/settings.gradle", "include(':app')");
  zip.file(manifestPath, [
    '<manifest xmlns:android="http://schemas.android.com/apk/res/android">',
    '<application android:label="Demo" android:icon="@mipmap/ic_launcher" android:roundIcon=\'@mipmap/ic_launcher_round\'>',
    "</application>",
    "</manifest>",
  ].join("\n"));
  zip.file("sample/app/src/androidTest/AndroidManifest.xml", "<manifest><application/></manifest>");

  const png = new Uint8Array([137, 80, 78, 71]);
  const resources = {
    "mipmap-mdpi/gitbuild_app_icon.png": png,
    "mipmap-xxxhdpi/gitbuild_app_icon.png": png,
  };
  const result = await projectIcon.applyToZip(zip, resources);

  assert.equal(result.moduleCount, 1);
  assert.equal(result.manifestCount, 1);
  const manifest = await zip.file(manifestPath).async("string");
  assert.match(manifest, /android:icon="@mipmap\/gitbuild_app_icon"/);
  assert.match(manifest, /android:roundIcon='@mipmap\/gitbuild_app_icon'/);
  const mdpiIcon = zip.file("sample/app/src/main/res/mipmap-mdpi/gitbuild_app_icon.png");
  const xxxhdpiIcon = zip.file("sample/app/src/main/res/mipmap-xxxhdpi/gitbuild_app_icon.png");
  assert.ok(mdpiIcon);
  assert.ok(xxxhdpiIcon);
  assert.deepEqual([...await mdpiIcon.async("uint8array")], [...png]);
  assert.deepEqual([...await xxxhdpiIcon.async("uint8array")], [...png]);
  const rebuilt = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
  const roundTrip = await JSZip.loadAsync(rebuilt);
  assert.match(await roundTrip.file(manifestPath).async("string"), /@mipmap\/gitbuild_app_icon/);
  assert.ok(roundTrip.file("sample/app/src/main/res/mipmap-mdpi/gitbuild_app_icon.png"));
  assert.equal(projectIcon.moduleRootFromManifestPath("src/main/AndroidManifest.xml"), "");
  assert.equal(projectIcon.moduleRootFromManifestPath("sample/app/src/main/AndroidManifest.xml"), "sample/app");
});

test("custom icon injection rejects archives without an Android application manifest", async () => {
  const zip = new JSZip();
  zip.file("settings.gradle", "rootProject.name='empty'");
  await assert.rejects(
    projectIcon.applyToZip(zip, { "mipmap-mdpi/gitbuild_app_icon.png": new Uint8Array([1]) }),
    /AndroidManifest\.xml/
  );
});
