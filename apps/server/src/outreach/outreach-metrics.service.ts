import { Inject, Injectable } from '@nestjs/common';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { recordServiceAudit, requireServiceActor, type FollowupServiceActor } from '../followup/service-principals.service.js';
import { AuditService } from '../shared/audit.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { OUTREACH_SANDBOX_MAILBOX } from './outreach-smtp.transport.js';

export const METRICS_DEFINITION_VERSION = 'outreach-metrics/v3';

// A raw REPLY event is not a unique human reply. The current ledger also
// lacks per-stratum delivery estimates. Withhold both rates together.
const unavailableReplyRate = Object.freeze({
  value: null,
  wilson95: null,
  status: 'UNAVAILABLE',
  reason: 'MISSING_REPLY_ATTRIBUTION_AND_DELIVERY_EVIDENCE',
} as const);

export interface WilsonInterval {
  low: number;
  high: number;
}

/**
 * Wilson 95% 区间（ch05 §5.3.7.4：小样本与接近 0/1 时禁止正态近似）。
 * 分母为 0 返回 null。z 默认 1.96。
 */
export function wilsonInterval(
  numerator: number,
  denominator: number,
  z = 1.96,
): WilsonInterval | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) ||
      denominator <= 0 || numerator < 0 || numerator > denominator ||
      !Number.isFinite(z) || z <= 0) return null;
  const p = numerator / denominator;
  const z2 = z * z;
  const center = (p + z2 / (2 * denominator)) / (1 + z2 / denominator);
  const margin =
    (z * Math.sqrt((p * (1 - p)) / denominator + z2 / (4 * denominator * denominator))) /
    (1 + z2 / denominator);
  return {
    low: Math.max(0, center - margin),
    high: Math.min(1, center + margin),
  };
}

interface EmailWindowCounts {
  sent: number;
  hardBounces: number;
  dsnBounces: number;
  complaints: number;
  replies: number;
  unsubscribes: number;
  optOuts: number;
  oneClickUnsubscribes: number;
  meetings: number;
  eligibleSent: number;
}

interface EmailWindowEvidence extends EmailWindowCounts {
  eligibleHardBounces: number;
  attributedHardDsns: number;
  attributedComplaints: number;
  attributedUnsubscribes: number;
  observedDelivered: number;
  incompleteSends: boolean;
  incompleteHardDsns: boolean;
  incompleteDelivery: boolean;
  incompleteComplaints: boolean;
  incompleteUnsubscribes: boolean;
}

type UnavailableReason = 'MISSING_SEND_EVIDENCE' | 'MISSING_EVENT_ATTRIBUTION' |
  'NO_ELIGIBLE_SENDS' | 'INVALID_COUNTS';

type CohortRate =
  | { status: 'MEASURED'; value: number; wilson95: WilsonInterval; numerator: number; denominator: number }
  | { status: 'UNAVAILABLE'; reason: UnavailableReason; value: null; wilson95: null; numerator: null; denominator: null };

export interface EmailWindowMetrics extends EmailWindowCounts {
  windowStart: Date;
  windowEnd: Date;
  definitionVersion: string;
  costMicros: number;
  rates: {
    hardBounceRate: CohortRate;
    complaintRate: CohortRate;
    replyRate: typeof unavailableReplyRate;
    optOutRate: CohortRate;
  };
}

function rate(numerator: number, denominator: number, incompleteSends: boolean, incompleteEvents: boolean): CohortRate {
  const interval = wilsonInterval(numerator, denominator);
  if (incompleteSends || incompleteEvents || !interval) {
    const reason = incompleteSends ? 'MISSING_SEND_EVIDENCE'
      : incompleteEvents ? 'MISSING_EVENT_ATTRIBUTION'
      : denominator === 0 ? 'NO_ELIGIBLE_SENDS' : 'INVALID_COUNTS';
    return { status: 'UNAVAILABLE', reason, value: null, wilson95: null, numerator: null, denominator: null };
  }
  return { status: 'MEASURED', value: numerator / denominator, wilson95: interval, numerator, denominator };
}

