import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service.js';

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/u;
const CLAIM_TTL_MS = 2 * 60_000;
const EXPIRY_BATCH_SIZE = 500;

const responseFields = {
  requestHash: true,
  responseStatus: true,
  responseBody: true,
  expiresAt: true,
} as const;

export interface IdempotencyRecordShape {
  expiresAt: Date;
  requestHash: string;
  responseBody: Prisma.JsonValue;
  responseStatus: number;
}

type RecordKey = { workspaceId: string; scope: string; key: string };
type Claim = { kind: 'claimed'; id: string }
  | { kind: 'existing'; record: IdempotencyRecordShape }
  | { kind: 'busy' };

@Injectable()
export class IdempotencyService {
  constructor(private readonly prisma: PrismaService) {}

  /** sha256(JSON 请求体)，无体传 null。 */
  requestHash(body: unknown): string {
    return createHash('sha256')
      .update(JSON.stringify(body ?? null))
      .digest('hex');
  }

  async lookup(workspaceId: string, scope: string, key: string): Promise<IdempotencyRecordShape | null> {
    return this.prisma.withWorkspace(workspaceId, tx => tx.idempotencyRecord.findUnique({
      where: { workspaceId_scope_key: { workspaceId, scope, key }, expiresAt: { gt: new Date() } },
      select: responseFields,
    }));
  }

  async claim(where: RecordKey, requestHash: string): Promise<Claim> {
    const { workspaceId, scope, key } = where;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { id } = await this.prisma.withWorkspace(workspaceId, async tx => {
          const now = new Date();
          await tx.idempotencyRecord.deleteMany({ where: { ...where, expiresAt: { lte: now } } });
          return tx.idempotencyRecord.create({
            data: { ...where, requestHash, responseStatus: 0, responseBody: Prisma.JsonNull,
              expiresAt: new Date(now.getTime() + CLAIM_TTL_MS) },
            select: { id: true },
          });
        }, { requireTopLevel: true });
        return { kind: 'claimed', id };
      } catch (error) {
        // A uniqueness failure aborts the insert transaction. Read the winner in a new transaction.
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002') throw error;
        const record = await this.lookup(workspaceId, scope, key);
        if (record) return { kind: 'existing', record };
        // The prior reservation expired or was released while we were reading it.
      }
    }
    return { kind: 'busy' };
  }

  async complete(workspaceId: string, id: string, responseStatus: number, body: unknown): Promise<boolean> {
    const result = await this.prisma.withWorkspace(workspaceId, tx => tx.idempotencyRecord.updateMany({
      where: { workspaceId, id, responseStatus: 0 },
      data: { responseStatus, responseBody: body == null ? Prisma.JsonNull : body as Prisma.InputJsonValue,
        expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS) },
    }));
    return result.count === 1;
  }

  async release(workspaceId: string, id: string): Promise<void> {
    await this.prisma.withWorkspace(workspaceId, tx => tx.idempotencyRecord.deleteMany({
      where: { workspaceId, id, responseStatus: 0 },
    }));
  }

  async expireWorkspaceBatch(workspaceId: string, now: Date): Promise<number> {
    // Exclude discovery receipts even if their permanent expiry timestamp was overwritten.
    // Materialize the locked batch once so rescans cannot exceed the deletion limit.
    return this.prisma.withWorkspace(workspaceId, tx => tx.$executeRaw`
      WITH batch AS MATERIALIZED (
        SELECT id FROM public.idempotency_record
        WHERE workspace_id = ${workspaceId}::uuid
          AND expires_at < (${now.toISOString()}::timestamptz AT TIME ZONE 'UTC')
          AND NOT starts_with(scope, 'discovery.')
        ORDER BY expires_at, id
        LIMIT ${EXPIRY_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM public.idempotency_record AS receipt
      USING batch
      WHERE receipt.id = batch.id
    `);
  }
}
