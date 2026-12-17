#!/usr/bin/env node
/**
 * 界面约定增量检查：把 docs/engineering/ui-design-system.md、ui-design-guidelines.md 中
 * 可静态判定的规则转成机检。老违例按 --base 基线保留统计，只拦新增。
 *
 * 用法：node scripts/check-web-conventions.mjs --base <基线SHA> [选项]
 *   --base <rev>       必填，对比基线（提交须在本地可解析；CI 浅克隆需先 fetch）
 *   --root <dir>       仓库根目录，默认本脚本上一级
 *   --json <file>      另存 JSON 报告
 *   --strict           告警也计入失败
 *   --visual           视觉改造 PR：受保护路径必须零差异（也可用 --pr-title / --pr-labels 自动判定）
 *   --pr-title <s>     标题以 style(web) 开头时视为视觉改造
 *   --pr-labels <a,b>  含 ui 或 visual 标签时视为视觉改造
 *   --list             同时列出当前全部违例（含基线已有）
 *   --rules            只打印规则、出处与扫描范围
 *
 * 豁免：在违例行或上一行注释写 `gs-allow <规则ID> 原因`，迁移豁免只作用于相邻语句。
 * 退出码：0 通过；1 有新增错误（--strict 时含告警）；2 参数或 git 错误。
 * 无第三方依赖，只读仓库，不写仓库内文件。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const WEB = 'apps/web/src/';
const VBEN_LANGS = 'packages/vben/packages/locales/src/langs/';
const APP_LANGS = `${WEB}locales/langs/`;
const LANGS = ['zh-CN', 'en-US'];
const SCAN_PREFIXES = [
  'apps/web/src',
  'packages/vben/packages/locales/src/langs',
  'apps/server/src/outreach',
  'apps/server/src/channels',
  'apps/server/prisma/migrations',
];
const SCAN_EXT = /\.(vue|ts|tsx|js|mjs|css|json|sql)$/;

const RULES = {
  'WEB-CLIPBOARD': {
    ids: 'ux 6159-6161', doc: '设计系统 §10',
    scope: 'apps/web/src/**（除 utils/clipboard.ts）',
    hint: '改用 utils/clipboard.ts 的 copyText，失败时由调用方提示',
  },
  'WEB-FEEDBACK': {
    ids: 'ux 6097', doc: '设计系统 §1、§8',
    scope: 'apps/web/src/** 脚本（除 feedback.ts、adapter/**）',
    hint: '改用 feedback.message / feedback.confirm / feedback.notification',
  },
  'WEB-ANTDV-STRING-TAG': {
    ids: 'ux 6083-6084', doc: '设计系统 §1',
    scope: 'apps/web/src/**/*.vue 模板',
    hint: '从 ant-design-vue 导入后用 PascalCase 组件；本应用未全局注册 AntDV',
  },
  'WEB-DROPDOWN-MENU': {
    ids: 'ux 6090-6091', doc: '设计系统 §1',
    scope: 'apps/web/src/**/*.vue 模板',
    hint: 'antdv 的 Dropdown 没有 menu 属性，改用 #overlay 插槽 + <Menu :items @click>',
  },
  'WEB-NATIVE-CONTROL': {
    ids: 'ux 6080-6082', doc: '设计系统 §1',
    scope: '业务页面原生按钮、输入、表格及对话框（只告警）',
    hint: '优先使用 Ant Design Vue 或 Gs 组件，确认是否确需原生语义或特定交互',
  },
  'WEB-PAGE-OVERLAY': {
    ids: 'ux 6080-6082、6260-6264', doc: '设计系统 §1、§15.2',
    scope: 'apps/web/src/views/**（除 ops/、_core/）样式与模板',
    hint: '页面内不放 position:fixed / fixed 元素，弹层一律用 antd Modal/Drawer（Teleport 到 body）',
  },
  'WEB-ANT-IMPORTANT': {
    ids: 'ux 6088', doc: '设计系统 §1',
    scope: 'apps/web/src/views/**（除 ops/、_core/）样式',
    hint: '主题只走 app.vue ConfigProvider；不覆盖 .ant-*，更不加 !important',
  },
  'WEB-REDUCED-MOTION': {
    ids: 'ux 6052', doc: '界面准则 §3.4',
    scope: 'apps/web/src/{views（除 ops/、_core/）,components,layouts}/**',
    hint: '同文件补 @media (prefers-reduced-motion: reduce) 关闭动画，或用 motion-safe:/motion-reduce:',
  },
  'WEB-MOTION': {
    ids: 'ux 6151-6152', doc: '设计系统 §9',
    scope: 'apps/web/src/{views（除 ops/、_core/）,components,layouts}/**',
    hint: '过渡 ≤150ms，只动颜色/透明度/阴影；禁止位移、缩放、弹跳',
  },
  'WEB-LEGACY-CLASS': {
    ids: 'ux 6156-6157', doc: '设计系统 §10',
    scope: 'apps/web/src/views/** 模板 class',
    hint: '不再新增 wk__/ld__/cp__ 旧类名，测试锚点用 data-gs',
  },
  'WEB-DATA-GS': {
    ids: 'ux 6156-6157', doc: '设计系统 §10',
    scope: 'apps/web/src/**/*.vue 静态 data-gs，其他测试锚点只告警',
    hint: 'data-gs 静态值只用小写字母、数字和连字符',
  },
  'WEB-JUDGE-CODES': {
    ids: 'ux 6180', doc: '设计系统 §11',
    scope: 'apps/web/src/**/*.vue 模板可见文本（除 views/ops/ 与折叠详情正文）、locales 全部值',
    hint: 'C1_*、reasonCodes、judge-aggregate 只能进折叠的「技术详情」，界面渲染 parseJudge 后的业务语言',
  },
  'WEB-TERMS': {
    ids: 'ux 6209', doc: '设计系统 §13、§17.1',
    scope: 'zh-CN locales 全部值；apps/web/src/** 代码字符串与模板（除 views/ops/、注释）',
    hint: '统一用「联系人」「买家画像」，不再写「决策人」「目标客户画像」',
  },
  'WEB-EMPTY-STATE': {
    ids: 'ux 5972', doc: '界面准则 空状态补充',
    scope: 'locales 全部值；apps/web/src/** 硬编码文案',
    hint: '空态不能只写「暂无数据 / No data」：同对象补 <键>Hint 说明下一步，或改写为起步路径',
  },
  'WEB-I18N-PARITY': {
    ids: '双语键（saas 5045 同类）', doc: '界面准则 UX-05、UX-13',
    scope: 'apps/web/src/locales/langs/{zh-CN,en-US}/*.json',
    hint: '两种语言的文件、键、值类型和插值占位符须一一对应',
  },
  'WEB-I18N-KEY': {
    ids: '双语键（saas 5045 同类）', doc: '界面准则 UX-05',
    scope: 'apps/web/src/** 中 $t/t 的字面量键（拼接与模板串不查）',
    hint: '引用的文案键须在 zh-CN 与 en-US 中都存在',
  },
  'WEB-VIEWPORT-BREAKPOINT': {
    ids: 'ux 6260-6264', doc: '设计系统 §15.2',
    scope: 'apps/web/src/views/**（除 ops/、_core/）样式与模板',
    hint: '按内容区宽度用 @container / @min-[…]:，弹层（Teleport）内才可按视口',
  },
  'WEB-STATUS-COLOR': {
    ids: 'ux 6126-6127', doc: '设计系统 §5',
    scope: 'apps/web/src/views/**（除 ops/、_core/）',
    hint: '状态色只用于 Tag、Alert、趋势数字；其余用 GsTag/GsAlert/GsStat 或中性色（视觉判断，只告警）',
  },
  'WEB-HEX-COLOR': {
    ids: 'ux 6085-6086', doc: '设计系统 §1、§5',
    scope: 'apps/web/src/views/**（除 ops/、_core/）样式与模板',
    hint: '视觉取自 --gs-* token（第三方品牌色可豁免，只告警）',
  },
  'WEB-SCOPED-STYLE': {
    ids: 'ux 6085-6086', doc: '设计系统 §1',
    scope: 'apps/web/src/views/**/*.vue（除 ops/、_core/）<style scoped>',
    hint: '页面级 scoped 样式目标 0 行，只告警增长',
  },
  'WEB-PROTECTED-PATHS': {
    ids: 'ux 5993', doc: '界面准则 受保护路径',
    scope: '仅 --visual：api/**、store(s)/**、router/{guard,access}.ts、router/routes/**、apps/server/**、packages/engine-client/**',
    hint: '视觉改造 PR 不得改动受保护路径，拆成单独 PR',
  },
  'SRV-PURCHASE-DROP': {
    ids: 'ux 8013', doc: 'docs/product/purchase-projects.md',
    scope: 'apps/server/prisma/migrations/** 中基线不存在的新 SQL（历史文件由 check-migration-policy 检查）',
    hint: '保留采购迁移与表，替换约束按迁移流程核实并在语句前注明原因',
  },
  'SRV-PURCHASE-FIELDS': {
    ids: 'ux 7975', doc: 'docs/product/purchase-projects.md',
    scope: 'apps/server/src/{outreach,channels}/**/*.ts',
    hint: '外联与渠道资格判断不得读取 purchase_project.products / participants',
  },
};

// ---------------------------------------------------------------- 参数与 git

function parseArgs(argv) {
  const opts = { list: false, strict: false, visual: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) fail(`${a} 缺少参数值`);
      return argv[++i];
    };
    if (a === '--base') opts.base = next();
    else if (a === '--root') opts.root = next();
    else if (a === '--json') opts.json = next();
    else if (a === '--pr-title') opts.prTitle = next();
    else if (a === '--pr-labels') opts.prLabels = next();
    else if (a === '--strict') opts.strict = true;
    else if (a === '--visual') opts.visual = true;
    else if (a === '--list') opts.list = true;
    else if (a === '--rules') opts.rules = true;
    else if (a === '-h' || a === '--help') opts.help = true;
    else fail(`未知参数 ${a}`);
  }
  return opts;
}

function fail(msg) {
  process.stderr.write(`check-web-conventions: ${msg}\n`);
  process.exit(2);
}

function git(root, args, input) {
  const r = spawnSync('git', ['-C', root, ...args], {
    input,
    maxBuffer: 1024 * 1024 * 512,
  });
  if (r.error) fail(`无法执行 git：${r.error.message}`);
  if (r.status !== 0) {
    const err = r.stderr.toString().trim();
    const e = new Error(err || `git ${args.join(' ')} 失败`);
    e.gitFailed = true;
    throw e;
  }
  return r.stdout;
}

