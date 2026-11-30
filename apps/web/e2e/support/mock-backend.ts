/**
 * 共享的 BFF mock 层（M2 步 14-3）。
 *
 * 设计 §5 允许「无法稳定提供的步骤用 BFF mock」：本层按 gain-saas 的信封契约
 * （成功 `{data}`、失败 `{error:{code,userCopy}}`）应答，并记录全部请求供断言。
 * 每个用例只覆盖自己关心的端点，其余走默认：集合类 GET → []，其它 GET → null，
 * 写操作 → 成功空回执。
 */
import type { Page, Route } from '@playwright/test';
import { evaluateT0Channels } from '@gain-saas/shared';

import { TEST_ORIGIN } from './test-origin';

export interface RecordedCall {
  body: unknown;
  /** 请求头（小写键），供幂等键等断言使用。 */
  headers: Record<string, string>;
  method: string;
  path: string;
  query: Record<string, string>;
}

export interface SessionShape {
  user: { email: string; id: string };
  workspace: { id: string; role: 'admin' | 'member' };
  workspaces: Array<{ id: string; name: string; role: string }>;
}

export type MockHandler = (context: {
  backend: MockBackend;
  body: unknown;
  route: Route;
  url: URL;
}) => boolean | Promise<boolean>;

export interface MockBackend {
  calls: RecordedCall[];
  callsTo(method: string, pathPrefix: string): RecordedCall[];
  onboardingComplete: boolean;
  /** 已启动理解预览（POST /onboarding/preview 之后 GET 返回 started=true）。 */
  onboardingPreviewStarted: boolean;
  /** 精确路径覆盖：data 直接作为 data 返回；handler 返回 false 表示未处理、继续默认逻辑。 */
  set(method: string, path: string, dataOrHandler: MockHandler | unknown): void;
  session: SessionShape;
  take(method: string, path: string): RecordedCall | undefined;
}

export interface MockBackendOptions {
  /** Optional private test origin. Existing defaults are unchanged. */
  origin?: string;
  displayName?: string;
  onboardingComplete?: boolean;
  role?: 'admin' | 'member';
}

const COLLECTIONS = new Set([
  '/campaigns',
  '/companies',
  '/discovery-runs',
  '/icps',
  '/leads',
  '/members',
  '/notifications',
  '/outreach/batches',
  '/outreach/t0/touches',
  '/qgos',
  '/runs',
  '/source-channels/available',
  '/tasks',
  '/workspaces',
]);

export function defaultSession(options: MockBackendOptions = {}): SessionShape {
  const role = options.role ?? 'admin';
  const workspace = {
    id: 'ws-e2e',
    name: options.displayName ?? 'E2E 测试公司',
    role,
  };
  return {
    user: { email: 'e2e@gainos.local', id: 'user-e2e' },
    workspace: { id: workspace.id, role },
    workspaces: [workspace],
  };
}

/** 理解预览（与引擎 GET /companies/:id/understanding-preview 同形，注册即建档第 1 步）。 */
const ONBOARDING_PREVIEW = {
  companyId: 'company-e2e',
  name: 'E2E 测试公司',
  website: 'https://example.org',
  status: 'REVIEW',
  state: 'ready',
  failure: null,
  pagesAnalyzed: 4,
  industry: {
    raw: '精密机械制造',
    suggested: {
      raw: '精密机械制造',
      code: '28',
      label: '通用及专用设备制造',
      labelEn: 'Manufacture of machinery',
      matched: true,
    },
    options: [
      { code: '28', label: '通用及专用设备制造', labelEn: 'Manufacture of machinery', nace: ['28'] },
      { code: '25', label: '金属制品制造', labelEn: 'Fabricated metal products', nace: ['25'] },
    ],
  },
  products: [
    {
      name: 'LED 灯具',
      source: 'understanding',
      sourceUrl: 'https://example.org/products',
      evidence: 'LED lighting',
    },
  ],
  markets: [
    { code: 'DE', name: '德国', evidence: 'Export to Germany', sourceUrl: 'https://example.org/about' },
  ],
  updatedAt: '2026-11-10T08:00:00Z',
};

/** 失败信封：模拟 BFF 的三层文案错误（PRD §14.4）。 */
export function errorPayload(
  code: string,
  userCopy?: { next?: string; title: string; why?: string },
): { error: { code: string; userCopy?: { next?: string; title: string; why?: string } } } {
  return { error: { code, ...(userCopy ? { userCopy } : {}) } };
}

