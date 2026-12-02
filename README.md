# GitBuild

واجهة تطبيق GitHub لبناء تطبيقات APK — منقولة كما هي من ملف التصميم إلى تطبيق ثابت قابل للتشغيل.

## التشغيل

```bash
npm run dev     # أو: npm start
```

ثم افتح http://localhost:3000

يمكن تغيير المنفذ عبر المتغير `PORT`.

## البناء

```bash
npm run build
```

ينتج مجلد `dist/` يحتوي على `index.html` جاهزًا للنشر على أي استضافة ثابتة (GitHub Pages، Netlify، …).

## GitHub Actions

يوجد workflow في `.github/workflows/build.yml` يبني المشروع عند كل push أو pull request، ويرفع ناتج `dist/` كـ artifact باسم `gitbuild-site`.