/**
 * GainOS 新前端唯一权威路由常量、旧书签重定向表、深链安全校验、
 * 五身份零 403 守卫决策与分组导航纯逻辑模块。
 *
 * 严格对齐权威基线：
 * - /global/deliverables/frontend-redesign/00-权威口径总表.md
 * - /global/deliverables/frontend-redesign/09-全站访问路由守卫与核心实体状态机图.md
 * - /global/deliverables/frontend-redesign/11-登录前与全生命周期边缘闭环交互规范.md
 *
 * 设计铁律：
 * 1. 纯 TypeScript，零 UI 组件库、零 Vue 运行时、零浏览器全局硬依赖，便于路由守卫与单测直接复用。
 * 2. 所有文案均以 i18n key 表达，严禁写死自然语言文案。
 * 3. 一切权限裁剪优先在路由与导航层完成，确保全站零 403 越权跳转。
 */

// ---------------------------------------------------------------------------
// 1. 全站唯一权威路由常量（Canonical Route Map · 对齐 00 表 §1.1–1.4）
// ---------------------------------------------------------------------------

export const ROUTES = {
  // 公开免登录域 & 外部入口（401 豁免，0 SSE）
  LOGIN: '/login',
  RESET_PASSWORD: '/reset-password',
  REGISTER: '/register',
  ACTIVATE_OWNER: '/activate/owner',
  ACTIVATE_EMPLOYEE: '/activate/employee',
  OAUTH_CALLBACK: '/oauth/:provider/callback',
  /** 后端 SSR HTML 公共退订端点（SPA 严禁对其 GET 发 fetch().json()） */
  PUBLIC_UNSUBSCRIBE_ENDPOINT: '/api/public/outreach/unsubscribe',

  // 壳 ①：identityOnly 受限企业壳（独立轻包 ≤45KB gzip，0 业务 SSE，禁调 /api/workspace/context）
  RESTRICTED_PROJECTS: '/restricted/projects',
  RESTRICTED_EMPLOYEES: '/restricted/employees',
  RESTRICTED_ACCOUNT: '/restricted/account',

  // 壳 ②：企业主业务工作台（客户区 3 + 业务区 4 + 治理区 2 + 个人域）
  TODAY: '/today',
  SOURCING: '/sourcing',
  SOURCING_LEADS: '/sourcing/leads',
  SOURCING_TASKS: '/sourcing/tasks',
  SOURCING_STRATEGY: '/sourcing/strategy',
  CUSTOMERS: '/customers',
  CUSTOMER_COMPANY: '/customers/company/:companyId',
  CUSTOMER_LEAD: '/customers/lead/:leadId',
  INBOX: '/inbox',
  PURCHASES: '/purchases',
  PURCHASE_QUOTES: '/purchases/:projectId/quotes',
  CATALOG: '/catalog',
  SOCIAL: '/social',
  ANALYTICS: '/analytics',
  SETTINGS: '/settings',
  SETTINGS_TEAM: '/settings/team',
  SETTINGS_CHANNELS: '/settings/channels',
  SETTINGS_COMPLIANCE: '/settings/compliance',
  SETTINGS_STRATEGIES: '/settings/strategies',
  SETTINGS_AUDIT: '/settings/audit',
  ACCOUNT: '/account',

  // 壳 ③：物理独立内部管理域（不打入租户主包，不共享租户 Cookie 与 SSE）
  OPS_ROOT: '/ops',
  OPS_LOGIN: '/ops/login',
  OPS_DISPATCH_REVIEW: '/ops/dispatch-review',
  PLATFORM_ADMIN_ROOT: '/platform-admin',
} as const;

export type RoutePath = (typeof ROUTES)[keyof typeof ROUTES];

/** 构造动态权威路径，统一进行 URI 编码，杜绝路径拼接漏洞 */
export const routeBuilders = {
  oauthCallback(provider: 'google' | 'microsoft' | string): string {
    return `/oauth/${encodeURIComponent(provider)}/callback`;
  },
  customerCompany(companyId: string, leadId?: string): string {
    const path = `/customers/company/${encodeURIComponent(companyId)}`;
    return leadId ? `${path}?leadId=${encodeURIComponent(leadId)}` : path;
  },
  customerLead(leadId: string): string {
    return `/customers/lead/${encodeURIComponent(leadId)}`;
  },
  purchaseQuotes(projectId: string): string {
    return `/purchases/${encodeURIComponent(projectId)}/quotes`;
  },
  loginWithNext(nextPath?: string | null): string {
    const safeNext = sanitizeNextPath(nextPath);
    return safeNext ? `${ROUTES.LOGIN}?next=${encodeURIComponent(safeNext)}` : ROUTES.LOGIN;
  },
  loginWithEmail(email: string): string {
    const trimmed = email.trim();
    return trimmed ? `${ROUTES.LOGIN}?email=${encodeURIComponent(trimmed)}` : ROUTES.LOGIN;
  },
  publicUnsubscribeUrl(search = ''): string {
    if (!search) return ROUTES.PUBLIC_UNSUBSCRIBE_ENDPOINT;
    return search.startsWith('?')
      ? `${ROUTES.PUBLIC_UNSUBSCRIBE_ENDPOINT}${search}`
      : `${ROUTES.PUBLIC_UNSUBSCRIBE_ENDPOINT}?${search}`;
  },
} as const;

// ---------------------------------------------------------------------------
// 2. 跨 Tab 同步总线 & 401 豁免基线常量（对齐 00 表 §二 & 09 §1.2）
// ---------------------------------------------------------------------------

export const AUTH_SYNC_CHANNEL = 'gainos-auth-sync' as const;

export const AUTH_SYNC_EVENTS = {
  SESSION_INVALIDATED: 'SESSION_INVALIDATED',
  AUTH_LOGOUT: 'AUTH_LOGOUT',
  AUTH_ACCOUNT_CHANGED: 'AUTH_ACCOUNT_CHANGED',
  WORKSPACE_MODE_CHANGED: 'WORKSPACE_MODE_CHANGED',
} as const;

export type AuthSyncEventType = (typeof AUTH_SYNC_EVENTS)[keyof typeof AUTH_SYNC_EVENTS];

/**
 * HTTP 响应拦截器 401 豁免路径前缀：
 * 命中清单内接口返回 401 时严禁触发全局登出与踢回 /login
 * （尤其是 /api/auth/password 在密码校验错误时返 401 VALIDATION_ERROR）。
 */
export const AUTH_401_EXEMPT_PREFIXES = [
  '/api/auth/login',
  '/api/auth/session',
  '/api/auth/logout',
  '/api/auth/password',
  '/api/auth/register',
  '/api/auth/registration',
  '/api/auth/registration-policy',
  '/api/auth/owner-activation',
  '/api/auth/employee-activation',
  '/api/public/',
  '/api/ops/auth/',
  '/api/admin/v1/auth/',
] as const;

