import {
  type CanActivate,
  type ExecutionContext,
  ForbiddenException,
  Inject,
  Injectable,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { mailboxDenied, mailboxOwnershipEnabled } from '../outreach/mailbox-ownership.js';
import { PrismaService } from '../shared/prisma.service.js';
import { requireLoginWorkspace } from './employment.js';
import { SESSION_COOKIE, SessionService } from './session.service.js';

const ONBOARDING_ALLOWED_PREFIXES = [
  '/api/auth',
  '/api/onboarding',
  '/api/workspaces',
  '/api/workspace/context',
  '/api/notifications',
  '/api/v1/events',
  '/api/members',
  '/api/audit',
] as const;

/**
 * Phase 2 多模态冷启动与选国推荐：未完成引导前仅允许访问绑定到本工作空间草稿公司
 * (`onboardingCompanyId`) 的 PDF 画册上传/读取与 UN Comtrade 选国推荐路由，其余业务路由继续 409 拦截。
 * TenantGuard 与 BffGuard 共享同一份路由签名集合，避免两层守卫口径漂移。
 */
export const ONBOARDING_COMPANY_READ_ROUTES: ReadonlySet<string> = new Set([
  'GET companies/:companyId/seller-documents',
  'GET companies/:companyId/market-recommendations',
]);

export const ONBOARDING_COMPANY_ADMIN_WRITE_ROUTES: ReadonlySet<string> = new Set([
  'POST companies/:companyId/seller-documents/presign',
  'PUT companies/:companyId/seller-documents/:documentId/content',
  'POST companies/:companyId/seller-documents/:documentId/multipart/init',
  'PUT companies/:companyId/seller-documents/:documentId/parts/:partNumber',
  'POST companies/:companyId/seller-documents/:documentId/multipart/complete',
  'POST companies/:companyId/seller-documents/:documentId/commit',
  'POST companies/:companyId/seller-documents/:documentId/claim-previews',
  'POST companies/:companyId/seller-documents/:documentId/claim-drafts',
]);

function resolveNormalizedPath(req: Request): string {
  const raw =
    typeof req.path === 'string' && req.path
      ? req.path
      : typeof req.originalUrl === 'string'
        ? req.originalUrl.split('?')[0]
        : '';
  return raw.replace(/\/+/g, '/');
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

function isSafePathParam(value: string): boolean {
  return (
    value.length > 0 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('/') &&
    !value.includes('\\')
  );
}

function matchOnboardingRouteSet(
  method: string,
  reqParts: readonly string[],
  signatures: ReadonlySet<string>,
  onboardingCompanyId: string,
): boolean {
  for (const sig of signatures) {
    const spaceIdx = sig.indexOf(' ');
    if (spaceIdx <= 0) continue;
    if (sig.slice(0, spaceIdx) !== method) continue;
    const templateParts = sig.slice(spaceIdx + 1).split('/');
    if (templateParts.length !== reqParts.length) continue;
    let ok = true;
    for (let i = 0; i < templateParts.length; i += 1) {
      const seg = templateParts[i];
      if (seg.startsWith(':')) {
        const decoded = decodeSegment(reqParts[i]);
        if (!isSafePathParam(decoded)) {
          ok = false;
          break;
        }
        if (seg === ':companyId' && decoded !== onboardingCompanyId) {
          ok = false;
          break;
        }
      } else if (seg !== reqParts[i]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export function matchOnboardingDraftCompanyRoute(
  req: Request,
  onboardingCompanyId: string | null | undefined,
): 'read' | 'admin_write' | null {
  if (!onboardingCompanyId) return null;
  const method = typeof req.method === 'string' ? req.method.toUpperCase() : '';
  if (!method) return null;
  const path = resolveNormalizedPath(req);
  if (!path.startsWith('/api/')) return null;
  const reqParts = path.slice('/api/'.length).split('/').filter(Boolean);
  if (matchOnboardingRouteSet(method, reqParts, ONBOARDING_COMPANY_READ_ROUTES, onboardingCompanyId)) {
    return 'read';
  }
  if (
    matchOnboardingRouteSet(method, reqParts, ONBOARDING_COMPANY_ADMIN_WRITE_ROUTES, onboardingCompanyId)
  ) {
    return 'admin_write';
  }
  return null;
}

export function isOnboardingAllowedPath(
  req: Request,
  onboardingCompanyId?: string | null,
): boolean {
  const path = resolveNormalizedPath(req);
  if (
    ONBOARDING_ALLOWED_PREFIXES.some(
      (prefix) => path === prefix || path.startsWith(`${prefix}/`),
    )
  ) {
    return true;
  }
  return matchOnboardingDraftCompanyRoute(req, onboardingCompanyId) !== null;
}

// Ownership changes can remove the underlying admin role. Never advertise
// an administrative position based on the historic appointment alone.
export function employeePosition(member: {id:string;position:string|null;role:string}, ownerId?:string|null) {
  if (member.id && member.id === ownerId) return 'owner';
  if (member.position === 'admin' && member.role !== 'admin') return 'member';
  return member.position ?? 'member';
}

export interface TenantRequestContext {
  userId: string;
  workspaceId: string;
  role: 'admin' | 'member';
  jti: string;
  exp: number;
  /** Absolute deadline of the credential which entered this request. */
  initialExp?: number;
  /** Server policy for revalidating stored connection receipts, never taken from a request. */
  mailboxOwnership?: true;
  identityOnly?: boolean;
  position?: string;
  canManageEmployees?: boolean;
  /** 注册建档里程碑是否已完成：不再作为全局 409 硬门禁，供工作台启航清单与执行点软引导使用。 */
  onboardingCompleted: boolean;
  /** 引导建档得到的引擎 CompanyProfile id（只存引用）。 */
  onboardingCompanyId: string | null;
}

/** 租户域守卫:cookie 会话 → 吊销校验(session 表)→ 注入上下文 + 滑动续期。 */
@Injectable()
export class TenantGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const http = ctx.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    // This also covers failures which occur before controller decorators run.
    const rawPath = (req.originalUrl ?? req.path ?? '').split('?')[0]!;
    const mailboxOwnership = Boolean(this.config && mailboxOwnershipEnabled(this.config));
    const ownMailbox = mailboxOwnership && isOwnMailboxPath(req.method, rawPath);
    const mailboxRoute = /^\/api\/outreach\/(?:mailboxes|oauth|domains|replies|recipient-reviews|inbound-threads|emails|batches)(?:\/|$)/i.test(rawPath);
    if (ownMailbox || mailboxRoute ||
        rawPath === '/api/employees/customers' || rawPath.startsWith('/api/employees/customers/') ||
        rawPath === '/api/contact-avatars' || rawPath.startsWith('/api/contact-avatars/') ||
        /^\/api\/employees\/(?:tasks|organization|sharing|followups|projects|resource-approvals|resources)(?:\/|$)/i.test(rawPath)) {
      res.setHeader('Cache-Control', 'private, no-store');
    }
    const token = req.cookies?.[SESSION_COOKIE];
    if (!token) {
      throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '请先登录' } });
    }
    const claims = await this.sessions.verify(token);
    if (!claims) {
      const clearOpts = this.sessions.clearCookieOptions?.();
      if (clearOpts) res.clearCookie(SESSION_COOKIE, clearOpts);
      else res.clearCookie(SESSION_COOKIE);
      throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '会话已过期,请重新登录' } });
    }
    // 先核验账号、成员资格与工作空间状态，再决定是否滑动续期。
    const membership = await this.prisma.withWorkspace(claims.workspaceId, (tx) =>
      tx.membership.findFirst({
        where: { userId: claims.userId, workspaceId: claims.workspaceId, status: 'active', user: { status: 'active' } },
        include: {
          workspace: {
            select: {
              status: true, onboardingCompletedAt: true, onboardingCompanyId: true,
              ownerActivation: { select: { workspaceId: true } },
              employeePolicy: { select: { workspaceId: true } },
              enterprise: { select: { verificationStatus:true, ownerMembershipId:true } },
            },
          },
        },
      }),
    );
    if (!membership) {
      const clearOpts = this.sessions.clearCookieOptions?.();
      if (clearOpts) res.clearCookie(SESSION_COOKIE, clearOpts);
      else res.clearCookie(SESSION_COOKIE);
      throw new UnauthorizedException({ error: { code: 'NOT_A_MEMBER', message: '工作空间成员资格已失效' } });
    }
    if (membership.workspace.status !== 'ACTIVE') {
      // 停用/归档：拦在所有租户请求之前（含 Grant 签发），数据保留，运营可恢复。
      throw new ForbiddenException({
        error: { code: 'WORKSPACE_DISABLED', message: '该工作空间已停用，请联系运营' },
      });
    }
    const { employeePolicy, ownerActivation, enterprise } = membership.workspace;
    const identityOnly = Boolean(employeePolicy || ownerActivation);
    const position = employeePosition(membership,enterprise?.ownerMembershipId);
    const canManageEmployees = Boolean(employeePolicy && ownerActivation && enterprise?.verificationStatus === 'verified' &&
      membership.role === 'admin' && (position === 'owner' || position === 'admin'));
    const role = membership.role as 'admin' | 'member';
    let renewed;
    try {
      await requireLoginWorkspace(this.prisma, claims.userId, claims.workspaceId);
      const path = resolveNormalizedPath(req).toLowerCase().replace(/\/$/, '');
      // Reverting the feature flag must not expose typed connections to the
      // previous workspace-wide management routes, including stored receipts.
      if (!mailboxOwnership && mailboxRoute) {
        const typed = await this.prisma.withWorkspace(claims.workspaceId, (tx) =>
          tx.outreachMailbox.findFirst({
            where: { workspaceId: claims.workspaceId, kind: { not: null } },
            select: { id: true },
          }),
        );
        if (typed) throw mailboxDenied();
      }
      if (identityOnly) {
        const self = (req.method === 'GET' && path === '/api/auth/session') ||
          (req.method === 'POST' && (path === '/api/auth/password' || path === '/api/auth/logout'));
        const employees = canManageEmployees && (
          isEmployeeOrganizationPath(req.method, rawPath) ||
          isEmployeeSharingPath(req.method, rawPath) ||
          isEmployeeSharingPath(req.method, rawPath, '/api/employees/resource-approvals') ||
          ((req.method === 'GET' || req.method === 'POST') && path === '/api/employees') ||
          (req.method === 'POST' && /^\/api\/employees\/[a-f0-9-]+\/(cancel|resend|pause|resume|assign)$/.test(path)));
        const projects = (req.method === 'GET' || req.method === 'POST') && path === '/api/employees/projects';
        const customers = req.method === 'GET' && isEmployeeCustomerPath(rawPath);
        const tasks = req.method === 'GET' && isEmployeeTaskPath(rawPath);
        const followups = req.method === 'GET' && isEmployeeFollowupPath(rawPath);
        const resources = employeeResourcePath(req.method, rawPath);
        if (!self && !employees && !projects && !customers && !tasks && !followups && !resources && !ownMailbox)
          throw new ForbiddenException({error:{code:'COMPANY_ACCESS_PENDING'}});
      }
      // Retired clients receive a stable response without extending their session.
      const retired = /^\/api\/members\/(invite|join-requests(?:\/[^/]+\/(approve|reject))?)$/.test(path)
        || (req.method==='POST' && path==='/api/workspaces')
        || path==='/api/auth/switch-workspace' || /^\/api\/workspaces\/[^/]+\/leave$/.test(path)
        || ((req.method==='DELETE' || (req.method==='PATCH' && !!enterprise)) && /^\/api\/members\/[^/]+$/.test(path));
      const refreshing = !retired && this.sessions.needsRefresh(claims.exp);
      renewed = refreshing ? await this.sessions.refresh(claims, role) : null;
      // A concurrent refresh can also win the conditional update. Only keep
      // the original request if that exact session still verifies.
      if (refreshing && !renewed && !await this.sessions.verify(token)) {
        res.clearCookie(SESSION_COOKIE, this.sessions.clearCookieOptions());
        throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '会话已过期,请重新登录' } });
      }
    } catch (error) {
      if (error instanceof ForbiddenException &&
          (error.getResponse() as {error?:{code?:string}}).error?.code === 'EMPLOYMENT_REVIEW_REQUIRED') {
        // A confirmed conflict must not revive this session when the records are corrected.
        await this.sessions.revoke(claims.jti);
        res.clearCookie(SESSION_COOKIE, this.sessions.clearCookieOptions());
      }
      throw error;
    }
    const onboardingCompleted = membership.workspace.onboardingCompletedAt !== null;
    const onboardingCompanyId = membership.workspace.onboardingCompanyId ?? null;
    if (renewed) res.cookie(SESSION_COOKIE, renewed.token, this.sessions.cookieOptions(this.sessions.ttl));
    req.tenant = {
      ...(renewed?.claims ?? claims),
      initialExp: claims.exp,
      ...(mailboxOwnership && { mailboxOwnership: true as const }),
      role,
      ...(identityOnly && {identityOnly,position,canManageEmployees}),
      onboardingCompleted,
      onboardingCompanyId,
    };
    return true;
  }
}

