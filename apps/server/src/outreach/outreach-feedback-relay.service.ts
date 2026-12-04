import { Injectable, Logger } from '@nestjs/common';
import { EngineHttp } from '../bff/engine-http.js';
import { lockFollowupClass } from '../shared/followup-classification.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';

export const OUTREACH_FEEDBACK_EVENT_TYPES = [
  'outreach_reply_positive',
  'opportunity_created',
  'opportunity_won',
  'outreach_hard_bounce',
] as const;

export type OutreachFeedbackEventType = (typeof OUTREACH_FEEDBACK_EVENT_TYPES)[number];

export const OUTREACH_FEEDBACK_TIMEOUT_MS = 5_000;

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EMAIL_INLINE_RE = /\b[^\s@]+@[^\s@]+\.[^\s@]+\b/g;
const DOMAIN_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const FREEMAIL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'yahoo.com',
  'icloud.com',
  'me.com',
  'proton.me',
  'protonmail.com',
  'qq.com',
  'foxmail.com',
  '163.com',
  '126.com',
  'sina.com',
  'gmx.de',
  'gmx.net',
  'web.de',
  't-online.de',
]);

export type FeedbackTenant = Pick<TenantRequestContext, 'userId' | 'workspaceId' | 'role'>;

export interface OutreachFeedbackRelayInput {
  readonly origin: { kind: 'qgo' | 'outcome' | 'reply'; id: string };
  readonly eventId: string;
  readonly eventType: OutreachFeedbackEventType;
  readonly leadId?: string | null;
  readonly icpId?: string | null;
  readonly canonicalCompanyId?: string | null;
  readonly contactRef?: string | null;
  /** 企业域名（严禁包含 '@' 或个人邮箱地址；若传完整邮箱，仅提取企业域并忽略公共免费邮箱域）。 */
  readonly companyDomain?: string | null;
  readonly occurredAt?: Date | string | null;
  /** 非 PII 结构化意图标签（例如 POSITIVE_INTEREST / REQUEST_QUOTE / REFERRAL）。 */
  readonly intent?: string | null;
  /** 非 PII 阶段标签（例如 QGO / SAO_REPLIED / WON / IMAP_BOUNCE）。 */
  readonly stage?: string | null;
  /** 可选非 PII 简短备注（自动剥离任何疑似邮箱地址）。 */
  readonly note?: string | null;
}

export interface OutreachFeedbackRelayResult {
  readonly sent: boolean;
  readonly skipped?: boolean;
  readonly status?: number;
  readonly deduplicated?: boolean;
  readonly reason?: string;
}

function asUuid(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return UUID_RE.test(trimmed) ? trimmed : undefined;
}

function scrubPiiText(value: string | null | undefined, maxLen: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(EMAIL_INLINE_RE, '[redacted]').trim().slice(0, maxLen);
  return cleaned || undefined;
}

/** 仅接受企业域名（绝不携带 '@'，并过滤公共免费邮箱域防止个人邮箱域名泄露）。 */
export function sanitizeCompanyDomain(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  const candidate = trimmed.includes('@') ? trimmed.slice(trimmed.lastIndexOf('@') + 1) : trimmed;
  if (!candidate || candidate.includes('@') || candidate.length > 255) return undefined;
  if (FREEMAIL_DOMAINS.has(candidate)) return undefined;
  return DOMAIN_RE.test(candidate) ? candidate : undefined;
}

/**
 * 外联正向回复 / 商机推进 / 硬退信 → 引擎 ICP 自适应反馈中继（Wave 4 Pillar 5.3）：
 * - 对接引擎 `POST /api/v1/icps/outcomes/outreach`（标准租户 Bearer JWT，严格工作空间隔离）；
 * - 强 fail-safe：单次调用严格受 5s 硬超时约束，异常与引擎不可用仅安全记日志，绝不阻塞 IMAP 轮询或用户 HTTP 变更；
 * - 零明文个人邮箱 PII：仅透传不透明 UUID、企业域名（不含 '@'）与非 PII 结构化枚举标签。
 */