export function isAuth401ExemptApiPath(apiPath: string): boolean {
  const normalized = splitPathAndQuery(apiPath).pathname;
  return AUTH_401_EXEMPT_PREFIXES.some(
    (prefix) =>
      normalized === prefix ||
      (prefix.endsWith('/') ? normalized.startsWith(prefix) : normalized.startsWith(`${prefix}/`)),
  );
}

// ---------------------------------------------------------------------------
// 3. 会话与五身份类型定义（对齐 GET /api/auth/session 真实响应结构）
// ---------------------------------------------------------------------------

export type WorkspaceRole = 'admin' | 'member';

export type ShellKind = 'public' | 'restricted' | 'workspace' | 'ops' | 'platform_admin';

/** 全站五种访问身份（对齐 09 文档五身份零 403 裁剪矩阵） */
export type IdentityTier =
  | 'public'
  | 'restricted_employee'
  | 'restricted_manager'
  | 'workspace_member'
  | 'workspace_admin';

export interface RouteSessionWorkspace {
  id: string;
  role: WorkspaceRole | 'Admin' | 'Member' | string;
  identityOnly?: boolean;
  position?: string | null;
  canManageEmployees?: boolean;
}

export interface RouteSessionFeatures {
  /** 社媒模块是否已开通（按开通展示；未明确为 true 时默认不展示社媒入口） */
  socialEnabled?: boolean;
}

export interface RouteSession {
  user: {
    id: string;
    email?: string | null;
  };
  workspace: RouteSessionWorkspace;
  features?: RouteSessionFeatures;
}

export function normalizeWorkspaceRole(role: string | null | undefined): WorkspaceRole {
  return role?.toLowerCase() === 'admin' ? 'admin' : 'member';
}

export function resolveIdentityTier(session: RouteSession | null | undefined): IdentityTier {
  if (!session || !session.user?.id || !session.workspace?.id) {
    return 'public';
  }
  if (session.workspace.identityOnly === true) {
    return session.workspace.canManageEmployees === true
      ? 'restricted_manager'
      : 'restricted_employee';
  }
  return normalizeWorkspaceRole(session.workspace.role) === 'admin'
    ? 'workspace_admin'
    : 'workspace_member';
}

export function resolveSessionShell(session: RouteSession | null | undefined): ShellKind {
  const tier = resolveIdentityTier(session);
  if (tier === 'public') return 'public';
  if (tier === 'restricted_employee' || tier === 'restricted_manager') return 'restricted';
  return 'workspace';
}

/**
 * 各身份默认首页（对齐 09 §1.3 & 00 §1.2–1.3）：
 * - 未登录 -> /login
 * - identityOnly 普通员工 -> /restricted/projects
 * - identityOnly 授权负责人 -> /restricted/employees
 * - 主工作台 Member / Admin -> /today
 */
export function getDefaultHomeRoute(session: RouteSession | null | undefined): string {
  const tier = resolveIdentityTier(session);
  switch (tier) {
    case 'public':
      return ROUTES.LOGIN;
    case 'restricted_employee':
      return ROUTES.RESTRICTED_PROJECTS;
    case 'restricted_manager':
      return ROUTES.RESTRICTED_EMPLOYEES;
    case 'workspace_member':
    case 'workspace_admin':
      return ROUTES.TODAY;
  }
}

// ---------------------------------------------------------------------------
// 4. 内部路径解析辅助工具（纯字符串解析，无 DOM 依赖）
// ---------------------------------------------------------------------------

interface ParsedPath {
  pathname: string;
  search: string;
  hash: string;
}

function splitPathAndQuery(raw: string): ParsedPath {
  let rest = raw.trim();
  let hash = '';
  const hashIdx = rest.indexOf('#');
  if (hashIdx >= 0) {
    hash = rest.slice(hashIdx);
    rest = rest.slice(0, hashIdx);
  }
  let search = '';
  const queryIdx = rest.indexOf('?');
  if (queryIdx >= 0) {
    search = rest.slice(queryIdx);
    rest = rest.slice(0, queryIdx);
  }
  const pathname = normalizePathname(rest);
  return { pathname, search, hash };
}

function normalizePathname(rawPath: string): string {
  if (!rawPath) return '/';
  let normalized = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  // 去掉尾部多余斜杠（保留根路径 "/"）
  if (normalized.length > 1) {
    normalized = normalized.replace(/\/+$/, '') || '/';
  }
  return normalized;
}

function parseQueryParam(search: string, key: string): string | null {
  if (!search) return null;
  const query = search.startsWith('?') ? search.slice(1) : search;
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const eqIdx = pair.indexOf('=');
    const rawKey = eqIdx >= 0 ? pair.slice(0, eqIdx) : pair;
    try {
      if (decodeURIComponent(rawKey.replace(/\+/g, ' ')) === key) {
        const rawVal = eqIdx >= 0 ? pair.slice(eqIdx + 1) : '';
        return decodeURIComponent(rawVal.replace(/\+/g, ' '));
      }
    } catch {
      // 畸形编码参数安全忽略
      return null;
    }
  }
  return null;
}

