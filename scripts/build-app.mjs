// 画面の正であるルートの単一ファイル版 index.html から、Worker が返す dist/ を作る。
// 見た目と計算は index.html のまま。変えるのは読み込み方だけ：
//   - <script type="text/babel"> の JSX を esbuild で前もって JS にする（Babel standalone をやめる）
//   - Tailwind の CDN をやめ、index.html に書かれたクラスだけの CSS を作る
//   - React（開発版 → 本番版）・SheetJS・Font Awesome を CDN から自前の配信に替える
// 参照はすべて相対パス（./assets/…）。ポータル配下（/solar-circuit/）でも、そのまま動く。
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { transform } from "esbuild";
import postcss from "postcss";
import tailwindcss from "tailwindcss";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const assets = join(dist, "assets");
const modules = join(root, "node_modules");

const source = await readFile(join(root, "index.html"), "utf8");

// 1) アプリ本体（JSX）を取り出して JS にする。
const scriptOpen = source.match(/<script type="text\/babel"[^>]*>/);
if (!scriptOpen) throw new Error('index.html に <script type="text/babel"> がありません');
const jsxStart = scriptOpen.index + scriptOpen[0].length;
const jsxEnd = source.indexOf("</script>", jsxStart);
const jsx = source.slice(jsxStart, jsxEnd);
const compiled = await transform(jsx, {
  loader: "jsx",
  jsx: "transform", // React.createElement（index.html は React をグローバルで使う）
  target: "es2019",
  minify: true,
  legalComments: "none",
});

// 2) Tailwind（CDN 版と同じ既定の設定。index.html に出てくるクラスだけを出す）。
const tailwind = await postcss([
  tailwindcss({ content: [{ raw: source, extension: "html" }], theme: { extend: {} }, plugins: [] }),
]).process("@tailwind base;\n@tailwind components;\n@tailwind utilities;\n", { from: undefined });

const hash = (text) => createHash("sha256").update(text).digest("hex").slice(0, 10);
const appFile = `app.${hash(compiled.code)}.js`;
const cssFile = `tailwind.${hash(tailwind.css)}.css`;

await rm(dist, { recursive: true, force: true });
await mkdir(join(assets, "vendor"), { recursive: true });
await writeFile(join(assets, appFile), compiled.code);
await writeFile(join(assets, cssFile), tailwind.css);

// 3) 外部ライブラリ（版は package.json で固定）。
const vendor = [
  ["react/umd/react.production.min.js", "react.production.min.js"],
  ["react-dom/umd/react-dom.production.min.js", "react-dom.production.min.js"],
  ["xlsx/dist/xlsx.full.min.js", "xlsx.full.min.js"],
];
for (const [from, to] of vendor) await cp(join(modules, from), join(assets, "vendor", to));
// Font Awesome の CSS は ../webfonts/ を参照するので、その形のまま置く。
await cp(join(modules, "@fortawesome/fontawesome-free/css/all.min.css"), join(assets, "fontawesome/css/all.min.css"));
await cp(join(modules, "@fortawesome/fontawesome-free/webfonts"), join(assets, "fontawesome/webfonts"), { recursive: true });

// 4) index.html の <head> の CDN 読み込みを置き換え、本体の script を差し替える。
const replacements = [
  [/<script src="https:\/\/cdn\.tailwindcss\.com[^"]*"><\/script>/, `<link rel="stylesheet" href="./assets/${cssFile}">`],
  [/<script src="https:\/\/unpkg\.com\/react@[^"]*"[^>]*><\/script>/, `<script src="./assets/vendor/react.production.min.js"></script>`],
  [/<script src="https:\/\/unpkg\.com\/react-dom@[^"]*"[^>]*><\/script>/, `<script src="./assets/vendor/react-dom.production.min.js"></script>`],
  [/\s*<!-- Babel Standalone -->\s*<script src="https:\/\/unpkg\.com\/@babel\/standalone[^"]*"><\/script>/, ""],
  [/<script src="https:\/\/cdn\.sheetjs\.com\/[^"]*"><\/script>/, `<script src="./assets/vendor/xlsx.full.min.js"></script>`],
  [/<link rel="stylesheet" href="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/font-awesome\/[^"]*">/, `<link rel="stylesheet" href="./assets/fontawesome/css/all.min.css">`],
];
let html = source.slice(0, scriptOpen.index) + `<script src="./assets/${appFile}"></script>` + source.slice(jsxEnd + "</script>".length);
for (const [pattern, replacement] of replacements) {
  if (!pattern.test(html)) throw new Error(`index.html の読み込みが想定と違います: ${pattern}`);
  html = html.replace(pattern, replacement);
}
html = html.replace(/<!-- Deployed via GitHub Actions[^>]*-->\n?/, "");
for (const leftover of ["cdn.tailwindcss.com", "unpkg.com", "cdn.sheetjs.com", "cdnjs.cloudflare.com", 'type="text/babel"']) {
  if (html.includes(leftover)) throw new Error(`dist/index.html に ${leftover} が残っています`);
}
await writeFile(join(dist, "index.html"), html);

console.log(`dist/ を作りました: ${appFile} (${(compiled.code.length / 1024).toFixed(0)} KB), ${cssFile} (${(tailwind.css.length / 1024).toFixed(0)} KB)`);
