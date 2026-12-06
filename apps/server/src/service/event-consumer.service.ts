import { PLANNER_CALLBACK_OVERDUE, plannerDbNow, recordLatePlannerResult } from '../campaign/campaign-plan-recovery.js';
import { eraseFollowupOutcomes } from '../followup/outcome-erasure.js';
import { eraseFollowupMail } from '../followup/mail-erasure.js';
import { FollowupMailLinksService, PENDING_FOLLOWUP_ERASURE } from '../followup/mail-links.service.js';
import { Inject, Injectable, Logger, Optional, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, type EventInbox } from '@prisma/client';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';
import { applyQualifiedContactRefresh, previouslyErasedRefs, isContactRefresh } from './qualified-contact-refresh.js';
import {
  advanceDeliveryContactRevision,
  eraseFollowupCompany,
  lockFollowupProjection,
  projectFollowupDelivery,
} from '../followup/delivery-projection.js';
import {
  eraseHistoricalNotificationsAndAudit,
  eraseHistoricalPurgeReasons,
  erasurePages,
  historicalAuditSubjects,
  historicalContactAddresses,
  historicalProjectionRedactor,
  historicalReferrals,
} from './historical-projection-erasure.js';
import { EngineTokenSigner } from './engine-token.signer.js';
import { discoveryRunId, projectionInputError, satisfiesPayloadFormatOne, TERMINAL_STATUSES } from './event-projection-input.js';
import { REPLAY_SERVICE_ACTOR, replayInputBlock, replayWorkspaceBlock } from './event-replay.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  mapEventInboxToRealtimeSignals,
  RealtimeEventsService,
} from '../tenant/realtime-events.service.js';

/**
 * 事件消费(SD4):pull + ack 主通道。
 * - Worker 每轮先恢复到期派生，再拉取新事件;
 * - 逐 workspace 拉取多页 → 持久入箱 → 独立事务派生 → 批量 ACK → 推进游标;
 * - ACK 失败不推进游标,下轮重拉同一页(事件幂等),避免“已入库但永远未 ACK”；
 * - 首次开启即自动回放存量(PRD G4:引擎 279 条 PENDING,含 11 条 LeadQualified)。
 * 引擎合同:GET /api/v1/events?cursor&limit → { data: envelope[], page: { next_cursor, has_more } };
 * envelope 字段 event_type/occurred_at/aggregate_id/payload;POST /api/v1/events/ack { event_ids }。
 */

interface EngineEventPage {
  data: unknown[];
  page?: { next_cursor?: string | null; has_more?: boolean };
}

type ProjectionEvent = Pick<
  EventInbox,
  'eventId' | 'workspaceId' | 'type' | 'payload' | 'occurredAt' | 'aggregateId' | 'projectionAttempts'
> & Partial<Pick<EventInbox, 'schemaVersion' | 'projectionGeneration'>>;

const PROJECTION_SELECT = {
  eventId: true,
  workspaceId: true,
  type: true,
  payload: true,
  occurredAt: true,
  aggregateId: true,
  projectionAttempts: true,
  schemaVersion: true,
  projectionGeneration: true,
} satisfies Prisma.EventInboxSelect;

const MAX_PAGES_PER_TICK = 10;
const MAX_PROJECTION_ATTEMPTS = 5;
const REPLAY_SWEEP_INTERVAL_MS = 60_000;
const RETRY_DELAY_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// 接受标准 UUID（含 v4/v7），避免引擎升级 UUIDv7 event_id 时被误判为毒丸跳过。
const EVENT_ID = UUID;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function jsonContainsUuidRef(value: unknown, refs: ReadonlySet<string>, depth = 0): boolean {
  if (depth > 8 || value === null || value === undefined) return false;
  if (typeof value === 'string') {
    return refs.has(value.toLowerCase());
  }
  if (Array.isArray(value)) {
    return value.some((item) => jsonContainsUuidRef(item, refs, depth + 1));
  }
  if (typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((entry) =>
      jsonContainsUuidRef(entry, refs, depth + 1),
    );
  }
  return false;
}

function scrubAuditPackage(
  pkg: unknown,
  contactRefs: ReadonlySet<string>,
  matchedRefs: ReadonlySet<string>,
  deletionRequestId: string,
): { changed: boolean; value: unknown } {
  if (!isObject(pkg)) {
    return { changed: false, value: pkg };
  }
  let changed = false;
  let nextPkg: Record<string, unknown> = pkg;

  if (Array.isArray(pkg.drafts)) {
    const drafts = pkg.drafts.map((entry) => {
      if (!isObject(entry)) return entry;
      const ref = typeof entry.contactRef === 'string' ? entry.contactRef.toLowerCase() : '';
      const draftId = typeof entry.draftId === 'string' ? entry.draftId.toLowerCase() : '';
      const matched = (ref && contactRefs.has(ref)) || (draftId && matchedRefs.has(draftId));
      if (!matched) return entry;
      changed = true;
      const sends = Array.isArray(entry.sends)
        ? entry.sends.map((send) => {
            if (!isObject(send) || typeof send.error !== 'string') return send;
            return { ...send, error: '[ERASED]' };
          })
        : entry.sends;
      return {
        ...entry,
        recipientEmail: '[ERASED]',
        companyName: '[ERASED]',
        subject: '[ERASED]',
        body: '[ERASED]',
        ...(entry.sends !== undefined ? { sends } : {}),
      };
    });
    if (changed) {
      nextPkg = { ...nextPkg, drafts };
    }
  }

  if (Array.isArray(pkg.events)) {
    let eventsChanged = false;
    const events = pkg.events.map((entry) => {
      if (!isObject(entry)) return entry;
      if (!jsonContainsUuidRef(entry, matchedRefs)) return entry;
      eventsChanged = true;
      return {
        ...entry,
        detail: {
          redacted: true,
          reason: 'GDPR_ART17',
          deletionRequestId,
        },
      };
    });
    if (eventsChanged) {
      changed = true;
      nextPkg = { ...nextPkg, events };
    }
  }

  return changed ? { changed: true, value: nextPkg } : { changed: false, value: pkg };
}

function collectUuidRefs(value: unknown, ids: Set<string>, depth = 0): void {
  if (depth > 8) return;
  if (typeof value === 'string' && UUID.test(value)) ids.add(value.toLowerCase());
  else if (value && typeof value === 'object') {
    for (const entry of Object.values(value)) collectUuidRefs(entry, ids, depth + 1);
  }
}