export async function installMockBackend(
  page: Page,
  options: MockBackendOptions = {},
): Promise<MockBackend> {
  const session = defaultSession(options);
  const backend: MockBackend = {
    calls: [],
    callsTo(method, pathPrefix) {
      return this.calls.filter((call) => call.method === method && call.path.startsWith(pathPrefix));
    },
    onboardingComplete: options.onboardingComplete ?? true,
    onboardingPreviewStarted: false,
    session,
    set(method, path, dataOrHandler) {
      overrides.set(`${method} ${path}`, dataOrHandler);
    },
    take(method, path) {
      const index = this.calls.findIndex((call) => call.method === method && call.path === path);
      if (index < 0) return undefined;
      return this.calls.splice(index, 1)[0];
    },
  };
  const overrides = new Map<string, MockHandler | unknown>();

  const fulfill = (route: Route, data: unknown, status = 200) =>
    route.fulfill({
      body: JSON.stringify({ data }),
      contentType: 'application/json',
      status,
    });

  const fulfillError = (route: Route, payload: unknown, status: number) =>
    route.fulfill({
      body: JSON.stringify(payload),
      contentType: 'application/json',
      status,
    });

  await page.route('**/*', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== (options.origin ?? process.env.PLAYWRIGHT_BASE_URL ?? TEST_ORIGIN)) return route.continue();
    // 整页导航（document 请求）交给 vite preview 的 SPA fallback，不当 API 拦截。
    if (request.isNavigationRequest() && request.resourceType() === 'document') return route.continue();
    // 构建带 `VITE_GLOB_API_URL=/api` 时请求会带 /api 前缀；统一去掉再匹配，
    // 这样同一份构建产物既能本地 e2e（mock），也能 5666 预览（preview 代理）。
    const path = url.pathname.startsWith('/api/')
      ? url.pathname.slice(4)
      : url.pathname;
    if (
      request.method() === 'GET' &&
      (path === '/' || path.startsWith('/assets/') || /\.(?:css|ico|js|json|map|png|svg|woff2?)$/.test(path))
    ) {
      return route.continue();
    }
    if (request.method() === 'GET' && path === '/v1/events/stream') {
      return route.fulfill({
        body: 'event: heartbeat\ndata: {"id":"mock","type":"heartbeat","occurredAt":"2026-11-29T06:00:00.000Z","data":{"connected":true}}\n\n',
        contentType: 'text/event-stream; charset=utf-8',
        headers: { 'cache-control': 'no-cache' },
        status: 200,
      });
    }

    let body: unknown = null;
    try {
      body = request.postDataJSON();
    } catch {
      body = null;
    }
    const call: RecordedCall = {
      body,
      headers: request.headers(),
      method: request.method(),
      path,
      query: Object.fromEntries(url.searchParams.entries()),
    };
    backend.calls.push(call);

    const key = `${request.method()} ${path}`;
    const override = overrides.get(key);
    if (override !== undefined) {
      if (typeof override === 'function') {
        const handled = await (override as MockHandler)({ backend, body, route, url });
        if (handled) return;
      } else {
        return fulfill(route, override);
      }
    }

    // ── 默认路由（按 gain-saas BFF 契约）──
    if (request.method() === 'GET') {
      if (path === '/auth/session') return fulfill(route, session);
      if (path === '/auth/registration-policy') return fulfill(route, { inviteCodeRequired: false });
      if (path === '/onboarding/status') return fulfill(route, { complete: backend.onboardingComplete });
      if (path === '/onboarding/preview') {
        return fulfill(
          route,
          backend.onboardingPreviewStarted
            ? { started: true, preview: ONBOARDING_PREVIEW }
            : { started: false },
        );
      }
      if (path === '/workspace/context') {
        return fulfill(route, {
          user: session.user,
          workspace: { ...session.workspaces[0], role: session.workspace.role },
          onboarding: { complete: backend.onboardingComplete, companyId: null },
          allowedActions: [],
        });
      }
      if (path === '/notifications') return fulfill(route, { items: [], unreadCount: 0 });
      if (path === '/members') return fulfill(route, { invitations: [], members: [] });
      if (path === '/workspaces') return fulfill(route, session.workspaces);
      if (path === '/canonical-companies' || path === '/deletion-requests' || path === '/data-exports') {
        return route.fulfill({
          body: JSON.stringify({ data: [], page: { next_cursor: null, has_more: false } }),
          contentType: 'application/json',
          status: 200,
        });
      }
      if (COLLECTIONS.has(path)) return fulfill(route, []);
      return fulfill(route, null);
    }

    if (path === '/onboarding/preview') {
      backend.onboardingPreviewStarted = true;
      return fulfill(route, { started: true, preview: ONBOARDING_PREVIEW });
    }
    if (path === '/outreach/t0/check') {
      const payload = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
      const evaluated = evaluateT0Channels({
        countryCode: typeof payload.countryCode === 'string' ? payload.countryCode : undefined,
        companyName: typeof payload.companyName === 'string' ? payload.companyName : undefined,
        contactName: typeof payload.contactName === 'string' ? payload.contactName : undefined,
        email: typeof payload.email === 'string' ? payload.email : undefined,
        phone: typeof payload.phone === 'string' ? payload.phone : undefined,
        whatsappUrl: typeof payload.whatsappUrl === 'string' ? payload.whatsappUrl : undefined,
        linkedinUrl: typeof payload.linkedinUrl === 'string' ? payload.linkedinUrl : undefined,
        formUrl: typeof payload.formUrl === 'string' ? payload.formUrl : undefined,
        suppressed: payload.leadStatus === 'SUPPRESSED',
        sanctionsHold: Boolean(payload.sanctionsHold),
      });
      return fulfill(route, { ...evaluated, consentStatus: 'MISSING', suppressionReasons: [] });
    }
    if (path === '/onboarding/company') backend.onboardingComplete = true;
    return fulfill(route, {});
  });

  return backend;
}

/** 走登录表单进入工作台或指定的站内受保护页面，BFF 使用 mock。 */
export async function loginAs(page: Page, email = 'e2e@gainos.local', targetPath?: string): Promise<void> {
  await page.goto(targetPath ?? '/');
  await page.waitForURL(/\/auth\/login/);
  await page.locator('input[type="email"]').fill(email);
  await page.locator('input[type="password"]').fill('e2e-password-123');
  await page.locator('button.g-submit').click();
  await page.waitForURL(targetPath ?? /\/workspace/);
}