@Injectable()
export class OutreachFeedbackRelayService {
  private readonly logger = new Logger(OutreachFeedbackRelayService.name);
  private readonly timeoutMs: number;

  constructor(
    private readonly engine: EngineHttp,
    private readonly prisma: PrismaService,
  ) {
    this.timeoutMs = OUTREACH_FEEDBACK_TIMEOUT_MS;
  }

  /** 非阻塞触发中继：用于 HTTP 变更与 IMAP 入站路径，绝不抛出异常或拖慢主链路。 */
  relayNonBlocking(tenant: FeedbackTenant, input: OutreachFeedbackRelayInput): void {
    void this.relay(tenant, input).catch((err: unknown) => {
      const msg = err instanceof Error ? err.name : 'UnknownError';
      this.logger.warn(
        `outreach feedback relay background failure workspace=${tenant.workspaceId} eventType=${input.eventType} err=${msg}`,
      );
    });
  }

  /** 执行单次有界超时反馈中继（永远不抛异常，返回结构化结果便于单测断言）。 */
  async relay(
    tenant: FeedbackTenant,
    input: OutreachFeedbackRelayInput,
  ): Promise<OutreachFeedbackRelayResult> {
    if (!asUuid(tenant.workspaceId)) {
      return { sent: false, skipped: true, reason: 'invalid_workspace_id' };
    }
    const eventId = scrubPiiText(input.eventId, 128);
    if (!eventId) {
      return { sent: false, skipped: true, reason: 'missing_event_id' };
    }

    const contactRef = asUuid(input.contactRef);
    const resolved = await this.resolveIdentifiers(tenant.workspaceId, {
      leadId: asUuid(input.leadId),
      icpId: asUuid(input.icpId),
      canonicalCompanyId: asUuid(input.canonicalCompanyId),
      contactRef,
    });

    if (!resolved.leadId && !resolved.icpId) {
      return { sent: false, skipped: true, reason: 'missing_lead_or_icp' };
    }

    const occurredAt =
      input.occurredAt instanceof Date
        ? input.occurredAt.toISOString()
        : typeof input.occurredAt === 'string' && !Number.isNaN(Date.parse(input.occurredAt))
          ? new Date(input.occurredAt).toISOString()
          : new Date().toISOString();

    const companyDomain = sanitizeCompanyDomain(input.companyDomain);
    const intent = scrubPiiText(input.intent, 64);
    const stage = scrubPiiText(input.stage, 64);
    const note = scrubPiiText(input.note, 300);

    const payload: Record<string, string> = {
      eventId,
      eventType: input.eventType,
      occurredAt,
      ...(resolved.leadId ? { leadId: resolved.leadId } : {}),
      ...(resolved.icpId ? { icpId: resolved.icpId } : {}),
      ...(resolved.canonicalCompanyId ? { canonicalCompanyId: resolved.canonicalCompanyId } : {}),
      ...(companyDomain ? { companyDomain } : {}),
      ...(contactRef ? { contactRef } : {}),
      ...(intent ? { intent } : {}),
      ...(stage ? { stage } : {}),
      ...(note ? { note } : {}),
    };

    try {
      const res = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
        await lockFollowupClass(tx, tenant.workspaceId, 'shared');
        const workspace = await tx.workspace.findUnique({
          where: { id: tenant.workspaceId },
          select: { status: true, followupClass: { select: { dataClass: true, version: true } } },
        });
        const current = workspace?.followupClass;
        if (workspace?.status !== 'ACTIVE' || current?.dataClass !== 'live') return null;
        const stamp = await tx.followupSourceStamp.findUnique({
          where: {
            workspaceId_originKind_originId_originRevision: {
              workspaceId: tenant.workspaceId,
              originKind: input.origin.kind,
              originId: input.origin.id,
              originRevision: 1,
            },
          },
        });
        if (stamp?.workspaceClass !== 'live' || stamp.classVersion !== current.version ||
            (stamp.sourceCategory !== 'seller_confirmed' && stamp.sourceCategory !== 'system_observed')) {
          return null;
        }
        return this.engine.call(tenant, 'POST', '/icps/outcomes/outreach', {
          body: payload,
          timeoutMs: this.timeoutMs,
        });
      }, { timeout: this.timeoutMs + 2_000 });
      if (!res) return { sent: false, skipped: true, reason: 'followup_source_excluded' };

