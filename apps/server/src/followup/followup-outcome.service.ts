import { BadRequestException, ConflictException, GoneException } from '@nestjs/common';
import { Prisma, type FollowupDelivery, type FollowupEngagement, type FollowupTouch } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { operations } from '@gain-saas/engine-client';
import { previouslyErasedRefs } from '../service/qualified-contact-refresh.js';
import { followupUuid } from './delivery-projection.js';

export type OutcomeWire = operations['recordOutreachOutcomeV2']['requestBody']['content']['application/json'];
export type OutcomeContext = OutcomeWire['context'];
type Evidence = OutcomeWire['evidenceRefs'][number];
type Source = OutcomeWire['sourceCategory'];
type EventType = OutcomeWire['eventType'];
type Origin = 'qgo' | 'outcome' | 'reply' | 'inbound_message' | 'send' | 'consent';
type StampOrigin = 'qgo' | 'outcome' | 'reply' | 'send';

export interface OutcomeLink {
  context: OutcomeContext | null;
  buyerCompanyId?: string;
  subjectRef?: string | null;
  contactPointId?: string | null;
}

type Delivery = FollowupDelivery & { engagement: Pick<FollowupEngagement, "buyerCompanyId" | "productLineId"> };
export const outcomeTouch = { include: { delivery: { include: { engagement: true } } } } as const;

function deliveryContext(delivery: Delivery): OutcomeContext | null {
  const qualificationEventId = followupUuid(delivery.qualificationEventId);
  if (!qualificationEventId) return null;
  return {
    engagementId: delivery.engagementId, deliveryId: delivery.id, qualificationEventId,
    leadId: delivery.leadId, icpId: delivery.icpId, icpVersion: delivery.icpVersion,
    buyerCompanyId: delivery.engagement.buyerCompanyId, productLineId: delivery.engagement.productLineId,
    ...(delivery.campaignId ? { campaignId: delivery.campaignId } : {}),
  };
}

export function linkOutcomeTouch(
  touch: (FollowupTouch & { delivery: Delivery }) | null | undefined,
  threadId?: string,
): OutcomeLink {
  if (!touch) return { context: null };
  // The company's email blind index is an internal lookup key. The engine expects
  // a verified company_contact_channel UUID when a company endpoint is attributed.
  const base = touch.companyChannelRef ? null : deliveryContext(touch.delivery);
  return {
    context: base && {
      ...base, touchId: touch.id, channel: 'email',
      ...(threadId ? { threadId } : {}),
      ...(touch.contactId ? { contactId: touch.contactId } : {}),
      ...(touch.contactPointId ? { contactPointId: touch.contactPointId } : {}),
    },
    buyerCompanyId: touch.delivery.engagement.buyerCompanyId,
    subjectRef: touch.contactId, contactPointId: touch.contactPointId,
  };
}

export async function linkLeadOutcome(
  tx: Prisma.TransactionClient, workspaceId: string,
  refs: { leadRef: string; icpRef: string | null; canonicalCompanyRef: string }, opportunityId: string,
): Promise<OutcomeLink> {
  const rows = refs.icpRef ? await tx.followupDelivery.findMany({
    where: { workspaceId, leadId: refs.leadRef, icpId: refs.icpRef,
      engagement: { buyerCompanyId: refs.canonicalCompanyRef } },
    include: { engagement: true }, take: 2,
  }) : [];
  const context = rows.length === 1 ? deliveryContext(rows[0]!) : null;
  return { context: context && { ...context, opportunityId }, buyerCompanyId: refs.canonicalCompanyRef };
}

interface Fact {
  workspaceId: string;
  origin: { kind: Origin; id: string; revision?: number };
  stamp?: { kind: StampOrigin; id: string; revision?: number };
  eventType: EventType;
  producerCode: OutcomeWire['producerCode'];
  actorKind: OutcomeWire['actorKind'];
  actorRef?: string;
  observed: Exclude<Source, 'test_or_demo'>;
  occurredAt: Date;
  link: OutcomeLink;
  evidence?: Evidence;
  supportingEvidence?: Evidence;
  details?: OutcomeWire['details'];
  held?: string;
  localOnly?: boolean;
}