function hasPathPrefix(pathname: string, prefix: string): boolean {
  if (prefix === '/') return pathname === '/';
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

// ---------------------------------------------------------------------------
// 5. 安全 ?next= 校验函数 sanitizeNextPath（对齐 09 §1.3 & 11 §1.1）
// ---------------------------------------------------------------------------

const MAX_NEXT_PATH_LENGTH = 512;

const DISALLOWED_NEXT_PREFIXES = [
  ROUTES.LOGIN,
  ROUTES.REGISTER,
  ROUTES.RESET_PASSWORD,
  '/activate',
  '/unsubscribe',
  '/accept-invite',
  '/invite',
  '/join',
  '/api',
  ROUTES.OPS_ROOT,
  ROUTES.PLATFORM_ADMIN_ROOT,
] as const;

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const ENCODED_CONTROL_RE = /%0[ad0]|%5c/i;
const SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

function safeMultiDecode(input: string): string | null {
  let current = input;
  for (let i = 0; i < 3; i += 1) {
    try {
      const decoded = decodeURIComponent(current);
      if (decoded === current) return current;
      current = decoded;
    } catch {
      return null;
    }
  }
  return current;
}

/**
 * 校验并清洗登录后的 `?next=` 回跳路径：
 * 1. 防开放重定向（拒绝协议头、`//`、`/\`、反斜杠、控制字符、双重编码绕过、超 512 字符）；
 * 2. 防自循环与跨独立后台越界（禁止 `/login`、`/register`、`/activate/*`、`/ops/*`、`/platform-admin/*`、`/api/*` 等）；
 * 3. 可选传入 `session`，按当前壳与角色二次校验，阻止登录落地瞬间触发 403 或跨壳回跳。
 *
 * @returns 校验通过的规范相对路径（保留合法 query/hash）；不合法返回 `null`。
 */
export function sanitizeNextPath(
  raw: string | null | undefined,
  session?: RouteSession | null,
): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_NEXT_PATH_LENGTH) return null;

  // 必须以单个 "/" 开头，拒绝 "//evil.com"、"/\evil.com" 与任意协议头
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return null;
  }
  if (trimmed.includes('\\') || CONTROL_CHAR_RE.test(trimmed) || ENCODED_CONTROL_RE.test(trimmed)) {
    return null;
  }

  // 解码防双编码绕过（如 /%2f/evil.com、/%5cevil.com、/javascript:...）
  const decoded = safeMultiDecode(trimmed);
  if (decoded === null) return null;
  if (
    !decoded.startsWith('/') ||
    decoded.startsWith('//') ||
    decoded.startsWith('/\\') ||
    decoded.includes('\\') ||
    CONTROL_CHAR_RE.test(decoded)
  ) {
    return null;
  }

  const parsed = splitPathAndQuery(trimmed);
  const decodedPathname = splitPathAndQuery(decoded).pathname;

  // 拒绝伪装协议（如 /https://... 或编码后的协议注入）
  if (
    SCHEME_RE.test(parsed.pathname.slice(1)) ||
    SCHEME_RE.test(decodedPathname.slice(1)) ||
    parsed.pathname === '/'
  ) {
    return null;
  }

  // 拒绝登录前页、退订页、已退役邀请页、API 与内部运营/超管独立壳
  for (const blocked of DISALLOWED_NEXT_PREFIXES) {
    if (hasPathPrefix(parsed.pathname, blocked) || hasPathPrefix(decodedPathname, blocked)) {
      return null;
    }
  }

  // OAuth 回调含一次性授权 code/state，严禁存为登录回跳目标造成死循环或重放失败
  if (isOAuthCallbackPath(parsed.pathname)) {
    return null;
  }

  // 严禁落入已废除的混用单段详情路径 /customers/:id
  if (isInvalidLegacyCustomerDetailPath(parsed.pathname)) {
    return null;
  }

  const sanitized = `${parsed.pathname}${parsed.search}${parsed.hash}`;

  // 若提供已登录会话，进一步做壳归属与零 403 权限检查
  if (session) {
    const decision = resolveRouteAccess(sanitized, session);
    if (decision.action !== 'allow') {
      return null;
    }
  }

  return sanitized;
}

/** 登录或已登录访问公开页后的最终安全落点 */
export function resolvePostLoginTarget(
  rawNext: string | null | undefined,
  session: RouteSession,
): string {
  const safeNext = sanitizeNextPath(rawNext);
  if (safeNext) {
    const decision = resolveRouteAccess(safeNext, session);
    if (decision.action === 'allow') return safeNext;
    // A signed-out member first sees the canonical settings link. On sign-in
    // the guard moves its campaign/job to the member's read-only Today view.
    if (decision.action === 'redirect' && (decision.reason === 'legacy_redirect' ||
        (decision.reason === 'identity_only_shell' && decision.to === ROUTES.RESTRICTED_ACCOUNT))) {
      const permitted = sanitizeNextPath(decision.to, session);
      if (permitted) return permitted;
    }
  }
  return getDefaultHomeRoute(session);
}

// ---------------------------------------------------------------------------
// 6. 旧版 apps/web 书签与已退役入口重定向映射表（对齐 00 表 §1.5 & 11 §5.1）
// ---------------------------------------------------------------------------

export type LegacyDisposition =
  /** SPA 内部路由重定向至新权威路由 */
  | 'redirect'
  /** 整页浏览器跳转（window.location.replace），仅用于公共退订后端 SSR HTML */
  | 'hard_redirect'
  /** 渲染静态温和升级提示页，严禁调用任何已退役 410 接口 */
  | 'retired_upgrade_page';

export interface LegacyRedirectRule {
  readonly id: string;
  /** 规则说明用模式（用于审计报表与覆盖度核对） */
  readonly pattern: string;
  readonly disposition: LegacyDisposition;
  /** 默认目标路径（动态路径通过 resolveLegacyRedirect 计算） */
  readonly target: string;
  /** 静态温和升级页标题/正文 i18n key（仅 retired_upgrade_page 使用） */
  readonly messageKey?: string;
  readonly match: (pathname: string) => boolean;
  readonly resolve: (parsed: ParsedPath) => string;
}

const OUTREACH_CHANNEL_SUBPATHS = [
  '/outreach/infra',
  '/outreach/mailboxes',
  '/outreach/domains',
  '/outreach/warmup',
  '/outreach/channels',
] as const;

const OUTREACH_COMPLIANCE_SUBPATHS = [
  '/outreach/compliance',
  '/outreach/dnc',
  '/outreach/consents',
  '/outreach/templates',
  '/outreach/legal-reviews',
  '/outreach/call-bases',
] as const;

const OUTREACH_STRATEGY_SUBPATHS = [
  '/outreach/sequences',
  '/outreach/experiments',
  '/outreach/campaigns',
] as const;

function legacyPaths(id: string, paths: string[], target: RoutePath): LegacyRedirectRule {
  return {
    id, pattern: paths.join(' | '), disposition: 'redirect', target,
    match: (path) => paths.includes(path),
    resolve: ({ search, hash }) => target + search + hash,
  };
}

const growthTabs = new Map<string, RoutePath>([
  ['campaigns', ROUTES.SETTINGS_STRATEGIES],
  ['outreach', ROUTES.INBOX],
  ['replies', ROUTES.INBOX],
  ['opportunities', ROUTES.PURCHASES],
  ['reviews', ROUTES.SOURCING_LEADS],
  ['metrics', ROUTES.ANALYTICS],
]);

// Keep repeated keys and bare flags intact, replacing only the routing parameter.
function legacyTarget(target: RoutePath, { search, hash }: ParsedPath, key: string, value?: string) {
  const parts = search.slice(1).split('&').filter(pair => pair && !new URLSearchParams(pair).has(key));
  if (value !== undefined) parts.push(key + '=' + encodeURIComponent(value));
  return target + (parts.length ? '?' + parts.join('&') : '') + hash;
}

// Object links used by notifications and bookmarks from the previous workbench.
// Route parameters win over duplicate query keys. Every destination is checked by resolveRouteAccess.
function objectLink(id: string, prefix: string, target: RoutePath, key: string): LegacyRedirectRule {
  return {
    id, pattern: prefix + '/:id', disposition: 'redirect', target,
    match: path => path.startsWith(prefix + '/') && /^[^/]+$/.test(path.slice(prefix.length + 1)),
    resolve: parsed => legacyTarget(target, parsed, key, decodeSafely(parsed.pathname.slice(prefix.length + 1))),
  };
}

function emailLink(parsed: ParsedPath, pane: 'replies' | 'drafts'): string {
  const params = new URLSearchParams(parsed.search);
  params.set('tab', 'email');
  params.set('pane', pane);
  return ROUTES.INBOX + '?' + params.toString() + parsed.hash;
}

