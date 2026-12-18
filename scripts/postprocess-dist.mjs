import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const SITE_URL = (process.env.SITE_URL || "https://latex.bitw.top").replace(/\/+$/, "");
const SEO_MARKER = "<!-- latex-ocr-seo -->";

function injectOnce(html, marker, tag) {
  if (html.includes(marker)) return html;
  return html.replace(/<\/head>/i, `  ${marker}\n${tag}\n</head>`);
}

export function postprocessDist(distDir) {
  const indexPath = join(distDir, "index.html");
  if (!existsSync(indexPath)) return;

  let html = readFileSync(indexPath, "utf8");
  html = html.replace(/<html\s+lang="[^"]*"/i, '<html lang="zh-CN"');
  html = html.replace(
    /<title>.*?<\/title>/i,
    "<title>Latex OCR · 公式图片转 LaTeX</title>",
  );
  html = html.replace(
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="[^"]*"\s*>/i,
    '<meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\' \'wasm-unsafe-eval\'; style-src \'self\' \'unsafe-inline\'; img-src \'self\' blob: data:; font-src \'self\' data:; connect-src \'self\'; object-src \'none\'; base-uri \'self\'; form-action \'self\'">',
  );

  const seo = [
    `<meta name="description" content="上传、粘贴或拖拽数学公式图片，快速识别为 LaTeX，支持复制源码、复制 PNG 和下载透明 PNG。">`,
    `<meta name="robots" content="index,follow">`,
    `<link rel="canonical" href="${SITE_URL}/">`,
    `<link rel="icon" href="./favicon.svg" type="image/svg+xml">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:site_name" content="Latex OCR">`,
    `<meta property="og:title" content="Latex OCR · 公式图片转 LaTeX">`,
    `<meta property="og:description" content="粘贴或上传公式图片，识别为 LaTeX，并导出 PNG。">`,
    `<meta property="og:url" content="${SITE_URL}/">`,
    `<meta property="og:image" content="${SITE_URL}/og-image.png">`,
    `<meta name="twitter:card" content="summary_large_image">`,
    `<meta name="twitter:title" content="Latex OCR · 公式图片转 LaTeX">`,
    `<meta name="twitter:description" content="粘贴或上传公式图片，识别为 LaTeX，并导出 PNG。">`,
    `<meta name="twitter:image" content="${SITE_URL}/og-image.png">`,
  ].join("\n  ");
  html = injectOnce(html, SEO_MARKER, `  ${seo}`);
  writeFileSync(indexPath, html);

  const brand = join(distDir, "..", "assets");
  if (existsSync(join(brand, "favicon.svg"))) {
    copyFileSync(join(brand, "favicon.svg"), join(distDir, "favicon.svg"));
  }
  if (existsSync(join(brand, "app-preview.png"))) {
    copyFileSync(join(brand, "app-preview.png"), join(distDir, "og-image.png"));
  }

  const manifestPath = join(distDir, "manifest.webmanifest");
  if (existsSync(manifestPath)) {
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.name = "Latex OCR · 公式图片转 LaTeX";
      manifest.short_name = "Latex OCR";
      manifest.description = "公式图片转 LaTeX，并导出 PNG。";
      manifest.icons = [
        {
          src: "favicon.svg",
          sizes: "any",
          type: "image/svg+xml",
          purpose: "any",
        },
      ];
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    } catch {
      // The generated manifest is optional; never fail a build over it.
    }
  }
}
