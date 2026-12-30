// 触达（outreach）静态契约检查。仓根运行：node scripts/check-outreach-contracts.mjs
// 只把源码当数据读取（TypeScript AST / 文本），不导入应用、不连任何服务。
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';

const root = process.cwd().endsWith('/scripts') ? join(process.cwd(), '..') : process.cwd();
const args = process.argv.slice(2);
const next = args[0] === '--target' && args[1] === 'web-next';
if (args.length && !(args.length === 2 && args[0] === '--target' && ['web', 'web-next'].includes(args[1]))) {
  throw new Error('Usage: --target web|web-next');
}
const server = file => join(root, 'apps/server/src', file);
const read = file => readFileSync(file, 'utf8');
const failures = [];
function check(ok, message) {
  if (!ok) failures.push(message);
}

function parse(file) {
  const source = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error(file + ': parse failed');
  return source;
}

function decoratorCalls(node) {
  return (ts.getDecorators?.(node) ?? []).map(decorator => decorator.expression).filter(ts.isCallExpression);
}

function decoratorNamed(node, name) {
  return decoratorCalls(node).filter(call => ts.isIdentifier(call.expression) && call.expression.text === name);
}

function argTexts(call) {
  return call.arguments.map(arg => arg.getText());
}

function classNamed(source, name) {
  const found = source.statements.find(statement => ts.isClassDeclaration(statement) && statement.name?.text === name);
  if (!found) throw new Error(`${source.fileName}: 缺少 class ${name}`);
  return found;
}

function methodNamed(klass, name) {
  const found = klass.members.find(member => ts.isMethodDeclaration(member) && member.name.getText() === name);
  if (!found?.body) throw new Error(`${klass.name?.text}.${name} 不存在`);
  return found;
}