const employeeResourceId = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

// Personal connection setup does not authorize sending, approval or mailbox access for other employees.
// Match exact raw paths. The shared OAuth callback also requires the original personal session and mailbox version.
export function isOwnMailboxPath(method: string, path: string) {
  if (method === 'GET' && /^\/api\/outreach\/oauth\/(google|m365)\/callback$/u.test(path)) return true;
  const root = '/api/outreach/mailboxes/personal';
  if (path === root) return method === 'GET' || method === 'POST';
  if (!path.startsWith(root + '/')) return false;
  const [id, ...action] = path.slice(root.length + 1).split('/');
  if (!employeeResourceId.test(id ?? '')) return false;
  if (action.length === 0) return method === 'DELETE' || method === 'PATCH';
  if (method !== 'POST') return false;
  return (action.length === 1 && (action[0] === 'credentials' || action[0] === 'test-connection')) ||
    (action.length === 3 && action[0] === 'oauth' && (action[1] === 'google' || action[1] === 'm365') && action[2] === 'start');
}

export function employeeResourcePath(method: string, path: string) {
  const root = '/api/employees/resources';
  if (path === root) return method === 'GET';
  if (!path.startsWith(root + '/')) return false;
  const [grantId, kind, ...rest] = path.slice(root.length + 1).split('/');
  if (!employeeResourceId.test(grantId ?? '')) return false;
  if (method === 'POST') return kind === 'evidence' && rest.length === 0;
  if (method !== 'GET') return false;
  if (kind === 'page') return rest.length === 1 && /^(?:[1-9][0-9]{0,3}|10000)$/u.test(rest[0] ?? '');
  return rest.length === 0 && ['quote','attachment','export','run-summary','document','content'].includes(kind ?? '');
}