export const LEGACY_REDIRECTS: readonly LegacyRedirectRule[] = [
  legacyPaths('legacy-account-settings', ['/settings/account'], ROUTES.ACCOUNT),
  legacyPaths('legacy-companies', ['/companies', '/company/welcome'], ROUTES.CATALOG),
  legacyPaths('legacy-buyer-discovery', ['/find-buyers'], ROUTES.SOURCING_STRATEGY),
  legacyPaths('legacy-task-list', ['/tasks'], ROUTES.SOURCING_TASKS),
  objectLink('legacy-task-detail', '/tasks', ROUTES.SOURCING_TASKS, 'taskId'),
  objectLink('legacy-run-detail', '/runs', ROUTES.SOURCING_TASKS, 'runId'),
  objectLink('legacy-chat-detail', '/inbox', ROUTES.INBOX, 'conversationId'),
  objectLink('legacy-outreach-campaign', '/outreach/campaigns', ROUTES.SETTINGS_STRATEGIES, 'campaignId'),
  legacyPaths('legacy-auth-login', ['/auth', '/auth/login', '/auth/code-login', '/auth/qrcode-login'], ROUTES.LOGIN),
  legacyPaths('legacy-auth-register', ['/auth/register'], ROUTES.REGISTER),
  legacyPaths('legacy-auth-reset', ['/auth/forget-password', '/forgot-password'], ROUTES.RESET_PASSWORD),
  legacyPaths('legacy-workspace-home', [
    '/workspace', '/dashboard', '/dashboard/analytics', '/demos', '/demos/antd', '/about',
  ], ROUTES.TODAY),
  legacyPaths('legacy-profile', ['/profile', '/settings/workspaces'], ROUTES.SETTINGS_TEAM),
  legacyPaths('legacy-suppressions', ['/settings/suppressions'], ROUTES.SETTINGS_COMPLIANCE),
  legacyPaths('legacy-account', ['/settings/sources', '/settings/privacy'], ROUTES.ACCOUNT),
  {
    ...legacyPaths('legacy-campaigns', ['/campaigns'], ROUTES.SETTINGS_STRATEGIES),
    resolve: parsed => legacyTarget(ROUTES.SETTINGS_STRATEGIES, parsed, 'tab', 'campaigns'),
  },
  {
    ...legacyPaths('legacy-qgos', ['/qgos'], ROUTES.PURCHASES),
    resolve: parsed => legacyTarget(ROUTES.PURCHASES, parsed, 'view', 'history'),
  },
  legacyPaths('legacy-reports', ['/reports'], ROUTES.ANALYTICS),
  {
    ...legacyPaths('legacy-onboarding', ['/onboarding'], ROUTES.TODAY),
    resolve: parsed => legacyTarget(ROUTES.TODAY, parsed, 'setup', '1'),
  },
  {
    id: 'legacy-campaign-detail',
    pattern: '/campaigns/:campaignId',
    disposition: 'redirect',
    target: ROUTES.SETTINGS_STRATEGIES,
    match: path => /^\/campaigns\/[^/]+$/.test(path),
    resolve: parsed => legacyTarget(ROUTES.SETTINGS_STRATEGIES, parsed, 'campaignId',
      decodeSafely(parsed.pathname.slice('/campaigns/'.length))),
  },
  {
    ...legacyPaths('legacy-growth', ['/growth'], ROUTES.SETTINGS_STRATEGIES),
    resolve: parsed => {
      const tab = parseQueryParam(parsed.search, 'tab') ?? '';
      if (tab === 'replies' || tab === 'outreach') return emailLink(parsed, tab === 'replies' ? 'replies' : 'drafts');
      if (tab === 'reviews') return legacyTarget(ROUTES.SOURCING_LEADS, parsed, 'view', 'reviews');
      if (tab === 'campaigns') return legacyTarget(ROUTES.SETTINGS_STRATEGIES, parsed, 'tab', 'campaigns');
      return legacyTarget(growthTabs.get(tab) ?? ROUTES.SETTINGS_STRATEGIES, parsed, 'tab');
    },
  },
  {
    id: 'legacy-leads-list',
    pattern: '/leads',
    disposition: 'redirect',
    target: ROUTES.SOURCING_LEADS,
    match: (p) => p === '/leads',
    resolve: ({ search }) => `${ROUTES.SOURCING_LEADS}${search}`,
  },
  {
    id: 'legacy-lead-detail',
    pattern: '/leads/:id',
    disposition: 'redirect',
    target: ROUTES.CUSTOMER_LEAD,
    match: (p) => /^\/leads\/[^/]+$/.test(p),
    resolve: ({ pathname, search }) => {
      const leadId = pathname.slice('/leads/'.length);
      return `${routeBuilders.customerLead(decodeSafely(leadId))}${search}`;
    },
  },
  {
    id: 'legacy-outreach-channels',
    pattern: '/outreach/{infra,mailboxes,domains,warmup,channels}/*',
    disposition: 'redirect',
    target: ROUTES.SETTINGS_CHANNELS,
    match: (p) => OUTREACH_CHANNEL_SUBPATHS.some((prefix) => hasPathPrefix(p, prefix)),
    resolve: () => ROUTES.SETTINGS_CHANNELS,
  },
  {
    id: 'legacy-outreach-compliance',
    pattern: '/outreach/{compliance,dnc,consents,templates,legal-reviews,call-bases}/*',
    disposition: 'redirect',
    target: ROUTES.SETTINGS_COMPLIANCE,
    match: (p) => OUTREACH_COMPLIANCE_SUBPATHS.some((prefix) => hasPathPrefix(p, prefix)),
    resolve: () => ROUTES.SETTINGS_COMPLIANCE,
  },
  {
    id: 'legacy-outreach-strategies',
    pattern: '/outreach/{sequences,experiments,campaigns}/*',
    disposition: 'redirect',
    target: ROUTES.SETTINGS_STRATEGIES,
    match: (p) => OUTREACH_STRATEGY_SUBPATHS.some((prefix) => hasPathPrefix(p, prefix)),
    resolve: () => ROUTES.SETTINGS_STRATEGIES,
  },
  {
    id: 'legacy-outreach-root',
    pattern: '/outreach | /outreach/*',
    disposition: 'redirect',
    target: ROUTES.CUSTOMERS,
    match: (p) => hasPathPrefix(p, '/outreach'),
    resolve: parsed => {
      const tab = parseQueryParam(parsed.search, 'tab');
      if (tab === 'batches' || tab === 'replies') return emailLink(parsed, tab === 'replies' ? 'replies' : 'drafts');
      if (tab === 'campaigns' || (parsed.pathname === '/outreach' && !tab)) {
        return legacyTarget(ROUTES.SETTINGS_STRATEGIES, parsed, 'tab', 'campaigns');
      }
      return ROUTES.CUSTOMERS;
    },
  },
  {
    id: 'legacy-opportunities',
    pattern: '/opportunities | /opportunities/*',
    disposition: 'redirect',
    target: ROUTES.PURCHASES,
    match: (p) => hasPathPrefix(p, '/opportunities'),
    resolve: parsed => ROUTES.PURCHASES + parsed.search + parsed.hash,
  },
  {
    id: 'legacy-publishing-drafts',
    pattern: '/publishing/drafts',
    disposition: 'redirect',
    target: `${ROUTES.SOCIAL}?tab=drafts`,
    match: (p) => p === '/publishing/drafts',
    resolve: parsed => legacyTarget(ROUTES.SOCIAL, parsed, 'tab', 'drafts'),
  },
  {
    id: 'legacy-publishing-history',
    pattern: '/publishing/history',
    disposition: 'redirect',
    target: `${ROUTES.SOCIAL}?tab=history`,
    match: (p) => p === '/publishing/history',
    resolve: parsed => legacyTarget(ROUTES.SOCIAL, parsed, 'tab', 'history'),
  },
  {
    id: 'legacy-publishing-root',
    pattern: '/publishing | /publishing/*',
    disposition: 'redirect',
    target: ROUTES.SOCIAL,
    match: (p) => hasPathPrefix(p, '/publishing'),
    resolve: parsed => ROUTES.SOCIAL + parsed.search + parsed.hash,
  },
  {
    id: 'legacy-settings-members',
    pattern: '/settings/members',
    disposition: 'redirect',
    target: ROUTES.SETTINGS_TEAM,
    match: (p) => hasPathPrefix(p, '/settings/members'),
    resolve: () => ROUTES.SETTINGS_TEAM,
  },
  {
    id: 'legacy-settings-mailboxes',
    pattern: '/settings/outreach-mailboxes',
    disposition: 'redirect',
    target: ROUTES.SETTINGS_CHANNELS,
    match: (p) => hasPathPrefix(p, '/settings/outreach-mailboxes'),
    resolve: () => ROUTES.SETTINGS_CHANNELS,
  },
  {
    id: 'legacy-admin-root',
    pattern: '/admin | /admin/*',
    disposition: 'redirect',
    target: ROUTES.SETTINGS_TEAM,
    match: (p) => hasPathPrefix(p, '/admin'),
    resolve: () => ROUTES.SETTINGS_TEAM,
  },
  {
    id: 'legacy-notifications',
    pattern: '/notifications',
    disposition: 'redirect',
    target: `${ROUTES.TODAY}?panel=notifications`,
    match: (p) => hasPathPrefix(p, '/notifications'),
    resolve: () => `${ROUTES.TODAY}?panel=notifications`,
  },
  {
    id: 'legacy-unsubscribe-ssr',
    pattern: '/unsubscribe',
    disposition: 'hard_redirect',
    target: ROUTES.PUBLIC_UNSUBSCRIBE_ENDPOINT,
    match: (p) => p === '/unsubscribe',
    resolve: ({ search }) => routeBuilders.publicUnsubscribeUrl(search),
  },
  {
    id: 'retired-invite-links',
    pattern: '/accept-invite | /invite/* | /join/*',
    disposition: 'retired_upgrade_page',
    target: ROUTES.ACTIVATE_EMPLOYEE,
    messageKey: 'auth.retiredInviteUpgrade.description',
    match: (p) =>
      p === '/accept-invite' || hasPathPrefix(p, '/invite') || hasPathPrefix(p, '/join'),
    resolve: () => ROUTES.ACTIVATE_EMPLOYEE,
  },
];

