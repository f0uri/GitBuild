import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const activity = readFileSync(new URL("../android/app/src/main/java/com/f0uri/gitbuild/MainActivity.java", import.meta.url), "utf8");

function sectionBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing section marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing section marker: ${endMarker}`);
  return html.slice(start, end);
}

test("GitHub auth sheet has only the code/copy/link/cancel controls and no explanatory copy", () => {
  const sheet = sectionBetween("<!-- نافذة ربط GitHub المختصرة -->", "<!-- تحديث التطبيق:");
  assert.match(sheet, /<h3 id="githubAuthTitle"[^>]*>ربط حساب GitHub<\/h3>/);
  assert.match(sheet, /<div id="githubAuthPanel" hidden/);
  assert.match(sheet, /id="githubUserCode"/);
  assert.match(sheet, /id="btnCopyGithubCode"[^>]*>نسخ الكود<\/button>/);
  assert.match(sheet, /id="btnAuthorize"[^>]*>ربط<\/button>/);
  assert.match(sheet, /id="btnCancelAuth"[^>]*>إلغاء<\/button>/);
  assert.equal([...sheet.matchAll(/<button\b/g)].length, 3, "only copy, link, and cancel buttons exist in the sheet");
  for (const removed of [
    "Device Flow أصلي على Android",
    "أدخل هذا الرمز في صفحة GitHub",
    "بانتظار موافقتك في GitHub",
    "فتح صفحة التحقق في GitHub",
    "githubAuthStatus",
    "btnOpenGitHubAuth"
  ]) assert.ok(!sheet.includes(removed), `removed auth text/control remains: ${removed}`);
});

test("settings contains exactly the five requested rows and no automatic-check label", () => {
  const settings = sectionBetween('<section class="page" id="page-settings"', '<!-- ===== PAGE: owner settings ===== -->');
  assert.equal([...settings.matchAll(/class="setrow"/g)].length, 5);
  for (const id of ["githubSettingsRow", "btnSound", "btnTheme", "appUpdateRow", "btnDisconnect"]) {
    assert.ok(settings.includes(`id="${id}"`), `missing settings row ${id}`);
  }
  assert.ok(!settings.includes("يفحص GitHub عند فتح التطبيق"));
  assert.ok(!settings.includes("تلقائي"));
  assert.ok(!settings.includes("appUpdateBadge"));
});

test("owner page is limited to connected devices, device toggles, and user-code rotation", () => {
  const owner = sectionBetween('<section class="page" id="page-owner"', "<!-- bottom nav -->");
  assert.ok(owner.includes("الأجهزة المتصلة"));
  assert.ok(owner.includes('id="devicesList"'));
  assert.ok(owner.includes('id="ownerUserCodeInput"'));
  assert.ok(owner.includes('id="btnChangeUserCode"'));
  assert.match(html, /toggle\.textContent = device\.enabled \? "إلغاء التفعيل" : "تفعيل"/);
  assert.ok(!owner.includes("btnDisconnect"));
});

test("APK editor and Android file bridge allow large APKs with chunked native saving", () => {
  assert.match(html, /var MAX_APK_BYTES = 500 \* 1024 \* 1024/);
  assert.match(html, /var MAX_APK_UNCOMPRESSED_BYTES = 500 \* 1024 \* 1024/);
  assert.match(html, /الحد الأقصى 500 MiB/);
  assert.match(html, /الحجم بعد فك الضغط يتجاوز 500 MiB/);
  assert.match(activity, /MAX_NATIVE_SAVE_BYTES = 600L \* 1024L \* 1024L/);
  assert.match(activity, /beginFileSave/);
  assert.match(activity, /appendFileSaveChunk/);
  assert.match(activity, /finishFileSave/);
});

test("GitHub device verification is opened only in the in-app WebView", () => {
  const openMethod = activity.match(/private void openGithubVerification\(String rawUri\) \{[\s\S]*?\n    \}/);
  assert.ok(openMethod, "openGithubVerification method exists");
  assert.match(openMethod[0], /showGithubVerificationDialog/);
  assert.doesNotMatch(openMethod[0], /startActivity\s*\(/);
  assert.match(activity, /private void showGithubVerificationDialog\(String url\)/);
  assert.match(activity, /browser\.setWebViewClient\(new WebViewClient\(\)/);
  assert.match(activity, /private boolean isAllowedGithubVerificationNavigation\(Uri uri\)/);
});
