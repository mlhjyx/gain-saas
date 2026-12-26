import { createHash } from 'node:crypto';
import { BadRequestException, ConflictException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from './prisma.service.js';

/**
 * 幂等键（P5b-05）：BFF 变更请求可携带 `Idempotency-Key`，同一（租户, 路由, 键）
 * 只真正执行一次；重放返回首次响应。同键不同请求体返回 409（复用键属误用）。
 *
 * 记录保留 24h：到期前重放仍返回原响应，到期后由维护任务清理（当前按需惰性清理，
 * 行数规模 = 每日变更请求量，短期无压力）。
 */

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
export const IDEMPOTENCY_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/u;

export interface IdempotencyRecordShape {
  expiresAt: Date;
  requestHash: string;
  responseBody: Prisma.JsonValue;
  responseStatus: number;
}

@Injectable()
export class IdempotencyService {
  constructor(private readonly prisma: PrismaService) {}

  /** sha256(规范化 JSON 请求体)；GET 无体传 null。 */
  requestHash(body: unknown): string {
    return IdempotencyService.requestHash(body);
  }

  static requestHash(body: unknown): string {
    return createHash('sha256')
      .update(JSON.stringify(body ?? null))
      .digest('hex');
  }

  async lookup(
    workspaceId: string,
    scope: string,
    key: string,
  ): Promise<IdempotencyRecordShape | null> {
    return this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.idempotencyRecord.findUnique({
        where: { workspaceId_scope_key: { workspaceId, scope, key } },
        select: {
          requestHash: true,
          responseStatus: true,
          responseBody: true,
          expiresAt: true,
        },
      }),
    );
  }

  /**
   * 记录首次响应；并发同键（唯一约束冲突）时返回已存在行，由调用方按重放处理。
   */
  async save(input: {
    body: unknown;
    key: string;
    requestHash: string;
    responseStatus: number;
    scope: string;
    workspaceId: string;
  }): Promise<IdempotencyRecordShape> {
    const expiresAt = new Date(Date.now() + IDEMPOTENCY_TTL_MS);
    try {
      return await this.prisma.withWorkspace(input.workspaceId, (tx) =>
        tx.idempotencyRecord.create({
          data: {
            workspaceId: input.workspaceId,
            scope: input.scope,
            key: input.key,
            requestHash: input.requestHash,
            responseStatus: input.responseStatus,
            responseBody: (input.body ?? null) as Prisma.InputJsonValue,
            expiresAt,
          },
          select: {
            requestHash: true,
            responseStatus: true,
            responseBody: true,
            expiresAt: true,
          },
        }),
      );
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === 'P2002'
      ) {
        const existing = await this.lookup(
          input.workspaceId,
          input.scope,
          input.key,
        );
        if (existing) return existing;
      }
      throw error;
    }
  }
}

export function optionalIdempotencyKey(value: string | undefined) {
  if (value !== undefined && !IDEMPOTENCY_KEY_PATTERN.test(value)) {
    throw new BadRequestException({ error: { code: 'IDEMPOTENCY_KEY_INVALID', message: '幂等键格式无效' } });
  }
  return value;
}

// For handlers that own their write transaction. Keep the route scope stable,
// and bind the caller's key to the authenticated actor and target resource.
export function writeIntent(workspaceId: string, scope: string, actor: string, target: string, key: string, body: unknown) {
  const identity = { workspaceId, scope, key: JSON.stringify([actor, target, key]) };
  const requestHash = IdempotencyService.requestHash(body);
  const where = { workspaceId_scope_key: identity };
  return {
    where,
    data: { ...identity, requestHash, expiresAt: new Date(Date.now() + IDEMPOTENCY_TTL_MS) },
    async lock(tx: Prisma.TransactionClient) {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(identity)}, 0))`;
      const prior = await tx.idempotencyRecord.findUnique({ where });
      if (prior && prior.requestHash !== requestHash) {
        throw new ConflictException({ error: { code: 'IDEMPOTENCY_KEY_REUSED', message: '相同幂等键不能用于不同请求' } });
      }
      return prior;
    },
  };
}