function readBaseTree(root, base) {
  const names = git(root, ['ls-tree', '-r', '-z', '--name-only', base, '--', ...SCAN_PREFIXES])
    .toString()
    .split('\0')
    .filter((p) => p && SCAN_EXT.test(p));
  const files = new Map();
  if (!names.length) return files;
  const out = git(root, ['cat-file', '--batch'], names.map((p) => `${base}:${p}\n`).join(''));
  let pos = 0;
  for (const name of names) {
    const nl = out.indexOf(10, pos);
    const header = out.subarray(pos, nl).toString();
    pos = nl + 1;
    const m = /^\S+ (\S+) (\d+)$/.exec(header);
    if (!m) continue; // missing
    const size = Number(m[2]);
    if (m[1] === 'blob') files.set(name, out.subarray(pos, pos + size).toString('utf8'));
    pos += size + 1;
  }
  return files;
}

function readWorkTree(root) {
  const names = git(root, ['ls-files', '-z', '-co', '--exclude-standard', '--', ...SCAN_PREFIXES])
    .toString()
    .split('\0')
    .filter((p) => p && SCAN_EXT.test(p));
  const files = new Map();
  for (const name of new Set(names)) {
    const abs = path.join(root, name);
    try {
      if (fs.statSync(abs).isFile()) files.set(name, fs.readFileSync(abs, 'utf8'));
    } catch {
      // 已删除但仍在索引中
    }
  }
  return files;
}

function changedFiles(root, base) {
  // 重命名要同时核对原路径和新路径，移出受保护目录也属于变更。
  const tracked = git(root, ['diff', '--no-renames', '--name-only', '-z', base, '--']).toString().split('\0');
  const untracked = git(root, ['ls-files', '-z', '-o', '--exclude-standard']).toString().split('\0');
  return [...new Set([...tracked, ...untracked].filter(Boolean))];
}

function addedLines(root, base, file, baseHas) {
  if (!baseHas) return null; // 整个文件都是新的
  let diff;
  try {
    diff = git(root, ['diff', '-U0', '--no-color', '--no-ext-diff', base, '--', file]).toString();
  } catch {
    return null;
  }
  const set = new Set();
  for (const m of diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)) {
    const start = Number(m[1]);
    const len = m[2] === undefined ? 1 : Number(m[2]);
    for (let k = 0; k < len; k++) set.add(start + k);
  }
  return set;
}

// ---------------------------------------------------------------- 文本工具

function lineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1);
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

function blank(chars, a, b) {
  for (let k = a; k < b && k < chars.length; k++) {
    if (chars[k] !== '\n' && chars[k] !== '\r') chars[k] = ' ';
  }
}