/**
 * 触达指标与成本报表（P4-09）。原始计数按各事件的时间保留。
 * 比率以同一空间、同一半开窗口中的合格发送为统计范围，每次发送在每项指标中最多记一次。
 * SMTP 硬拒按尝试创建时间落窗，已交接邮件按 sentAt 落窗。
 */
@Injectable()
export class OutreachMetricsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async computeWindow(
    tenant: Pick<OutreachTenant, 'workspaceId'>,
    windowStart: Date,
    windowEnd: Date,
  ): Promise<EmailWindowMetrics> {
    // One statement gives the raw counts and their cohort the same read snapshot.
    // The isolated manual-reply schema adds purpose outside the base migrations.
    // A base-schema batch has ordinary purpose.
    const [evidence] = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.$queryRaw<EmailWindowEvidence[]>`
        WITH window_input AS (
          SELECT ${tenant.workspaceId}::uuid AS workspace_id,
                 ${windowStart}::timestamptz AT TIME ZONE 'UTC' AS start_at,
                 ${windowEnd}::timestamptz AT TIME ZONE 'UTC' AS end_at
        ), bounds AS (
          SELECT w.*, (c.class IN ('test', 'demo')) IS TRUE AS test_workspace
          FROM window_input w
          LEFT JOIN public.followup_workspace_class c ON c.workspace_id = w.workspace_id
        ), batch_scope AS NOT MATERIALIZED (
          SELECT b.id, b.workspace_id, b.legacy_handoff_unconfirmed,
                 coalesce(to_jsonb(b)->>'purpose', 'ORDINARY') = 'ORDINARY' AS ordinary,
                 coalesce(b.queued_at, b.decided_at, b.created_at) AS handoff_anchor
          FROM bounds w
          JOIN public.outreach_batch b ON b.workspace_id = w.workspace_id
        ), scoped_sends AS NOT MATERIALIZED (
          SELECT s.id, s.workspace_id, s.batch_id, s.draft_id, s.status, s.sent_at, s.created_at,
                 s.bounce_type, s.delivery_state, b.legacy_handoff_unconfirmed,
                 (s.delivery_state = 'UNCONFIRMED' OR
                   (s.status = 'FAILED' AND s.delivery_state IS NULL)) IS TRUE AS handoff_unconfirmed,
                 CASE
                   WHEN w.test_workspace OR s.mailbox_address = ${OUTREACH_SANDBOX_MAILBOX}
                     OR EXISTS (
                       SELECT 1 FROM public.followup_source_stamp stamp
                       WHERE stamp.workspace_id = s.workspace_id AND stamp.origin_kind = 'send'
                         AND stamp.origin_id = s.id AND stamp.origin_revision IN (1, 2)
                         AND (stamp.workspace_class IN ('test', 'demo') OR stamp.source_category = 'test_or_demo')
                     ) THEN false
                   ELSE b.ordinary
                 END AS in_scope
          FROM bounds w
          JOIN public.outreach_send s ON s.workspace_id = w.workspace_id
          LEFT JOIN batch_scope b ON b.workspace_id = s.workspace_id AND b.id = s.batch_id
        ), send_facts AS (
          SELECT s.id,
                 (s.status = 'SENT' AND s.sent_at >= w.start_at AND s.sent_at < w.end_at) IS TRUE AS sent,
                 s.status = 'FAILED' AND s.bounce_type IS NOT DISTINCT FROM 'HARD'
                   AND s.created_at >= w.start_at AND s.created_at < w.end_at AS hard_reject,
                 s.in_scope, s.delivery_state, s.handoff_unconfirmed, s.legacy_handoff_unconfirmed
          FROM bounds w
          JOIN scoped_sends s ON s.workspace_id = w.workspace_id
          WHERE (s.status = 'SENT' AND s.sent_at >= w.start_at AND s.sent_at < w.end_at)
             OR (s.created_at >= w.start_at AND s.created_at < w.end_at AND (
                  s.handoff_unconfirmed OR (s.status = 'SENT' AND s.sent_at IS NULL)
                  OR (s.status = 'FAILED' AND s.bounce_type = 'HARD')))
        ), send_counts AS (
          SELECT count(*) FILTER (WHERE sent)::int AS sent,
                 count(*) FILTER (WHERE hard_reject)::int AS hard_bounces,
                 count(*) FILTER (WHERE in_scope AND sent
                   AND (delivery_state IS NULL OR delivery_state = 'ACCEPTED'))::int AS eligible_sent,
                 count(*) FILTER (WHERE in_scope AND hard_reject
                   AND (delivery_state IS NULL OR delivery_state = 'NOT_SENT'))::int AS eligible_hard_bounces,
                 (count(*) FILTER (WHERE in_scope IS DISTINCT FROM false AND (
                   in_scope IS NULL OR handoff_unconfirmed OR legacy_handoff_unconfirmed
                   OR NOT (sent AND (delivery_state IS NULL OR delivery_state = 'ACCEPTED')
                     OR hard_reject AND (delivery_state IS NULL OR delivery_state = 'NOT_SENT')))) > 0
                   OR EXISTS (
                     -- An old batch may have consumed its authorization without any send row.
                     SELECT 1 FROM bounds w JOIN batch_scope b ON b.workspace_id = w.workspace_id
                     WHERE NOT w.test_workspace AND b.ordinary AND b.legacy_handoff_unconfirmed
                       AND b.handoff_anchor >= w.start_at AND b.handoff_anchor < w.end_at
                   )) AS incomplete
          FROM send_facts
        ), window_replies AS (
          SELECT r.id, r.workspace_id, r.contact_ref, r.kind, r.bounce_type, r.received_at,
                 (stamp.workspace_class IN ('test', 'demo') OR stamp.source_category = 'test_or_demo') IS TRUE AS test_event
          FROM bounds w
          JOIN public.outreach_reply r ON r.workspace_id = w.workspace_id
            AND r.received_at >= w.start_at AND r.received_at < w.end_at
          LEFT JOIN public.followup_source_stamp stamp ON stamp.workspace_id = r.workspace_id
            AND stamp.origin_kind = 'reply' AND stamp.origin_id = r.id AND stamp.origin_revision = 1
        ), used_tokens AS (
          SELECT t.id, t.workspace_id, t.contact_ref, t.used_at
          FROM bounds w
          JOIN public.outreach_unsubscribe_token t ON t.workspace_id = w.workspace_id
            AND t.used_at >= w.start_at AND t.used_at < w.end_at
        ), linked_events AS (
          -- The first DSN/ARF reference takes precedence over the optional outer reply header.
          -- For a multi-turn unsubscribe, a later exact reference can identify a send only
          -- when the same thread has no other outbound attempt before the reply.
          SELECT r.workspace_id, r.contact_ref, r.received_at AS occurred_at,
                 r.kind::text AS kind, r.bounce_type, parent.send_id, r.test_event
          FROM window_replies r
          LEFT JOIN public.followup_message inbound ON inbound.workspace_id = r.workspace_id
            AND inbound.reply_id = r.id AND inbound.direction = 'inbound' AND inbound.erased_at IS NULL
          LEFT JOIN LATERAL (
            SELECT p.id, p.thread_id, p.send_id, p.erased_at, ref.position
            FROM unnest(inbound.reference_keys) WITH ORDINALITY ref(key, position)
            JOIN public.followup_message p ON p.workspace_id = inbound.workspace_id
              AND p.mailbox_scope = inbound.mailbox_scope AND p.message_key = ref.key AND p.direction = 'outbound'
            WHERE ref.position = 1 OR r.kind = 'UNSUBSCRIBE'
            ORDER BY ref.position
            LIMIT 1
          ) parent ON parent.thread_id = inbound.thread_id AND parent.erased_at IS NULL
            AND (parent.position = 1 OR NOT EXISTS (
              SELECT 1 FROM public.followup_message other
              JOIN public.outreach_send prior ON prior.workspace_id = other.workspace_id AND prior.id = other.send_id
              WHERE other.workspace_id = inbound.workspace_id AND other.thread_id = inbound.thread_id
                AND other.mailbox_scope = inbound.mailbox_scope AND other.direction = 'outbound'
                AND other.id <> parent.id AND prior.created_at <= r.received_at
            ))
          WHERE r.kind IN ('BOUNCE', 'COMPLAINT', 'UNSUBSCRIBE')
          UNION ALL
          SELECT t.workspace_id, t.contact_ref, t.used_at, 'UNSUBSCRIBE', NULL, s.id, false
          FROM used_tokens t
          LEFT JOIN public.outreach_send s ON s.workspace_id = t.workspace_id AND s.unsubscribe_token_id = t.id
        ), classified_events AS (
          SELECT e.kind, e.bounce_type, e.send_id,
                 CASE
                   WHEN w.test_workspace OR e.test_event THEN 'excluded'
                   WHEN d.contact_ref IS DISTINCT FROM e.contact_ref THEN 'unresolved'
                   WHEN s.in_scope IS FALSE THEN 'excluded'
                   WHEN s.sent_at IS NULL OR e.occurred_at < s.sent_at THEN 'unresolved'
                   WHEN s.sent_at < w.start_at OR s.sent_at >= w.end_at THEN 'excluded'
                   WHEN s.in_scope AND s.status = 'SENT'
                     AND (s.delivery_state IS NULL OR s.delivery_state = 'ACCEPTED') THEN 'attributed'
                   ELSE 'unresolved'
                 END AS attribution
          FROM linked_events e
          JOIN bounds w ON w.workspace_id = e.workspace_id
          LEFT JOIN scoped_sends s ON s.workspace_id = e.workspace_id AND s.id = e.send_id
          LEFT JOIN public.outreach_draft d ON d.workspace_id = s.workspace_id
            AND d.batch_id = s.batch_id AND d.id = s.draft_id
        ), attributed_sends AS (
          SELECT send_id, bool_or(kind = 'BOUNCE') AS has_dsn,
                 bool_or(kind = 'BOUNCE' AND bounce_type = 'HARD') AS has_hard_dsn,
                 bool_or(kind = 'COMPLAINT') AS has_complaint,
                 bool_or(kind = 'UNSUBSCRIBE') AS has_unsubscribe
          FROM classified_events
          WHERE attribution = 'attributed'
          GROUP BY send_id
        )
        SELECT sc.sent, sc.hard_bounces AS "hardBounces", sc.eligible_sent AS "eligibleSent",
               sc.eligible_hard_bounces AS "eligibleHardBounces", sc.incomplete AS "incompleteSends",
               (SELECT count(*)::int FROM window_replies WHERE kind = 'BOUNCE' AND bounce_type = 'HARD') AS "dsnBounces",
               (SELECT count(*)::int FROM window_replies WHERE kind = 'COMPLAINT') AS complaints,
               (SELECT count(*)::int FROM window_replies WHERE kind = 'REPLY') AS replies,
               (SELECT count(*)::int FROM window_replies WHERE kind = 'UNSUBSCRIBE') AS unsubscribes,
               (SELECT count(*)::int FROM used_tokens) AS "oneClickUnsubscribes",
               (SELECT count(*)::int FROM public.outreach_consent c, bounds w
                WHERE c.workspace_id = w.workspace_id AND c.channel = 'email' AND c.status = 'OPT_OUT'
                  AND c.created_at >= w.start_at AND c.created_at < w.end_at) AS "optOuts",
               (SELECT count(*)::int FROM public.opportunity_outcome o, bounds w
                WHERE o.workspace_id = w.workspace_id AND o.outcome = 'MEETING_BOOKED'
                  AND o.occurred_at >= w.start_at AND o.occurred_at < w.end_at) AS meetings,
               (SELECT count(*)::int FROM attributed_sends WHERE has_hard_dsn) AS "attributedHardDsns",
               (SELECT count(*)::int FROM attributed_sends WHERE has_complaint AND NOT has_dsn) AS "attributedComplaints",
               (SELECT count(*)::int FROM attributed_sends WHERE has_unsubscribe) AS "attributedUnsubscribes",
               sc.eligible_sent - (SELECT count(*)::int FROM attributed_sends WHERE has_dsn) AS "observedDelivered",
               EXISTS (SELECT 1 FROM classified_events WHERE kind = 'BOUNCE' AND attribution <> 'excluded'
                 AND bounce_type IS DISTINCT FROM 'SOFT'
                 AND (attribution = 'unresolved' OR bounce_type IS DISTINCT FROM 'HARD'))
                 AS "incompleteHardDsns",
               EXISTS (SELECT 1 FROM classified_events WHERE kind = 'BOUNCE' AND attribution = 'unresolved')
                 AS "incompleteDelivery",
               (EXISTS (SELECT 1 FROM classified_events WHERE kind = 'COMPLAINT' AND attribution = 'unresolved')
                 OR EXISTS (SELECT 1 FROM attributed_sends WHERE has_dsn AND has_complaint))
                 AS "incompleteComplaints",
               EXISTS (SELECT 1 FROM classified_events WHERE kind = 'UNSUBSCRIBE' AND attribution = 'unresolved')
                 AS "incompleteUnsubscribes"
        FROM send_counts sc
      `);
    const {
      eligibleHardBounces, attributedHardDsns, attributedComplaints, attributedUnsubscribes, observedDelivered,
      incompleteSends, incompleteHardDsns, incompleteDelivery, incompleteComplaints, incompleteUnsubscribes,
      ...counts
    } = evidence;
    return {
      ...counts,
      windowStart,
      windowEnd,
      definitionVersion: METRICS_DEFINITION_VERSION,
      costMicros: counts.eligibleSent * this.config.OUTREACH_COST_PER_EMAIL_MICROS,
      rates: {
        hardBounceRate: rate(eligibleHardBounces + attributedHardDsns, counts.eligibleSent + eligibleHardBounces,
          incompleteSends, incompleteHardDsns),
        complaintRate: rate(attributedComplaints, observedDelivered, incompleteSends, incompleteDelivery || incompleteComplaints),
        replyRate: unavailableReplyRate,
        optOutRate: rate(attributedUnsubscribes, counts.eligibleSent, incompleteSends, incompleteUnsubscribes),
      },
    };
  }

  /** 成本报表：窗口默认 OUTREACH_METRICS_WINDOW_DAYS；每会议成本在无会议时为 null。 */
  async costReport(tenant: OutreachTenant, windowDays?: number, now = new Date()) {
    const days = windowDays ?? this.config.OUTREACH_METRICS_WINDOW_DAYS;
    const windowEnd = now;
    const windowStart = new Date(now.getTime() - days * 86_400_000);
    const metrics = await this.computeWindow(tenant, windowStart, windowEnd);
    return {
      channel: 'email',
      windowDays: days,
      definitionVersion: METRICS_DEFINITION_VERSION,
      metrics: {
        ...metrics,
        rates: {
          ...metrics.rates,
          rr1: unavailableReplyRate,
          rr3: unavailableReplyRate,
        },
      },
      costPerMeetingMicros:
        metrics.meetings > 0 ? Math.round(metrics.costMicros / metrics.meetings) : null,
      costPerSentMicros: metrics.eligibleSent > 0 ? Math.round(metrics.costMicros / metrics.eligibleSent) : null,
      limitations: [
        '成本按已观察到的合格发送摊销。合格发送排除已知沙箱、测试及人工回信批次。labor 工时未计入（laborHours=null）。',
        '退信、投诉和退订按同窗发送尝试去重。投诉分母为已交接且截至窗末无已归因 DSN 的发送。',
        'oneClickUnsubscribes 按 token 使用时间计数，含过期链接重新发起。退订回复和同意台账行数分别保留。缺关联或分母时，比率不可测。',
        '会议数为工作空间级 MEETING_BOOKED；campaign/账户归因需 QGO.campaignId 链（后续卡片）',
        'replies 为原始 REPLY 事件数。缺少去重人工回复归因、合格发送与分层投递证据，RR1 与 RR3 均不可测。',
      ],
    };
  }

  async snapshotForWorker(actor: FollowupServiceActor<'outreach_metrics'>, now: Date) {
    return this.prisma.withWorkspace(actor.workspaceId, async tx => {
      await requireServiceActor(tx, actor, 'outreach_metrics');
      const created = await this.createSnapshot(actor.workspaceId, { now });
      await recordServiceAudit(tx, actor, 'outreach.metrics.snapshot', actor.workspaceId, 'scheduled_snapshot', {
        rows: created.length, definitionVersion: METRICS_DEFINITION_VERSION,
      });
      return created;
    });
  }

  /** 指标快照落库（周报只读）：每指标一行，含成本与口径版本。 */
  async snapshot(
    tenant: OutreachTenant,
    options: { windowDays?: number; now?: Date } = {},
  ) {
    const created = await this.createSnapshot(tenant.workspaceId, options);
    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.metrics.snapshot',
      target: tenant.workspaceId,
      detail: { windowDays: options.windowDays ?? this.config.OUTREACH_METRICS_WINDOW_DAYS,
        definitionVersion: METRICS_DEFINITION_VERSION },
    });
    return created;
  }

  private async createSnapshot(workspaceId: string, options: { windowDays?: number; now?: Date }) {
    const now = options.now ?? new Date();
    const days = options.windowDays ?? this.config.OUTREACH_METRICS_WINDOW_DAYS;
    const windowStart = new Date(now.getTime() - days * 86_400_000);
    const metrics = await this.computeWindow({ workspaceId }, windowStart, now);
    const rows = [
      { metric: 'sent', numerator: metrics.sent, denominator: 1 },
      { metric: 'eligible_sent', numerator: metrics.eligibleSent, denominator: 1 },
      { metric: 'raw_reply_events', numerator: metrics.replies, denominator: 1 },
      { metric: 'raw_smtp_hard_bounces', numerator: metrics.hardBounces, denominator: 1 },
      { metric: 'raw_dsn_hard_bounces', numerator: metrics.dsnBounces, denominator: 1 },
      { metric: 'raw_complaint_events', numerator: metrics.complaints, denominator: 1 },
      { metric: 'raw_unsubscribe_replies', numerator: metrics.unsubscribes, denominator: 1 },
      { metric: 'raw_one_click_unsubscribes', numerator: metrics.oneClickUnsubscribes, denominator: 1 },
      { metric: 'raw_email_opt_outs', numerator: metrics.optOuts, denominator: 1 },
    ];
    // The snapshot schema can only store integer fractions. Unavailable rates have no ratio row.
    const rates = [
      { metric: 'hard_bounce_rate', rate: metrics.rates.hardBounceRate },
      { metric: 'complaint_rate', rate: metrics.rates.complaintRate },
      { metric: 'opt_out_rate', rate: metrics.rates.optOutRate },
    ];
    for (const { metric, rate } of rates) {
      if (rate.status === 'MEASURED') rows.push({ metric, numerator: rate.numerator, denominator: rate.denominator });
    }
    if (metrics.meetings > 0) {
      rows.push({ metric: 'cost_per_meeting', numerator: metrics.costMicros, denominator: metrics.meetings });
    }
    const created = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const items = [];
      for (const row of rows) {
        items.push(
          await tx.outreachMetricSnapshot.create({
            data: {
              workspaceId: workspaceId,
              channel: 'email',
              metric: row.metric,
              numerator: row.numerator,
              denominator: row.denominator,
              windowStart,
              windowEnd: now,
              definitionVersion: METRICS_DEFINITION_VERSION,
              costMicros: metrics.costMicros,
            },
          }),
        );
      }
      return items;
    });
    return created;
  }
}