      if (res.status >= 200 && res.status < 300) {
        const body = res.body as { data?: { deduplicated?: boolean } } | null;
        return {
          sent: true,
          status: res.status,
          deduplicated: Boolean(body?.data?.deduplicated),
        };
      }

      this.logger.warn(
        `outreach feedback relay rejected workspace=${tenant.workspaceId} eventType=${input.eventType} eventId=${eventId} status=${res.status}`,
      );
      return { sent: false, status: res.status, reason: `http_${res.status}` };
    } catch (err) {
      const reason = err instanceof Error && ['TimeoutError', 'AbortError'].includes(err.name)
        ? 'timeout'
        : 'relay_unavailable';
      this.logger.warn(
        `outreach feedback relay failed workspace=${tenant.workspaceId} eventType=${input.eventType} eventId=${eventId} reason=${reason}`,
      );
      return { sent: false, reason };
    }
  }

  private async resolveIdentifiers(
    workspaceId: string,
    seed: {
      leadId?: string;
      icpId?: string;
      canonicalCompanyId?: string;
      contactRef?: string;
    },
  ): Promise<{ leadId?: string; icpId?: string; canonicalCompanyId?: string }> {
    let { leadId, icpId, canonicalCompanyId } = seed;
    if ((leadId || icpId) && canonicalCompanyId) {
      return { leadId, icpId, canonicalCompanyId };
    }

    const lookupRef = leadId ?? seed.contactRef;
    if (!lookupRef || typeof this.prisma?.withWorkspace !== 'function') {
      return {
        leadId: leadId ?? seed.contactRef,
        icpId,
        canonicalCompanyId,
      };
    }

    try {
      const found = await this.prisma.withWorkspace(workspaceId, async (tx) => {
        let qgoRow: {
          leadRef: string;
          icpRef: string | null;
          canonicalCompanyRef: string;
        } | null = null;
        if (tx.qgo?.findFirst) {
          qgoRow = await tx.qgo.findFirst({
            where: {
              workspaceId,
              OR: [{ leadRef: lookupRef }, { canonicalCompanyRef: lookupRef }],
            },
            orderBy: { createdAt: 'desc' },
            select: { leadRef: true, icpRef: true, canonicalCompanyRef: true },
          });
        }
        if (qgoRow) {
          return {
            leadId: asUuid(qgoRow.leadRef),
            icpId: asUuid(qgoRow.icpRef),
            canonicalCompanyId: asUuid(qgoRow.canonicalCompanyRef),
          };
        }

        if (tx.qualifiedLead?.findFirst) {
          const qualified = await tx.qualifiedLead.findFirst({
            where: { workspaceId, leadId: lookupRef },
            select: { leadId: true, snapshot: true },
          });
          if (qualified) {
            const snap = qualified.snapshot as {
              icp_id?: unknown;
              company_ref?: { canonical_company_id?: unknown };
            } | null;
            return {
              leadId: asUuid(qualified.leadId),
              icpId: asUuid(typeof snap?.icp_id === 'string' ? snap.icp_id : undefined),
              canonicalCompanyId: asUuid(
                typeof snap?.company_ref?.canonical_company_id === 'string'
                  ? snap.company_ref.canonical_company_id
                  : undefined,
              ),
            };
          }
        }
        return null;
      });

      if (found) {
        leadId = leadId ?? found.leadId;
        icpId = icpId ?? found.icpId;
        canonicalCompanyId = canonicalCompanyId ?? found.canonicalCompanyId;
      }
    } catch {
      // 影子表查不到或临时不可用时降级，不阻塞中继
    }

    // 若仍无 icpId/leadId，但有合法 UUID contactRef（如尚未提升为 QGO 的线索 ID），交由引擎按 workspace RLS 解析
    return {
      leadId: leadId ?? seed.contactRef,
      icpId,
      canonicalCompanyId,
    };
  }
}
