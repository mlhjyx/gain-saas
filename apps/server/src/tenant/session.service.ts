import { Inject, Injectable } from '@nestjs/common';
import { SignJWT, jwtVerify } from 'jose';
import { randomBytes } from 'node:crypto';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { PrismaService } from '../shared/prisma.service.js';
import { ownershipReview, requireLoginWorkspace } from './employment.js';
import { shouldRefreshSession } from './auth.helpers.js';
import { RealtimeEventsService } from './realtime-events.service.js';

/**
 * SaaS 自有会话:HS256 JWT(httpOnly cookie)+ session 行(可吊销)。
 * claims:sub(用户 id)/ wid(当前工作空间)/ role;iss 固定 gain-saas:tenant。
 * 与引擎 JWT(RS256,现铸 ≤60s)完全分离(PRD §2.3)。
 */

export const SESSION_COOKIE = 'saas_session';

export interface SessionClaims {
  userId: string;
  workspaceId: string;
  role: 'admin' | 'member';
  jti: string;
  exp: number;
}

@Injectable()
export class SessionService {
  private readonly secret: Uint8Array;
  private readonly ttlSeconds: number;
  private readonly isProduction: boolean;

  constructor(
    @Inject(APP_CONFIG) config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly realtime: RealtimeEventsService,
  ) {
    this.secret = new TextEncoder().encode(config.SESSION_SECRET);
    this.ttlSeconds = config.SESSION_TTL_MINUTES * 60;
    this.isProduction = config.NODE_ENV === 'production';
  }

  async issue(userId: string, workspaceId: string, role: 'admin' | 'member'): Promise<{ token: string; claims: SessionClaims }> {
    const jti = randomBytes(16).toString('hex');
    const now = Math.floor(Date.now() / 1000);
    const exp = now + this.ttlSeconds;
    const claims = { userId, workspaceId, role, jti, exp };
    const token = await this.sign(claims, now);
    await this.prisma.withWorkspace(workspaceId, async tx => {
      // A handover must either revoke this session or finish before we verify its role.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'), hashtext(${workspaceId.toLowerCase()}))`;
      await requireLoginWorkspace(tx, userId, workspaceId);
      if (!await tx.membership.findFirst({where:{userId,workspaceId,role,status:'active'},select:{id:true}})) {
        throw ownershipReview();
      }
      await tx.session.create({
        data: { jti, realm: 'tenant', subjectType: 'user', subjectId: userId, workspaceId, expiresAt: new Date(exp * 1000) },
      });
    });
    return { token, claims };
  }

  async refresh(claims: SessionClaims, role: SessionClaims['role']): Promise<{ token: string; claims: SessionClaims } | null> {
    await requireLoginWorkspace(this.prisma, claims.userId, claims.workspaceId);
    const now = new Date();
    const issuedAt = Math.floor(now.getTime() / 1000);
    const exp = issuedAt + this.ttlSeconds;
    const expiresAt = new Date(exp * 1000);
    // 保留 jti，且并发时较早发起的写入不能缩短已续期的会话。
    const { count } = await this.prisma.session.updateMany({
      where: {
        jti: claims.jti,
        realm: 'tenant',
        subjectType: 'user',
        subjectId: claims.userId,
        revokedAt: null,
        expiresAt: { gt: now, lte: expiresAt },
        OR: [{ workspaceId: claims.workspaceId }, { workspaceId: null }],
      },
      data: { expiresAt },
    });
    if (count === 0) return null;
    const renewedClaims = { ...claims, role, exp };
    const token = await this.sign(renewedClaims, issuedAt);
    return { token, claims: renewedClaims };
  }

  private sign(claims: SessionClaims, issuedAt: number): Promise<string> {
    return new SignJWT({ wid: claims.workspaceId, role: claims.role })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer('gain-saas:tenant')
      .setSubject(claims.userId)
      .setJti(claims.jti)
      .setIssuedAt(issuedAt)
      .setExpirationTime(claims.exp)
      .sign(this.secret);
  }

  async verify(token: string): Promise<SessionClaims | null> {
    try {
      const { payload } = await jwtVerify(token, this.secret, { issuer: 'gain-saas:tenant' });
      const role = payload.role === 'admin' ? 'admin' : payload.role === 'member' ? 'member' : null;
      if (!payload.sub || typeof payload.wid !== 'string' || !role) return null;
      const workspaceId = payload.wid.toLowerCase();
      // 吊销/过期检查(session 表为准,cookie 只是凭证载体)
      const row = await this.prisma.session.findUnique({ where: { jti: String(payload.jti) } });
      if (!row || row.realm !== 'tenant' || row.subjectType !== 'user' || row.subjectId !== payload.sub || row.revokedAt || row.expiresAt.getTime() < Date.now()) return null;
      if (row.workspaceId !== null && row.workspaceId !== workspaceId) return null;
      return {
        userId: payload.sub,
        workspaceId,
        role,
        jti: String(payload.jti),
        exp: Number(payload.exp),
      };
    } catch {
      return null;
    }
  }

  async revoke(jti: string): Promise<void> {
    await this.prisma.session.updateMany({ where: { jti }, data: { revokedAt: new Date() } });
    this.realtime.disconnectSessions([{ jti }]);
  }

  clearCookieOptions() {
    return {
      httpOnly: true,
      sameSite: 'lax' as const,
      path: '/',
      secure: this.isProduction,
    };
  }

  cookieOptions(maxAgeSeconds: number) {
    return {
      ...this.clearCookieOptions(),
      maxAge: maxAgeSeconds * 1000,
    };
  }

  get ttl(): number {
    return this.ttlSeconds;
  }

  needsRefresh(exp: number): boolean {
    return shouldRefreshSession(exp, this.ttlSeconds);
  }
}