export function isEmployeeSharingPath(method: string, path: string, root = '/api/employees/sharing') {
  if (method === 'GET') return path === root;
  if (method !== 'POST') return false;
  if (path === root + '/grants') return true;
  const parts = path.split('/');
  return path.startsWith(root + '/grants/') && parts.length === 7 &&
    employeeResourceId.test(parts[5] ?? '') && parts[6] === 'revoke';
}

function isEmployeeFollowupPath(path: string) {
  const root = '/api/employees/followups';
  return path === root || (path.startsWith(root + '/') && employeeResourceId.test(path.slice(root.length + 1)));
}

export function isEmployeeOrganizationPath(method: string, path: string) {
  const root = '/api/employees/organization';
  if (method === 'GET') return path === root;
  if (method !== 'POST' || !path.startsWith(root + '/')) return false;
  const parts = path.slice(root.length + 1).split('/');
  if (parts.length === 1) return parts[0] === 'departments';
  if (parts.length !== 3 || !employeeResourceId.test(parts[1] ?? '')) return false;
  return (parts[0] === 'departments' && parts[2] === 'disable') ||
    (parts[0] === 'members' && parts[2] === 'change') ||
    (parts[0] === 'managers' && (parts[2] === 'grant' || parts[2] === 'revoke'));
}