export interface LegacyRedirectMatch {
  readonly ruleId: string;
  readonly disposition: LegacyDisposition;
  readonly target: string;
  readonly messageKey?: string;
}

function decodeSafely(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export function resolveLegacyRedirect(rawFullPath: string): LegacyRedirectMatch | null {
  const parsed = splitPathAndQuery(rawFullPath);
  for (const rule of LEGACY_REDIRECTS) {
    if (rule.match(parsed.pathname)) {
      return {
        ruleId: rule.id,
        disposition: rule.disposition,
        target: rule.resolve(parsed),
        messageKey: rule.messageKey,
      };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 7. 路由分类判定辅助函数
// ---------------------------------------------------------------------------

const PUBLIC_AUTH_ROUTES: readonly string[] = [
  ROUTES.LOGIN,
  ROUTES.RESET_PASSWORD,
  ROUTES.REGISTER,
  ROUTES.ACTIVATE_OWNER,
  ROUTES.ACTIVATE_EMPLOYEE,
];

export function isPublicAuthRoute(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return PUBLIC_AUTH_ROUTES.includes(normalized);
}

export function isOAuthCallbackPath(pathname: string): boolean {
  return /^\/oauth\/[^/]+\/callback$/.test(normalizePathname(pathname));
}

export function isRestrictedShellPath(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return (
    normalized === ROUTES.RESTRICTED_PROJECTS ||
    normalized === ROUTES.RESTRICTED_EMPLOYEES ||
    normalized === ROUTES.RESTRICTED_ACCOUNT ||
    hasPathPrefix(normalized, '/restricted')
  );
}

export function isAdminOnlyWorkspacePath(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  return (
    hasPathPrefix(normalized, ROUTES.ANALYTICS) ||
    hasPathPrefix(normalized, ROUTES.SETTINGS) ||
    hasPathPrefix(normalized, '/customers/company') ||
    isOAuthCallbackPath(normalized)
  );
}

/** 拦截已废除的混用详情路由 /customers/:id（强制拆分为 /customers/company/:id 与 /customers/lead/:id） */
export function isInvalidLegacyCustomerDetailPath(pathname: string): boolean {
  const normalized = normalizePathname(pathname);
  if (normalized === ROUTES.CUSTOMERS) return false;
  if (!normalized.startsWith('/customers/')) return false;
  if (/^\/customers\/company\/[^/]+$/.test(normalized)) return false;
  if (/^\/customers\/lead\/[^/]+$/.test(normalized)) return false;
  return true;
}

// ---------------------------------------------------------------------------
// 8. 三壳判定与零 403 守卫决策纯函数 resolveRouteAccess（对齐 09 文档）
// ---------------------------------------------------------------------------

export type RouteAccessReason =
  | 'allowed'
  | 'isolated_ops_shell'
  | 'isolated_platform_admin_shell'
  | 'hard_redirect_unsubscribe_ssr'
  | 'retired_invite_upgrade'
  | 'legacy_redirect'
  | 'unauthenticated'
  | 'oauth_requires_admin_login'
  | 'already_authenticated'
  | 'identity_only_shell'
  | 'restricted_manager_only'
  | 'workspace_shell_active'
  | 'admin_only'
  | 'social_feature_disabled'
  | 'invalid_customer_detail_route';

export type RouteAccessDecision =
  | {
      readonly action: 'allow';
      readonly shell: ShellKind;
      readonly identity: IdentityTier;
      readonly reason: 'allowed' | 'isolated_ops_shell' | 'isolated_platform_admin_shell';
    }
  | {
      readonly action: 'redirect';
      readonly to: string;
      readonly replace: boolean;
      readonly shell: ShellKind;
      readonly identity: IdentityTier;
      readonly reason: RouteAccessReason;
      /** 可选温和提示文案 i18n key（用于零 403 静默拦截反馈） */
      readonly toastKey?: string;
    }
  | {
      readonly action: 'hard_redirect';
      readonly url: string;
      readonly shell: 'public';
      readonly identity: IdentityTier;
      readonly reason: 'hard_redirect_unsubscribe_ssr';
    }
  | {
      readonly action: 'render_retired_upgrade';
      readonly fallbackRoute: string;
      readonly messageKey: string;
      readonly shell: 'public';
      readonly identity: IdentityTier;
      readonly reason: 'retired_invite_upgrade';
    };

/**
 * 全站路由访问与零 403 裁剪纯函数：
 * 完整覆盖 5 种身份：
 * 1. public（未登录）
 * 2. restricted_employee（identityOnly 普通员工）
 * 3. restricted_manager（identityOnly && canManageEmployees 授权负责人）
 * 4. workspace_member（主工作台 Member）
 * 5. workspace_admin（主工作台 Admin）
 *
 * 工程用法：在 Vue Router `beforeEach` 中调用，根据返回的 `action` 直接返回
 * `true`、`{ path, replace }`、执行 `window.location.replace` 或展示静态升级页。
 */
export function resolveRouteAccess(
  toFullPath: string,
  session: RouteSession | null | undefined,
): RouteAccessDecision {
  const identity = resolveIdentityTier(session);
  const parsed = splitPathAndQuery(toFullPath);
  const { pathname, search } = parsed;

  // 1. 壳 ③ 物理独立内部管理域：租户守卫绝不代判 Cookie，交由独立壳自管
  if (hasPathPrefix(pathname, ROUTES.OPS_ROOT)) {
    return {
      action: 'allow',
      shell: 'ops',
      identity,
      reason: 'isolated_ops_shell',
    };
  }
  if (hasPathPrefix(pathname, ROUTES.PLATFORM_ADMIN_ROOT)) {
    return {
      action: 'allow',
      shell: 'platform_admin',
      identity,
      reason: 'isolated_platform_admin_shell',
    };
  }

  // 2. 旧版书签、公共退订 SSR 与已退役邀请入口前置解析
  const legacy = resolveLegacyRedirect(toFullPath);
  if (legacy) {
    if (legacy.disposition === 'hard_redirect') {
      return {
        action: 'hard_redirect',
        url: legacy.target,
        shell: 'public',
        identity,
        reason: 'hard_redirect_unsubscribe_ssr',
      };
    }
    if (legacy.disposition === 'retired_upgrade_page') {
      return {
        action: 'render_retired_upgrade',
        fallbackRoute: legacy.target,
        messageKey: legacy.messageKey ?? 'auth.retiredInviteUpgrade.description',
        shell: 'public',
        identity,
        reason: 'retired_invite_upgrade',
      };
    }
    // SPA 旧书签：对目标路径递归校验权限，避免先跳到无权新路径再二次重定向
    const targetDecision = resolveRouteAccess(legacy.target, session);
    if (targetDecision.action === 'allow') {
      return {
        action: 'redirect',
        to: legacy.target,
        replace: true,
        shell: targetDecision.shell,
        identity,
        reason: 'legacy_redirect',
      };
    }
    return targetDecision;
  }

  // 3. 身份 1：未登录（Public）
  if (identity === 'public') {
    if (isPublicAuthRoute(pathname)) {
      return {
        action: 'allow',
        shell: 'public',
        identity,
        reason: 'allowed',
      };
    }
    // OAuth 回调未登录时不把一次性 code/state 写入 ?next=，防止登录后重放死循环
    if (isOAuthCallbackPath(pathname)) {
      return {
        action: 'redirect',
        to: ROUTES.LOGIN,
        replace: true,
        shell: 'public',
        identity,
        reason: 'oauth_requires_admin_login',
        toastKey: 'oauth.loginRequired',
      };
    }
    const targetLogin =
      pathname === '/' ? ROUTES.LOGIN : routeBuilders.loginWithNext(toFullPath);
    return {
      action: 'redirect',
      to: targetLogin,
      replace: true,
      shell: 'public',
      identity,
      reason: 'unauthenticated',
    };
  }

  // 4. 已登录用户访问根路径 "/" 或公开免登录页 -> 安全分流到本壳默认首页或合法 ?next=
  if (pathname === '/' || isPublicAuthRoute(pathname)) {
    const rawNext = pathname === ROUTES.LOGIN ? parseQueryParam(search, 'next') : null;
    const target = resolvePostLoginTarget(rawNext, session!);
    return {
      action: 'redirect',
      to: target,
      replace: true,
      shell: resolveSessionShell(session),
      identity,
      reason: 'already_authenticated',
    };
  }

  // 5. 身份 2 & 3：壳 ① identityOnly 受限企业壳（硬白名单，零业务 SSE）
  if (identity === 'restricted_employee' || identity === 'restricted_manager') {
    if (pathname === ROUTES.RESTRICTED_ACCOUNT) {
      return {
        action: 'allow',
        shell: 'restricted',
        identity,
        reason: 'allowed',
      };
    }
    if (pathname === ROUTES.ACCOUNT) {
      // 受限用户访问 /account 统一收口至壳 ① /restricted/account，严禁挂载壳 ② WorkbenchShell
      return {
        action: 'redirect',
        to: ROUTES.RESTRICTED_ACCOUNT,
        replace: true,
        shell: 'restricted',
        identity,
        reason: 'identity_only_shell',
      };
    }
    if (pathname === ROUTES.RESTRICTED_PROJECTS) {
      return {
        action: 'allow',
        shell: 'restricted',
        identity,
        reason: 'allowed',
      };
    }
    if (pathname === ROUTES.RESTRICTED_EMPLOYEES) {
      if (identity === 'restricted_manager') {
        return {
          action: 'allow',
          shell: 'restricted',
          identity,
          reason: 'allowed',
        };
      }
      // 非授权负责人访问 /restricted/employees 静默跳回 /restricted/projects
      return {
        action: 'redirect',
        to: ROUTES.RESTRICTED_PROJECTS,
        replace: true,
        shell: 'restricted',
        identity,
        reason: 'restricted_manager_only',
        toastKey: 'guard.restrictedManagerOnly',
      };
    }
    // 任意主工作台路径一律收敛至壳 ①，杜绝触发 403 COMPANY_ACCESS_PENDING
    return {
      action: 'redirect',
      to: ROUTES.RESTRICTED_PROJECTS,
      replace: true,
      shell: 'restricted',
      identity,
      reason: 'identity_only_shell',
    };
  }

  // 6. 身份 4 & 5：壳 ② 主业务工作台（Member & Admin）
  // 完整工作台用户不再停留壳 ① /restricted/*
  if (isRestrictedShellPath(pathname)) {
    return {
      action: 'redirect',
      to: ROUTES.TODAY,
      replace: true,
      shell: 'workspace',
      identity,
      reason: 'workspace_shell_active',
    };
  }

  // 禁止混用已废除的 /customers/:id
  if (isInvalidLegacyCustomerDetailPath(pathname)) {
    return {
      action: 'redirect',
      to: ROUTES.CUSTOMERS,
      replace: true,
      shell: 'workspace',
      identity,
      reason: 'invalid_customer_detail_route',
    };
  }

  // 社媒模块按开通展示（显式未开通时静默回 /today 并温和提示）
  if (hasPathPrefix(pathname, ROUTES.SOCIAL) && session?.features?.socialEnabled === false) {
    return {
      action: 'redirect',
      to: ROUTES.TODAY,
      replace: true,
      shell: 'workspace',
      identity,
      reason: 'social_feature_disabled',
      toastKey: 'guard.socialFeatureDisabled',
    };
  }

  // 身份 4：主工作台 Member 零 403 拦截（/customers/company/*、/analytics、/settings/*、/oauth/*/callback）
  // Members may inspect a planner result via the read-only campaign endpoints. Keep all settings private.
  if (identity === 'workspace_member' && pathname === ROUTES.SETTINGS_STRATEGIES) {
    const params = new URLSearchParams(search);
    const campaign = params.get('campaignId');
    const job = params.get('job');
    if (!params.has('campaignId') && !params.has('job') && params.get('tab') === 'campaigns') {
      return { action: 'redirect', shell: 'workspace', identity, replace: true, reason: 'legacy_redirect',
        to: ROUTES.TODAY + '?panel=campaigns' };
    }
    const id = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
    if (campaign && id.test(campaign) && (!job || id.test(job))) {
      return { action: 'redirect', shell: 'workspace', identity, replace: true, reason: 'legacy_redirect',
        to: ROUTES.TODAY + '?campaignId=' + campaign + (job ? '&job=' + job : '') };
    }
  }

  if (identity === 'workspace_member' && isAdminOnlyWorkspacePath(pathname)) {
    return {
      action: 'redirect',
      to: ROUTES.TODAY,
      replace: true,
      shell: 'workspace',
      identity,
      reason: 'admin_only',
      toastKey: 'guard.adminOnly',
    };
  }

  // 规范 /settings 裸路径落至默认子区 /settings/team（仅 Admin 可达此处）
  if (pathname === ROUTES.SETTINGS) {
    return {
      action: 'redirect',
      to: ROUTES.SETTINGS_TEAM,
      replace: true,
      shell: 'workspace',
      identity,
      reason: 'legacy_redirect',
    };
  }

  return {
    action: 'allow',
    shell: 'workspace',
    identity,
    reason: 'allowed',
  };
}

// ---------------------------------------------------------------------------
// 9. 分组导航、移动端底部栏与 ⌘K 命令面板数据源（对齐 00 表 §1.3 & 11 §5.5）
// ---------------------------------------------------------------------------

export type NavSectionId = 'restricted' | 'core' | 'support' | 'governance';

export interface NavItem {
  readonly id: string;
  readonly to: string;
  /** 激活态高亮匹配前缀 */
  readonly matchPrefixes: readonly string[];
  /** vue-i18n 键名，绝不硬编码自然语言 */
  readonly labelKey: string;
  /** @lucide/vue 精确组件名（PascalCase） */
  readonly icon: string;
  /** 遵循 WEB-DATA-GS 规则（小写字母、数字和连字符） */
  readonly dataGs: string;
  readonly adminOnly?: boolean;
}

export interface NavSection {
  readonly id: NavSectionId;
  readonly labelKey: string;
  readonly items: readonly NavItem[];
}

const RESTRICTED_PROJECTS_ITEM: NavItem = {
  id: 'restricted-projects',
  to: ROUTES.RESTRICTED_PROJECTS,
  matchPrefixes: [ROUTES.RESTRICTED_PROJECTS],
  labelKey: 'nav.items.restrictedProjects',
  icon: 'FolderKanban',
  dataGs: 'nav-restricted-projects',
};

const RESTRICTED_EMPLOYEES_ITEM: NavItem = {
  id: 'restricted-employees',
  to: ROUTES.RESTRICTED_EMPLOYEES,
  matchPrefixes: [ROUTES.RESTRICTED_EMPLOYEES],
  labelKey: 'nav.items.restrictedEmployees',
  icon: 'Users',
  dataGs: 'nav-restricted-employees',
};

const CORE_NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'today',
    to: ROUTES.TODAY,
    matchPrefixes: [ROUTES.TODAY],
    labelKey: 'nav.items.today',
    icon: 'ListTodo',
    dataGs: 'nav-today',
  },
  {
    id: 'sourcing',
    to: ROUTES.SOURCING,
    matchPrefixes: [ROUTES.SOURCING],
    labelKey: 'nav.items.sourcing',
    icon: 'Compass',
    dataGs: 'nav-sourcing',
  },
  {
    id: 'customers',
    to: ROUTES.CUSTOMERS,
    matchPrefixes: [ROUTES.CUSTOMERS],
    labelKey: 'nav.items.customers',
    icon: 'Building2',
    dataGs: 'nav-customers',
  },
];

const BUSINESS_NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'inbox',
    to: ROUTES.INBOX,
    matchPrefixes: [ROUTES.INBOX],
    labelKey: 'nav.items.inbox',
    icon: 'MessageSquare',
    dataGs: 'nav-inbox',
  },
  {
    id: 'purchases',
    to: ROUTES.PURCHASES,
    matchPrefixes: [ROUTES.PURCHASES],
    labelKey: 'nav.items.purchases',
    icon: 'Briefcase',
    dataGs: 'nav-purchases',
  },
];

