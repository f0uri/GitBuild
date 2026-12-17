package com.f0uri.gitbuild;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;

/**
 * مزوّد محتوى يشارك ملفات APK المؤقتة مع مثبّت النظام عبر content:// فقط.
 *
 * يعمل بنفس فكرة {@code androidx.core.content.FileProvider} لكنه مبني على أصناف
 * إطار العمل فقط (المشروع بلا تبعيات AndroidX)، ويقرأ الملفات من
 * {@code cache/apk-install} بصلاحية قراءة واحدة يمنحها مثبّت الحزم عند فتح نية التثبيت.
 */
public class ApkInstallProvider extends ContentProvider {

    public static final String APK_MIME_TYPE = "application/vnd.android.package-archive";
    private static final String DIRECTORY_NAME = "apk-install";
    private static final String[] DEFAULT_COLUMNS = {
            OpenableColumns.DISPLAY_NAME,
            OpenableColumns.SIZE,
    };

    public static String authority(Context context) {
        return context.getPackageName() + ".apkprovider";
    }

    public static File directory(Context context) {
        File dir = new File(context.getCacheDir(), DIRECTORY_NAME);
        if (!dir.exists()) {
            //noinspection ResultOfMethodCallIgnored
            dir.mkdirs();
        }
        return dir;
    }

    /** يحوّل ملف APK داخل المجلد المسموح إلى content:// URI يمنحه المتلقي عند فتح النية. */
    public static Uri uriFor(Context context, File file) {
        return new Uri.Builder()
                .scheme("content")
                .authority(authority(context))
                .appendPath(file.getName())
                .build();
    }

    @Override
    public boolean onCreate() {
        return true;
    }

    @Override
    public Cursor query(Uri uri, String[] projection, String selection, String[] selectionArgs,
                        String sortOrder) {
        String[] columns = projection == null || projection.length == 0 ? DEFAULT_COLUMNS : projection;
        MatrixCursor cursor = new MatrixCursor(columns, 1);
        File file;
        try {
            file = resolve(uri);
        } catch (FileNotFoundException error) {
            return cursor;
        }
        Object[] row = new Object[columns.length];
        for (int index = 0; index < columns.length; index++) {
            String column = columns[index];
            if (OpenableColumns.DISPLAY_NAME.equals(column)) {
                row[index] = file.getName();
            } else if (OpenableColumns.SIZE.equals(column)) {
                row[index] = file.length();
            } else {
                row[index] = null;
            }
        }
        cursor.addRow(row);
        return cursor;
    }

    @Override
    public String getType(Uri uri) {
        return APK_MIME_TYPE;
    }

    @Override
    public Uri insert(Uri uri, ContentValues values) {
        throw new UnsupportedOperationException("read-only APK provider");
    }

    @Override
    public int delete(Uri uri, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(Uri uri, ContentValues values, String selection, String[] selectionArgs) {
        return 0;
    }

    @Override
    public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (mode != null && !mode.startsWith("r")) {
            throw new FileNotFoundException("APK provider is read-only");
        }
        File file = resolve(uri);
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    private File resolve(Uri uri) throws FileNotFoundException {
        Context context = getContext();
        if (context == null || uri == null) throw new FileNotFoundException("APK not available");
        String name = uri.getLastPathSegment();
        if (name == null || name.isEmpty()) throw new FileNotFoundException("APK path is empty");
        if (name.indexOf('/') >= 0 || name.indexOf('\\') >= 0 || name.contains("..")) {
            throw new FileNotFoundException("APK path is invalid");
        }
        File base = directory(context);
        File file = new File(base, name);
        try {
            String basePath = base.getCanonicalPath();
            String filePath = file.getCanonicalPath();
            if (!filePath.startsWith(basePath + File.separator)) {
                throw new FileNotFoundException("APK path escapes the install directory");
            }
        } catch (IOException error) {
            throw new FileNotFoundException("APK path is invalid");
        }
        if (!file.isFile()) throw new FileNotFoundException("APK file is missing");
        return file;
    }
}