/** 去掉 JS/TS 注释（保留长度与换行），字符串与正则字面量原样保留。 */
function maskJs(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0;
  const prevToken = (at) => {
    let k = at - 1;
    while (k >= 0 && /\s/.test(out[k])) k--;
    if (k < 0) return '';
    if (/[\w$]/.test(out[k])) {
      let s = k;
      while (s > 0 && /[\w$]/.test(out[s - 1])) s--;
      return out.slice(s, k + 1).join('');
    }
    return out[k];
  };
  while (i < n) {
    const c = src[i];
    const d = src[i + 1];
    if (c === '/' && d === '/') {
      let j = src.indexOf('\n', i);
      if (j < 0) j = n;
      blank(out, i, j);
      i = j;
      continue;
    }
    if (c === '/' && d === '*') {
      let j = src.indexOf('*/', i + 2);
      j = j < 0 ? n : j + 2;
      blank(out, i, j);
      i = j;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') j++;
        else if (c !== '`' && src[j] === '\n') break;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (c === '/') {
      const prev = prevToken(i);
      const regexCtx =
        prev === '' ||
        '(,=:[!&|?{};+-*%<>~^'.includes(prev) ||
        /^(return|typeof|case|in|of|delete|void|throw|new|else|do|yield|await)$/.test(prev);
      if (regexCtx) {
        let j = i + 1;
        let inClass = false;
        while (j < n) {
          const ch = src[j];
          if (ch === '\\') {
            j += 2;
            continue;
          }
          if (ch === '\n') break;
          if (ch === '[') inClass = true;
          else if (ch === ']') inClass = false;
          else if (ch === '/' && !inClass) break;
          j++;
        }
        i = j + 1;
        continue;
      }
    }
    i++;
  }
  return out.join('');
}

function maskCss(src) {
  const out = src.split('');
  for (const m of src.matchAll(/\/\*[\s\S]*?(?:\*\/|$)/g)) blank(out, m.index, m.index + m[0].length);
  return out.join('');
}

function maskHtmlComments(src) {
  const out = src.split('');
  for (const m of src.matchAll(/<!--[\s\S]*?(?:-->|$)/g)) blank(out, m.index, m.index + m[0].length);
  return out.join('');
}

function norm(s) {
  return String(s).replace(/\s+/g, ' ').trim().replace(/[;,]$/, '');
}

// ---------------------------------------------------------------- SFC 与模板

function splitSfc(src) {
  const blocks = [];
  const re = /^<(template|script|style)(\s[^>]*)?>/gm;
  let m;
  while ((m = re.exec(src))) {
    const tag = m[1];
    const start = m.index + m[0].length;
    let end = -1;
    let after = -1;
    if (tag === 'template') {
      // 按嵌套深度找配对的 </template>，兼容单行写法
      const tr = /<template\b(?:[^>"']|"[^"]*"|'[^']*')*?(\/?)>|<\/template\s*>/g;
      tr.lastIndex = start;
      let depth = 1;
      let t;
      while ((t = tr.exec(src))) {
        if (t[0].startsWith('</')) depth--;
        else if (!t[1]) depth++;
        if (depth === 0) {
          end = t.index;
          after = t.index + t[0].length;
          break;
        }
      }
    } else {
      const close = src.indexOf(`</${tag}>`, start);
      if (close >= 0) {
        end = close;
        after = close + tag.length + 3;
      }
    }
    if (end < 0) break;
    blocks.push({ type: tag, attrs: m[2] || '', start, end });
    re.lastIndex = after;
  }
  return blocks;
}

const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));

function tagKey(name) {
  return name.toLowerCase().replace(/[-_.:]/g, '');
}

/** 默认插槽整体 Teleport 到 body 的容器。 */
function isOverlayTag(name) {
  const k = tagKey(name);
  return k === 'teleport' || /(modal|drawer|dialog)$/.test(k);
}

/** 默认插槽是页面内触发器、只有特定插槽弹出的包装组件。 */
function isTriggerWrapper(name) {
  return /(popover|popconfirm|dropdown|dropdownbutton|tooltip)$/.test(tagKey(name));
}
const POPUP_SLOT = /^(#|v-slot:)(overlay|content|title|popupRender|dropdownRender)$/;

/** 轻量模板扫描：元素、属性（含值偏移）、文本节点，附带是否处于弹层 / <details> 内。 */
function parseTemplate(text, base) {
  const elements = [];
  const texts = [];
  const stack = [];
  const n = text.length;
  let i = 0;
  const flags = () => ({
    inOverlay: stack.some((e) => e.overlay),
    inDetails: stack.some((e, i) => e.key === 'details' &&
      !e.attrs.some((a) => a.name === 'open') && stack[i + 1]?.key !== 'summary'),
  });
  while (i < n) {
    if (text[i] === '<' && text[i + 1] === '/') {
      const m = /^<\/([A-Za-z][\w.:-]*)\s*>/.exec(text.slice(i, i + 200));
      if (m) {
        const k = tagKey(m[1]);
        const idx = stack.map((e) => e.key).lastIndexOf(k);
        if (idx >= 0) stack.length = idx;
        i += m[0].length;
        continue;
      }
    }
    if (text[i] === '<' && /[A-Za-z]/.test(text[i + 1] || '')) {
      const nm = /^<([A-Za-z][\w.:-]*)/.exec(text.slice(i, i + 200));
      const name = nm[1];
      let j = i + nm[0].length;
      const attrs = [];
      let selfClosing = false;
      while (j < n) {
        while (j < n && /\s/.test(text[j])) j++;
        if (text[j] === '>') {
          j++;
          break;
        }
        if (text[j] === '/' && text[j + 1] === '>') {
          selfClosing = true;
          j += 2;
          break;
        }
        const an = /^[^\s"'>/=]+/.exec(text.slice(j, j + 200));
        if (!an) {
          j++;
          continue;
        }
        const attr = { name: an[0], value: null, offset: base + j, valueOffset: -1 };
        j += an[0].length;
        let k = j;
        while (k < n && /\s/.test(text[k])) k++;
        if (text[k] === '=') {
          k++;
          while (k < n && /\s/.test(text[k])) k++;
          const q = text[k];
          if (q === '"' || q === "'") {
            const e = text.indexOf(q, k + 1);
            const end = e < 0 ? n : e;
            attr.value = text.slice(k + 1, end);
            attr.valueOffset = base + k + 1;
            j = end + 1;
          } else {
            const um = /^[^\s>]+/.exec(text.slice(k, k + 500));
            attr.value = um ? um[0] : '';
            attr.valueOffset = base + k;
            j = k + attr.value.length;
          }
        }
        attrs.push(attr);
      }
      const parent = stack[stack.length - 1];
      const popupSlot = tagKey(name) === 'template' && parent && isTriggerWrapper(parent.name) && attrs.some((a) => POPUP_SLOT.test(a.name));
      const key = tagKey(name);
      const inline =
        (key === 'teleport' &&
          attrs.some(
            (a) => a.name === 'disabled' || (/^(:|v-bind:)disabled$/.test(a.name) && a.value?.trim() === 'true'),
          )) ||
        (/(modal|drawer)$/.test(key) &&
          attrs.some((a) => /^(:|v-bind:)?get-?container$/i.test(a.name) && a.value?.trim() === 'false'));
      const el = { name, attrs, offset: base + i, overlay: (isOverlayTag(name) && !inline) || popupSlot, key };
      const f = flags();
      el.inOverlay = f.inOverlay || el.overlay;
      el.inDetails = el.key === 'summary' ? stack.at(-1)?.inDetails : f.inDetails;
      elements.push(el);
      if (!selfClosing && !VOID.has(name.toLowerCase())) {
        stack.push(el);
        if (['script', 'style', 'textarea', 'pre'].includes(name.toLowerCase())) {
          // 原样跳过到闭合标签
          const close = text.toLowerCase().indexOf(`</${name.toLowerCase()}`, j);
          if (close > j) texts.push({ text: text.slice(j, close), offset: base + j, ...flags() });
          j = close < 0 ? n : close;
        }
      }
      i = j;
      continue;
    }
    // 文本节点，跨过 {{ }} 内的 < >
    let j = i;
    while (j < n) {
      if (text[j] === '{' && text[j + 1] === '{') {
        const e = text.indexOf('}}', j + 2);
        j = e < 0 ? n : e + 2;
        continue;
      }
      if (text[j] === '<' && /[A-Za-z/!]/.test(text[j + 1] || '')) break;
      j++;
    }
    if (j > i) texts.push({ text: text.slice(i, j), offset: base + i, ...flags() });
    if (j === i) j++;
    i = j;
  }
  return { elements, texts };
}

function stringLiterals(expr, offset) {
  const res = [];
  for (const m of expr.matchAll(/(['"`])((?:\\.|(?!\1)[^\\])*)\1/g)) {
    res.push({ text: m[2], offset: offset + m.index + 1 });
  }
  return res;
}

function splitJsTop(s, sep, base = 0) {
  const parts = [];
  let start = 0;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') {
        i++;
        continue;
      }
      if (quote === '`' && c === '$' && s[i + 1] === '{') {
        let d = 1;
        i += 2;
        while (i < s.length && d > 0) {
          if (s[i] === '\\') i += 2;
          else if (s[i] === '{') { d++; i++; }
          else if (s[i] === '}') { d--; if (d > 0) i++; }
          else i++;
        }
        continue;
      }
      if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(') paren++;
    else if (c === ')') paren = Math.max(0, paren - 1);
    else if (c === '[') bracket++;
    else if (c === ']') bracket = Math.max(0, bracket - 1);
    else if (c === '{') brace++;
    else if (c === '}') brace = Math.max(0, brace - 1);
    else if (paren === 0 && bracket === 0 && brace === 0 && s.startsWith(sep, i)) {
      if (sep === '+' && (s[i + 1] === '+' || s[i - 1] === '+')) continue;
      parts.push({ text: s.slice(start, i), offset: base + start });
      i += sep.length - 1;
      start = i + 1;
    }
  }
  parts.push({ text: s.slice(start), offset: base + start });
  return parts;
}

function findTopTernary(s) {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  let quote = null;
  let qIdx = -1;
  let ternaryDepth = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === '(') paren++;
    else if (c === ')') paren = Math.max(0, paren - 1);
    else if (c === '[') bracket++;
    else if (c === ']') bracket = Math.max(0, bracket - 1);
    else if (c === '{') brace++;
    else if (c === '}') brace = Math.max(0, brace - 1);
    else if (paren === 0 && bracket === 0 && brace === 0) {
      if (c === '?' && s[i + 1] !== '?' && s[i + 1] !== '.' && s[i - 1] !== '?') {
        if (qIdx < 0) qIdx = i;
        else ternaryDepth++;
      } else if (c === ':' && qIdx >= 0) {
        if (ternaryDepth === 0) return { qIdx, cIdx: i };
        ternaryDepth--;
      }
    }
  }
  return null;
}

function isWrapped(s, open, close) {
  if (!s.startsWith(open) || !s.endsWith(close)) return false;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      quote = c;
      continue;
    }
    if (c === open) depth++;
    else if (c === close) {
      depth--;
      if (depth === 0) return i === s.length - 1;
    }
  }
  return false;
}

function extractClassExpr(raw, offset, out) {
  const lead = raw.length - raw.trimStart().length;
  const s = raw.trim();
  const base = offset + lead;
  if (!s) return;
  if (isWrapped(s, '(', ')')) {
    extractClassExpr(s.slice(1, -1), base + 1, out);
    return;
  }
  const qm = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/.exec(s);
  if (qm) {
    out.push({ text: qm[2], offset: base + 1 });
    return;
  }
  if (s.startsWith('`') && s.endsWith('`') && s.length >= 2) {
    let i = 1;
    const end = s.length - 1;
    let segStart = 1;
    let validTpl = true;
    while (i < end) {
      if (s[i] === '\\') {
        i += 2;
        continue;
      }
      if (s[i] === '`') {
        validTpl = false;
        break;
      }
      if (s[i] === '$' && s[i + 1] === '{') {
        if (i > segStart) out.push({ text: s.slice(segStart, i), offset: base + segStart });
        const exprStart = i + 2;
        let d = 1;
        let j = exprStart;
        let iq = null;
        while (j < end && d > 0) {
          const ch = s[j];
          if (iq) {
            if (ch === '\\') j += 2;
            else { if (ch === iq) iq = null; j++; }
            continue;
          }
          if (ch === '"' || ch === "'" || ch === '`') iq = ch;
          else if (ch === '{') d++;
          else if (ch === '}') d--;
          if (d > 0) j++;
        }
        extractClassExpr(s.slice(exprStart, j), base + exprStart, out);
        i = j + 1;
        segStart = i;
        continue;
      }
      i++;
    }
    if (validTpl) {
      if (end > segStart) out.push({ text: s.slice(segStart, end), offset: base + segStart });
      return;
    }
  }
  if (isWrapped(s, '[', ']')) {
    for (const item of splitJsTop(s.slice(1, -1), ',', base + 1)) {
      extractClassExpr(item.text, item.offset, out);
    }
    return;
  }
  if (isWrapped(s, '{', '}')) {
    for (const entry of splitJsTop(s.slice(1, -1), ',', base + 1)) {
      const el = entry.text.length - entry.text.trimStart().length;
      const t = entry.text.trim();
      const eb = entry.offset + el;
      if (!t || t.startsWith('...')) continue;
      const kv = splitJsTop(t, ':', eb);
      if (kv.length >= 2) {
        const kl = kv[0].text.length - kv[0].text.trimStart().length;
        const k = kv[0].text.trim();
        const kb = kv[0].offset + kl;
        const km = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/.exec(k);
        if (km) out.push({ text: km[2], offset: kb + 1 });
        else if (/^[A-Za-z_$][\w$]*$/.test(k)) out.push({ text: k, offset: kb });
        else if (isWrapped(k, '[', ']')) extractClassExpr(k.slice(1, -1), kb + 1, out);
      } else if (/^[A-Za-z_$][\w$]*$/.test(t)) {
        out.push({ text: t, offset: eb });
      }
    }
    return;
  }
  const tern = findTopTernary(s);
  if (tern) {
    extractClassExpr(s.slice(tern.qIdx + 1, tern.cIdx), base + tern.qIdx + 1, out);
    extractClassExpr(s.slice(tern.cIdx + 1), base + tern.cIdx + 1, out);
    return;
  }
  for (const op of ['||', '??']) {
    const parts = splitJsTop(s, op, base);
    if (parts.length > 1) {
      for (const p of parts) extractClassExpr(p.text, p.offset, out);
      return;
    }
  }
  const andParts = splitJsTop(s, '&&', base);
  if (andParts.length > 1) {
    extractClassExpr(andParts[andParts.length - 1].text, andParts[andParts.length - 1].offset, out);
    return;
  }
  const addParts = splitJsTop(s, '+', base);
  if (addParts.length > 1) {
    for (const p of addParts) extractClassExpr(p.text, p.offset, out);
  }
}

function hasFixedStyleDecl(cssText) {
  let fixed = false;
  for (const part of splitJsTop(cssText, ';')) {
    const m = /^\s*position\s*:\s*([\s\S]*)$/i.exec(part.text);
    if (m) fixed = /^fixed\b/i.test(m[1].trim());
  }
  return fixed;
}

function hasStaticFixedStyle(attr) {
  if (attr.value == null) return false;
  if (attr.name === 'style') return hasFixedStyleDecl(attr.value);
  if (!/^(?::|v-bind:)style$/.test(attr.name)) return false;
  const s = attr.value.trim();
  const sm = /^(['"])((?:\\.|(?!\1)[^\\])*)\1$/.exec(s);
  if (sm) return hasFixedStyleDecl(sm[2]);
  if (!isWrapped(s, '{', '}')) return false;
  let fixed = false;
  for (const entry of splitJsTop(s.slice(1, -1), ',')) {
    const t = entry.text.trim();
    if (!t) continue;
    if (t.startsWith('...')) {
      fixed = false;
      continue;
    }
    const kv = splitJsTop(t, ':');
    if (kv.length < 2) continue;
    const rawKey = kv[0].text.trim();
    const km = /^(['"])([^'"]+)\1$/.exec(rawKey);
    const key = (km ? km[2] : rawKey).toLowerCase();
    if (key !== 'position') continue;
    const val = t.slice(kv[0].text.length + 1).trim();
    fixed = /^(['"])\s*fixed\s*(?:!\s*important\s*)?\1$/i.test(val);
  }
  return fixed;
}

function classStrings(attr) {
  if (attr.value == null) return [];
  if (attr.name === 'class') return [{ text: attr.value, offset: attr.valueOffset }];
  if (attr.name === ':class' || attr.name === 'v-bind:class') {
    const out = [];
    extractClassExpr(attr.value, attr.valueOffset, out);
    return out;
  }
  return [];
}

function tokens(str) {
  const out = [];
  for (const m of str.text.matchAll(/\S+/g)) out.push({ text: m[0], offset: str.offset + m.index });
  return out;
}

// ---------------------------------------------------------------- CSS

function parseCss(css, base) {
  const decls = [];
  const preludes = [];
  const stack = [];
  let seg = 0;
  let paren = 0;
  let quote = null;
  const lead = (s) => s.length - s.trimStart().length;
  for (let i = 0; i < css.length; i++) {
    const c = css[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '(') paren++;
    else if (c === ')') paren = Math.max(0, paren - 1);
    else if (paren === 0 && c === '{') {
      const t = css.slice(seg, i);
      const p = { text: norm(t), offset: base + seg + lead(t), parents: stack.slice() };
      preludes.push(p);
      stack.push(p);
      seg = i + 1;
    } else if (paren === 0 && (c === ';' || c === '}')) {
      const t = css.slice(seg, i);
      const m = /^\s*(-{0,2}[A-Za-z][\w-]*)\s*:([\s\S]*)$/.exec(t);
      if (m && stack.length) {
        decls.push({ prop: m[1].toLowerCase(), value: norm(m[2]), offset: base + seg + lead(t), parents: stack.slice() });
      }
      if (c === '}') stack.pop();
      seg = i + 1;
    }
  }
  return { decls, preludes };
}

const selectorOf = (parents) => parents.filter((p) => !p.text.startsWith('@')).map((p) => p.text).join(' > ');
const inReducedMotion = (parents) => parents.some((p) => /prefers-reduced-motion\s*:\s*reduce\b/.test(p.text));
const keyframesOf = (parents) => parents.find((p) => /^@(-webkit-)?keyframes\b/.test(p.text));

function splitTop(value, sep) {
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of value) {
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    if (depth === 0 && (sep === ' ' ? /\s/.test(ch) : ch === sep)) {
      if (cur.trim()) parts.push(cur.trim());
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
}

function timeMs(tok) {
  const m = /^(-?\d*\.?\d+)(ms|s)$/.exec(tok);
  if (!m) return null;
  return m[2] === 's' ? Number(m[1]) * 1000 : Number(m[1]);
}

const EASING = /^(ease|ease-in|ease-out|ease-in-out|linear|step-start|step-end|cubic-bezier\(.*\)|steps\(.*\)|linear\(.*\)|initial|inherit|unset|allow-discrete|normal)$/;
const MOTION_OK = /^(color|background|background-color|border|border-color|border-(top|right|bottom|left|block|inline)(-(start|end))?-color|outline|outline-color|opacity|box-shadow|fill|stroke|text-decoration-color|caret-color|accent-color|visibility|none)$/;
const MOTION_DISPLACE = /^(transform|translate|scale|rotate|top|right|bottom|left|inset|inset-(block|inline)(-(start|end))?|margin(-[\w-]+)?)$/;

function parseTransition(value) {
  if (/^none$/i.test(value)) return [];
  return splitTop(value, ',').map((part) => {
    const toks = splitTop(part, ' ');
    const times = toks.map(timeMs).filter((t) => t !== null);
    const hasVarTime = toks.some((t) => /^var\(/.test(t)) && times.length === 0;
    const prop = toks.find((t) => timeMs(t) === null && !EASING.test(t) && !/^var\(/.test(t)) || 'all';
    return { prop: prop.toLowerCase(), duration: times.length ? times[0] : hasVarTime ? null : 0 };
  });
}

// ---------------------------------------------------------------- 范围

const isWeb = (p) => p.startsWith(WEB);
const isView = (p) => p.startsWith(`${WEB}views/`);
const isDsView = (p) => isView(p) && !p.startsWith(`${WEB}views/ops/`) && !p.startsWith(`${WEB}views/_core/`);
const isMotionScope = (p) =>
  isDsView(p) ||
  (p.startsWith(`${WEB}components/`) && p !== `${WEB}components/AuthTools.vue`) ||
  (p.startsWith(`${WEB}layouts/`) && p !== `${WEB}layouts/auth.vue`);
const isTenantUi = (p) => isWeb(p) && !p.startsWith(`${WEB}views/ops/`) && !p.startsWith(APP_LANGS);
const isClipboardHelper = (p) => p === `${WEB}utils/clipboard.ts`;
const isFeedbackHelper = (p) => p === `${WEB}feedback.ts` || p.startsWith(`${WEB}adapter/`);
const isDeclaration = (p) => p.endsWith('.d.ts');
const PROTECTED = [
  /^apps\/web\/src\/api\//,
  /^apps\/server\//,
  /^packages\/engine-client\//,
  /^apps\/web\/src\/stores?\//,
  /^apps\/web\/src\/router\/(guard|access)\.ts$/,
  /^apps\/web\/src\/router\/routes\//,
];

// ---------------------------------------------------------------- 检查主体

const JUDGE_RE = /\bC[1-5]_[A-Z][A-Z0-9_]*\b|judge-aggregate|\breasonCodes\b/;
const TERMS_RE = /决策人|目标客户画像/g;
const EMPTY_PHRASES = new Set(['暂无数据', '暂无记录', '无数据', '没有数据', 'no data', 'no data yet', 'no records', 'no records yet', 'nothing here']);
const isEmptyPhrase = (s) => EMPTY_PHRASES.has(String(s).trim().replace(/[。.!！…]+$/, '').toLowerCase());
const STATUS_RE = /var\(\s*--gs-(success|warn|warning|danger|error)-fg\b[^)]*\)/g;
const HEX_RE = /#(?:[0-9a-fA-F]{8}|[0-9a-fA-F]{6}|[0-9a-fA-F]{3,4})\b/g;
const VIEWPORT_MEDIA = /^@media\b.*(\(\s*(max|min)-(device-)?width\b|\(\s*width\s*[<>]|[<>]=?\s*width\s*\))/;

class Collector {
  constructor(file, src) {
    this.file = file;
    this.src = src;
    this.lineOf = lineIndex(src);
    this.lines = null;
    this.findings = [];
    this.suppressed = [];
    this.counts = [];
  }

  allowed(rule, line) {
    if (!this.lines) this.lines = this.src.split('\n');
    const re = new RegExp(`gs-allow\\b[^\\n]*\\b${rule}\\b`);
    return re.test(this.lines[line - 1] || '') || re.test(this.lines[line - 2] || '');
  }

  add(rule, severity, offsetOrLine, key, msg, { line } = {}) {
    const ln = line ?? this.lineOf(offsetOrLine);
    const f = { rule, severity, file: this.file, line: ln, key: norm(key), msg };
    if (this.allowed(rule, ln)) this.suppressed.push(f);
    else this.findings.push(f);
  }
}

function maskJsStringsForClipboard(src) {
  const out = src.split('');
  const n = src.length;
  let i = 0;
  while (i < n) {
    const c = src[i];
    if (c === '"' || c === "'" || c === '`') {
      let j = i + 1;
      while (j < n && src[j] !== c) {
        if (src[j] === '\\') j++;
        else if (c !== '`' && src[j] === '\n') break;
        j++;
      }
      const inner = src.slice(i + 1, j);
      if (!/^(?:clipboard|execCommand|copy)$/i.test(inner)) {
        blank(out, i + 1, j);
      }
      i = j + 1;
      continue;
    }
    i++;
  }
  return out.join('');
}

const CLIPBOARD_RE =
  /\bnavigator\s*\??\.\s*clipboard\b|\bnavigator\s*(?:\?\.)?\s*\[\s*(['"`])clipboard\1\s*\]|\{\s*(?:[^{}]*,\s*)?clipboard\b[^{}]*\}\s*=\s*(?:(?:window|globalThis|self)\s*\??\.\s*)?navigator\b|(?:\bexecCommand\b|\[\s*(['"`])execCommand\2\s*\])\s*(?:\?\.)?\(\s*(['"`])copy\3/gi;

function checkClipboardRanges(c, src, ranges) {
  if (isClipboardHelper(c.file)) return;
  for (const [a, b] of ranges) {
    const s = maskJsStringsForClipboard(src.slice(a, b));
    for (const m of s.matchAll(CLIPBOARD_RE)) {
      c.add('WEB-CLIPBOARD', 'error', a + m.index, lineText(src, a + m.index), `直接调用 ${norm(m[0])}`);
    }
  }
}

function checkScriptText(c, masked, ranges) {
  const file = c.file;
  // 剪贴板（脚本区；模板指令在 checkTemplate 中单独扫描，避免把可见文本/字符串字面量误报为调用）
  checkClipboardRanges(c, masked, ranges);
  // 反馈
  if (!isFeedbackHelper(file)) {
    for (const [a, b] of ranges) {
      const s = masked.slice(a, b);
      const modalLocals = [];
      for (const m of s.matchAll(/\bimport\s+(type\s+)?(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*(['"])ant-design-vue(?:\/(?:es|lib)\/[\w/-]+)?\3/g)) {
        if (m[1]) continue;
        for (const spec of m[2].split(',')) {
          const sm = /^\s*(type\s+)?([\w$]+)(?:\s+as\s+([\w$]+))?\s*$/.exec(spec);
          if (!sm || sm[1]) continue;
          if (sm[2] === 'message' || sm[2] === 'notification') {
            c.add('WEB-FEEDBACK', 'error', a + m.index, `import ${sm[2]} from ant-design-vue`, `导入静态 ${sm[2]}`);
          } else if (sm[2] === 'Modal') modalLocals.push(sm[3] || sm[2]);
        }
      }
      for (const m of s.matchAll(/\bimport\s+(?!type\b)([\w$]+)\s+from\s*['"]ant-design-vue\/(?:es|lib)\/(message|notification)['"]/g)) {
        c.add('WEB-FEEDBACK', 'error', a + m.index, `import ${m[2]} default`, `导入静态 ${m[2]}`);
      }
      for (const local of modalLocals) {
        const re = new RegExp(`(?<![\\w$.])${local.replace(/\$/g, '\\$')}\\s*\\.\\s*(confirm|info|error|warning|warn|success)\\s*\\(`, 'g');
        for (const m of s.matchAll(re)) {
          c.add('WEB-FEEDBACK', 'error', a + m.index, `Modal.${m[1]}(`, `静态 Modal.${m[1]}`);
        }
      }
      for (const m of s.matchAll(/\bwindow\s*\.\s*(confirm|alert|prompt)\s*\(/g)) {
        c.add('WEB-FEEDBACK', 'error', a + m.index, `window.${m[1]}(`, `window.${m[1]}`);
      }
      for (const m of s.matchAll(/(?<![\w$.])(confirm|alert|prompt)\s*\(/g)) {
        const nm = m[1];
        const declared = new RegExp(
          `\\b(?:const|let|var|function)\\s+${nm}\\b|[{,]\\s*${nm}\\s*[,}:]|\\bas\\s+${nm}\\b|^\\s*(?:async\\s+)?${nm}\\s*\\([^)]*\\)\\s*(?::[^{\\n]*)?\\{`,
          'm',
        ).test(s);
        if (!declared) c.add('WEB-FEEDBACK', 'error', a + m.index, `${nm}(`, `全局 ${nm}()`);
      }
    }
  }
  if (isTenantUi(file)) {
    // 词面
    for (const m of masked.matchAll(TERMS_RE)) {
      c.add('WEB-TERMS', 'error', m.index, `${m[0]}@${lineText(masked, m.index)}`, `出现「${m[0]}」`);
    }
  }
  // 硬编码空态与 i18n 键只看脚本区
  for (const [a, b] of ranges) {
    const s = masked.slice(a, b);
    for (const m of s.matchAll(/(['"`])([^'"`\n]{2,20})\1/g)) {
      if (isEmptyPhrase(m[2])) c.add('WEB-EMPTY-STATE', 'error', a + m.index, `literal:${m[2]}`, `硬编码空态文案「${m[2]}」`);
    }
  }
}

function lineText(text, offset) {
  const s = text.lastIndexOf('\n', offset - 1) + 1;
  let e = text.indexOf('\n', offset);
  if (e < 0) e = text.length;
  return text.slice(s, e);
}

function collectI18nUses(c, masked, uses) {
  const re = /(?:(?<![\w$.])(?:\$t|t)|\bi18n\.global\.t)\(\s*(['"`])([A-Za-z][\w-]*(?:\.[\w-]+)+)\1\s*[,)]/g;
  for (const m of masked.matchAll(re)) uses.push({ c, key: m[2], offset: m.index });
}

function checkTemplate(c, parsed) {
  const file = c.file;
  const ds = isDsView(file);
  const motion = isMotionScope(file);
  const tenant = isTenantUi(file);
  const motionTriggers = [];

  for (const el of parsed.elements) {
    const statusComponent = /^(gs|a)?(tag|alert)$/.test(el.key);
    if (ds && (/^(button|input|select|textarea|table|dialog)$/.test(el.name) ||
        el.attrs.some((a) => a.name === 'role' && a.value === 'dialog'))) {
      c.add('WEB-NATIVE-CONTROL', 'warn', el.offset, el.name, `核对自绘控件 <${el.name}>`);
    }
    if (/^a-[a-z]/.test(el.name)) {
      c.add('WEB-ANTDV-STRING-TAG', 'error', el.offset, `<${el.name}>`, `字符串标签 <${el.name}>`);
    }
    if (/^(a)?dropdown(button)?$/.test(el.key) && el.attrs.some((a) =>
      /^(:|v-bind:)?menu$/.test(a.name) ||
      (a.name === 'v-bind' && /^\s*\{\s*(?:menu|['"]menu['"])\s*[:,}]/.test(a.value)))) {
      c.add('WEB-DROPDOWN-MENU', 'error', el.offset, `<${el.name} :menu>`, 'Dropdown 传了 menu 属性');
    }
    const classes = el.attrs.flatMap(classStrings);
    const reduced = classes.some((s) => /(?:^|\s)motion-reduce:!?animate-none(?:\s|$)/.test(s.text));
    for (const a of el.attrs) {
      if (/^(?::|v-bind:)?data-(?:testid|test|cy)$/.test(a.name)) {
        c.add('WEB-DATA-GS', 'warn', a.offset, a.name, `测试锚点 ${a.name} 请统一为 data-gs，迁移时同步引用`);
      }
      // Only simple literals. Escapes, entities and computed expressions need Vue evaluation.
      const boundAnchor = /^(?::|v-bind:)data-gs$/.test(a.name)
        ? /^\s*(['"])([^'"\\&]*)\1\s*$/.exec(a.value)?.[2] : undefined;
      const anchor = a.name === 'data-gs' ? a.value ?? '' : boundAnchor;
      if (anchor !== undefined && !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(anchor)) {
        c.add('WEB-DATA-GS', 'error', a.offset, `data-gs=${a.value}`, `data-gs 值「${anchor}」不合规`);
      }
      const visibleAttr = /^(?::|v-bind:)?(title|placeholder|label|aria-label|alt|description|content|message|tooltip|empty-text|emptyText|not-found-content|notFoundContent|v-text)$/.exec(a.name);
      if (a.value != null && !visibleAttr && !/^(?:[:@#]|v-|data-|class$|id$|ref$|key$)/.test(a.name) && isEmptyPhrase(a.value)) {
        c.add('WEB-EMPTY-STATE', 'error', a.valueOffset, `literal:${a.value}`, `硬编码空态文案「${a.value}」`);
      }
      if (a.value != null && visibleAttr) {
        const bound = a.name.startsWith(':') || a.name.startsWith('v-bind:') || a.name === 'v-text';
        const lits = bound
          ? stringLiterals(a.value, a.valueOffset).filter((l) => !/^[A-Za-z][\w-]*(?:\.[\w${}.-]+)+$/.test(l.text))
          : [{ text: a.value, offset: a.valueOffset }];
        for (const l of lits) {
          if (isEmptyPhrase(l.text)) c.add('WEB-EMPTY-STATE', 'error', l.offset, `literal:${l.text}`, `硬编码空态文案「${l.text}」`);
          const jm = tenant && !el.inDetails && JUDGE_RE.exec(l.text);
          if (jm) c.add('WEB-JUDGE-CODES', 'error', l.offset + jm.index, `attr:${jm[0]}`, `可见属性 ${visibleAttr[1]} 含机器码 ${jm[0]}`);
        }
        if (bound && tenant && !el.inDetails && /^[\w$.?]*\breasonCodes\s*$/.test(a.value.trim())) {
          c.add('WEB-JUDGE-CODES', 'warn', a.valueOffset, 'attr:reasonCodes', '可见属性直接引用 reasonCodes');
        }
      }
      if (!isClipboardHelper(file) && a.value != null && /^(?:@|:|v-)/.test(a.name)) {
        const exprMasked = maskJs(a.value);
        const s = maskJsStringsForClipboard(exprMasked);
        for (const m of s.matchAll(CLIPBOARD_RE)) {
          c.add('WEB-CLIPBOARD', 'error', a.valueOffset + m.index, lineText(c.src, a.valueOffset + m.index), `直接调用 ${norm(m[0])}`);
        }
      }
      if (ds && !el.inOverlay && hasStaticFixedStyle(a)) {
        c.add('WEB-PAGE-OVERLAY', 'error', a.valueOffset, 'inline:fixed', '页面内联样式使用 position:fixed');
      }
      if (ds && a.value != null && (a.name === 'style' || a.name === ':style' || /^(fill|stroke|color|stop-color)$/.test(a.name))) {
        if (!statusComponent) for (const m of a.value.matchAll(STATUS_RE)) c.add('WEB-STATUS-COLOR', 'warn', a.valueOffset + m.index, `attr:${m[0]}`, `状态色 ${m[0]}`);
        for (const m of a.value.matchAll(HEX_RE)) c.add('WEB-HEX-COLOR', 'warn', a.valueOffset + m.index, `attr:${a.name}:${m[0]}`, `硬编码颜色 ${m[0]}`);
      }
      for (const str of classStrings(a)) {
        for (const t of tokens(str)) {
          const tok = t.text.replace(/^!/, '');
          const parts = tok.split(':');
          const util = parts[parts.length - 1].replace(/^!/, '');
          const variants = parts.slice(0, -1);
          if (isView(file)) {
            const lm = /(?<![\w-])(wk|ld|cp)__[\w-]+/.exec(t.text);
            if (lm) c.add('WEB-LEGACY-CLASS', 'error', t.offset + lm.index, lm[0], `旧类名 ${lm[0]}`);
          }
          if (ds) {
            if (!el.inOverlay && variants.some((v) => /^(?:(?:max-)?(?:sm|md|lg|xl|2xl)|(?:min|max)-\[.+\])$/.test(v))) {
              c.add('WEB-VIEWPORT-BREAKPOINT', 'error', t.offset, `class:${tok}`, `视口断点工具类 ${tok}`);
            }
            if (!el.inOverlay && util === 'fixed') c.add('WEB-PAGE-OVERLAY', 'error', t.offset, 'class:fixed', '页面内 fixed 元素');
            if (!statusComponent) for (const m of t.text.matchAll(STATUS_RE)) c.add('WEB-STATUS-COLOR', 'warn', t.offset + m.index, `class:${m[0]}`, `状态色 ${m[0]}`);
            for (const m of t.text.matchAll(HEX_RE)) c.add('WEB-HEX-COLOR', 'warn', t.offset + m.index, `class:${tok}`, `硬编码颜色 ${m[0]}`);
          }
          if (motion) {
            const dm = /^duration-(?:(\d+)|\[(\d*\.?\d+)(ms|s)\])$/.exec(util);
            if (dm) {
              const ms = dm[1] ? Number(dm[1]) : dm[3] === 's' ? Number(dm[2]) * 1000 : Number(dm[2]);
              if (ms > 150) c.add('WEB-MOTION', 'error', t.offset, `class:${tok}`, `过渡时长 ${ms}ms > 150ms`);
            }
            if (util === 'transition-transform') c.add('WEB-MOTION', 'error', t.offset, `class:${tok}`, '过渡 transform（位移/缩放）');
            if (util === 'transition-all') c.add('WEB-MOTION', 'warn', t.offset, `class:${tok}`, 'transition-all 可能带出位移/尺寸动画');
            const tm = /^transition-\[(.+)\]$/.exec(util);
            if (tm) {
              const props = tm[1].split(',').map((p) => p.replace(/_/g, ' ').trim().toLowerCase()).filter(Boolean);
              const badDisplace = props.filter((p) => MOTION_DISPLACE.test(p));
              const badOther = props.filter((p) => !MOTION_DISPLACE.test(p) && !MOTION_OK.test(p));
              if (badDisplace.length) {
                c.add('WEB-MOTION', 'error', t.offset, `class:${tok}`, `过渡 ${badDisplace.join('、')} 造成位移/缩放`);
              } else if (badOther.length) {
                c.add('WEB-MOTION', 'warn', t.offset, `class:${tok}`, `过渡 ${badOther.join('、')} 不在颜色/透明度/阴影之列`);
              }
            }
            if (/^animate-(bounce|ping)$/.test(util)) c.add('WEB-MOTION', 'error', t.offset, `class:${tok}`, `弹跳/缩放动画 ${util}`);
            if (/^animate-/.test(util) && util !== 'animate-none' && !reduced && !variants.includes('motion-safe')) {
              motionTriggers.push({ offset: t.offset, what: util });
            }
          }
        }
      }
    }
  }
  if (tenant) {
    for (const t of parsed.texts) {
      if (t.inDetails) continue;
      const parts = t.text.split(/(\{\{[\s\S]*?\}\})/);
      let off = t.offset;
      for (const p of parts) {
        if (p.startsWith('{{')) {
          for (const lit of stringLiterals(p, off)) {
            // 文案键路径（如 $t(`x.reasonCodes.${code}`)）不是可见文本
            const keyLike = /^[A-Za-z][\w-]*(?:\.[\w${}.-]+)+$/.test(lit.text);
            const jm = keyLike ? null : JUDGE_RE.exec(lit.text);
            if (jm) c.add('WEB-JUDGE-CODES', 'error', lit.offset + jm.index, `text:${jm[0]}`, `可见文本含机器码 ${jm[0]}`);
            if (isEmptyPhrase(lit.text)) c.add('WEB-EMPTY-STATE', 'error', lit.offset, `literal:${lit.text}`, `硬编码空态文案「${lit.text}」`);
          }
          const stripped = p.replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
          const im = /\breasonCodes\b/.exec(stripped);
          if (im) c.add('WEB-JUDGE-CODES', 'warn', off + im.index, 'expr:reasonCodes', '插值直接引用 reasonCodes，确认已转成业务语言');
        } else {
          const jm = JUDGE_RE.exec(p);
          if (jm) c.add('WEB-JUDGE-CODES', 'error', off + jm.index, `text:${jm[0]}`, `可见文本含机器码 ${jm[0]}`);
          if (isEmptyPhrase(p)) c.add('WEB-EMPTY-STATE', 'error', off + p.search(/\S/), `literal:${p.trim()}`, `硬编码空态文案「${p.trim()}」`);
        }
        off += p.length;
      }
    }
  }
  return { motionTriggers };
}

function stripImportant(v) {
  return String(v).replace(/\s*!\s*important\s*$/i, '').trim();
}

function disablesAnimationDecl(d) {
  const v = stripImportant(d.value);
  if (d.prop === 'animation') {
    if (/^none\b/i.test(v)) return true;
    const durs = splitTop(v, ',').map((part) => splitTop(part, ' ').map(timeMs).find((t) => t !== null));
    return durs.length > 0 && durs.every((t) => t !== undefined && t <= 1);
  }
  if (d.prop === 'animation-name') return /^none\b/i.test(v);
  if (d.prop === 'animation-duration') {
    const durs = splitTop(v, ',').map(timeMs);
    return durs.length > 0 && durs.every((t) => t !== null && t <= 1);
  }
  if (d.prop === 'animation-iteration-count') return /^0(\.0+)?$/.test(v);
  if (d.prop === 'animation-play-state') return /^paused\b/i.test(v);
  return false;
}

function checkCss(c, css, ctx) {
  const file = c.file;
  const ds = isDsView(file);
  const motion = isMotionScope(file);
  const { decls, preludes } = css;
  const triggers = [];
  let reduce = false;
  for (const p of preludes) {
    if (motion && /^@(-webkit-)?keyframes\b/.test(p.text) && !inReducedMotion(p.parents)) {
      if (!p.parents.some((q) => /prefers-reduced-motion\s*:\s*no-preference/.test(q.text))) {
        triggers.push({ offset: p.offset, what: p.text });
      }
    }
    if (ds && VIEWPORT_MEDIA.test(p.text)) {
      c.add('WEB-VIEWPORT-BREAKPOINT', ctx.hasOverlay ? 'warn' : 'error', p.offset, p.text, ctx.hasOverlay ? `视口断点 ${p.text}（文件含弹层，请确认只用于 Teleport 弹层）` : `视口断点 ${p.text}`);
    }
    if (ds && !p.text.startsWith('@') && /\.ant-[\w-]/.test(p.text)) {
      c.add('WEB-ANT-IMPORTANT', 'warn', p.offset, `override:${p.text}`, `页面覆盖 antd 类 ${p.text}`);
    }
  }
  const kfReported = new Set();
  ctx.transforms = decls
    .filter((d) => /^(transform|translate|scale)$/.test(d.prop) && !keyframesOf(d.parents))
    .map((d) => ({
      sel: selectorOf(d.parents),
      displace: d.prop !== 'transform' ? stripImportant(d.value) !== 'none' : /\b(translate|translate[XYZ]|translate3d|scale|scale[XYZ]|scale3d|matrix|matrix3d|perspective)\s*\(/i.test(d.value),
    }));
  for (const d of decls) {
    const sel = selectorOf(d.parents);
    const cleanVal = stripImportant(d.value);
    if (ds && /!\s*important\s*$/i.test(d.value)) {
      if (d.parents.some((p) => /\.ant-[\w-]/.test(p.text))) {
        c.add('WEB-ANT-IMPORTANT', 'error', d.offset, `${sel}{${d.prop}}`, `.ant-* 上写 !important（${d.prop}）`);
      } else {
        c.add('WEB-ANT-IMPORTANT', 'warn', d.offset, `important:${sel}{${d.prop}}`, `页面样式使用 !important（${d.prop}）`);
      }
    }
    if (ds && d.prop === 'position' && /^fixed\b/i.test(cleanVal)) {
      const custom = /(__|-)(modal|mask|drawer|overlay|dialog)\b/.test(sel);
      const sev = custom || !ctx.hasOverlay ? 'error' : 'warn';
      c.add('WEB-PAGE-OVERLAY', sev, d.offset, `${sel}{position:fixed}`, custom ? `自绘弹层 ${sel} 使用 position:fixed` : `页面内 position:fixed（${sel}）`);
    }
    if (ds) {
      for (const m of d.value.matchAll(STATUS_RE)) c.add('WEB-STATUS-COLOR', 'warn', d.offset, `${sel}{${d.prop}:${m[0]}}`, `状态色 ${m[0]}（${sel}）`);
      for (const m of d.value.matchAll(HEX_RE)) c.add('WEB-HEX-COLOR', 'warn', d.offset, `${sel}{${d.prop}:${m[0]}}`, `硬编码颜色 ${m[0]}（${sel}）`);
    }
    if (!motion) continue;
    if (inReducedMotion(d.parents)) {
      if (disablesAnimationDecl(d)) reduce = true;
      continue;
    }
    const kf = keyframesOf(d.parents);
    if (kf) {
      const displace =
        (d.prop === 'transform' && /\b(translate|translate[XYZ3]|translate3d|scale|scale[XYZ3]|scale3d|matrix|matrix3d|perspective)\s*\(/i.test(cleanVal)) ||
        ((d.prop === 'translate' || d.prop === 'scale') && cleanVal !== 'none') ||
        MOTION_DISPLACE.test(d.prop) && d.prop !== 'transform' && d.prop !== 'rotate';
      if (displace && !kfReported.has(kf.text)) {
        kfReported.add(kf.text);
        c.add('WEB-MOTION', 'error', kf.offset, `${kf.text}:displace`, `${kf.text} 含位移/缩放`);
      }
      continue;
    }
    if (d.prop === 'transition' || d.prop === 'transition-property' || d.prop === 'transition-duration') {
      const items = d.prop === 'transition' ? parseTransition(cleanVal)
        : d.prop === 'transition-property' ? splitTop(cleanVal, ',').map((p) => ({ prop: p.toLowerCase(), duration: 0 }))
          : splitTop(cleanVal, ',').map((p) => ({ prop: 'none', duration: timeMs(p) }));
      const maxMs = Math.max(0, ...items.map((it) => it.duration ?? 0));
      if (maxMs > 150) {
        c.add('WEB-MOTION', 'error', d.offset, `${sel}{${d.prop}:${maxMs}ms}`, `过渡时长 ${maxMs}ms > 150ms（${sel}）`);
      }
      const displace = [];
      const unsure = [];
      for (const it of items) {
        if (/^(transform|translate|scale|rotate)$/.test(it.prop)) {
          // 只有同类名上确有 translate/scale 时才算位移/缩放；仅旋转（如折叠箭头）或找不到时只告警
          const classes = (sel.match(/\.[\w-]+/g) || []).filter((k) => !k.startsWith('.ant-'));
          const related = ctx.transforms.filter((t) => classes.some((k) => new RegExp(`${k.replace(/[.$]/g, '\\$&')}(?![\\w-])`).test(t.sel)));
          if (it.prop === 'translate' || it.prop === 'scale' || related.some((t) => t.displace)) displace.push(it.prop);
          else unsure.push(it.prop);
        } else if (MOTION_DISPLACE.test(it.prop)) displace.push(it.prop);
        else if (!MOTION_OK.test(it.prop)) unsure.push(it.prop);
      }
      if (displace.length) {
        c.add('WEB-MOTION', 'error', d.offset, `${sel}{${d.prop}:displace:${displace.join(',')}}`, `过渡 ${displace.join('、')} 造成位移/缩放（${sel}）`);
      }
      if (unsure.length) {
        c.add('WEB-MOTION', 'warn', d.offset, `${sel}{${d.prop}:other:${unsure.join(',')}}`, `过渡 ${unsure.join('、')} 不在颜色/透明度/阴影之列（${sel}）`);
      }
    }
    if ((d.prop === 'animation' || d.prop === 'animation-name') && !/^none\b/i.test(cleanVal)) {
      if (!d.parents.some((q) => /prefers-reduced-motion\s*:\s*no-preference/.test(q.text))) {
        triggers.push({ offset: d.offset, what: `${d.prop}: ${d.value}` });
      }
      if (d.prop === 'animation') {
        const durs = splitTop(cleanVal, ',')
          .map((part) => splitTop(part, ' ').map(timeMs).find((t) => t !== null))
          .filter((t) => t != null);
        const maxMs = durs.length ? Math.max(...durs) : null;
        if (maxMs != null && maxMs > 150) {
          c.add('WEB-MOTION', 'warn', d.offset, `${sel}{animation:${maxMs}}`, `动画时长 ${maxMs}ms > 150ms（${sel}）`);
        }
      }
    }
    if (d.prop === 'animation-duration') {
      const durs = splitTop(cleanVal, ',').map(timeMs).filter((t) => t !== null);
      const maxMs = durs.length ? Math.max(...durs) : null;
      if (maxMs != null && maxMs > 150) {
        c.add('WEB-MOTION', 'warn', d.offset, `${sel}{animation-duration:${maxMs}}`, `动画时长 ${maxMs}ms > 150ms（${sel}）`);
      }
    }
  }
  return { triggers, reduce };
}

function analyzeFile(file, src, ctx) {
  const c = new Collector(file, src);
  const uses = [];
  const ext = path.extname(file);
  if (ext === '.vue') {
    const blocks = splitSfc(src);
    const masked = src.split('');
    const scriptRanges = [];
    let parsed = { elements: [], texts: [] };
    const cssParts = [];
    let scopedLines = 0;
    for (const b of blocks) {
      const body = src.slice(b.start, b.end);
      let m;
      if (b.type === 'script') {
        m = maskJs(body);
        scriptRanges.push([b.start, b.end]);
      } else if (b.type === 'style') {
        m = maskCss(body);
        cssParts.push({ css: m, base: b.start });
        if (/\bscoped\b/.test(b.attrs)) scopedLines += body.split('\n').filter((l) => l.trim()).length;
      } else {
        m = maskHtmlComments(body);
        parsed = parseTemplate(m, b.start);
      }
      for (let k = 0; k < m.length; k++) masked[b.start + k] = m[k];
    }
    // 模板外的 SFC 区段（如自定义块）不扫
    const maskedText = masked.join('');
    const hasOverlay = parsed.elements.some((e) => e.overlay);
    const tpl = checkTemplate(c, parsed);
    checkScriptText(c, maskedText, scriptRanges);
    collectI18nUses(c, maskedText, uses);
    let triggers = tpl.motionTriggers.slice();
    let reduce = false;
    for (const part of cssParts) {
      const r = checkCss(c, parseCss(part.css, part.base), { hasOverlay });
      triggers = triggers.concat(r.triggers);
      reduce = reduce || r.reduce;
    }
    if (isMotionScope(file) && triggers.length && !reduce && !ctx.globalReducedMotion) {
      c.add('WEB-REDUCED-MOTION', 'error', triggers[0].offset, `motion:${norm(triggers[0].what)}`, `含动画（${norm(triggers[0].what).slice(0, 60)}）但未处理 prefers-reduced-motion`);
    }
    if (isDsView(file) && scopedLines > 0) c.counts.push({ rule: 'WEB-SCOPED-STYLE', file, count: scopedLines });
  } else if (ext === '.css') {
    const r = checkCss(c, parseCss(maskCss(src), 0), { hasOverlay: false });
    if (isMotionScope(file) && r.triggers.length && !r.reduce && !ctx.globalReducedMotion) {
      c.add('WEB-REDUCED-MOTION', 'error', r.triggers[0].offset, `motion:${norm(r.triggers[0].what)}`, '含动画但未处理 prefers-reduced-motion');
    }
  } else if (/\.(ts|tsx|js|mjs)$/.test(ext)) {
    const masked = maskJs(src);
    checkScriptText(c, masked, [[0, masked.length]]);
    collectI18nUses(c, masked, uses);
  }
  return { c, uses };
}

// ---------------------------------------------------------------- locales

function parseJsonLines(text) {
  const lineOf = lineIndex(text);
  const leaves = [];
  const objects = new Set();
  let i = 0;
  const ws = () => {
    while (i < text.length && /\s/.test(text[i])) i++;
  };
  const str = () => {
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    const raw = text.slice(i, j + 1);
    i = j + 1;
    return JSON.parse(raw);
  };
  const value = (p, keyOffset, record) => {
    ws();
    const c = text[i];
    if (c === '{') {
      i++;
      if (p.length) objects.add(p.join('.'));
      const obj = {};
      ws();
      if (text[i] === '}') {
        i++;
        return obj;
      }
      for (;;) {
        ws();
        const ko = i;
        if (text[i] !== '"') throw new Error(`第 ${lineOf(i)} 行应为键`);
        const k = str();
        ws();
        if (text[i] !== ':') throw new Error(`第 ${lineOf(i)} 行缺少冒号`);
        i++;
        obj[k] = value([...p, k], ko, record);
        ws();
        if (text[i] === ',') {
          i++;
          continue;
        }
        if (text[i] === '}') {
          i++;
          break;
        }
        throw new Error(`第 ${lineOf(i)} 行结构错误`);
      }
      return obj;
    }
    let v;
    if (c === '[') {
      i++;
      v = [];
      ws();
      if (text[i] === ']') i++;
      else {
        for (;;) {
          v.push(value([...p, String(v.length)], i, false));
          ws();
          if (text[i] === ',') {
            i++;
            continue;
          }
          if (text[i] === ']') {
            i++;
            break;
          }
          throw new Error(`第 ${lineOf(i)} 行数组错误`);
        }
      }
    } else if (c === '"') v = str();
    else {
      const m = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(text.slice(i, i + 40));
      if (!m) throw new Error(`第 ${lineOf(i)} 行无法解析`);
      i += m[0].length;
      v = JSON.parse(m[0]);
    }
    if (record) leaves.push({ path: p.join('.'), value: v, line: lineOf(keyOffset) });
    return v;
  };
  value([], 0, true);
  return { leaves, objects };
}

function placeholders(v) {
  if (typeof v !== 'string') return '';
  const set = new Set();
  for (const m of v.matchAll(/\{\s*([\w.]+)\s*\}/g)) set.add(m[1]);
  for (const m of v.matchAll(/@:([\w.-]+)/g)) set.add(`@:${m[1]}`);
  return [...set].sort().join(',');
}

function analyzeLocales(tree) {
  const collectors = [];
  const data = {}; // lang -> file -> parsed
  const keySets = {};
  for (const lang of LANGS) {
    data[lang] = {};
    keySets[lang] = new Set();
  }
  const namespaces = new Set();
  for (const [file, src] of tree) {
    let lang;
    let ns;
    let app = false;
    if (file.startsWith(APP_LANGS)) {
      const rest = file.slice(APP_LANGS.length).split('/');
      if (rest.length !== 2) continue;
      [lang, ns] = rest;
      app = true;
    } else if (file.startsWith(VBEN_LANGS)) {
      const rest = file.slice(VBEN_LANGS.length).split('/');
      if (rest.length !== 2) continue;
      [lang, ns] = rest;
    } else continue;
    if (!LANGS.includes(lang) || !ns.endsWith('.json')) continue;
    ns = ns.slice(0, -5);
    const c = new Collector(file, src);
    let parsed;
    try {
      parsed = parseJsonLines(src);
    } catch (e) {
      if (app) c.add('WEB-I18N-PARITY', 'error', 0, `invalid-json:${file}`, `JSON 无法解析：${e.message}`, { line: 1 });
      collectors.push(c);
      continue;
    }
    namespaces.add(ns);
    keySets[lang].add(ns);
    for (const o of parsed.objects) keySets[lang].add(`${ns}.${o}`);
    for (const l of parsed.leaves) keySets[lang].add(`${ns}.${l.path}`);
    if (app) {
      data[lang][`${ns}.json`] = { parsed, c, file };
      collectors.push(c);
    }
  }
  const allFiles = new Set(LANGS.flatMap((l) => Object.keys(data[l])));
  for (const name of allFiles) {
    const [za, en] = LANGS.map((l) => data[l][name]);
    for (const [here, there, lang, other] of [[za, en, 'zh-CN', 'en-US'], [en, za, 'en-US', 'zh-CN']]) {
      if (!here) continue;
      if (!there) {
        here.c.add('WEB-I18N-PARITY', 'error', 0, `missing-file:${name}`, `${other} 缺少同名文件 ${name}`, { line: 1 });
        continue;
      }
      const map = new Map(there.parsed.leaves.map((l) => [l.path, l]));
      for (const l of here.parsed.leaves) {
        const o = map.get(l.path);
        if (!o) {
          here.c.add('WEB-I18N-PARITY', 'error', 0, `missing:${other}:${l.path}`, `${other} 缺少键 ${l.path}`, { line: l.line });
        } else if (lang === 'zh-CN') {
          const ta = Array.isArray(l.value) ? 'array' : typeof l.value;
          const tb = Array.isArray(o.value) ? 'array' : typeof o.value;
          if (ta !== tb) {
            here.c.add('WEB-I18N-PARITY', 'error', 0, `type:${l.path}`, `键 ${l.path} 类型不一致（${ta} / ${tb}）`, { line: l.line });
          } else if (placeholders(l.value) !== placeholders(o.value)) {
            here.c.add('WEB-I18N-PARITY', 'error', 0, `ph:${l.path}:${placeholders(l.value)}|${placeholders(o.value)}`, `键 ${l.path} 插值不一致（zh {${placeholders(l.value)}} / en {${placeholders(o.value)}}）`, { line: l.line });
          }
        }
      }
    }
  }
  for (const lang of LANGS) {
    for (const [name, entry] of Object.entries(data[lang])) {
      const paths = new Map(entry.parsed.leaves.map((l) => [l.path, l]));
      for (const l of entry.parsed.leaves) {
        if (typeof l.value !== 'string') continue;
        const jm = JUDGE_RE.exec(l.value);
        if (jm) entry.c.add('WEB-JUDGE-CODES', 'error', 0, `locale:${l.path}:${jm[0]}`, `文案 ${l.path} 含机器码 ${jm[0]}`, { line: l.line });
        if (lang === 'zh-CN') {
          for (const m of l.value.matchAll(TERMS_RE)) {
            entry.c.add('WEB-TERMS', 'error', 0, `locale:${l.path}:${m[0]}`, `文案 ${l.path} 含「${m[0]}」`, { line: l.line });
          }
        }
        if (isEmptyPhrase(l.value)) {
          const ok = ['Hint', 'Desc', 'Description', 'Action', 'Actions'].some((sfx) => {
            const s = paths.get(`${l.path}${sfx}`);
            return s && typeof s.value === 'string' && s.value.trim() && !isEmptyPhrase(s.value);
          });
          if (!ok) entry.c.add('WEB-EMPTY-STATE', 'error', 0, `locale:${lang}:${l.path}`, `文案 ${l.path}=「${l.value}」缺少同名 ${l.path}Hint 说明下一步（${name}）`, { line: l.line });
        }
      }
    }
  }
  return { collectors, keySets, namespaces };
}

// ---------------------------------------------------------------- 服务端

function balancedArgs(text, openParen) {
  let depth = 0;
  for (let k = openParen; k < text.length; k++) {
    if (text[k] === '(') depth++;
    else if (text[k] === ')') {
      depth--;
      if (depth === 0) return text.slice(openParen + 1, k);
    }
  }
  return text.slice(openParen + 1);
}

function analyzeServerFile(file, src) {
  const c = new Collector(file, src);
  const masked = maskJs(src);
  const re = /\bpurchaseProject\s*\.\s*(findMany|findFirst|findUnique|findFirstOrThrow|findUniqueOrThrow|aggregate|groupBy)\s*\(/g;
  for (const m of masked.matchAll(re)) {
    const args = balancedArgs(masked, m.index + m[0].length - 1);
    const fm = /\b(products|participants)\b/.exec(args);
    if (fm) {
      c.add('SRV-PURCHASE-FIELDS', 'error', m.index, `${m[1]}:${fm[1]}`, `purchaseProject.${m[1]} 读取 ${fm[1]}`);
    } else if (!/\bselect\s*:/.test(args) && /^find/.test(m[1])) {
      c.add('SRV-PURCHASE-FIELDS', 'warn', m.index, `${m[1]}:no-select`, `purchaseProject.${m[1]} 未写 select，会隐式取回 products/participants`);
    }
  }
  for (const m of masked.matchAll(/\b(project|purchaseProject)\s*:\s*true\b/g)) {
    const ctxText = masked.slice(Math.max(0, m.index - 300), m.index);
    if (/purchase(Link|Event|QuoteVersion|Source)\s*\.\s*find/.test(ctxText) && /include\s*:/.test(ctxText)) {
      c.add('SRV-PURCHASE-FIELDS', 'warn', m.index, `include:${m[1]}`, `include ${m[1]}: true 会取回 products/participants`);
    }
  }
  for (const m of masked.matchAll(/`[^`]*`/g)) {
    if (/purchase_project/i.test(m[0])) {
      const fm = /\b(products|participants)\b/.exec(m[0]);
      if (fm) c.add('SRV-PURCHASE-FIELDS', 'error', m.index + fm.index, `sql:${fm[1]}`, `原生 SQL 读取 purchase_project.${fm[1]}`);
    }
  }
  return c;
}

function analyzeMigration(file, src) {
  const c = new Collector(file, src);
  const out = src.split('');
  for (const m of src.matchAll(/--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g)) blank(out, m.index, m.index + m[0].length);
  const masked = out.join('');
  let start = 0;
  for (const stmt of masked.split(';')) {
    const off = start;
    start += stmt.length + 1;
    if (!/purchase_\w*/i.test(stmt)) continue;
    const lead = off + (stmt.length - stmt.trimStart().length);
    const s = norm(stmt);
    const tm = /^ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?((?:"?\w+"?\s*\.\s*)?"?\w+"?)\s+([\s\S]*)$/i.exec(s);
    if (/^DROP\s+TABLE\b/i.test(s) && /purchase_/i.test(s)) {
      c.add('SRV-PURCHASE-DROP', 'error', lead, s, `删除采购表：${s.slice(0, 100)}`);
    } else if (tm && /purchase_/i.test(tm[1])) {
      for (const clause of splitTop(tm[2], ',')) {
        if (/^DROP\s+(?!CONSTRAINT\b|DEFAULT\b|NOT\s+NULL\b|IDENTITY\b|EXPRESSION\b)/i.test(clause)) {
          c.add('SRV-PURCHASE-DROP', 'error', lead, `${tm[1]} ${clause}`, `删除采购列：${tm[1]} ${clause}`);
        } else if (/^DROP\s+CONSTRAINT\b/i.test(clause)) {
          c.add('SRV-PURCHASE-DROP', 'warn', lead, `${tm[1]} ${clause}`, `删除采购表约束（重建/NOT VALID 流程可忽略）：${tm[1]} ${clause}`);
        }
      }
    } else if (/^(DROP\s+(TRIGGER|INDEX|FUNCTION|VIEW)|TRUNCATE|DELETE\s+FROM)\b/i.test(s)) {
      c.add('SRV-PURCHASE-DROP', 'warn', lead, s, `涉及采购对象的删除类语句：${s.slice(0, 100)}`);
    }
  }
  return c;
}

// ---------------------------------------------------------------- 汇总

function analyzeTree(tree, baseNames) {
  const collectors = [];
  const uses = [];
  const globalReducedMotion = [...tree].some(([f, s]) => {
    if (!f.startsWith(`${WEB}styles/`) || !f.endsWith('.css')) return false;
    const { decls } = parseCss(maskCss(s), 0);
    return decls.some(
      (d) =>
        inReducedMotion(d.parents) &&
        /(?:^|[\s,>+~])\*($|[\s,:>+~])/.test(selectorOf(d.parents)) &&
        disablesAnimationDecl(d),
    );
  });
  const ctx = { globalReducedMotion };
  for (const [file, src] of tree) {
    if (isWeb(file) && !file.startsWith(APP_LANGS) && /\.(vue|ts|tsx|js|mjs|css)$/.test(file) && !isDeclaration(file)) {
      const r = analyzeFile(file, src, ctx);
      collectors.push(r.c);
      uses.push(...r.uses);
    } else if (/^apps\/server\/src\/(outreach|channels)\/.*\.ts$/.test(file)) {
      collectors.push(analyzeServerFile(file, src));
    } else if (baseNames && file.startsWith('apps/server/prisma/migrations/') && file.endsWith('.sql') && !baseNames.has(file)) {
      collectors.push(analyzeMigration(file, src));
    }
  }
  const loc = analyzeLocales(tree);
  collectors.push(...loc.collectors);
  for (const u of uses) {
    if (u.key.startsWith('gainosNav.')) continue;
    const ns = u.key.split('.')[0];
    if (!loc.namespaces.has(ns)) continue;
    const missing = LANGS.filter((l) => !loc.keySets[l].has(u.key));
    if (missing.length) u.c.add('WEB-I18N-KEY', 'error', u.offset, u.key, `文案键 ${u.key} 在 ${missing.join('、')} 中不存在`);
  }
  return {
    findings: collectors.flatMap((c) => c.findings),
    suppressed: collectors.flatMap((c) => c.suppressed),
    counts: collectors.flatMap((c) => c.counts),
  };
}

// 只将原样改名的文件配对一次，避免在甲文件删一条就抵掉乙文件的同类新增。
function exactRenames(baseTree, curTree) {
  const removed = new Map();
  const scope = file => {
    const localeRoot = [APP_LANGS, VBEN_LANGS].find(root => file.startsWith(root));
    if (localeRoot) return path.dirname(file);
    return [
      path.extname(file), isWeb(file), isView(file), isDsView(file), isTenantUi(file), isMotionScope(file),
      isDeclaration(file), isClipboardHelper(file), isFeedbackHelper(file),
    ].join(':');
  };
  for (const [file, text] of baseTree) {
    if (curTree.has(file)) continue;
    if (!removed.has(text)) removed.set(text, new Map());
    const scopes = removed.get(text);
    const key = scope(file);
    if (!scopes.has(key)) scopes.set(key, []);
    scopes.get(key).push(file);
  }
  const renamed = new Map();
  for (const [file, text] of curTree) {
    if (baseTree.has(file)) continue;
    const from = removed.get(text)?.get(scope(file))?.pop();
    if (from) renamed.set(from, file);
  }
  return renamed;
}

function compare(baseRes, curRes, ctx) {
  const gkey = (f) => `${f.rule}\u0000${f.severity}\u0000${f.key}`;
  const fkey = (f) => `${gkey(f)}\u0000${f.file}`;
  const tally = (list, keyFn) => {
    const m = new Map();
    for (const f of list) m.set(keyFn(f), (m.get(keyFn(f)) || 0) + 1);
    return m;
  };
  const baseF = tally(baseRes.findings, f =>
    fkey({ ...f, file: ctx.renamed.get(f.file) ?? f.file }));
  const groups = new Map();
  for (const f of curRes.findings) {
    const k = fkey(f);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  const fresh = [];
  const addedCache = new Map();
  for (const [k, list] of groups) {
    const f0 = list[0];
    const n = list.length - (baseF.get(k) || 0);
    if (n <= 0) continue;
    if (!addedCache.has(f0.file)) addedCache.set(f0.file, ctx.addedLines(f0.file));
    const added = addedCache.get(f0.file);
    const ranked = list
      .map((f) => ({ f, isAdded: added === null || added.has(f.line) }))
      .sort((a, b) => Number(b.isAdded) - Number(a.isAdded) || a.f.line - b.f.line);
    for (let i = 0; i < n; i++) {
      fresh.push({ ...ranked[i].f, baseInFile: baseF.get(k) || 0, onChangedLine: ranked[i].isAdded });
    }
  }
  const baseCounts = new Map(baseRes.counts.map((x) => [`${x.rule}\u0000${ctx.renamed.get(x.file) ?? x.file}`, x.count]));
  for (const x of curRes.counts) {
    const before = baseCounts.get(`${x.rule}\u0000${x.file}`) || 0;
    if (x.count > before) {
      fresh.push({
        rule: x.rule, severity: 'warn', file: x.file, line: 1, key: 'count',
        msg: `<style scoped> 非空行 ${before} → ${x.count}（+${x.count - before}）`, baseInFile: before, onChangedLine: true,
      });
    }
  }
  return fresh.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1) || a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file) || a.line - b.line);
}

function summarize(baseRes, curRes) {
  const rows = {};
  const bump = (list, side) => {
    for (const f of list) {
      const r = (rows[f.rule] ??= { error: [0, 0], warn: [0, 0] });
      r[f.severity][side]++;
    }
  };
  bump(baseRes.findings, 0);
  bump(curRes.findings, 1);
  for (const [side, res] of [[0, baseRes], [1, curRes]]) {
    for (const x of res.counts) {
      const r = (rows[x.rule] ??= { error: [0, 0], warn: [0, 0] });
      r.warn[side] += x.count;
    }
  }
  return rows;
}

function printRules() {
  const lines = ['规则ID | 出处 | 文档 | 扫描范围'];
  for (const [id, r] of Object.entries(RULES)) lines.push(`${id} | ${r.ids} | ${r.doc} | ${r.scope}`);
  return lines.join('\n');
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const usage = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*\n?/, '').replace(/^ \* ?/gm, '');
  if (opts.help) {
    process.stdout.write(`${usage}\n`);
    return 0;
  }
  if (opts.rules) {
    process.stdout.write(`${printRules()}\n`);
    return 0;
  }
  if (!opts.base) fail('缺少 --base <基线SHA>');
  const root = path.resolve(opts.root || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));
  let baseSha;
  try {
    baseSha = git(root, ['rev-parse', '--verify', '--quiet', `${opts.base}^{commit}`]).toString().trim();
  } catch {
    fail(`基线 ${opts.base} 在 ${root} 中不存在；CI 浅克隆需 fetch-depth: 0 或先 git fetch 该提交`);
  }
  const visual =
    opts.visual ||
    (opts.prTitle && /^style\(web\)/i.test(opts.prTitle.trim())) ||
    (opts.prLabels && opts.prLabels.split(',').map((s) => s.trim().toLowerCase()).some((l) => l === 'ui' || l === 'visual'));

  let baseTree;
  let curTree;
  try {
    baseTree = readBaseTree(root, baseSha);
    curTree = readWorkTree(root);
  } catch (e) {
    fail(e.message);
  }
  const baseNames = new Set(baseTree.keys());
  const baseRes = analyzeTree(baseTree, null);
  const curRes = analyzeTree(curTree, baseNames);
  const fresh = compare(baseRes, curRes, {
    renamed: exactRenames(baseTree, curTree),
    addedLines: (file) => addedLines(root, baseSha, file, baseNames.has(file)),
  });
  if (visual) {
    for (const f of changedFiles(root, baseSha)) {
      if (PROTECTED.some((re) => re.test(f))) {
        fresh.unshift({ rule: 'WEB-PROTECTED-PATHS', severity: 'error', file: f, line: 1, key: f, msg: '视觉改造 PR 改动了受保护路径', baseInFile: 0, onChangedLine: true });
      }
    }
  }
  const errors = fresh.filter((f) => f.severity === 'error');
  const warns = fresh.filter((f) => f.severity === 'warn');
  const rows = summarize(baseRes, curRes);
  const out = [];
  out.push(`界面约定增量检查  基线 ${baseSha.slice(0, 12)}  对比 工作树  根 ${root}${visual ? '  [视觉改造模式]' : ''}`);
  out.push(`新增错误 ${errors.length}，新增告警 ${warns.length}，豁免 ${curRes.suppressed.length}`);
  const fmt = (f) => {
    const r = RULES[f.rule];
    const tail = f.baseInFile ? `（本文件同类基线已有 ${f.baseInFile} 处）` : '';
    return `  ${f.file}:${f.line}  [${f.rule}] ${f.msg}${tail}\n      → ${r.hint}`;
  };
  if (errors.length) out.push('', '新增错误：', ...errors.map(fmt));
  if (warns.length) out.push('', '新增告警（视觉判断或可能误报，人工确认）：', ...warns.map(fmt));
  if (curRes.suppressed.length) {
    out.push('', '已豁免（gs-allow）：', ...curRes.suppressed.map((f) => `  ${f.file}:${f.line}  [${f.rule}] ${f.msg}`));
  }
  out.push('', '基线统计（错误 基线→当前 | 告警 基线→当前）：');
  for (const id of Object.keys(RULES)) {
    const r = rows[id];
    if (!r) continue;
    out.push(`  ${id.padEnd(24)} 错误 ${r.error[0]}→${r.error[1]}  告警 ${r.warn[0]}→${r.warn[1]}  (${RULES[id].ids})`);
  }
  out.push('', '未覆盖的规则见 --rules；视觉层级、文案好坏、真实交互仍需人工与浏览器验收。');
  if (opts.list) {
    out.push('', '当前全部违例：');
    for (const f of curRes.findings.slice().sort((a, b) => a.rule.localeCompare(b.rule) || a.file.localeCompare(b.file) || a.line - b.line)) {
      out.push(`  [${f.severity}] ${f.rule} ${f.file}:${f.line} ${f.msg}`);
    }
    for (const x of curRes.counts) out.push(`  [count] ${x.rule} ${x.file} ${x.count}`);
  }
  process.stdout.write(`${out.join('\n')}\n`);
  if (opts.json) {
    fs.writeFileSync(
      path.resolve(opts.json),
      JSON.stringify({ base: baseSha, root, visual: Boolean(visual), fresh, suppressed: curRes.suppressed, summary: rows, current: opts.list ? curRes : undefined }, null, 2),
    );
  }
  return errors.length || (opts.strict && warns.length) ? 1 : 0;
}

process.exitCode = main();
