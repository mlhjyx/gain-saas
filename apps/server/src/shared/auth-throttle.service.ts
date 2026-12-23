import { HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@prisma/client';
import { createHmac } from 'node:crypto';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from './config.module.js';
import { hasWorkspaceTransaction, PrismaService } from './prisma.service.js';

export interface ThrottlePolicy {
  limit: number;
  windowMs: number;
}

export const THROTTLE_POLICIES = {
  tenantLogin: { limit: 5, windowMs: 15 * 60 * 1000 },
  tenantAcceptInvite: { limit: 10, windowMs: 15 * 60 * 1000 },
  opsLogin: { limit: 5, windowMs: 15 * 60 * 1000 },
  // 官网合作意向（公开端点，无登录态）：IP 短窗防连点/脚本刷，IP 日窗防批量；
  // 邮箱日窗防同一联系人被反复提交。按 HMAC 摘要计数，不落明文 IP/邮箱键。
  cooperationIntentIp: { limit: 5, windowMs: 10 * 60 * 1000 },
  cooperationIntentIpDaily: { limit: 30, windowMs: 24 * 60 * 60 * 1000 },
  cooperationIntentEmailDaily: { limit: 3, windowMs: 24 * 60 * 60 * 1000 },
} as const satisfies Record<string, ThrottlePolicy>;

/** Separate realms share the atomic SQL and pruning logic, never the admin throttle rows. */
export class ScopedLoginThrottle {
  private readonly table: Prisma.Sql;

  constructor(
    protected readonly prisma: PrismaClient,
    private readonly keySecret: string | Buffer,
    realm: 'app' | 'admin',
  ) {
    this.table = realm === 'admin' ? Prisma.sql`"admin_login_throttle"` : Prisma.sql`"auth_throttle"`;
  }

  keyFor(purpose: string, value: string | readonly string[]): string {
    // 单字段保留注册键的原有摘要格式，多字段用 JSON 数组保留字段边界。
    const identity = typeof value === 'string' ? value : JSON.stringify(value);
    const digest = createHmac('sha256', this.keySecret).update(`${purpose}:${identity}`).digest('hex');
    return `${purpose}:${digest}`;
  }

  /**
   * 原子「检查+计数」：单条 SQL 在行锁内完成窗口重置与自增，避免
   * check()/hit() 两步之间的并发窗口（匿名端点被并行请求打穿）。
   * 超限时抛 429，并在 error.retryAfterSeconds 给出当前窗口剩余秒数。
   */
  async consume(key: string, policy: ThrottlePolicy): Promise<void> {
    const now = new Date();
    const resetAt = new Date(now.getTime() + policy.windowMs);
    const rows = await this.prisma.$queryRaw<Array<{ count: number; retry_after_seconds: number }>>`
      INSERT INTO ${this.table} AS "auth_throttle" ("key", "count", "reset_at", "updated_at")
      VALUES (${key}, 1, ${resetAt}, ${now})
      ON CONFLICT ("key") DO UPDATE SET
        "count" = CASE
          WHEN "auth_throttle"."reset_at" <= ${now} THEN 1
          ELSE "auth_throttle"."count" + 1
        END,
        "reset_at" = CASE
          WHEN "auth_throttle"."reset_at" <= ${now} THEN ${resetAt}
          ELSE "auth_throttle"."reset_at"
        END,
        "updated_at" = ${now}
      RETURNING "count",
        GREATEST(1, CEIL(EXTRACT(EPOCH FROM ("reset_at" - ${now}))))::int AS "retry_after_seconds"
    `;
    this.pruneExpired(now);
    const row = rows[0];
    if (row && row.count > policy.limit) {
      const retryAfterSeconds = row.retry_after_seconds > 0 ? row.retry_after_seconds : 600;
      throw new HttpException(
        { error: { code: 'RATE_LIMITED', message: '尝试过多，请稍后再试', retryAfterSeconds } },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /**
   * 轻量清理过期计数行：每进程最多每 10 分钟异步触发一次，每次至多 1000 行，
   * 失败忽略（不影响限流判定）；防止一次性邮箱/IP 的计数行无限增长。
   */
  private lastPruneAt = 0;
  pruneExpired(now = new Date()): void {
    // The workspace proxy routes raw SQL through the business transaction.
    // Defer maintenance until its caller has left the transaction.
    if (hasWorkspaceTransaction()) return;
    if (now.getTime() - this.lastPruneAt < 10 * 60 * 1000) return;
    this.lastPruneAt = now.getTime();
    void this.prisma.$executeRaw`
      DELETE FROM ${this.table} WHERE "key" IN (
        SELECT "key" FROM ${this.table} WHERE "reset_at" <= ${now} LIMIT 1000 FOR UPDATE SKIP LOCKED
      )
    `.catch(() => undefined);
  }
}

/**
 * 持久化失败尝试限流:替代单进程内存 Map。
 * 重启不丢、多个 web 实例共享;窗口从首次尝试固定,成功后可清除。
 */
@Injectable()
export class AuthThrottleService extends ScopedLoginThrottle {
  constructor(
    prisma: PrismaService,
    @Inject(APP_CONFIG) config: AppConfig,
  ) {
    super(prisma, config.SESSION_SECRET, 'app');
  }

  async check(key: string, policy: ThrottlePolicy): Promise<void> {
    const entry = await this.prisma.authThrottle.findUnique({ where: { key } });
    if (!entry) return;
    if (entry.resetAt.getTime() <= Date.now()) {
      await this.prisma.authThrottle.deleteMany({ where: { key, resetAt: { lte: new Date() } } }).catch(() => undefined);
      return;
    }
    if (entry.count >= policy.limit) {
      throw new HttpException(
        { error: { code: 'RATE_LIMITED', message: '尝试过多，请稍后再试' } },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  /** 记一次尝试;窗口从首次尝试开始,不因后续尝试延长。 */
  async hit(key: string, policy: ThrottlePolicy): Promise<void> {
    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      await tx.authThrottle.deleteMany({ where: { key, resetAt: { lte: now } } });
      await tx.authThrottle.upsert({
        where: { key },
        create: { key, count: 1, resetAt: new Date(now.getTime() + policy.windowMs) },
        update: { count: { increment: 1 } },
      });
    });
    this.pruneExpired(now);
  }

  async success(key: string): Promise<void> {
    await this.prisma.authThrottle.deleteMany({ where: { key } }).catch(() => undefined);
  }
}
