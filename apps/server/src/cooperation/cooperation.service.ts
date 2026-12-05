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

    const [intents, total, grouped] = await Promise.all([
      this.prisma.cooperationIntent.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      this.prisma.cooperationIntent.count({ where }),
      this.prisma.cooperationIntent.groupBy({ by: ['status'], _count: { _all: true } }),
    ]);

    const counts: Record<string, number> = { NEW: 0, CONTACTED: 0, CLOSED: 0, ERASED: 0 };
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
      where: { id: input.id, erasedAt: null },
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
        error: { code: 'COOPERATION_INTENT_ERASED', message: '已擦除的合作意向无法更新' },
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

  async previewErasure(rawEmail: unknown, actorId: string): Promise<{ count: number; previewToken: string }> {
    const email = this.parseErasureEmail(rawEmail);
    const matches = await this.findErasureMatches(this.prisma, email, false).catch(() => {
      throw this.erasureUnavailable();
    });
    const digest = this.matchDigest(matches);
    return { count: matches.length, previewToken: `${digest}.${this.signPreview(actorId, email, digest)}` };
  }

  async erase(rawEmail: unknown, previewToken: unknown, actorId: string): Promise<{ count: number }> {
    const email = this.parseErasureEmail(rawEmail);
    if (typeof previewToken !== 'string' || !/^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(previewToken)) {
      throw this.previewRequired();
    }
    const digest = previewToken.slice(0, 64);
    if (!timingSafeEqual(
      Buffer.from(previewToken.slice(65), 'hex'),
      Buffer.from(this.signPreview(actorId, email, digest), 'hex'),
    )) {
      throw this.previewRequired();
    }

    return this.prisma.$transaction(async (tx) => {
      const matches = await this.findErasureMatches(tx, email, true);
      // A replay after everything matched was erased is a successful no-op.
      // Any remaining set must exactly match what the operator confirmed.
      if (matches.length > 0 && digest !== this.matchDigest(matches)) {
        throw this.previewRequired();
      }
      const intentIds = matches.map(({ id }) => id);
      if (intentIds.length > 0) {
        await tx.cooperationIntent.updateMany({
          where: { id: { in: intentIds } },
          data: {
            status: 'ERASED', erasedAt: new Date(),
            name: '', email: '', contact: null, message: null, note: null,
            company: null, industry: null, region: null,
            ipHash: null, userAgent: null, handledBy: null, handledAt: null,
          },
        });
      }
      const throttle = await tx.authThrottle.deleteMany({ where: { key: this.emailThrottleKey(email) } });
      if (intentIds.length > 0 || throttle.count > 0) {
        await tx.auditLog.create({
          data: {
            realm: 'ops', actorId, action: 'cooperation_intent.erase',
            detail: { intentIds, count: intentIds.length },
          },
        });
      }
      return { count: intentIds.length };
    }).catch((error: unknown) => {
      if (error instanceof ConflictException) throw error;
      throw this.erasureUnavailable();
    });
  }

  private parseErasureEmail(rawEmail: unknown): string {
    try {
      return cleanEmail(rawEmail);
    } catch (error) {
      if (!(error instanceof ContentRejectedError)) throw error;
      throw new BadRequestException({
        error: { code: 'COOPERATION_ERASE_INVALID_EMAIL', message: '请输入有效的联系人邮箱' },
      });
    }
  }

  private previewRequired(): ConflictException {
    return new ConflictException({
      error: { code: 'COOPERATION_ERASE_PREVIEW_REQUIRED', message: '请重新预览并确认要擦除的合作意向' },
    });
  }

  private erasureUnavailable(): InternalServerErrorException {
    return new InternalServerErrorException({
      error: { code: 'COOPERATION_ERASURE_UNAVAILABLE', message: '暂时无法处理合作意向擦除' },
    });
  }

  private findErasureMatches(tx: Prisma.TransactionClient, email: string, lockRows: boolean) {
    // Match complete addresses in contact text, including mailto links and
    // sentence-ending punctuation, without matching longer local parts or domains.
    const literal = email.replace(/[.+]/g, '\\$&');
    const localPartBoundary = "(?<![-a-z0-9.!#$%&'*+/=?^_`{|}~@])";
    const contactPattern = `${localPartBoundary}${literal}(?![a-z0-9_+@-]|[.][a-z0-9-])`;
    return tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM cooperation_intent
      WHERE erased_at IS NULL
        AND (lower(btrim(email)) = ${email} OR lower(contact) ~ ${contactPattern})
      ORDER BY id
      ${lockRows ? Prisma.sql`FOR UPDATE` : Prisma.empty}
    `;
  }

  private matchDigest(matches: { id: string }[]): string {
    return createHash('sha256').update(matches.map(({ id }) => id).join(',')).digest('hex');
  }

  private signPreview(actorId: string, email: string, digest: string): string {
    return createHmac('sha256', this.config.SESSION_SECRET)
      .update(`cooperation-intent-erasure-preview:${actorId}:${email}:${digest}`).digest('hex');
  }

  private emailThrottleKey(email: string): string {
    return `coop-intent:email:daily:${this.hashValue('email', email)}`;
  }

  /** 限流键与 ip_hash 都只用 HMAC 摘要：库内不出现明文 IP / 邮箱键。 */
  private hashValue(kind: 'ip' | 'email', value: string): string {
    return createHmac('sha256', this.config.SESSION_SECRET).update(`${kind}:${value}`).digest('hex');
  }
}
