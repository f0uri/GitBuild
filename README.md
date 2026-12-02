# GitBuild

تطبيق GitBuild — واجهة عربية لبناء تطبيقات APK، منقولة كما هي من ملف التصميم.
المشروع يعمل بطريقتين من المصدر نفسه (`index.html`):

1. **تطبيق ويب ثابت** يعمل في المتصفح.
2. **تطبيق أندرويد حقيقي (APK)** غلاف WebView يشغّل الواجهة نفسها، مع أيقونة واختيار ملفات وحفظ تنزيلات.

## أيقونة التطبيق

الأيقونة الجديدة شعار أقواس كود ذهبي داخل ترس أسود مع زخرفة ذهبية وخلفية بيضاء.
مصدر الصورة `app-icon.png`، والمعاينة `docs/icon.png`؛ جرى توليد موارد adaptive وملفات mipmap متعددة الكثافات في `android/app/src/main/res/`.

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

للبناء محليًا يلزم Android SDK وGradle 8.7 وJDK 17:

```bash
cd android
gradle :app:assembleDebug
```

الناتج: `android/app/build/outputs/apk/debug/app-debug.apk`.

## بنية مشروع أندرويد

- `android/app/src/main/java/com/f0uri/gitbuild/MainActivity.java` — WebView + رفع الملفات + حفظ التنزيلات.
- `android/app/src/main/assets/index.html` — يُنسخ من جذر المستودع تلقائيًا عند البناء.
- `android/app/src/main/res/` — الأيقونات والثيم.
## الربط الحقيقي بـ GitHub (مطلوب إعداد Cloudflare مرة واحدة)

أزرار ربط GitHub ورفع ZIP وبناء APK تستخدم الآن Cloudflare Worker لتفويض GitHub الحقيقي وإنشاء مستودع وتشغيل Actions. لا يوجد token داخل APK، ولا رجوع إلى تفعيل محلي وهمي. **لن يعمل الربط حتى تنشر Worker وتضع عنوانه في `index.html`**.

اتبع الخطوات التفصيلية في [`cloudflare/README.md`](cloudflare/README.md): أنشئ GitHub OAuth App مع Device Flow، وجهّز KV والأسرار في Cloudflare، ثم انشر Worker. ضع بعدها عنوانه في `window.GITBUILD_API` وأعد بناء APK عبر GitHub Actions.

بعد الإعداد:

1. فعّل التطبيق بكود موجود في Worker KV.
2. اربط GitHub عبر رمز Device Flow الرسمي.
3. اختر ZIP حتى **15 MiB** لمشروع Android Gradle حقيقي.
4. ينشئ التطبيق مستودعًا في حسابك (خاص افتراضيًا ما لم تختر العام)، ويرفع ZIP وworkflow ويشغّل GitHub Actions.
5. يعرض حالة البناء الفعلية ويتيح تنزيل APK Artifact (الاحتفاظ به 30 يومًا).

الـ Workflow الحالي يُنتج APK Debug؛ توقيع Release الخاص وR8 وPlay Integrity ليست مهيأة في هذا التغيير.
