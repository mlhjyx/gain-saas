import {
  BadRequestException, ConflictException, Inject, Injectable, NotFoundException,
} from '@nestjs/common';
import { Prisma, type EventInbox, type EventReplayOperation } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config/configuration.js';
import { lockFollowupProjection } from '../followup/delivery-projection.js';
import {
  isReplayableType, REPLAY_REASONS, REPLAY_REPAIR_VERSIONS, REPLAY_TICKET_REF, REPLAYABLE_EVENT_TYPES,
  replayDiagnostics, replayInputBlock, replayRequestSha256, replayWorkspaceBlock,
} from '../service/event-replay.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EVENT_TYPE = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
// Frozen sort key of the last row on a page: quarantine time in epoch milliseconds (or "n" when unknown) and row ID.
const CURSOR = /^(n|\d{1,15})\.([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const LIST_KEYS = new Set(['view', 'type', 'error', 'from', 'to', 'limit', 'after']);
const REPLAY_KEYS = new Set(['operationKey', 'expectedGeneration', 'reason', 'ticketRef', 'repairVersion']);

type Row = Pick<EventInbox,
  'id' | 'eventId' | 'workspaceId' | 'type' | 'schemaVersion' | 'payload' | 'aggregateId' | 'occurredAt' | 'createdAt'
  | 'ackedAt' | 'projectionStatus' | 'projectionAttempts' | 'projectionNextAttemptAt' | 'projectionError'
  | 'projectionGeneration' | 'projectionQuarantinedAt' | 'payloadFormat'>;

export interface ReplayRequest {
  operationKey: string;
  expectedGeneration: number;
  reason: string;
  ticketRef: string;
  repairVersion: string;
}

function invalid(code = 'VALIDATION_ERROR'): BadRequestException {
  return new BadRequestException({ error: { code, message: '请求参数不合法' } });
}

function notFound(): NotFoundException {
  return new NotFoundException({ error: { code: 'EVENT_NOT_FOUND', message: '事件不存在' } });
}

function single(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw invalid();
  return value;
}

function date(value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const parsed = new Date(value);
  if (!/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(parsed.getTime())) throw invalid();
  return parsed;
}

function statusBlock(row: Pick<Row, 'projectionStatus' | 'projectionGeneration'>): string | null {
  if (row.projectionStatus === null) return 'LEGACY_NO_PROJECTION_PROOF';
  if (row.projectionStatus === 'APPLIED') return 'ALREADY_APPLIED';
  if (row.projectionStatus === 'PENDING') return row.projectionGeneration > 0 ? 'REPLAY_IN_PROGRESS' : 'NOT_QUARANTINED';
  return null;
}

function cursorOf(row: Pick<Row, 'id' | 'projectionQuarantinedAt'>): string {
  return `${row.projectionQuarantinedAt ? row.projectionQuarantinedAt.getTime() : 'n'}.${row.id}`;
}

function receipt(op: EventReplayOperation) {
  return {
    id: op.id,
    eventId: op.eventId,
    operationKey: op.operationKey,
    requestedBy: op.requestedBy,
    reason: op.reason,
    ticketRef: op.ticketRef,
    repairVersion: op.repairVersion,
    expectedGeneration: op.expectedGeneration,
    fromGeneration: op.fromGeneration,
    toGeneration: op.toGeneration,
    previousStatus: op.previousStatus,
    previousAttempts: op.previousAttempts,
    previousError: op.previousError,
    status: op.status,
    resultCode: op.resultCode,
    attempts: op.attempts,
    auditId: op.auditId,
    createdAt: op.createdAt,
    completedAt: op.completedAt,
  };
}

const ROW_SELECT = {
  id: true, eventId: true, workspaceId: true, type: true, schemaVersion: true, payload: true, aggregateId: true,
  occurredAt: true, createdAt: true, ackedAt: true, projectionStatus: true, projectionAttempts: true,
  projectionNextAttemptAt: true, projectionError: true, projectionGeneration: true, projectionQuarantinedAt: true,
  payloadFormat: true,
} satisfies Prisma.EventInboxSelect;

/**
 * Operator view and replay of quarantined inbox events (Q5 C05). All reads and writes run in
 * the target workspace's RLS transaction. Every read writes an audit row in the same
 * transaction, so an audit failure returns no data.
 */
@Injectable()
export class EventQuarantineService {
  constructor(private readonly prisma: PrismaService, @Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private async audit(tx: Prisma.TransactionClient, actorId: string, workspaceId: string, action: string,
    target: string | null, id: string = randomUUID()): Promise<string> {
    await tx.auditLog.create({ data: { id, realm: 'ops', actorId, workspaceId, action, target } });
    return id;
  }

  private async assertWorkspace(tx: Prisma.TransactionClient, workspaceId: string): Promise<void> {
    const workspace = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { status: true, statusNote: true } });
    if (!workspace || (workspace.status === 'ARCHIVED' && workspace.statusNote === 'PURGED')) throw notFound();
  }

  private async findRow(tx: Prisma.TransactionClient, workspaceId: string, eventId: string): Promise<Row> {
    const row = await tx.eventInbox.findFirst({ where: { workspaceId, eventId }, select: ROW_SELECT });
    if (!row) throw notFound();
    return row;
  }

  private summary(row: Row, queuedSince?: Date | null) {
    const occurredAtKnown = row.projectionError !== 'INVALID_OCCURRED_AT';
    return {
      id: row.id,
      eventId: row.eventId,
      type: row.type,
      schemaVersion: row.schemaVersion,
      status: row.projectionStatus,
      error: row.projectionError,
      attempts: row.projectionAttempts,
      generation: row.projectionGeneration,
      receivedAt: row.createdAt,
      ackedAt: row.ackedAt,
      occurredAt: occurredAtKnown ? row.occurredAt : null,
      quarantinedAt: row.projectionQuarantinedAt,
      nextAttemptAt: row.projectionNextAttemptAt,
      ...(queuedSince !== undefined ? { queuedSince } : {}),
    };
  }

  async list(actorId: string, workspaceId: string, query: Record<string, unknown>) {
    if (Object.keys(query).some((key) => !LIST_KEYS.has(key))) throw invalid();
    const view = single(query.view) ?? 'quarantined';
    const type = single(query.type);
    const error = single(query.error);
    const after = single(query.after);
    const from = date(single(query.from));
    const to = date(single(query.to));
    const limitText = single(query.limit);
    const limit = limitText === undefined ? 50 : Number(limitText);
    const anchor = after === undefined ? undefined : CURSOR.exec(after);
    if (anchor === null) throw invalid('INVALID_CURSOR');
    if (!['quarantined', 'queued'].includes(view) || (type !== undefined && !EVENT_TYPE.test(type))
      || (error !== undefined && !ERROR_CODE.test(error))
      || !Number.isInteger(limit) || limit < 1 || limit > 100 || (from && to && from > to)) throw invalid();

    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await this.assertWorkspace(tx, workspaceId);
      const and: Prisma.EventInboxWhereInput[] = [];
      if (anchor) {
        // Keyset on the frozen anchor, so a row re-quarantined between pages cannot pull earlier rows back.
        const at = anchor[1] === 'n' ? null : new Date(Number(anchor[1]));
        const id = anchor[2]!.toLowerCase();
        and.push(at
          ? { OR: [{ projectionQuarantinedAt: { lt: at } }, { projectionQuarantinedAt: at, id: { lt: id } }, { projectionQuarantinedAt: null }] }
          : { projectionQuarantinedAt: null, id: { lt: id } });
      }
      if (from || to) and.push({ projectionQuarantinedAt: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } });
      const rows = await tx.eventInbox.findMany({
        where: {
          workspaceId,
          ...(view === 'queued' ? { projectionStatus: 'PENDING', projectionGeneration: { gt: 0 } } : { projectionStatus: 'QUARANTINED' }),
          ...(type ? { type } : {}),
          ...(error ? { projectionError: error } : {}),
          AND: and,
        },
        orderBy: [{ projectionQuarantinedAt: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
        take: limit + 1,
        select: ROW_SELECT,
      });
      const page = rows.slice(0, limit);
      const queued = view === 'queued' && page.length ? await tx.eventReplayOperation.findMany({
        where: { workspaceId, status: 'QUEUED', eventId: { in: page.map((row) => row.eventId) } },
        select: { eventId: true, createdAt: true },
      }) : [];
      const since = new Map(queued.map((op) => [op.eventId, op.createdAt]));
      await this.audit(tx, actorId, workspaceId, 'event_quarantine.list', `list:${view}`);
      return {
        data: page.map((row) => this.summary(row, view === 'queued' ? since.get(row.eventId) ?? null : undefined)),
        nextCursor: rows.length > limit ? cursorOf(page[page.length - 1]!) : null,
        replayEnabled: this.config.EVENT_QUARANTINE_REPLAY_ENABLED,
        replayableTypes: REPLAYABLE_EVENT_TYPES,
      };
    });
  }

  async detail(actorId: string, workspaceId: string, eventId: string) {
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await this.assertWorkspace(tx, workspaceId);
      const row = await this.findRow(tx, workspaceId, eventId);
      const active = await tx.eventReplayOperation.findFirst({
        where: { workspaceId, eventId, status: 'QUEUED' }, select: { id: true, createdAt: true },
      });
      const block = (isReplayableType(row.type) ? null : 'TYPE_NOT_ENABLED')
        ?? statusBlock(row)
        ?? await replayWorkspaceBlock(tx, workspaceId)
        ?? await replayInputBlock(tx, row, REPLAY_REPAIR_VERSIONS[0]);
      await this.audit(tx, actorId, workspaceId, 'event_quarantine.view', eventId);
      return {
        data: {
          ...this.summary(row),
          payloadFormat: row.payloadFormat,
          diagnostics: replayDiagnostics(row.payload, row.aggregateId),
          replay: {
            enabled: this.config.EVENT_QUARANTINE_REPLAY_ENABLED,
            eligible: block === null,
            code: block,
            activeOperationId: active?.id ?? null,
            queuedSince: active?.createdAt ?? null,
            reasons: REPLAY_REASONS,
            repairVersions: REPLAY_REPAIR_VERSIONS,
          },
        },
      };
    });
  }

  async replays(actorId: string, workspaceId: string, eventId: string) {
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await this.assertWorkspace(tx, workspaceId);
      await this.findRow(tx, workspaceId, eventId);
      const operations = await tx.eventReplayOperation.findMany({
        where: { workspaceId, eventId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 101,
      });
      const targets = [eventId, ...operations.slice(0, 100).map((op) => op.id)];
      const audits = await tx.auditLog.findMany({
        where: { workspaceId, action: { startsWith: 'event_quarantine.' }, target: { in: targets } },
        orderBy: [{ at: 'desc' }, { id: 'desc' }], take: 101,
        select: { id: true, action: true, actorId: true, realm: true, target: true, at: true },
      });
      await this.audit(tx, actorId, workspaceId, 'event_quarantine.replays.view', eventId);
      return {
        data: operations.slice(0, 100).map(receipt),
        truncated: operations.length > 100,
        audits: audits.slice(0, 100),
        auditsTruncated: audits.length > 100,
      };
    });
  }

  parseReplay(body: unknown): ReplayRequest {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalid();
    const input = body as Record<string, unknown>;
    if (Object.keys(input).some((key) => !REPLAY_KEYS.has(key))) throw invalid();
    const { operationKey, expectedGeneration, reason, ticketRef, repairVersion } = input;
    if (typeof operationKey !== 'string' || !UUID.test(operationKey)
      || typeof expectedGeneration !== 'number' || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 0
      || expectedGeneration > 2_147_483_646
      || typeof reason !== 'string' || !(REPLAY_REASONS as readonly string[]).includes(reason)
      || typeof ticketRef !== 'string' || !REPLAY_TICKET_REF.test(ticketRef)
      || typeof repairVersion !== 'string' || !(REPLAY_REPAIR_VERSIONS as readonly string[]).includes(repairVersion)) {
      throw invalid();
    }
    return { operationKey: operationKey.toLowerCase(), expectedGeneration, reason, ticketRef, repairVersion };
  }

  /**
   * Queue one replay generation. The same operation key with the same request returns the
   * original receipt. A rejected request keeps a bounded receipt and returns 409.
   */
  async replay(actorId: string, workspaceId: string, eventId: string, request: ReplayRequest) {
    if (!this.config.EVENT_QUARANTINE_REPLAY_ENABLED) {
      throw new ConflictException({ error: { code: 'EVENT_REPLAY_DISABLED', message: '事件重放未开启' } });
    }
    const requestSha256 = replayRequestSha256({ eventId, ...request });
    const outcome = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      // Same fence and order as projection, Art.17 erasure and workspace purge.
      await lockFollowupProjection(tx, workspaceId);
      await this.assertWorkspace(tx, workspaceId);
      const [locked] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM public.event_inbox
        WHERE workspace_id = ${workspaceId}::uuid AND event_id = ${eventId}
        FOR UPDATE`;
      if (!locked) throw notFound();
      const row = await this.findRow(tx, workspaceId, eventId);
      // Types outside the approved batch are refused before any receipt or audit is written.
      if (!isReplayableType(row.type)) return { kind: 'type_not_enabled' as const };
      const prior = await tx.eventReplayOperation.findUnique({
        where: { workspaceId_operationKey: { workspaceId, operationKey: request.operationKey } },
      });
      if (prior) {
        if (prior.requestSha256 !== requestSha256 || prior.eventId !== eventId) {
          await this.audit(tx, actorId, workspaceId, 'event_quarantine.replay.key_conflict', eventId);
          return { kind: 'key_conflict' as const };
        }
        if (prior.status === 'ALREADY_APPLIED') {
          const applied = await tx.eventReplayOperation.findFirst({
            where: { workspaceId, eventId, status: 'SUCCEEDED' }, orderBy: { createdAt: 'desc' },
          });
          return { kind: 'applied' as const, op: prior, applied };
        }
        return { kind: 'receipt' as const, op: prior };
      }
      const base = {
        workspaceId, eventId, operationKey: request.operationKey, requestSha256, requestedBy: actorId,
        reason: request.reason, ticketRef: request.ticketRef, repairVersion: request.repairVersion,
        expectedGeneration: request.expectedGeneration, fromGeneration: row.projectionGeneration,
        previousStatus: row.projectionStatus, previousAttempts: row.projectionAttempts,
        previousError: row.projectionError && ERROR_CODE.test(row.projectionError) ? row.projectionError : null,
      };
      if (row.projectionStatus === 'APPLIED') {
        // A legitimate repeat after success returns the existing result and never derives again.
        const applied = await tx.eventReplayOperation.findFirst({
          where: { workspaceId, eventId, status: 'SUCCEEDED' }, orderBy: { createdAt: 'desc' },
        });
        const auditId = await this.audit(tx, actorId, workspaceId, 'event_quarantine.replay.already_applied', eventId);
        const op = await tx.eventReplayOperation.create({ data: {
          ...base, status: 'ALREADY_APPLIED', resultCode: 'ALREADY_APPLIED', auditId, completedAt: new Date(),
        } });
        return { kind: 'applied' as const, op, applied };
      }
      const block = await replayWorkspaceBlock(tx, workspaceId)
        ?? (row.projectionGeneration !== request.expectedGeneration ? 'GENERATION_CONFLICT' : null)
        ?? statusBlock(row)
        ?? await replayInputBlock(tx, row, request.repairVersion);
      if (block) {
        const auditId = await this.audit(tx, actorId, workspaceId, 'event_quarantine.replay.rejected', eventId);
        const op = await tx.eventReplayOperation.create({ data: {
          ...base, status: 'REJECTED', resultCode: block, auditId, completedAt: new Date(),
        } });
        return { kind: 'receipt' as const, op };
      }
      const operationId = randomUUID();
      const auditId = await this.audit(tx, actorId, workspaceId, 'event_quarantine.replay.queued', operationId);
      const op = await tx.eventReplayOperation.create({ data: {
        ...base, id: operationId, toGeneration: row.projectionGeneration + 1, status: 'QUEUED', auditId,
      } });
      const queued = await tx.eventInbox.updateMany({
        where: {
          workspaceId, eventId, projectionGeneration: row.projectionGeneration,
          projectionStatus: 'QUARANTINED', projectionAttempts: row.projectionAttempts,
        },
        data: {
          projectionGeneration: row.projectionGeneration + 1, projectionAttempts: 0, projectionStatus: 'PENDING',
          projectionNextAttemptAt: new Date(), projectionError: null, payloadFormat: 1,
        },
      });
      if (queued.count !== 1) throw new Error('EVENT_REPLAY_ROW_CHANGED');
      return { kind: 'receipt' as const, op };
    });
    if (outcome.kind === 'type_not_enabled') {
      throw new ConflictException({ error: { code: 'TYPE_NOT_ENABLED', message: '该事件类型暂未开放重放' } });
    }
    if (outcome.kind === 'key_conflict') {
      throw new ConflictException({ error: { code: 'OPERATION_KEY_REUSED', message: '操作键已用于其他参数' } });
    }
    if (outcome.kind === 'applied') {
      return { status: 200, body: { data: receipt(outcome.op), applied: outcome.applied ? receipt(outcome.applied) : null } };
    }
    const op = outcome.op;
    if (op.status === 'REJECTED') {
      return { status: 409, body: { statusCode: 409, error: { code: op.resultCode, message: '该事件当前不能重放' }, data: receipt(op) } };
    }
    return { status: op.status === 'QUEUED' ? 202 : 200, body: { data: receipt(op) } };
  }
}
