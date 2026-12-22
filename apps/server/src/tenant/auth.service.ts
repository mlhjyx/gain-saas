import {
  Logger,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { lockMembershipActor } from './available-admin.js';
import { lockFirstEmployment, ownershipReview, requireLoginWorkspace } from './employment.js';
import * as argon2 from 'argon2';
import { randomUUID, randomBytes } from 'node:crypto';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import { AuthThrottleService } from '../shared/auth-throttle.service.js';
import {
  invitationExpiry,
  isInvitationUsable,
  normalizeEmailForThrottle,
  normalizeRole,
  validateEmail,
  validatePassword,
} from './auth.helpers.js';
import { JoinRequestsService } from './join-requests.service.js';
import { SessionService } from './session.service.js';
import { RealtimeEventsService } from './realtime-events.service.js';

/**
 * 注册 / 登录 / 登出 / 邀请(A1–A4)。
 * SD6:INVITE_CODE 配置时注册需邀请码(公开自助在 design partner 阶段不开放)。
 * 工作空间 UUID = 引擎租户 id;workspace_registry 同步登记(事件消费遍历用,SD4)。
 */
/**
 * 一企一空间（2026-11-21 产品决策）：企业名的归一化比对。
 * 归一化 = NFKC → 去全部空白 → 小写；"琏升科技股份有限公司1"这类后缀重复靠
 * 包含关系兜住（较短方 ≥6 字符，避免"11"vs"111"式测试名误伤；
 * "宁波市盛源鑫实业"与"东莞市盛源鑫实业"互不包含，正常放行）。
 */
export function normalizeCompanyName(name: string): string {
  return name.normalize('NFKC').replace(/\s+/g, '').toLowerCase();
}

function matchingWorkspaces(input: string, workspaces: Array<{ id: string; name: string }>) {
  const name = normalizeCompanyName(input);
  const exact = workspaces.filter(w => normalizeCompanyName(w.name) === name);
  if (exact.length) return exact;
  return workspaces.filter(w => {
    const other = normalizeCompanyName(w.name);
    return Math.min(name.length, other.length) >= 6 && (other.includes(name) || name.includes(other));
  });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class AuthService {

  private readonly dummyHash = argon2.hash(randomBytes(32));
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly joinRequests: JoinRequestsService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly throttle: AuthThrottleService,
    private readonly realtime: RealtimeEventsService,
  ) {}

  /** 注册策略（公开）：邀请码仅在部署侧配置了 INVITE_CODE 时需要。 */
  registrationPolicy(): { inviteCodeRequired: boolean } {
    return { inviteCodeRequired: Boolean(this.config.INVITE_CODE) };
  }

  async register(input: Record<string, unknown>, ip: string) {
    const windowMs = this.config.REGISTER_RATE_LIMIT_WINDOW_SECONDS * 1000;
    // 限流键只存 HMAC 摘要，库内不落明文 IP 与邮箱。
    await this.throttle.consume(this.throttle.keyFor('tenant-register:ip', ip), {
      limit: this.config.REGISTER_RATE_LIMIT_IP,
      windowMs,
    });
    const email = validateEmail(input.email);
    if (email) {
      const throttleKey = this.throttle.keyFor('tenant-register:email', normalizeEmailForThrottle(email));
      await this.throttle.consume(throttleKey, {
        limit: this.config.REGISTER_RATE_LIMIT_EMAIL,
        windowMs,
      });
    }
    const password = validatePassword(input.password);
    const companyName = typeof input.companyName === 'string' && input.companyName.trim() ? input.companyName.trim().slice(0, 128) : null;
    if (!email || !password || !companyName) {
      throw new UnauthorizedException({
        error: { code: 'VALIDATION_ERROR', message: '邮箱、密码(≥10 位含字母数字)与公司名称必填' },
      });
    }
    if (this.config.INVITE_CODE && input.inviteCode !== this.config.INVITE_CODE) {
      throw new UnauthorizedException({ error: { code: 'INVITE_CODE_INVALID', message: '邀请码无效' } });
    }
    const existing = await this.prisma.user.findUnique({ where: { email }, select: { id: true } });
    if (existing) {
      // A retry with a new company name must also free an expired registration.
      await this.joinRequests.applicantStatus(existing.id);
    }
    const passwordHash = await argon2.hash(password);
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('registration-email'), hashtext(${email}))`;
      if (await tx.user.findUnique({ where: { email }, select: { id: true } })) {
        throw new UnauthorizedException({ error: { code: 'EMAIL_TAKEN', message: '该邮箱已注册,请直接登录' } });
      }
      // The matching rule includes substrings, so different input names can collide.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('registration-company'))`;
      const activeWorkspaces = await tx.workspace.findMany({
        where: { status: 'ACTIVE' }, select: { id: true, name: true },
      });
      const matches = matchingWorkspaces(companyName, activeWorkspaces);
      if (matches.length) {
        if (matches.length === 1) {
          await this.joinRequests.submit(tx, matches[0]!.id, email, passwordHash, companyName);
        } else {
          this.logger.log('registration.ambiguous_company_match count=1');
        }
        return null;
      }
      const createdUser = await tx.user.create({ data: { email, passwordHash } });
      const workspaceId = randomUUID();
      await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
      // 一次提交工作空间、默认分类、管理员与事件消费登记。
      await tx.$executeRaw`
        SELECT public.app_register_followup_workspace(${companyName}, ${createdUser.id}::uuid)
      `;
      await tx.membership.create({ data: { workspaceId, userId: createdUser.id, role: 'admin' } });
      await tx.workspaceRegistry.create({ data: { workspaceId } });
      const createdWorkspace = await tx.workspace.findUniqueOrThrow({
        where: { id: workspaceId },
        include: { memberships: true },
      });
      return { user: createdUser, workspace: createdWorkspace };
    });
    if (!result) return { kind: 'submitted' as const };
    const { user, workspace } = result;
    await this.audit.record({ realm: 'tenant', actorId: user.id, workspaceId: workspace.id, action: 'auth.register', target: workspace.id, detail: { email } });
    const membership = workspace.memberships[0];
    const session = await this.sessions.issue(user.id, workspace.id, 'admin');
    return { kind: 'registered' as const, user, workspace, membership, session };
  }

  private loginMemberships(userId: string) {
    return this.prisma.$queryRaw<Array<
      | { resolution: 'single'; id: string; workspace_id: string; role: string; workspace_status: string }
      | { resolution: 'review' }
    >>`
      SELECT resolution, id, workspace_id, role, workspace_status FROM public.app_find_login_employment(${userId}::uuid)`;
  }

  async login(input: Record<string, unknown>) {
    const email = validateEmail(input.email);
    const password = typeof input.password === 'string' ? input.password : '';
    if (!email || !password) {
      throw new UnauthorizedException({ error: { code: 'VALIDATION_ERROR', message: '邮箱与密码必填' } });
    }
    const user = await this.prisma.user.findUnique({ where: { email } });
    const ok = await argon2.verify(user?.passwordHash ?? await this.dummyHash, password).catch(() => false);
    if (!user?.passwordHash || !ok) {
      // 统一文案,不区分"用户不存在/密码错"(防枚举)
      throw new UnauthorizedException({ error: { code: 'AUTH_FAILED', message: '邮箱或密码不正确' } });
    }
    if (user.status !== 'active') {
      throw new UnauthorizedException({ error: { code: 'AUTH_DISABLED', message: '账号已停用,请联系管理员' } });
    }
    let memberships = await this.loginMemberships(user.id);
    if (memberships.length === 0) {
      const requestStatus = await this.joinRequests.applicantStatus(user.id);
      if (requestStatus === 'PENDING') {
        throw new ForbiddenException({ error: { code: 'JOIN_REQUEST_PENDING', message: '加入申请等待企业管理员确认' } });
      }
      if (requestStatus === 'EXPIRED') {
        throw new ForbiddenException({ error: { code: 'JOIN_REQUEST_CLOSED', message: '加入申请已关闭，请联系企业管理员获取邀请' } });
      }
      // Approval may have committed between the membership and request lookups.
      memberships = await this.loginMemberships(user.id);
    }
    const [activeMembership] = memberships;
    if (activeMembership?.resolution !== 'single' || memberships.length !== 1) throw ownershipReview();
    if (activeMembership.workspace_status !== 'ACTIVE') {
      throw new ForbiddenException({ error: { code: 'WORKSPACE_DISABLED', message: '该工作空间已停用，请联系运营' } });
    }
    const membership = {
      id: activeMembership.id,
      workspaceId: activeMembership.workspace_id,
      role: activeMembership.role,
    };
    const session = await this.sessions.issue(user.id, membership.workspaceId, membership.role as 'admin' | 'member');
    await this.audit.record({ realm: 'tenant', actorId: user.id, workspaceId: membership.workspaceId, action: 'auth.login', target: membership.workspaceId });
    return { user, membership, session };
  }

  async changePassword(userId: string, currentJti: string, input: Record<string, unknown>, workspaceId?: string): Promise<void> {
    const currentPassword = typeof input.currentPassword === 'string' ? input.currentPassword : '';
    const newPassword = validatePassword(input.newPassword);
    if (!currentPassword || !newPassword) {
      throw new UnauthorizedException({
        error: { code: 'VALIDATION_ERROR', message: '新密码至少 10 位且包含字母与数字' },
      });
    }
    if (currentPassword === newPassword) {
      throw new UnauthorizedException({ error: { code: 'VALIDATION_ERROR', message: '新密码不能与旧密码相同' } });
    }
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user?.passwordHash || !(await argon2.verify(user.passwordHash, currentPassword).catch(() => false))) {
      throw new UnauthorizedException({ error: { code: 'AUTH_FAILED', message: '旧密码不正确' } });
    }
    const passwordHash = await argon2.hash(newPassword);
    // 改密后让其他设备上的会话失效，当前会话保留，避免用户被立刻登出。
    const [, revokedSessions] = await this.prisma.$transaction([
      this.prisma.user.update({ where: { id: userId }, data: { passwordHash } }),
      this.prisma.session.updateManyAndReturn({
        where: { realm: 'tenant', subjectType: 'user', subjectId: userId, jti: { not: currentJti }, revokedAt: null },
        data: { revokedAt: new Date() },
        select: { jti: true },
      }),
    ]);
    this.realtime.disconnectSessions(revokedSessions);
    await this.audit.record({
      realm: 'tenant',
      actorId: userId,
      ...(workspaceId ? { workspaceId } : {}),
      action: 'auth.change_password',
    });
  }

  async logout(jti: string, userId: string, workspaceId?: string): Promise<void> {
    await this.sessions.revoke(jti);
    await this.audit.record({
      realm: 'tenant',
      actorId: userId,
      ...(workspaceId ? { workspaceId } : {}),
      action: 'auth.logout',
    });
  }

  /** SD2:切换当前工作空间 —— 必须是本人有效成员资格且工作空间处于 ACTIVE,重发会话 cookie。 */
  async switchWorkspace(userId: string, jti: string, workspaceId: string) {
    if (!UUID_RE.test(workspaceId)) {
      throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND', message: '工作空间不存在' } });
    }
    const membership = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.membership.findFirst({
        where: { userId, workspaceId, status: 'active' },
        include: { workspace: { select: { status: true } } },
      }),
    );
    if (!membership) {
      throw new UnauthorizedException({ error: { code: 'NOT_A_MEMBER', message: '你不属于该工作空间' } });
    }
    if (membership.workspace.status !== 'ACTIVE') {
      throw new ForbiddenException({ error: { code: 'WORKSPACE_DISABLED', message: '该工作空间已停用，请联系运营' } });
    }
    await requireLoginWorkspace(this.prisma, userId, membership.workspaceId);
    await this.sessions.revoke(jti);
    const targetWorkspaceId = membership.workspaceId;
    const session = await this.sessions.issue(userId, targetWorkspaceId, membership.role as 'admin' | 'member');
    await this.audit.record({ realm: 'tenant', actorId: userId, workspaceId: targetWorkspaceId, action: 'auth.switch_workspace', target: targetWorkspaceId });
    return session;
  }

  async createInvitation(workspaceId: string, actorId: string, input: Record<string, unknown>) {
    const email = validateEmail(input.email);
    const role = normalizeRole(input.role);
    if (!email || !role) {
      throw new UnauthorizedException({ error: { code: 'VALIDATION_ERROR', message: '邮箱与角色必填' } });
    }
    const existingUser = await this.prisma.user.findUnique({ where: { email } });
    const invitation = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockMembershipActor(tx, workspaceId, actorId, true);
      if (existingUser) {
        const alreadyMember = await tx.membership.findFirst({ where: { workspaceId, userId: existingUser.id } });
        if (alreadyMember) {
          throw new UnauthorizedException({ error: { code: 'ALREADY_MEMBER', message: '该用户已是工作空间成员' } });
        }
      }
      return tx.invitation.create({
        data: { workspaceId, email, role, token: randomBytes(24).toString('hex'), expiresAt: invitationExpiry() },
      });
    });
    await this.audit.record({ realm: 'tenant', actorId, workspaceId, action: 'members.invite', target: invitation.id, detail: { email, role } });
    return invitation;
  }

  async acceptInvitation(input: Record<string, unknown>) {
    const password = validatePassword(input.password);
    const token = typeof input.token === 'string' && input.token ? input.token : null;
    if (!token || !password) {
      throw new UnauthorizedException({ error: { code: 'VALIDATION_ERROR', message: '邀请链接无效或密码不合规(≥10 位含字母数字)' } });
    }
    const rows = await this.prisma.$queryRaw<
      Array<{
        id: string;
        workspace_id: string;
        email: string;
        role: string;
        expires_at: Date;
        accepted_at: Date | null;
        workspace_status: string;
      }>
    >`SELECT id, workspace_id, email, role, expires_at, accepted_at, workspace_status FROM public.app_lookup_invitation_by_token(${token})`;
    const invitation = rows[0];
    if (!invitation || !isInvitationUsable({ expiresAt: invitation.expires_at, acceptedAt: invitation.accepted_at })) {
      throw new UnauthorizedException({ error: { code: 'INVITE_INVALID', message: '邀请不存在、已使用或已过期' } });
    }
    if (invitation.workspace_status !== 'ACTIVE') {
      throw new ForbiddenException({ error: { code: 'WORKSPACE_DISABLED', message: '该工作空间已停用，请联系运营' } });
    }
    const existing = await this.prisma.user.findUnique({ where: { email: invitation.email } });
    if (existing && (existing.status !== 'active' || !existing.passwordHash ||
      !await argon2.verify(existing.passwordHash, password).catch(() => false))) {
      throw new UnauthorizedException({ error: { code: 'AUTH_FAILED', message: '邮箱或密码不正确' } });
    }
    const hash = existing ? null : await argon2.hash(password);
    const { user, membership } = await this.prisma.withWorkspace(invitation.workspace_id, async (tx) => {
      if (!existing) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('registration-email'), hashtext(${invitation.email.toLowerCase()}))`;
        if (await tx.user.findUnique({ where: { email: invitation.email }, select: { id: true } })) {
          throw ownershipReview();
        }
      }
      const active = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM public.workspace WHERE id = ${invitation.workspace_id}::uuid AND status = 'ACTIVE' FOR SHARE`;
      if (!active.length) throw ownershipReview();
      const user = existing ?? await tx.user.create({ data: { email: invitation.email, passwordHash: hash } });
      await lockFirstEmployment(tx, user.id);
      if (existing && !await tx.user.findFirst({
        where: { id: user.id, email: invitation.email, passwordHash: existing.passwordHash }, select: { id: true },
      })) throw ownershipReview();
      const claimed = await tx.invitation.updateMany({
        where: {
          id: invitation.id, workspaceId: invitation.workspace_id, email: invitation.email, role: invitation.role,
          token, acceptedAt: null, expiresAt: { gt: new Date() },
        },
        data: { acceptedAt: new Date() },
      });
      if (claimed.count === 0) {
        throw new UnauthorizedException({ error: { code: 'INVITE_INVALID', message: '邀请不存在、已使用或已过期' } });
      }
      const membership = await tx.membership.create({
        data: { userId: user.id, workspaceId: invitation.workspace_id, role: invitation.role },
      });
      return { user, membership };
    });
    await this.audit.record({
      realm: 'tenant',
      actorId: user.id,
      workspaceId: invitation.workspace_id,
      action: 'members.accept_invite',
      target: invitation.workspace_id,
      detail: { role: invitation.role },
    });
    const session = await this.sessions.issue(user.id, invitation.workspace_id, invitation.role as 'admin' | 'member');
    return { user, membership, session };
  }
}