function scrubQualifiedLeadContacts(
  snapshot: unknown,
  contactRefs: ReadonlySet<string>,
): { changed: boolean; value: unknown } {
  if (!isObject(snapshot)) return { changed: false, value: snapshot };
  let changed = false;
  const next: Record<string, unknown> = { ...snapshot };
  for (const key of ['contact_refs', 'contacts'] as const) {
    const list = next[key];
    if (!Array.isArray(list)) continue;
    const filtered = list.filter((item) => !jsonContainsUuidRef(item, contactRefs));
    if (filtered.length !== list.length) {
      changed = true;
      next[key] = filtered;
    }
  }
  return changed ? { changed: true, value: next } : { changed: false, value: snapshot };
}

function inboxEvent(input: unknown, workspaceId: string) {
  if (!isObject(input) || !EVENT_ID.test(text(input.event_id)) ||
      text(input.workspace_id).toLowerCase() !== workspaceId.toLowerCase()) {
    return null;
  }

  const now = new Date();
  const occurredAt = new Date(text(input.occurred_at));
  const type = text(input.event_type);
  const aggregateId = text(input.aggregate_id) || null;
  // Unversioned envelopes use the original format. Explicit newer versions must be supported.
  const version = input.schema_version === undefined ? 1 : input.schema_version;
  const schemaVersion = typeof version === 'number' && Number.isInteger(version) && version > 0 && version <= 2_147_483_647
    ? version
    : null;

  let projectionError: string | null = null;
  if (!type) {
    projectionError = 'INVALID_EVENT_TYPE';
  } else if (!Number.isFinite(occurredAt.getTime())) {
    projectionError = 'INVALID_OCCURRED_AT';
  } else {
    projectionError = projectionInputError(type, schemaVersion, input.payload, aggregateId);
  }

  // Contact-bearing failures and payloads that did not arrive as an object (including a missing or
  // null payload) keep only a bounded placeholder.
  const payload = projectionError &&
      (type === 'LeadQualifiedContactsRefreshed' || type === 'LeadQualified' || !isObject(input.payload))
    ? { redacted: true, reason: projectionError }
    : (input.payload ?? {}) as Exclude<Prisma.JsonValue, null>;
  const projectionStatus = projectionError ? 'QUARANTINED' as const : 'PENDING' as const;

  return {
    eventId: text(input.event_id).toLowerCase(),
    workspaceId,
    type,
    payload,
    // Format 1 is written only when the row satisfies the database check. Anything else keeps NULL.
    payloadFormat: satisfiesPayloadFormatOne({ type, projectionStatus, payload, aggregateId }) ? 1 : null,
    occurredAt: Number.isFinite(occurredAt.getTime()) ? occurredAt : now,
    aggregateId,
    schemaVersion,
    projectionStatus,
    projectionAttempts: 0,
    projectionNextAttemptAt: projectionError ? null : now,
    projectionError,
    projectionGeneration: 0,
    projectionQuarantinedAt: projectionError ? now : null,
  };
}

@Injectable()
export class EventConsumerService implements OnModuleInit {
  private readonly logger = new Logger(EventConsumerService.name);
  private lastReplaySweepAt = 0;

  constructor(
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    private readonly signer: EngineTokenSigner,
    private readonly prisma: PrismaService,
    @Optional() private readonly realtime?: RealtimeEventsService,
    @Optional() private readonly followupMail?: FollowupMailLinksService,
  ) {}

  onModuleInit(): void {
    if (!this.config.EVENT_CONSUMER_ENABLED) {
      this.logger.log('事件消费未开启(EVENT_CONSUMER_ENABLED=false)。开启前置:引擎 AUTH_ROLE_SCOPE_MAP_JSON 增加 saas-event-consumer(deploy/engine-integration.md)。');
    }
  }

  private async mintConsumerToken(workspaceId: string): Promise<string> {
    return this.signer.mint({ subjectId: 'saas-event-consumer', workspaceId, roles: ['saas-event-consumer'] });
  }

  /** 消费一轮。返回统计;任何 workspace 失败只记日志,不阻断其余 workspace。 */
  async consumeOnce(): Promise<{ workspaces: number; pulled: number; acked: number; skipped?: string }> {
    if (!this.config.EVENT_CONSUMER_ENABLED) {
      return { workspaces: 0, pulled: 0, acked: 0, skipped: 'EVENT_CONSUMER_ENABLED=false' };
    }
    const registry = await this.prisma.$queryRaw<Array<{ workspace_id: string; cursor: string | null }>>`
      SELECT workspace_id, cursor FROM public.app_list_enabled_workspaces()
    `;
    let pulled = 0;
    let acked = 0;
    for (let index = 0; index < registry.length; index += 1) {
      const row = registry[index]!;
      const workspaceId = row.workspace_id;
      try {
        await this.retryPendingProjections(workspaceId);
        const result = await this.consumeWorkspace(workspaceId, row.cursor);
        pulled += result.pulled;
        acked += result.acked;
      } catch (err) {
        if (err instanceof TypeError) {
          const remaining = registry.length - index;
          this.logger.warn(`引擎事件端点暂不可达(${err.name})，本轮跳过剩余 ${remaining} 个工作空间，下轮重试`);
          break;
        }
        this.logger.warn(`workspace ${workspaceId} 消费失败(下轮重试): ${err instanceof Error ? err.name : 'UNKNOWN_ERROR'}`);
      }
    }
    try {
      await this.settleBlockedReplays(new Set(registry.map((row) => row.workspace_id.toLowerCase())));
    } catch {
      this.logger.warn('排队重放收尾本轮未完成，下轮重试');
    }
    return { workspaces: registry.length, pulled, acked };
  }

