(function (root, factory) {
  var api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.GitBuildProjectIcon = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  var ICON_RESOURCE_NAME = "gitbuild_app_icon";
  var DENSITIES = [
    { name: "mdpi", size: 48 },
    { name: "hdpi", size: 72 },
    { name: "xhdpi", size: 96 },
    { name: "xxhdpi", size: 144 },
    { name: "xxxhdpi", size: 192 }
  ];

  function canvasToPngBytes(canvas, atobFunction) {
    var dataUrl = canvas.toDataURL("image/png");
    var comma = dataUrl.indexOf(",");
    if (comma < 0) throw new Error("تعذّر تجهيز صورة الأيقونة");
    var decode = atobFunction || (typeof atob === "function" ? atob : null);
    if (!decode) throw new Error("هذا المتصفح لا يدعم تجهيز صورة الأيقونة");
    var binary = decode(dataUrl.slice(comma + 1));
    var bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }

  function drawSquareCrop(context, image, size) {
    var width = Number(image.naturalWidth || image.width);
    var height = Number(image.naturalHeight || image.height);
    if (!width || !height) throw new Error("أبعاد صورة الأيقونة غير صالحة");
    var cropSize = Math.min(width, height);
    var sourceX = (width - cropSize) / 2;
    var sourceY = (height - cropSize) / 2;
    context.drawImage(image, sourceX, sourceY, cropSize, cropSize, 0, 0, size, size);
  }

  function createAndroidResources(dataUrl, environment) {
    var env = environment || {};
    var ImageConstructor = env.Image || (typeof Image !== "undefined" ? Image : null);
    var documentObject = env.document || (typeof document !== "undefined" ? document : null);
    if (!ImageConstructor || !documentObject || !documentObject.createElement) {
      return Promise.reject(new Error("تعذّر تجهيز صورة الأيقونة في هذا المتصفح"));
    }

    return new Promise(function (resolve, reject) {
      var image = new ImageConstructor();
      image.onload = function () {
        try {
          var resources = {};
          DENSITIES.forEach(function (density) {
            var canvas = documentObject.createElement("canvas");
            canvas.width = density.size;
            canvas.height = density.size;
            var context = canvas.getContext("2d");
            if (!context) throw new Error("تعذّر معالجة صورة الأيقونة");
            drawSquareCrop(context, image, density.size);
            resources["mipmap-" + density.name + "/" + ICON_RESOURCE_NAME + ".png"] =
              canvasToPngBytes(canvas, env.atob);
          });
          resolve(resources);
        } catch (error) {
          reject(error);
        }
      };
      image.onerror = function () {
        reject(new Error("تعذّر فتح الصورة المختارة؛ اختر صورة PNG أو JPG أو WebP"));
      };
      image.src = dataUrl;
    });
  }

  function moduleRootFromManifestPath(path) {
    var normalized = String(path || "").replace(/\\/g, "/");
    var lower = normalized.toLowerCase();
    var marker = lower.lastIndexOf("/src/");
    if (marker >= 0) return normalized.slice(0, marker);
    if (lower.indexOf("src/") === 0) return "";
    return null;
  }

  function setManifestAttribute(tag, attribute, value, addIfMissing) {
    var pattern = new RegExp("(\\s+" + attribute + "\\s*=\\s*)([\\\"'])([\\s\\S]*?)\\2", "i");
    if (pattern.test(tag)) {
      return tag.replace(pattern, function (match, prefix, quote) {
        return prefix + quote + value + quote;
      });
    }
    if (!addIfMissing) return tag;
    return tag.replace(/\/?\s*>$/, function (end) {
      return " " + attribute + "=\"" + value + "\"" + end;
    });
  }

  function replaceManifestIcons(xml) {
    var applicationTagPattern = /<application\b(?:[^>"']|"[^"]*"|'[^']*')*>/i;
    var match = applicationTagPattern.exec(String(xml || ""));
    if (!match) return null;
    var tag = match[0];
    var hasRoundIcon = /\bandroid:roundIcon\s*=/i.test(tag);
    var updatedTag = setManifestAttribute(tag, "android:icon", "@mipmap/" + ICON_RESOURCE_NAME, true);
    if (hasRoundIcon) {
      updatedTag = setManifestAttribute(updatedTag, "android:roundIcon", "@mipmap/" + ICON_RESOURCE_NAME, true);
    }
    return String(xml).slice(0, match.index) + updatedTag + String(xml).slice(match.index + tag.length);
  }

  function isSourceManifest(path, entry) {
    if (!entry || entry.dir) return false;
    var normalized = String(path || "").replace(/\\/g, "/");
    var match = normalized.match(/(?:^|\/)src\/([^/]+)\/AndroidManifest\.xml$/i);
    return !!match && !/^(?:androidTest|test)$/i.test(match[1]);
  }

  async function applyToZip(zip, resources) {
    if (!zip || !zip.files || typeof zip.file !== "function") {
      throw new Error("تعذّر تجهيز ملف المشروع لإضافة الأيقونة");
    }
    var manifestPaths = Object.keys(zip.files).filter(function (path) {
      return isSourceManifest(path, zip.files[path]);
    });
    var moduleRoots = new Set();
    var updatedManifests = 0;

    for (var i = 0; i < manifestPaths.length; i++) {
      var path = manifestPaths[i];
      var moduleRoot = moduleRootFromManifestPath(path);
      if (moduleRoot === null) continue;
      var file = zip.file(path);
      if (!file) continue;
      var source = await file.async("string");
      var updated = replaceManifestIcons(source);
      if (updated === null) continue;
      zip.file(path, updated);
      moduleRoots.add(moduleRoot);
      updatedManifests++;
    }

    if (!updatedManifests || !moduleRoots.size) {
      throw new Error("لم نعثر على AndroidManifest.xml صالح لتعيين أيقونة التطبيق");
    }

    var resourcePaths = Object.keys(resources || {});
    if (!resourcePaths.length) throw new Error("لم تُجهّز ملفات أيقونة التطبيق");
    moduleRoots.forEach(function (moduleRoot) {
      var resourceRoot = [moduleRoot, "src/main/res"].filter(Boolean).join("/");
      resourcePaths.forEach(function (resourcePath) {
        zip.file(resourceRoot + "/" + resourcePath, resources[resourcePath], { binary: true });
      });
    });

    return { zip: zip, moduleCount: moduleRoots.size, manifestCount: updatedManifests };
  }

  return {
    iconResourceName: ICON_RESOURCE_NAME,
    createAndroidResources: createAndroidResources,
    replaceManifestIcons: replaceManifestIcons,
    moduleRootFromManifestPath: moduleRootFromManifestPath,
    applyToZip: applyToZip
  };
});
