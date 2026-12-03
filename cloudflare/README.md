# GitBuild: Cloudflare Worker + GitHub OAuth/API

هذا المشروع يضيف ربط GitHub حقيقيًا للتطبيق؛ لا توجد شاشة OAuth وهمية أو رفع محلي معلن كأنه نجح.

## ما الذي يفعله Worker؟

- يتحقق من كود التفعيل في KV، ويربطه بمعرّف جهاز، ويصدر JWT لمدة ساعة.
- يبدأ GitHub OAuth **Device Flow**. يعرض التطبيق `user_code` المؤقت لإدخاله في GitHub؛ أما `device_code` وOAuth access token فيبقيان داخل Worker، ويُخزّن access token مشفرًا بـ AES-GCM في KV.
- يقرأ قائمة المستودعات ويتحقق من الاسم عبر GitHub API.
- ينشئ مستودعًا فعليًا، ويرفع `source.zip` وملف GitHub Actions، ثم يرسل `workflow_dispatch`.
- يعيد حالة GitHub Actions وخطواته الحقيقية، ويتيح تنزيل APK Artifact.

المسارات الأساسية:

| المسار | الوظيفة |
| --- | --- |
| `GET /health` | فحص Worker وبيان إعداد OAuth |
| `POST /activate` | تفعيل جهاز وإرجاع JWT قصير الصلاحية |
| `POST /verify` | التحقق من الجلسة؛ يعيد رمزًا مجدّدًا في `token` عند تجاوز الجلسة ساعة من عمرها |
| `POST /verify` | التحقق من JWT والتفعيل في KV |
| `POST /github/device/start` | بدء GitHub Device Flow وإرجاع رمز المستخدم المؤقت |
| `POST /github/device/poll` | استطلاع موافقة المستخدم؛ لا يُرسل GitHub token إلى التطبيق |
| `GET /github/status` | حالة الربط واسم الحساب |
| `POST /github/disconnect` | حذف نسخة OAuth المشفرة من KV |
| `GET /github/repos` | قائمة مستودعات الحساب المفوّض |
| `GET /github/repos/check?name=...` | التحقق من توفر الاسم عبر GitHub |
| `POST /github/build` | إنشاء مستودع، رفع ZIP وworkflow، ثم تشغيل Actions |
| `GET /github/build-status?repo=...` | حالة التنفيذ وخطواته (`jobs[].steps[]` مع `name`/`status`/`conclusion`، وقائمة `steps` مسطّحة للتوافق) والـ Artifact، واسم المهمة والخطوة وآخر سطور السجل عند الفشل |
| `GET /github/source?repo=...` | `source.zip` خام من المستودع ليحقن فيه التطبيق الأيقونة المختارة ثم يعيد رفعه قبل إعادة البناء |
| `GET /github/artifact?repo=...&runId=...` | تنزيل حزمة Artifact من GitHub عبر Worker |

## متطلبات قبل النشر

### 1. إنشاء GitHub OAuth App

من GitHub: **Settings → Developer settings → OAuth Apps → New OAuth App**.

- أدخل اسم التطبيق ورابط Worker في Homepage URL بعد نشره.
- فعّل **Enable Device Flow** من إعدادات OAuth App.
- Device Flow لا يحتاج redirect callback. إذا فرض GitHub حقلًا، أدخل رابط Worker.
- انسخ Client ID وضعه في `cloudflare/wrangler.toml` مكان `PASTE_OAUTH_APP_CLIENT_ID`.
- الصلاحيات المستخدمة: `repo workflow` لإنشاء المستودعات وكتابة workflow وتشغيله.

Client ID علني ويمكن حفظه في `wrangler.toml`. **لا تضع OAuth secret أو GitHub access token في APK أو المستودع.**

### 2. إعداد Worker وKV

```bash
cd cloudflare
npm install
npx wrangler login
npx wrangler kv namespace create GITBUILD_KV
```

ضع namespace ID الناتج في `wrangler.toml` بدل `REPLACE_WITH_KV_NAMESPACE_ID`، ثم أضف OAuth App Client ID في `[vars]`.

أنشئ ثلاث قيم عشوائية قوية محليًا (ولا تحفظها داخل Git):

```bash
openssl rand -hex 32   # JWT_SECRET
openssl rand -hex 32   # CODE_PEPPER
openssl rand -hex 32   # TOKEN_ENCRYPTION_KEY
```