function routeOf(method) {
  for (const verb of ['Get', 'Post', 'Patch', 'Put', 'Delete']) {
    const [call] = decoratorNamed(method, verb);
    if (call) return `${verb.toUpperCase()} ${argTexts(call)[0]?.replace(/['"`]/g, '') ?? ''}`.trim();
  }
  return null;
}

function stripComments(text) {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1').replace(/<!--[\s\S]*?-->/g, '');
}

// ---------- 1. 邮件接口守卫清单（S-160：发送与营销依据要求 Admin；草稿写入由服务层 assertDraftWritable 控制）
{
  const source = parse(server('outreach/outreach-emails.controller.ts'));
  const controller = classNamed(source, 'OutreachEmailsController');
  const classGuards = decoratorNamed(controller, 'UseGuards').flatMap(argTexts);
  check(classGuards.includes('TenantGuard'), 'OutreachEmailsController 须在类级挂 TenantGuard');
  const expected = {
    'GET': { admin: false },
    'POST': { admin: false },
    'PATCH :draftId': { admin: false },
    'DELETE :draftId': { admin: false },
    'POST preflight': { admin: false },
    'POST send': { admin: true },
    'POST :draftId/marketing-evidence': { admin: true },
    'POST submit': { admin: false },
  };
  const seen = new Set();
  for (const member of controller.members.filter(ts.isMethodDeclaration)) {
    const route = routeOf(member);
    if (!route) continue;
    seen.add(route);
    const admin = decoratorNamed(member, 'UseGuards').flatMap(argTexts).includes('AdminGuard');
    check(route in expected, `未登记的邮件路由 ${route}：请同步守卫清单与权限说明`);
    if (route in expected) {
      check(admin === expected[route].admin,
        `${route} ${expected[route].admin ? '必须' : '不应'}挂 AdminGuard（当前 ${admin ? '有' : '无'}）`);
    }
  }
  for (const route of Object.keys(expected)) check(seen.has(route), `缺少邮件路由 ${route}`);
}

// ---------- 2. 草稿写方法必经 assertDraftWritable；建稿按角色设可见性；幂等键限本人；幂等权限位按角色/绑定
{
  const emails = classNamed(parse(server('outreach/outreach-emails.service.ts')), 'OutreachEmailsService');
  const batches = classNamed(parse(server('outreach/outreach-batch.service.ts')), 'OutreachBatchService');
  const body = (klass, name) => methodNamed(klass, name).body.getText();
  const sends = classNamed(parse(server('outreach/outreach-send.service.ts')), 'OutreachSendService');
  const list = stripComments(body(emails, 'listEmails'));
  check(/isEditableDraft = effectiveBatchStatus === 'DRAFT' && draft.status === 'DRAFT'/.test(list) &&
    /canSelectForSubmit =\s*isEditableDraft &&\s*isBound &&\s*canWriteThisDraft &&\s*\(enterpriseApprovalRequired \|\| tenant.role === 'member'\)/.test(list),
    '提审须同时核对父子状态、来源与写权，普通成员始终可提审本人已绑定私稿');
  const selection = stripComments(body(emails, 'sendEmails'));
  check(/manualSingle:\s*uniqueIds\.length === 1/.test(body(emails, 'preflightEmails')) &&
    /const isManualSingle = uniqueIds\.length === 1;/.test(selection) &&
    (selection.match(/manualSingle:\s*isManualSingle\b/g) ?? []).length >= 2,
    '预检与执行须根据去重后的原选择判定人工单封');
  const execution = stripComments(body(sends, 'doSendBatch'));
  check(/effectiveManualSingle =\s*!claims\?\.length &&\s*\(manualSingle === true/.test(execution) &&
    execution.includes('approval.contentHash !== batch.contentHash') &&
    execution.includes('ignoreExpiry: effectiveManualSingle') &&
    body(sends, 'prepareDispatch').includes('ignoreExpiry: followup.manualSingle === true'),
    '人工单封时效例外必须排除后台任务，仍须校验批准内容');
  const controls = classNamed(parse(server('outreach/outreach-send-controls.ts')), 'OutreachSendControls');
  const caps = stripComments(body(controls, 'checkDraft'));
  check(/if \(!manualSingle\)\s*\{[\s\S]*dailyCap[\s\S]*weeklyCap[\s\S]*input.overrideSendWindow !== true/.test(caps) &&
    caps.includes('if (!manualSingle && domain &&') && caps.includes('if (input.isCatchAll)'),
    '强发只覆盖窗口，人工单封豁免常规限额并保留全收域控量');
  for (const name of ['submitBatch', 'quickConfirmBatch']) {
    const source = body(batches, name);
    check(/assertDraftPoolWritable[\s\S]*outreachBatch\.findFirst[\s\S]*for \(const draft of draftPool\) this\.assertDraftWritable[\s\S]*decryptDraft/.test(source),
      name + ' 须在取正文前检查整个草稿池，解密前逐条复核');
  }
  for (const [klass, name] of [[batches, 'getBatch'], [batches, 'requireRetryableSend'], [sends, 'preflightBatch'], [sends, 'assembleAuditPackageTx']]) {
    check(body(klass, name).includes('visibleBatch(tenant)'), name + ' 须校验整批可见性');
  }
  for (const name of ['submitBatch', 'quickConfirmBatch']) {
    check(body(batches, name).includes('separatePrivateDrafts('), name + ' 须分离未选私稿及事件');
  }
  check(body(batches, 'requireDraftableBatchTx').includes('visibleBatch(tenant)') &&
    body(batches, 'addDraft').includes('requireDraftableBatchTx('), '追加草稿须核验整批可见性');
  const access = read(server('outreach/outreach-draft-access.ts'));
  check(/drafts:\s*\{ some: \{\}/.test(access) && /OR:.*nonempty, \{ createdBy: tenant\.userId \}/.test(access),
    '空批次只能由创建人查看');
  for (const [klass, name] of [[batches, 'getBatch'], [sends, 'assembleAuditPackageTx']]) {
    check(body(klass, name).includes('visibleDraftEvents('), name + ' 须过滤已移除草稿的来源和附件');
  }
  check(/lockOutreachBatch[\s\S]*visibility: \{ not: visibility \}[\s\S]*if \(incompatible\)[\s\S]*outreachDraft\.create/.test(body(batches, 'addDraft')),
    '批次锁内禁止追加可见范围不同的草稿');
  const cleanup = body(batches, 'deleteDraftInTx');
  check(body(batches, 'removeDraft').includes('deleteDraftInTx(') && body(emails, 'deleteEmail').includes('deleteDraftInTx(') &&
    body(batches, 'separatePrivateDrafts').includes("mode: 'private_remainder'") && cleanup.includes("mode === 'private_remainder'") &&
    ['drafts', 'approvals', 'sends', 'auditPackages'].every(key => cleanup.includes(key + ': { none: {} }')),
    '两个删除入口须共享空容器检查，保留有审批、投递、审计包或剩余草稿的批次');
  check(body(emails, 'listEmails').includes("where: { visibility: 'workspace', status: 'PENDING_APPROVAL' }"),
    '待审预览仅可读取已公开的待审版本');
  check(/assertDraftWritable[\s\S]*status: 'APPROVED',\s*visibility: 'workspace'[\s\S]*issueInTx/.test(
    body(emails, 'prepareAndConfirmDraftsAtomically')), '一键发送须在事务内复核权限、公开所选版本并签发授权');
  check(body(sends, 'preflightDraftSelection').includes('visibleDraft(tenant)'), '按草稿预检须限制可见范围');
  for (const name of ['runSendBatch', 'doSendBatch']) {
    check(body(sends, name).includes('dispatchableBatchScope'), name + ' 须限制发送范围');
  }
  check(/currentDraft = await tx\.outreachDraft\.findFirst\(\{\s*where: [^}]*visibility: 'workspace'/.test(body(sends, 'prepareDispatch')),
    '投递前须在锁内复核草稿已经公开');
  check(/assertDraftWritable\(/.test(body(batches, 'updateDraft')), 'OutreachBatchService.updateDraft 须调用 assertDraftWritable');
  check(/this\.batches\.updateDraft\(/.test(body(emails, 'updateEmail')), 'updateEmail 须委托 batches.updateDraft');
  check(/assertDraftWritable\(/.test(body(emails, 'deleteEmail')), 'deleteEmail 须调用 assertDraftWritable');
  check(/assertDraftWritable\(/.test(body(emails, 'submitEmails')), 'submitEmails 须调用 assertDraftWritable');
  const create = body(emails, 'createEmail');
  check(/visibility\s*=\s*tenant\.role\s*===\s*'member'\s*\?\s*'private'\s*:\s*'workspace'/.test(create),
    'createEmail 须按角色设定 visibility（member→private）');
  const lookupStart = create.indexOf('outreachBatchEvent.findFirst(');
  const lookup = lookupStart >= 0 ? create.slice(lookupStart, create.indexOf('select:', lookupStart)) : '';
  check(/clientRequestId/.test(lookup) && /actor:\s*tenant\.userId/.test(lookup),
    'createEmail 幂等查询须限定 actor=tenant.userId');
  const hit = create.slice(create.indexOf('idempotentHit: true'), create.indexOf('idempotentHit: false'));
  check(/tenant\.role\s*===\s*'admin'/.test(hit) && /isBound/.test(hit) && /canWriteThisDraft/.test(hit),
    'createEmail 幂等命中分支须按 tenant.role / isBound / 写权限计算权限位');
  check(!/canSelectForSend:\s*!this\.config\.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED\s*,/.test(hit),
    'createEmail 幂等命中分支不得只按审批开关硬编码 canSelectForSend');
  for (const name of ['sendEmails', 'submitEmails']) {
    check(/conflict\('FOLLOWUP_SOURCE_REQUIRED'/.test(body(emails, name)),
      `${name} 须对未绑定草稿抛 409 FOLLOWUP_SOURCE_REQUIRED`);
  }
}

// ---------- 3. 安全默认值：发送总开关默认关、影子默认开、SMTP 出口默认仅回环、DKIM 默认必配
{
  const config = read(server('config/configuration.ts'));
  check(/OUTREACH_SEND_ENABLED:\s*z\.string\(\)\.default\('false'\)\.transform\(\(v\)\s*=>\s*v\s*===\s*'true'\)/.test(config),
    'OUTREACH_SEND_ENABLED 须默认 false 且仅显式 true 开启');
  check(/CAMPAIGN_EXECUTION_SHADOW:\s*z\.string\(\)\.default\('true'\)\.transform\(\(v\)\s*=>\s*v\s*!==\s*'false'\)/.test(config),
    'CAMPAIGN_EXECUTION_SHADOW 须默认开启且仅显式 false 关闭');
  check(/OUTREACH_SMTP_ALLOWED_HOSTS:\s*z\s*\.string\(\)\s*\.default\('127\.0\.0\.1,localhost,::1'\)/.test(config),
    'OUTREACH_SMTP_ALLOWED_HOSTS 默认值须仅为回环');
  check(/OUTREACH_DKIM_REQUIRED:\s*z\s*\.string\(\)\s*\.default\('true'\)/.test(config), 'OUTREACH_DKIM_REQUIRED 须默认 true');
}

// ---------- 4. DKIM 私钥文件权限、DNS 检查 CLI 传 selector、暖场严格判定
{
  const smtp = read(server('outreach/outreach-smtp.transport.ts'));
  check(/\(stat\.mode\s*&\s*0o077\)\s*!==\s*0/.test(smtp) && /readDkimPrivateKeyFile\(config\.OUTREACH_DKIM_PRIVATE_KEY_PATH\)/.test(smtp),
    'DKIM 私钥文件须校验 group/other 无权限（0600）');
  const dns = read(server('scripts/outreach-domain-dns-check.ts'));
  check(/inspectSenderDomain\([^)]*options\)/.test(dns) && /OUTREACH_DKIM_SELECTOR/.test(dns) && /--dkim-selector/.test(dns),
    'outreach-domain-dns-check 须接收 --dkim-selector / OUTREACH_DKIM_SELECTOR 并传给 inspectSenderDomain');
  const warmup = read(server('outreach/outreach-warmup.service.ts'));
  check(/inboxOk\s*===\s*true/.test(warmup) && /spamOk\s*===\s*true/.test(warmup) && !/!==\s*false/.test(warmup),
    '暖场清单 checks.ok 须要求 inboxOk/spamOk 严格为 true');
}

// ---------- 5. 前端交接：internalDraft 回传、TTL 与文档一致；档案包「打开邮箱」不唤起 mailto、不写 T0 留痕
{
  const handoffPath = join(root, next ? 'apps/web-next/src/domains/outreach/compose-handoff.ts' : 'apps/web/src/views/leads/draft-handoff.ts');
  const handoff = read(handoffPath);
  const handoffAst = parse(handoffPath);
  const consumeFn = handoffAst.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'consumeOutreachComposeHandoff');
  check(Boolean(consumeFn?.body), '缺少 consumeOutreachComposeHandoff');
  const consume = consumeFn?.body?.getText(handoffAst) ?? '';
  check(/internalDraft/.test(consume), 'consumeOutreachComposeHandoff 须回传 internalDraft');
  if (next) {
    const consumeClean = stripComments(consume);
    // Verify identity disjunction AST (each mismatch must independently reject via ||, never &&)
    // AND execute saveOutreachComposeHandoff/consumeOutreachComposeHandoff in isolation.
    const collectOrDisjuncts = (expr, out = []) => {
      if (ts.isParenthesizedExpression(expr)) return collectOrDisjuncts(expr.expression, out);
      if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
        collectOrDisjuncts(expr.left, out);
        collectOrDisjuncts(expr.right, out);
      } else {
        out.push(expr.getText(handoffAst).replace(/\s+/g, ''));
      }
      return out;
    };
    let hasStrictOrGuard = false;
    if (consumeFn?.body) {
      (function walkIfs(node) {
        if (ts.isIfStatement(node) && node.thenStatement.getText(handoffAst).includes('return null')) {
          const parts = collectOrDisjuncts(node.expression);
          if (parts.includes('data.workspaceId!==expected.workspaceId') &&
              parts.includes('data.userId!==expected.userId') &&
              parts.includes('data.leadId!==expected.leadId') &&
              parts.includes('age>COMPOSE_TTL_MS')) {
            hasStrictOrGuard = true;
          }
        }
        ts.forEachChild(node, walkIfs);
      })(consumeFn.body);
    }
    let runtimeIdentityOk = false;
    try {
      const stripped = handoff
        .replace(/^import\s+\{[^}]*\}\s+from\s+['"]@\/utils\/id['"];?\s*$/m, '')
        .replace(/^export\s+\{[^}]*\}\s+from\s+['"][^'"]+['"];?\s*$/m, '');
      const transpiled = ts.transpileModule(stripped, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
      }).outputText;
      const store = new Map();
      const fakeStorage = {
        getItem: k => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => { store.set(k, String(v)); },
        removeItem: k => { store.delete(k); },
      };
      let seq = 0;
      const createUuidV4 = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, '0')}`;
      const mod = { exports: {} };
      new Function('exports', 'module', 'sessionStorage', 'createUuidV4', transpiled)(mod.exports, mod, fakeStorage, createUuidV4);
      const { saveOutreachComposeHandoff: save, consumeOutreachComposeHandoff: consumeFnRt, COMPOSE_TTL_MS: ttlMs } = mod.exports;
      const base = { workspaceId: 'ws-1', userId: 'user-1', leadId: 'lead-a', subject: 'S', body: 'B', internalDraft: true };
      const tOk = save(base);
      const gotOk = consumeFnRt(tOk, { workspaceId: 'ws-1', userId: 'user-1', leadId: 'lead-a' });
      const gotReplay = consumeFnRt(tOk, { workspaceId: 'ws-1', userId: 'user-1', leadId: 'lead-a' });
      const tLead = save(base);
      const gotWrongLead = consumeFnRt(tLead, { workspaceId: 'ws-1', userId: 'user-1', leadId: 'lead-b' });
      const tUser = save(base);
      const gotWrongUser = consumeFnRt(tUser, { workspaceId: 'ws-1', userId: 'user-2', leadId: 'lead-a' });
      const tWs = save(base);
      const gotWrongWs = consumeFnRt(tWs, { workspaceId: 'ws-2', userId: 'user-1', leadId: 'lead-a' });
      const tExp = save(base);
      const expKey = [...store.keys()].find(k => k.endsWith(tExp));
      const parsedExp = JSON.parse(store.get(expKey));
      store.set(expKey, JSON.stringify({ ...parsedExp, createdAt: Date.now() - ttlMs - 1000 }));
      const gotExpired = consumeFnRt(tExp, { workspaceId: 'ws-1', userId: 'user-1', leadId: 'lead-a' });
      runtimeIdentityOk =
        Boolean(gotOk) && gotOk.internalDraft === true && gotOk.leadId === 'lead-a' &&
        gotReplay === null && gotWrongLead === null && gotWrongUser === null && gotWrongWs === null && gotExpired === null;
    } catch {
      runtimeIdentityOk = false;
    }
    check(
      consumeClean.includes('sessionStorage.removeItem(key)') &&
      hasStrictOrGuard &&
      runtimeIdentityOk &&
      consumeClean.includes("typeof data.internalDraft !== 'boolean'"),
      'consumeOutreachComposeHandoff 须以独立 || 校验 workspaceId/userId/leadId 一致性、单次消费与时效（禁止 && 组合漏检）',
    );
  }
  const ttl = /COMPOSE_TTL_MS\s*=\s*(\d+)\s*\*\s*60_000/.exec(handoff);
  check(Boolean(ttl), '未找到 COMPOSE_TTL_MS 定义');
  if (ttl) {
    const minutes = Number(ttl[1]);
    for (const doc of ['docs/technical/outreach-email-queue-redesign.md', 'docs/product/outreach-email-queue-redesign.md']) {
      const text = read(join(root, doc));
      const stale = [...text.matchAll(/(\d+)\s*分钟/g)].filter(m => /交接|预填|时效|sessionStorage|TTL|有效期|compose/i.test(text.slice(Math.max(0, m.index - 80), m.index + 40)))
        .filter(m => Number(m[1]) !== minutes);
      check(!stale.length, `${doc} 交接时效须与 COMPOSE_TTL_MS=${minutes} 分钟一致（发现 ${stale.map(m => m[0]).join(', ')}）`);
    }
  }
  const panel = read(join(root, next ? 'apps/web-next/src/views/customers/CustomerDetailView.vue' : 'apps/web/src/views/leads/T0OutreachPanel.vue'));
  const code = stripComments(panel);
  check(!/mailto:/.test(code), 'T0OutreachPanel.vue 不得出现 mailto: 协议唤起');
  const start = code.indexOf('function openEmailOutreach');
  check(start >= 0, '缺少 openEmailOutreach');
  if (start >= 0) {
    let depth = 0;
    let end = code.indexOf('{', start);
    for (let index = end; index < code.length; index += 1) {
      if (code[index] === '{') depth += 1;
      if (code[index] === '}' && --depth === 0) { end = index; break; }
    }
    const fn = code.slice(start, end + 1);
    check(!/saveTouch|window\.open|location\.href/.test(fn), 'openEmailOutreach 不得写 T0 留痕或唤起外部客户端');
    if (next) {
      const composeHelper = stripComments(read(join(root, 'apps/web-next/src/domains/outreach/lead-compose.ts')));
      check(!/mailto:|saveTouch|window\.open|location\.href/.test(composeHelper), 'lead-compose.ts 不得写 T0 留痕或唤起外部客户端');
      check(
        /buildLeadEmailComposeRoute\(/.test(fn) &&
        /router\.push\(destination\)/.test(fn) &&
        /saveOutreachComposeHandoff\(/.test(composeHelper) &&
        /path:\s*ROUTES\.INBOX/.test(composeHelper),
        'openEmailOutreach 须经 sessionStorage 交接后站内跳转',
      );
    } else {
      check(/saveOutreachComposeHandoff\(/.test(fn) && /outreachRoute\(/.test(fn), 'openEmailOutreach 须经 sessionStorage 交接后站内跳转');
    }
  }
}

// Draft changes and final dispatch both validate the envelope, including existing rows.
{
  const draft = stripComments(read(server('outreach/outreach-batch.service.ts')));
  const send = classNamed(parse(server('outreach/outreach-send.service.ts')), 'OutreachSendService');
  const dispatch = stripComments(methodNamed(send, 'prepareDispatch').body.getText());
  check(/!validOutreachSubject\(input\.subject\)/.test(draft) &&
    /!validOutreachSubject\(currentDraft\.subject\)/.test(dispatch), '主题须在草稿规范化与锁内准发两处复核');
  check(/currentMarketingEvidence\(tx, workspaceId, draft/.test(dispatch) &&
    /plan\.marketingEvidence !== marketingEvidence/.test(dispatch), '营销依据必须在准发前重查，不能仅依靠客户端或预检');
  const ui = stripComments(read(join(root, next ? 'apps/web-next/src/views/inbox/InboxEmailPane.vue' : 'apps/web/src/views/outreach/index.vue')));
  if (next) {
    const domain = stripComments(read(join(root, 'apps/web-next/src/domains/outreach/compose-handoff.ts')));
    check(/consumeOutreachComposeHandoff\(\s*token\s*,\s*\{[^}]*\bworkspaceId\b[^}]*\buserId\b[^}]*\bleadId\b/.test(ui) &&
      domain.includes('internalDraft: data.internalDraft') &&
      domain.includes('sessionStorage.removeItem(key)') && domain.includes('age > COMPOSE_TTL_MS') &&
      domain.includes('data.workspaceId !== expected.workspaceId') && domain.includes('data.userId !== expected.userId') &&
      domain.includes('data.leadId !== expected.leadId') &&
      !/mailto:|window\.open|saveTouch/.test(ui + domain), '交接须单次消费、限时且隔离工作空间/用户/线索身份');
    check(ui.includes("listLeads({ queue: 'recommended', status") && ui.includes('isConfirmedRecommendedLead(lead)') &&
      domain.includes("lead?.queue === 'recommended'") && domain.includes('CONFIRMED_STATUSES.includes('),
      '必须复核推荐队列和确认状态');
    check(domain.includes('requireManualSelection: true') && ui.includes('restoreTarget(') &&
      ui.includes('requireManualSelection.value = true') && ui.includes('recipient.value = target.recipient') &&
      ui.includes('common.manualSelection'), '交接目标失效必须要求重新选择');
  } else {
    check(/pagedLeads\(\{\s*queue: 'recommended',\s*status,/.test(ui) &&
      ui.includes('if (isConfirmedRecommendedLead(lead)) leads.set('),
      '建稿候选须按推荐队列和确认状态查询并复核返回值');
  }
  const jurisdiction = stripComments(read(server('outreach/outreach-jurisdiction.ts')));
  const markets = stripComments(read(join(root, 'packages/shared/src/outreach-t0.ts')));
  check(/if \(country === 'DE' \|\| country === 'AT'\) return 'CONSENT_REQUIRED'/.test(markets) &&
    jurisdiction.includes("input.consentStatus !== 'OPT_IN' || input.marketingEvidence !== 'consent'") &&
    jurisdiction.includes("policy === 'REVIEW_REQUIRED' && input.marketingEvidence !== 'purpose'") &&
    jurisdiction.includes("input.consentStatus === 'OPT_OUT'"),
    '德奥需同时核实同意状态和营销依据，待复核市场须有用途依据，保留退订拦截');
  check(markets.includes("return country === 'CH' || EU_EEA_COUNTRIES.has(country);") &&
    /if \(requiresOutreachSourceNotice\(country\)\)\s*\{\s*const footerLines = renderFrEuSourceNotice/.test(jurisdiction) &&
    (next ? ui.includes('requiresOutreachSourceNotice(') && ui.includes('common.sourceNotice') : ui.includes('if (requiresOutreachSourceNotice(cc))')) && dispatch.includes('localDecision.footerLines'),
    '欧盟与欧洲经济区须预览来源说明，服务端还须覆盖瑞士并在准发时采用复核结果');
  check(dispatch.includes('localDecision.footerLines.length > 0 ? localDecision.footerLines : plan.footerLines') &&
    /const footer = \[\s*'---',\s*\.\.\.effectiveFooterLines,\s*`[^`]*Unsubscribe: \$\{unsubscribeUrl\}`/.test(dispatch) &&
    dispatch.includes('body: `${draft.body}\\r\\n\\r\\n${footer}`') &&
    dispatch.includes("'List-Unsubscribe': `<${unsubscribeUrl}>`") &&
    dispatch.includes("'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'"),
    '准发邮件须带复核后的法域页脚、正文退订链接和一键退订头');
  if (!next) {
    const restore = ui.slice(ui.indexOf('async function hydrateLeadFromRoute('), ui.indexOf('const routeCampaignId', ui.indexOf('const stillValid')));
    const picker = stripComments(read(join(root, 'apps/web/src/views/leads/DeliverySelector.vue')));
    check(!/restoredPreferred\s*=\s*null/.test(restore) &&
      (restore.match(/requireManualSelection:\s*true/g) ?? []).length === 2 &&
      /if \(preferred\?\.requireManualSelection\)\s*\{\s*preferredRecipientMismatch\.value = true;\s*\} else/.test(picker),
      '跨页目标失效或重验失败后，必须由用户重新选择收件人');
  }
}

// ---------- 6. 审批前来源/产品范围复核（6424/6425）、全目标实时制裁与 holdout fail-closed（9078）及脱敏日志（6492/6507）
{
  const preflight = parse(server('outreach/outreach-approval-preflight.ts'));
  const preflightFile = stripComments(preflight.getText());
  const verify = preflight.statements.find(s => ts.isFunctionDeclaration(s) && s.name?.text === 'verifyApprovalSources');
  const recheck = verify?.body?.statements.find(ts.isReturnStatement)?.expression;
  const statements = recheck && ts.isArrowFunction(recheck) && ts.isBlock(recheck.body) ? recheck.body.statements : [];
  const loop = statements.find(ts.isForOfStatement);
  const awaited = new Set();
  if (loop && ts.isBlock(loop.statement)) {
    for (const s of loop.statement.statements) {
      if (!ts.isExpressionStatement(s) || !ts.isAwaitExpression(s.expression)) continue;
      const call = s.expression.expression;
      if (ts.isCallExpression(call) && call.arguments[0]?.getText() === 'tx') awaited.add(call.expression.getText());
    }
  }
  // 两份证明必须在锁内复核后同时有效，到期边界也须拒绝。
  const hasExpiryGuard = statements.some(s => {
    if (!loop || s.pos < loop.end || !ts.isIfStatement(s) || !ts.isExpressionStatement(s.thenStatement) ||
        s.thenStatement.expression.getText() !== 'changed()') return false;
    const some = s.expression;
    if (!ts.isCallExpression(some) || some.expression.getText() !== '[...proofs.values()].some') return false;
    const [predicate] = some.arguments;
    if (!predicate || !ts.isArrowFunction(predicate)) return false;
    const test = predicate.body;
    if (!ts.isBinaryExpression(test) || test.operatorToken.kind !== ts.SyntaxKind.LessThanEqualsToken ||
        test.right.getText() !== 'Date.now()' || !ts.isCallExpression(test.left) ||
        test.left.expression.getText() !== 'Math.min') return false;
    const deadlines = test.left.arguments.map(arg => arg.getText());
    return deadlines.length === 2 && deadlines.includes('proof.liveValidUntil.getTime()') && deadlines.includes('content.validUntil');
  });
  check(
    preflightFile.includes('followup.verifySend(') &&
      preflightFile.includes('evidence.verifyEmail(') &&
      awaited.has('followup.recheckDraft') && awaited.has('evidence.recheckEmail') &&
      hasExpiryGuard &&
      preflightFile.includes("'OUTREACH_APPROVAL_CHANGED'"),
    'outreach-approval-preflight 须复核交付与内容证据，任一证明到期均须抛 OUTREACH_APPROVAL_CHANGED',
  );
  const batches = classNamed(parse(server('outreach/outreach-batch.service.ts')), 'OutreachBatchService');
  const emails = classNamed(parse(server('outreach/outreach-emails.service.ts')), 'OutreachEmailsService');
  const sends = classNamed(parse(server('outreach/outreach-send.service.ts')), 'OutreachSendService');
  for (const [klass, name] of [
    [batches, 'decideApproval'],
    [batches, 'quickConfirmBatch'],
    [emails, 'prepareAndConfirmDraftsAtomically'],
  ]) {
    check(
      stripComments(methodNamed(klass, name).body.getText()).includes('verifyApprovalSources('),
      `${klass.name?.text}.${name} 须在批准/确认前调用 verifyApprovalSources 复核来源与产品范围`,
    );
  }
  const selPreflight = stripComments(methodNamed(sends, 'preflightDraftSelection').body.getText());
  check(
    selPreflight.includes('holdoutFailedExperiments.add(experimentId)') &&
      /inspectDraftSanctionsFailClosed\(\s*tenant\s*,\s*eligibleForCompliance\.map\(/.test(selPreflight),
    'preflightDraftSelection 须对实验 holdout 失败与全部合规候选实时制裁执行 fail-closed',
  );
  const sendEmailsBody = stripComments(methodNamed(emails, 'sendEmails').body.getText());
  check(
    /this\.sends\.preflightDraftSelection\(\s*tenant\s*,\s*uniqueIds\b/.test(sendEmailsBody),
    'sendEmails 须对去重后的全部目标（含待延缓项）执行 preflightDraftSelection',
  );
  for (const rel of ['outreach/outreach-imap.poller.ts', 'outreach/outreach-recipient-review.service.ts']) {
    const src = stripComments(read(server(rel)));
    const loggerCalls = [...src.matchAll(/logger\.(?:log|warn|error|debug)\s*\(([\s\S]*?)\)\s*;/g)];
    for (const m of loggerCalls) {
      const arg = m[1];
      check(
        !/\b(?:recipientEmail|senderEmail|rawEmail|bodyText|excerpt|replyBody)\b/.test(arg),
        `${rel} 日志不得插值收发件人地址或邮件正文/摘录: ${arg.slice(0, 80)}`,
      );
    }
  }
}

if (failures.length) {
  console.error('outreach 契约检查失败：\n- ' + failures.join('\n- '));
  process.exit(1);
}
console.log('outreach 契约检查通过');
