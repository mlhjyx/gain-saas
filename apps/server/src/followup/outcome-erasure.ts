import { Prisma } from '@prisma/client';

export async function eraseFollowupOutcomes(
  tx: Prisma.TransactionClient, workspaceId: string, request: {
    eventIds?: string[];
    companyId?: string | null;
    contacts?: string[];
    contactPoints?: string[];
    messageIds?: string[];
    replyIds?: string[];
    sendIds?: string[];
    consentIds?: string[];
  },
): Promise<number> {
  const uuids = (ids: string[] | undefined) => ids?.length
    ? Prisma.sql`ARRAY[${Prisma.join(ids)}]::uuid[]` : Prisma.sql`ARRAY[]::uuid[]`;
  const events = await tx.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE affected(event_id, corrects_event_id) AS (
      SELECT event_id, corrects_event_id FROM public.followup_outcome_event
      WHERE workspace_id = ${workspaceId}::uuid AND erased_at IS NULL AND (
        event_id = ANY(${uuids(request.eventIds)})
        OR buyer_company_id = ${request.companyId ?? null}::uuid
        OR subject_ref = ANY(${uuids(request.contacts)})
        OR contact_point_id = ANY(${uuids(request.contactPoints)})
        OR (origin_kind = 'inbound_message' AND origin_id = ANY(${uuids(request.messageIds)}))
        OR (origin_kind = 'reply' AND origin_id = ANY(${uuids(request.replyIds)}))
        OR (origin_kind = 'send' AND origin_id = ANY(${uuids(request.sendIds)}))
        OR (origin_kind = 'consent' AND origin_id = ANY(${uuids(request.consentIds)}))
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements(evidence_refs) AS ref
          WHERE (ref->>'kind' = 'inbound_message' AND lower(ref->>'id') = ANY(${request.messageIds ?? []}::text[]))
            OR (ref->>'kind' = 'send_attempt' AND lower(ref->>'id') = ANY(${request.sendIds ?? []}::text[]))
            OR (ref->>'kind' = 'consent_record' AND lower(ref->>'id') = ANY(${request.consentIds ?? []}::text[]))
        )
      )
      UNION
      SELECT e.event_id, e.corrects_event_id FROM public.followup_outcome_event e JOIN affected a
        ON e.corrects_event_id = a.event_id OR e.causal_event_id = a.event_id OR e.event_id = a.corrects_event_id
      WHERE e.workspace_id = ${workspaceId}::uuid AND e.erased_at IS NULL
    )
    SELECT event_id AS id FROM affected
  `;
  if (!events.length) return 0;
  const ids = uuids(events.map(event => event.id));
  await tx.$executeRaw`
    UPDATE public.followup_outbox
    SET state = 'erased', lease_token = NULL, lease_until = NULL, receipt_id = NULL,
        engine_received_at = NULL, acked_at = NULL, dead_at = NULL, last_error_code = NULL
    WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${ids})
  `;
  return tx.$executeRaw`
    UPDATE public.followup_outcome_event
    SET erased_at = clock_timestamp(), origin_id = NULL, occurred_at = NULL, actor_ref = NULL,
        engagement_id = NULL, delivery_id = NULL, buyer_company_id = NULL, subject_ref = NULL,
        contact_point_id = NULL, context = NULL, evidence_refs = NULL, details = NULL,
        change_kind = 'original', correction_reason = NULL, corrects_event_id = NULL,
        causal_event_id = NULL, payload_digest = NULL
    WHERE workspace_id = ${workspaceId}::uuid AND event_id = ANY(${ids}) AND erased_at IS NULL
  `;
}
