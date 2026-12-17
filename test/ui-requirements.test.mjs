import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
const activity = readFileSync(new URL("../android/app/src/main/java/com/f0uri/gitbuild/MainActivity.java", import.meta.url), "utf8");
const worker = readFileSync(new URL("../cloudflare/src/index.js", import.meta.url), "utf8");
const androidManifest = readFileSync(new URL("../android/app/src/main/AndroidManifest.xml", import.meta.url), "utf8");
const apkProvider = readFileSync(new URL("../android/app/src/main/java/com/f0uri/gitbuild/ApkInstallProvider.java", import.meta.url), "utf8");

function sectionBetween(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start + startMarker.length);
  assert.notEqual(start, -1, `missing section marker: ${startMarker}`);
  assert.notEqual(end, -1, `missing section marker: ${endMarker}`);
  return html.slice(start, end);
}

test("GitHub auth sheet includes code/copy/link/cancel and social sign-in controls", () => {
  const sheet = sectionBetween("<!-- نافذة ربط GitHub المختصرة -->", "<!-- تحديث التطبيق:");
  assert.match(sheet, /<h3 id="githubAuthTitle"[^>]*>ربط حساب GitHub<\/h3>/);
  assert.match(sheet, /<div id="githubAuthPanel" hidden/);
  assert.match(sheet, /id="githubUserCode"/);
  assert.match(sheet, /id="btnCopyGithubCode"[^>]*>نسخ الكود<\/button>/);
  assert.match(sheet, /id="btnAuthorize"[^>]*>ربط<\/button>/);
  assert.match(sheet, /id="btnCancelAuth"[^>]*>إلغاء<\/button>/);
  assert.match(sheet, /id="btnGoogleGithubLogin"[^>]*>[\s\S]*?تسجيل الدخول بجوجل[\s\S]*?<\/button>/);
  const googleLoginButton = sheet.match(/<button class="btn btn-ghost" id="btnGoogleGithubLogin"[\s\S]*?<\/button>/)?.[0] || "";
  assert.match(googleLoginButton, /<svg[^>]*viewBox="0 0 24 24"[^>]*aria-hidden="true"/);
  for (const color of ["#4285F4", "#34A853", "#FBBC05", "#EA4335"]) {
    assert.ok(googleLoginButton.includes(color), `Google logo color is missing: ${color}`);
  }
  assert.equal([...sheet.matchAll(/<button\b/g)].length, 4, "copy, link, cancel, and social sign-in buttons exist in the sheet");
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

test("upload and APK editor omit the requested explanatory lines and offer a custom app icon", () => {
  const upload = sectionBetween('<section class="page" id="page-home"', '<!-- ===== PAGE: build ===== -->');
  const apkEditor = sectionBetween('<section class="page" id="page-apk"', '<!-- ===== PAGE: settings ===== -->');
  assert.doesNotMatch(upload, /<h3[^>]*>مشروع جديد/);
  assert.ok(!upload.includes("ZIP لمشروع Android Gradle حقيقي"));
  assert.ok(!upload.includes("مشروع Android Gradle (gradlew أو settings.gradle) · حتى 15MiB"));
  assert.ok(!apkEditor.includes("يعمل المحرر محليًا. يمكنه استبدال الملفات"));
  assert.ok(upload.includes('id="iconInput" accept="image/*"'));
  assert.ok(upload.includes('id="iconPreview"'));
  assert.match(upload, /id="btnPickIcon"[^>]*>تغيير الأيقونة<\/button>/);
  assert.ok(!html.includes('<img src="docs/icon.png" alt="" />'));
  assert.match(html, /prepareProjectZip\(selected\.source, selectedIcon\)/);
  assert.match(html, /GitBuildProjectIcon\.applyToZip\(zip, resources\)/);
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

test("GitHub device verification always opens in the user's external browser", () => {
  const openMethod = activity.match(/private void openGithubVerification\(String rawUri\) \{[\s\S]*?\n    \}/);
  assert.ok(openMethod, "openGithubVerification method exists");
  assert.match(openMethod[0], /launchGithubBrowser/);
  assert.doesNotMatch(openMethod[0], /WebView|Dialog/);
  assert.match(activity, /new Intent\(Intent\.ACTION_VIEW, Uri\.parse\(url\)\)/);
  assert.match(activity, /intent\.addCategory\(Intent\.CATEGORY_BROWSABLE\)/);
  assert.match(activity, /buildGithubDevicePageUri\(String userCode, String verificationUri,[\s\S]*?verificationUriComplete\)/);
  assert.match(activity, /if \("connected"\.equals\(status\)\) \{\s*web\.evaluateJavascript\(javascript, ignored -> bringAppToForeground\(\)\)/);
  assert.doesNotMatch(activity, /githubVerificationWebView|githubVerificationDialog|showGithubVerificationDialog/);
});

test("Google sign-in opens GitHub in the external browser without an in-app account picker", () => {
  assert.match(activity, /public void openGithubSignup\(\)[\s\S]*?openGithubSignupInBrowser/);
  assert.match(activity, /private void openGithubSignupInBrowser\(\)[\s\S]*?launchGithubBrowser\("https:\/\/github\.com\/signup"\)/);
  assert.doesNotMatch(activity, /AccountManager|chooseGoogleAccount|REQ_GOOGLE_ACCOUNT/);
  assert.match(html, /window\.GitBuildBridge\.openGithubSignup\(\)/);
  assert.match(html, /openGithubVerificationUri\(\s*githubVerificationUri, githubUserCode, githubVerificationUriComplete\)/);
  assert.match(html, /window\.GitBuildBridge\.startGithubDeviceFlow\(window\.__gbToken\)/);
  assert.doesNotMatch(html, /githubSignupPending|__gitBuildGoogleAccountSelected/);
});

test("GitHub build failures show job, step, log tail, and a copy-details action", () => {
  const build = sectionBetween("<!-- ===== PAGE: build ===== -->", "<!-- ===== PAGE: done ===== -->");
  for (const id of ["failureDetails", "failureJobName", "failureStepName", "failureLog", "failureLogNote", "btnCopyFailureDetails"]) {
    assert.ok(build.includes(`id="${id}"`), `missing failure detail control ${id}`);
  }
  assert.match(build, /آخر سطور سجل الخطوة/);
  assert.match(html, /var failureDetails = data\.failureDetails \|\| null/);
  assert.match(html, /showBuildError\(failureMessage, data\.actionsUrl, failureDetails, true, state\)/);
  assert.match(html, /function renderFailureDetails\(details\)/);
  assert.match(html, /function copyFailureDetails\(\)/);
  assert.match(html, /window\.GitBuildBridge\.copyToClipboard\(text\)/);
  assert.doesNotMatch(html, /افتح سجل GitHub Actions لمعرفة الخطأ الحقيقي/);
});

test("saved projects persist locally and rebuild through the authenticated GitBuild Worker", () => {
  const projects = sectionBetween('<section class="page" id="page-projects"', '<!-- ===== PAGE: store ===== -->');
  assert.match(html, /gitbuild\.saved-projects\.v1/);
  assert.match(html, /projectName:[\s\S]*?repoName:[\s\S]*?repositoryUrl:[\s\S]*?lastBuildState:[\s\S]*?lastFailureReason:[\s\S]*?buildHistory:/);
  assert.match(html, /localStorage\.setItem\(SAVED_PROJECTS_KEY, JSON\.stringify\(savedProjectRecords\)\)/);
  assert.match(projects, /id="savedProjectsList"/);
  assert.match(projects, /id="savedProjectsEmpty"/);
  assert.match(html, /id="btnCancelProjectRebuild"/);
  assert.match(html, /data-rebuild-project/);
  assert.match(html, /startRealGitHubBuild\(selectedSavedProject\.repoName, selectedSavedProject\)/);
  assert.match(html, /var endpoint = "\/github\/rebuild"/);
  assert.match(html, /gbServerCall\(endpoint, body\)/);
  assert.match(html, /Authorization = "Bearer " \+ window\.__gbToken/);
  assert.match(html, /var body = \{ repoName: repoName \}/);
  assert.match(html, /if\(zipBase64\) body\.zipBase64 = zipBase64/);
  assert.match(html, /#repoNameTitle\[hidden\],[\s\S]*?#repoField\[hidden\]/);
});

test("saved repository editing offers ZIP update and an in-app file browser", () => {
  const home = sectionBetween('<section class="page" id="page-home"', '<!-- ===== PAGE: build ===== -->');
  assert.match(home, /id="savedProjectTarget"/);
  assert.ok(home.includes('id="btnChooseRepoZip"'));
  assert.ok(home.includes("<strong>رفع ملف ZIP</strong>"));
  assert.ok(home.includes('id="btnOpenSavedRepoFiles"'));
  assert.ok(home.includes("<strong>تعديل الملفات</strong>"));
  assert.ok(home.includes('id="repoZipInput" accept=".zip,application/zip" hidden'));
  assert.match(html, /if\(setFile\(zipFile\)\) startRealGitHubBuild\(project\.repoName, project, true\)/);
  assert.match(html, /repoBrowserState\(repoName\)\.open = true/);
  assert.ok(html.includes('showPage("page-projects");'));
  assert.match(html, /loadRepoFiles\(repoName, false\)/);
  assert.match(html, /#page-home\.saved-repo-edit-mode #dropzone/);
  assert.match(worker, /function extractRepositoryZip\(archiveBytes\)/);
  assert.match(worker, /async function commitRepositoryZip\(/);
  assert.match(worker, /\/git\/trees/);
  assert.match(worker, /updatedFiles: source \? updatedFiles : 0/);
});

test("saved repository browser offers per-file edit and replace actions, authenticated saves, and ZIP-free rebuild", () => {
  const projects = sectionBetween('<section class="page" id="page-projects"', '<!-- ===== PAGE: store ===== -->');
  for (const id of ["savedProjectsList", "repoUploadInput", "repoEditorText", "repoCommitMessage", "btnRepoEditorSave"]) {
    assert.ok(html.includes(`id="${id}"`), `missing saved repository control ${id}`);
  }
  assert.match(html, /data-toggle-repo-files/);
  assert.match(html, /data-repo-edit-file/);
  assert.match(html, /data-repo-upload-file/);
  assert.match(html, /edit\.textContent = "تحرير"/);
  assert.match(html, /upload\.textContent = state\.uploadingPath === file\.path \? "جارٍ الرفع…" : "رفع ملف"/);
  assert.match(html, /gbServerGet\("\/github\/files\?repo=" \+ encodeURIComponent\(repoName\)\)/);
  assert.match(html, /gbServerGet\("\/github\/file\?repo=" \+ encodeURIComponent\(repoName\) \+ "&path=" \+ encodeURIComponent\(path\)\)/);
  assert.match(html, /gbServerCall\("\/github\/file", \{ repo: target\.repo, path: target\.path, content: base64, message: message \}\)/);
  assert.match(html, /function gbServerRequest\(path, method, body\)[\s\S]*?headers\.Authorization = "Bearer " \+ window\.__gbToken/);
  assert.match(html, /data-rebuild-from-repo/);
  assert.match(html, /startRealGitHubBuild\(projectToRebuild\.repoName \|\| rebuildRepoName, projectToRebuild, false\)/);
  assert.match(html, /request\.projectZip \? readFileAsDataUrl\(request\.projectZip\)/);
  assert.match(html, /if\(zipBase64\) body\.zipBase64 = zipBase64/);
  assert.match(worker, /async function rebuildBuild[\s\S]*?const hasZip = body\.zipBase64 != null/);
  assert.match(html, /browseFiles\.textContent = "تعديل الملفات"/);
  assert.match(html, /rebuildFromRepo\.textContent = "إعادة بناء"/);
});

test("the GitHub repository list offers in-app file editing and a ZIP-free rebuild for every repository", () => {
  const renderLibrary = html.slice(html.indexOf("function renderLibrary()"), html.indexOf("function deepCopyLibrary"));
  assert.ok(renderLibrary.includes('data-toggle-repo-files="'), "every GitHub repository needs an in-app edit button");
  assert.ok(renderLibrary.includes('data-rebuild-from-repo="'), "every GitHub repository needs a rebuild button");
  assert.ok(renderLibrary.includes('data-open-repo="'), "the open-on-GitHub button stays available");
  assert.match(renderLibrary, />تعديل الملفات</);
  assert.match(renderLibrary, />إعادة بناء</);
  assert.match(renderLibrary, />فتح المستودع</);
  assert.match(renderLibrary, /data-repo-file-browser/);
  assert.match(renderLibrary, /renderRepoFileBrowser\(browser, p\)/);
  assert.match(html, /function repoDescriptorFor\(repoName\)[\s\S]*?findSavedProject\(name\)[\s\S]*?\(Array\.isArray\(library\) \? library : \[\]\)/);
  assert.match(html, /function refreshRepoFileBrowser\(repoName\)[\s\S]*?repoDescriptorFor\(browserRepo\)/);
  assert.match(html, /var rebuildRepoName = target\.getAttribute\("data-rebuild-from-repo"\) \|\| "";[\s\S]*?repoDescriptorFor\(rebuildRepoName\)[\s\S]*?startRealGitHubBuild\(projectToRebuild\.repoName \|\| rebuildRepoName, projectToRebuild, false\)/);
  assert.match(html, /var opening = !state\.open;[\s\S]*?if\(opening\)\{[\s\S]*?loadRepoFiles\(repoName, false\)/);
});

test("APK file edit remains local, is saved into the archive, and preserves binary XML handling", () => {
  assert.match(html, /edit\.textContent = "تحرير"/);
  assert.match(html, /function openApkTextEditor\(path\)[\s\S]*?GitBuildApkEditor\.readText\(apkZip, path\)/);
  assert.match(html, /function saveApkTextEdit\(\)[\s\S]*?apkZip\.file\(apkTextPath, text/);
  assert.match(html, /function replaceApkEntry\(path, fileObject\)[\s\S]*?apkZip\.file\(path, new Uint8Array\(buffer\)/);
  assert.match(html, /function saveApkTextEdit\(\)[\s\S]*?markApkPathDirty\(changedPath\)/);
  assert.match(html, /window\.GitBuildApkEditor\.signApk\(zipToSign, window\.forge, identity\)/);
  assert.match(html, /GitBuildApkEditor\.isPotentialTextPath\(path\)/);
});

test("ZIP preflight checks Gradle wrapper, settings, manifest, and compares the last failure", () => {
  assert.match(html, /function inspectProjectZip\(source\)/);
  assert.match(html, /hasGradlew:[\s\S]*?gradlew/);
  assert.match(html, /hasGradleWrapper:[\s\S]*?gradle\\\/wrapper/);
  assert.match(html, /hasSettingsGradle:[\s\S]*?settings\\\.gradle/);
  assert.match(html, /hasAndroidManifest:[\s\S]*?androidmanifest\\\.xml/);
  assert.match(html, /function isGradleWrapperFailure\(reason\)/);
  assert.match(html, /project\.lastFailureReason/);
  assert.match(html, /سبب الفشل السابق كان غياب Gradle Wrapper/);
  assert.match(html, /يبدو أن سبب الفشل السابق المرتبط بالـGradle Wrapper قد أُصلح/);
  assert.match(html, /id="preflightVeil"/);
  assert.match(html, /id="btnConfirmPreflight"/);
});

test("update prompt contains only its title, version, and two action buttons", () => {
  const update = sectionBetween("<!-- تحديث التطبيق:", "<!-- محرر ملفات APK النصية -->");
  const visibleText = update
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<svg\b[\s\S]*?<\/svg>/gi, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  assert.equal(visibleText, "يتوفر تحديث لـ GitBuild لاحقًا تنزيل التحديث");
  assert.match(update, /id="appUpdateVersion"/);
  assert.match(update, /id="btnUpdateLater"[^>]*>لاحقًا<\/button>/);
  assert.match(update, /id="btnDownloadUpdate"[^>]*>تنزيل التحديث<\/button>/);
  assert.equal([...update.matchAll(/<button\b/g)].length, 2);
  assert.doesNotMatch(html, /appUpdateNotes|appUpdateProgress|ما الجديد\؟|سيُنزل APK الرسمي/);
  assert.match(html, /var buildLabel = "build " \+ info\.versionCode/);
  assert.match(html, /versionName \? versionName \+ " · " \+ buildLabel : buildLabel/);
});

test("every button is drawn as a real button with gold primary and glass secondary surfaces", () => {
  const lightTheme = sectionBetween(".screen{", ".screen.dark{");
  const darkTheme = sectionBetween(".screen.dark{", ".screen-bg{");
  for (const theme of [lightTheme, darkTheme]) {
    for (const token of ["--btn-bg:", "--btn-gold-bg:", "--btn-brd:", "--btn-shadow:", "--btn-active-bg:", "--btn-gold-soft-bg:"]) {
      assert.ok(theme.includes(token), `theme is missing the button token ${token}`);
    }
  }
  assert.match(html, /\.btn\{[\s\S]*?border:1px solid var\(--btn-brd\)[\s\S]*?border-radius:16px[\s\S]*?padding:0 22px[\s\S]*?min-height:52px/);
  assert.match(html, /\.btn-gold\{background:var\(--btn-gold-bg\)[\s\S]*?box-shadow:var\(--btn-gold-shadow\)/);
  assert.match(html, /\.btn-ghost\{background:var\(--btn-bg\)[\s\S]*?border:1px solid var\(--btn-brd\)/);
  assert.match(html, /\.btn:active\{[^}]*transform:scale\(\.97\)/);
  assert.match(html, /\.btn-ghost:active\{[^}]*background:var\(--btn-active-bg\)/);
  assert.match(html, /\.mini-btn\{[\s\S]*?background:var\(--btn-gold-soft-bg\)[\s\S]*?border-radius:13px[\s\S]*?min-height:42px/);
  assert.match(html, /\.mini-btn\.neutral\{border-color:var\(--btn-brd\);background:var\(--btn-bg\);color:var\(--ink\)/);
  assert.match(html, /\.mini-btn:active\{[^}]*transform:scale\(\.965\)/);
  assert.match(html, /\.mini-btn\.repo-edit-primary,[\s\S]*?background:var\(--btn-gold-bg\);color:#241a02/);
  assert.match(html, /\.iconbtn\{[\s\S]*?border:1px solid var\(--btn-brd\)/);
  assert.match(html, /\.saved-target\.repo-edit-target \.repo-edit-option:active\{/);
  assert.match(html, /\.setrow\{[^}]*transition:background \.16s ease/);
});

test("a finished build installs its APK through the native installer without visiting Downloads", () => {
  assert.match(activity, /public void installBuiltApk\(final String url, final String token, final String fileName\)/);
  assert.match(activity, /private void startNativeApkInstall\(String rawUrl, String rawToken, String rawName\)/);
  assert.match(activity, /ApkInstallProvider\.uriFor\(MainActivity\.this, apk\)/);
  assert.match(activity, /new Intent\(Intent\.ACTION_VIEW\)/);
  assert.match(activity, /setDataAndType\(apkUri, ApkInstallProvider\.APK_MIME_TYPE\)/);
  assert.match(activity, /addFlags\(Intent\.FLAG_GRANT_READ_URI_PERMISSION\)/);
  assert.match(activity, /Settings\.ACTION_MANAGE_UNKNOWN_APP_SOURCES/);
  assert.match(activity, /canRequestPackageInstalls\(\)/);
  assert.match(activity, /private File extractApkFromArchive\(File archive, File dir, String fileName\)/);
  assert.match(activity, /window\.__gitBuildApkInstall/);

  assert.match(androidManifest, /<uses-permission android:name="android\.permission\.REQUEST_INSTALL_PACKAGES" \/>/);
  assert.match(androidManifest, /<provider[\s\S]*?android:name="\.ApkInstallProvider"[\s\S]*?android:authorities="\$\{applicationId\}\.apkprovider"[\s\S]*?android:exported="false"[\s\S]*?android:grantUriPermissions="true"/);

  assert.match(apkProvider, /public class ApkInstallProvider extends ContentProvider/);
  assert.match(apkProvider, /public static Uri uriFor\(Context context, File file\)/);
  assert.match(apkProvider, /APK_MIME_TYPE = "application\/vnd\.android\.package-archive"/);
  assert.match(apkProvider, /openFile\(Uri uri, String mode\)/);
  assert.match(apkProvider, /APK path escapes the install directory/);

  assert.match(html, /function apkInstallBridge\(\)[\s\S]*?typeof window\.GitBuildBridge\.installBuiltApk === "function"/);
  assert.match(html, /window\.__gitBuildApkInstall = function\(event\)/);
  assert.match(html, /nativeBridge\.installBuiltApk\([\s\S]*?"\/github\/artifact\?repo="/);
  assert.match(html, /label\.textContent = "جارٍ تنزيل APK وتثبيته داخل التطبيق…"/);
});

test("the build failure card offers a real auto-fix button wired to POST /github/autofix", () => {
  const card = sectionBetween('<div class="fixcard" id="fixCard">', '<div class="terminal" id="terminal"');
  assert.match(card, /<button class="btn btn-gold" id="btnAutoFix" type="button">/);
  assert.match(card, /<span class="label">إصلاح تلقائي<\/span>/);
  assert.match(card, /<div class="autofix-actions">/);
  assert.match(card, /<div class="autofix-result" id="autofixResult" hidden>/);
  assert.match(card, /<ul id="autofixList"><\/ul>/);
  assert.match(card, /id="fixTitle"/);
  assert.match(card, /id="fixText"/);
  assert.ok(!card.includes(`<a `), "auto-fix must be a button, not a link");

  assert.match(html, /function runAutoFix\(\)\{/);
  assert.ok(html.includes('gbServerCall("/github/autofix", { repoName: repoName })'));
  assert.ok(html.includes('$("#btnAutoFix").addEventListener("click", runAutoFix);'));
  assert.ok(html.includes('data.code === "missing_project"'));
  assert.ok(html.includes("أعد رفع ملف ZIP ليبدأ البناء من جديد."));
  assert.ok(html.includes("renderAutoFixList(data.fixes || [])"));
  assert.match(html, /\.autofix-actions \.btn\{min-height:48px/);
  assert.match(html, /\.autofix-result\{margin-top:12px/);
  assert.ok(html.includes("resetAutoFixCard();"), "the failure card state must reset between builds");
});

test("the worker exposes the auto-fix endpoint that applies every applicable repair then rebuilds", () => {
  assert.ok(worker.includes('url.pathname === "/github/autofix"'));
  assert.match(worker, /async function autoFixBuild\(request, env, auth\)/);
  for (const id of ["gradlew-crlf", "gradlew-executable", "gradlew-create", "local-properties",
    "local-properties-sdk", "settings-create", "settings-gradle", "gradle-memory", "workflow-update", "retry-build"]) {
    assert.ok(worker.includes(`"${id}"`), `missing auto-fix id ${id}`);
  }
  assert.ok(worker.includes("AUTOFIX_GRADLE_MEMORY_MB = 3072"));
  assert.ok(worker.includes("commitRepoTextFiles("));
  assert.match(worker, /لم نجد ملفات مشروع أندرويد في هذا المستودع\. أعد رفع ملف ZIP ليبدأ البناء من جديد\./);
});

test("the build screen shows a gold progress bar with the running step and real percentage", () => {
  const progress = sectionBetween('<div class="glass-soft buildprog" id="buildProgress" hidden>', '<div class="glass-soft verify-card" id="verifyCard">');
  assert.match(progress, /<b id="buildProgressPct">0%<\/b>/);
  assert.match(progress, /id="buildProgressTrack" role="progressbar"[^>]*aria-valuemin="0"[^>]*aria-valuemax="100"[^>]*aria-valuenow="0"/);
  assert.match(progress, /<i id="buildProgressFill"><\/i>/);
  assert.match(progress, /<span class="k" id="buildProgressTag">الخطوة الجارية<\/span>/);
  assert.match(progress, /<b id="buildProgressStep">بانتظار بدء GitHub Actions…<\/b>/);
  assert.match(progress, /<div class="buildprog-meta" id="buildProgressMeta">/);
  assert.ok(html.includes(".buildprog-track i{position:relative;display:block;height:100%;width:0%;border-radius:99px;background:linear-gradient(270deg,#F2D07E,#D9A83C,#BE8A25)"));
  assert.ok(html.includes(".buildprog.running .buildprog-track i::after"));
  assert.ok(html.includes(".buildprog.done .buildprog-track i"));
  assert.ok(html.includes(".buildprog.failed .buildprog-track i"));
});

test("the progress bar is fed by GitHub job steps on every status poll", () => {
  assert.match(html, /function buildStatusSteps\(data\)\{/);
  assert.ok(html.includes("var jobSteps = Array.isArray(job.steps) ? job.steps : null;"));
  assert.match(html, /function updateBuildProgress\(data, state\)\{/);
  assert.ok(html.includes('Math.round((completed / total) * 100)'));
  assert.ok(html.includes('return step.status === "completed" || !!step.conclusion'));
  assert.ok(html.includes('step.status === "in_progress"'));
  assert.ok(html.includes('$("#buildProgressFill").style.width = percent + "%";'));
  assert.ok(html.includes('track.setAttribute("aria-valuenow", String(percent));'));
  assert.ok(html.includes("var progressPct = updateBuildProgress(data, state);"), "progress must refresh with every status poll");
  assert.ok(html.includes("setRing(progressPct,"), "the ring must follow the same percentage");
  assert.ok(html.includes("resetBuildProgress();"), "a new build resets the bar");
  assert.ok(html.includes("markBuildProgressFailed();"), "a stopped build marks the bar as failed");
  assert.ok(html.includes("showBuildProgressPending("), "the bar appears as soon as a build starts");
});

test("the running GitHub step is labelled in Arabic under the bar", () => {
  const labels = [
    ["(checkout|extract|unzip)", "فك الضغط وتجهيز ملفات المشروع"],
    ["(set up java|jdk|temurin)", "تجهيز JDK"],
    ["android sdk", "تجهيز Android SDK"],
    ["(set up gradle|\\bgradle\\b)", "تجهيز Gradle"],
    ["(build android|assemble|apk build)", "بناء APK"],
    ["(apk artifact|upload artifact|save apk)", "حفظ ملف APK"],
  ];
  for (const [pattern, label] of labels) {
    assert.ok(html.includes(pattern), `missing step pattern ${pattern}`);
    assert.ok(html.includes(label), `missing Arabic step label ${label}`);
  }
  assert.match(html, /function buildStepLabel\(name\)\{/);
  assert.ok(html.includes('return text;'), "unknown steps keep their GitHub name");
  assert.ok(html.includes('$("#buildProgressStep").textContent = buildStepLabel(currentStep.name);'));
});

test("the chosen icon is applied to saved-project ZIP uploads", () => {
  assert.ok(html.includes('if(setFile(zipFile)) startRealGitHubBuild(project.repoName, project, true);'),
    "the saved-project ZIP upload must keep the icon");
  assert.ok(!html.includes("startRealGitHubBuild(project.repoName, project, true, false)"));
  assert.ok(html.includes('var persistedIcon = savedProject && savedProject.iconData ? savedProject.iconData : "";'));
  assert.ok(html.includes("var selectedIcon = includeSelectedIcon === false ? (persistedIcon || null) : (userIconData || persistedIcon || null);"));
  assert.ok(html.includes('return prepareProjectZip(') || html.includes("prepareProjectZip(selected.source, selectedIcon)"));
  assert.ok(html.includes("iconData: selectedIcon"));
});

test("rebuild downloads source.zip, injects the stored icon, and re-uploads it before building", () => {
  assert.ok(worker.includes('url.pathname === "/github/source"'));
  assert.match(html, /function fetchRepoSourceZip\(repoName\)\{/);
  assert.ok(html.includes('gbApi() + "/github/source?repo=" + encodeURIComponent(repoName)'));
  assert.match(html, /function prepareIconRebuild\(project, iconDataUrl\)\{/);
  assert.ok(html.includes("return fetchRepoSourceZip(project.repoName).then(function(blob){"));
  assert.ok(html.includes("return prepareProjectZip(blob, iconDataUrl);"));
  assert.ok(html.includes("return inspectProjectZip(projectZip).then(function(scan){"));
  assert.ok(html.includes("prepareIconRebuild(savedProject, selectedIcon)"));
  assert.ok(html.includes("iconData: selectedIcon"));
  assert.ok(html.includes("fromRepository: false"));
  assert.ok(html.includes("سيُبنى المشروع بأيقونته الحالية"), "a failed icon download falls back to a plain rebuild");
  assert.ok(html.includes("iconOnly: true"), "the icon rebuild is marked so only icon files are committed");
  assert.ok(html.includes("if(zipBase64 && request.iconOnly) body.iconOnly = true;"));
  assert.ok(worker.includes("const iconOnly = body.iconOnly === true;"));
  assert.ok(worker.includes("const previous = previousByPath.get(entry.path);"));
  assert.ok(worker.includes("return !previous || !sameBytes(previous, entry.bytes);"));
});

test("the selected icon is stored with the saved project and reused automatically", () => {
  assert.ok(html.includes('var SAVED_PROJECTS_KEY = "gitbuild.saved-projects.v1";'));
  assert.ok(html.includes('iconData: typeof item.iconData === "string" && item.iconData.indexOf("data:image/") === 0 && item.iconData.length <= 400000 ? item.iconData : "",'));
  assert.ok(html.includes("if(info.iconData) project.iconData = String(info.iconData).slice(0, 400000);"));
  assert.ok(html.includes("iconData: saved.iconData || \"\","));
  assert.match(html, /function applyStoredProjectIcon\(owner, repoName, stored\)\{/);
  assert.match(html, /function persistProjectIcon\(owner, repoName, dataUrl\)\{/);
  assert.match(html, /function iconForStorage\(dataUrl\)\{/);
  assert.match(html, /function persistSelectedIcon\(\)\{/);
  assert.match(html, /function clearPersistedIcon\(\)\{/);
  assert.ok(html.includes('userIconData = selectedSavedProject.iconData || null;'));
  assert.ok(html.includes("renderIconSelection();"));
  assert.ok(html.includes("persistSelectedIcon();"), "picking an icon saves it with the project");
  assert.ok(html.includes("clearPersistedIcon();"), "removing an icon clears it from the project");
  assert.ok(html.includes("if(request.iconData) persistProjectIcon(activeBuildContext.owner, activeBuildContext.repoName, request.iconData);"));
  assert.ok(html.includes("canvas.toDataURL(\"image/png\")"), "stored icons are downscaled for localStorage");
});

test("the activation session is saved once and restored silently on every launch", () => {
  assert.ok(html.includes('var GB_SESSION_KEY = "gb_session_v1";'));
  for (const fn of ["readStoredSession", "persistSession", "clearStoredSession", "setSessionToken", "sessionTokenIsInvalid", "handleSessionRevoked", "bootStoredSession"]) {
    assert.match(html, new RegExp(`function ${fn}\\(`), `missing ${fn}`);
  }
  assert.ok(html.includes('localStorage.setItem(GB_SESSION_KEY, JSON.stringify({'));
  assert.ok(html.includes("setSessionToken(res.data.token, res.data.role, sessionExpFromResponse(res.data));"),
    "activation must persist the session token");
  assert.ok(html.includes("setSessionToken(res.data.token || window.__gbToken, res.data.role || sessionRole, sessionExpFromResponse(res.data));"),
    "the owner gate must persist the renewed token too");
  assert.ok(html.includes('if(!stored || !gbApi()) return;'));
  assert.ok(html.includes('gbServerGet("/github/status").then(function(res){'), "the saved session is validated silently");
  assert.ok(html.includes('if(res.ok){'), "a valid session opens the app directly");
  assert.ok(html.includes("if(data.connected) loadGitHubRepos(false);"), "the GitHub connection is restored without reconnecting");
  assert.ok(html.includes('if((res.status === 401 || res.status === 403) && sessionTokenIsInvalid(res.data)){'),
    "activation is only requested for a genuinely invalid session");
  assert.ok(html.includes("enterAppWithStoredSession("), "offline launches keep the stored session");
  assert.ok(html.includes("bootStoredSession();"), "the restore must run at startup");
  assert.ok(html.includes('page.classList.add("session-restoring")'));
  assert.match(html, /<div class="glass session-boot" id="sessionBoot" aria-live="polite">/);
  assert.ok(html.includes("#page-activate.session-restoring .lock-hero"));
});

test("session renewal and revocation are wired to the worker contract", () => {
  assert.ok(html.includes('renewed = r.headers.get("X-GitBuild-Token") || "";'));
  assert.ok(html.includes('renewedExp = Number(r.headers.get("X-GitBuild-Token-Expires") || 0) || 0;'));
  assert.ok(html.includes('if(renewed) setSessionToken(renewed, data.role, renewedExp || sessionExpFromResponse(data));'));
  assert.ok(html.includes('if(code === "session_invalid") return true;'));
  assert.ok(html.includes('if(code === "github_unauthorized") return false;'));
  assert.ok(html.includes('if(r.status === 401 && sessionTokenIsInvalid(data)) handleSessionRevoked(data);'));
  assert.ok(worker.includes("const SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;"));
  assert.ok(worker.includes("const expiresIn = SESSION_TTL_SECONDS;"));
  assert.ok(worker.includes("function withSessionRefresh(auth, response) {"));
  assert.ok(worker.includes('headers.set("X-GitBuild-Token", auth.renewedToken);'));
  assert.ok(worker.includes("code: \"session_invalid\""));
  assert.ok(worker.includes("code: \"github_unauthorized\""));
  assert.ok(worker.includes("X-GitBuild-Token,X-GitBuild-Token-Expires"));
});
