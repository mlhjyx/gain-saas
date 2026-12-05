import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, type CooperationIntentStatus } from '@prisma/client';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { AuthThrottleService, THROTTLE_POLICIES } from '../shared/auth-throttle.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { parseCooperationIntentPayload } from './cooperation-payload.js';
import { cleanEmail, cleanText, ContentRejectedError } from './cooperation-sanitizer.js';

const FOLLOWUP_STATUSES = new Set<string>(['NEW', 'CONTACTED', 'CLOSED']);
const LIST_STATUSES = new Set([...FOLLOWUP_STATUSES, 'ERASED']);
const ERASE_PREVIEW_TTL_MS = 10 * 60 * 1000;
const ERASE_PREVIEW_TOKEN = /^(\d{1,16})\.([a-f0-9]{64})\.([a-f0-9]{64})$/;
export const COOPERATION_ERASURE_BATCH_SIZE = 100;

export interface SubmitContext {
  /** 客户端 IP（用于限流与取证；只落 HMAC 摘要，不存明文）。 */
  ip?: string | undefined;
  userAgent?: string | undefined;
}

/**
 * 官网合作意向：公开提交 + 运营台读取/跟进。
 * - 限流：同一 IP 短窗 + 日窗，同一邮箱日窗；命中返回 429。
 * - 清洗：parseCooperationIntentPayload 拒绝 HTML/脚本载荷（400 INVALID_CONTENT）。
 * - 存储：本仓 cooperation_intent；不创建引擎 Company/Lead 主状态。
 */
@Injectable()
export class CooperationIntentService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly throttle: AuthThrottleService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async submit(body: unknown, context: SubmitContext): Promise<{ id: string; createdAt: Date }> {
    const ip = context.ip ?? 'unknown';
    const ipDigest = this.hashValue('ip', ip);
    // 同一维度下不同策略必须用不同键：共用键会让两次 hit 把短窗配额翻倍消耗。
    const ipShortKey = `coop-intent:ip:short:${ipDigest}`;
    const ipDailyKey = `coop-intent:ip:daily:${ipDigest}`;

    // 原子计数（单条 SQL，行锁内判定）：先计数再校验，恶意/畸形请求同样消耗配额。
    await this.throttle.consume(ipShortKey, THROTTLE_POLICIES.cooperationIntentIp);
    await this.throttle.consume(ipDailyKey, THROTTLE_POLICIES.cooperationIntentIpDaily);

    let payload;
    try {
      payload = parseCooperationIntentPayload(body);
    } catch (error) {
      if (error instanceof ContentRejectedError) {
        throw new BadRequestException({
          error: {
            code: 'INVALID_CONTENT',
            message: '提交内容不合法，请检查后重试',
            details: [{ field: error.field, reason: error.reason }],
          },
        });
      }
      throw new BadRequestException({
        error: { code: 'VALIDATION_FAILED', message: '请求体必须是 JSON 对象' },
      });
    }

    const emailKey = this.emailThrottleKey(payload.email);
    await this.throttle.consume(emailKey, THROTTLE_POLICIES.cooperationIntentEmailDaily);

