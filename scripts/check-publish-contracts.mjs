#!/usr/bin/env node
/**
 * 离线校验 GainOS 社媒发布与渠道域核心安全契约。
 *
 * 覆盖八类确定性规则（不硬编码未证实的第三方限制或产品取舍）：
 *   1. permissions                        — 控制器守卫、同源校验、管理员/成员边界、禁删本地记录
 *   2. platform_contracts                 — 发布平台注册表单源一致、冻结渠道禁入、链接默认闭环、公开链接白名单
 *   3. tiktok_privacy_protection          — TikTok 受理/执行双层必填与合法枚举校验、禁止 PUBLIC_TO_EVERYONE 兜底
 *   4. deletion_and_withdraw_contract     — delete_state DDL/TS 对齐、远程/手动删帖隔离、远删仅接受明确的成功响应、撤回锁与删后断同步
 *   5. anti_wrong_account_submission      — 各执行器 AAD 解密/Page 核对/request_id 核对、冻结授权与单次提交防重发
 *   6. channel_sql_workspace_scope        — channels.* 租户表 SQL workspace_id 谓词静态门禁（对应审计项 6916）
 *   7. publishing_ui                      — 账号可见范围、手动删除说明和确认提醒
 *   8. publish_audit_ui                   — 租户审计页发布动作全覆盖筛选与操作人脱敏可追溯展示（对应审计项 7623/7747）
 * 用法：
 *   node scripts/check-publish-contracts.mjs [--repo <目录>] [--json]
 *
 * 退出码：
 *   0 - 全部契约通过
 *   1 - 发现一项或多项契约违规
 *   2 - 命令行参数非法或仓库文件无法读取
 *
 * 纯离线运行：依赖 Node、仓库 TypeScript 与 Vue 编译器，不编译 dist、不联网、不读密钥、不连数据库。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, posix, resolve } from 'node:path';
import { createRequire } from 'node:module';
import ts from 'typescript';

class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}

function printHelp() {
  console.log(`Usage: node scripts/check-publish-contracts.mjs [options]

Options:
  --target web|web-next   Frontend contract (default web).
  --repo <dir>   Repository root path (defaults to current working directory).
  --json         Emit structured JSON summary to stdout.
  -h, --help     Show this help message.

Exit codes:
  0  All publish & channel contracts passed
  1  One or more contract violations detected
  2  Invalid CLI usage or unreadable repository`);
}

function parseCli(argv) {
  const opts = { repo: process.cwd(), target: 'web', json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--target') {
      opts.target = argv[++i];
      if (!['web', 'web-next'].includes(opts.target)) throw new UsageError('--target web|web-next');
    } else if (arg === '--repo') {
      if (i + 1 >= argv.length) throw new UsageError('--repo 需要指定仓库根目录');
      opts.repo = argv[++i];
    } else if (arg.startsWith('--repo=')) {
      opts.repo = arg.slice('--repo='.length);
    } else {
      throw new UsageError(`未知参数: ${arg}`);
    }
  }
  if (!opts.help && (!opts.repo || !opts.repo.trim())) {
    throw new UsageError('--repo 不能为空');
  }
  return opts;
}

// ---------------------------------------------------------------------------
// AST / 文件读取工具
// ---------------------------------------------------------------------------

function createContext(repoRoot) {
  const root = resolve(repoRoot);
  if (!existsSync(join(root, 'apps/server/src/channels'))) {
    throw new UsageError(`目标目录缺少 apps/server/src/channels: ${root}`);
  }
  const sourceCache = new Map();
  const violations = [];
  const stats = {};

  function read(relPath) {
    const full = join(root, relPath);
    if (!existsSync(full)) {
      throw new UsageError(`缺少必需文件: ${relPath}`);
    }
    return readFileSync(full, 'utf8');
  }

  function parse(relPath) {
    if (sourceCache.has(relPath)) return sourceCache.get(relPath);
    const text = read(relPath);
    const sf = ts.createSourceFile(relPath, text, ts.ScriptTarget.Latest, true);
    if (sf.parseDiagnostics?.length) {
      throw new UsageError(`${relPath}: TypeScript 语法解析失败`);
    }
    const entry = { relPath, text, sf };
    sourceCache.set(relPath, entry);
    return entry;
  }

  function fail(rule, file, message) {
    violations.push({ rule, file, message });
  }

  function assert(condition, rule, file, message) {
    if (!condition) fail(rule, file, message);
    return Boolean(condition);
  }

  return { root, read, parse, fail, assert, violations, stats };
}

function unwrapExpr(node) {
  let cur = node;
  while (cur) {
    if (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isSatisfiesExpression(cur) || ts.isTypeAssertionExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    if (
      ts.isCallExpression(cur)
      && ts.isPropertyAccessExpression(cur.expression)
      && ts.isIdentifier(cur.expression.expression)
      && cur.expression.expression.text === 'Object'
      && cur.expression.name.text === 'freeze'
      && cur.arguments.length === 1
    ) {
      cur = cur.arguments[0];
      continue;
    }
    break;
  }
  return cur;
}

function findClass(sf, name) {
  let found = null;
  ts.forEachChild(sf, (node) => {
    if (ts.isClassDeclaration(node) && node.name?.text === name) found = node;
  });
  return found;
}

function findFunction(sf, name) {
  let found = null;
  function visit(node) {
    if (found) return;
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

function findMethod(cls, name) {
  if (!cls) return null;
  for (const member of cls.members) {
    if (ts.isMethodDeclaration(member) && ts.isIdentifier(member.name) && member.name.text === name) {
      return member;
    }
  }
  return null;
}

function findVarInitializer(sf, name) {
  let found = null;
  function visit(node) {
    if (found) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  return found;
}

function decoratorsOf(node) {
  if (!node || !ts.canHaveDecorators(node)) return [];
  return ts.getDecorators(node) ?? [];
}

function decoratorCalls(node) {
  const result = [];
  for (const dec of decoratorsOf(node)) {
    if (ts.isCallExpression(dec.expression) && ts.isIdentifier(dec.expression.expression)) {
      result.push({ name: dec.expression.expression.text, args: dec.expression.arguments });
    }
  }
  return result;
}

function hasGuardDecorator(node, guardName) {
  return decoratorCalls(node).some(
    (d) => d.name === 'UseGuards' && d.args.some((a) => ts.isIdentifier(a) && a.text === guardName),
  );
}

function stringArrayFromNode(node) {
  const expr = unwrapExpr(node);
  if (!expr) return null;
  if (ts.isNewExpression(expr) && ts.isIdentifier(expr.expression) && expr.expression.text === 'Set') {
    if (!expr.arguments || expr.arguments.length !== 1) return null;
    return stringArrayFromNode(expr.arguments[0]);
  }
  if (!ts.isArrayLiteralExpression(expr)) return null;
  const items = [];
  for (const el of expr.elements) {
    if (!ts.isStringLiteralLike(el)) return null;
    items.push(el.text);
  }
  return items;
}

function objectProps(node) {
  const expr = unwrapExpr(node);
  if (!expr || !ts.isObjectLiteralExpression(expr)) return null;
  const map = new Map();
  for (const prop of expr.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : null;
      if (key !== null) map.set(key, prop.initializer);
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      map.set(prop.name.text, prop.name);
    }
  }
  return map;
}

function stringLiteralOf(node) {
  const expr = unwrapExpr(node);
  return expr && ts.isStringLiteralLike(expr) ? expr.text : null;
}

function numberLiteralOf(node) {
  const expr = unwrapExpr(node);
  return expr && ts.isNumericLiteral(expr) ? Number(expr.text.replace(/_/g, '')) : null;
}

function collectStringLiterals(node) {
  const out = [];
  function visit(n) {
    if (ts.isStringLiteralLike(n)) out.push(n.text);
    ts.forEachChild(n, visit);
  }
  if (node) visit(node);
  return out;
}

function collectCallNames(node) {
  const names = [];
  function visit(n) {
    if (ts.isCallExpression(n)) {
      if (ts.isIdentifier(n.expression)) names.push(n.expression.text);
      else if (ts.isPropertyAccessExpression(n.expression)) names.push(n.expression.name.text);
    }
    ts.forEachChild(n, visit);
  }
  if (node) visit(node);
  return names;
}

function sameSet(left, right) {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size !== b.size) return { ok: false, diff: [...[...a].filter((x) => !b.has(x)), ...[...b].filter((x) => !a.has(x))] };
  for (const item of a) {
    if (!b.has(item)) return { ok: false, diff: [item] };
  }
  return { ok: true, diff: [] };
}

function sameText(node, sf) {
  return node ? node.getText(sf) : '';
}

// ---------------------------------------------------------------------------
// 1. 既有权限、同源校验与防删本地记录边界
// ---------------------------------------------------------------------------

function checkPermissions(ctx) {
  const rule = 'permissions';
  const tenantControllers = [
    ['apps/server/src/channels/publishing/publish-batch.controller.ts', 'PublishBatchController', true],
    ['apps/server/src/channels/publishing/publish-result.controller.ts', 'PublishResultController', true],
    ['apps/server/src/channels/publishing/publish-draft.controller.ts', 'PublishDraftController', true],
    ['apps/server/src/channels/assets/channel-assets.controller.ts', 'ChannelAssetsController', true],
    ['apps/server/src/channels/engagement/post-engagement.controller.ts', 'PostEngagementController', true],
    ['apps/server/src/channels/accounts/channel-accounts.controller.ts', 'ChannelAccountsController', false],
    ['apps/server/src/channels/channel-capabilities.controller.ts', 'ChannelCapabilitiesController', false],
    ['apps/server/src/channels/whatsapp/personal-whatsapp.controller.ts', 'PersonalWhatsappController', false],
  ];

  const httpMutators = new Set(['Post', 'Put', 'Patch', 'Delete']);
  const httpMethods = new Set(['Get', 'Post', 'Put', 'Patch', 'Delete']);
  let checkedRoutes = 0;

  for (const [file, clsName, requireSameOriginOnMutate] of tenantControllers) {
    const { sf } = ctx.parse(file);
    const cls = findClass(sf, clsName);
    if (!ctx.assert(cls, rule, file, `未找到控制器类 ${clsName}`)) continue;
    ctx.assert(hasGuardDecorator(cls, 'TenantGuard'), rule, file, `${clsName} 缺少类级 @UseGuards(TenantGuard)`);

    for (const member of cls.members) {
      if (!ts.isMethodDeclaration(member) || !ts.isIdentifier(member.name)) continue;
      const calls = decoratorCalls(member);
      const methodDec = calls.find((d) => httpMethods.has(d.name));
      if (!methodDec) continue;
      checkedRoutes += 1;
      const methodName = member.name.text;

      if (requireSameOriginOnMutate && httpMutators.has(methodDec.name)) {
        const invoked = collectCallNames(member);
        ctx.assert(
          invoked.includes('requireChannelSameOrigin'),
          rule,
          file,
          `${clsName}.${methodName} (@${methodDec.name}) 缺少 requireChannelSameOrigin 同源校验`,
        );
      }

      if (clsName === 'PublishResultController') {
        ctx.assert(
          methodDec.name !== 'Delete',
          rule,
          file,
          `PublishResultController.${methodName} 不得暴露 @Delete 路由（不得删除本地发布历史记录）`,
        );
      }

      if (clsName === 'ChannelAccountsController') {
        const memberReadable = (methodName === 'list' || methodName === 'tiktokSettings') && methodDec.name === 'Get';
        if (!memberReadable) {
          ctx.assert(
            hasGuardDecorator(member, 'AdminGuard'),
            rule,
            file,
            `ChannelAccountsController.${methodName} 缺少 @UseGuards(AdminGuard)`,
          );
        }
      }

      if (clsName === 'PersonalWhatsappController') {
        ctx.assert(
          hasGuardDecorator(member, 'AdminGuard'),
          rule,
          file,
          `PersonalWhatsappController.${methodName} 缺少 @UseGuards(AdminGuard)`,
        );
      }
    }
  }

  // PostCommentsService: 成员仅可 like/unlike，删除评论与 IG 评论区开关必须 requireAdmin: true
  const commentsFile = 'apps/server/src/channels/engagement/post-comments.service.ts';
  const { sf: commentsSf } = ctx.parse(commentsFile);
  const memberActions = stringArrayFromNode(findVarInitializer(commentsSf, 'MEMBER_ALLOWED_ACTIONS'));
  const memberActionsMatch = memberActions && sameSet(memberActions, ['like', 'unlike']).ok;
  ctx.assert(memberActionsMatch, rule, commentsFile, 'MEMBER_ALLOWED_ACTIONS 必须严格限定为 like/unlike');

  const commentsCls = findClass(commentsSf, 'PostCommentsService');
  for (const adminMethod of ['updateCommentSettings', 'deleteComment']) {
    const m = findMethod(commentsCls, adminMethod);
    const bodyText = sameText(m, commentsSf);
    ctx.assert(
      /\brequireAdmin\s*:\s*true\b/.test(bodyText),
      rule,
      commentsFile,
      `PostCommentsService.${adminMethod} 必须显式传入 requireAdmin: true`,
    );
  }
  const actMethod = findMethod(commentsCls, 'actOnComment');
  ctx.assert(
    /requireAdmin\s*=\s*!\s*MEMBER_ALLOWED_ACTIONS\.has\(/.test(sameText(actMethod, commentsSf)),
    rule,
    commentsFile,
    'PostCommentsService.actOnComment 必须基于 !MEMBER_ALLOWED_ACTIONS.has(...) 决定管理员权限',
  );

  // PublishResultService.reconcile 双阶段 assertTaskActor 校验
  const resultSvcFile = 'apps/server/src/channels/publishing/publish-result.service.ts';
  const { sf: resultSvcSf } = ctx.parse(resultSvcFile);
  const reconcileMethod = findMethod(findClass(resultSvcSf, 'PublishResultService'), 'reconcile');
  const assertActorCalls = collectCallNames(reconcileMethod).filter((n) => n === 'assertTaskActor').length;
  ctx.assert(
    assertActorCalls >= 2,
    rule,
    resultSvcFile,
    `PublishResultService.reconcile 必须在上下游双阶段事务内各校验一次 assertTaskActor（当前 ${assertActorCalls} 次）`,
  );
  const assertActorFn = findFunction(resultSvcSf, 'assertTaskActor');
  ctx.assert(
    /actorRole\s*!==\s*['"]admin['"]\s*&&\s*taskActorId\s*!==\s*userId/.test(sameText(assertActorFn, resultSvcSf))
      && /403\s*,\s*['"]FORBIDDEN['"]/.test(sameText(assertActorFn, resultSvcSf)),
    rule,
    resultSvcFile,
    'assertTaskActor 必须拒绝非管理员操作他人任务并返回 403 FORBIDDEN',
  );

  // PublishResultRepository 所有权检查
  const resultRepoFile = 'apps/server/src/channels/publishing/publish-result.repository.ts';
  const { sf: resultRepoSf } = ctx.parse(resultRepoFile);
  const resultRepoCls = findClass(resultRepoSf, 'PublishResultRepository');
  for (const ownedMethod of ['withdrawTask', 'beginDeleteTask', 'setManualDeleteTask']) {
    const txt = sameText(findMethod(resultRepoCls, ownedMethod), resultRepoSf);
    ctx.assert(
      /!isAdmin\s*&&\s*\w+\.actor_id\s*!==\s*actorId/.test(txt) && /403\s*,\s*['"]FORBIDDEN['"]/.test(txt),
      rule,
      resultRepoFile,
      `PublishResultRepository.${ownedMethod} 缺少成员本人所有权 403 FORBIDDEN 校验`,
    );
  }

  // PublishDraftService 所有权检查
  const draftSvcFile = 'apps/server/src/channels/publishing/publish-draft.service.ts';
  const { sf: draftSvcSf } = ctx.parse(draftSvcFile);
  const draftSvcCls = findClass(draftSvcSf, 'PublishDraftService');
  for (const ownedMethod of ['update', 'remove']) {
    const txt = sameText(findMethod(draftSvcCls, ownedMethod), draftSvcSf);
    ctx.assert(
      /binding\.actorRole\s*!==\s*['"]admin['"]\s*&&\s*locked\.created_by\s*!==\s*actor\.userId/.test(txt)
        && txt.includes('draftForbidden()'),
      rule,
      draftSvcFile,
      `PublishDraftService.${ownedMethod} 缺少草稿作者/管理员所有权校验`,
    );
  }

  // ChannelTenantWrite.run 实时成员/空间/会话校验
  const tenantWriteFile = 'apps/server/src/channels/channel-tenant-write.service.ts';
  const { sf: twSf } = ctx.parse(tenantWriteFile);
  const twRunText = sameText(findMethod(findClass(twSf, 'ChannelTenantWrite'), 'run'), twSf);
  for (const [pattern, desc] of [
    [/workspace\?\.status\s*!==\s*['"]ACTIVE['"]/, '空间 ACTIVE 校验'],
    [/NOT_A_MEMBER/, '有效成员资格校验'],
    [/options\.requireAdmin\s*&&\s*membership\.role\s*!==\s*['"]admin['"]/, '管理员角色校验'],
    [/revoked_at\s+IS\s+NULL/, '会话未撤销校验'],
    [/binding\?\.status\s*!==\s*['"]active['"]/, '渠道空间绑定激活校验'],
  ]) {
    ctx.assert(pattern.test(twRunText), rule, tenantWriteFile, `ChannelTenantWrite.run 缺少${desc}`);
  }

  ctx.stats.permissions = { controllers: tenantControllers.length, routesChecked: checkedRoutes };
}

// ---------------------------------------------------------------------------
// 2. 平台契约单源一致性
// ---------------------------------------------------------------------------

function checkPlatformContracts(ctx) {
  const rule = 'platform_contracts';
  const accountsPlatFile = 'apps/server/src/channels/accounts/account-platforms.ts';
  const policyFile = 'apps/server/src/channels/publishing/publish-batch-policy.ts';
  const contractsFile = 'apps/server/src/channels/publishing/publish-platform-contracts.ts';
  const registryFile = 'apps/server/src/channels/publishing/publish-execution.registry.ts';
  const resultViewFile = 'apps/server/src/channels/publishing/publish-result-view.ts';

  const { sf: accountsSf } = ctx.parse(accountsPlatFile);
  const { sf: policySf } = ctx.parse(policyFile);
  const { sf: contractsSf } = ctx.parse(contractsFile);
  const { sf: registrySf } = ctx.parse(registryFile);
  const { sf: viewSf } = ctx.parse(resultViewFile);

  const accountPlatformsProps = objectProps(findVarInitializer(accountsSf, 'accountPlatforms'));
  ctx.assert(accountPlatformsProps, rule, accountsPlatFile, '无法读取 accountPlatforms 声明');

  const accountMap = new Map();
  if (accountPlatformsProps) {
    for (const [key, val] of accountPlatformsProps) {
      const entry = objectProps(val);
      const provider = stringLiteralOf(entry?.get('provider'));
      const executionAdapter = stringLiteralOf(entry?.get('executionAdapter'));
      const capabilityVersion = stringLiteralOf(entry?.get('capabilityVersion'));
      ctx.assert(
        provider === key && executionAdapter === 'upload_post' && Boolean(capabilityVersion),
        rule,
        accountsPlatFile,
        `accountPlatforms.${key} 声明不完整或适配器非 upload_post`,
      );
      accountMap.set(key, { executionAdapter, capabilityVersion });
    }
  }

  const forbiddenProviders = ['xiaohongshu', 'whatsapp_cloud', 'line'];
  for (const bad of forbiddenProviders) {
    ctx.assert(!accountMap.has(bad), rule, accountsPlatFile, `accountPlatforms 不得包含冻结/范围外渠道 ${bad}`);
  }

  const policyObj = objectProps(findVarInitializer(policySf, 'p0PublishBatchPolicy'));
  ctx.assert(policyObj, rule, policyFile, '无法读取 p0PublishBatchPolicy');
  const linkProviders = stringArrayFromNode(policyObj?.get('linkEnabledProviders'));
  ctx.assert(
    Array.isArray(linkProviders) && linkProviders.length === 0,
    rule,
    policyFile,
    'p0PublishBatchPolicy.linkEnabledProviders 必须为空数组（外链默认关闭）',
  );

  const maxTargets = numberLiteralOf(findVarInitializer(policySf, 'MAX_BATCH_TARGETS'));
  const targetLimit = findFunction(policySf, 'providerTargetLimit')?.body?.statements;
  ctx.assert(
    findVarInitializer(policySf, 'FACEBOOK_MULTI_PAGE_TARGET_LIMIT')?.getText() === 'MAX_BATCH_TARGETS'
      && targetLimit?.length === 1
      && /^return provider === 'facebook' \? FACEBOOK_MULTI_PAGE_TARGET_LIMIT : 1;$/.test(targetLimit[0].getText().replace(/\s+/g, ' ')),
    rule, policyFile, 'Facebook 多主页默认开放至单批上限，旧试点开关不缩减目标，其余平台限一个',
  );
  ctx.assert(maxTargets === 20, rule, policyFile, `MAX_BATCH_TARGETS 必须为 20（当前 ${maxTargets}）`);

  const policyPlatformExpr = unwrapExpr(policyObj?.get('platforms'));
  const policyMap = new Map();
  if (ctx.assert(policyPlatformExpr && ts.isArrayLiteralExpression(policyPlatformExpr), rule, policyFile, 'p0PublishBatchPolicy.platforms 必须为数组字面量')) {
    for (const el of policyPlatformExpr.elements) {
      if (!ts.isIdentifier(el)) {
        ctx.fail(rule, policyFile, 'p0PublishBatchPolicy.platforms 仅允许引用平台定义标识符');
        continue;
      }
      const defProps = objectProps(findVarInitializer(policySf, el.text));
      const provider = stringLiteralOf(defProps?.get('provider'));
      const executionAdapter = stringLiteralOf(defProps?.get('executionAdapter'));
      const constraintVersion = stringLiteralOf(defProps?.get('constraintVersion'));
      if (ctx.assert(provider && executionAdapter && constraintVersion, rule, policyFile, `${el.text} 缺少 provider/executionAdapter/constraintVersion`)) {
        policyMap.set(provider, { executionAdapter, constraintVersion, defName: el.text });
      }
    }
  }

  const providersParity = sameSet([...accountMap.keys()], [...policyMap.keys()]);
  ctx.assert(
    providersParity.ok,
    rule,
    policyFile,
    `accountPlatforms 与 p0PublishBatchPolicy.platforms 渠道集合不一致: ${providersParity.diff.join(', ')}`,
  );
  for (const [provider, acct] of accountMap) {
    const pol = policyMap.get(provider);
    if (!pol) continue;
    ctx.assert(
      acct.executionAdapter === pol.executionAdapter && acct.capabilityVersion === pol.constraintVersion,
      rule,
      policyFile,
      `${provider} 执行合同版本不一致: accounts=${acct.executionAdapter}/${acct.capabilityVersion} vs policy=${pol.executionAdapter}/${pol.constraintVersion}`,
    );
  }

  // Form 注册表一致性（PUBLISH_FORM_CONTENT_TYPES / formCapabilities / providerFormList / LEGACY_PUBLISH_FORMS）
  const formContentTypes = objectProps(findVarInitializer(policySf, 'PUBLISH_FORM_CONTENT_TYPES'));
  const formCapabilities = objectProps(findVarInitializer(policySf, 'formCapabilities'));
  const providerFormList = objectProps(findVarInitializer(policySf, 'providerFormList'));
  const legacyForms = stringArrayFromNode(findVarInitializer(policySf, 'LEGACY_PUBLISH_FORMS'));

  if (formContentTypes && formCapabilities && providerFormList && legacyForms) {
    const ctKeys = [...formContentTypes.keys()];
    const capKeys = [...formCapabilities.keys()];
    const listedForms = [];
    for (const [prov, arrNode] of providerFormList) {
      ctx.assert(!forbiddenProviders.includes(prov), rule, policyFile, `providerFormList 不得包含冻结/范围外渠道 ${prov}`);
      const arr = stringArrayFromNode(arrNode);
      ctx.assert(arr && arr.length > 0, rule, policyFile, `providerFormList.${prov} 必须为非空形态数组`);
      if (arr) listedForms.push(...arr);
    }
    const p1 = sameSet(ctKeys, capKeys);
    ctx.assert(p1.ok, rule, policyFile, `PUBLISH_FORM_CONTENT_TYPES 与 formCapabilities 键集合不一致: ${p1.diff.join(', ')}`);
    const p2 = sameSet(ctKeys, listedForms);
    ctx.assert(p2.ok, rule, policyFile, `PUBLISH_FORM_CONTENT_TYPES 与 providerFormList 形态集合不一致: ${p2.diff.join(', ')}`);
    ctx.assert(
      legacyForms.length > 0 && legacyForms.every((f) => formContentTypes.has(f)),
      rule,
      policyFile,
      'LEGACY_PUBLISH_FORMS 必须为 PUBLISH_FORM_CONTENT_TYPES 的非空子集',
    );
  } else {
    ctx.fail(rule, policyFile, '无法完整解析 PUBLISH_FORM_CONTENT_TYPES / formCapabilities / providerFormList / LEGACY_PUBLISH_FORMS');
  }

  // 已确认单视频上限 100,000,000 字节单源收敛（审计项 7150）：素材层、声明服务与平台合同必须一致
  const mediaFile = 'apps/server/src/channels/assets/publish-asset-media.ts';
  const assetSvcFile = 'apps/server/src/channels/assets/channel-asset.service.ts';
  const { sf: mediaSf, text: mediaText } = ctx.parse(mediaFile);
  const { sf: assetSvcSf, text: assetSvcText } = ctx.parse(assetSvcFile);
  const maxPublishVideoBytes = numberLiteralOf(findVarInitializer(mediaSf, 'MAX_PUBLISH_VIDEO_BYTES'));
  ctx.assert(
    maxPublishVideoBytes === 100_000_000,
    rule,
    mediaFile,
    `MAX_PUBLISH_VIDEO_BYTES 必须保持已确认的 100_000_000 字节上限（当前 ${maxPublishVideoBytes}）`,
  );
  const maxContractVideoInit = findVarInitializer(contractsSf, 'MAX_CONTRACT_VIDEO_BYTES');
  ctx.assert(
    maxContractVideoInit && /Math\.min\s*\(\s*MAX_PUBLISH_VIDEO_BYTES\s*,\s*100_000_000\s*\)/.test(sameText(maxContractVideoInit, contractsSf)),
    rule,
    contractsFile,
    'MAX_CONTRACT_VIDEO_BYTES 必须经 Math.min(MAX_PUBLISH_VIDEO_BYTES, 100_000_000) 与素材层单视频上限保持一致',
  );
  const assetCls = findClass(assetSvcSf, 'ChannelAssetService');
  const declareText = sameText(findMethod(assetCls, 'declare'), assetSvcSf);
  const checkHeadersText = sameText(findMethod(assetCls, 'checkHeaders'), assetSvcSf);
  ctx.assert(
    declareText.includes('MAX_PUBLISH_VIDEO_BYTES')
      && checkHeadersText.includes('MAX_PUBLISH_VIDEO_BYTES')
      && declareText.includes('100,000,000')
      && !/首批\s*100,000,000|512\s*MiB|536_?870_?912/i.test(declareText),
    rule,
    assetSvcFile,
    'ChannelAssetService 必须执行 MAX_PUBLISH_VIDEO_BYTES (100,000,000) 且无过期 512 MiB/首批描述',
  );
  for (const [f, t] of [[mediaFile, mediaText], [assetSvcFile, assetSvcText], [contractsFile, ctx.read(contractsFile)]]) {
    ctx.assert(
      !/512\s*MiB|536_?870_?912/i.test(t),
      rule,
      f,
      '不得残留未批准的 512 MiB 单视频上限描述或常量',
    );
  }

  // 已核实上游输入边界（9240/9241 TikTok 图文 90 UTF-16 单元；9346 Facebook 普通 Feed 图 4 MB，不开放 Stories，不对视频套图文上限）
  const fbImageBytes = numberLiteralOf(findVarInitializer(mediaSf, 'FACEBOOK_IMAGE_BYTES'));
  const uploadImageBytes = numberLiteralOf(findVarInitializer(mediaSf, 'MAX_PUBLISH_UPLOAD_IMAGE_BYTES'));
  ctx.assert(
    fbImageBytes === 4_000_000,
    rule,
    mediaFile,
    `FACEBOOK_IMAGE_BYTES 必须为 4_000_000（Facebook 普通 Feed 图 4 MB，当前 ${fbImageBytes}）`,
  );
  ctx.assert(
    uploadImageBytes === 10_000_000,
    rule,
    mediaFile,
    `MAX_PUBLISH_UPLOAD_IMAGE_BYTES 必须保持 10_000_000 以兼容 X/IG/TikTok 单图上传（当前 ${uploadImageBytes}）`,
  );
  const ttPhotoTitleUnits = numberLiteralOf(findVarInitializer(contractsSf, 'MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS'));
  const ttVideoCaptionUnits = numberLiteralOf(findVarInitializer(contractsSf, 'MAX_TIKTOK_CAPTION_CODE_POINTS'));
  ctx.assert(
    ttPhotoTitleUnits === 90 && ttVideoCaptionUnits === 2_200,
    rule,
    contractsFile,
    `TikTok 文案上限异常: photo=${ttPhotoTitleUnits} (应 90), video=${ttVideoCaptionUnits} (应 2200)`,
  );
  const normTtPhotoText = sameText(findFunction(contractsSf, 'normalizeTikTokPhotoTitle'), contractsSf);
  ctx.assert(
    normTtPhotoText.includes('MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS')
      && normTtPhotoText.includes('PLATFORM_CONSTRAINT_REJECTED')
      && !/\.(?:slice|substring|substr)\s*\(/.test(normTtPhotoText),
    rule,
    contractsFile,
    'normalizeTikTokPhotoTitle 必须按 90 UTF-16 码元硬拒绝且绝不静默截断',
  );
  if (formCapabilities) {
    const fbImgCap = objectProps(formCapabilities.get('facebook_images'));
    const fbVidCap = objectProps(formCapabilities.get('facebook_video'));
    const ttImgCap = objectProps(formCapabilities.get('tiktok_images'));
    const ttVidCap = objectProps(formCapabilities.get('tiktok_video'));
    ctx.assert(
      sameText(fbImgCap?.get('maxMediaBytes'), policySf) === 'FACEBOOK_IMAGE_BYTES'
        && sameText(fbVidCap?.get('maxMediaBytes'), policySf) === 'MAX_CONTRACT_VIDEO_BYTES'
        && !formCapabilities.has('facebook_stories'),
      rule,
      policyFile,
      'facebook_images 必须引用 FACEBOOK_IMAGE_BYTES (4 MB)、facebook_video 保持 MAX_CONTRACT_VIDEO_BYTES 且不得开放 Stories',
    );
    ctx.assert(
      sameText(ttImgCap?.get('maxTextCodePoints'), policySf) === 'MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS'
        && sameText(ttVidCap?.get('maxTextCodePoints'), policySf) === 'MAX_TIKTOK_CAPTION_CODE_POINTS',
      rule,
      policyFile,
      'tiktok_images 必须使用 90 UTF-16 单元上限且 tiktok_video 保持 2200 单元上限',
    );
  }
  const prepareTtPolicyText = sameText(findFunction(policySf, 'prepareTikTokTarget'), policySf);
  ctx.assert(
    prepareTtPolicyText.includes('normalizeTikTokPhotoTitle')
      && prepareTtPolicyText.includes('normalizeTikTokCaption')
      && !/\.(?:slice|substring|substr)\s*\(/.test(prepareTtPolicyText),
    rule,
    policyFile,
    'prepareTikTokTarget 必须按图文/视频分别调用 normalizeTikTokPhotoTitle / normalizeTikTokCaption 且不静默截断',
  );

  // X / Facebook 冲突与链接硬拦截规则（审计项 7783/7784：未批准链接保持硬拦截、绝不静默改写）
  const xReplySettings = stringArrayFromNode(findVarInitializer(policySf, 'X_REPLY_SETTINGS'));
  ctx.assert(
    xReplySettings && sameSet(xReplySettings, ['everyone', 'following', 'mentionedUsers', 'subscribers', 'verified']).ok,
    rule,
    policyFile,
    'X_REPLY_SETTINGS 必须包含 5 档回复范围枚举',
  );
  const xLinkFlagFnText = sameText(findFunction(policySf, 'xOfficialLinkVerified'), policySf);
  ctx.assert(
    /process\.env\[X_OFFICIAL_LINK_FLAG_ENV\]\?\.trim\(\)\.toLowerCase\(\)\s*===\s*['"]true['"]/.test(xLinkFlagFnText),
    rule,
    policyFile,
    'xOfficialLinkVerified 必须默认关闭（仅显式 true 才开启），不得扩大 X 付费外链权限',
  );
  const prepareXText = sameText(findFunction(policySf, 'prepareXTarget'), policySf);
  ctx.assert(
    /isAiGenerated\s*&&\s*form\s*===\s*['"]x_text['"]/.test(prepareXText) && prepareXText.includes('PUBLISH_SETTINGS_CONFLICT'),
    rule,
    policyFile,
    'prepareXTarget 必须拒绝 x_text 开启 AI 标识并返回 PUBLISH_SETTINGS_CONFLICT',
  );
  ctx.assert(
    /!input\.linksReleased/.test(prepareXText)
      && prepareXText.includes('X_LINKS_NOT_SUPPORTED')
      && prepareXText.includes('validateXOfficialWebsiteLink')
      && !/\.replace\s*\(\s*(?:URL_TOKEN_GLOBAL|urlLike)/.test(prepareXText),
    rule,
    policyFile,
    'prepareXTarget 必须在未放开链接时硬拦截（X_LINKS_NOT_SUPPORTED）、开启时校验官网链接且不得静默删链',
  );
  const normalizeXTextStr = sameText(findFunction(contractsSf, 'normalizeXText'), contractsSf);
  ctx.assert(
    normalizeXTextStr && !/\.replace\s*\(/.test(normalizeXTextStr),
    rule,
    contractsFile,
    'normalizeXText 不得静默删改 X 正文链接',
  );
  const fbSponsorText = sameText(findFunction(policySf, 'normalizeFacebookSponsorId'), policySf);
  ctx.assert(
    fbSponsorText.includes('FACEBOOK_SPONSOR_ID_RE') && fbSponsorText.includes('PUBLISH_SETTINGS_CONFLICT'),
    rule,
    policyFile,
    'normalizeFacebookSponsorId 必须拦截非纯数字 sponsorId 并返回 PUBLISH_SETTINGS_CONFLICT',
  );
  const fbDefText = sameText(findVarInitializer(policySf, 'facebookPublishDefinition'), policySf);
  ctx.assert(
    fbDefText.includes('PUBLISH_LINKS_NOT_RELEASED'),
    rule,
    policyFile,
    'facebookPublishDefinition 必须在未放开链接时返回 PUBLISH_LINKS_NOT_RELEASED',
  );

  // H 发布日配额与 X 日熔断接线（审计项 7620/7736/7737：复用 v25 upstream_quota_usage，不发明数额、不恢复旧预算）
  const quotaFile = 'apps/server/src/channels/publishing/publish-quota.ts';
  const batchRepoFile = 'apps/server/src/channels/publishing/publish-batch.repository.ts';
  const batchSvcFile = 'apps/server/src/channels/publishing/publish-batch.service.ts';
  const execResFile = 'apps/server/src/channels/publishing/publish-execution-result.ts';
  const workRepoFile = 'apps/server/src/channels/publishing/publish-work.repository.ts';
  const workerSvcFile = 'apps/server/src/channels/publishing/publish-worker.service.ts';
  const { sf: quotaSf, text: quotaText } = ctx.parse(quotaFile);
  const { sf: batchRepoSf } = ctx.parse(batchRepoFile);
  const { sf: batchSvcSf } = ctx.parse(batchSvcFile);
  const { sf: execResSf } = ctx.parse(execResFile);
  const { sf: workRepoSf } = ctx.parse(workRepoFile);
  const { sf: workerSvcSf } = ctx.parse(workerSvcFile);

  ctx.assert(
    stringLiteralOf(findVarInitializer(quotaSf, 'X_PUBLISH_DAILY_QUOTA_SCOPE')) === 'upload_post:x_publish_daily'
      && Boolean(findFunction(quotaSf, 'publishAccountDailyQuotaScope'))
      && /status\s*===\s*402/.test(sameText(findFunction(quotaSf, 'isDailyQuotaOrBudgetRejection'), quotaSf)),
    rule,
    quotaFile,
    'publish-quota.ts 必须声明 X_PUBLISH_DAILY_QUOTA_SCOPE、publishAccountDailyQuotaScope 与 402/日限额判定',
  );
  ctx.assert(
    !/workspace_budget|budget_limit/i.test(quotaText),
    rule,
    quotaFile,
    'publish-quota.ts 不得恢复已删除的获客工作空间执行预算字段',
  );
  const reserveQuotaText = sameText(findMethod(findClass(batchRepoSf, 'PublishBatchRepository'), 'reservePublishQuotas'), batchRepoSf);
  ctx.assert(
    reserveQuotaText.includes('hasMigration(25')
      && /channels\.upstream_quota_usage[\s\S]*?FOR\s+UPDATE/i.test(reserveQuotaText)
      && /if\s*\(\s*!rows\.length\s*\)\s*return/.test(reserveQuotaText)
      && /429\s*,\s*['"]UPSTREAM_RATE_LIMITED['"]/.test(reserveQuotaText),
    rule,
    batchRepoFile,
    'PublishBatchRepository.reservePublishQuotas 必须复用 v25 upstream_quota_usage 行锁核验、无配置行时不捏造默认数额且超限返回 429 UPSTREAM_RATE_LIMITED',
  );
  const acceptInTxText = sameText(findMethod(findClass(batchSvcSf, 'PublishBatchService'), 'acceptInTransaction'), batchSvcSf);
  // 通用 SQL 扫描只能发现谓词是否存在。这里还要确认工作空间来源、占位符及关联表归属。
  const repoClass = findClass(batchRepoSf, 'PublishBatchRepository');
  const compact = text => text.replace(/\/\*[\s\S]*?\*\/|--[^\n]*|\/\/[^\n]*/g, ' ').replace(/\s+/g, '');
  const acceptance = compact(acceptInTxText);
  const save = compact(sameText(findMethod(repoClass, 'save'), batchRepoSf));
  ctx.assert(
    save.includes("awaitthis.evidence.bind({workspaceId,userId:input.actorId},{purpose:'social',id:task.id,text:target.text,"),
    rule, batchRepoFile, '必须按当前空间和发布人核验逐目标最终正文',
  );
  for (const [method, ids, prefix] of [
    ['loadAccounts', 'intent.targetAccountIds', 'account.'],
    ['loadAssets', 'assetIds', ''],
  ]) {
    const body = compact(sameText(findMethod(repoClass, method), batchRepoSf));
    ctx.assert(
      acceptance.includes(`this.repository.${method}(client,actor.workspaceId,${ids})`),
      rule, batchSvcFile, `${method} 必须使用操作者的工作空间`,
    );
    ctx.assert(
      body.includes(`WHERE${prefix}workspace_id=$1AND${prefix}id=ANY($2::uuid[])`)
        && body.includes(',[workspaceId,ids])'),
      rule, batchRepoFile, `${method} 必须按空间与资源 ID 绑定参数`,
    );
    if (method === 'loadAccounts') {
      for (const alias of ['flag', 'authz', 'upstream', 'destination', 'account_ref']) {
        ctx.assert(body.includes(`ON${alias}.workspace_id=account.workspace_idAND`),
          rule, batchRepoFile, `账号关联 ${alias} 必须属于同一空间`);
      }
    }
  }
  ctx.assert(
    /if\s*\(\s*!binding\.publishing_enabled\s*\)\s*throw\s+publishingDisabled\(/.test(acceptInTxText)
      && /const\s+limit\s*=\s*providerTargetLimit\(provider,\s*multiPage\);\s*if\s*\(count\s*>\s*limit\)\s*\{\s*throw\s+publishBatchError/.test(acceptInTxText),
    rule, batchSvcFile, '发布关闭或超出单平台目标数时必须拒绝受理',
  );
  const quotaSql = reserveQuotaText.replace(/\/\*[\s\S]*?\*\/|--[^\n]*|\/\/[^\n]*/g, ' ').replace(/\s+/g, ' ');
  ctx.assert(
    quotaSql.includes('ORDER BY scope_key FOR UPDATE')
      && quotaSql.includes('SET used_units = used_units + $2')
      && quotaSql.includes("WHERE utc_date = (now() AT TIME ZONE 'UTC')::date AND scope_key = $1 AND (paused_until IS NULL OR paused_until <= now()) AND used_units + $2 <= soft_limit")
      && /if \(updated\.rowCount !== 1\) \{ throw publishBatchError\(429/.test(quotaSql),
    rule, batchRepoFile, '额度须按序加锁、按 UTC 当日和范围条件扣减，熔断、超额或未更新时拒绝',
  );
  ctx.assert(
    !acceptInTxText.includes('typeof this.repository.reservePublishQuotas')
      && acceptInTxText.includes('this.repository.reservePublishQuotas(')
      && acceptInTxText.indexOf('this.repository.reservePublishQuotas(') < acceptInTxText.indexOf('this.repository.save('),
    rule,
    batchSvcFile,
    'PublishBatchService.acceptInTransaction 必须在 save() 前调用 this.repository.reservePublishQuotas(...) 配额/熔断核验',
  );
  const rejectedFnText = sameText(findFunction(execResSf, 'rejected'), execResSf);
  ctx.assert(
    rejectedFnText.includes('isDailyQuotaOrBudgetRejection') && /dailyQuotaTripped:\s*true/.test(rejectedFnText),
    rule,
    execResFile,
    'publish-execution-result.ts rejected() 必须识别 402/日限额拒收并标记 dailyQuotaTripped: true',
  );
  const workRepoCls = findClass(workRepoSf, 'PublishWorkRepository');
  const isPausedText = sameText(findMethod(workRepoCls, 'isPublishQuotaPaused'), workRepoSf);
  const pauseQuotaText = sameText(findMethod(workRepoCls, 'pauseDailyPublishQuota'), workRepoSf);
  ctx.assert(
    isPausedText.includes('hasMigration(25') && /paused_until\s*>\s*now\(\)/i.test(isPausedText)
      && pauseQuotaText.includes('X_PUBLISH_DAILY_QUOTA_SCOPE') && /provider\s*===\s*['"]x['"]/.test(pauseQuotaText),
    rule,
    workRepoFile,
    'PublishWorkRepository 必须按 paused_until > now() 拦截已熔断任务并将 X 熔断隔离在 X_PUBLISH_DAILY_QUOTA_SCOPE',
  );
  ctx.assert(
    pauseQuotaText.includes("(now() AT TIME ZONE 'UTC')::date AS utc_day")
      && pauseQuotaText.includes("SELECT utc_day, $1, 0, 0, (utc_day + 1)::timestamp AT TIME ZONE 'UTC'")
      && pauseQuotaText.includes('publishAccountDailyQuotaScope(provider, accountId)'),
    rule,
    workRepoFile,
    '日熔断必须以同一 PostgreSQL UTC 日期写入配额日及次日零点，非 X 按账号隔离',
  );
  const workerExecText = sameText(findMethod(findClass(workerSvcSf, 'PublishWorker'), 'execute'), workerSvcSf);
  ctx.assert(
    !/typeof this\.repository\.(?:isPublishQuotaPaused|pauseDailyPublishQuota)/.test(workerExecText)
      && workerExecText.includes('this.repository.isPublishQuotaPaused(')
      && workerExecText.indexOf('this.repository.isPublishQuotaPaused(') < workerExecText.indexOf('this.submission.markStarted(')
      && workerExecText.includes('this.repository.pauseDailyPublishQuota('),
    rule,
    workerSvcFile,
    'PublishWorker.execute 必须在 submission.markStarted 前调用 isPublishQuotaPaused(...) 并在 dailyQuotaTripped 时调用 pauseDailyPublishQuota(...)',
  );

  // 执行器注册完整性
  const regText = sameText(findClass(registrySf, 'PublishExecutionRegistry'), registrySf);
  for (const execCls of ['FacebookPublishExecution', 'XPublishExecution', 'TikTokPublishExecution', 'InstagramPublishExecution']) {
    ctx.assert(
      new RegExp(`new\\s+${execCls}\\s*\\(`).test(regText),
      rule,
      registryFile,
      `PublishExecutionRegistry 未注册 ${execCls}`,
    );
  }

  // TikTok 执行器合同：DIRECT_POST + disable_inbox_fallback + 图文不含 duet/stitch + 草稿箱回退检测
  const ttExecFile = 'apps/server/src/channels/publishing/tiktok-publish.execution.ts';
  const { sf: ttSf } = ctx.parse(ttExecFile);
  const ttPrepare = findMethod(findClass(ttSf, 'TikTokPublishExecution'), 'prepare');
  const ttFieldObjects = [];
  if (ttPrepare) {
    (function findFields(n) {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'fields' && n.initializer) {
        const obj = unwrapExpr(n.initializer);
        if (obj && ts.isObjectLiteralExpression(obj)) ttFieldObjects.push(obj);
      }
      ts.forEachChild(n, findFields);
    })(ttPrepare);
  }
  ctx.assert(ttFieldObjects.length === 2, rule, ttExecFile, `TikTokPublishExecution.prepare 应包含视频与图文两处 fields 构造（当前 ${ttFieldObjects.length}）`);
  for (const [idx, obj] of ttFieldObjects.entries()) {
    const props = objectProps(obj);
    ctx.assert(stringLiteralOf(props?.get('post_mode')) === 'DIRECT_POST', rule, ttExecFile, `TikTok fields[${idx}] 必须固定 post_mode='DIRECT_POST'`);
    ctx.assert(stringLiteralOf(props?.get('disable_inbox_fallback')) === 'true', rule, ttExecFile, `TikTok fields[${idx}] 必须固定 disable_inbox_fallback='true'`);
  }
  if (ttFieldObjects.length === 2) {
    const photoObj = ttFieldObjects[1];
    const photoProps = objectProps(photoObj);
    const hasSpread = photoObj.properties.some((p) => ts.isSpreadAssignment(p));
    ctx.assert(
      !hasSpread && !photoProps?.has('disable_duet') && !photoProps?.has('disable_stitch'),
      rule,
      ttExecFile,
      'TikTok 图片帖 fields 严禁发送 disable_duet / disable_stitch（或展开含两者的 booleans）',
    );
  }
  const ttCalls = collectCallNames(findClass(ttSf, 'TikTokPublishExecution'));
  ctx.assert(
    ttCalls.filter((c) => c === 'containsInboxFallback').length >= 4,
    rule,
    ttExecFile,
    'TikTokPublishExecution 必须在提交、拒绝、轮询与平台映射路径检测 containsInboxFallback',
  );
  const ttPrepSrc = sameText(ttPrepare, ttSf);
  ctx.assert(
    ttPrepSrc.includes('MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS')
      && !/work\.body\.(?:slice|substring|substr)\s*\(/.test(ttPrepSrc),
    rule,
    ttExecFile,
    'TikTokPublishExecution.prepare 必须拦截超 90 码元图片帖标题且不得静默截断 work.body',
  );

  // X 执行器必须有公开作品链接且绝不静默删链
  const xExecFile = 'apps/server/src/channels/publishing/x-publish.execution.ts';
  const { sf: xSf } = ctx.parse(xExecFile);
  const xCls = findClass(xSf, 'XPublishExecution');
  const xMapText = sameText(findMethod(xCls, 'mapPlatform'), xSf);
  const xPrepText = sameText(findMethod(xCls, 'prepare'), xSf);
  ctx.assert(
    /if\s*\(\s*!publicUrl\s*\)\s*return\s+invalidResult/.test(xMapText),
    rule,
    xExecFile,
    'XPublishExecution.mapPlatform 必须在缺少白名单公开链接时返回 invalidResult',
  );
  ctx.assert(
    !/\.replace\s*\(/.test(xPrepText),
    rule,
    xExecFile,
    'XPublishExecution.prepare 不得静默改写或剥离 X 正文链接',
  );

  // 公开作品链接白名单（四平台 + https-only）
  const linkPolicies = objectProps(findVarInitializer(viewSf, 'resultLinkPolicies'));
  if (ctx.assert(linkPolicies, rule, resultViewFile, '无法读取 resultLinkPolicies')) {
    const lpParity = sameSet([...linkPolicies.keys()], [...accountMap.keys()]);
    ctx.assert(lpParity.ok, rule, resultViewFile, `resultLinkPolicies 未覆盖全部发布平台: ${lpParity.diff.join(', ')}`);
  }
  const pubUrlFnText = sameText(findFunction(viewSf, 'publicResultUrl'), viewSf);
  ctx.assert(
    /url\.protocol\s*!==\s*['"]https:['"]/.test(pubUrlFnText) && pubUrlFnText.includes('policy.hosts.includes') && pubUrlFnText.includes('policy.path.test'),
    rule,
    resultViewFile,
    'publicResultUrl 必须强制 https 协议及平台域名/路径白名单',
  );

  ctx.stats.platform_contracts = {
    providers: [...accountMap.keys()].sort(),
    forms: formContentTypes ? formContentTypes.size : 0,
  };
}

// ---------------------------------------------------------------------------
// 3. TikTok 私密与未选可见范围保护
// ---------------------------------------------------------------------------

function checkTikTokPrivacyProtection(ctx) {
  const rule = 'tiktok_privacy_protection';
  const policyFile = 'apps/server/src/channels/publishing/publish-batch-policy.ts';
  const ttExecFile = 'apps/server/src/channels/publishing/tiktok-publish.execution.ts';

  const { sf: policySf } = ctx.parse(policyFile);
  const { sf: ttSf } = ctx.parse(ttExecFile);

  const levels = stringArrayFromNode(findVarInitializer(policySf, 'TIKTOK_PRIVACY_LEVELS'));
  ctx.assert(
    levels && sameSet(levels, ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY']).ok,
    rule,
    policyFile,
    'TIKTOK_PRIVACY_LEVELS 枚举被篡改或缺失',
  );

  // 执行器全文严禁出现 PUBLIC_TO_EVERYONE 字面量（彻底杜绝静默公开兜底）
  const ttStrings = collectStringLiterals(ttSf);
  ctx.assert(
    !ttStrings.includes('PUBLIC_TO_EVERYONE'),
    rule,
    ttExecFile,
    'tiktok-publish.execution.ts 严禁出现 PUBLIC_TO_EVERYONE 公开兜底字面量',
  );

  // 执行器 prepare 必须独立校验 platformOptions、缺失 privacyLevel、非法枚举与 brandContent+SELF_ONLY 冲突
  const ttPrepareText = sameText(findMethod(findClass(ttSf, 'TikTokPublishExecution'), 'prepare'), ttSf);
  ctx.assert(
    (ttPrepareText.match(/\bprivacy_level\s*:\s*privacyLevel\s*,/g) ?? []).length === 2,
    rule, ttExecFile, 'TikTok 图片与视频均须传递已校验的可见范围',
  );
  for (const [pattern, desc] of [
    [/!isRecord\(work\.platformOptions\)/, '非对象 platformOptions 拒绝'],
    [/PUBLISH_SETTINGS_REQUIRED/, '缺失 privacyLevel 拒绝 (PUBLISH_SETTINGS_REQUIRED)'],
    [/TIKTOK_PRIVACY_LEVELS[\s\S]*?\.includes\(/, 'TIKTOK_PRIVACY_LEVELS 枚举校验'],
    [/PLATFORM_CONSTRAINT_REJECTED/, '非法 privacyLevel 拒绝 (PLATFORM_CONSTRAINT_REJECTED)'],
    [/brandContent\s*===\s*true\s*&&\s*privacyLevel\s*===\s*['"]SELF_ONLY['"]/, 'SELF_ONLY 与 brandContent 互斥校验'],
    [/PUBLISH_SETTINGS_CONFLICT/, '互斥冲突错误码 (PUBLISH_SETTINGS_CONFLICT)'],
  ]) {
    ctx.assert(pattern.test(ttPrepareText), rule, ttExecFile, `TikTokPublishExecution.prepare 缺少${desc}`);
  }

  // 策略层 tiktokOptions 不得自动补 PUBLIC_TO_EVERYONE
  const tiktokOptionsFn = findFunction(policySf, 'tiktokOptions');
  ctx.assert(
    tiktokOptionsFn && !collectStringLiterals(tiktokOptionsFn).includes('PUBLIC_TO_EVERYONE'),
    rule,
    policyFile,
    'tiktokOptions 严禁默认补填 PUBLIC_TO_EVERYONE',
  );

  // 策略层 prepareTikTokTarget 必须校验必填、合法枚举与 brandContent+SELF_ONLY 互斥
  const prepareTtText = sameText(findFunction(policySf, 'prepareTikTokTarget'), policySf);
  for (const [pattern, desc] of [
    [/PUBLISH_SETTINGS_REQUIRED/, '缺失可见范围拒绝'],
    [/TIKTOK_PRIVACY_LEVELS[\s\S]*?\.includes\(/, '可见范围枚举校验'],
    [/booleans\.brandContent\s*&&\s*privacyLevel\s*===\s*['"]SELF_ONLY['"]/, '品牌合作与仅自己可见互斥'],
    [/PUBLISH_SETTINGS_CONFLICT/, '互斥冲突错误码'],
  ]) {
    ctx.assert(pattern.test(prepareTtText), rule, policyFile, `prepareTikTokTarget 缺少${desc}`);
  }

  // 服务端受理期实时核验当前账号可见选项（7613/7660/7770/9185/9251/9417）：
  // 必须通过现有账号 API 在 DB 事务外只读核验、多目标按 profile 去重、失败关闭且零 PUBLIC_TO_EVERYONE 兜底
  const acctSvcFile = 'apps/server/src/channels/accounts/channel-accounts.service.ts';
  const batchSvcFile = 'apps/server/src/channels/publishing/publish-batch.service.ts';
  const { sf: acctSvcSf } = ctx.parse(acctSvcFile);
  const { sf: batchSvcSf } = ctx.parse(batchSvcFile);
  const accept = findMethod(findClass(batchSvcSf, 'PublishBatchService'), 'acceptInTransaction');
  ctx.assert(
    /privacyLevel:\s*typeof target\.options\.privacyLevel === 'string'\s*\?\s*target\.options\.privacyLevel\s*:\s*''/.test(sameText(accept, batchSvcSf)),
    rule, batchSvcFile, '账号实时核验须使用本次目标的可见范围',
  );

  ctx.assert(
    !collectStringLiterals(acctSvcSf).includes('PUBLIC_TO_EVERYONE'),
    rule,
    acctSvcFile,
    'channel-accounts.service.ts 严禁出现 PUBLIC_TO_EVERYONE 公开兜底字面量',
  );
  ctx.assert(
    !collectStringLiterals(batchSvcSf).includes('PUBLIC_TO_EVERYONE'),
    rule,
    batchSvcFile,
    'publish-batch.service.ts 严禁出现 PUBLIC_TO_EVERYONE 公开兜底字面量',
  );

  const acctCls = findClass(acctSvcSf, 'ChannelAccountsService');
  const readTtSettingsText = sameText(findMethod(acctCls, 'readTikTokPublishSettings'), acctSvcSf);
  const publicTtSettingsText = sameText(findMethod(acctCls, 'tiktokSettings'), acctSvcSf);
  ctx.assert(
    readTtSettingsText.includes('this.requireProvider()')
      && readTtSettingsText.includes('provider.tiktokSettings(')
      && readTtSettingsText.includes('TIKTOK_RECONNECT_REQUIRED')
      && readTtSettingsText.includes('providerUnavailable()')
      && publicTtSettingsText.includes('this.readTikTokPublishSettings('),
    rule,
    acctSvcFile,
    'ChannelAccountsService 必须经 readTikTokPublishSettings 统一调用现有账号 API 并失败关闭',
  );

  const batchCls = findClass(batchSvcSf, 'PublishBatchService');
  const acceptMethod = findMethod(batchCls, 'accept');
  const acceptText = sameText(acceptMethod, batchSvcSf);
  const acceptInTxMethod = findMethod(batchCls, 'acceptInTransaction');
  const acceptInTxCalls = collectCallNames(acceptInTxMethod);
  ctx.assert(
    !acceptInTxCalls.includes('readTikTokPublishSettings') && !acceptInTxCalls.includes('verifyTikTokTargets'),
    rule,
    batchSvcFile,
    'PublishBatchService.acceptInTransaction 不得在 DB 事务内发起外部 TikTok API 调用',
  );
  const idxPhase1 = acceptText.indexOf('this.tenantWrite.run(');
  const idxVerify = acceptText.indexOf('this.verifyTikTokTargets(');
  const idxPhase2 = idxVerify >= 0 ? acceptText.indexOf('this.tenantWrite.run(', idxVerify) : -1;
  ctx.assert(
    idxPhase1 >= 0 && idxVerify > idxPhase1 && idxPhase2 > idxVerify,
    rule,
    batchSvcFile,
    'PublishBatchService.accept 必须在两阶段短事务之间（事务外）调用 verifyTikTokTargets 实时核验',
  );

  const verifyTtText = sameText(findMethod(batchCls, 'verifyTikTokTargets'), batchSvcSf);
  for (const [pattern, desc] of [
    [/if\s*\(\s*!this\.channelAccounts\s*\)/, '缺失账号服务时失败关闭'],
    [/503\s*,\s*['"]CHANNEL_PROVIDER_UNAVAILABLE['"]/, '上游不可用返回 503 CHANNEL_PROVIDER_UNAVAILABLE'],
    [/profileRequests\.has\(\s*target\.upstreamProfileUsername\s*\)/, '多目标按 upstreamProfileUsername 去重避免重复调用'],
    [/readTikTokPublishSettings\(/, '调用现有账号 API readTikTokPublishSettings'],
    [/assertTikTokLiveConstraints\(/, '按实时账号选项校验可见范围'],
  ]) {
    ctx.assert(pattern.test(verifyTtText), rule, batchSvcFile, `PublishBatchService.verifyTikTokTargets 缺少${desc}`);
  }

  const assertLiveText = sameText(findFunction(batchSvcSf, 'assertTikTokLiveConstraints'), batchSvcSf);
  for (const [pattern, desc] of [
    [/!allowedPrivacy/, '空或非法可用选项时失败关闭'],
    [/503\s*,\s*['"]CHANNEL_PROVIDER_UNAVAILABLE['"]/, '空可用选项返回 503 CHANNEL_PROVIDER_UNAVAILABLE'],
    [/!allowedPrivacy\.includes\(/, '所选可见范围必须在当前账号可用枚举内'],
    [/409\s*,\s*['"]PUBLISH_SETTINGS_STALE['"]/, '不可用可见范围拒绝并返回 409 PUBLISH_SETTINGS_STALE'],
    [/PUBLISH_VIDEO_DURATION_INVALID/, '账号级视频时长上限校验'],
  ]) {
    ctx.assert(pattern.test(assertLiveText), rule, batchSvcFile, `assertTikTokLiveConstraints 缺少${desc}`);
  }

  const prepTargetText = sameText(findMethod(batchCls, 'prepareTarget'), batchSvcSf);
  ctx.assert(
    prepTargetText.includes('verified.authorizationId !== target.authorization_id')
      && prepTargetText.includes('verified.upstreamProfileUsername !== target.upstream_profile_username')
      && prepTargetText.includes('PUBLISH_SETTINGS_STALE')
      && prepTargetText.includes('assertTikTokLiveConstraints'),
    rule,
    batchSvcFile,
    'PublishBatchService.prepareTarget 必须在二阶段事务内复核 TikTok 授权/profile 一致性与实时可见范围',
  );

  ctx.stats.tiktok_privacy_protection = {
    executorPublicFallbackLiterals: 0,
    serverLiveVerificationOutsideTx: true,
  };
}

// ---------------------------------------------------------------------------
// 4. 删除状态机与未提交撤回契约
// ---------------------------------------------------------------------------

function checkDeletionAndWithdrawContract(ctx) {
  const rule = 'deletion_and_withdraw_contract';
  const migrationFile = 'apps/server/src/channels/persistence/publish-task-deletion-migration.ts';
  const viewFile = 'apps/server/src/channels/publishing/publish-result-view.ts';
  const resultRepoFile = 'apps/server/src/channels/publishing/publish-result.repository.ts';
  const resultSvcFile = 'apps/server/src/channels/publishing/publish-result.service.ts';
  const engagementRepoFile = 'apps/server/src/channels/engagement/post-engagement.repository.ts';

  const migText = ctx.read(migrationFile);
  const { sf: viewSf } = ctx.parse(viewFile);
  const { sf: repoSf } = ctx.parse(resultRepoFile);
  const { sf: svcSf } = ctx.parse(resultSvcFile);
  const engText = ctx.read(engagementRepoFile);

  // DDL CHECK 约束与 TS PublishDeleteState 联合类型完全一致
  const chkMatch = migText.match(/delete_state\s+IN\s*\(([^)]+)\)/i);
  const ddlStates = chkMatch
    ? chkMatch[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean)
    : null;
  let tsStates = null;
  ts.forEachChild(viewSf, (node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === 'PublishDeleteState' && ts.isUnionTypeNode(node.type)) {
      tsStates = node.type.types
        .map((t) => (ts.isLiteralTypeNode(t) && ts.isStringLiteralLike(t.literal) ? t.literal.text : null))
        .filter(Boolean);
    }
  });
  if (ctx.assert(ddlStates && ddlStates.length > 0 && tsStates && tsStates.length > 0, rule, migrationFile, '无法解析 delete_state CHECK 约束或 PublishDeleteState 类型')) {
    const parity = sameSet(ddlStates, tsStates);
    ctx.assert(
      parity.ok,
      rule,
      viewFile,
      `PublishDeleteState 与 publish_tasks_delete_state_chk 不一致: ${parity.diff.join(', ')}`,
    );
  }

  const repoCls = findClass(repoSf, 'PublishResultRepository');

  // 远程删帖仅限 facebook / x，必须 succeeded 且有 upstreamPostId
  const beginDeleteText = sameText(findMethod(repoCls, 'beginDeleteTask'), repoSf);
  for (const [pattern, desc] of [
    [/row\.status\s*!==\s*['"]succeeded['"]/, '仅允许已成功帖子删除'],
    [/row\.provider\s*!==\s*['"]facebook['"]\s*&&\s*row\.provider\s*!==\s*['"]x['"]/, '远程删帖严格限定 facebook/x'],
    [/PUBLISH_DELETE_UNSUPPORTED/, '不支持平台返回 PUBLISH_DELETE_UNSUPPORTED'],
    [/UPSTREAM_POST_ID_MISSING/, '缺平台帖子编号返回 UPSTREAM_POST_ID_MISSING'],
  ]) {
    ctx.assert(pattern.test(beginDeleteText), rule, resultRepoFile, `beginDeleteTask 缺少${desc}`);
  }

  // 旧人工标记只允许纠错，不能创建，也不能覆盖平台终态
  const manualDeleteText = sameText(findMethod(repoCls, 'setManualDeleteTask'), repoSf);
  for (const [pattern, desc] of [
    [/row\.provider\s*!==\s*['"]instagram['"]\s*&&\s*row\.provider\s*!==\s*['"]tiktok['"]/, '手动删除严格限定 instagram/tiktok'],
    [/PUBLISH_MANUAL_DELETE_UNSUPPORTED/, '非手动平台返回 PUBLISH_MANUAL_DELETE_UNSUPPORTED'],
    [/row\.delete_state\s*!==\s*['"]manual_deleted['"]/, '仅允许撤销 manual_deleted'],
    [/PUBLISH_DELETE_NOT_REVERSIBLE/, '系统删除不可恢复返回 PUBLISH_DELETE_NOT_REVERSIBLE'],
  ]) {
    ctx.assert(pattern.test(manualDeleteText), rule, resultRepoFile, `setManualDeleteTask 缺少${desc}`);
  }

  const manualServiceText = sameText(findMethod(findClass(svcSf, 'PublishResultService'), 'setManualDeleted'), svcSf);
  ctx.assert(/deleted\s*!==\s*false/.test(manualServiceText) &&
    !manualServiceText.includes('publish_task.marked_deleted') &&
    manualServiceText.includes('publish_task.unmarked_deleted'),
    rule, resultSvcFile, '旧接口须拒绝非显式 deleted:false，只记录撤销审计');
  ctx.assert(/!isAdmin\s*&&\s*row\.actor_id\s*!==\s*actorId/.test(manualDeleteText) &&
    !/SET\s+delete_state\s*=\s*'manual_deleted'/i.test(manualDeleteText) &&
    /SET\s+delete_state\s*=\s*NULL/i.test(manualDeleteText) &&
    /UPDATE\s+channels\.post_sync_state[\s\S]*metrics_next_sync_at[\s\S]*comments_next_sync_at/i.test(manualDeleteText),
    rule, resultRepoFile, '禁止创建人工删除标记，撤销须鉴权并按策略恢复同步');

  // completeDeleteTask 必须带 CAS 版本校验并清空 post_sync_state
  const completeDeleteText = sameText(findMethod(repoCls, 'completeDeleteTask'), repoSf);
  ctx.assert(
    /delete_state\s*=\s*'deleting'[\s\S]*?resource_version\s*=\s*\$5/.test(completeDeleteText)
      && /UPDATE\s+channels\.post_sync_state[\s\S]*?metrics_next_sync_at\s*=\s*NULL[\s\S]*?comments_next_sync_at\s*=\s*NULL[\s\S]*?lease_owner\s*=\s*NULL/.test(completeDeleteText),
    rule,
    resultRepoFile,
    'completeDeleteTask 缺少 CAS 校验或删后清空 post_sync_state 调度与租约',
  );

  // 未提交撤回：仅限 queued/preparing/uploading 且 submission_started_at IS NULL
  const withdrawable = stringArrayFromNode(findVarInitializer(repoSf, 'WITHDRAWABLE_STATUSES'));
  ctx.assert(
    withdrawable && sameSet(withdrawable, ['queued', 'preparing', 'uploading']).ok,
    rule,
    resultRepoFile,
    'WITHDRAWABLE_STATUSES 必须严格限定为 queued/preparing/uploading',
  );
  const withdrawText = sameText(findMethod(repoCls, 'withdrawTask'), repoSf);
  ctx.assert(
    /submission_started_at\s*!==\s*null/.test(withdrawText)
      && withdrawText.includes('PUBLISH_WITHDRAW_NOT_ALLOWED')
      && /UPDATE\s+channels\.publish_attempts[\s\S]*?submission_started_at\s+IS\s+NULL/.test(withdrawText),
    rule,
    resultRepoFile,
    'withdrawTask 必须在事务内拒绝已开始提交的任务并加 submission_started_at IS NULL 条件',
  );

  // 上游 404 也可能表示账号不可访问。远删只有 200 且明确成功时才可隐藏记录。
  const classifyFn = findFunction(svcSf, 'classifyUnpublishResponse');
  const branches = classifyFn?.body?.statements.filter(ts.isIfStatement) ?? [];
  const auth = branches.find(n => n.expression.getText(svcSf).includes('status === 401'));
  const success = branches.find(n =>
    /^status\s*===\s*200\s*&&\s*body\.success\s*===\s*true$/.test(n.expression.getText(svcSf)));
  ctx.assert(auth && success && auth.pos < success.pos && /httpStatus:\s*409/.test(auth.thenStatement.getText(svcSf)),
    rule, resultSvcFile, '远删须先处理 401/重新授权并映射为 409，再处理 200 成功响应');
  let terminalReturns = 0;
  function checkRemoteReturns(node) {
    if (ts.isReturnStatement(node)) {
      const kind = stringLiteralOf(objectProps(node.expression)?.get('kind'));
      if (kind === 'failed') return;
      terminalReturns++;
      ctx.assert(kind === 'deleted' && success && node.pos >= success.thenStatement.pos &&
        node.end <= success.thenStatement.end, rule, resultSvcFile,
        '远删成功只能从明确的 200 成功分支返回，404 等其他响应须视为失败');
    }
    ts.forEachChild(node, checkRemoteReturns);
  }
  if (classifyFn?.body) checkRemoteReturns(classifyFn.body);
  ctx.assert(terminalReturns === 1, rule, resultSvcFile, '远删分类必须有唯一成功出口');

  // 删帖后互动仓库阻断同步与写操作
  ctx.assert(
    /AND\s+task\.deleted_at\s+IS\s+NULL/.test(engText) && /if\s*\(\s*!taskRow\s*\|\|\s*taskRow\.deleted_at\s*\)/.test(engText),
    rule,
    engagementRepoFile,
    'PostEngagementRepository 必须在同步与互动写入路径过滤 task.deleted_at IS NULL',
  );

  ctx.stats.deletion_and_withdraw_contract = { deleteStates: ddlStates ?? [] };
}

// ---------------------------------------------------------------------------
// 5. 防发错账号、目标冻结与单次提交防重发
// ---------------------------------------------------------------------------

function checkAntiWrongAccountAndSubmission(ctx) {
  const rule = 'anti_wrong_account_submission';
  const executors = [
    ['apps/server/src/channels/publishing/facebook-publish.execution.ts', 'FacebookPublishExecution', 'facebook'],
    ['apps/server/src/channels/publishing/x-publish.execution.ts', 'XPublishExecution', 'x'],
    ['apps/server/src/channels/publishing/tiktok-publish.execution.ts', 'TikTokPublishExecution', 'tiktok'],
    ['apps/server/src/channels/publishing/instagram-publish.execution.ts', 'InstagramPublishExecution', 'instagram'],
    ['apps/server/src/channels/publishing/linkedin-publish.execution.ts', 'LinkedInPublishExecution', 'linkedin'],
  ];

  for (const [file, clsName, provider] of executors) {
    const { sf } = ctx.parse(file);
    const cls = findClass(sf, clsName);
    const decodeText = sameText(findMethod(cls, 'decodeTarget'), sf);
    const prepareText = sameText(findMethod(cls, 'prepare'), sf);
    const readStatusText = sameText(findMethod(cls, 'readStatus'), sf);

    ctx.assert(
      decodeText.includes('decryptPii(')
        && decodeText.includes('workspaceId')
        && decodeText.includes(`destinationPurpose('${provider}')`)
        && new RegExp(`decoded\\.provider\\s*!==\\s*['"]${provider}['"]`).test(decodeText),
      rule,
      file,
      `${clsName}.decodeTarget 必须按 workspaceId 与 destinationPurpose('${provider}') 解密并校验 decoded.provider`,
    );
    ctx.assert(
      /if\s*\(\s*requestId\s*!==\s*work\.attemptId\s*\)\s*return\s+invalidResult/.test(prepareText)
        && /if\s*\(\s*reply\.body\.request_id\s*!==\s*requestId\s*\)\s*return\s+invalidResult/.test(prepareText),
      rule,
      file,
      `${clsName}.prepare 必须校验 requestId === work.attemptId 与回执 request_id 一致`,
    );
    ctx.assert(
      /body\.request_id\s*!==\s*requestId/.test(readStatusText),
      rule,
      file,
      `${clsName}.readStatus 必须校验状态回执 request_id 一致`,
    );

    if (provider === 'linkedin') {
      const preflight = sameText(findMethod(cls, 'preflight'), sf);
      const map = sameText(findMethod(cls, 'mapPlatform'), sf);
      const history = sameText(findMethod(cls, 'historyMatches'), sf);
      ctx.assert(
        decodeText.includes('linkedinOrganizationId(decoded.destinationRef) !== decoded.destinationRef')
          && prepareText.includes('target_linkedin_page_id: target.destination')
          && preflight.includes('isLinkedInPageAvailable(profile, destination, signal)')
          && preflight.includes('if (!available) throw'),
        rule, file, 'LinkedIn 必须显式指定冻结的公司页，发送前验证主页权限和固定页',
      );
      ctx.assert(
        map.includes('...pageIds(body), ...pageIds(platform)')
          && map.includes('linkedinOrganizationId(id) !== target.destination')
          && map.includes('!pages.length && !await this.historyMatches(')
          && history.includes('row.request_id !== requestId')
          && history.includes('linkedinOrganizationId(row.target_linkedin_page_id) !== target.destination'),
        rule, file, 'LinkedIn 必须核对回执的主页，缺少主页时按原请求核对唯一历史记录',
      );
      const workerFile = 'apps/server/src/channels/publishing/publish-worker.service.ts';
      const worker = ctx.parse(workerFile).sf;
      const execute = sameText(findMethod(findClass(worker, 'PublishWorker'), 'execute'), worker);
      const check = execute.indexOf('await execution.preflight?.(work, signal)');
      ctx.assert(check >= 0 && check < execute.indexOf('await this.submission.markStarted(work)'),
        rule, workerFile, '发布执行器的目标预检必须先于提交标记');
    }
    if (provider === 'facebook') {
      const mapText = sameText(findMethod(cls, 'mapPlatform'), sf);
      ctx.assert(
        mapText.includes('!matchesPage(body, destination)') && mapText.includes('!matchesPage(platform, destination)'),
        rule,
        file,
        'FacebookPublishExecution.mapPlatform 必须双向校验 matchesPage 防止多 Page 归属错位',
      );
    }
  }

  // PublishBatchService.prepareTarget 账号状态与合同校验
  const batchSvcFile = 'apps/server/src/channels/publishing/publish-batch.service.ts';
  const { sf: batchSvcSf } = ctx.parse(batchSvcFile);
  const prepTargetText = sameText(findMethod(findClass(batchSvcSf, 'PublishBatchService'), 'prepareTarget'), batchSvcSf);
  for (const [pattern, desc] of [
    [/!target\.platform_enabled/, '平台开关检查'],
    [/target\.status\s*!==\s*['"]connected['"]/, '账号 connected 状态检查'],
    [/target\.unbound_at/, '未解绑检查'],
    [/target\.unbind_requested_at/, '未发起解绑检查'],
    [/target\.risk_status\s*===\s*['"]disabled['"]/, '未停用风险检查'],
    [/target\.health_status\s*===\s*['"]unavailable['"]/, '健康可用检查'],
    [/target\.authorization_status\s*!==\s*['"]connected['"]/, '授权有效检查'],
    [/destination_ref_ciphertext\?\.startsWith\(['"]enc:v2:['"]\)/, '加密目标引用格式检查'],
    [/target\.execution_adapter\s*!==\s*definition\.executionAdapter/, '执行适配器匹配检查'],
    [/target\.capability_version\s*!==\s*definition\.constraintVersion/, '执行合同版本匹配检查'],
  ]) {
    ctx.assert(pattern.test(prepTargetText), rule, batchSvcFile, `PublishBatchService.prepareTarget 缺少${desc}`);
  }

  // PublishingSubmissionService.markStarted 冻结授权与单次提交门禁
  const subFile = 'apps/server/src/channels/submission/publishing-submission.service.ts';
  const { sf: subSf } = ctx.parse(subFile);
  const markStartedText = sameText(findMethod(findClass(subSf, 'PublishingSubmissionService'), 'markStarted'), subSf);
  for (const [pattern, desc] of [
    [/account\.authorization_id\s*!==\s*task\.frozen_authorization_id/, '冻结 authorization_id 一致性校验（防换绑发错账号）'],
    [/task\?\.submitted[\s\S]*?already_submitted/, '已提交标记拦截'],
    [/channels\.publish_execution_contracts/, '执行合同表存在性校验'],
    [/submission_started_at\s+IS\s+NULL/, '未越界提交锁检查'],
    [/\(task\.created_at AT TIME ZONE 'UTC'\)::date <> \(now\(\) AT TIME ZONE 'UTC'\)::date AS quota_day_changed/, 'UTC 跨日判断'],
    [/ORDER BY scope_key FOR UPDATE\s*`,\s*\[scopes, task\.quota_day_changed\]/, '当日额度锁及跨日参数'],
    [/if\s*\(task\.quota_day_changed\)\s*reservedScopes\.push\(/, '仅跨日重新预占'],
    [/\(stamp\.at AT TIME ZONE 'UTC'\)::date = \(now\(\) AT TIME ZONE 'UTC'\)::date/, '提交标记与事务日期一致'],
    [/charged\.rowCount !== reservedScopes\.length\)\s*throw/, '扣减不完整时回滚'],
  ]) {
    ctx.assert(pattern.test(markStartedText), rule, subFile, `PublishingSubmissionService.markStarted 缺少${desc}`);
  }

  // 数据库层防重发唯一索引与不可变触发器
  const baselineFile = 'apps/server/src/channels/persistence/publishing-baseline.ts';
  const workerMigFile = 'apps/server/src/channels/persistence/publish-worker-migration.ts';
  const baselineText = ctx.read(baselineFile);
  const workerMigText = ctx.read(workerMigFile);
  ctx.assert(
    /CREATE\s+UNIQUE\s+INDEX\s+publish_attempts_submission_once_idx\s+ON\s+channels\.publish_attempts\s*\(\s*workspace_id\s*,\s*task_id\s*\)\s*WHERE\s+submission_started_at\s+IS\s+NOT\s+NULL/i.test(baselineText),
    rule,
    baselineFile,
    '缺少单任务单次提交唯一部分索引 publish_attempts_submission_once_idx',
  );
  ctx.assert(
    /CREATE\s+TRIGGER\s+publish_attempts_marker_immutable/i.test(workerMigText),
    rule,
    workerMigFile,
    '缺少提交标记不可变触发器 publish_attempts_marker_immutable',
  );

  ctx.stats.anti_wrong_account_submission = { executorsChecked: executors.length };
}

// ---------------------------------------------------------------------------
// 6. 渠道库租户表 SQL workspace_id 静态作用域门禁（channels.txt 6916）
// ---------------------------------------------------------------------------

/**
 * 经逐条审计批准的跨空间系统查询白名单（按相对路径 :: 类.方法 精确绑定）。
 * 仅允许：后台 Worker 跨空间领取/租约恢复/清理/同步、全局账号指纹去重（不泄露占用方）、
 * Webhook 归属反查与 /ops 运营总览统计。新增跨空间查询必须经安全审查后显式登记。
 */
const ALLOWED_CROSS_WORKSPACE_SQL = new Map([
  // 发布 Worker 领取与过期租约恢复
  ['publishing/publish-work.repository.ts::PublishWorkRepository.candidates', '发布 Worker 跨空间候选领取'],
  ['publishing/publish-work.repository.ts::PublishWorkRepository.recoverNextExpired', '发布 Worker 过期租约恢复'],
  // 全局账号指纹去重（409 DESTINATION_ALREADY_BOUND，不返回占用方）
  ['accounts/channel-connections.repository.ts::ChannelConnectionsRepository.select', '全局账号指纹防重占校验'],
  ['accounts/channel-connections.repository.ts::ChannelConnectionsRepository.bindDirectAccount', '直接绑定全局账号指纹防重占校验'],
  // 后台清理与过期回收 Worker
  ['accounts/channel-authorization-cleanup.service.ts::ChannelAuthorizationCleanup.tick', '过期授权候选批量清理'],
  ['accounts/channel-authorization-cleanup.service.ts::ChannelAuthorizationCleanup.claim', '待清理授权跨空间领取'],
  ['assets/channel-asset.repository.ts::ChannelAssetRepository.claimCleanup', '待回收素材跨空间领取'],
  ['assets/channel-asset.repository.ts::ChannelAssetRepository.markOrphanVerifiedForCleanup', '孤立素材宽限期巡检'],
  ['cleanup/channel-cleanup.repository.ts::ChannelCleanupRepository.tick', '空间清理任务跨空间领取'],
  ['runtime/channel-runtime.repository.ts::ChannelRuntimeRepository.reclaimExpiredAccountLeases', '过期账号租约全局回收'],
  // /ops 运营总览只读统计（受 OpsGuard 保护）
  ['runtime/channel-runtime.repository.ts::ChannelRuntimeRepository.getWorkspacesOverview', '/ops 全空间运行态只读总览'],
  // 互动同步 Worker 与 Webhook 账号反查
  ['engagement/post-engagement.repository.ts::PostEngagementRepository.backfillMissingSyncStates', '互动同步状态回填'],
  ['engagement/post-engagement.repository.ts::PostEngagementRepository.backfillMissingSyncStatesForProfile', '按上游 profile 回填互动同步状态'],
  ['engagement/post-engagement.repository.ts::PostEngagementRepository.claimNextDueMetric', '指标同步 Worker 跨空间领取'],
  ['engagement/post-engagement.repository.ts::PostEngagementRepository.claimNextDueComment', '评论同步 Worker 跨空间领取'],
  ['engagement/post-engagement.repository.ts::PostEngagementRepository.findTaskByUpstreamPost', 'Webhook 上游帖子反查归属空间'],
  ['engagement/post-engagement.repository.ts::PostEngagementRepository.hasRecentUnindexedTaskForProfile', 'Webhook 上游 profile 近时任务核查'],
  ['engagement/post-engagement.repository.ts::PostEngagementRepository.applyWebhookBindingChange', '已验签授权失效或断开事件按唯一 Upload-Post profile 反查工作空间'],
  ['engagement/post-engagement.repository.ts::PostEngagementRepository.listTikTokAccountsNeedingCapabilityCheck', 'TikTok 账号能力巡检'],
  // 聊天 Worker、暂存孤儿清理与 Webhook 空间反查
  ['chat/chat-command.repository.ts::ChatCommandRepository.recordStaleStagingOrphans', '聊天 7 天孤儿暂存巡检登记'],
  ['chat/chat-command.repository.ts::ChatCommandRepository.chatStagingWorkspaceIds', '聊天暂存空间巡检'],
  ['chat/chat-command.repository.ts::ChatCommandRepository.claimStagingOrphans', '聊天孤儿暂存领取'],
  ['chat/chat-command.repository.ts::ChatCommandRepository.markStagingOrphanCleaned', '按孤儿主键标记已清理'],
  ['chat/chat-command.repository.ts::ChatCommandRepository.markStagingOrphanFailed', '按孤儿主键记录清理失败'],
  ['chat/chat-delivery.repository.ts::ChatDeliveryRepository.claimCommand', '聊天命令 Worker 跨空间领取'],
  ['chat/chat-delivery.repository.ts::ChatDeliveryRepository.recoverExpiredCommands', '聊天命令过期租约恢复'],
  ['chat/chat-delivery.repository.ts::ChatDeliveryRepository.renewLeases', '按 worker 租约批量续租'],
  ['chat/chat-delivery.repository.ts::ChatDeliveryRepository.claimDelivery', '聊天投递 Worker 跨空间领取'],
  ['chat/chat-delivery.repository.ts::ChatDeliveryRepository.recoverExpiredDeliveries', '聊天投递过期租约恢复'],
  ['chat/chat-delivery.repository.ts::ChatDeliveryRepository.reconcileUnqueuedAcceptedCommands', '未入队聊天命令对账补偿'],
  ['chat/chat-delivery.repository.ts::ChatDeliveryRepository.listTerminalQuoteSyncCandidates', '终态引用同步候选扫描'],
  ['chat/chat-read.repository.ts::ChatReadRepository.findWorkspaceByChatwootAccount', 'Webhook Chatwoot 账号反查空间'],
  ['chat/chat-read.repository.ts::ChatReadRepository.findActiveWhatsappAccountWorkspace', 'Webhook WhatsApp 账号反查空间'],
  ['chat/chat-read.repository.ts::ChatReadRepository.claimDueReceipts', 'Webhook 待恢复回执跨空间领取'],
  // 个人 WhatsApp 解绑恢复 Worker
  ['whatsapp/personal-whatsapp.repository.ts::PersonalWhatsappRepository.listPendingUnbinds', '个人 WhatsApp 待恢复解绑扫描'],
]);

function walkTsFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const rel = prefix ? posix.join(prefix, entry.name) : entry.name;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full, rel));
    } else if (entry.name.endsWith('.ts')) {
      out.push(rel);
    }
  }
  return out;
}

function resolveSqlString(node, constStrings) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    let out = node.head.text;
    for (const span of node.templateSpans) {
      if (ts.isIdentifier(span.expression) && constStrings.has(span.expression.text)) {
        out += constStrings.get(span.expression.text);
      } else {
        out += ' ${EXPR} ';
      }
      out += span.literal.text;
    }
    return out;
  }
  if (ts.isIdentifier(node) && constStrings.has(node.text)) return constStrings.get(node.text);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = resolveSqlString(node.left, constStrings);
    const right = resolveSqlString(node.right, constStrings);
    if (left !== null || right !== null) return (left ?? '') + (right ?? '');
  }
  return null;
}

function enclosingOwner(node) {
  let cur = node;
  let method = null;
  let cls = null;
  let methodNode = null;
  while (cur) {
    if (!method && (ts.isMethodDeclaration(cur) || ts.isFunctionDeclaration(cur))) {
      method = cur.name && ts.isIdentifier(cur.name) ? cur.name.text : '<anon>';
      methodNode = cur;
    }
    if (!cls && ts.isClassDeclaration(cur)) {
      cls = cur.name?.text ?? '<anon>';
    }
    cur = cur.parent;
  }
  return { key: cls ? `${cls}.${method ?? '<top>'}` : (method ?? '<top>'), methodNode };
}

function conditionsArrayHasWorkspacePredicate(methodNode, sf) {
  if (!methodNode) return false;
  let found = false;
  function visit(n) {
    if (found) return;
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === 'conditions' && n.initializer) {
      const items = stringArrayFromNode(n.initializer);
      if (items && items.some((item) => /\bworkspace_id\s*=\s*\$\d+/i.test(item))) {
        found = true;
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(methodNode);
  return found;
}

function checkChannelSqlWorkspaceScope(ctx) {
  const rule = 'channel_sql_workspace_scope';
  const channelsRel = 'apps/server/src/channels';
  const channelsAbs = join(ctx.root, channelsRel);
  const allRelFiles = walkTsFiles(channelsAbs).sort();

  // 1. 从 persistence DDL 动态提取所有含 workspace_id 列的 channels.* 表
  const tenantTables = new Set();
  for (const rel of allRelFiles) {
    if (!rel.startsWith('persistence/')) continue;
    const text = ctx.read(posix.join(channelsRel, rel));
    const re = /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+channels\.([a-z0-9_]+)\s*\(([\s\S]*?)\);/gi;
    let m;
    while ((m = re.exec(text))) {
      if (/\bworkspace_id\b/i.test(m[2])) {
        tenantTables.add(m[1].toLowerCase());
      }
    }
  }
  ctx.assert(tenantTables.size >= 30, rule, `${channelsRel}/persistence`, `解析到的租户表数量异常 (${tenantTables.size})`);

  // 2. 扫描 channels/ 下所有非迁移代码中的租户表 SELECT/UPDATE/DELETE SQL
  let scopedCount = 0;
  let allowlistedCount = 0;
  const usedAllowlistKeys = new Set();

  function stripSqlComments(sql) {
    return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/--[^\n]*/g, ' ');
  }

  function inspectSqlLiteral(rel, fullRel, sf, node, sqlText) {
    const trimmed = stripSqlComments(sqlText).trim();
    if (!trimmed) return;
    // 跳过 DDL；对 SELECT/UPDATE/DELETE 及带 FROM 的 INSERT ... SELECT 均核查作用域
    if (/^(?:CREATE|ALTER|DROP|GRANT|REVOKE)\b/i.test(trimmed)) return;
    const isSelectUpdateDelete = /^(?:WITH\b[\s\S]*?\b)?(SELECT|UPDATE|DELETE)\b/i.test(trimmed);
    const isInsertSelectFrom = /^INSERT\s+INTO\b[\s\S]*?\bSELECT\b[\s\S]*?\bFROM\s+channels\./i.test(trimmed);
    if (!isSelectUpdateDelete && !isInsertSelectFrom) return;
    const refSource = isInsertSelectFrom ? trimmed.slice(trimmed.search(/\bSELECT\b/i)) : trimmed;
    const refs = [...refSource.matchAll(/\bchannels\.([a-z0-9_]+)\b/gi)]
      .map((m) => m[1].toLowerCase())
      .filter((t) => tenantTables.has(t));
    if (refs.length === 0) return;

    const { key: owner, methodNode } = enclosingOwner(node);
    const hasDirectWorkspaceParam = /\bworkspace_id\s*=\s*\$\d+/i.test(trimmed);
    const hasVerifiedConditions =
      /\bconditions\.join\s*\(\s*['"]\s*AND\s*['"]\s*\)/.test(sameText(node, sf))
      && conditionsArrayHasWorkspacePredicate(methodNode, sf);

    if (hasDirectWorkspaceParam || hasVerifiedConditions) {
      scopedCount += 1;
      return;
    }

    const allowKey = `${rel}::${owner}`;
    if (ALLOWED_CROSS_WORKSPACE_SQL.has(allowKey)) {
      usedAllowlistKeys.add(allowKey);
      allowlistedCount += 1;
      return;
    }

    const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
    ctx.fail(
      rule,
      `${fullRel}:${line}`,
      `租户表 [${[...new Set(refs)].join(', ')}] 的 SQL (${owner}) 缺少 workspace_id = $n 谓词且未登记跨空间系统白名单`,
    );
  }

  for (const rel of allRelFiles) {
    if (rel.startsWith('persistence/') && (rel.endsWith('-migration.ts') || rel.endsWith('-baseline.ts'))) {
      continue;
    }
    const fullRel = posix.join(channelsRel, rel);
    const { sf } = ctx.parse(fullRel);

    const constStrings = new Map();
    (function collectConsts(n) {
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) {
        const val = resolveSqlString(n.initializer, constStrings);
        if (val !== null) constStrings.set(n.name.text, val);
      }
      ts.forEachChild(n, collectConsts);
    })(sf);

    const inspectedNodes = new Set();

    (function visit(n) {
      // A) 直接调用 *.query(sql, ...)
      if (
        ts.isCallExpression(n)
        && ts.isPropertyAccessExpression(n.expression)
        && n.expression.name.text === 'query'
        && n.arguments.length >= 1
      ) {
        const arg = n.arguments[0];
        const sqlText = resolveSqlString(arg, constStrings);
        if (sqlText !== null) {
          inspectedNodes.add(arg);
          inspectSqlLiteral(rel, fullRel, sf, arg, sqlText);
        }
      }
      // B) 赋值给 sql 变量或映射表的 SQL 模板/字符串（如 switch 分支 sql = `UPDATE ...`、resourceLookups）
      if (
        (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(n.left) && n.left.text === 'sql')
        || (ts.isPropertyAssignment(n) && (ts.isStringLiteralLike(n.initializer) || ts.isTemplateExpression(n.initializer)))
      ) {
        const target = ts.isBinaryExpression(n) ? n.right : n.initializer;
        if (!inspectedNodes.has(target)) {
          const sqlText = resolveSqlString(target, constStrings);
          if (sqlText !== null) {
            inspectedNodes.add(target);
            inspectSqlLiteral(rel, fullRel, sf, target, sqlText);
          }
        }
      }
      ts.forEachChild(n, visit);
    })(sf);
  }

  // 双向门禁：白名单中不得有失效条目
  for (const [allowKey, reason] of ALLOWED_CROSS_WORKSPACE_SQL) {
    if (!usedAllowlistKeys.has(allowKey)) {
      ctx.fail(rule, 'scripts/check-publish-contracts.mjs', `过时的跨空间 SQL 白名单项未命中: ${allowKey} (${reason})`);
    }
  }

  // 事件路由工作空间隔离门禁（审计项 6916）：ChannelChanges / readChannelEvent / Subscriber / Bridge / RealtimeEventsService
  const changesFile = 'apps/server/src/channels/events/channel-changes.service.ts';
  const { sf: changesSf } = ctx.parse(changesFile);
  const changesCls = findClass(changesSf, 'ChannelChanges');
  for (const evMethod of ['batch', 'chatConversation', 'chatMessage', 'account', 'task']) {
    const m = findMethod(changesCls, evMethod);
    const txt = sameText(m, changesSf);
    ctx.assert(
      m && m.parameters[0]?.name?.getText(changesSf) === 'workspaceId' && txt.includes('this.publisher.publish(workspaceId'),
      rule, changesFile, `ChannelChanges.${evMethod} 必须显式接收并透传 workspaceId 路由事件`,
    );
  }
  const taskEventText = sameText(findMethod(changesCls, 'task'), changesSf);
  ctx.assert(
    /batch\.workspace_id\s*=\s*task\.workspace_id/.test(taskEventText)
      && /WHERE\s+task\.workspace_id\s*=\s*\$1\s+AND\s+task\.id\s*=\s*\$2/.test(taskEventText),
    rule, changesFile, 'ChannelChanges.task 必须按 workspace_id 联表并过滤任务与批次',
  );
  const eventCodecFile = 'apps/server/src/channels/events/channel-event.ts';
  const readEventText = sameText(findFunction(ctx.parse(eventCodecFile).sf, 'readChannelEvent'), ctx.parse(eventCodecFile).sf);
  ctx.assert(
    readEventText.includes('!channelWorkspaceId(workspaceId)') && readEventText.includes('!isResource(resourceType)'),
    rule, eventCodecFile, 'readChannelEvent 必须严格校验 workspaceId UUID 与资源类型白名单',
  );
  const subscriberFile = 'apps/server/src/channels/events/channel-event-subscriber.service.ts';
  const { sf: subscriberSf } = ctx.parse(subscriberFile);
  const subscriber = sameText(findClass(subscriberSf, 'ChannelEventSubscriber'), subscriberSf);
  ctx.assert(
    subscriber.includes('readChannelEvent(raw)') && /publishChannel\(\s*workspaceId\b/.test(subscriber)
      && subscriber.includes("fromEvent(connection, 'ready')") && subscriber.includes('connection.subscribe(channelEventTopic)'),
    rule, subscriberFile, 'ChannelEventSubscriber 必须等连接就绪后订阅，经 readChannelEvent 解析并按 workspaceId 路由到本空间',
  );
  const channelsModule = 'apps/server/src/channels/channels.module.ts';
  const sharedEvents = 'apps/server/src/channels/events/channel-events.module.ts';
  ctx.assert(
    /providers\s*:\s*\[[^\]]*\bChannelEventSubscriber\b/s.test(ctx.read(channelsModule))
      && !/\b(ChannelRealtimeBridge|ChannelEventSubscriber)\b/.test(ctx.read(sharedEvents))
      && !/\bChannelRealtimeBridge\b/.test(ctx.read(channelsModule)),
    rule, channelsModule, '渠道事件只在 Web 入口注册一个订阅者，共享发布模块不应再次订阅',
  );
  const realtimeFile = 'apps/server/src/tenant/realtime-events.service.ts';
  const { sf: rtSf } = ctx.parse(realtimeFile);
  const rtCls = findClass(rtSf, 'RealtimeEventsService');
  const deliverFrameText = sameText(findMethod(rtCls, 'deliverChannelFrame'), rtSf);
  ctx.assert(
    deliverFrameText.includes('this.clientsByWorkspace.get(workspaceId)')
      && deliverFrameText.includes('this.findValidClients(workspaceId, channels)'),
    rule, realtimeFile, 'RealtimeEventsService.deliverChannelFrame 必须限定在当前 workspaceId 桶内并复核有效会话',
  );

  ctx.stats.channel_sql_workspace_scope = {
    tenantTables: tenantTables.size,
    scopedQueries: scopedCount,
    allowlistedSystemQueries: allowlistedCount,
    allowlistEntries: ALLOWED_CROSS_WORKSPACE_SQL.size,
    eventRoutingChecked: 5,
  };
}

// 7. 发布页和发布记录。用工作树已有的 Vue 编译器解析实际指令和插值，忽略注释。
function checkPublishingUi(ctx) {
  const rule = 'publishing_ui';
  const { parse } = createRequire(new URL('../apps/web/package.json', import.meta.url))('vue/compiler-sfc');
  const editor = 'apps/web/src/views/channels/publishing.vue';
  const history = 'apps/web/src/views/channels/publishing-history.vue';
  function component(file) {
    const { descriptor, errors } = parse(ctx.read(file), { filename: file });
    if (errors.length || !descriptor.scriptSetup || !descriptor.template?.ast) {
      throw new UsageError(file + ': 无法解析发布界面');
    }
    const sf = ts.createSourceFile(file + '.ts', descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true);
    if (sf.parseDiagnostics.length) throw new UsageError(file + ': TypeScript 语法解析失败');
    return { sf, template: descriptor.template.ast };
  }
  const { sf, template } = component(editor);
  const historyPage = component(history);
  function nodes(root) {
    return [root, ...(root.children ?? []).flatMap(nodes)];
  }
  const directive = (node, name, arg) => node.props?.find(p =>
    p.name === name && p.arg?.content === arg)?.exp?.content;
  const hasLabel = (node, key) => nodes(node).some(n => {
    const expression = n.type === 5 ? n.content.content : directive(n, 'bind', 'message');
    if (!expression) return false;
    const value = ts.createSourceFile('label.ts', expression, ts.ScriptTarget.Latest);
    return collectStringLiterals(value).includes('gainosChannels.' + key);
  });

  const loader = findFunction(sf, 'loadTikTokSettings');
  const states = [];
  function visit(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isPropertyAccessExpression(node.left) && node.left.expression.getText(sf) === 'tiktokState' &&
        node.left.name.text === 'value') {
      const fields = objectProps(node.right);
      const mode = stringLiteralOf(fields?.get('mode'));
      const options = fields?.get('options');
      states.push(mode);
      const accountOptions = options && ts.isPropertyAccessExpression(options) && options.name.text === 'privacyLevelOptions';
      ctx.assert(mode === 'ready' ? accountOptions : stringArrayFromNode(options)?.length === 0,
        rule, editor, 'TikTok 仅可在账号设置就绪后提供该账号返回的可见范围');
    }
    ts.forEachChild(node, visit);
  }
  if (loader) visit(loader);
  ctx.assert(sameSet(states, ['loading', 'ready', 'blocked']).ok, rule, editor, 'TikTok 设置不可用时必须阻止提交，不能降级为预置可见范围');

  const defaultMaxVideoBytes = numberLiteralOf(findVarInitializer(sf, 'defaultMaxVideoBytes'));
  ctx.assert(
    defaultMaxVideoBytes === 100_000_000,
    rule,
    editor,
    `publishing.vue defaultMaxVideoBytes 必须保持已确认的 100_000_000 字节上限（当前 ${defaultMaxVideoBytes}）`,
  );
  const validateXLinksText = sameText(findFunction(sf, 'validateXLinksClient'), sf);
  ctx.assert(
    validateXLinksText.includes('linksNotSupported')
      && !/\.replace\s*\(\s*urlGlobal/.test(validateXLinksText),
    rule,
    editor,
    'publishing.vue validateXLinksClient 必须在未开通官网链接时硬拦截且不得静默删链',
  );

  const modal = nodes(template).find(n => n.tag === 'Modal' && directive(n, 'on', 'ok') === 'confirmPublish');
  ctx.assert(modal && nodes(modal).some(n => /\bplatform\.provider\s*===?\s*['"]instagram['"]/.test(directive(n, 'if')) &&
    hasLabel(n, 'publishing.igAiImmutableHint')), rule, editor, '发布确认弹窗缺少 Instagram AI 标识不可修改提醒');
  const elements = nodes(historyPage.template);
  const buttons = elements.filter(n => n.tag === 'button');
  const remote = buttons.filter(n => hasLabel(n, 'history.deletePost'));
  const providers = [];
  function readProviders(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken &&
        ts.isPropertyAccessExpression(node.left) && node.left.name.text === 'provider') {
      providers.push(stringLiteralOf(node.right));
    }
    ts.forEachChild(node, readProviders);
  }
  const predicate = findFunction(historyPage.sf, 'isRemoteDeletable');
  if (predicate) readProviders(predicate);
  const guards = directive(remote[0] ?? {}, 'if')?.split('&&').map(s => s.trim()) ?? [];
  ctx.assert(sameSet(providers, ['facebook', 'x']).ok && remote.length === 1 &&
    sameSet(guards, ['row.isRemoteDeletable', 'row.canManage']).ok &&
    directive(remote[0], 'on', 'click') === 'openDeleteModal(row.task)' &&
    elements.some(n => n.tag === 'Modal' && directive(n, 'on', 'ok') === 'confirmRemoteDelete') &&
    collectCallNames(findFunction(historyPage.sf, 'confirmRemoteDelete')).includes('deletePost'),
    rule, history, '远程删帖必须限制为 Facebook/X、有管理权限并经二次确认');
  ctx.assert(!buttons.some(n => hasLabel(n, 'history.manualDeleteConfirm') || hasLabel(n, 'history.taskDetails')) &&
    elements.some(n => n.tag === 'a' && directive(n, 'bind', 'href') === 'row.task.resultUrl'),
    rule, history, '保留原帖链接，菜单不得重复显示发布详情或新增人工删除标记');
  const undo = buttons.filter(n => hasLabel(n, 'history.undoManualDelete'));
  const undoGuards = directive(undo[0] ?? {}, 'if')?.split('&&').map(s => s.trim()) ?? [];
  const undoFn = findFunction(historyPage.sf, 'askUndoManualDelete');
  const markerCalls = [];
  function readMarkerCalls(node) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'setManualDeleted') markerCalls.push(node);
    ts.forEachChild(node, readMarkerCalls);
  }
  readMarkerCalls(historyPage.sf);
  ctx.assert(undo.length === 1 && undoGuards.includes('row.canManage') &&
    undoGuards.includes("row.task.deleteState === 'manual_deleted'") &&
    directive(undo[0], 'on', 'click') === 'askUndoManualDelete(row.task)' &&
    markerCalls.length === 1 && markerCalls[0].arguments[1]?.kind === ts.SyntaxKind.FalseKeyword &&
    collectCallNames(undoFn).includes('setManualDeleted') && !collectCallNames(undoFn).includes('deletePost') &&
    collectStringLiterals(findFunction(historyPage.sf, 'taskStatusBadge')).includes('gainosChannels.history.manualDeletedBadge'),
    rule, history, '仅允许管理者撤销既有人工标记，禁止发起远程删除，保留用户确认归因');
  const panelFile = 'apps/web/src/views/channels/platform-settings-panel.vue';
  const panelPage = component(panelFile);
  ctx.assert(
    nodes(panelPage.template).some(n => hasLabel(n, 'publishing.igPaidAppOnlyNote')),
    rule, panelFile, 'Instagram 平台设置面板缺少商业合作（Paid Partnership）App 内设置说明',
  );
  for (const [lang, attribution] of [['zh-CN', /用户确认/], ['en-US', /user.confirmed|confirmed by (?:the )?user/i]]) {
    const file = 'apps/web/src/locales/langs/' + lang + '/gainosChannels.json';
    const messages = JSON.parse(ctx.read(file));
    ctx.assert(attribution.test(messages.history?.manualDeletedBadge) && messages.history?.undoManualDeleteContent?.includes('{platform}') &&
      messages.publishing?.igAiImmutableHint?.trim() && messages.publishing?.igPaidAppOnlyNote?.trim(),
      rule, file, '历史人工标记需注明用户确认及撤销涉及的平台，Instagram 需有 AI 标识不可修改提醒与商业合作说明');
  }
  ctx.stats.publishing_ui = { settingsStates: states, locales: 2 };
}

// ---------------------------------------------------------------------------
// 8. 租户审计页发布动作筛选与操作人脱敏可追溯展示（7623 / 7747 / 7551）
// ---------------------------------------------------------------------------

function lookupLocalePath(bundle, dotPath) {
  let cur = bundle;
  for (const part of dotPath.split('.')) {
    if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return null;
    cur = cur[part];
  }
  return typeof cur === 'string' && cur.trim().length > 0 ? cur : null;
}

function checkPublishAuditUi(ctx, target = 'web') {
  const rule = 'publish_audit_ui';

  // 1. 收集服务端 publishing/ 写入租户主库审计的全部 publish_* 动作
  const serviceFiles = [
    'apps/server/src/channels/publishing/publish-batch.service.ts',
    'apps/server/src/channels/publishing/publish-result.service.ts',
    'apps/server/src/channels/publishing/publish-draft.service.ts',
  ];
  const serverActions = new Set();
  for (const file of serviceFiles) {
    const { sf } = ctx.parse(file);
    for (const lit of collectStringLiterals(sf)) {
      if (/^publish_(?:batch|task|draft)\.[a-z_]+$/.test(lit)) {
        serverActions.add(lit);
      }
    }
  }
  ctx.assert(
    serverActions.size >= 6,
    rule,
    'apps/server/src/channels/publishing',
    `服务端发布审计动作解析异常（仅找到 ${serverActions.size} 项）`,
  );

  // 2. 核实租户审计控制器仍仅限管理员且按当前空间隔离（存在时检查）
  const auditCtrlFile = 'apps/server/src/tenant/audit.controller.ts';
  if (existsSync(join(ctx.root, auditCtrlFile))) {
    const { sf: ctrlSf } = ctx.parse(auditCtrlFile);
    const ctrlCls = findClass(ctrlSf, 'AuditController');
    ctx.assert(
      ctrlCls && hasGuardDecorator(ctrlCls, 'TenantGuard') && hasGuardDecorator(ctrlCls, 'AdminGuard'),
      rule,
      auditCtrlFile,
      'AuditController 必须保持 @UseGuards(TenantGuard, AdminGuard) 仅管理员可查',
    );
    const listText = sameText(findMethod(ctrlCls, 'list'), ctrlSf);
    ctx.assert(
      /realm:\s*['"]tenant['"]/.test(listText) && /workspaceId:\s*tenant\.workspaceId/.test(listText),
      rule,
      auditCtrlFile,
      'AuditController.list 必须按 realm=tenant 与当前 workspaceId 隔离',
    );
  }

  if (target === 'web-next') return checkNextAudit(ctx, serverActions);
  const { parse } = createRequire(new URL('../apps/web/package.json', import.meta.url))('vue/compiler-sfc');
  // 3. 解析 audit.vue 的 script 与 template
  const auditFile = 'apps/web/src/views/settings/audit.vue';
  const raw = ctx.read(auditFile);
  const { descriptor, errors } = parse(raw, { filename: auditFile });
  if (errors.length || !descriptor.scriptSetup || !descriptor.template?.ast) {
    throw new UsageError(auditFile + ': 无法解析审计页面');
  }
  const sf = ts.createSourceFile(auditFile + '.ts', descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true);
  if (sf.parseDiagnostics.length) throw new UsageError(auditFile + ': TypeScript 语法解析失败');

  const knownActions = stringArrayFromNode(findVarInitializer(sf, 'KNOWN_ACTIONS')) ?? [];
  const missingActions = [...serverActions].sort().filter((a) => !knownActions.includes(a));
  ctx.assert(
    missingActions.length === 0,
    rule,
    auditFile,
    `audit.vue KNOWN_ACTIONS 缺少发布审计动作: ${missingActions.join(', ')}`,
  );

  const actionKeyMap = objectProps(findVarInitializer(sf, 'ACTION_KEY_MAP'));
  ctx.assert(Boolean(actionKeyMap), rule, auditFile, 'audit.vue 缺少 ACTION_KEY_MAP 动作文案映射');

  // 4. 校验双语文案键完整且非空
  const locales = {};
  for (const lang of ['zh-CN', 'en-US']) {
    const gainosFile = `apps/web/src/locales/langs/${lang}/gainos.json`;
    const gainosP0File = `apps/web/src/locales/langs/${lang}/gainosP0.json`;
    const gainos = JSON.parse(ctx.read(gainosFile));
    const gainosP0 = existsSync(join(ctx.root, gainosP0File)) ? JSON.parse(ctx.read(gainosP0File)) : null;
    locales[lang] = { gainos, gainosP0, gainosFile };
    for (const reqKey of ['audit.actor', 'audit.actorCurrentUser', 'audit.actorMember', 'audit.actorSystem']) {
      const val = lookupLocalePath(gainos, reqKey);
      ctx.assert(Boolean(val), rule, gainosFile, `缺少审计操作人双语键 gainos.${reqKey}`);
      if ((reqKey === 'audit.actorCurrentUser' || reqKey === 'audit.actorMember') && val) {
        ctx.assert(val.includes('{id}'), rule, gainosFile, `gainos.${reqKey} 必须包含 {id} 占位符`);
      }
    }
  }

  if (actionKeyMap) {
    for (const action of [...serverActions].sort()) {
      const i18nKey = stringLiteralOf(actionKeyMap.get(action));
      if (!ctx.assert(Boolean(i18nKey), rule, auditFile, `ACTION_KEY_MAP 缺少 ${action} 的文案键`)) continue;
      for (const lang of ['zh-CN', 'en-US']) {
        const { gainos, gainosP0, gainosFile } = locales[lang];
        let resolved = null;
        if (i18nKey.startsWith('gainos.')) {
          resolved = lookupLocalePath(gainos, i18nKey.slice('gainos.'.length));
        } else if (i18nKey.startsWith('gainosP0.') && gainosP0) {
          resolved = lookupLocalePath(gainosP0, i18nKey.slice('gainosP0.'.length));
        }
        ctx.assert(Boolean(resolved), rule, gainosFile, `${lang} 缺少 ${action} 对应文案键 ${i18nKey}`);
      }
    }
  }

  // 5. 校验表格列、操作人脱敏格式化函数、CSV 导出与模板无原始 actorId 泄露
  const columnsText = sameText(findVarInitializer(sf, 'columns'), sf);
  ctx.assert(
    /key:\s*['"]actorId['"]/.test(columnsText)
      && /dataIndex:\s*['"]actorId['"]/.test(columnsText)
      && columnsText.includes('gainos.audit.actor'),
    rule,
    auditFile,
    'audit.vue columns 必须包含 actorId 操作人列并使用 gainos.audit.actor 标题',
  );

  const actorFn = findFunction(sf, 'actorLabel');
  const actorFnText = sameText(actorFn, sf);
  ctx.assert(
    Boolean(actorFn)
      && actorFnText.includes('maskEmailLocalPart')
      && actorFnText.includes('gainos.audit.actorMember')
      && actorFnText.includes('gainos.audit.actorSystem')
      && /\.slice\(/.test(actorFnText)
      && !/return\s+(?:raw|actorId|lower)\s*;/.test(actorFnText),
    rule,
    auditFile,
    'audit.vue actorLabel 必须对 UUID/邮箱/系统操作人脱敏格式化，不得直接返回原始 actorId',
  );

  const exportCsvText = sameText(findFunction(sf, 'exportCsv'), sf);
  ctx.assert(
    exportCsvText.includes('gainos.audit.actor') && exportCsvText.includes('actorLabel(entry.actorId)'),
    rule,
    auditFile,
    'audit.vue exportCsv 必须导出脱敏后的操作人列（actorLabel(entry.actorId)）',
  );

  const tplNodes = (function walk(n) {
    return [n, ...(n.children ?? []).flatMap(walk)];
  })(descriptor.template.ast);
  const directive = (node, name, arg) => node.props?.find((p) => p.name === name && p.arg?.content === arg)?.exp?.content;
  const actorBranch = tplNodes.find((n) => /column\.key\s*===\s*['"]actorId['"]/.test(directive(n, 'else-if') ?? directive(n, 'if') ?? ''));
  ctx.assert(
    Boolean(actorBranch) && actorBranch.loc.source.includes('actorLabel(record.actorId)'),
    rule,
    auditFile,
    'audit.vue 表格模板必须通过 actorLabel(record.actorId) 渲染操作人列',
  );
  const templateContent = descriptor.template.content;
  ctx.assert(
    !/\{\{\s*record\.actorId\s*\}\}/.test(templateContent)
      && !/:title\s*=\s*"[^"]*record\.actorId/.test(templateContent),
    rule,
    auditFile,
    'audit.vue 模板不得直接展示或通过 :title 暴露原始 record.actorId 内部标识',
  );

  ctx.stats.publish_audit_ui = {
    serverPublishActions: serverActions.size,
    knownActions: knownActions.length,
    locales: 2,
  };
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

function checkNextPublishing(ctx) {
  const file = 'apps/web-next/src/domains/social/publish-guards.ts';
  const viewFile = 'apps/web-next/src/views/social/SocialView.vue';
  const { text, sf } = ctx.parse(file);
  const editor = ctx.read(viewFile);
  const history = ctx.read('apps/web-next/src/views/social/SocialHistoryPane.vue');
  const guard = (ok, msg) => ctx.assert(ok, 'publishing_ui', file, msg);
  const { parse } = createRequire(new URL('../apps/web-next/package.json', import.meta.url))('vue/compiler-sfc');
  const { descriptor, errors } = parse(editor, { filename: viewFile });
  if (errors.length || !descriptor.scriptSetup || !descriptor.template?.ast) {
    throw new UsageError(viewFile + ': 无法解析社媒页面');
  }
  const editorSf = ts.createSourceFile(viewFile + '.ts', descriptor.scriptSetup.content, ts.ScriptTarget.Latest, true);
  if (editorSf.parseDiagnostics.length) throw new UsageError(viewFile + ': TypeScript 语法解析失败');

  const body = name => findFunction(sf, name)?.body?.getText(sf) ?? '';
  const visibility = body('tikTokVisibility');
  const visibilityFn = findFunction(sf, 'tikTokVisibility');
  const visibilityHasPublicFallback = Boolean(visibilityFn?.body) && /PUBLIC_TO_EVERYONE/.test(visibility);
  // Inspect SocialView.vue call site to tikTokVisibility(...) and ensure raw options are NOT defaulted before calling.
  const visibilityCalls = [];
  const publicLevelRefs = [];
  (function walkVisibility(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'tikTokVisibility') {
      visibilityCalls.push(node);
    }
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && node.text === 'PUBLIC_TO_EVERYONE') {
      publicLevelRefs.push(node);
    }
    ts.forEachChild(node, walkVisibility);
  })(editorSf);
  const thirdArgText = visibilityCalls.length === 1 && visibilityCalls[0].arguments.length === 3
    ? visibilityCalls[0].arguments[2].getText(editorSf).replace(/\s+/g, '')
    : '';
  const cleanOptionsPassThrough = /^tiktokSettingsQuery\.data\.value\?\.privacyLevelOptions$/.test(thirdArgText);
  guard(
    ['loading', 'blocked', 'ready'].every(state => visibility.includes("'" + state + "'")) &&
    /state === 'ready' \? options : \[\]/.test(visibility) &&
    !visibilityHasPublicFallback &&
    cleanOptionsPassThrough &&
    publicLevelRefs.length === 0 &&
    !/tiktokPrivacyLevel\.value\s*=\s*['"]PUBLIC_TO_EVERYONE['"]/.test(descriptor.scriptSetup.content) &&
    /tiktokPrivacyLevel\.value\s*=\s*['"]{2}/.test(descriptor.scriptSetup.content) &&
    /visibility\.value\.state !== 'ready'/.test(descriptor.scriptSetup.content) &&
    /if \(publishProblem\.value\) throw/.test(descriptor.scriptSetup.content),
    'TikTok 未就绪时必须清空范围、原样透传 privacyLevelOptions、禁止任何环节默认 PUBLIC_TO_EVERYONE 并阻止发布',
  );
  guard(/DEFAULT_MAX_VIDEO_BYTES = 100_000_000/.test(text) && /file.size > videoLimit.value/.test(descriptor.scriptSetup.content) &&
    /!linkedInMediaAllowed\(/.test(descriptor.scriptSetup.content) && /!linkedInTextAllowed\(/.test(descriptor.scriptSetup.content),
    '音视频与 LinkedIn 限制未接入');
  guard(/!limits.maxOfficialWebsiteLinks/.test(body('validateXLinksClient')) &&
    /!validateXLinksClient\(/.test(descriptor.scriptSetup.content) && !/composeText\.value\.replace/.test(descriptor.scriptSetup.content),
    'X 链接必须阻止提交，禁止静默删链');

  // 远程删除：校验权限/平台/DELETE_IDENTITY_CHANGED、历史行仅触发确认弹窗、实际删除仅由确认弹窗按钮触发（禁止脚本中隐式/watch 调用 mutate）
  const remoteDeleteBody = body('isRemoteDeletable');
  guard(
    /canManage && \(task\.provider === 'facebook' \|\| task\.provider === 'x'\)/.test(remoteDeleteBody) &&
    /task\.deleteErrorCode !== ['"]DELETE_IDENTITY_CHANGED['"]/.test(remoteDeleteBody) &&
    history.includes('isRemoteDeletable(task, canManage)'),
    'isRemoteDeletable 必须校验平台、权限并拒绝 DELETE_IDENTITY_CHANGED',
  );
  const deletePostInit = findVarInitializer(editorSf, 'deletePostMutation');
  const deletePostText = sameText(deletePostInit, editorSf);
  const remoteDeleteCalls = [];
  const deleteApiIdRefs = [];
  const deleteMutationIdRefs = [];
  (function walkScript(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'deleteSocialPublishedPost') {
      remoteDeleteCalls.push(node);
    }
    if (ts.isIdentifier(node) && node.text === 'deleteSocialPublishedPost') {
      deleteApiIdRefs.push(node);
    }
    if (ts.isIdentifier(node) && node.text === 'deletePostMutation') {
      deleteMutationIdRefs.push(node);
    }
    ts.forEachChild(node, walkScript);
  })(editorSf);
  // Strictly 1 call + 2 identifier occurrences (import + call) for deleteSocialPublishedPost,
  // and strictly 1 identifier occurrence (its own const declaration) for deletePostMutation in <script setup>
  // so no watch(), destructuring alias, or indirect script helper can invoke remote deletion.
  const onlyInMutation = Boolean(deletePostInit) &&
    remoteDeleteCalls.length === 1 &&
    deleteApiIdRefs.length === 2 &&
    deleteMutationIdRefs.length === 1 &&
    remoteDeleteCalls[0].pos >= deletePostInit.pos &&
    remoteDeleteCalls[0].end <= deletePostInit.end;
  const runActionText = sameText(findFunction(editorSf, 'runSingleTaskAction'), editorSf);
  const tplNodes = [];
  (function walkTpl(node, inDeleteDialog) {
    const isDeleteDialog = node.tag === 'UiDialog' && Boolean(node.props?.some(p =>
      p.name === 'model' && p.arg?.content === 'open' && p.exp?.content?.trim() === 'deletePostDialogOpen'));
    const inside = inDeleteDialog || isDeleteDialog;
    tplNodes.push({ node, inside });
    for (const child of node.children ?? []) walkTpl(child, inside);
  })(descriptor.template.ast, false);
  const historyPaneNodes = tplNodes.filter(({ node }) => node.tag === 'SocialHistoryPane');
  const deleteEventExprs = historyPaneNodes.flatMap(({ node }) =>
    (node.props ?? []).filter(p => p.name === 'on' && p.arg?.content === 'delete').map(p => p.exp?.content ?? ''));
  // Count EVERY occurrence of deletePostMutation / deleteSocialPublishedPost across the entire
  // template (including :onVnodeMounted, v-bind, :ref, interpolations, directives, comments stripped)
  // so no non-@click Vue binding can ever invoke remote deletion.
  const templateClean = descriptor.template.content.replace(/<!--[\s\S]*?-->/g, '');
  const tplApiRefs = (templateClean.match(/\bdeleteSocialPublishedPost\b/g) ?? []).length;
  const tplMutationRefs = (templateClean.match(/\bdeletePostMutation\b/g) ?? []).length;
  const deletePropBindings = tplNodes.flatMap(({ node, inside }) =>
    (node.props ?? [])
      .filter(p => /deletePostMutation|deleteSocialPublishedPost/.test(p.exp?.content ?? p.value?.content ?? ''))
      .map(p => ({
        inside,
        tag: node.tag,
        propName: p.name,
        arg: p.arg?.content ?? '',
        expr: (p.exp?.content ?? p.value?.content ?? '').trim(),
        variant: (node.props ?? []).find(a => a.name === 'variant')?.value?.content ?? '',
        source: node.loc?.source ?? '',
      })));
  const confirmClickBindings = deletePropBindings.filter(b => b.propName === 'on' && b.arg === 'click');
  const confirmLoadingBindings = deletePropBindings.filter(b => b.propName === 'bind' && b.arg === 'loading');
  const unexpectedBindings = deletePropBindings.filter(b =>
    !((b.propName === 'on' && b.arg === 'click') || (b.propName === 'bind' && b.arg === 'loading')));
  const cancelButtonsInDeleteDialog = tplNodes.filter(({ node, inside }) =>
    inside && node.tag === 'UiButton' &&
    Boolean((node.props ?? []).some(p => p.name === 'on' && p.arg?.content === 'click' && /deletePostDialogOpen\s*=\s*false/.test(p.exp?.content ?? ''))) &&
    !/deletePostMutation|deleteSocialPublishedPost/.test(node.loc?.source ?? ''));
  ctx.assert(
    onlyInMutation &&
    /!isRemoteDeletable\(/.test(deletePostText) &&
    !/deleteSocialPublishedPost|deletePostMutation/.test(runActionText) &&
    deleteEventExprs.length >= 1 &&
    deleteEventExprs.every(expr => /pendingDeletePostTask\s*=/.test(expr) && !/deleteSocialPublishedPost|deletePostMutation/.test(expr)) &&
    tplApiRefs === 0 &&
    tplMutationRefs === 2 &&
    unexpectedBindings.length === 0 &&
    confirmClickBindings.length === 1 &&
    confirmLoadingBindings.length === 1 &&
    confirmClickBindings[0].inside &&
    confirmClickBindings[0].tag === 'UiButton' &&
    confirmClickBindings[0].variant === 'danger' &&
    confirmClickBindings[0].expr === 'deletePostMutation.mutate()' &&
    confirmClickBindings[0].source.includes('deletePostConfirmBtn') &&
    confirmLoadingBindings[0].inside &&
    confirmLoadingBindings[0].tag === 'UiButton' &&
    confirmLoadingBindings[0].expr === 'deletePostMutation.isPending.value' &&
    confirmLoadingBindings[0].source === confirmClickBindings[0].source &&
    cancelButtonsInDeleteDialog.length >= 1,
    'publishing_ui',
    viewFile,
    '远程删除在全模板仅允许出现于确认弹窗内 danger 确认按钮的 :loading 与 @click，禁止任何其他事件/属性绑定（如 :onVnodeMounted）、插值、取消按钮或脚本自动触发',
  );

  guard(body('canUndoManualDelete').includes("task.deleteState === 'manual_deleted'") &&
    history.includes('canUndoManualDelete(') && runActionText.includes('markSocialPostManualDeleted(task.taskId, false)'),
    '撤销人工标记必须与远程删除隔离');
  guard(['common.instagramAi', 'common.instagramPaid', 'common.commercialNotice', 'publishConfirmOpen', 'confirmPublish'].every(k => editor.includes(k)) &&
    /function confirmPublish\(\)[^}]*publishBatchMutation.mutate\(\)/.test(descriptor.scriptSetup.content),
    '确认发布缺少 AI 标识或商业合作说明');
  for (const [lang, attribution] of [['zh', /用户确认/], ['en', /confirmed by user/i]]) {
    const labels = ctx.read('apps/web-next/src/i18n/modules/social-' + lang + '.ts');
    const common = ctx.read('apps/web-next/src/i18n/modules/auth-' + lang + '.ts');
    guard(attribution.test(labels.match(/deleteStateManualDeleted: [^\n]+/)?.[0] ?? '') &&
      /undoPlatform: [^\n]+\{platform\}/.test(common) && history.includes('common.undoPlatform') &&
      common.includes('instagramPaid:') && common.includes('instagramAi:'), lang + ' 平台归因及合作提示缺失');
  }
  ctx.stats.publishing_ui = { target: 'web-next' };
}

function isBoundedUuidTailSlice(expr) {
  if (!ts.isCallExpression(expr) || !ts.isPropertyAccessExpression(expr.expression)) return false;
  if (!ts.isIdentifier(expr.expression.expression) || expr.expression.expression.text !== 'actorId') return false;
  if (expr.expression.name.text !== 'slice' || expr.arguments.length !== 1) return false;
  const arg = expr.arguments[0];
  if (ts.isPrefixUnaryExpression(arg) && arg.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(arg.operand)) {
    const n = Number(arg.operand.text);
    return Number.isInteger(n) && n >= 1 && n <= 4;
  }
  return false;
}

function isStaticMaskExpr(expr) {
  return Boolean(expr) && (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr));
}

function isSafeActorReturnExpr(expr, allowUuidSlice) {
  if (!expr) return false;
  if (ts.isIdentifier(expr) && expr.text === 'system') return true;
  if (isStaticMaskExpr(expr)) return true;
  if (allowUuidSlice && ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return (isStaticMaskExpr(expr.left) && isBoundedUuidTailSlice(expr.right)) ||
      (isBoundedUuidTailSlice(expr.left) && isStaticMaskExpr(expr.right));
  }
  return false;
}

function checkNextAudit(ctx, serverActions) {
  const file = 'apps/web-next/src/domains/settings/audit-format.ts';
  const { sf, text } = ctx.parse(file);
  const view = ctx.read('apps/web-next/src/views/settings/SettingsAuditTab.vue');
  const keys = new Map();
  function collect(node) {
    if (ts.isPropertyAssignment(node) && ts.isStringLiteral(node.name) && ts.isStringLiteral(node.initializer)) {
      keys.set(node.name.text, node.initializer.text);
    }
    ts.forEachChild(node, collect);
  }
  collect(sf);
  const guard = (ok, msg) => ctx.assert(ok, 'publish_audit_ui', file, msg);
  guard(text.includes('KNOWN_PUBLISH_AUDIT_ACTIONS') && text.includes('Object.keys(AUDIT_ACTION_KEY_MAP)'), '必须维护审计动作全集');
  for (const lang of ['zh', 'en']) {
    const locale = ctx.read('apps/web-next/src/i18n/modules/auth-' + lang + '.ts');
    for (const action of serverActions) {
      const key = keys.get(action);
      guard(key?.startsWith('common.') && locale.includes(key.slice(7) + ':'), lang + ' 缺少发布审计动作 ' + action);
    }
  }
  const actorFn = findFunction(sf, 'formatAuditActorLabel');
  const actorReturns = [];
  if (actorFn?.body) {
    (function walkReturns(node, inUuidGuard) {
      const nextUuid = inUuidGuard || (ts.isIfStatement(node) &&
        /\^\[0-9a-f\]\{8\}-.*\[0-9a-f\]\{12\}\$/.test(node.expression.getText(sf)) &&
        /\.test\(\s*actorId\s*\)/.test(node.expression.getText(sf)));
      if (ts.isReturnStatement(node)) actorReturns.push({ node, inUuidGuard });
      ts.forEachChild(node, child => {
        if (ts.isIfStatement(node) && child === node.thenStatement) walkReturns(child, nextUuid);
        else walkReturns(child, inUuidGuard);
      });
    })(actorFn.body, false);
  }
  // Execute formatAuditActorLabel in isolation against synthetic short/long emails, UUID and opaque IDs.
  let behaviorOk = false;
  try {
    const transpiled = ts.transpileModule(text, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const mod = { exports: {} };
    new Function('exports', 'module', transpiled)(mod.exports, mod);
    const fn = mod.exports.formatAuditActorLabel;
    if (typeof fn === 'function') {
      const shortEmail = String(fn('a@b.co', 'System'));
      const longEmail = String(fn('owner@example.com', 'System'));
      const uuidOut = String(fn('12345678-1234-4123-8123-123456789abc', 'System'));
      const opaqueOut = String(fn('raw-opaque-actor', 'System'));
      const sysOut = String(fn('system', 'System'));
      behaviorOk =
        !shortEmail.includes('a@') && !shortEmail.includes('b.co') && !shortEmail.includes('a@b.co') &&
        !longEmail.includes('owner') && !longEmail.includes('example') &&
        !uuidOut.includes('12345678') && uuidOut.endsWith('9abc') && uuidOut.length <= 12 &&
        !opaqueOut.includes('raw') && !opaqueOut.includes('opaque') &&
        sysOut === 'System';
    }
  } catch {
    behaviorOk = false;
  }
  const actorFnText = sameText(actorFn, sf);
  guard(
    Boolean(actorFn) &&
    actorReturns.length >= 3 &&
    actorReturns.every(({ node, inUuidGuard }) => isSafeActorReturnExpr(node.expression, inUuidGuard)) &&
    behaviorOk &&
    actorFnText.includes("actorId.includes('@')") &&
    view.includes('formatAuditActorLabel(id,') && view.includes('actionLabel(entry.action)') &&
    view.includes('exportSummary') && (view.match(/actorLabel\(entry.actorId\)/g) ?? []).length >= 2 &&
    !view.replaceAll('actorLabel(entry.actorId)', '').includes('entry.actorId'),
    'formatAuditActorLabel 所有返回分支（含短邮箱脱敏、仅 UUID 允许末 4 位）及列表/复制/CSV 必须严格脱敏',
  );
  ctx.stats.publish_audit_ui = { serverPublishActions: serverActions.size, knownActions: keys.size, locales: 2 };
}

function main() {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (error) {
    console.error(`[check-publish-contracts] 参数错误: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(2);
  }
  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  let ctx;
  try {
    ctx = createContext(opts.repo);
    checkPermissions(ctx);
    checkPlatformContracts(ctx);
    checkTikTokPrivacyProtection(ctx);
    checkDeletionAndWithdrawContract(ctx);
    checkAntiWrongAccountAndSubmission(ctx);
    checkChannelSqlWorkspaceScope(ctx);
    // --repo 可指向仅复制渠道服务端或部分前端的离线回归样本。默认 CI 始终要求完整前端。
    const isDefaultRepo = ctx.root === resolve(process.cwd());
    if (opts.target === 'web-next') checkNextPublishing(ctx);
    else if (isDefaultRepo || existsSync(join(ctx.root, 'apps/web/src/views/channels/publishing.vue'))) checkPublishingUi(ctx);
    else ctx.stats.publishing_ui = { skipped: 'server-only fixture' };
    if (opts.target === 'web-next' || isDefaultRepo || existsSync(join(ctx.root, 'apps/web/src/views/settings/audit.vue'))) checkPublishAuditUi(ctx, opts.target);
    else ctx.stats.publish_audit_ui = { skipped: 'partial fixture' };
  } catch (error) {
    if (error instanceof UsageError) {
      console.error(`[check-publish-contracts] ${error.message}`);
      process.exit(2);
    }
    throw error;
  }

  const ok = ctx.violations.length === 0;
  if (opts.json) {
    console.log(JSON.stringify({ ok, violationCount: ctx.violations.length, stats: ctx.stats, violations: ctx.violations }, null, 2));
  } else if (ok) {
    const sqlStats = ctx.stats.channel_sql_workspace_scope;
    const permStats = ctx.stats.permissions;
    const platStats = ctx.stats.platform_contracts;
    console.log(
      '发布与渠道契约校验通过: 控制器 %d（%d 路由）、平台 %d（%d 形态）、删除态 %d、租户表 %d（作用域 SQL %d + 白名单系统 SQL %d）',
      permStats.controllers,
      permStats.routesChecked,
      platStats.providers.length,
      platStats.forms,
      ctx.stats.deletion_and_withdraw_contract.deleteStates.length,
      sqlStats.tenantTables,
      sqlStats.scopedQueries,
      sqlStats.allowlistedSystemQueries,
    );
  } else {
    console.error(`发布与渠道契约校验失败，共 ${ctx.violations.length} 项违规:`);
    for (const v of ctx.violations) {
      console.error(`  - [${v.rule}] ${v.file}: ${v.message}`);
    }
  }
  process.exit(ok ? 0 : 1);
}

main();
