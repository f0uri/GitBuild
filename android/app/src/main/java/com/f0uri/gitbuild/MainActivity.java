package com.f0uri.gitbuild;

import android.app.Activity;
import android.app.Dialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import android.util.Base64;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * غلاف أندرويد رقيق حول واجهة GitBuild: يحمّل index.html من assets كما هو،
 * ويضيف اختيار الملفات وحفظ التنزيلات ليعمل التطبيق داخل WebView كتطبيق حقيقي.
 */
public class MainActivity extends Activity {

    private static final int REQ_FILE = 1001;
    private static final int REQ_LEGACY_STORAGE = 1002;
    private static final int REQ_INSTALL_PERMISSION = 1003;
    private static final String RELEASES_API_URL = "https://api.github.com/repos/f0uri/GitBuild/releases/latest";
    private static final String GITHUB_OAUTH_CLIENT_ID = "Ov23liJqt4kN5G7wnnyn";
    private static final String GITHUB_CONNECT_URL = "https://gitbuild-activation.mansouriyoussef070.workers.dev/github/connect";
    private static final String GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
    private static final String GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
    private static final long MAX_NATIVE_SAVE_BYTES = 600L * 1024L * 1024L;

    private WebView web;
    private WebView githubVerificationWebView;
    private Dialog githubVerificationDialog;
    private boolean githubLoginRedirectEnabled;
    private boolean githubLoginRedirectStarted;
    private String githubLoginUserCode = "";
    private String githubLoginVerificationUri = "";
    private String githubLoginVerificationUriComplete = "";
    private final Object chunkedSaveLock = new Object();
    private OutputStream chunkedSaveOutput;
    private Uri chunkedSaveUri;
    private File chunkedSaveFile;
    private String chunkedSaveName;
    private long chunkedSaveExpectedBytes;
    private long chunkedSaveWrittenBytes;
    private ValueCallback<Uri[]> fileCallback;
    private final ExecutorService updateExecutor = Executors.newSingleThreadExecutor();
    private final ExecutorService githubExecutor = Executors.newSingleThreadExecutor();
    private final AtomicInteger githubFlowGeneration = new AtomicInteger(0);
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private volatile Future<?> activeGithubFlow;
    private volatile boolean updateCheckRunning = false;
    private long activeUpdateDownloadId = -1L;
    private int activeUpdateVersionCode = 0;
    private Uri pendingInstallUri;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        web = new WebView(this);
        setContentView(web);

        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setUseWideViewPort(true);
        settings.setLoadWithOverviewMode(true);
        settings.setTextZoom(100);
        // يجعل الواجهة تعرف أنها داخل تطبيق أندرويد لتُلغي إطار الهاتف والمحاكاة.
        settings.setUserAgentString(settings.getUserAgentString() + " GitBuildApp");

        web.setBackgroundColor(0xFF0B0E13);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return openExternal(request.getUrl());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return openExternal(Uri.parse(url));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                injectDownloadBridge();
                resumePendingUpdateDownload();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (fileCallback != null) {
                    fileCallback.onReceiveValue(null);
                }
                fileCallback = callback;

                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                intent.setType("*/*");