    const userAgent = (context.userAgent ?? '').slice(0, 300) || null;
    const row = await this.prisma.cooperationIntent.create({
      data: {
        name: payload.name,
        email: payload.email,
        company: payload.company,
        contact: payload.contact,
        industry: payload.industry,
        region: payload.region,
        message: payload.message,
        source: 'website',
        ipHash: ipDigest,
        userAgent,
      },
      select: { id: true, createdAt: true },
    });
    return row;
  }

  async list(query: { status?: string; limit?: number; offset?: number }) {
    const status = query.status && LIST_STATUSES.has(query.status) ? (query.status as CooperationIntentStatus) : undefined;
    if (query.status && !status) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_FAILED', message: 'status 只能是 NEW / CONTACTED / CLOSED / ERASED' },
      });
    }
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
    const offset = Math.max(query.offset ?? 0, 0);
    const where: Prisma.CooperationIntentWhereInput = status ? { status } : {};

    const [rows, total, grouped] = await Promise.all([
      this.prisma.cooperationIntent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
        select: {
          id: true, status: true, source: true, createdAt: true, updatedAt: true, erasedAt: true,
          name: true, email: true, company: true, contact: true, industry: true, region: true,
          message: true, note: true, handledAt: true,
        },
      }),
      this.prisma.cooperationIntent.count({ where }),
      this.prisma.cooperationIntent.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);

    const intents = rows.map((row) => {
      const { id, status, source, createdAt, updatedAt, erasedAt } = row;
      return status === 'ERASED' ? { id, status, source, createdAt, updatedAt, erasedAt } : row;
    });
    const counts: Record<CooperationIntentStatus, number> = { NEW: 0, CONTACTED: 0, CLOSED: 0, ERASED: 0 };
    for (const group of grouped) counts[group.status] = group._count._all;
    return { intents, total, counts, limit, offset };
  }

  async update(input: {
    id: string;
    status?: unknown;
    note?: unknown;
    actorId: string;
  }): Promise<{ id: string }> {
    const data: Prisma.CooperationIntentUpdateManyMutationInput = {};
    if (input.status !== undefined) {
      if (typeof input.status !== 'string' || !FOLLOWUP_STATUSES.has(input.status)) {
        throw new BadRequestException({
          error: { code: 'VALIDATION_FAILED', message: 'status 只能是 NEW / CONTACTED / CLOSED' },
        });
      }
      data.status = input.status as CooperationIntentStatus;
      if (input.status === 'NEW') {
        data.handledAt = null;
        data.handledBy = null;
      } else {
        data.handledAt = new Date();
        data.handledBy = input.actorId;
      }
    }
    if (input.note !== undefined) {
      try {
        data.note = cleanText('note', input.note, { max: 1000, multiline: true });
      } catch (error) {
        if (error instanceof ContentRejectedError) {
          throw new BadRequestException({
            error: {
              code: 'INVALID_CONTENT',
              message: '备注包含不允许的内容',
              details: [{ field: 'note', reason: error.reason }],
            },
          });
        }
        throw error;
      }
    }
    if (Object.keys(data).length === 0) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_FAILED', message: '至少提供 status 或 note' },
      });
    }

    const updated = await this.prisma.cooperationIntent.updateMany({
      where: { id: input.id, status: { not: 'ERASED' } },
      data,
    });
    if (updated.count === 0) {
      const current = await this.prisma.cooperationIntent.findUnique({
        where: { id: input.id },
        select: { id: true },
      });
      if (!current) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '合作意向不存在' } });
      }
      throw new ConflictException({
        error: { code: 'COOPERATION_INTENT_ERASED' },
      });
    }
    await this.audit.record({
      realm: 'ops',
      actorId: input.actorId,
      action: 'cooperation_intent.update',
      target: input.id,
      detail: {
        status: typeof input.status === 'string' ? input.status : undefined,
        noteChanged: input.note !== undefined,
      },
    });
    return { id: input.id };
  }

  async previewErasure(rawEmail: unknown, actorId: string): Promise<{ count: number; previewToken: string | null }> {
    const email = this.parseErasureEmail(rawEmail);
    const matches = await this.findErasureMatches(this.prisma, email, false).catch(() => {
      throw this.erasureUnavailable();
    });
    if (matches.length === 0) return { count: 0, previewToken: null };
    const expiresAt = Date.now() + ERASE_PREVIEW_TTL_MS;
    const claims = `${expiresAt}.${this.matchDigest(matches)}`;
    return { count: matches.length, previewToken: `${claims}.${this.signPreview(actorId, email, claims)}` };
  }

  async erase(rawEmail: unknown, previewToken: unknown, actorId: string): Promise<{ count: number }> {
    const email = this.parseErasureEmail(rawEmail);
    const parts = typeof previewToken === 'string' ? ERASE_PREVIEW_TOKEN.exec(previewToken) : null;
    if (!parts) throw this.previewRequired();
    const [, expiry = '', digest = '', signature = ''] = parts;
    const expiresAt = Number(expiry);
    const now = Date.now();
    if (expiresAt <= now || expiresAt > now + ERASE_PREVIEW_TTL_MS) throw this.previewRequired();
    if (!timingSafeEqual(
      Buffer.from(signature, 'hex'),
      Buffer.from(this.signPreview(actorId, email, `${expiry}.${digest}`), 'hex'),
    )) {
      throw this.previewRequired();
    }

    return this.prisma.$transaction(async (tx) => {
      const matches = await this.findErasureMatches(tx, email, true);
      if (expiresAt <= Date.now()) throw this.previewRequired();
      // Matching rows can transition to ERASED only once. A retry after that
      // transition must never touch an email throttle recreated in the meantime.
      if (matches.length === 0) return { count: 0 };
      if (digest !== this.matchDigest(matches)) {
        throw this.previewRequired();
      }
      const intentIds = matches.map(({ id }) => id);
      await this.eraseLockedIntents(tx, intentIds, [email]);
      await tx.auditLog.create({
        data: {
          realm: 'ops', actorId, action: 'cooperation_intent.erase',
          detail: { intentIds, count: intentIds.length },
        },
      });
      return { count: intentIds.length };
    }).catch((error: unknown) => {
      if (error instanceof ConflictException) throw error;
      throw this.erasureUnavailable();
    });
  }

  async eraseExpiredBatch(retentionMonths: number): Promise<number> {
    // 防御：0、负数或小数会让 make_interval 立即擦掉未到期记录。
    if (!Number.isInteger(retentionMonths) || retentionMonths < 1 || retentionMonths > 12) {
      throw new RangeError('retentionMonths must be an integer between 1 and 12');
    }
    return this.prisma.$transaction(async (tx) => {
      const matches = await tx.$queryRaw<Array<{ id: string; email: string }>>`
        SELECT id, email FROM public.cooperation_intent
        WHERE status = 'CLOSED'
          AND closed_at <= (statement_timestamp() AT TIME ZONE 'UTC')
            - make_interval(months => ${retentionMonths}::int)
        ORDER BY closed_at, id
        LIMIT ${COOPERATION_ERASURE_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      `;
      if (matches.length === 0) return 0;
      const intentIds = matches.map(({ id }) => id);
      await this.eraseLockedIntents(tx, intentIds, matches.map(({ email }) => email));
      await tx.auditLog.create({
        data: {
          realm: 'ops', actorId: 'system', action: 'cooperation_intent.erase_expired',
          detail: { intentIds, count: intentIds.length },
        },
      });
      return intentIds.length;
    });
  }

  /** Both erasure paths lock the selected intents before calling this. */
  private async eraseLockedIntents(tx: Prisma.TransactionClient, intentIds: string[], emails: string[]) {
    await tx.cooperationIntent.updateMany({
      where: { id: { in: intentIds } },
      data: {
        status: 'ERASED', erasedAt: new Date(),
        name: '', email: '', contact: null, message: null, note: null,
        company: null, industry: null, region: null,
        ipHash: null, userAgent: null, handledBy: null, handledAt: null,
      },
    });
    const keys = [...new Set(emails.map((email) => this.emailThrottleKey(email)))];
    await tx.authThrottle.deleteMany({ where: { key: { in: keys } } });
  }

  private parseErasureEmail(rawEmail: unknown): string {
    try {
      return cleanEmail(typeof rawEmail === 'string' ? rawEmail.normalize('NFKC') : rawEmail);
    } catch (error) {
      if (!(error instanceof ContentRejectedError)) throw error;
      throw new BadRequestException({
        error: { code: 'COOPERATION_ERASE_INVALID_EMAIL' },
      });
    }
  }

  private previewRequired(): ConflictException {
    return new ConflictException({
      error: { code: 'COOPERATION_ERASE_PREVIEW_REQUIRED' },
    });
  }

  private erasureUnavailable(): InternalServerErrorException {
    return new InternalServerErrorException({
      error: { code: 'COOPERATION_ERASURE_UNAVAILABLE' },
    });
  }

  private findErasureMatches(tx: Prisma.TransactionClient, email: string, lockRows: boolean) {
    // Match complete addresses in contact text, including mailto links and
    // sentence-ending punctuation, without matching longer local parts or domains.
    const literal = email.replace(/[.+]/g, '\\$&');
    const contactPattern = `(?<![-a-z0-9._+@])${literal}(?![a-z0-9_+@-]|[.][a-z0-9-])`;
    return tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM cooperation_intent
      WHERE status <> 'ERASED'
        AND (lower(btrim(normalize(email, NFKC))) = ${email}
          OR lower(normalize(contact, NFKC)) ~ ${contactPattern})
      ORDER BY id
      ${lockRows ? Prisma.sql`FOR UPDATE` : Prisma.empty}
    `;
  }

  private matchDigest(matches: { id: string }[]): string {
    return createHash('sha256').update(matches.map(({ id }) => id).join(',')).digest('hex');
  }

  private signPreview(actorId: string, email: string, claims: string): string {
    return createHmac('sha256', this.config.SESSION_SECRET)
      .update(`cooperation-intent-erasure-preview:${actorId}:${email}:${claims}`).digest('hex');
  }

  private emailThrottleKey(email: string): string {
    return `coop-intent:email:daily:${this.hashValue('email', email)}`;
  }

  /** 限流键与 ip_hash 都只用 HMAC 摘要：库内不出现明文 IP / 邮箱键。 */
  private hashValue(kind: 'ip' | 'email', value: string): string {
    return createHmac('sha256', this.config.SESSION_SECRET).update(`${kind}:${value}`).digest('hex');
  }
}
