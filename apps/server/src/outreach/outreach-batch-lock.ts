import { Inject, Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config/configuration.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';

export const OUTREACH_BATCH_LOCK = Symbol('OUTREACH_BATCH_LOCK');

export type BatchLockOutcome<T> = { acquired: true; result: T } | { acquired: false };

/**
 * 批次级互斥（P4-04 + Wave 3 I3）：多进程/多实例并发推进同一批次时的硬防线。
 *
 * Wave 3 I3 升级：彻底移除会话级 pg_try_advisory_lock 与跨网络 I/O 长事务 pg_try_advisory_xact_lock，
 * 改用 PgBouncer Transaction Pooling 安全的短事务 FOR UPDATE SKIP LOCKED 行级租约
 * （public.app_claim_outreach_batch_lease / public.app_release_outreach_batch_lease）：
 * - 认领与释放各为单语句短事务，绝不在 SMTP 网络 I/O 期间占用数据库连接；
 * - 无任何会话级锁状态，兼容 PgBouncer transaction pooling；
 * - 进程异常崩溃后租约随 worker_lease_until 自动过期恢复。
 */
export interface OutreachBatchLock {
  withLock<T>(
    batchId: string,
    fn: (leaseToken?: string) => Promise<T>,
    options?: { purpose?: 'ORDINARY' | 'MANUAL_REPLY' },
  ): Promise<BatchLockOutcome<T>>;
}

const DEFAULT_LEASE_TTL_MS = 120_000;

@Injectable()
export class PostgresBatchLeaseLock implements OutreachBatchLock {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}

  private leaseTtlMs(): number {
    const seconds = this.config?.OUTREACH_SEND_LOCK_TTL_SECONDS;
    if (typeof seconds === 'number' && Number.isFinite(seconds) && seconds >= 30) {
      return Math.min(seconds * 1000, 3_600_000);
    }
    return DEFAULT_LEASE_TTL_MS;
  }

  async withLock<T>(
    batchId: string,
    fn: (leaseToken?: string) => Promise<T>,
    options?: { purpose?: 'ORDINARY' | 'MANUAL_REPLY' },
  ): Promise<BatchLockOutcome<T>> {
    const purpose = options?.purpose ?? 'ORDINARY';
    const leaseToken = randomUUID();
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + this.leaseTtlMs());

    const rows = await this.prisma.$queryRaw<Array<{ outcome?: string; acquired?: boolean }>>`
      SELECT outcome
      FROM public.app_claim_outreach_batch_lease_v2(
        ${batchId}::uuid,
        ${leaseToken}::uuid,
        ${now},
        ${leaseUntil},
        ${purpose}
      )
    `;

    const outcome = rows[0]?.outcome;
    // 批次不存在（孤儿 job）：允许进入 fn() 让发送服务返回 OUTREACH_BATCH_NOT_FOUND 以便取消 job。
    if (outcome === 'NOT_FOUND') {
      return { acquired: true, result: await fn(undefined) };
    }
    if (outcome !== 'ACQUIRED' && rows[0]?.acquired !== true) {
      return { acquired: false };
    }

    try {
      return { acquired: true, result: await fn(leaseToken) };
    } finally {
      await this.releaseLease(batchId, leaseToken, purpose);
    }
  }

  private async releaseLease(
    batchId: string,
    leaseToken: string,
    purpose: 'ORDINARY' | 'MANUAL_REPLY',
  ): Promise<void> {
    try {
      if (typeof (this.prisma as { $executeRaw?: unknown }).$executeRaw === 'function') {
        await this.prisma.$executeRaw`
          SELECT public.app_release_outreach_batch_lease_v2(${batchId}::uuid, ${leaseToken}::uuid, ${purpose})
        `;
      } else {
        await this.prisma.$queryRaw`
          SELECT public.app_release_outreach_batch_lease_v2(${batchId}::uuid, ${leaseToken}::uuid, ${purpose})
        `;
      }
    } catch {
      // 释放失败不掩盖业务异常；租约会随 worker_lease_until 到期自动回收。
    }
  }
}

/** 向后兼容导出别名（内部已升级为 FOR UPDATE SKIP LOCKED 事务级租约，无会话级 advisory lock）。 */
export const PostgresAdvisoryBatchLock = PostgresBatchLeaseLock;
