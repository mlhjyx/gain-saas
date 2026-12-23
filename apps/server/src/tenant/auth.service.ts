import {
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ownershipReview, requireLoginWorkspace } from './employment.js';
import * as argon2 from 'argon2';
import { randomBytes } from 'node:crypto';
import { PrismaService } from '../shared/prisma.service.js';
import { AuditService } from '../shared/audit.service.js';
import {
  validateEmail,
  validatePassword,
} from './auth.helpers.js';
import { SessionService } from './session.service.js';
import { RealtimeEventsService } from './realtime-events.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class AuthService {

  private readonly dummyHash = argon2.hash(randomBytes(32));

  constructor(
    private readonly prisma: PrismaService,
    private readonly sessions: SessionService,
    private readonly audit: AuditService,
    private readonly realtime: RealtimeEventsService,
  ) {}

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
    const memberships = await this.loginMemberships(user.id);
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

  async changePassword(userId: string, currentJti: string, input: Record<string, unknown>, workspaceId: string): Promise<void> {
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
    // Password verification can outlive the request's initial authorization.
    // Recheck the same session under the membership lock before saving.
    const revokedSessions = await this.prisma.withWorkspace(workspaceId, async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'),hashtext(${workspaceId.toLowerCase()}))`;
      const [current] = await tx.$queryRaw<{id:string}[]>`
        SELECT id FROM public.users WHERE id=${userId}::uuid AND status='active'
          AND password_hash=${user.passwordHash} FOR UPDATE`;
      if (!current) throw ownershipReview();
      await requireLoginWorkspace(tx,userId,workspaceId);
      const [session] = await tx.$queryRaw<{valid:boolean}[]>`
        SELECT true AS valid FROM public.session WHERE jti=${currentJti} AND realm='tenant'
          AND subject_type='user' AND subject_id=${userId} AND revoked_at IS NULL
          AND (workspace_id=${workspaceId}::uuid OR workspace_id IS NULL)
          AND expires_at>(clock_timestamp() AT TIME ZONE 'UTC') FOR SHARE`;
      if (!session) throw ownershipReview();
      await tx.user.update({ where: { id: userId }, data: { passwordHash } });
      return tx.session.updateManyAndReturn({
        where: { realm: 'tenant', subjectType: 'user', subjectId: userId, jti: { not: currentJti }, revokedAt: null },
        data: { revokedAt: new Date() },
        select: { jti: true },
      });
    });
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
}
