#!/usr/bin/env node
/**
 * GainOS 新前端（apps/web-next）工程与界面约定检查 v2
 *
 * 从 scripts/check-web-conventions.mjs（23 条规则）拆分并演进：
 * - 移除旧 AntDV / @vben 专属规则（WEB-ANTDV-STRING-TAG、WEB-DROPDOWN-MENU、.ant-*、VBEN_LANGS）
 * - 化解与 Tailwind v4 / Reka UI 冲突的规则（WEB-MOTION、WEB-VIEWPORT-BREAKPOINT、WEB-NATIVE-CONTROL）
 * - 完整保留双语对等、业务术语、机器码隔离、空态提示、data-gs、无障碍降动效、剪贴板/反馈红线
 * - 支持模块化 TS 字典（src/i18n/modules/{auth,workbench}-{zh,en}.ts）与 JSON 字典自动识别
 * - 新增 3 条新前端专属架构红线：
 *   1) WEB-FORBIDDEN-LEGACY-DEPS：严禁引入 @vben/*、ant-design-vue、vxe-table、@nuxt/ui、@iconify/json、axios
 *   2) WEB-I18N-LAZY-ONLY：严禁在入口/页面静态 import 语言包模块（守护 G5 单语种异步懒加载）
 *   3) WEB-STORE-BOUNDARY：src/stores/ 仅允许 4 个极薄客户端 Store（session/uiPrefs/bgTasks/realtime）
 *
 * 用法：
 *   node scripts/check-web-conventions-v2.mjs [--root <dir>] [--strict] [--visual --base <rev>] [--rules] [--json <file>]
 * 退出码：0 通过；1 存在错误（--strict 时含告警）；2 参数错误。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = 'apps/web-next/src/';
const LOCALES_DIR = `${WEB}i18n/locales/`;
const LOCALE_MODULES_DIR = `${WEB}i18n/modules/`;
const LANGS = ['zh-CN', 'en-US'];
const ALLOWED_STORES = new Set(['session.ts', 'uiPrefs.ts', 'bgTasks.ts', 'realtime.ts']);

const RULES = {
  'WEB-FORBIDDEN-LEGACY-DEPS': {
    severity: 'error',
    source: '07 §4.2 & G6 新增红线',
    scope: 'apps/web-next/package.json 与 apps/web-next/src/**',
    hint: '新前端严禁引入 @vben/*、ant-design-vue、antdv-next、vxe-table、vxe-pc-ui、@nuxt/ui、@iconify/json、axios',
  },
  'WEB-I18N-LAZY-ONLY': {
    severity: 'error',
    source: '07 §3.1 & G5 新增红线',
    scope: 'apps/web-next/src/**（除 src/i18n/locales/*.ts 懒加载入口本身）',
    hint: '语言包必须通过动态 import() 按激活语种懒加载，严禁在入口或业务组件中静态 import 语种模块',
  },
  'WEB-STORE-BOUNDARY': {
    severity: 'error',
    source: '07 §3.2 新增红线',
    scope: 'apps/web-next/src/stores/**',
    hint: 'Pinia 仅允许 4 个极薄 Store（session.ts / uiPrefs.ts / bgTasks.ts / realtime.ts），服务端状态一律走 TanStack Vue Query',
  },
  'WEB-CLIPBOARD': {
    severity: 'error',
    source: 'v1 保留 (ux 6159-6161)',
    scope: 'apps/web-next/src/**（除 utils/clipboard.ts）',
    hint: '禁止直接调用 navigator.clipboard 或 execCommand("copy")，统一封装至 utils/clipboard.ts',
  },
  'WEB-FEEDBACK': {
    severity: 'error',
    source: 'v1 适配 (ux 6097)',
    scope: 'apps/web-next/src/**',
    hint: '禁止调用 window.alert / confirm / prompt，统一使用 vue-sonner toast 或 UiDialog',
  },
  'WEB-NATIVE-CONTROL': {
    severity: 'warn',
    source: 'v1 适配 (ux 6080-6082)',
    scope: 'apps/web-next/src/views/**（除 views/ops/；拦截裸 <dialog> 弹层，Tailwind 语义 <button>/<input>/<table> 已豁免）',
    hint: '禁止裸用未受控原生 <dialog>，弹层一律改用基于 reka-ui Portal 的 UiDialog / UiDrawer',
  },
  'WEB-PAGE-OVERLAY': {
    severity: 'error',
    source: 'v1 保留 (ux 6080-6082)',
    scope: 'apps/web-next/src/views/**（除 views/ops/）',
    hint: '页面内禁止 position:fixed / fixed 自绘弹层，统一使用基于 reka-ui Portal 的 UiDialog / UiDrawer / UiDropdown',
  },
  'WEB-IMPORTANT-STYLE': {
    severity: 'warn',
    source: 'v1 WEB-ANT-IMPORTANT 演进',
    scope: 'apps/web-next/src/views/**（除 views/ops/）',
    hint: '避免在业务页面样式中使用 !important，统一通过 tokens.css / Tailwind v4 层级覆盖',
  },
  'WEB-REDUCED-MOTION': {
    severity: 'error',
    source: 'v1 保留 (ux 6052)',
    scope: 'apps/web-next/src/{views,components,layouts}/**',
    hint: '含动画时须提供全局或同文件 @media (prefers-reduced-motion: reduce) 或 motion-safe:/motion-reduce:',
  },
  'WEB-MOTION': {
    severity: 'error/warn',
    source: 'v1 冲突化解 (ux 6151-6152 · 释放高质感丝滑微动效)',
    scope: 'apps/web-next/src/views/**（放行 150–700ms 丝滑过渡、tw-animate-css 与受控微动效）',
    hint: '禁止浮夸弹跳 animate-bounce 与超长 >1000ms 阻塞过渡；常规丝滑微动效受 prefers-reduced-motion 兜底保护',
  },
  'WEB-LEGACY-CLASS': {
    severity: 'error',
    source: 'v1 保留 (ux 6156-6157)',
    scope: 'apps/web-next/src/views/**',
    hint: '禁止引入旧站 wk__ / ld__ / cp__ 类名，测试锚点统一使用 data-gs',
  },
  'WEB-DATA-GS': {
    severity: 'error/warn',
    source: 'v1 保留 (ux 6156-6157)',
    scope: 'apps/web-next/src/**/*.vue',
    hint: 'data-gs 静态值只用小写字母、数字和连字符；其他 data-testid/data-test/data-cy 请统一为 data-gs',
  },
  'WEB-JUDGE-CODES': {
    severity: 'error',
    source: 'v1 保留 (ux 6180)',
    scope: 'apps/web-next/src/**（除 views/ops/ 与折叠技术详情）与双语字典',
    hint: 'C1_*–C5_*、judge-aggregate、reasonCodes 不得直接暴露在租户可见文本中',
  },
  'WEB-TERMS': {
    severity: 'error',
    source: 'v1 保留 (ux 6209)',
    scope: '中文双语字典与 apps/web-next/src/**（除 views/ops/、注释）',
    hint: '统一使用「联系人」「买家画像」，禁止出现「决策人」「目标客户画像」',
  },
  'WEB-EMPTY-STATE': {
    severity: 'error',
    source: 'v1 保留 (ux 5972)',
    scope: '双语字典与 apps/web-next/src/**',
    hint: '空态不能只写「暂无数据 / No data」，须补同名 *Hint/*Desc/*Action 说明下一步',
  },
  'WEB-I18N-PARITY': {
    severity: 'error',
    source: 'v1 适配 (UX-05/UX-13)',
    scope: 'apps/web-next/src/i18n/modules/*-{zh,en}.ts 与 locales/{zh-CN,en-US}.*',
    hint: '中英文双语字典的键路径、值类型和插值占位符必须 100% 一致',
  },
  'WEB-I18N-KEY': {
    severity: 'error',
    source: 'v1 适配 (UX-05)',
    scope: 'apps/web-next/src/** 中字面量 t(...) / $t(...) 与导航 key',
    hint: '引用的文案键必须在 zh-CN 与 en-US 中同时存在',
  },
  'WEB-VIEWPORT-BREAKPOINT': {
    severity: 'warn',
    source: 'v1 冲突化解 (ux 6260-6264)',
    scope: 'apps/web-next/src/views/** 裸 @media width（外壳/移动端 390px 响应式工具类已豁免）',
    hint: '业务页内部卡片优先用 Tailwind v4 @container 容器查询，避免裸 @media (max-width)',
  },
  'WEB-STATUS-COLOR': {
    severity: 'warn',
    source: 'v1 保留 (ux 6126-6127)',
    scope: 'apps/web-next/src/views/**（除 views/ops/）',
    hint: '状态色 token 仅用于 Badge/Alert/趋势指标，其余使用中性色',
  },
  'WEB-HEX-COLOR': {
    severity: 'warn',
    source: 'v1 保留 (ux 6085-6086)',
    scope: 'apps/web-next/src/views/**（除 views/ops/、views/public/ 登录画卷）',
    hint: '业务页面避免硬编码 #hex 颜色，优先消费 tokens.css / Tailwind 语义色',
  },
  'WEB-SCOPED-STYLE': {
    severity: 'warn',
    source: 'v1 演进 (ux 6085-6086 · 允许精致视觉微调)',
    scope: 'apps/web-next/src/views/**/*.vue（除 views/ops/；仅在 >120 行时提示抽离）',
    hint: '常规布局优先 Tailwind v4 utility + design tokens；高级动效/排版可适度使用 scoped CSS，超 120 行建议抽离至 surfaces.css',
  },
  'WEB-PROTECTED-PATHS': {
    severity: 'error',
    source: 'v1 适配 (ux 5993)',
    scope: '仅 --visual：src/api/**、src/realtime/**、src/stores/**、src/router/**、apps/server/**、packages/engine-client/**',
    hint: '纯视觉改造 PR 不得修改受保护路径，请拆分为独立 PR',
  },
};

