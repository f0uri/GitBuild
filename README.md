# GitBuild

تطبيق GitBuild — واجهة عربية لإدارة مستودعات GitHub وبناء تطبيقات Android.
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

## بناء APK وتحديث التطبيق

يُبنى التطبيق عبر GitHub Actions في `.github/workflows/android.yml`:

- طلبات السحب تُبنى كـ Debug للاختبار.
- دفعات الفرع و`workflow_dispatch` تُبنى كـ Release، ثم تُنشر `GitBuild.apk` في GitHub Releases.
- يزداد `versionCode` تلقائيًا مع كل تشغيل للبناء، ويتحقق التطبيق من أحدث Release عند فتحه وكل 6 ساعات تقريبًا.
- عند توفر تحديث، يعرض التطبيق نافذة داخلية؛ تنزيل الملف لا يبدأ إلا بعد الضغط، ثم يطلب Android موافقتك على التثبيت. قد يطلب Android السماح مرة واحدة بتثبيت التطبيقات من GitBuild.
- احتفظ بمفتاح التوقيع نفسه في كل إصدار؛ تغيير المفتاح يمنع Android من قبول التحديث فوق التطبيق المثبّت.

### إعداد التوقيع (مرة واحدة)

أضف الأسرار التالية في **GitHub → Settings → Secrets and variables → Actions**. لا تضع المفتاح أو كلمات المرور في المستودع:

- `ANDROID_KEYSTORE_BASE64`: ملف keystore كاملًا بصيغة Base64 (مثلًا على Linux: `base64 -w0 release-key.jks`).
- `ANDROID_KEYSTORE_PASSWORD`: كلمة مرور ملف keystore.
- `ANDROID_KEY_ALIAS`: اسم المفتاح داخل الملف.
- `ANDROID_KEY_PASSWORD`: كلمة مرور المفتاح.

لن يُنشر APK Release إذا لم تتوفر هذه الأسرار أو تعذّر توقيعه. يحتفظ إصدار GitHub Actions أيضًا بنسخة Artifact باسم `GitBuild-apk`.

> **الانتقال من APK السابق:** الإصدارات السابقة بُنيت كـ Debug بمفتاح مؤقت من GitHub Actions، لذلك يلزم حذف تلك النسخة مرة واحدة قبل تثبيت أول APK Release. قد يؤدي الحذف إلى طلب كود التفعيل وربط GitHub مجددًا؛ بعد تثبيت أول Release، تقبل التحديثات التالية التثبيت فوقه بالمفتاح الثابت.

للبناء المحلي للاختبار يلزم Android SDK وGradle 8.7 وJDK 17:

```bash
cd android
gradle :app:assembleDebug
```

الناتج: `android/app/build/outputs/apk/debug/app-debug.apk`. يتطلب بناء Release محليًا ضبط متغيرات بيئة keystore نفسها التي يستخدمها workflow.

## بنية مشروع أندرويد

- `android/app/src/main/java/com/f0uri/gitbuild/MainActivity.java` — WebView + رفع الملفات + حفظ التنزيلات + تثبيت APK المبني مباشرة.
- الأيقونة المختارة تُضمَّن في ZIP عند الرفع الأول و«رفع ملف ZIP» لمشروع محفوظ، وتُحفظ مع المشروع المحفوظ (نسخة 256×256) وتُطبَّق تلقائيًا في كل «إعادة بناء»: ينزّل التطبيق `source.zip` من المستودع عبر `GET /github/source`، يحقن الأيقونة بنفس مسار `prepareProjectZip`، ثم يعيد رفعه مع البناء.
- `android/app/src/main/java/com/f0uri/gitbuild/ApkInstallProvider.java` — مزوّد `content://` يشارك ملف APK المؤقت مع مثبّت النظام (بنفس فكرة FileProvider، بلا تبعيات).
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
5. يعرض حالة البناء الفعلية ويتيح تنزيل APK Artifact (الاحتفاظ به 30 يومًا). أثناء البناء يظهر **شريط تقدّم ذهبي** أسفل حلقة الحالة: يُحسب من خطوات GitHub الفعلية (`jobs[].steps[]`) بنسبة الخطوات المكتملة إلى مجموع الخطوات، ويتحدّث مع كل استعلام لحالة البناء، ويُكتب تحت الشريط اسم الخطوة الجارية بالعربية (فك الضغط، تجهيز JDK، تجهيز Android SDK، تجهيز Gradle، بناء APK، حفظ ملف APK) مع عدد الخطوات المكتملة والنسبة المئوية.
 داخل تطبيق أندرويد ينزّل الغلاف الأصلي الـArtifact ويستخرج APK ويفتح نافذة تثبيت النظام مباشرة، دون حفظه في التنزيلات أو تثبيته يدويًا.
6. يعرض تلقائيًا المهمة والخطوة وآخر سطور سجل GitHub Actions عند الفشل مع إمكانية نسخها.
7. زر **«إصلاح تلقائي»** في بطاقة الفشل يرسل `POST /github/autofix` إلى Worker. يفحص الخادم المستودع، ويطبّق كل إصلاح ينطبق (تنظيف CRLF في `gradlew` وإعطاؤه صلاحية التنفيذ أو إنشاؤه، ضبط `local.properties`، إصلاح `settings.gradle`، رفع ذاكرة Gradle في `gradle.properties`، تحديث workflow البناء)، ثم يثبّت الإصلاحات في commit واحد ويعيد تشغيل GitHub Actions، ويرجع قائمة الإصلاحات المطبّقة لعرضها في التطبيق.
8. إذا لم تكن ملفات المشروع موجودة أصلًا في المستودع، يطلب التطبيق بكلمات بسيطة إعادة رفع ملف ZIP. وإن فشل `gradlew` في أثناء البناء يعيد workflow المحاولة تلقائيًا بـ Gradle المثبّت على الـrunner، ويبحث عن APK في كل المسارات `**/build/outputs/apk/*/*.apk` لا في `debug` فقط.

APK الخاص بتطبيق GitBuild نفسه يُوقَّع بمفتاح Release الثابت أعلاه؛ أما ملفات APK التي يبنيها لمشاريع المستخدمين فتتبع إعدادات workflow الخاص بكل مشروع، وقد تكون Debug ما لم يضبط مالك المشروع توقيعه.