export function canonicalDigest(value: unknown): string {
  function canonical(v: unknown): string {
    if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
    if (v !== null && typeof v === 'object') {
      const object = v as Record<string, unknown>;
      return '{' + Object.keys(object).sort().map(key => JSON.stringify(key) + ':' + canonical(object[key])).join(',') + '}';
    }
    return JSON.stringify(v);
  }
  return createHash('sha256').update(canonical(value)).digest('hex');
}

function wireTime(date: Date): string {
  return date.toISOString().replace(/Z$/, '000Z');
}

export function isOutcomeCalendarDate(date: Date): boolean {
  const year = date.getUTCFullYear();
  return year >= 1 && year <= 9999;
}

export async function assertOutcomeSubjectsActive(
  tx: Prisma.TransactionClient, workspaceId: string, refs: (string | null | undefined)[],
) {
  const ids = [...new Set(refs.flatMap(ref => ref ? [ref.toLowerCase()] : []))];
  if ((await previouslyErasedRefs(tx, workspaceId, ids)).size) {
    throw new GoneException({ error: { code: 'OUTCOME_ERASED', message: '关联联系人或公司已擦除' } });
  }
}

function lowercaseWireStrings(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(lowercaseWireStrings);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, field]) => [key, lowercaseWireStrings(field)]));
  }
  return typeof value === 'string' ? value.toLowerCase() : value;
}

interface FrozenEvent {
  workspaceId: string;
  eventId: string;
  eventType: EventType;
  sourceCategory: Source | null;
  actorKind: OutcomeWire['actorKind'];
  workspaceClassVersion: number | null;
  producerCode: OutcomeWire['producerCode'];
  occurredAt: Date | null;
  recordedAt: Date;
  context: OutcomeContext | null;
  evidenceRefs: Evidence[] | null;
  details: OutcomeWire['details'] | null;
  changeKind: OutcomeWire['changeKind'];
  correctsEventId: string | null;
  causalEventId: string | null;
  correctionReason: OutcomeWire['correctionReason'] | null;
}

export function packOutcome(row: FrozenEvent): OutcomeWire | null {
  const { eventId, workspaceId, eventType, sourceCategory, actorKind, producerCode,
    workspaceClassVersion, occurredAt, recordedAt, context, evidenceRefs, details,
    changeKind, correctsEventId, causalEventId, correctionReason } = row;
  if (!occurredAt || !isOutcomeCalendarDate(occurredAt) || !isOutcomeCalendarDate(recordedAt) ||
      !workspaceClassVersion || !sourceCategory || !context || !evidenceRefs?.length || !details) return null;
  // Match the engine parser before freezing the source digest. Keep UTC T/Z
  // and six fractional digits when serializing the two timestamps.
  const wire = lowercaseWireStrings({
    schemaVersion: 2, eventId, workspaceId, eventType, sourceCategory, actorKind, producerCode,
    workspaceClassVersion,
    context, evidenceRefs, details, changeKind,
    ...(correctsEventId ? { correctsEventId } : {}), ...(causalEventId ? { causalEventId } : {}),
    ...(correctionReason ? { correctionReason } : {}),
  }) as Omit<OutcomeWire, 'occurredAt' | 'recordedAt'>;
  wire.evidenceRefs.sort((a, b) =>
    Buffer.compare(Buffer.from(a.kind + ':' + a.id), Buffer.from(b.kind + ':' + b.id)));
  wire.details.intents?.sort();
  return { ...wire, occurredAt: wireTime(occurredAt), recordedAt: wireTime(recordedAt) };
}

