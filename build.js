// بناء ثابت: ينسخ التطبيق كما هو إلى dist/.
const fs = require("fs");
const path = require("path");

const root = __dirname;
const dist = path.join(root, "dist");

fs.rmSync(dist, { recursive: true, force: true });
fs.mkdirSync(dist, { recursive: true });

for (const file of ["index.html"]) {
  fs.copyFileSync(path.join(root, file), path.join(dist, file));
}

const docs = path.join(dist, "docs");
fs.mkdirSync(docs, { recursive: true });
fs.copyFileSync(path.join(root, "docs", "icon.png"), path.join(docs, "icon.png"));
fs.cpSync(path.join(root, "vendor"), path.join(dist, "vendor"), { recursive: true });

// يمنع Jekyll من تجاهل الملفات على GitHub Pages.
fs.writeFileSync(path.join(dist, ".nojekyll"), "");

console.log("تم البناء: dist/index.html");