  private async consumeWorkspace(workspaceId: string, cursor: string | null): Promise<{ pulled: number; acked: number }> {
    let pulled = 0;
    let acked = 0;
    let currentCursor = cursor;

    for (let pageNo = 0; pageNo < MAX_PAGES_PER_TICK; pageNo += 1) {
      const token = await this.mintConsumerToken(workspaceId);
      const query: Record<string, string> = { limit: String(this.config.EVENT_CONSUMER_PAGE_LIMIT) };
      if (currentCursor) query.cursor = currentCursor;
      const res = await fetch(this.eventsUrl(query), {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(30_000),
      });
      if (res.status === 401 || res.status === 403) {
        throw new Error(`引擎拒绝事件拉取(HTTP ${res.status})—— 检查引擎角色映射与 issuer/audience 配置(deploy/engine-integration.md)`);
      }
      if (!res.ok) throw new Error(`事件拉取 HTTP ${res.status}`);
      const page = (await res.json()) as EngineEventPage;
      if (!Array.isArray(page.data)) throw new Error('INVALID_EVENT_PAGE');
      if (page.data.length === 0) {
        await this.touchRegistry(workspaceId, currentCursor);
        break;
      }

      const seenIds = new Set<string>();
      for (const input of page.data) {
        const event = inboxEvent(input, workspaceId);
        if (!event) {
          this.logger.warn(`workspace ${workspaceId} 事件 ID 无效或工作空间不符，已跳过且未 ACK`);
          continue;
        }
        if (seenIds.has(event.eventId)) continue;

        const inboxOutcome = await this.prisma.withWorkspace(workspaceId, async (tx) => {
          // An event response may arrive after purge acquired its workspace fence.
          await lockFollowupProjection(tx, workspaceId);
          if (await this.isPurgedWorkspace(tx, workspaceId)) return 'purged' as const;
          const inserted = await tx.eventInbox.createMany({ data: event, skipDuplicates: true });
          if (inserted.count === 0) {
            const known = await tx.eventInbox.findUnique({
              where: { eventId: event.eventId },
              select: { workspaceId: true },
            });
            return known?.workspaceId === workspaceId ? ('duplicate' as const) : ('foreign' as const);
          }
          return 'inserted' as const;
        });
        if (inboxOutcome === 'purged') return { pulled, acked };
        if (inboxOutcome === 'foreign') {
          this.logger.warn(`workspace ${workspaceId} event ${event.eventId} 收件箱归属无法确认，未 ACK`);
          continue;
        }
        if (inboxOutcome === 'inserted') {
          pulled += 1;
          if (event.projectionStatus === 'PENDING') {
            await this.projectEvent(event);
          } else {
            this.logger.warn(
              `workspace ${workspaceId} event ${event.eventId} 已落收件箱隔离 (${event.projectionError})，推进游标避免阻断队列`,
            );
          }
        }
        seenIds.add(event.eventId);
      }

      const ackIds = [...seenIds];
      if (ackIds.length > 0) {
        const ackRes = await fetch(this.engineUrl('/events/ack'), {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ event_ids: ackIds }),
          signal: AbortSignal.timeout(30_000),
        });
        if (!ackRes.ok) {
          this.logger.warn(`workspace ${workspaceId} ACK 失败(HTTP ${ackRes.status}),保留游标下轮重拉/补 ACK`);
          await this.touchRegistry(workspaceId, currentCursor);
          break;
        }
        const body = (await ackRes.json().catch(() => ({}))) as { data?: { acked?: number } };
        acked += body.data?.acked ?? ackIds.length;
        await this.prisma.withWorkspace(workspaceId, (tx) =>
          tx.eventInbox.updateMany({
            where: { workspaceId, eventId: { in: ackIds }, ackedAt: null },
            data: { ackedAt: new Date() },
          }),
        );
      }