أدخل كل قيمة عند الأمر المقابل:

```bash
npx wrangler secret put JWT_SECRET
npx wrangler secret put CODE_PEPPER
npx wrangler secret put TOKEN_ENCRYPTION_KEY
```

احتفظ بقيمة `CODE_PEPPER` خارج المستودع؛ ستحتاجها محليًا لإضافة أكواد جديدة. Worker لا يعيد هذه الأسرار.

### 3. إنشاء كود تفعيل قوي

```bash
CODE_PEPPER='نفس القيمة السرية المحفوظة في Cloudflare' npm run new-code -- --role owner
CODE_PEPPER='نفس القيمة السرية المحفوظة في Cloudflare' npm run new-code -- --role user
```

يعرض الأمر كودًا عشوائيًا قويًا ومفتاح KV وقيمة JSON وأمر `wrangler kv key put` جاهزًا. الكود يظهر مرة واحدة في الطرفية ولا يُكتب إلى ملفات المستودع. نفّذ أمر KV المطبوع لكل كود، واحتفظ بكود المالك في مكان آمن.

**الأكواد القصيرة السابقة لا تستخدمها مجددًا؛ أنشئ أكوادًا جديدة طويلة بعد نشر Worker.**

### 4. النشر وربط APK

```bash
npm test
npm run deploy
```

سيطبع Wrangler رابط Worker مثل:
`https://gitbuild-activation.mansouriyoussef070.workers.dev`

ضع هذا الرابط في أعلى `index.html`:

```js
window.GITBUILD_API = "https://gitbuild-activation.mansouriyoussef070.workers.dev";
```

بعد ذلك ابْنِ APK جديدًا عبر `.github/workflows/android.yml`؛ ملف APK الحالي لا يحتوي عنوان Worker تلقائيًا. عند ترك العنوان فارغًا، التفعيل يتوقف بدل الرجوع إلى محاكاة محلية.

## البناء الفعلي وقيوده

- ZIP المرفوع يجب أن يحتوي مشروع Android Gradle حقيقيًا (`gradlew` أو `settings.gradle`/`settings.gradle.kts`)؛ ZIP تجريبي أو APK جاهز لن يتحول إلى مشروع قابل للبناء.
- الحد الحالي للرفع **15 MiB** لتقليل استهلاك الذاكرة وحجم طلب Worker/GitHub API.
- يكتب Worker `source.zip` و`.github/workflows/android.yml` في مستودع حساب GitHub الفعلي (الخاص افتراضيًا من الواجهة)، ثم يبدأ GitHub Actions.
- Workflow ينفذ `assembleDebug`، ويجمع ملف Debug الناتج باسم `app-debug.apk` داخل Artifact باسم `GitBuild-apk` لمدة 30 يومًا. التطبيق يعرض حالة Actions ويحمّل APK من الـ Artifact عند الضغط على زر التنزيل.
- الناتج الحالي Debug-signed، وليس Release-signed بمفتاحك. لا توجد بعد خطوات R8 أو `BUILD_SECRET` أو توقيع release في workflow؛ يلزم إعداد ذلك قبل توزيع APK إنتاجي.
- فصل الحساب يحذف نسخة access token المشفرة من KV. قد يبقى التفويض مسجلًا ضمن OAuth Apps في GitHub، ويمكن إلغاءه أيضًا من إعدادات GitHub.

## حدود الأمان الحالية

- أسرار JWT وHMAC وتشفير GitHub token تبقى في Worker Secrets؛ GitHub token لا يعود إلى JavaScript أو APK.
- كل عمليات GitHub من التطبيق تمر عبر Worker وتتطلب JWT غير منتهٍ وكود تفعيل صالح في KV.
- Worker يربط الكود بمعرّف جهاز، لكن معرّف الجهاز الحالي يُحفظ في WebView localStorage، وليس Android Keystore. Play Integrity وتوقيع challenge بمفتاح غير قابل للتصدير لم يُنفذا بعد؛ أضفهما لرفع مستوى الحماية من APK معدّل.
- حد المحاولات الحالي في KV حماية أساسية. أضف Cloudflare Rate Limiting rule على `/activate` و`/github/device/start` للإنتاج.
- قبل نشره للمستخدمين، راجع أذونات GitHub OAuth وسياسة الخصوصية/الاحتفاظ بالبيانات وحصص GitHub Actions.