const CATALOG_NAV_ITEM: NavItem = {
  id: 'catalog',
  to: ROUTES.CATALOG,
  matchPrefixes: [ROUTES.CATALOG],
  labelKey: 'nav.items.catalog',
  icon: 'BookOpen',
  dataGs: 'nav-catalog',
};

const SOCIAL_NAV_ITEM: NavItem = {
  id: 'social',
  to: ROUTES.SOCIAL,
  matchPrefixes: [ROUTES.SOCIAL],
  labelKey: 'nav.items.social',
  icon: 'Share2',
  dataGs: 'nav-social',
};

const GOVERNANCE_NAV_ITEMS: readonly NavItem[] = [
  {
    id: 'analytics',
    to: ROUTES.ANALYTICS,
    matchPrefixes: [ROUTES.ANALYTICS],
    labelKey: 'nav.items.analytics',
    icon: 'BarChart3',
    dataGs: 'nav-analytics',
    adminOnly: true,
  },
  {
    id: 'settings',
    to: ROUTES.SETTINGS_TEAM,
    matchPrefixes: [ROUTES.SETTINGS],
    labelKey: 'nav.items.settings',
    icon: 'Settings',
    dataGs: 'nav-settings',
    adminOnly: true,
  },
];

/**
 * 返回按身份严格裁剪的左侧导航分组：
 * - 未登录：[]
 * - 壳 ① identityOnly：受限组（项目 + 仅 canManageEmployees=true 时含员工管理）
 * - 壳 ② 主工作台：
 *   1. 日常工作（今日待办 / 找客户 / 客户）
 *   2. 沟通、询价与报价、产品与资料，以及已开通的社媒
 *   3. 经营概览 / 团队与设置，仅企业管理员可见
 */
