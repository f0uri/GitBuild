package com.f0uri.gitbuild;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ContentValues;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.ArrayList;

/**
 * غلاف أندرويد رقيق حول واجهة GitBuild: يحمّل index.html من assets كما هو،
 * ويضيف اختيار الملفات وحفظ التنزيلات ليعمل التطبيق داخل WebView كتطبيق حقيقي.
 */
public class MainActivity extends Activity {

    private static final int REQ_FILE = 1001;
    private static final int REQ_LEGACY_STORAGE = 1002;

    private WebView web;
    private ValueCallback<Uri[]> fileCallback;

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
            public void saveFile(final String name, final String base64) {
                runOnUiThread(() -> saveToDownloads(name, base64));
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
        String scheme = uri.getScheme();
        if ("http".equals(scheme) || "https".equals(scheme)) {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
                return true;
            } catch (Exception ignored) {
                return false;
            }
        }
        return false;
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
                + "fetch(href).then(function(r){return r.blob();}).then(function(b){"
                + "var fr=new FileReader();"
                + "fr.onloadend=function(){"
                + "var s=String(fr.result);var i=s.indexOf(',');"
                + "GitBuildBridge.saveFile(a.getAttribute('download')||'file.bin',"
                + "i>=0?s.substring(i+1):s);"
                + "};"
                + "fr.readAsDataURL(b);"
                + "});"
                + "},true);"
                + "})();";
        web.evaluateJavascript(js, null);
    }

    private void saveToDownloads(String name, String base64) {
        try {
            byte[] data = Base64.decode(base64, Base64.DEFAULT);
            String safeName = name.replaceAll("[^A-Za-z0-9._-]", "_");
            if (safeName.isEmpty()) safeName = "gitbuild-file";

            String mimeType = safeName.toLowerCase().endsWith(".apk")
                    ? "application/vnd.android.package-archive"
                    : "application/octet-stream";

            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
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

            Toast.makeText(this, "حُفظ في التنزيلات/GitBuild: " + safeName,
                    Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(this, "تعذّر حفظ الملف: " + e.getMessage(),
                    Toast.LENGTH_LONG).show();
        }
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        super.onActivityResult(requestCode, resultCode, data);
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
        if (web != null) {
            web.destroy();
        }
        super.onDestroy();
    }
}