const FORBIDDEN_PACKAGES = [
  '@vben/',
  'ant-design-vue',
  'antdv-next',
  'vxe-table',
  'vxe-pc-ui',
  '@nuxt/ui',
  '@iconify/json',
  'axios',
];

const JUDGE_RE = /\bC[1-5]_[A-Z][A-Z0-9_]*\b|judge-aggregate|\breasonCodes\b/;
const TERMS_RE = /决策人|目标客户画像/g;
const EMPTY_PHRASES = new Set([
  '暂无数据',
  '暂无记录',
  '无数据',
  '没有数据',
  'no data',
  'no data yet',
  'no records',
  'no records yet',
  'nothing here',
]);
const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g;
const STATUS_RE = /var\(\s*--gs-(?:success|warn|warning|danger|error)-fg\b[^)]*\)/g;
const VIEWPORT_MEDIA_RE = /@media\b[^{]*(?:\(\s*(?:max|min)-(?:device-)?width\b|\(\s*width\s*[<>])/;
const CLIPBOARD_RE = /\bnavigator\s*\??\.\s*clipboard\b|\bexecCommand\s*\(\s*(['"`])copy\1\s*\)/g;

function parseArgs(argv) {
  const opts = { strict: false, visual: false, rules: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        console.error(`check-web-conventions-v2: ${a} 缺少参数值`);
        process.exit(2);
      }
      return argv[++i];
    };
    if (a === '--root') opts.root = next();
    else if (a === '--base') opts.base = next();
    else if (a === '--json') opts.json = next();
    else if (a === '--strict') opts.strict = true;
    else if (a === '--visual') opts.visual = true;
    else if (a === '--rules') opts.rules = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else {
      console.error(`check-web-conventions-v2: 未知参数 ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

function walkFiles(dir, root, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      walkFiles(full, root, out);
    } else if (entry.isFile()) {
      out.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
  return out;
}

function stripComments(src, ext) {
  if (ext === '.css') {
    return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
  }
  if (ext === '.vue') {
    return src
      .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/(^|[^:])\/\/[^\n]*/gm, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
  }
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/gm, (m, p1) => p1 + ' '.repeat(m.length - p1.length));
}

function isEmptyPhrase(s) {
  return EMPTY_PHRASES.has(String(s).trim().replace(/[。.!！…]+$/, '').toLowerCase());
}

function flattenObject(obj, prefix = '', out = new Map()) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      flattenObject(v, key, out);
    } else {
      out.set(key, v);
    }
  }
  return out;
}

function extractPlaceholders(v) {
  if (typeof v !== 'string') return '';
  const set = new Set();
  for (const m of v.matchAll(/\{\s*([\w.]+)\s*\}/g)) set.add(m[1]);
  for (const m of v.matchAll(/@:([\w.-]+)/g)) set.add(`@:${m[1]}`);
  return [...set].sort().join(',');
}

function isAllowedByComment(lines, lineNum, rule) {
  const re = new RegExp(`gs-allow\\b[^\\n]*\\b${rule}\\b`);
  return re.test(lines[lineNum - 1] || '') || re.test(lines[lineNum - 2] || '');
}

/**
 * 加载 apps/web-next/src/i18n/modules/*-{zh,en}.ts（以及可选 locales/*.json）并合并为完整双语表。
 */
function loadLocaleDictionaries(root, report, findings) {
  const localeMaps = { 'zh-CN': new Map(), 'en-US': new Map() };
  const keySources = { 'zh-CN': new Map(), 'en-US': new Map() };
  const rawByFile = new Map();

  let ts = null;
  try {
    const req = createRequire(path.join(root, 'apps/web-next/package.json'));
    ts = req('typescript');
  } catch {
    try {
      const req = createRequire(path.join(root, 'package.json'));
      ts = req('typescript');
    } catch {
      ts = null;
    }
  }

  const modulesAbs = path.join(root, LOCALE_MODULES_DIR);
  const loadedModules = new Set();
  if (fs.existsSync(modulesAbs)) {
    const files = fs.readdirSync(modulesAbs).filter((f) => f.endsWith('.ts')).sort();
    for (const file of files) {
      const match = /^(.+)-(zh|en)\.ts$/.exec(file);
      if (!match) continue;
      const lang = match[2] === 'zh' ? 'zh-CN' : 'en-US';
      const rel = `${LOCALE_MODULES_DIR}${file}`;
      const raw = fs.readFileSync(path.join(modulesAbs, file), 'utf8');
      rawByFile.set(rel, raw);
      if (!ts) {
        findings.push({ rule: 'WEB-I18N-PARITY', severity: 'error', file: rel, line: 1, msg: '缺少 typescript 依赖，无法解析 TS 双语字典' });
        continue;
      }
      try {
        const js = ts.transpileModule(raw, {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        }).outputText;
        const mod = { exports: {} };
        new Function('exports', 'module', js)(mod.exports, mod);
        const exportedObjects = Object.values(mod.exports).filter(
          (v) => v && typeof v === 'object' && !Array.isArray(v),
        );
        for (const dict of exportedObjects) {
          const flat = flattenObject(dict);
          for (const [k, v] of flat) {
            localeMaps[lang].set(k, v);
            keySources[lang].set(k, rel);
          }
        }
        loadedModules.add(lang);
      } catch (e) {
        report(rel, raw, 'WEB-I18N-PARITY', 'error', 1, `TS 字典解析失败: ${e.message}`, { isLine: true });
      }
    }
  }

  // 兼容若存在 JSON 语言包文件则一并合并
  for (const lang of LANGS) {
    const jsonRel = `${LOCALES_DIR}${lang}.json`;
    const jsonAbs = path.join(root, jsonRel);
    if (fs.existsSync(jsonAbs)) {
      const raw = fs.readFileSync(jsonAbs, 'utf8');
      rawByFile.set(jsonRel, raw);
      try {
        const flat = flattenObject(JSON.parse(raw));
        for (const [k, v] of flat) {
          localeMaps[lang].set(k, v);
          keySources[lang].set(k, jsonRel);
        }
        loadedModules.add(lang);
      } catch (e) {
        report(jsonRel, raw, 'WEB-I18N-PARITY', 'error', 1, `JSON 语法错误: ${e.message}`, { isLine: true });
      }
    }
    if (!loadedModules.has(lang)) {
      findings.push({ rule: 'WEB-I18N-PARITY', severity: 'error', file: `${LOCALES_DIR}${lang}.ts`, line: 1, msg: `未找到 ${lang} 双语字典模块` });
    }
  }

  // 校验字典内容红线（机器码 / 禁用术语 / 裸空态）
  for (const lang of LANGS) {
    const map = localeMaps[lang];
    for (const [k, v] of map) {
      if (typeof v !== 'string') continue;
      const rel = keySources[lang].get(k) || `${LOCALES_DIR}${lang}.ts`;
      const raw = rawByFile.get(rel) || '';
      const jm = JUDGE_RE.exec(v);
      if (jm) report(rel, raw, 'WEB-JUDGE-CODES', 'error', 1, `文案键 ${k} 含机器码 ${jm[0]}`, { isLine: true });
      if (lang === 'zh-CN') {
        for (const tm of v.matchAll(TERMS_RE)) {
          report(rel, raw, 'WEB-TERMS', 'error', 1, `文案键 ${k} 含禁用术语「${tm[0]}」`, { isLine: true });
        }
      }
      if (isEmptyPhrase(v)) {
        const hasHint = ['Hint', 'Desc', 'Description', 'Action', 'Actions'].some((sfx) => {
          const sib = map.get(`${k}${sfx}`);
          return typeof sib === 'string' && sib.trim().length > 0 && !isEmptyPhrase(sib);
        });
        if (!hasHint) {
          report(rel, raw, 'WEB-EMPTY-STATE', 'error', 1, `空态键 ${k}=「${v}」缺少同名 ${k}Hint`, { isLine: true });
        }
      }
    }
  }

  // 校验双语对等性
  const zhMap = localeMaps['zh-CN'];
  const enMap = localeMaps['en-US'];
  for (const [k, v] of zhMap) {
    const rel = keySources['zh-CN'].get(k) || `${LOCALES_DIR}zh-CN.ts`;
    const raw = rawByFile.get(rel) || '';
    if (!enMap.has(k)) {
      report(rel, raw, 'WEB-I18N-PARITY', 'error', 1, `en-US 缺少键 ${k}`, { isLine: true });
    } else {
      const ov = enMap.get(k);
      if (typeof v !== typeof ov) {
        report(rel, raw, 'WEB-I18N-PARITY', 'error', 1, `键 ${k} 类型不一致`, { isLine: true });
      } else if (extractPlaceholders(v) !== extractPlaceholders(ov)) {
        report(rel, raw, 'WEB-I18N-PARITY', 'error', 1, `键 ${k} 插值不一致 (zh:{${extractPlaceholders(v)}} vs en:{${extractPlaceholders(ov)}})`, { isLine: true });
      }
    }
  }
  for (const k of enMap.keys()) {
    if (!zhMap.has(k)) {
      const rel = keySources['en-US'].get(k) || `${LOCALES_DIR}en-US.ts`;
      const raw = rawByFile.get(rel) || '';
      report(rel, raw, 'WEB-I18N-PARITY', 'error', 1, `zh-CN 缺少键 ${k}`, { isLine: true });
    }
  }

  return localeMaps;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log('用法: node scripts/check-web-conventions-v2.mjs [--root <dir>] [--strict] [--visual --base <rev>] [--rules] [--json <file>]');
    return 0;
  }
  if (opts.rules) {
    console.log('规则ID | 级别 | 来源 | 扫描范围');
    for (const [id, r] of Object.entries(RULES)) {
      console.log(`${id} | ${r.severity} | ${r.source} | ${r.scope}`);
    }
    return 0;
  }

  const root = path.resolve(opts.root || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  const webSrcAbs = path.join(root, 'apps/web-next/src');
  if (!fs.existsSync(webSrcAbs)) {
    console.error(`check-web-conventions-v2: 目录不存在 ${webSrcAbs}`);
    return 2;
  }

  const findings = [];
  const suppressed = [];

  function report(file, src, rule, severity, offsetOrLine, msg, { isLine = false } = {}) {
    const lines = src.split('\n');
    const line = isLine ? offsetOrLine : lineIndex(src)(offsetOrLine);
    const entry = { rule, severity, file, line, msg };
    if (isAllowedByComment(lines, line, rule)) suppressed.push(entry);
    else findings.push(entry);
  }

  // 1. package.json 禁用遗留依赖红线
  const pkgRel = 'apps/web-next/package.json';
  const pkgAbs = path.join(root, pkgRel);
  if (fs.existsSync(pkgAbs)) {
    const pkgRaw = fs.readFileSync(pkgAbs, 'utf8');
    const pkg = JSON.parse(pkgRaw);
    const allDeps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    for (const dep of Object.keys(allDeps)) {
      if (FORBIDDEN_PACKAGES.some((bad) => (bad.endsWith('/') ? dep.startsWith(bad) : dep === bad))) {
        const idx = pkgRaw.indexOf(`"${dep}"`);
        report(pkgRel, pkgRaw, 'WEB-FORBIDDEN-LEGACY-DEPS', 'error', idx >= 0 ? idx : 0, `package.json 引入了禁用依赖 ${dep}`);
      }
    }
  }

  // 2. Pinia Store 数量与边界红线
  const storesAbs = path.join(root, `${WEB}stores`);
  if (fs.existsSync(storesAbs)) {
    for (const entry of fs.readdirSync(storesAbs, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.ts')) continue;
      if (!ALLOWED_STORES.has(entry.name)) {
        const rel = `${WEB}stores/${entry.name}`;
        report(rel, fs.readFileSync(path.join(root, rel), 'utf8'), 'WEB-STORE-BOUNDARY', 'error', 1, `超出 4 个极薄 Store 白名单：${entry.name}`, { isLine: true });
      }
    }
  }

  // 3. 双语字典完整性与对等校验
  const localeMaps = loadLocaleDictionaries(root, report, findings);
  const zhMap = localeMaps['zh-CN'];
  const enMap = localeMaps['en-US'];

  // 4. 检测全局 prefers-reduced-motion 兜底
  const stylesFiles = walkFiles(path.join(root, `${WEB}styles`), root).filter((f) => f.endsWith('.css'));
  const hasGlobalReducedMotion = stylesFiles.some((rel) => {
    const css = fs.readFileSync(path.join(root, rel), 'utf8');
    return /prefers-reduced-motion\s*:\s*reduce/.test(css) && /animation-duration\s*:/.test(css);
  });

  // 5. 扫描全部 apps/web-next/src 源码文件
  const srcFiles = walkFiles(webSrcAbs, root).filter((f) => /\.(vue|ts|tsx|js|mjs|css)$/.test(f) && !f.endsWith('.d.ts'));

  for (const rel of srcFiles) {
    const raw = fs.readFileSync(path.join(root, rel), 'utf8');
    const ext = path.extname(rel);
    const masked = stripComments(raw, ext);

    const isView = rel.startsWith(`${WEB}views/`);
    const isOps = rel.startsWith(`${WEB}views/ops/`);
    const isUiPrimitive = rel.startsWith(`${WEB}components/ui/`);
    const isLocaleFile = rel.startsWith(`${WEB}i18n/locales/`) || rel.startsWith(`${WEB}i18n/modules/`);
    const isDsView = isView && !isOps;
    const isTenantUi = !isOps && !isLocaleFile;
    const isClipboardHelper = rel === `${WEB}utils/clipboard.ts`;

    // WEB-FORBIDDEN-LEGACY-DEPS (static/dynamic imports)
    for (const m of masked.matchAll(/(?:from\s+|import\s*\(\s*)(['"])([^'"]+)\1/g)) {
      const mod = m[2];
      if (FORBIDDEN_PACKAGES.some((bad) => (bad.endsWith('/') ? mod.startsWith(bad) : mod === bad || mod.startsWith(`${bad}/`)))) {
        report(rel, raw, 'WEB-FORBIDDEN-LEGACY-DEPS', 'error', m.index, `禁止导入遗留/禁令依赖 ${mod}`);
      }
    }

    // WEB-I18N-LAZY-ONLY: 除 src/i18n/locales/*.ts 懒加载入口外，严禁静态 import 语种文件/模块
    if (!rel.startsWith(LOCALES_DIR)) {
      for (const m of masked.matchAll(/\bimport\s+(?!type\b)[\s\S]{1,120}?\s+from\s+(['"])[^'"]*(?:locales\/(?:zh-CN|en-US)(?:\.(?:json|ts))?|modules\/[\w-]+-(?:zh|en)(?:\.ts)?)\1/g)) {
        report(rel, raw, 'WEB-I18N-LAZY-ONLY', 'error', m.index, '禁止静态导入语言包，必须通过 i18n/index.ts 动态 import() 懒加载');
      }
    }

    // WEB-CLIPBOARD
    if (!isClipboardHelper && ext !== '.css') {
      for (const m of masked.matchAll(CLIPBOARD_RE)) {
        report(rel, raw, 'WEB-CLIPBOARD', 'error', m.index, `直接调用剪贴板 API: ${m[0]}`);
      }
    }

    // WEB-FEEDBACK
    if (ext !== '.css') {
      for (const m of masked.matchAll(/\bwindow\s*\.\s*(alert|confirm|prompt)\s*\(/g)) {
        report(rel, raw, 'WEB-FEEDBACK', 'error', m.index, `禁止使用 window.${m[1]}()`);
      }
    }

    // WEB-TERMS
    if (isTenantUi && ext !== '.css') {
      for (const m of masked.matchAll(TERMS_RE)) {
        report(rel, raw, 'WEB-TERMS', 'error', m.index, `出现禁用术语「${m[0]}」`);
      }
    }

    // WEB-I18N-KEY
    if (ext !== '.css' && !isLocaleFile) {
      for (const m of masked.matchAll(/(?:(?<![\w$.])(?:\$t|t)|i18n\.global\.t)\(\s*(['"`])([A-Za-z][\w-]*(?:\.[\w-]+)+)\1\s*[,)]/g)) {
        const key = m[2];
        const missing = [];
        if (!zhMap.has(key)) missing.push('zh-CN');
        if (!enMap.has(key)) missing.push('en-US');
        if (missing.length > 0) {
          report(rel, raw, 'WEB-I18N-KEY', 'error', m.index, `文案键 ${key} 在 ${missing.join('、')} 中不存在`);
        }
      }
    }

    // Vue SFC 专属检查
    if (ext === '.vue') {
      const tplMatch = masked.match(/<template\b[^>]*>([\s\S]*)<\/template>/);
      const tpl = tplMatch ? tplMatch[1] : '';
      const tplOffset = tplMatch ? masked.indexOf(tplMatch[1]) : 0;

      // WEB-DATA-GS（仅检查静态 data-gs="..."，忽略 Vue 动态绑定 :data-gs="..." / v-bind:data-gs="..."）
      for (const m of tpl.matchAll(/(?<=[\s])(data-(?:testid|test|cy))\s*=/g)) {
        report(rel, raw, 'WEB-DATA-GS', 'warn', tplOffset + m.index, `测试锚点 ${m[1]} 请统一为 data-gs`);
      }
      for (const m of tpl.matchAll(/(?<=[\s])data-gs\s*=\s*(['"])([^'"]*)\1/g)) {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(m[2])) {
          report(rel, raw, 'WEB-DATA-GS', 'error', tplOffset + m.index, `data-gs 值「${m[2]}」不符合小写连字符规范`);
        }
      }

      // WEB-LEGACY-CLASS
      if (isView) {
        for (const m of tpl.matchAll(/(?<![\w-])(?:wk|ld|cp)__[\w-]+/g)) {
          report(rel, raw, 'WEB-LEGACY-CLASS', 'error', tplOffset + m.index, `禁止使用旧类名 ${m[0]}`);
        }
      }

      // WEB-JUDGE-CODES (visible template text, excluding <details>)
      if (isTenantUi) {
        const tplWithoutDetails = tpl.replace(/<details\b[\s\S]*?<\/details>/g, (m) => ' '.repeat(m.length));
        for (const m of tplWithoutDetails.matchAll(new RegExp(JUDGE_RE.source, 'g'))) {
          report(rel, raw, 'WEB-JUDGE-CODES', 'error', tplOffset + m.index, `模板可见区域含机器码 ${m[0]}`);
        }
      }

      if (isDsView) {
        // WEB-PAGE-OVERLAY（排除已 Teleport 到 body 的 <DialogPortal> / <Teleport> 受控弹层，与 v1 inOverlay 语义一致）
        const tplOutsidePortals = tpl
          .replace(/<DialogPortal\b[\s\S]*?<\/DialogPortal>/g, (m) => ' '.repeat(m.length))
          .replace(/<Teleport\b[\s\S]*?<\/Teleport>/g, (m) => ' '.repeat(m.length));
        for (const m of tplOutsidePortals.matchAll(/\bclass\s*=\s*(['"])([^'"]*)\1/g)) {
          if (/(?:^|\s)fixed(?:\s|$)/.test(m[2])) {
            report(rel, raw, 'WEB-PAGE-OVERLAY', 'error', tplOffset + m.index, '页面模板含 fixed 类，弹层请使用 UiDialog / UiDrawer / DialogPortal');
          }
        }
        // WEB-NATIVE-CONTROL（Tailwind v4 + Reka UI 体系下语义 <button>/<input>/<textarea>/<table> 合法；仅拦裸 <dialog>）
        for (const m of tpl.matchAll(/<(dialog)\b/g)) {
          report(rel, raw, 'WEB-NATIVE-CONTROL', 'warn', tplOffset + m.index, `禁止裸用未受控原生 <${m[1]}>，请改用 UiDialog / reka-ui DialogPortal`);
        }
        // WEB-MOTION（释放丝滑微动效与 tw-animate-css，仅拦浮夸 animate-bounce 与 >1000ms 超长过渡）
        for (const m of tpl.matchAll(/\b(animate-bounce|duration-(\d+))\b/g)) {
          if (m[1] === 'animate-bounce') {
            report(rel, raw, 'WEB-MOTION', 'error', tplOffset + m.index, `禁止浮夸弹跳动画 ${m[1]}`);
          } else if (Number(m[2]) > 1000) {
            report(rel, raw, 'WEB-MOTION', 'warn', tplOffset + m.index, `过渡时长 ${m[2]}ms > 1000ms，请确认非阻塞交互`);
          }
        }
        // WEB-REDUCED-MOTION
        if (!hasGlobalReducedMotion && /\banimate-(?!none\b)[\w-]+/.test(tpl) && !/motion-(?:safe|reduce):/.test(tpl)) {
          report(rel, raw, 'WEB-REDUCED-MOTION', 'error', tplOffset, '模板含动画且未配置全局或局部 prefers-reduced-motion');
        }
        // WEB-STATUS-COLOR（保留语义校验；放行内联 SVG/渐变/高质感视觉微调所需的局部色值）
        for (const m of tpl.matchAll(STATUS_RE)) {
          report(rel, raw, 'WEB-STATUS-COLOR', 'warn', tplOffset + m.index, `核对状态色 ${m[0]} 使用范围`);
        }
        // WEB-HEX-COLOR（业务视图禁止硬编码 #hex；豁免 views/public/ 东方画卷与内联 SVG）
        if (!rel.startsWith(`${WEB}views/public/`)) {
          const tplWithoutSvg = tpl.replace(/<svg\b[\s\S]*?<\/svg>/gi, (m) => ' '.repeat(m.length));
          for (const m of tplWithoutSvg.matchAll(HEX_RE)) {
            report(rel, raw, 'WEB-HEX-COLOR', 'warn', tplOffset + m.index, `业务页模板含硬编码色值 ${m[0]}`);
          }
        }
      }

      // Style blocks in Vue SFC
      for (const sm of masked.matchAll(/<style(\s[^>]*)?>([\s\S]*?)<\/style>/g)) {
        const attrs = sm[1] || '';
        const body = sm[2] || '';
        const bodyOffset = sm.index + sm[0].indexOf(body);
        if (isDsView && /\bscoped\b/.test(attrs)) {
          const nonEmpty = body.split('\n').filter((l) => l.trim()).length;
          if (nonEmpty > 120) {
            report(rel, raw, 'WEB-SCOPED-STYLE', 'warn', bodyOffset, `<style scoped> 非空行 ${nonEmpty} 行（超过 120 行，建议将复用视觉样式抽离至 surfaces.css）`);
          }
        }
        if (isDsView) {
          if (/!\s*important\b/i.test(body)) {
            report(rel, raw, 'WEB-IMPORTANT-STYLE', 'warn', bodyOffset, '业务页样式含 !important');
          }
          if (/position\s*:\s*fixed\b/i.test(body)) {
            report(rel, raw, 'WEB-PAGE-OVERLAY', 'error', bodyOffset, '业务页样式含 position:fixed');
          }
          if (VIEWPORT_MEDIA_RE.test(body)) {
            report(rel, raw, 'WEB-VIEWPORT-BREAKPOINT', 'warn', bodyOffset, '业务页含裸 @media 视口宽度断点，建议改用 @container');
          }
          if (!rel.startsWith(`${WEB}views/public/`)) {
            for (const m of body.matchAll(HEX_RE)) {
              report(rel, raw, 'WEB-HEX-COLOR', 'warn', bodyOffset + m.index, `业务页样式含硬编码色值 ${m[0]}`);
            }
          }
        }
      }
    }

    // Standalone CSS files
    if (ext === '.css' && !isUiPrimitive && !rel.startsWith(`${WEB}styles/`)) {
      if (!hasGlobalReducedMotion && /@keyframes\b/.test(masked) && !/prefers-reduced-motion/.test(masked)) {
        report(rel, raw, 'WEB-REDUCED-MOTION', 'error', 1, 'CSS 含 @keyframes 且缺少 prefers-reduced-motion', { isLine: true });
      }
    }
  }

  // 6. --visual 受保护路径检查
  if (opts.visual && opts.base) {
    const protectedPatterns = [
      /^apps\/web-next\/src\/api\//,
      /^apps\/web-next\/src\/realtime\//,
      /^apps\/web-next\/src\/stores\//,
      /^apps\/web-next\/src\/router\//,
      /^apps\/server\//,
      /^packages\/engine-client\//,
    ];
    const diff = spawnSync('git', ['-C', root, 'diff', '--name-only', opts.base, '--'], { encoding: 'utf8' });
    if (diff.status !== 0) {
      findings.push({
        rule: 'WEB-PROTECTED-PATHS',
        severity: 'error',
        file: 'git',
        line: 1,
        msg: `无法读取基线 ${opts.base} 的变更范围（exit ${diff.status ?? 'unknown'}），视觉保护检查拒绝放行`,
      });
    } else {
      for (const file of diff.stdout.split('\n').filter(Boolean)) {
        if (protectedPatterns.some((re) => re.test(file))) {
          findings.push({ rule: 'WEB-PROTECTED-PATHS', severity: 'error', file, line: 1, msg: '视觉改造 PR 修改了受保护路径' });
        }
      }
    }
  }

  const errors = findings.filter((f) => f.severity === 'error');
  const warns = findings.filter((f) => f.severity === 'warn');

  console.log(`GainOS 新前端约定检查 v2  根 ${root}`);
  console.log(`扫描源码 ${srcFiles.length} 个文件 | 双语键 zh:${zhMap.size} / en:${enMap.size} | 错误 ${errors.length} | 告警 ${warns.length} | 豁免 ${suppressed.length}`);
  if (errors.length) {
    console.log('\n错误：');
    for (const f of errors) {
      console.log(`  ${f.file}:${f.line}  [${f.rule}] ${f.msg}\n      → ${RULES[f.rule]?.hint ?? ''}`);
    }
  }
  if (warns.length) {
    console.log('\n告警：');
    for (const f of warns) {
      console.log(`  ${f.file}:${f.line}  [${f.rule}] ${f.msg}\n      → ${RULES[f.rule]?.hint ?? ''}`);
    }
  }
  if (opts.json) {
    fs.writeFileSync(path.resolve(opts.json), JSON.stringify({ root, scanned: srcFiles.length, localeKeys: { zh: zhMap.size, en: enMap.size }, errors, warns, suppressed }, null, 2));
  }
  return errors.length > 0 || (opts.strict && warns.length > 0) ? 1 : 0;
}

process.exitCode = main();