export async function appendFollowupOutcome(tx: Prisma.TransactionClient, fact: Fact): Promise<string> {
  const { workspaceId, origin, observed, occurredAt, producerCode, actorKind, eventType, link } = fact;
  // Producers hold the workspace projection lock through the business write and append.
  await assertOutcomeSubjectsActive(tx, workspaceId, [
    link.buyerCompanyId, link.context?.buyerCompanyId, link.subjectRef, link.context?.contactId,
  ]);
  const revision = origin.revision ?? 1;
  const sourceFingerprint = canonicalDigest([workspaceId, origin.kind, origin.id, revision, eventType]);
  const stamp = fact.stamp ? await tx.followupSourceStamp.findUnique({
    where: { workspaceId_originKind_originId_originRevision: {
      workspaceId, originKind: fact.stamp.kind, originId: fact.stamp.id, originRevision: fact.stamp.revision ?? 1,
    } },
    select: { classVersion: true, sourceCategory: true },
  }) : null;
  const classification = fact.stamp ? null : await tx.followupWorkspaceClass.findUnique({ where: { workspaceId } });
  const category = stamp?.sourceCategory ??
    (classification?.dataClass === 'live' ? observed :
      classification?.dataClass === 'test' || classification?.dataClass === 'demo' ? 'test_or_demo' : null);
  const sourceCategory = fact.localOnly && category ? 'test_or_demo' : category;
  const workspaceClassVersion = (stamp?.classVersion ?? classification?.version) || null;
  const [date] = await tx.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS now`;
  const recordedAt = date!.now;
  const eventId = randomUUID();
  const held = fact.held ?? (!link.context ? 'FOLLOWUP_CONTEXT_MISSING' :
    !sourceCategory ? 'FOLLOWUP_SOURCE_UNCLASSIFIED' :
    !fact.evidence ? 'FOLLOWUP_EVIDENCE_MISSING' :
    !isOutcomeCalendarDate(occurredAt) || occurredAt.getTime() > recordedAt.getTime() + 300_000 ? 'FOLLOWUP_TIME_INVALID' : null);
  const evidenceRefs = [fact.evidence, fact.supportingEvidence].filter((ref): ref is Evidence => Boolean(ref));
  const details = fact.details ?? {};
  const payload = !held && packOutcome({
    eventId, workspaceId, eventType, sourceCategory: sourceCategory as Source,
    workspaceClassVersion, actorKind, producerCode, occurredAt, recordedAt, context: link.context,
    evidenceRefs, details, changeKind: 'original', correctsEventId: null, causalEventId: null, correctionReason: null,
  });
  const digest = payload ? canonicalDigest(payload) : null;
  const inserted = await tx.$queryRaw<Array<{ id: string }>>`
    INSERT INTO public.followup_outcome_event
      (workspace_id,event_id,origin_kind,origin_id,origin_fingerprint,origin_revision,event_type,occurred_at,recorded_at,
       actor_kind,actor_ref,observed_or_confirmed,producer_code,source_category,workspace_class_version,
       engagement_id,delivery_id,buyer_company_id,subject_ref,contact_point_id,context,evidence_refs,details,payload_digest)
    VALUES (${workspaceId}::uuid,${eventId}::uuid,${origin.kind},${origin.id}::uuid,${sourceFingerprint},${revision},
      ${eventType},${occurredAt},${recordedAt},${actorKind},${fact.actorRef ?? null}::uuid,${observed},
      ${producerCode},${sourceCategory},${workspaceClassVersion},${link.context?.engagementId ?? null}::uuid,
      ${link.context?.deliveryId ?? null}::uuid,${link.buyerCompanyId ?? null}::uuid,${link.subjectRef ?? null}::uuid,
      ${link.contactPointId ?? null}::uuid,${link.context ? JSON.stringify(link.context) : null}::jsonb,
      ${JSON.stringify(evidenceRefs)}::jsonb,${JSON.stringify(details)}::jsonb,${digest})
    ON CONFLICT (workspace_id,origin_fingerprint) DO NOTHING
    RETURNING event_id AS id
  `;
  if (!inserted.length) {
    const [existing] = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT event_id AS id FROM public.followup_outcome_event WHERE workspace_id = ${workspaceId}::uuid
      AND origin_fingerprint = ${sourceFingerprint}
    `;
    if (!existing) throw new Error('FOLLOWUP_OUTCOME_REPLAY_LOST');
    return existing.id;
  }
  await tx.$executeRaw`
    INSERT INTO public.followup_outbox (workspace_id,event_id,state,last_error_code)
    VALUES (${workspaceId}::uuid,${eventId}::uuid,${digest ? 'pending' : 'waiting_context'},${held})
  `;
  return eventId;
}

export function outcomeCommandId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  const id = followupUuid(raw);
  if (!id) throw new BadRequestException({ error: { code: 'COMMAND_ID_INVALID', message: 'commandId 必须是 UUID' } });
  return id;
}

export async function lockOutcomeCommand(
  tx: Prisma.TransactionClient, workspaceId: string, kind: string, id: string,
) {
  const key = 'followup-command:' + workspaceId + ':' + kind + ':' + id;
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}

export function assertOutcomeCommand(existingDigest: string | null, digest: string | undefined) {
  if (existingDigest !== digest) throw new ConflictException({
    error: { code: 'COMMAND_ID_CONFLICT', message: '相同 commandId 已用于不同操作' },
  });
}