                ArrayList<String> mimes = new ArrayList<>();
                for (String accept : params.getAcceptTypes()) {
                    if (accept == null) continue;
                    for (String part : accept.split(",")) {
                        part = part.trim();
                        if (part.contains("/")) {
                            mimes.add(part);
                        } else if (part.equalsIgnoreCase(".zip")) {
                            mimes.add("application/zip");
                        } else if (part.equalsIgnoreCase(".apk")) {
                            mimes.add("application/vnd.android.package-archive");
                        }
                    }
                }
                if (!mimes.isEmpty()) {
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, mimes.toArray(new String[0]));
                }

                try {
                    startActivityForResult(Intent.createChooser(intent, "اختر ملفًا"), REQ_FILE);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    callback.onReceiveValue(null);
                    return false;
                }
                return true;
            }
        });

        web.addJavascriptInterface(new Object() {
            @android.webkit.JavascriptInterface
            public String getDeviceName() {
                String manufacturer = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
                String model = Build.MODEL == null ? "" : Build.MODEL.trim();
                if (model.isEmpty()) return "Android device";
                if (manufacturer.isEmpty()
                        || model.regionMatches(true, 0, manufacturer, 0, manufacturer.length())) {
                    return model;
                }
                return manufacturer + " " + model;
            }

            @android.webkit.JavascriptInterface
            public void saveFile(final String name, final String base64) {
                runOnUiThread(() -> saveToDownloads(name, base64));
            }

            @android.webkit.JavascriptInterface
            public boolean beginFileSave(final String name, final long expectedBytes) {
                return beginChunkedFileSave(name, expectedBytes);
            }

            @android.webkit.JavascriptInterface
            public boolean appendFileSaveChunk(final String base64Chunk) {
                return appendChunkedFileSave(base64Chunk);
            }

            @android.webkit.JavascriptInterface
            public boolean finishFileSave(final boolean complete) {
                return finishChunkedFileSave(complete);
            }

            @android.webkit.JavascriptInterface
            public boolean copyToClipboard(final String text) {
                if (text == null || text.trim().isEmpty()) return false;
                ClipboardManager clipboard = (ClipboardManager) getSystemService(CLIPBOARD_SERVICE);
                if (clipboard == null) return false;
                runOnUiThread(() -> clipboard.setPrimaryClip(ClipData.newPlainText("GitHub code", text)));
                return true;
            }

            @android.webkit.JavascriptInterface
            public void checkForUpdates() {
                checkForLatestRelease();
            }

            @android.webkit.JavascriptInterface
            public void downloadAndInstallUpdate(final String url, final int versionCode) {
                runOnUiThread(() -> enqueueUpdateDownload(url, versionCode));
            }

            @android.webkit.JavascriptInterface
            public void startGithubDeviceFlow(final String sessionToken) {
                startNativeGithubDeviceFlow(sessionToken);
            }

            @android.webkit.JavascriptInterface
            public void cancelGithubDeviceFlow() {
                cancelNativeGithubDeviceFlow();
            }

            @android.webkit.JavascriptInterface
            public void openGithubVerificationUri(final String verificationUri) {
                runOnUiThread(() -> openGithubVerification(verificationUri));
            }

            @android.webkit.JavascriptInterface
            public void openGithubSignup(final String userCode, final String verificationUri,
                                         final String verificationUriComplete) {
                final String safeUserCode = userCode == null ? "" : userCode.trim();
                final String safeVerificationUri = safeGithubVerificationUri(verificationUri);
                final String safeVerificationUriComplete = normalizeGithubDeviceUri(verificationUriComplete);
                runOnUiThread(() -> showGithubSignupDialog(
                        safeUserCode, safeVerificationUri, safeVerificationUriComplete));
            }

            @android.webkit.JavascriptInterface
            public String getAppVersionInfo() {
                String versionName = getInstalledVersionName();
                if (versionName.isEmpty()) versionName = "Android";
                return versionName + " · " + getInstalledVersionCode();
            }
        }, "GitBuildBridge");

        if (Build.VERSION.SDK_INT <= 28
                && checkSelfPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE)
                != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(
                    new String[]{android.Manifest.permission.WRITE_EXTERNAL_STORAGE},
                    REQ_LEGACY_STORAGE);
        }

        web.loadUrl("file:///android_asset/index.html");
    }

    private boolean openExternal(Uri uri) {
        if (isGithubDeviceFlowUri(uri)) {
            openGithubVerification(uri.toString());
            return true;
        }
        String scheme = uri == null ? null : uri.getScheme();
        if ("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme)) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
        return false;
    }

    private boolean isGithubDeviceFlowUri(Uri uri) {
        if (uri == null || !"github.com".equalsIgnoreCase(uri.getHost())) return false;
        String path = uri.getPath();
        if (path != null && path.length() > 1 && path.endsWith("/")) {
            path = path.substring(0, path.length() - 1);
        }
        return "/login/device".equalsIgnoreCase(path);
    }

    private void startNativeGithubDeviceFlow(String rawSessionToken) {
        final String sessionToken = rawSessionToken == null ? "" : rawSessionToken.trim();
        final int generation = githubFlowGeneration.incrementAndGet();
        Future<?> previous = activeGithubFlow;
        if (previous != null) previous.cancel(true);
        if (sessionToken.isEmpty()) {
            JSONObject event = new JSONObject();
            try {
                event.put("status", "error");
                event.put("message", "انتهت جلسة التفعيل — أعد تفعيل التطبيق");
            } catch (Exception ignored) { }
            notifyGithubFlowUiForGeneration(generation, event);
            return;
        }
        activeGithubFlow = githubExecutor.submit(() -> runNativeGithubDeviceFlow(sessionToken, generation));
    }

    private void cancelNativeGithubDeviceFlow() {
        githubFlowGeneration.incrementAndGet();
        Future<?> flow = activeGithubFlow;
        if (flow != null) flow.cancel(true);
        activeGithubFlow = null;
        dismissGithubVerificationDialog();
    }

    private boolean isGithubFlowCurrent(int generation) {
        return !Thread.currentThread().isInterrupted()
                && githubFlowGeneration.get() == generation;
    }

    private void runNativeGithubDeviceFlow(String sessionToken, int generation) {
        try {
            JSONObject device = postFormJson(GITHUB_DEVICE_CODE_URL,
                    "client_id=" + formEncode(GITHUB_OAUTH_CLIENT_ID)
                            + "&scope=" + formEncode("repo workflow"), null);
            int httpStatus = device.optInt("_httpStatus", 0);
            String deviceCode = device.optString("device_code", "");
            String userCode = device.optString("user_code", "");
            String verificationUri = safeGithubVerificationUri(device.optString(
                    "verification_uri", "https://github.com/login/device"));
            String verificationUriComplete = normalizeGithubDeviceUri(
                    device.optString("verification_uri_complete", ""));
            int interval = Math.max(1, device.optInt("interval", 5));
            int expiresIn = Math.max(1, device.optInt("expires_in", 900));
            if (httpStatus < 200 || httpStatus >= 300 || deviceCode.isEmpty() || userCode.isEmpty()) {
                String error = device.optString("error_description",
                        device.optString("error", "تعذّر بدء تفويض GitHub (HTTP " + httpStatus + ")"));
                throw new IOException(error);
            }
            if (!isGithubFlowCurrent(generation)) return;

            JSONObject codeEvent = new JSONObject();
            codeEvent.put("status", "device_code");
            codeEvent.put("userCode", userCode);
            codeEvent.put("verificationUri", verificationUri);
            if (verificationUriComplete != null) {
                codeEvent.put("verificationUriComplete", verificationUriComplete);
            }
            codeEvent.put("interval", interval);
            codeEvent.put("expiresIn", expiresIn);
            notifyGithubFlowUiForGeneration(generation, codeEvent);

            long expiresAt = System.currentTimeMillis() + (long) expiresIn * 1000L;
            while (isGithubFlowCurrent(generation) && System.currentTimeMillis() < expiresAt) {
                Thread.sleep((long) interval * 1000L);
                if (!isGithubFlowCurrent(generation)) return;

                JSONObject result;
                try {
                    String pollBody = "client_id=" + formEncode(GITHUB_OAUTH_CLIENT_ID)
                            + "&device_code=" + formEncode(deviceCode)
                            + "&grant_type=" + formEncode("urn:ietf:params:oauth:grant-type:device_code");
                    result = postFormJson(GITHUB_ACCESS_TOKEN_URL, pollBody, null);
                } catch (IOException networkError) {
                    if (!isGithubFlowCurrent(generation)) return;
                    notifyGithubPending(generation, "تعذّر الاتصال مؤقتًا؛ ستتم إعادة المحاولة وفق الفاصل المحدد من GitHub");
                    continue;
                }

                if (!isGithubFlowCurrent(generation)) return;
                String oauthError = result.optString("error", "");
                if ("authorization_pending".equals(oauthError)) {
                    notifyGithubPending(generation, "بانتظار موافقتك في GitHub…");
                    continue;
                }
                if ("slow_down".equals(oauthError)) {
                    interval += 5;
                    notifyGithubPending(generation, "طلب GitHub إبطاء الاستطلاع؛ الفاصل الجديد " + interval + " ثانية");
                    continue;
                }
                if ("access_denied".equals(oauthError)) {
                    notifyGithubFlowError(generation, "رفضت تفويض GitHub");
                    return;
                }
                if ("expired_token".equals(oauthError)) {
                    notifyGithubFlowError(generation, "انتهت مدة رمز GitHub — ابدأ الربط من جديد");
                    return;
                }

                String accessToken = result.optString("access_token", "");
                int pollStatus = result.optInt("_httpStatus", 0);
                if (pollStatus < 200 || pollStatus >= 300 || accessToken.isEmpty()) {
                    String error = result.optString("error_description",
                            result.optString("error", "لم يكتمل تفويض GitHub (HTTP " + pollStatus + ")"));
                    notifyGithubFlowError(generation, error);
                    return;
                }
                if (!isGithubFlowCurrent(generation)) return;

                JSONObject connected = postGithubTokenToWorker(accessToken, sessionToken);
                int connectStatus = connected.optInt("_httpStatus", 0);
                JSONObject account = connected.optJSONObject("account");
                String login = account == null ? "" : account.optString("login", "");
                if (connectStatus >= 200 && connectStatus < 300
                        && connected.optBoolean("ok", false) && !login.isEmpty()) {
                    JSONObject event = new JSONObject();
                    event.put("status", "connected");
                    JSONObject accountEvent = new JSONObject();
                    accountEvent.put("login", login);
                    event.put("account", accountEvent);
                    notifyGithubFlowUiForGeneration(generation, event);
                } else {
                    String error = connected.optString("error", "تعذّر حفظ ربط GitHub في خادم التفعيل");
                    notifyGithubFlowError(generation, error);
                }
                return;
            }
            notifyGithubFlowError(generation, "انتهت مدة رمز GitHub — ابدأ الربط من جديد");
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } catch (Exception error) {
            notifyGithubFlowError(generation,
                    error.getMessage() == null ? "تعذّر إكمال ربط GitHub" : error.getMessage());
        }
    }

    private JSONObject postGithubTokenToWorker(String accessToken, String sessionToken) throws IOException {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(GITHUB_CONNECT_URL).openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(20000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Content-Type", "application/json; charset=UTF-8");
            connection.setRequestProperty("Authorization", "Bearer " + sessionToken);
            connection.setRequestProperty("User-Agent", "GitBuild-Android");
            JSONObject requestBody = new JSONObject();
            requestBody.put("access_token", accessToken);
            byte[] payload = requestBody.toString().getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(payload.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(payload);
            }
            return readJsonResponse(connection);
        } catch (org.json.JSONException error) {
            throw new IOException("تعذّر تجهيز طلب ربط GitHub", error);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private JSONObject postFormJson(String rawUrl, String formBody, String bearerToken) throws IOException {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(rawUrl).openConnection();
            connection.setRequestMethod("POST");
            connection.setConnectTimeout(15000);
            connection.setReadTimeout(20000);
            connection.setDoOutput(true);
            connection.setRequestProperty("Accept", "application/json");
            connection.setRequestProperty("Content-Type", "application/x-www-form-urlencoded; charset=UTF-8");
            connection.setRequestProperty("User-Agent", "GitBuild-Android");
            if (bearerToken != null && !bearerToken.isEmpty()) {
                connection.setRequestProperty("Authorization", "Bearer " + bearerToken);
            }
            byte[] payload = formBody.getBytes(StandardCharsets.UTF_8);
            connection.setFixedLengthStreamingMode(payload.length);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(payload);
            }
            return readJsonResponse(connection);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private JSONObject readJsonResponse(HttpURLConnection connection) throws IOException {
        int status = connection.getResponseCode();
        InputStream stream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
        StringBuilder responseText = new StringBuilder();
        if (stream != null) {
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(stream, StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) responseText.append(line);
            }
        }
        try {
            JSONObject response = responseText.length() == 0
                    ? new JSONObject() : new JSONObject(responseText.toString());
            response.put("_httpStatus", status);
            return response;
        } catch (org.json.JSONException error) {
            throw new IOException("استجابة JSON غير صالحة (HTTP " + status + ")", error);
        }
    }

    private String formEncode(String value) throws IOException {
        return URLEncoder.encode(value, "UTF-8");
    }

    private String normalizeGithubDeviceUri(String rawUri) {
        try {
            Uri uri = Uri.parse(rawUri);
            String path = uri.getPath();
            if (path != null && path.length() > 1 && path.endsWith("/")) {
                path = path.substring(0, path.length() - 1);
            }
            int port = uri.getPort();
            if ("https".equalsIgnoreCase(uri.getScheme())
                    && "github.com".equalsIgnoreCase(uri.getHost())
                    && (port == -1 || port == 443)
                    && uri.getUserInfo() == null
                    && "/login/device".equalsIgnoreCase(path)) {
                return uri.toString();
            }
        } catch (Exception ignored) { }
        return null;
    }

    private String safeGithubVerificationUri(String rawUri) {
        String safeUri = normalizeGithubDeviceUri(rawUri);
        return safeUri == null ? "https://github.com/login/device" : safeUri;
    }

    private boolean isAllowedGithubVerificationNavigation(Uri uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme())
                || (uri.getPort() != -1 && uri.getPort() != 443)
                || uri.getUserInfo() != null) return false;
        String host = uri.getHost();
        if (host == null) return false;
        host = host.toLowerCase(Locale.ROOT);
        boolean github = host.equals("github.com") || host.endsWith(".github.com")
                || host.equals("githubassets.com") || host.endsWith(".githubassets.com")
                || host.equals("githubusercontent.com") || host.endsWith(".githubusercontent.com");
        boolean google = host.equals("google.com") || host.endsWith(".google.com")
                || host.equals("gstatic.com") || host.endsWith(".gstatic.com")
                || host.equals("googleusercontent.com") || host.endsWith(".googleusercontent.com");
        boolean apple = host.equals("apple.com") || host.endsWith(".apple.com")
                || host.equals("appleid.cdn-apple.com");
        return github || google || apple;
    }

    private boolean isGithubHome(Uri uri) {
        if (uri == null || !"https".equalsIgnoreCase(uri.getScheme())
                || !"github.com".equalsIgnoreCase(uri.getHost())
                || (uri.getPort() != -1 && uri.getPort() != 443)
                || uri.getUserInfo() != null) return false;
        String path = uri.getPath();
        return path == null || path.isEmpty() || "/".equals(path);
    }

    private void setGithubLoginRedirectState(boolean enabled, String userCode,
                                             String verificationUri, String verificationUriComplete) {
        githubLoginRedirectEnabled = enabled;
        githubLoginRedirectStarted = false;
        githubLoginUserCode = userCode == null ? "" : userCode;
        githubLoginVerificationUri = safeGithubVerificationUri(verificationUri);
        String safeComplete = normalizeGithubDeviceUri(verificationUriComplete);
        githubLoginVerificationUriComplete = safeComplete == null ? "" : safeComplete;
    }

    private void clearGithubLoginRedirectState() {
        setGithubLoginRedirectState(false, "", "", "");
    }

    private void continueGithubLoginToDevicePage(WebView view) {
        if (!githubLoginRedirectEnabled || githubLoginRedirectStarted || view == null
                || githubVerificationWebView != view) return;
        Uri currentUri = Uri.parse(view.getUrl() == null ? "" : view.getUrl());
        if (!isGithubHome(currentUri)) return;
        String targetUri = githubLoginVerificationUriComplete;
        if (targetUri.isEmpty()) {
            targetUri = githubLoginVerificationUri;
            if (!githubLoginUserCode.isEmpty()) {
                try {
                    targetUri = Uri.parse(targetUri).buildUpon()
                            .appendQueryParameter("user_code", githubLoginUserCode).build().toString();
                } catch (Exception ignored) { }
            }
        }
        if (targetUri.isEmpty()) return;
        final String redirectUri = targetUri;
        githubLoginRedirectStarted = true;
        view.post(() -> {
            if (githubVerificationWebView == view && githubLoginRedirectEnabled) {
                view.loadUrl(redirectUri);
            }
        });
    }

    private void openGithubVerification(String rawUri) {
        final String safeUri = safeGithubVerificationUri(rawUri);
        runOnUiThread(() -> showGithubVerificationDialog(safeUri));
    }

    private void showGithubVerificationDialog(String url) {
        String safeUri = safeGithubVerificationUri(url);
        showGithubWebDialog(safeUri, false, "", safeUri, "");
    }

    private void showGithubSignupDialog(String userCode, String verificationUri,
                                        String verificationUriComplete) {
        showGithubWebDialog("https://github.com/signup", true,
                userCode, verificationUri, verificationUriComplete);
    }

    private void showGithubWebDialog(String initialUrl, boolean redirectAfterLogin,
                                     String userCode, String verificationUri,
                                     String verificationUriComplete) {
        if (isFinishing() || (Build.VERSION.SDK_INT >= 17 && isDestroyed())) return;
        if (githubVerificationDialog != null && githubVerificationDialog.isShowing()
                && githubVerificationWebView != null) {
            setGithubLoginRedirectState(redirectAfterLogin, userCode,
                    verificationUri, verificationUriComplete);
            githubVerificationWebView.loadUrl(initialUrl);
            return;
        }

        final Dialog dialog = new Dialog(this);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout container = new LinearLayout(this);
        container.setOrientation(LinearLayout.VERTICAL);
        container.setBackgroundColor(Color.WHITE);

        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(dp(8), 0, dp(16), 0);
        toolbar.setBackgroundColor(Color.WHITE);

        Button backButton = new Button(this);
        backButton.setText("‹");
        backButton.setTextSize(28);
        backButton.setAllCaps(false);
        backButton.setMinWidth(dp(48));
        backButton.setMinHeight(dp(48));
        backButton.setPadding(0, 0, 0, 0);
        backButton.setBackgroundColor(Color.TRANSPARENT);
        backButton.setContentDescription("العودة إلى GitBuild");

        TextView title = new TextView(this);
        title.setText("GitHub");
        title.setTextSize(16);
        title.setTextColor(Color.rgb(35, 39, 47));
        toolbar.addView(backButton, new LinearLayout.LayoutParams(dp(48), dp(52)));
        toolbar.addView(title, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        final WebView browser = new WebView(this);
        WebSettings settings = browser.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setSupportMultipleWindows(false);
        browser.setBackgroundColor(Color.WHITE);
        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        cookies.setAcceptThirdPartyCookies(browser, true);
        browser.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return !isAllowedGithubVerificationNavigation(request.getUrl());
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String targetUrl) {
                return !isAllowedGithubVerificationNavigation(Uri.parse(targetUrl));
            }

            @Override
            public void onPageFinished(WebView view, String pageUrl) {
                continueGithubLoginToDevicePage(view);
            }
        });

        container.addView(toolbar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(56)));
        container.addView(browser, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
        dialog.setContentView(container);
        dialog.setCancelable(true);
        dialog.setCanceledOnTouchOutside(false);
        dialog.setOnDismissListener(ignored -> {
            if (githubVerificationWebView == browser) {
                githubVerificationWebView = null;
                clearGithubLoginRedirectState();
            }
            if (githubVerificationDialog == dialog) githubVerificationDialog = null;
            ViewGroup parent = (ViewGroup) browser.getParent();
            if (parent != null) parent.removeView(browser);
            browser.stopLoading();
            browser.destroy();
        });
        backButton.setOnClickListener(view -> dialog.dismiss());

        githubVerificationDialog = dialog;
        githubVerificationWebView = browser;
        setGithubLoginRedirectState(redirectAfterLogin, userCode,
                verificationUri, verificationUriComplete);
        dialog.show();
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(Color.WHITE));
            window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        browser.loadUrl(initialUrl);
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void dismissGithubVerificationDialog() {
        runOnUiThread(() -> {
            Dialog dialog = githubVerificationDialog;
            if (dialog != null && dialog.isShowing()) dialog.dismiss();
        });
    }

    private void notifyGithubPending(int generation, String message) {
        if (!isGithubFlowCurrent(generation)) return;
        JSONObject event = new JSONObject();
        try {
            event.put("status", "pending");
            event.put("message", message);
        } catch (Exception ignored) { }
        notifyGithubFlowUiForGeneration(generation, event);
    }

    private void notifyGithubFlowError(int generation, String message) {
        if (!isGithubFlowCurrent(generation)) return;
        JSONObject event = new JSONObject();
        try {
            event.put("status", "error");
            event.put("message", message);
        } catch (Exception ignored) { }
        notifyGithubFlowUiForGeneration(generation, event);
    }

    private void notifyGithubFlowUiForGeneration(int generation, JSONObject event) {
        if (githubFlowGeneration.get() != generation) return;
        final String quoted = JSONObject.quote(event.toString());
        runOnUiThread(() -> {
            if (web == null || githubFlowGeneration.get() != generation) return;
            String status = event.optString("status", "");
            if ("connected".equals(status) || "error".equals(status)) {
                dismissGithubVerificationDialog();
            }
            String javascript = "if(window.__gitBuildGithubFlow){window.__gitBuildGithubFlow(JSON.parse(" + quoted + "));}";
            web.evaluateJavascript(javascript, null);
        });
    }

    /** يلتقط روابط blob التي ينشئها التطبيق ويحوّلها إلى ملف محفوظ في التنزيلات. */
    private void injectDownloadBridge() {
        String js = "(function(){"
                + "if(window.__gbBridge)return;window.__gbBridge=true;"
                + "document.addEventListener('click',function(e){"
                + "var a=e.target&&e.target.closest?e.target.closest('a[download]'):null;"
                + "if(!a)return;"
                + "var href=a.getAttribute('href')||'';"
                + "if(href.indexOf('blob:')!==0)return;"
                + "e.preventDefault();e.stopPropagation();"
                + "var bridge=window.GitBuildBridge,name=a.getAttribute('download')||'file.bin';"
                + "fetch(href).then(function(r){return r.blob();}).then(function(b){"
                + "if(bridge.beginFileSave&&bridge.appendFileSaveChunk&&bridge.finishFileSave){"
                + "if(!bridge.beginFileSave(name,b.size))return;"
                + "var offset=0,chunkSize=1048576;"
                + "function writeNext(){"
                + "if(offset>=b.size){bridge.finishFileSave(true);return;}"
                + "var end=Math.min(offset+chunkSize,b.size),fr=new FileReader();"
                + "fr.onerror=function(){bridge.finishFileSave(false);};"
                + "fr.onload=function(){"
                + "var dataUrl=String(fr.result||''),comma=dataUrl.indexOf(',');"
                + "if(comma<0||!bridge.appendFileSaveChunk(dataUrl.substring(comma+1))){bridge.finishFileSave(false);return;}"
                + "offset=end;setTimeout(writeNext,0);"
                + "};fr.readAsDataURL(b.slice(offset,end));"
                + "}writeNext();return;"
                + "}"
                + "var fr=new FileReader();fr.onloadend=function(){"
                + "var dataUrl=String(fr.result||''),comma=dataUrl.indexOf(',');"
                + "bridge.saveFile(name,comma>=0?dataUrl.substring(comma+1):dataUrl);"
                + "};fr.readAsDataURL(b);"
                + "}).catch(function(){if(bridge.finishFileSave)bridge.finishFileSave(false);});"
                + "},true);"
                + "})();";
        web.evaluateJavascript(js, null);
    }

    /** يتحقق من أحدث إصدار منشور دون وضع أي رمز وصول داخل التطبيق. */
    private synchronized void checkForLatestRelease() {
        if (updateCheckRunning) return;
        updateCheckRunning = true;
        updateExecutor.execute(this::fetchLatestRelease);
    }

    private void fetchLatestRelease() {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(RELEASES_API_URL).openConnection();
            connection.setRequestMethod("GET");
            connection.setConnectTimeout(12000);
            connection.setReadTimeout(12000);
            connection.setRequestProperty("Accept", "application/vnd.github+json");
            connection.setRequestProperty("X-GitHub-Api-Version", "2022-11-28");
            connection.setRequestProperty("User-Agent", "GitBuild-Android-Updater");
            if (connection.getResponseCode() != HttpURLConnection.HTTP_OK) {
                throw new IOException("GitHub Releases request failed");
            }

            StringBuilder responseText = new StringBuilder();
            try (BufferedReader reader = new BufferedReader(
                    new InputStreamReader(connection.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = reader.readLine()) != null) responseText.append(line);
            }

            JSONObject release = new JSONObject(responseText.toString());
            String tag = release.optString("tag_name", "");
            String body = release.optString("body", "");
            int latestVersionCode = readReleaseVersionCode(tag, body);
            int installedVersionCode = getInstalledVersionCode();
            JSONObject update = new JSONObject();
            if (latestVersionCode <= installedVersionCode) {
                update.put("status", "current");
                update.put("currentVersionCode", installedVersionCode);
                update.put("currentVersionName", getInstalledVersionName());
                notifyUpdateUi(update);
                return;
            }

            String assetUrl = findReleaseAssetUrl(release.optJSONArray("assets"));
            if (!isTrustedUpdateAsset(assetUrl, latestVersionCode)) {
                throw new IOException("Release APK asset is missing or untrusted");
            }

            String versionName = readReleaseVersionName(body);
            if (versionName.isEmpty()) versionName = release.optString("name", "GitBuild " + latestVersionCode);
            update.put("status", "available");
            update.put("versionCode", latestVersionCode);
            update.put("versionName", versionName);
            update.put("currentVersionCode", installedVersionCode);
            update.put("assetUrl", assetUrl);
            update.put("releaseNotes", cleanReleaseNotes(body));
            notifyUpdateUi(update);
        } catch (Exception ignored) {
            notifyUpdateStatus("error");
        } finally {
            if (connection != null) connection.disconnect();
            synchronized (this) {
                updateCheckRunning = false;
            }
        }
    }

    private int readReleaseVersionCode(String tag, String body) {
        Matcher tagMatcher = Pattern.compile("^apk-v(\\d+)$").matcher(tag);
        if (tagMatcher.matches()) return Integer.parseInt(tagMatcher.group(1));
        Matcher bodyMatcher = Pattern.compile("(?m)^Version-Code:\\s*(\\d+)\\s*$").matcher(body);
        return bodyMatcher.find() ? Integer.parseInt(bodyMatcher.group(1)) : -1;
    }

    private String readReleaseVersionName(String body) {
        Matcher matcher = Pattern.compile("(?m)^Version-Name:\\s*(.+?)\\s*$").matcher(body);
        return matcher.find() ? matcher.group(1).trim() : "";
    }

    private String cleanReleaseNotes(String body) {
        String notes = body.replaceAll("(?m)^(Version-Code|Version-Name|Commit):.*(?:\\R|$)", "").trim();
        if (notes.length() > 1600) notes = notes.substring(0, 1600) + "…";
        return notes;
    }

    private String findReleaseAssetUrl(JSONArray assets) {
        if (assets == null) return "";
        for (int i = 0; i < assets.length(); i++) {
            JSONObject asset = assets.optJSONObject(i);
            if (asset != null && "GitBuild.apk".equals(asset.optString("name"))) {
                return asset.optString("browser_download_url", "");
            }
        }
        return "";
    }

    private boolean isTrustedUpdateAsset(String rawUrl, int versionCode) {
        try {
            Uri uri = Uri.parse(rawUrl);
            String expectedPath = "/f0uri/GitBuild/releases/download/apk-v" + versionCode + "/GitBuild.apk";
            return "https".equalsIgnoreCase(uri.getScheme())
                    && "github.com".equalsIgnoreCase(uri.getHost())
                    && expectedPath.equals(uri.getPath());
        } catch (Exception ignored) {
            return false;
        }
    }

    @SuppressWarnings("deprecation")
    private int getInstalledVersionCode() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            long versionCode = Build.VERSION.SDK_INT >= 28
                    ? info.getLongVersionCode()
                    : info.versionCode;
            return (int) Math.min(Integer.MAX_VALUE, versionCode);
        } catch (PackageManager.NameNotFoundException ignored) {
            return 0;
        }
    }

    private String getInstalledVersionName() {
        try {
            PackageInfo info = getPackageManager().getPackageInfo(getPackageName(), 0);
            return info.versionName == null ? "" : info.versionName;
        } catch (PackageManager.NameNotFoundException ignored) {
            return "";
        }
    }

    private void notifyUpdateStatus(String status) {
        JSONObject event = new JSONObject();
        try {
            event.put("status", status);
        } catch (Exception ignored) {
            // JSONObject construction cannot fail for a constant status string.
        }
        notifyUpdateUi(event);
    }

    private void notifyUpdateUi(JSONObject event) {
        final String jsonString = JSONObject.quote(event.toString());
        runOnUiThread(() -> {
            if (web == null) return;
            String js = "if(window.__gitBuildUpdateAvailable){window.__gitBuildUpdateAvailable(JSON.parse("
                    + jsonString + "));}";
            web.evaluateJavascript(js, null);
        });
    }

    private void enqueueUpdateDownload(String rawUrl, int versionCode) {
        if (versionCode <= getInstalledVersionCode() || !isTrustedUpdateAsset(rawUrl, versionCode)) {
            notifyUpdateStatus("download_error");
            return;
        }
        if (activeUpdateDownloadId >= 0 && activeUpdateVersionCode == versionCode) {
            notifyDownloadProgress(-1);
            return;
        }

        DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
        if (manager == null) {
            notifyUpdateStatus("download_error");
            return;
        }
        if (activeUpdateDownloadId >= 0) manager.remove(activeUpdateDownloadId);

        try {
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(rawUrl));
            request.setTitle("GitBuild " + versionCode);
            request.setDescription("جارٍ تنزيل تحديث التطبيق");
            request.setMimeType("application/vnd.android.package-archive");
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setAllowedOverMetered(true);
            request.setAllowedOverRoaming(false);
            String fileName = "GitBuild-update-v" + versionCode + "-" + System.currentTimeMillis() + ".apk";
            request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, fileName);
            activeUpdateVersionCode = versionCode;
            activeUpdateDownloadId = manager.enqueue(request);
            getPreferences(MODE_PRIVATE).edit()
                    .putLong("update_download_id", activeUpdateDownloadId)
                    .putInt("update_download_version", versionCode)
                    .apply();
            notifyDownloadProgress(-1);
            monitorUpdateDownload(activeUpdateDownloadId);
        } catch (Exception ignored) {
            activeUpdateDownloadId = -1L;
            activeUpdateVersionCode = 0;
            clearSavedUpdateDownload();
            notifyUpdateStatus("download_error");
        }
    }

    private void resumePendingUpdateDownload() {
        if (activeUpdateDownloadId >= 0) return;
        long savedId = getPreferences(MODE_PRIVATE).getLong("update_download_id", -1L);
        int savedVersion = getPreferences(MODE_PRIVATE).getInt("update_download_version", 0);
        if (savedId < 0 || savedVersion <= getInstalledVersionCode()) {
            clearSavedUpdateDownload();
            return;
        }
        activeUpdateDownloadId = savedId;
        activeUpdateVersionCode = savedVersion;
        monitorUpdateDownload(savedId);
    }

    private void clearSavedUpdateDownload() {
        getPreferences(MODE_PRIVATE).edit()
                .remove("update_download_id")
                .remove("update_download_version")
                .apply();
    }

    private void monitorUpdateDownload(long downloadId) {
        if (downloadId != activeUpdateDownloadId) return;
        DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
        if (manager == null) {
            failUpdateDownload(downloadId);
            return;
        }

        int status;
        long downloaded;
        long total;
        try (Cursor cursor = manager.query(new DownloadManager.Query().setFilterById(downloadId))) {
            if (cursor == null || !cursor.moveToFirst()) {
                failUpdateDownload(downloadId);
                return;
            }
            status = cursor.getInt(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_STATUS));
            downloaded = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_BYTES_DOWNLOADED_SO_FAR));
            total = cursor.getLong(cursor.getColumnIndexOrThrow(DownloadManager.COLUMN_TOTAL_SIZE_BYTES));
        } catch (Exception ignored) {
            failUpdateDownload(downloadId);
            return;
        }

        if (status == DownloadManager.STATUS_SUCCESSFUL) {
            activeUpdateDownloadId = -1L;
            activeUpdateVersionCode = 0;
            clearSavedUpdateDownload();
            Uri apkUri = manager.getUriForDownloadedFile(downloadId);
            if (apkUri == null) {
                notifyUpdateStatus("download_error");
                return;
            }
            notifyUpdateStatus("downloaded");
            requestInstallPermissionOrLaunch(apkUri);
        } else if (status == DownloadManager.STATUS_FAILED) {
            failUpdateDownload(downloadId);
        } else {
            int progress = total > 0 ? (int) Math.min(100L, downloaded * 100L / total) : -1;
            notifyDownloadProgress(progress);
            mainHandler.postDelayed(() -> monitorUpdateDownload(downloadId), 1000);
        }
    }

    private void notifyDownloadProgress(int progress) {
        JSONObject event = new JSONObject();
        try {
            event.put("status", "downloading");
            event.put("progress", progress);
        } catch (Exception ignored) {
            // Values are local integers and cannot make JSONObject fail.
        }
        notifyUpdateUi(event);
    }

    private void failUpdateDownload(long downloadId) {
        activeUpdateDownloadId = -1L;
        activeUpdateVersionCode = 0;
        clearSavedUpdateDownload();
        DownloadManager manager = (DownloadManager) getSystemService(DOWNLOAD_SERVICE);
        if (manager != null && downloadId >= 0) manager.remove(downloadId);
        notifyUpdateStatus("download_error");
    }

    private void requestInstallPermissionOrLaunch(Uri apkUri) {
        pendingInstallUri = apkUri;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                && !getPackageManager().canRequestPackageInstalls()) {
            notifyUpdateStatus("permission_required");
            try {
                Intent settingsIntent = new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                startActivityForResult(settingsIntent, REQ_INSTALL_PERMISSION);
            } catch (ActivityNotFoundException ignored) {
                Toast.makeText(this, "اسمح لـ GitBuild بتثبيت التطبيقات من إعدادات Android", Toast.LENGTH_LONG).show();
            }
            return;
        }
        launchPackageInstaller(apkUri);
    }

    private void launchPackageInstaller(Uri apkUri) {
        try {
            Intent installIntent = new Intent(Intent.ACTION_VIEW);
            installIntent.setDataAndType(apkUri, "application/vnd.android.package-archive");
            installIntent.setClipData(ClipData.newRawUri("GitBuild update", apkUri));
            installIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            startActivity(installIntent);
            notifyUpdateStatus("install_prompt");
        } catch (ActivityNotFoundException ignored) {
            notifyUpdateStatus("download_error");
            Toast.makeText(this, "تعذّر فتح أداة تثبيت Android", Toast.LENGTH_LONG).show();
        }
    }

    private String sanitizeDownloadName(String name) {
        String safeName = name == null ? "" : name.replaceAll("[^A-Za-z0-9._-]", "_");
        return safeName.isEmpty() ? "gitbuild-file" : safeName;
    }

    private String downloadMimeType(String name) {
        return name != null && name.toLowerCase(Locale.ROOT).endsWith(".apk")
                ? "application/vnd.android.package-archive" : "application/octet-stream";
    }

    private void showSaveMessage(String message) {
        runOnUiThread(() -> Toast.makeText(this, message, Toast.LENGTH_LONG).show());
    }

    private void clearChunkedSaveStateLocked() {
        chunkedSaveOutput = null;
        chunkedSaveUri = null;
        chunkedSaveFile = null;
        chunkedSaveName = null;
        chunkedSaveExpectedBytes = 0L;
        chunkedSaveWrittenBytes = 0L;
    }

    private void abortChunkedFileSaveLocked() {
        try { if (chunkedSaveOutput != null) chunkedSaveOutput.close(); } catch (Exception ignored) { }
        Uri uri = chunkedSaveUri;
        File file = chunkedSaveFile;
        clearChunkedSaveStateLocked();
        if (uri != null) {
            try { getContentResolver().delete(uri, null, null); } catch (Exception ignored) { }
        }
        if (file != null && file.exists()) {
            //noinspection ResultOfMethodCallIgnored
            file.delete();
        }
    }

    private boolean beginChunkedFileSave(String name, long expectedBytes) {
        if (expectedBytes < 0 || expectedBytes > MAX_NATIVE_SAVE_BYTES) {
            showSaveMessage("حجم الملف يتجاوز حد الحفظ على Android (600 MiB)");
            return false;
        }
        synchronized (chunkedSaveLock) {
            if (chunkedSaveOutput != null) abortChunkedFileSaveLocked();
            String safeName = sanitizeDownloadName(name);
            Uri uri = null;
            File file = null;
            OutputStream output = null;
            try {
                if (Build.VERSION.SDK_INT >= 29) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                    values.put(MediaStore.Downloads.MIME_TYPE, downloadMimeType(safeName));
                    values.put(MediaStore.Downloads.RELATIVE_PATH,
                            Environment.DIRECTORY_DOWNLOADS + "/GitBuild");
                    values.put(MediaStore.MediaColumns.IS_PENDING, 1);
                    uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (uri == null) throw new IOException("تعذّر إنشاء الملف");
                    output = getContentResolver().openOutputStream(uri, "w");
                    if (output == null) throw new IOException("تعذّر فتح الملف");
                } else {
                    File directory = new File(
                            Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS),
                            "GitBuild");
                    if (!directory.exists() && !directory.mkdirs()) throw new IOException("تعذّر إنشاء مجلد التنزيلات");
                    file = new File(directory, safeName);
                    output = new FileOutputStream(file, false);
                }
                chunkedSaveOutput = output;
                chunkedSaveUri = uri;
                chunkedSaveFile = file;
                chunkedSaveName = safeName;
                chunkedSaveExpectedBytes = expectedBytes;
                chunkedSaveWrittenBytes = 0L;
                return true;
            } catch (Exception error) {
                try { if (output != null) output.close(); } catch (Exception ignored) { }
                if (uri != null) {
                    try { getContentResolver().delete(uri, null, null); } catch (Exception ignored) { }
                }
                if (file != null && file.exists()) {
                    //noinspection ResultOfMethodCallIgnored
                    file.delete();
                }
                showSaveMessage("تعذّر بدء حفظ الملف: " + String.valueOf(error.getMessage()));
                return false;
            }
        }
    }

    private boolean appendChunkedFileSave(String base64Chunk) {
        synchronized (chunkedSaveLock) {
            if (chunkedSaveOutput == null || base64Chunk == null) return false;
            try {
                byte[] data = Base64.decode(base64Chunk, Base64.NO_WRAP);
                if (data.length > chunkedSaveExpectedBytes - chunkedSaveWrittenBytes) {
                    abortChunkedFileSaveLocked();
                    showSaveMessage("تجاوزت بيانات التنزيل الحجم المتوقع");
                    return false;
                }
                chunkedSaveOutput.write(data);
                chunkedSaveWrittenBytes += data.length;
                return true;
            } catch (Exception error) {
                abortChunkedFileSaveLocked();
                showSaveMessage("تعذّر حفظ جزء من الملف: " + String.valueOf(error.getMessage()));
                return false;
            }
        }
    }

    private boolean finishChunkedFileSave(boolean complete) {
        synchronized (chunkedSaveLock) {
            if (chunkedSaveOutput == null) return false;
            if (!complete || chunkedSaveWrittenBytes != chunkedSaveExpectedBytes) {
                abortChunkedFileSaveLocked();
                showSaveMessage("لم يكتمل حفظ الملف؛ أُزيل الملف الجزئي");
                return false;
            }
            try {
                chunkedSaveOutput.flush();
                chunkedSaveOutput.close();
                chunkedSaveOutput = null;
                String savedName = chunkedSaveName;
                if (chunkedSaveUri != null) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.MediaColumns.IS_PENDING, 0);
                    if (getContentResolver().update(chunkedSaveUri, values, null, null) <= 0) {
                        throw new IOException("تعذّر إكمال حفظ الملف في التنزيلات");
                    }
                }
                clearChunkedSaveStateLocked();
                showSaveMessage("حُفظ في التنزيلات/GitBuild: " + savedName);
                return true;
            } catch (Exception error) {
                abortChunkedFileSaveLocked();
                showSaveMessage("تعذّر إكمال حفظ الملف: " + String.valueOf(error.getMessage()));
                return false;
            }
        }
    }

    private void saveToDownloads(String name, String base64) {
        try {
            long maxEncodedBytes = ((MAX_NATIVE_SAVE_BYTES + 2L) / 3L) * 4L;
            if (base64 == null || base64.length() > maxEncodedBytes) {
                throw new IOException("حجم الملف يتجاوز الحد المسموح");
            }
            byte[] data = Base64.decode(base64, Base64.DEFAULT);
            String safeName = sanitizeDownloadName(name);

            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(MediaStore.Downloads.MIME_TYPE, downloadMimeType(safeName));
                values.put(MediaStore.Downloads.RELATIVE_PATH,
                        Environment.DIRECTORY_DOWNLOADS + "/GitBuild");
                Uri uri = getContentResolver().insert(
                        MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri == null) throw new IOException("تعذّر إنشاء الملف");
                try (OutputStream out = getContentResolver().openOutputStream(uri)) {
                    if (out == null) throw new IOException("تعذّر فتح الملف");
                    out.write(data);
                }
            } else {
                File dir = new File(
                        Environment.getExternalStoragePublicDirectory(
                                Environment.DIRECTORY_DOWNLOADS),
                        "GitBuild");
                if (!dir.exists() && !dir.mkdirs()) throw new IOException("تعذّر إنشاء المجلد");
                try (FileOutputStream out = new FileOutputStream(new File(dir, safeName))) {
                    out.write(data);
                }
            }

            showSaveMessage("حُفظ في التنزيلات/GitBuild: " + safeName);
        } catch (Exception e) {
            showSaveMessage("تعذّر حفظ الملف: " + e.getMessage());
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
        if (requestCode == REQ_INSTALL_PERMISSION) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    && getPackageManager().canRequestPackageInstalls()
                    && pendingInstallUri != null) {
                launchPackageInstaller(pendingInstallUri);
            } else {
                notifyUpdateStatus("permission_required");
            }
            return;
        }
        if (requestCode != REQ_FILE) return;

        Uri[] result = null;
        if (resultCode == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                int count = data.getClipData().getItemCount();
                result = new Uri[count];
                for (int i = 0; i < count; i++) {
                    result[i] = data.getClipData().getItemAt(i).getUri();
                }
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }

        if (fileCallback != null) {
            fileCallback.onReceiveValue(result);
            fileCallback = null;
        }
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web != null && web.canGoBack()) {
            web.goBack();
        } else {
            super.onBackPressed();
        }
    }

    @Override
    protected void onDestroy() {
        cancelNativeGithubDeviceFlow();
        synchronized (chunkedSaveLock) {
            if (chunkedSaveOutput != null) abortChunkedFileSaveLocked();
        }
        updateExecutor.shutdownNow();
        githubExecutor.shutdownNow();
        mainHandler.removeCallbacksAndMessages(null);
        if (web != null) {
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}