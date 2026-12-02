# GitBuild

تطبيق GitBuild — واجهة عربية لبناء تطبيقات APK، منقولة كما هي من ملف التصميم.
المشروع يعمل بطريقتين من المصدر نفسه (`index.html`):

1. **تطبيق ويب ثابت** يعمل في المتصفح.
2. **تطبيق أندرويد حقيقي (APK)** غلاف WebView يشغّل الواجهة نفسها، مع أيقونة واختيار ملفات وحفظ تنزيلات.

## أيقونة التطبيق

أيقونة ذهبية بأقواس كود `< >` بتدرّج من `#E9BE5A` إلى `#C9962E` على خلفية داكنة `#0B0E13`،
mأخوذة من شعار التصميم. ملف المعاينة: `docs/icon.png`، والمصدر في
`android/app/src/main/res/` (أيقونات adaptive + كثافات mipmap).

## تشغيل نسخة الويب

```bash
npm run dev     # أو: npm start
```

ثم افتح http://localhost:3000 — يمكن تغيير المنفذ عبر `PORT`.

## بناء نسخة الويب

```bash
npm run build
```

ينتج `dist/index.html` جاهزًا للنشر على أي استضافة ثابتة.

## بناء APK

البناء يتم على GitHub Actions لأنه يحتاج Android SDK:

- workflow: `.github/workflows/android.yml`
- الناتج: `GitBuild.apk` (debug signed، قابل للتثبيت مباشرة)
- يُرفع كـ artifact باسم `GitBuild-apk`، ويُنشر في Releases برابط تنزيل مباشر.

للبناء محليًا يلزم Android SDK وGradle 8.7.1 وJDK 17:

```bash
cd android
gradle :app:assembleDebug
```

الناتج: `android/app/build/outputs/apk/debug/app-debug.apk`.

## بنية مشروع أندرويد

- `android/app/src/main/java/com/f0uri/gitbuild/MainActivity.java` — WebView + رفع الملفات + حفظ التنزيلات.
- `android/app/src/main/assets/index.html` — يُنسخ من جذر المستودع تلقائيًا عند البناء.
- `android/app/src/main/res/` — الأيقونات والثيم.