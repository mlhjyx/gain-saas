#!/usr/bin/env node
/**
 * G2 构建产物校验脚本：
 * 1. 100% 扫描 apps/web-next/dist 下全部 JS 与 CSS 文件，
 *    逐一对照 apps/server/src/shared/spa.ts:8 的 previousChunk 8 位 hash 正则；
 * 2. 校验 dist/assets/ 下全部字体（.woff2/.woff/.ttf）与高清图片（.webp/.png/.jpg/.avif/.svg）
 *    100% 命中 apps/server/src/shared/spa.ts:9 的 assetPath 正则，保障托管与防 HTML 回退零 404。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(appRoot, '../..');
const spaTsPath = path.join(repoRoot, 'apps/server/src/shared/spa.ts');
const distDir = path.resolve(process.argv[2] || path.join(appRoot, 'dist'));

function extractRegex(source, varName) {
  const match = source.match(new RegExp(`const\\s+${varName}\\s*=\\s*(\\/[^;]+\\/[a-z]*)\\s*;`));
  if (!match) {
    console.error(`[verify-spa-chunks] 无法从 ${spaTsPath} 提取 ${varName} 正则`);
    process.exit(2);
  }
  const literal = match[1];
  const lastSlash = literal.lastIndexOf('/');
  return {
    literal,
    regex: new RegExp(literal.slice(1, lastSlash), literal.slice(lastSlash + 1)),
  };
}

const spaSource = fs.readFileSync(spaTsPath, 'utf8');
const { literal: rawPreviousLiteral, regex: previousChunk } = extractRegex(spaSource, 'previousChunk');
const { literal: rawAssetLiteral, regex: assetPath } = extractRegex(spaSource, 'assetPath');

if (!fs.existsSync(distDir)) {
  console.error(`[verify-spa-chunks] 构建目录不存在: ${distDir}`);
  process.exit(2);
}

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

const files = walk(distDir).sort();
const checked = [];
const checkedAssets = [];
const failures = [];
let fontCount = 0;
let imageCount = 0;

for (const abs of files) {
  const rel = '/' + path.relative(distDir, abs).split(path.sep).join('/');
  const buf = fs.readFileSync(abs);
  const gz = zlib.gzipSync(buf, { level: 9 }).length;

  if (rel === '/index.html') continue;

  if (/\.(?:[cm]?js|css)$/i.test(rel)) {
    const ok = previousChunk.test(rel);
    checked.push({ rel, raw: buf.length, gz, ok });
    if (!ok) {
      failures.push({ rel, reason: `未命中 spa.ts:8 previousChunk 正则 ${rawPreviousLiteral}` });
    }
  } else {
    const ok = assetPath.test(rel);
    if (/\.(?:woff2?|ttf|otf|eot)$/i.test(rel)) fontCount += 1;
    if (/\.(?:webp|avif|png|jpe?g|gif|svg|ico)$/i.test(rel)) imageCount += 1;
    checkedAssets.push({ rel, raw: buf.length, gz, ok });
    if (!ok) {
      failures.push({ rel, reason: `静态资产未命中 spa.ts:9 assetPath 正则 ${rawAssetLiteral}` });
    }
  }
}

console.log(`[verify-spa-chunks] dist: ${distDir}`);
console.log(`[verify-spa-chunks] spa.ts:8 previousChunk: ${rawPreviousLiteral}`);
console.log(`[verify-spa-chunks] spa.ts:9 assetPath:     ${rawAssetLiteral}`);
console.log(
  `[verify-spa-chunks] 扫描 JS/CSS ${checked.length} 个，静态资产 ${checkedAssets.length} 个（字体 ${fontCount} 个、图片/图标 ${imageCount} 个）`,
);
for (const item of checked) {
  const mark = item.ok ? 'PASS' : 'FAIL';
  console.log(`  [${mark}] ${item.rel}  (raw ${(item.raw / 1024).toFixed(2)} KB | gzip ${(item.gz / 1024).toFixed(2)} KB)`);
}
for (const item of checkedAssets) {
  const mark = item.ok ? 'PASS' : 'FAIL';
  console.log(`  [${mark}] [asset] ${item.rel}  (raw ${(item.raw / 1024).toFixed(2)} KB)`);
}

if (checked.length === 0) {
  console.error('[verify-spa-chunks] 错误：未发现任何 JS/CSS 构建产物');
  process.exit(1);
}

if (failures.length > 0) {
  console.error(`\n[verify-spa-chunks] 校验失败，共 ${failures.length} 个文件不兼容 spa.ts 托管规则:`);
  for (const f of failures) {
    console.error(`  - ${f.rel}: ${f.reason}`);
  }
  process.exit(1);
}

console.log(
  `\n[verify-spa-chunks] 100% PASS (${checked.length}/${checked.length} JS/CSS + ${checkedAssets.length}/${checkedAssets.length} 字体/图片静态资产全部兼容 spa.ts)`,
);
