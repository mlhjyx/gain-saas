import { validQualifiedDelivery, type QualifiedDelivery } from '@gain-saas/shared';
import type { Prisma } from '@prisma/client';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const uuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const contactKeys = new Set(['contact_id', 'title', 'department', 'seniority', 'personal_data', 'has_verified_contact_point']);
type ContactRef = Prisma.JsonObject & { contact_id: string };
const refreshKeys = new Set(['lead_id','qualification_event_id','canonical_company_id','revision','contact_refs','company_channels','social_profiles']);
interface ContactRefresh extends QualifiedDelivery {
  lead_id: string;
  qualification_event_id: string;
  canonical_company_id: string;
  revision: number;
  contact_refs: ContactRef[];
}

export function isContactRefresh(value: unknown, aggregateId: string | null): value is ContactRefresh {
  return object(value) && Object.keys(value).every(key => refreshKeys.has(key)) && validQualifiedDelivery(value) && uuid(value.canonical_company_id) && uuid(value.lead_id) && value.lead_id === aggregateId &&
    uuid(value.qualification_event_id) && typeof value.revision === 'number' && Number.isSafeInteger(value.revision) && value.revision > 0 &&
    Array.isArray(value.contact_refs) && value.contact_refs.every((ref: unknown) => object(ref) &&
      Object.keys(ref).every((key) => contactKeys.has(key)) && uuid(ref.contact_id) &&
      ref.personal_data === true && typeof ref.has_verified_contact_point === 'boolean' &&
      ['title', 'department', 'seniority'].every((key) => ref[key] === null || typeof ref[key] === 'string'));
}

/** A refresh can arrive before the acceptance, after another revision, or after an erasure.
 * Both event paths call this under the same workspace lock as the Art.17 projection. */
export async function applyQualifiedContactRefresh(
  tx: Prisma.TransactionClient, workspaceId: string, leadId: string, qualificationId: string,
) {
  const qualified = await tx.qualifiedLead.findFirst({
    where: { workspaceId, leadId, eventId: qualificationId }, select: { id: true, snapshot: true },
  });
  if (!qualified || !object(qualified.snapshot)) return;
  const company = qualified.snapshot.company_ref;
  if (!object(company) || !uuid(company.canonical_company_id)) return;
  // Legacy revisions update refs only. Select the latest supplied value of each optional
  // field independently, including explicit [], even when refreshes arrive before acceptance.
  const [latest] = await tx.$queryRaw<Array<{ payload: unknown }>>`
    WITH revisions AS (
      SELECT payload, (payload->>'revision')::numeric AS rev FROM event_inbox
      WHERE workspace_id = ${workspaceId}::uuid AND type = 'LeadQualifiedContactsRefreshed'
        AND aggregate_id = ${leadId} AND projection_status = 'APPLIED'
        AND payload->>'qualification_event_id' = ${qualificationId}
        AND payload->>'canonical_company_id' = ${company.canonical_company_id}
        AND jsonb_typeof(payload->'revision') = 'number'
    )
    SELECT payload ||
      COALESCE((SELECT jsonb_build_object('company_channels', payload->'company_channels') FROM revisions WHERE payload ? 'company_channels' ORDER BY rev DESC LIMIT 1), '{}'::jsonb) ||
      COALESCE((SELECT jsonb_build_object('social_profiles', payload->'social_profiles') FROM revisions WHERE payload ? 'social_profiles' ORDER BY rev DESC LIMIT 1), '{}'::jsonb) AS payload
    FROM revisions ORDER BY rev DESC LIMIT 1`;
  if (!latest || !isContactRefresh(latest.payload, leadId)) return;
  const currentRevision = qualified.snapshot.contact_refresh_revision;
  if (typeof currentRevision === 'number' && currentRevision > latest.payload.revision) return;
  const updated = await tx.qualifiedLead.update({ where: { id: qualified.id }, data: { snapshot: {
    ...qualified.snapshot,
    ...(latest.payload.company_channels === undefined ? {} : { company_channels: latest.payload.company_channels }),
    ...(latest.payload.social_profiles === undefined ? {} : { social_profiles: latest.payload.social_profiles }),
    contact_refs: latest.payload.contact_refs, contact_refresh_revision: latest.payload.revision,
  } as Prisma.InputJsonObject }, select: { id: true, snapshot: true } });
  return { ...updated, revision: latest.payload.revision };
}

/** Already applied Art.17 deletions relevant to a late acceptance or refresh. */
export async function previouslyErasedRefs(
  tx: Prisma.TransactionClient, workspaceId: string, ids: readonly string[],
): Promise<Set<string>> {
  if (!ids.length) return new Set();
  const removed = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT DISTINCT ref.id FROM unnest(${ids}::text[]) AS ref(id)
     WHERE EXISTS (SELECT 1 FROM event_inbox d WHERE d.workspace_id = ${workspaceId}::uuid
       AND d.type = 'DeletionCompleted' AND d.projection_status = 'APPLIED'
       AND ((COALESCE(d.payload->>'subject_type', d.payload->>'subjectType') IN ('contact','company')
             AND lower(COALESCE(d.payload->>'subject_ref', d.payload->>'subjectRef')) = ref.id)
         OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(
           CASE WHEN jsonb_typeof(d.payload->'erased_contact_refs') = 'array' THEN d.payload->'erased_contact_refs'
                WHEN jsonb_typeof(d.payload->'erasedContactRefs') = 'array' THEN d.payload->'erasedContactRefs'
                ELSE '[]'::jsonb END
         ) AS erased(id) WHERE lower(erased.id) = ref.id)))`;
  return new Set(removed.map((r) => r.id));
}