      const nextCursor = page.page?.next_cursor ?? null;
      if (page.page?.has_more === true && nextCursor) {
        currentCursor = nextCursor;
        await this.touchRegistry(workspaceId, currentCursor);
        continue;
      }
      // 没有更多：保留当前游标；新事件交付行 id 更大，下轮仍可看见，末页会幂等重放一次。
      await this.touchRegistry(workspaceId, currentCursor);
      break;
    }

    return { pulled, acked };
  }

  async retryPlannerFailureReceipts(workspaceId: string, eventIds: string[]): Promise<void> {
    const pending = await this.prisma.withWorkspace(workspaceId, async (tx) => tx.eventInbox.findMany({
      where: {
        workspaceId, eventId: { in: eventIds }, type: 'CampaignPlanJobFailed', projectionStatus: 'PENDING',
        projectionNextAttemptAt: { lte: await plannerDbNow(tx) },
      },
      select: PROJECTION_SELECT,
    }));
    for (const event of pending) await this.projectEvent(event);
  }

  private async retryPendingProjections(workspaceId: string): Promise<void> {
    const pending = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.eventInbox.findMany({
        where: { workspaceId, projectionStatus: 'PENDING', projectionNextAttemptAt: { lte: new Date() } },
        orderBy: [{ projectionNextAttemptAt: 'asc' }, { eventId: 'asc' }],
        take: this.config.EVENT_CONSUMER_PAGE_LIMIT,
        select: PROJECTION_SELECT,
      }),
    );
    for (const event of pending) await this.projectEvent(event);
  }

  private async projectEvent(event: ProjectionEvent): Promise<void> {
    const generation = event.projectionGeneration ?? 0;
    // Generation 0 is the original intake. Higher generations were queued by an operator replay.
    const replay = generation > 0;
    const where = {
      eventId: event.eventId,
      workspaceId: event.workspaceId,
      projectionGeneration: generation,
      projectionStatus: 'PENDING' as const,
      projectionAttempts: event.projectionAttempts,
    };
    try {
      let applied = false;
      await this.prisma.withWorkspace(event.workspaceId, async (tx) => {
        // The conditional update locks the pending row. This state and every effect commit together.
        // Replays always take the purge and erasure fence first, the same order as delete and purge.
        const serial = replay || ['LeadQualified', 'LeadQualifiedContactsRefreshed', 'DeletionCompleted', 'CampaignPlanJobFailed'].includes(event.type);
        if (serial) {
          await lockFollowupProjection(tx, event.workspaceId);
          if (await this.isPurgedWorkspace(tx, event.workspaceId)) return;
        }
        const claimed = await tx.eventInbox.updateMany({
          where,
          data: { projectionStatus: 'APPLIED', projectionNextAttemptAt: null, projectionError: null },
        });
        if (claimed.count === 0) return;
        applied = true;
        const current = serial ? await tx.eventInbox.findUniqueOrThrow({
          where: { eventId: event.eventId }, select: { payload: true, schemaVersion: true },
        }) : event;
        if (replay) {
          const operation = await tx.eventReplayOperation.findFirst({
            where: { workspaceId: event.workspaceId, eventId: event.eventId, toGeneration: generation, status: 'QUEUED' },
            select: { id: true, repairVersion: true },
          });
          if (!operation) throw new Error('REPLAY_OPERATION_MISSING');
          // Recheck workspace state, redaction, erasures and the pinned repair version against the locked original.
          const blocked = await replayWorkspaceBlock(tx, event.workspaceId) ?? await replayInputBlock(tx, {
            workspaceId: event.workspaceId, type: event.type, schemaVersion: current.schemaVersion ?? null,
            payload: current.payload, aggregateId: event.aggregateId, projectionError: null,
          }, operation.repairVersion);
          if (blocked) {
            const now = new Date();
            await tx.eventInbox.updateMany({
              where: { ...where, projectionStatus: 'APPLIED' },
              data: { projectionStatus: 'QUARANTINED', projectionError: `REPLAY_${blocked}`.slice(0, 64), projectionQuarantinedAt: now },
            });
            await this.finishReplay(tx, event, operation.id, 'FAILED', blocked, now, event.projectionAttempts + 1);
            applied = false;
            return;
          }
          await this.derive(tx, { ...event, payload: current.payload });
          await this.finishReplay(tx, event, operation.id, 'SUCCEEDED', 'APPLIED', new Date(), event.projectionAttempts + 1);
          return;
        }
        if (isObject(current.payload) && current.payload.redacted === true) return;
        await this.derive(tx, { ...event, payload: current.payload });
      }, event.type === 'DeletionCompleted' ? { timeout: 30_000 } : undefined);
      if (applied) {
        this.emitRealtimeEvent(event);
      }
    } catch {
      const attempts = event.projectionAttempts + 1;
      const exhausted = attempts >= MAX_PROJECTION_ATTEMPTS;
      const failure = await this.prisma.withWorkspace(event.workspaceId, async (tx) => {
        const now = new Date();
        const updated = await tx.eventInbox.updateMany({
          where,
          data: {
            projectionStatus: exhausted ? 'QUARANTINED' : 'PENDING',
            projectionAttempts: attempts,
            projectionNextAttemptAt: exhausted ? null : new Date(Date.now() + RETRY_DELAY_MS * 2 ** (attempts - 1)),
            projectionError: 'PROJECTION_FAILED',
            ...(exhausted ? { projectionQuarantinedAt: now } : {}),
          },
        });
        if (updated.count > 0 && replay) {
          // Same-generation failure receipt, committed with the inbox write-back.
          const operation = await tx.eventReplayOperation.findFirst({
            where: { workspaceId: event.workspaceId, eventId: event.eventId, toGeneration: generation, status: 'QUEUED' },
            select: { id: true },
          });
          if (operation && exhausted) await this.finishReplay(tx, event, operation.id, 'FAILED', 'PROJECTION_FAILED', now, attempts);
          else if (operation) {
            await tx.eventReplayOperation.updateMany({
              where: { id: operation.id, status: 'QUEUED' },
              data: { attempts, resultCode: 'PROJECTION_FAILED' },
            });
          }
        }
        return updated;
      });
      if (failure.count > 0) {
        this.logger.warn(
          `workspace ${event.workspaceId} event ${event.eventId} 派生失败，${exhausted ? '已隔离' : '等待重试'} (attempt=${attempts}${replay ? `, generation=${generation}` : ''})`,
        );
      }
    }
  }

  /** Terminal replay receipt and audit, inside the caller's transaction. */
  private async finishReplay(
    tx: Prisma.TransactionClient,
    event: ProjectionEvent,
    operationId: string,
    status: 'SUCCEEDED' | 'FAILED',
    resultCode: string,
    now: Date,
    attempts: number,
  ): Promise<void> {
    const done = await tx.eventReplayOperation.updateMany({
      where: { id: operationId, workspaceId: event.workspaceId, status: 'QUEUED' },
      data: { status, resultCode, attempts, completedAt: now },
    });
    if (done.count !== 1) throw new Error('REPLAY_RECEIPT_CONFLICT');
    await tx.auditLog.create({
      data: {
        id: randomUUID(), realm: 'service', actorId: REPLAY_SERVICE_ACTOR, workspaceId: event.workspaceId,
        action: `event_quarantine.replay.${status === 'SUCCEEDED' ? 'succeeded' : 'failed'}`, target: operationId, at: now,
      },
    });
  }

  /**
   * Queued replays in workspaces the consumer no longer visits (not ACTIVE, or a registry row that is
   * disabled or missing) are settled as failed, so no QUEUED receipt waits forever. Visited workspaces
   * with a purge in progress are refused inside projectEvent by the same workspace check.
   */
  private async settleBlockedReplays(active: ReadonlySet<string>): Promise<void> {
    if (Date.now() - this.lastReplaySweepAt < REPLAY_SWEEP_INTERVAL_MS) return;
    this.lastReplaySweepAt = Date.now();
    const spaces = await this.prisma.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.app_ops_list_workspaces()
       WHERE NOT (status = 'ARCHIVED' AND status_note IS NOT DISTINCT FROM 'PURGED') ORDER BY id`;
    for (const { id } of spaces) {
      if (active.has(id.toLowerCase())) continue;
      try {
        await this.prisma.withWorkspace(id, async (tx) => {
          await lockFollowupProjection(tx, id);
          if (await this.isPurgedWorkspace(tx, id)) return;
          const queued = await tx.eventInbox.findMany({
            where: { workspaceId: id, projectionStatus: 'PENDING', projectionGeneration: { gt: 0 } },
            orderBy: [{ projectionNextAttemptAt: 'asc' }, { eventId: 'asc' }],
            take: this.config.EVENT_CONSUMER_PAGE_LIMIT,
            select: PROJECTION_SELECT,
          });
          if (!queued.length) return;
          const block = await replayWorkspaceBlock(tx, id);
          // A workspace that is back in service is projected by the regular consumer.
          if (!block) return;
          const now = new Date();
          for (const event of queued) {
            const generation = event.projectionGeneration ?? 0;
            const moved = await tx.eventInbox.updateMany({
              where: { eventId: event.eventId, workspaceId: id, projectionGeneration: generation,
                projectionStatus: 'PENDING', projectionAttempts: event.projectionAttempts },
              data: { projectionStatus: 'QUARANTINED', projectionNextAttemptAt: null,
                projectionError: `REPLAY_${block}`.slice(0, 64), projectionQuarantinedAt: now },
            });
            if (moved.count === 0) continue;
            const operation = await tx.eventReplayOperation.findFirst({
              where: { workspaceId: id, eventId: event.eventId, toGeneration: generation, status: 'QUEUED' },
              select: { id: true },
            });
            if (operation) await this.finishReplay(tx, event, operation.id, 'FAILED', block, now, event.projectionAttempts);
          }
          this.logger.warn(`workspace ${id} 暂停服务，${queued.length} 条排队重放已按 ${block} 收尾`);
        });
      } catch (err) {
        this.logger.warn(`workspace ${id} 排队重放收尾失败(下轮重试): ${err instanceof Error ? err.name : 'UNKNOWN_ERROR'}`);
      }
    }
  }

  private emitRealtimeEvent(event: ProjectionEvent): void {
    if (!this.realtime) return;
    const signals = mapEventInboxToRealtimeSignals({
      type: event.type,
      aggregateId: event.aggregateId,
      payload: event.payload,
    });
    for (const signal of signals) {
      this.realtime.publish(event.workspaceId, signal.type, signal.data, {
        coalesceKey: signal.coalesceKey,
      });
    }
  }

  private async isPurgedWorkspace(tx: Prisma.TransactionClient, workspaceId: string): Promise<boolean> {
    const workspace = await tx.workspace.findUnique({
      where: { id: workspaceId }, select: { status: true, statusNote: true },
    });
    return !workspace || (workspace.status === 'ARCHIVED' && workspace.statusNote === 'PURGED');
  }

  private async touchRegistry(workspaceId: string, cursor: string | null): Promise<void> {
    await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.workspaceRegistry.updateMany({
        where: { workspaceId, enabled: true },
        data: { cursor, lastPulledAt: new Date() },
      }),
    );
  }

  /** 派生:LeadQualified→qualified_lead;终态/关键事件→notification。 */
  private async derive(tx: Prisma.TransactionClient, event: ProjectionEvent): Promise<void> {
    const { type, workspaceId } = event;
    let payload = (event.payload ?? {}) as Record<string, unknown>;
    const aggregateId = event.aggregateId ?? '';

    if (type === 'LeadQualifiedContactsRefreshed' || type === 'LeadQualified') {
      const ids = new Set<string>();
      collectUuidRefs(payload, ids);
      const erased = await previouslyErasedRefs(tx, workspaceId, [...ids]);
      if (erased.size) {
        const scrubbed = scrubQualifiedLeadContacts(payload, erased).value as Record<string, unknown>;
        // A company deletion (or an erased reference outside the contact list)
        // invalidates the entire handoff. A contact-only deletion retains the revision.
        payload = jsonContainsUuidRef(scrubbed, erased) ? { redacted: true, reason: 'GDPR_ART17' } : scrubbed;
        await tx.eventInbox.update({ where: { eventId: event.eventId }, data: { payload: payload as Prisma.InputJsonValue } });
        if (payload.redacted === true) return;
      }
    }
    if (type === 'LeadQualifiedContactsRefreshed') {
      if (!isContactRefresh(payload, aggregateId)) throw new Error('INVALID_QUALIFIED_CONTACT_REFRESH');
      const refreshed = await applyQualifiedContactRefresh(tx, workspaceId, payload.lead_id, payload.qualification_event_id);
      if (refreshed && this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) {
        await advanceDeliveryContactRevision(tx, workspaceId, refreshed.id, refreshed.revision);
      }
      return;
    }

    if (type === 'LeadQualified') {
      const leadId =
        (typeof payload.lead_id === 'string' && payload.lead_id) ||
        (typeof payload.leadId === 'string' && payload.leadId) ||
        aggregateId;
      const qualified = await tx.qualifiedLead.create({
        data: {
          eventId: event.eventId,
          workspaceId,
          leadId,
          icpId: typeof payload.icp_id === 'string' ? payload.icp_id : null,
          snapshot: payload as Prisma.InputJsonValue,
        },
      });
      const refreshed = await applyQualifiedContactRefresh(tx, workspaceId, leadId, event.eventId);
      if (this.config.FOLLOWUP_ENGAGEMENTS_ENABLED) {
        const effective = refreshed ? { ...qualified, snapshot: refreshed.snapshot } : qualified;
        const result = await projectFollowupDelivery(tx, effective);
        if (result !== 'created' && result !== 'linked' && result !== 'erased') {
          // Retain the legacy projection. This delivery remains unlinked pending investigation.
          this.logger.warn(`跟进交付暂未关联 (${result})`);
        }
      }
      await this.notify(
        tx,
        workspaceId,
        type,
        leadId,
        '有一条新的「值得跟进」买家线索，待你查看',
        "A new 'worth following up' buyer lead is waiting for your review",
      );
      return;
    }

    if (type === 'LeadsScored') {
      // P5：制裁命中进隔离队列 → 站内提醒（管理员复核）。载荷只有计数，无个人数据。
      const queues = payload.queues;
      const hold =
        queues && typeof queues === 'object' && !Array.isArray(queues)
          ? (queues as Record<string, unknown>).sanctions_hold
          : undefined;
      if (typeof hold === 'number' && hold > 0) {
        const icpId =
          aggregateId ||
          (typeof payload.icp_id === 'string' ? payload.icp_id : '');
        await this.notify(
          tx,
          workspaceId,
          'SanctionsHoldDetected',
          icpId,
          `有 ${hold} 家线索命中制裁名单，已进入隔离队列，需管理员复核`,
          `${hold} lead(s) hit the sanctions list and are quarantined for admin review`,
        );
      }
      return;
    }

    if (type === 'DiscoveryRunCompleted') {
      const runId = discoveryRunId(payload, event.aggregateId);
      const status = text(payload.status);
      if (!UUID.test(runId) || !TERMINAL_STATUSES.has(status)) {
        throw new Error('INVALID_DISCOVERY_COMPLETION');
      }
      const taskRef = payload.taskRef as { taskRunId?: unknown; taskId?: unknown } | undefined;
      const taskRunId =
        taskRef && typeof taskRef.taskRunId === 'string' && UUID.test(taskRef.taskRunId)
          ? taskRef.taskRunId
          : undefined;
      // Match both an existing link and an unlinked taskRef in one UPDATE so a concurrent
      // start response linking the attempt cannot move it between two separate writes.
      await tx.taskRun.updateMany({
        where: {
          workspaceId,
          OR: [
            { engineRunId: runId, status: { notIn: [...TERMINAL_STATUSES] } },
            ...(taskRunId ? [{ id: taskRunId, engineRunId: null, dispatchState: null }] : []),
          ],
        },
        data: { engineRunId: runId, status, finishedAt: event.occurredAt },
      });
      if (taskRunId && typeof taskRef?.taskId === 'string' && UUID.test(taskRef.taskId)) {
        // A taskRef alone never binds a managed intent. The reconciler must match the original digest and runId.
        await tx.taskRun.updateMany({
          where: { workspaceId, id: taskRunId, taskId: taskRef.taskId, engineRunId: null,
            dispatchState: { in: ['DISPATCHING','VERIFYING','REVIEW','ABANDONED_UNVERIFIED'] } },
          data: { candidateEventId: event.eventId, candidateRunId: runId, nextCheckAt: new Date(),
            leaseUntil: null, dispatchVersion: { increment: 1 } },
        });
        // If a receipt won between the two writes, complete the now-bound row.
        await tx.taskRun.updateMany({
          where: { workspaceId, id: taskRunId, engineRunId: runId, status: { notIn: [...TERMINAL_STATUSES] } },
          data: { status, finishedAt: event.occurredAt },
        });
      }
      await tx.dispatchReview.updateMany({
        where: { workspaceId, lateAcceptedAt: { not: null }, run: { engineRunId: runId, dispatchState: 'LATE_ACCEPTED' },
          OR: [{ lateEngineStatus: null }, { lateEngineStatus: { notIn: [...TERMINAL_STATUSES] } }] },
        data: { lateEngineStatus: status },
      });
      const notificationType =
        status === 'PARTIAL'
          ? 'DiscoveryRunPartial'
          : status === 'FAILED'
            ? 'DiscoveryRunFailed'
            : status === 'CANCELLED'
              ? 'DiscoveryRunCancelled'
              : 'DiscoveryRunCompleted';
      const title =
        status === 'PARTIAL'
          ? '寻源任务部分完成，已产出的线索可以先去判断'
          : status === 'FAILED'
            ? '寻源任务未完成，查看原因后调整目标买家'
            : status === 'CANCELLED'
              ? '寻源任务已停止，已完成部分的线索保留'
              : '寻源任务已完成，线索已就绪';
      const titleEn =
        status === 'PARTIAL'
          ? 'The discovery task partially finished — judge the leads produced so far'
          : status === 'FAILED'
            ? 'The discovery task did not finish — check the reason and adjust the target customer profiles'
            : status === 'CANCELLED'
              ? 'The discovery task was stopped — leads from the finished part are kept'
              : 'The discovery task finished — leads are ready';
      await this.notify(tx, workspaceId, notificationType, runId, title, titleEn);
      return;
    }

    if (type === 'CandidateBatchCompleted') {
      // M2 步 10：候选批次日志在此只吸收（event_inbox 已存完整 payload）；批次产出/判定分布的
      // 运营归因聚合读 event_inbox，不再落业务表。旧 run 回放（最小/缺字段载荷）必须不报错。
      return;
    }

    if (type === 'SanctionsListStale') {
      // ch08 §3.1.12：制裁名单过期/临近过期（L0 门与 accept 第五道硬门同源告警）。
      // 24h 限频按严重级别分流：yellow 告警绝不可吞掉后续升级为 red 的阻断告警！
      const freshness = payload.freshness === 'yellow' ? 'yellow' : 'red';
      const recent = await tx.notification.findFirst({
        where: {
          workspaceId,
          type: 'SanctionsListStale',
          createdAt: { gte: new Date(Date.now() - 24 * 3_600_000) },
          ...(freshness === 'red' ? { title: { contains: '暂时无法接受新线索' } } : {}),
        },
        select: { id: true },
      });
      if (recent) return;
      const icpId = typeof payload.icpId === 'string' && UUID.test(payload.icpId) ? payload.icpId : aggregateId;
      await this.notify(
        tx,
        workspaceId,
        'SanctionsListStale',
        icpId,
        freshness === 'yellow'
          ? '制裁名单临近更新时限，接受新线索可能被暂缓'
          : '制裁名单已过更新时限，暂时无法接受新线索',
        freshness === 'yellow'
          ? 'The sanctions list is nearing its refresh deadline — accepting new leads may be paused'
          : 'The sanctions list is past its refresh deadline — accepting new leads is paused for now',
      );
      return;
    }

    if (type === 'DeletionCompleted') {
      const refId =
        (typeof payload.deletion_request_id === 'string' && payload.deletion_request_id) ||
        (typeof payload.deletionRequestId === 'string' && payload.deletionRequestId) ||
        aggregateId;
      const erasurePending = await this.cascadeDeletionCompleted(tx, event, refId);
      await this.notify(
        tx,
        workspaceId,
        'DeletionCompleted',
        refId,
        erasurePending ? '已删除可确认的个人数据，待认领来信仍在受限核对' : '数据删除请求（GDPR Art.17）已完成，相关个人数据已擦除',
        erasurePending ? 'Known personal data was erased. Restricted inbound messages are pending verification.'
          : 'Data erasure request (GDPR Art.17) completed — personal data has been removed',
      );
      return;
    }

    if (type === 'ClaimRevoked') {
      const claimId =
        (typeof payload.claimId === 'string' && payload.claimId) || aggregateId;
      await this.notify(
        tx,
        workspaceId,
        'ClaimRevoked',
        claimId,
        '一条已批准的企业事实已被撤销，相关后续生成将不再引用',
        'An approved company fact was revoked and will no longer be used in future drafts',
      );
      return;
    }

    if (type === 'CampaignPlanJobFailed') {
      // ch08 §3.1.4 双通道兜底：控制面 PATCH 重试耗尽后引擎发此事件。
      // 把仍处 PENDING/RUNNING 的方案 job 置 FAILED（payload.jobId 即 SaaS 的
      // campaign_plan_job.id）；已终结的幂等跳过。issues 为引擎有界清单，透传存证。
      const jobId = typeof payload.jobId === 'string' && UUID.test(payload.jobId) ? payload.jobId : '';
      if (!jobId) return;
      const error = typeof payload.error === 'string' && payload.error ? payload.error.slice(0, 200) : 'CAMPAIGN_PLAN_JOB_FAILED';
      const issues = Array.isArray(payload.issues) ? (payload.issues as Prisma.InputJsonValue) : undefined;
      const updated = await tx.campaignPlanJob.updateMany({
        where: { id: jobId, workspaceId, state: { in: ['PENDING', 'RUNNING'] } },
        data: { state: 'FAILED', error, ...(issues !== undefined ? { issues } : {}) },
      });
      if (updated.count !== 1) {
        const overdue = await tx.campaignPlanJob.findFirst({
          where: { id: jobId, workspaceId, state: 'NEEDS_HUMAN', error: PLANNER_CALLBACK_OVERDUE, recovery: { isNot: null } },
          select: { id: true },
        });
        if (overdue) await recordLatePlannerResult(tx, workspaceId, jobId, { kind: 'failure_event', eventId: event.eventId, error });
        return;
      }
      const campaignId = typeof payload.campaignId === 'string' ? payload.campaignId : jobId;
      await this.notify(
        tx,
        workspaceId,
        'CampaignPlanJobFailed',
        campaignId,
        '战役方案生成失败，可在战役页重新发起',
        'The campaign plan failed to generate — you can start it again on the campaign page',
      );
      return;
    }

    // 单条事实审批不生成站内通知：一次理解会产生上百条 Claim，逐条通知会把铃铛淹没。
    // 审批结果仍在企业事实页与审计中可见。
  }

  private async cascadeDeletionCompleted(
    tx: Prisma.TransactionClient,
    event: ProjectionEvent,
    refId: string,
  ): Promise<boolean> {
    const workspaceId = event.workspaceId;
    const payload = (event.payload ?? {}) as Record<string, unknown>;
    const rawSubjectType = text(payload.subject_type) || text(payload.subjectType);
    const rawSubjectRef = text(payload.subject_ref) || text(payload.subjectRef);
    const rawErasedContacts = Array.isArray(payload.erased_contact_refs)
      ? payload.erased_contact_refs
      : Array.isArray(payload.erasedContactRefs)
        ? payload.erasedContactRefs
        : [];

    const contactRefSet = new Set<string>();
    if (rawSubjectType === 'contact' && UUID.test(rawSubjectRef)) {
      contactRefSet.add(rawSubjectRef.toLowerCase());
    }
    for (const item of rawErasedContacts) {
      if (typeof item === 'string' && UUID.test(item)) {
        contactRefSet.add(item.toLowerCase());
      }
    }
    const contactRefs = [...contactRefSet];
    const companyRef =
      rawSubjectType === 'company' && UUID.test(rawSubjectRef)
        ? rawSubjectRef.toLowerCase()
        : null;

    if (!companyRef && contactRefs.length === 0) {
      return false;
    }

    const deletionRequestId = refId || event.eventId;
    const [auditSubjects, qualifiedLeads] = await Promise.all([
      historicalAuditSubjects(tx, workspaceId),
      tx.qualifiedLead.findMany({
        where: { workspaceId },
        select: { id: true, leadId: true, eventId: true, snapshot: true },
      }),
    ]);
    const mailErase = await eraseFollowupMail(tx, workspaceId, {
      buyerCompanyId: companyRef, contactIds: contactRefs, referrals: historicalReferrals(auditSubjects),
      historicalAddresses: historicalContactAddresses(qualifiedLeads, auditSubjects),
    }, this.followupMail);
    const { outreachRefs, contactPointIds, draftIds } = mailErase;
    const targetRefs = new Set<string>(outreachRefs);
    const erasedContactIds = new Set(mailErase.contactIds);
    const companyNames: { contactRef: string; companyName: string | null }[] = [];
    if (companyRef) {
      for await (const row of erasurePages((after, take) => tx.outreachDraft.findMany({
        where: { workspaceId, companyName: { not: null }, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' }, take,
        select: { id: true, contactRef: true, companyName: true },
      }))) companyNames.push(row);
      for await (const row of erasurePages((after, take) => tx.outreachCallBasis.findMany({
        where: { workspaceId, ...(after ? { id: { gt: after } } : {}) },
        orderBy: { id: 'asc' }, take,
        select: { id: true, contactRef: true, companyName: true },
      }))) companyNames.push(row);
    }
    const erasedTokens = outreachRefs.length ? await tx.outreachUnsubscribeToken.findMany({
      where: { workspaceId, contactRef: { in: outreachRefs } }, select: { id: true },
    }) : [];
    const tokenIds = erasedTokens.map(token => token.id);
    const consents = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM public.outreach_consent
      WHERE workspace_id = ${workspaceId}::uuid AND (
        contact_ref = ANY(${outreachRefs}::uuid[])
        OR lower(evidence->>'replyId') = ANY(${mailErase.replyIds}::text[])
        OR lower(evidence->>'tokenId') = ANY(${tokenIds}::text[])
      )
    `;
    const consentIds = consents.map(consent => consent.id);
    let saasDeleted = mailErase.deleted + await eraseFollowupOutcomes(tx, workspaceId, {
      companyId: companyRef, contacts: outreachRefs, contactPoints: contactPointIds,
      messageIds: mailErase.messageIds, replyIds: mailErase.replyIds, sendIds: mailErase.sendIds, consentIds,
    });
    if (consentIds.length) {
      saasDeleted += (await tx.outreachConsent.deleteMany({ where: { workspaceId, id: { in: consentIds } } })).count;
    }
    if (companyRef) saasDeleted += await eraseFollowupCompany(tx, workspaceId, companyRef);

    const matchedDraftIds = new Set(draftIds);
    if (draftIds.length) {
      saasDeleted += (await tx.outreachSendJob.deleteMany({ where: { workspaceId, draftId: { in: draftIds } } })).count;
      saasDeleted += (await tx.outreachSend.deleteMany({ where: { workspaceId, draftId: { in: draftIds } } })).count;
      saasDeleted += (await tx.outreachDraft.deleteMany({ where: { workspaceId, id: { in: draftIds } } })).count;
    }
    if (contactPointIds.length) {
      saasDeleted += (await tx.outreachBounceWriteback.deleteMany({ where: { workspaceId, contactPointId: { in: contactPointIds } } })).count;
    }
    if (mailErase.replyIds.length) {
      saasDeleted += (await tx.opportunityOutcome.deleteMany({
        where: { workspaceId, source: 'SYSTEM', sourceEventId: { in: mailErase.replyIds } },
      })).count;
      saasDeleted += (await tx.outreachReply.deleteMany({ where: { workspaceId, id: { in: mailErase.replyIds } } })).count;
    }
    if (outreachRefs.length > 0) {
      saasDeleted += (
        await tx.outreachUnsubscribeToken.deleteMany({ where: { workspaceId, contactRef: { in: outreachRefs } } })
      ).count;

      const matchedBases = await tx.outreachCallBasis.findMany({
        where: { workspaceId, contactRef: { in: outreachRefs } },
        select: { id: true },
      });
      const basisIds = matchedBases.map((b) => b.id);
      if (basisIds.length > 0) {
        saasDeleted += (
          await tx.outreachCallAttempt.deleteMany({ where: { workspaceId, basisId: { in: basisIds } } })
        ).count;
      }
      saasDeleted += (await tx.outreachCallBasis.deleteMany({ where: { workspaceId, contactRef: { in: outreachRefs } } })).count;
      saasDeleted += (
        await tx.outreachExperimentAssignment.deleteMany({
          where: { workspaceId, subjectType: 'contact', subjectRef: { in: mailErase.contactIds } },
        })
      ).count;
    }

    const matchedRefs = new Set<string>([
      ...targetRefs, ...matchedDraftIds, ...contactPointIds, ...mailErase.replyIds,
      ...mailErase.messageIds, ...mailErase.sendIds, ...tokenIds, ...consentIds,
    ]);
    const contactLeadRefs = new Set<string>();
    if (companyRef) {
      const matchedQgos = await tx.qgo.findMany({
        where: { workspaceId, canonicalCompanyRef: companyRef },
        select: { id: true, leadRef: true, sao: { select: { id: true } } },
      });
      const qgoIds = matchedQgos.map((q) => q.id);
      const saoIds = matchedQgos
        .map((q) => q.sao?.id)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      const matchedLeadRefs = new Set(matchedQgos.map((q) => q.leadRef.toLowerCase()));

      if (saoIds.length > 0) {
        saasDeleted += (
          await tx.opportunityOutcome.deleteMany({ where: { workspaceId, saoId: { in: saoIds } } })
        ).count;
      }
      if (qgoIds.length > 0) {
        saasDeleted += (await tx.sao.deleteMany({ where: { workspaceId, qgoId: { in: qgoIds } } })).count;
      }
      saasDeleted += (await tx.qgo.deleteMany({ where: { workspaceId, canonicalCompanyRef: companyRef } })).count;
      saasDeleted += (
        await tx.outreachExperimentAssignment.deleteMany({
          where: { workspaceId, subjectType: 'account', subjectRef: companyRef },
        })
      ).count;

      const matchedQualified = qualifiedLeads.filter(row =>
        matchedLeadRefs.has(row.leadId.toLowerCase()) || jsonContainsUuidRef(row.snapshot, targetRefs),
      );
      const matchedQualifiedIds = matchedQualified.map(row => row.id);
      for (const ref of [...qgoIds, ...saoIds, ...matchedLeadRefs, ...matchedQualified.flatMap(row =>
        [row.id, row.leadId, row.eventId])]) matchedRefs.add(ref.toLowerCase());
      if (matchedQualifiedIds.length > 0) {
        saasDeleted += (
          await tx.qualifiedLead.deleteMany({
            where: { workspaceId, id: { in: matchedQualifiedIds } },
          })
        ).count;
      }
    } else {
      for (const row of qualifiedLeads) {
        const scrubbed = scrubQualifiedLeadContacts(row.snapshot, erasedContactIds);
        if (scrubbed.changed) {
          contactLeadRefs.add(row.leadId.toLowerCase());
          await tx.qualifiedLead.update({
            where: { id: row.id },
            data: { snapshot: scrubbed.value as Prisma.InputJsonValue },
          });
          saasDeleted += 1;
        }
      }
    }

    const redact = historicalProjectionRedactor({
      companyRef, subjectRefs: targetRefs, recordRefs: matchedRefs, snapshots: qualifiedLeads,
      addresses: mailErase.addresses, companyNames, auditSubjects,
    });

    const batchEvents = erasurePages((after, take) => tx.outreachBatchEvent.findMany({
      where: { workspaceId, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: 'asc' }, take,
      select: { id: true, detail: true },
    }));
    for await (const batchEvent of batchEvents) {
      if (redact.belongsToOtherSubject(batchEvent.detail)) continue;
      const detail = jsonContainsUuidRef(batchEvent.detail, matchedRefs)
        ? { redacted: true, reason: 'GDPR_ART17', deletionRequestId }
        : redact.json(batchEvent.detail);
      if (detail !== batchEvent.detail) {
        await tx.outreachBatchEvent.update({
          where: { id: batchEvent.id },
          data: { detail: detail as Prisma.InputJsonValue },
        });
        saasDeleted += 1;
      }
    }

    const auditPackages = erasurePages((after, take) => tx.outreachAuditPackage.findMany({
      where: { workspaceId, ...(after ? { id: { gt: after } } : {}) },
      orderBy: { id: 'asc' }, take,
      select: { id: true, package: true },
    }));
    for await (const pkgRow of auditPackages) {
      const scrubbed = scrubAuditPackage(pkgRow.package, targetRefs, matchedRefs, deletionRequestId);
      const sanitized = redact.json(scrubbed.value as Prisma.JsonValue);
      if (sanitized !== pkgRow.package) {
        await tx.outreachAuditPackage.update({
          where: { id: pkgRow.id },
          data: { package: sanitized as Prisma.InputJsonValue },
        });
        saasDeleted += 1;
      }
    }

    saasDeleted += await eraseHistoricalNotificationsAndAudit(
      tx, workspaceId, matchedRefs, companyRef ? null : contactLeadRefs, redact,
    );
    saasDeleted += await eraseHistoricalPurgeReasons(tx, workspaceId, redact);
    const inboxRows = erasurePages((after, take) => tx.eventInbox.findMany({
      where: {
        workspaceId,
        eventId: { not: event.eventId },
        type: { not: 'DeletionCompleted' },
        ...(after ? { id: { gt: after } } : {}),
      },
      orderBy: { id: 'asc' }, take,
      select: { id: true, type: true, aggregateId: true, payload: true, projectionStatus: true },
    }));
    for await (const row of inboxRows) {
      if (redact.belongsToOtherSubject(row.payload)) continue;
      if (jsonContainsUuidRef(row.payload, targetRefs)) {
        let retained: unknown = null;
        if (!companyRef && (row.type === 'LeadQualified' ||
            (row.type === 'LeadQualifiedContactsRefreshed' && isContactRefresh(row.payload, row.aggregateId)))) {
          retained = scrubQualifiedLeadContacts(row.payload, erasedContactIds).value;
        }
        const payload = retained && !jsonContainsUuidRef(retained, targetRefs)
          ? retained : { redacted: true, reason: 'GDPR_ART17', deletionRequestId };
        await tx.eventInbox.update({ where: { id: row.id }, data: { payload: payload as Prisma.InputJsonValue } });
        saasDeleted += 1;
      } else if (row.projectionStatus !== 'PENDING') {
        const payload = redact.json(row.payload);
        if (payload !== row.payload) {
          await tx.eventInbox.update({ where: { id: row.id }, data: { payload: payload as Prisma.InputJsonValue } });
          saasDeleted += 1;
        }
      }
    }

    if (refId || mailErase.pendingReview) {
      const status = mailErase.pendingReview ? PENDING_FOLLOWUP_ERASURE : 'COMPLETED';
      await tx.deletionMirror.upsert({
        where: { engineRequestId: deletionRequestId },
        create: {
          workspaceId,
          engineRequestId: deletionRequestId,
          status,
          saasDeleted,
          at: mailErase.at,
        },
        update: {
          status,
          saasDeleted,
          at: mailErase.at,
        },
      });
    }
    return mailErase.pendingReview;
  }

  private async notify(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    type: string,
    refId: string,
    title: string,
    titleEn: string,
  ): Promise<void> {
    await tx.notification.create({
      data: { workspaceId, type, refId: refId || null, title, titleEn },
    });
  }

  private eventsUrl(query: Record<string, string>): string {
    const url = new URL('/api/v1/events', this.config.ENGINE_ORIGIN);
    for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
    return url.toString();
  }

  private engineUrl(path: string): string {
    return new URL(`/api/v1${path}`, this.config.ENGINE_ORIGIN).toString();
  }
}