export function getNavSections(session: RouteSession | null | undefined): NavSection[] {
  const identity = resolveIdentityTier(session);

  if (identity === 'public') {
    return [];
  }

  if (identity === 'restricted_employee' || identity === 'restricted_manager') {
    const items: NavItem[] = [RESTRICTED_PROJECTS_ITEM];
    if (identity === 'restricted_manager') {
      items.push(RESTRICTED_EMPLOYEES_ITEM);
    }
    return [
      {
        id: 'restricted',
        labelKey: 'nav.groups.restricted',
        items,
      },
    ];
  }

  const supportItems: NavItem[] = [...BUSINESS_NAV_ITEMS, CATALOG_NAV_ITEM];
  if (session?.features?.socialEnabled === true) {
    supportItems.push(SOCIAL_NAV_ITEM);
  }

  const sections: NavSection[] = [
    {
      id: 'core',
      labelKey: 'nav.groups.core',
      items: CORE_NAV_ITEMS,
    },
    {
      id: 'support',
      labelKey: 'workbench.rail.business',
      items: supportItems,
    },
  ];

  if (identity === 'workspace_admin') {
    sections.push({
      id: 'governance',
      labelKey: 'nav.groups.governance',
      items: GOVERNANCE_NAV_ITEMS,
    });
  }

  return sections;
}