// Match the raw path before decoding or normalizing. The service checks each
// action, the current task owner and the attempt's parent separately.
export function isEmployeeTaskPath(path: string) {
  const parts = path.split('/');
  if (parts[0] !== '' || parts[1] !== 'api' || parts[2] !== 'employees' || parts[3] !== 'tasks') return false;
  if (parts.length === 4) return true;
  if (!employeeResourceId.test(parts[4] ?? '')) return false;
  return parts.length === 5 || (parts[5] === 'runs' &&
    (parts.length === 6 || (parts.length === 7 && employeeResourceId.test(parts[6] ?? ''))));
}

// No prefix-wide allowlist. All customer and employee avatar routes still require
// the active policy, grants and a current resource decision in the service.
export function isEmployeeCustomerPath(path: string) {
  const parts = path.split('/');
  if (parts[0] !== '' || parts[1] !== 'api' || parts[2] !== 'employees' || parts[3] !== 'customers') return false;
  if (parts.length === 4) return true;
  if (!employeeResourceId.test(parts[4] ?? '')) return false;
  if (parts.length === 5) return true;
  if (parts.length === 6 && parts[5] === 'contact-avatars') return true;
  if (parts[5] !== 'deliveries' || !employeeResourceId.test(parts[6] ?? '')) return false;
  if (parts.length === 7) return true;
  if (parts.length === 8 && parts[7] === 'contacts') return true;
  return (
    parts.length === 11 &&
    parts[7] === 'contact-avatars' &&
    employeeResourceId.test(parts[8] ?? '') &&
    employeeResourceId.test(parts[9] ?? '') &&
    employeeResourceId.test(parts[10] ?? '')
  );
}
