import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { PrismaService } from '../shared/prisma.service.js';
import { PostgresBatchLeaseLock } from './outreach-batch-lock.js';

const BATCH_ID = '11111111-1111-4111-8111-111111111111';

class FakeLeasePrisma {
  outcome: 'ACQUIRED' | 'LOCKED' | 'NOT_FOUND' = 'ACQUIRED';
  queries: string[] = [];
  released: Array<{ batchId: string; token: string }> = [];

  async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    const sql = strings.join('?');
    this.queries.push(sql);
    if (sql.includes('app_claim_outreach_batch_lease')) {
      return [{ outcome: this.outcome }];
    }
    if (sql.includes('app_release_outreach_batch_lease')) {
      this.released.push({ batchId: String(values[0]), token: String(values[1]) });
      return [{ app_release_outreach_batch_lease: 1 }];
    }
    return [];
  }

  async $executeRaw(strings: TemplateStringsArray, ...values: unknown[]) {
    const sql = strings.join('?');
    this.queries.push(sql);
    if (sql.includes('app_release_outreach_batch_lease')) {
      this.released.push({ batchId: String(values[0]), token: String(values[1]) });
      return 1;
    }
    return 0;
  }
}

describe('PostgresBatchLeaseLock（Wave 3 I3：FOR UPDATE SKIP LOCKED 短事务租约）', () => {
  it('成功抢占租约后执行回调并在 finally 按 lease_token 释放，不使用任何会话 advisory lock', async () => {
    const prisma = new FakeLeasePrisma();
    const lock = new PostgresBatchLeaseLock(prisma as unknown as PrismaService);
    const fn = vi.fn(async () => 'ok');

    const outcome = await lock.withLock(BATCH_ID, fn);

    expect(outcome).toEqual({ acquired: true, result: 'ok' });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(prisma.released).toHaveLength(1);
    expect(prisma.released[0]!.batchId).toBe(BATCH_ID);
    expect(prisma.queries.some((sql) => sql.includes('app_claim_outreach_batch_lease'))).toBe(true);
    expect(prisma.queries.some((sql) => sql.includes('pg_try_advisory_lock'))).toBe(false);
    expect(prisma.queries.some((sql) => sql.includes('pg_advisory_unlock'))).toBe(false);
  });

  it('租约被其他 worker 占用（LOCKED）时返回 acquired=false 且不执行回调、不误释放', async () => {
    const prisma = new FakeLeasePrisma();
    prisma.outcome = 'LOCKED';
    const lock = new PostgresBatchLeaseLock(prisma as unknown as PrismaService);
    const fn = vi.fn(async () => 'never');

    const outcome = await lock.withLock(BATCH_ID, fn);

    expect(outcome).toEqual({ acquired: false });
    expect(fn).not.toHaveBeenCalled();
    expect(prisma.released).toHaveLength(0);
  });

  it('批次不存在（NOT_FOUND）时放行回调让发送层返回 OUTREACH_BATCH_NOT_FOUND 且不调用释放', async () => {
    const prisma = new FakeLeasePrisma();
    prisma.outcome = 'NOT_FOUND';
    const lock = new PostgresBatchLeaseLock(prisma as unknown as PrismaService);
    const fn = vi.fn(async () => 'orphan-handled');

    const outcome = await lock.withLock(BATCH_ID, fn);

    expect(outcome).toEqual({ acquired: true, result: 'orphan-handled' });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(prisma.released).toHaveLength(0);
  });

  it('回调抛错时仍然释放租约', async () => {
    const prisma = new FakeLeasePrisma();
    const lock = new PostgresBatchLeaseLock(prisma as unknown as PrismaService);

    await expect(
      lock.withLock(BATCH_ID, async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');

    expect(prisma.released).toHaveLength(1);
    expect(prisma.released[0]!.batchId).toBe(BATCH_ID);
  });

  it('PgBouncer 事务池安全回归：outreach-batch-lock.ts 绝不包含会话级 pg_try_advisory_lock', () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const source = readFileSync(join(here, 'outreach-batch-lock.ts'), 'utf8');
    expect(source).not.toContain('pg_try_advisory_lock(');
    expect(source).not.toContain('pg_advisory_unlock(');
    expect(source).toContain('app_claim_outreach_batch_lease');
    expect(source).toContain('app_release_outreach_batch_lease');
  });
});