/** 判定导航项是否处于当前激活态 */
export function isNavItemActive(item: NavItem, currentPath: string): boolean {
  const pathname = splitPathAndQuery(currentPath).pathname;
  return item.matchPrefixes.some((prefix) => hasPathPrefix(pathname, prefix));
}

/**
 * 手机底栏只取当前身份可访问的高频入口，其余放在「更多」。
 */
export function getMobileBottomNavItems(session: RouteSession | null | undefined): NavItem[] {
  const identity = resolveIdentityTier(session);
  if (identity === 'public') return [];
  if (identity === 'restricted_employee') return [RESTRICTED_PROJECTS_ITEM];
  if (identity === 'restricted_manager') {
    return [RESTRICTED_PROJECTS_ITEM, RESTRICTED_EMPLOYEES_ITEM];
  }
  return getNavSections(session).flatMap(({ items }) =>
    items.filter((item) => ['today', 'sourcing', 'customers', 'inbox'].includes(item.id)),
  );
}

export interface CommandPaletteRouteItem {
  readonly id: string;
  readonly to: string;
  readonly labelKey: string;
  readonly groupKey: string;
  readonly icon: string;
  readonly dataGs: string;
}

const ADMIN_SETTINGS_SUBROUTES: readonly CommandPaletteRouteItem[] = [
  {
    id: 'cmd-settings-team',
    to: ROUTES.SETTINGS_TEAM,
    labelKey: 'nav.settings.team',
    groupKey: 'nav.groups.governance',
    icon: 'Users',
    dataGs: 'cmd-settings-team',
  },
  {
    id: 'cmd-settings-channels',
    to: ROUTES.SETTINGS_CHANNELS,
    labelKey: 'nav.settings.channels',
    groupKey: 'nav.groups.governance',
    icon: 'Mail',
    dataGs: 'cmd-settings-channels',
  },
  {
    id: 'cmd-settings-compliance',
    to: ROUTES.SETTINGS_COMPLIANCE,
    labelKey: 'nav.settings.compliance',
    groupKey: 'nav.groups.governance',
    icon: 'ShieldCheck',
    dataGs: 'cmd-settings-compliance',
  },
  {
    id: 'cmd-settings-strategies',
    to: ROUTES.SETTINGS_STRATEGIES,
    labelKey: 'nav.settings.strategies',
    groupKey: 'nav.groups.governance',
    icon: 'Workflow',
    dataGs: 'cmd-settings-strategies',
  },
  {
    id: 'cmd-settings-audit',
    to: ROUTES.SETTINGS_AUDIT,
    labelKey: 'nav.settings.audit',
    groupKey: 'nav.groups.governance',
    icon: 'FileClock',
    dataGs: 'cmd-settings-audit',
  },
];

/**
 * ⌘K 全局命令面板可跳转路由清单（对齐 11 §5.3 #11）：
 * - 未登录 / 壳 ① identityOnly 禁用业务全局搜索（返回空数组）
 * - 主工作台严格按角色裁剪，Member 绝不出现治理区与设置子页
 */
export function getCommandPaletteRoutes(
  session: RouteSession | null | undefined,
): CommandPaletteRouteItem[] {
  const identity = resolveIdentityTier(session);
  if (identity !== 'workspace_member' && identity !== 'workspace_admin') {
    return [];
  }

  const sections = getNavSections(session);
  const items: CommandPaletteRouteItem[] = [];

  for (const section of sections) {
    for (const item of section.items) {
      items.push({
        id: `cmd-${item.id}`,
        to: item.to,
        labelKey: item.labelKey,
        groupKey: section.labelKey,
        icon: item.icon,
        dataGs: `cmd-${item.id}`,
      });
    }
  }

  // 找客子入口（Admin & Member 均可进入，内部按钮按角色裁剪）
  items.push(
    {
      id: 'cmd-sourcing-leads',
      to: ROUTES.SOURCING_LEADS,
      labelKey: 'nav.sourcing.leads',
      groupKey: 'nav.groups.core',
      icon: 'Sparkles',
      dataGs: 'cmd-sourcing-leads',
    },
    {
      id: 'cmd-sourcing-tasks',
      to: ROUTES.SOURCING_TASKS,
      labelKey: 'nav.sourcing.tasks',
      groupKey: 'nav.groups.core',
      icon: 'Radar',
      dataGs: 'cmd-sourcing-tasks',
    },
    {
      id: 'cmd-sourcing-strategy',
      to: ROUTES.SOURCING_STRATEGY,
      labelKey: 'nav.sourcing.strategy',
      groupKey: 'nav.groups.core',
      icon: 'Target',
      dataGs: 'cmd-sourcing-strategy',
    },
  );

  if (identity === 'workspace_admin') {
    items.push(...ADMIN_SETTINGS_SUBROUTES);
  }

  items.push({
    id: 'cmd-account',
    to: ROUTES.ACCOUNT,
    labelKey: 'nav.items.account',
    groupKey: 'nav.groups.account',
    icon: 'UserCog',
    dataGs: 'cmd-account',
  });

  return items;
}
