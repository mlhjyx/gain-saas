import {
  filterLiveCompanyContacts,
  isLiveSupplierPortal,
  validQualifiedDelivery,
  companyContactKey as key,
  type QualifiedDelivery,
  type QualifiedProjectionState,
} from '@gain-saas/shared';
import type { PrismaService } from '../shared/prisma.service.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const uuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const rows = (v: unknown) => Array.isArray(v) ? v.filter(object) : [];
/** Return only delivered values still present in the successful live package. A prior snapshot
 * cannot reintroduce a channel removed by a DNC, screening decision or subsequent correction.
 * Also attaches SaaS-only projection metadata (`qualifiedProjection`) so the detail page can
 * tell whether LeadQualified / LeadQualifiedContactsRefreshed has been applied without changing
 * the engine OpenAPI contract. */
export async function withQualifiedDelivery(db: PrismaService, ws: string, leadId: string, body: unknown) {
  if (!object(body) || !object(body.data)) return body;
  const pkg = body.data;
  if (pkg.lead_id !== leadId || !['QUALIFIED','CONTACTED','CONVERTED'].includes(String(pkg.status)) ||
      !object(pkg.company) || !object(pkg.sanctions) ||
      !['clear','cleared_false_positive','not_screened'].includes(String(pkg.sanctions.status))) return body;
  const companyId = pkg.company.canonical_company_id;
  if (typeof companyId !== 'string' || !companyId) return body;

  const state = await db.withWorkspace(ws, async (tx) => {
    const row = await tx.qualifiedLead.findFirst({
      where: { workspaceId: ws, leadId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { eventId: true, icpId: true, createdAt: true, snapshot: true },
    });
    if (!row) {
      const pending = await tx.eventInbox.findFirst({
        where: {
          workspaceId: ws,
          aggregateId: leadId,
          type: { in: ['LeadQualified', 'LeadQualifiedContactsRefreshed'] },
          projectionStatus: 'PENDING',
        },
        select: { id: true },
      });
      const projection: QualifiedProjectionState = {
        applied: false,
        icpId: null,
        qualifiedAt: null,
        contactRefreshRevision: null,
        lastRefreshAt: null,
        contactRefCount: 0,
        refreshPending: Boolean(pending),
        latestRunId: null,
        latestRunStartedAt: null,
      };
      return { snapshot: null as unknown, projection };
    }

    const snap = object(row.snapshot) ? row.snapshot : null;
    if (snap?.redacted === true) {
      return null;
    }
    const icpId = uuid(row.icpId) ? row.icpId : (snap && uuid(snap.icp_id) ? snap.icp_id : null);
    const contactRefreshRevision =
      snap && typeof snap.contact_refresh_revision === 'number' && Number.isSafeInteger(snap.contact_refresh_revision)
        ? snap.contact_refresh_revision
        : null;
    const contactRefCount = snap && Array.isArray(snap.contact_refs) ? snap.contact_refs.length : 0;

    const [qualifiedEvent, pendingRefresh, appliedRefresh, latestRunLink] = await Promise.all([
      tx.eventInbox.findUnique({ where: { eventId: row.eventId }, select: { occurredAt: true } }),
      tx.eventInbox.findFirst({
        where: {
          workspaceId: ws,
          type: 'LeadQualifiedContactsRefreshed',
          aggregateId: leadId,
          projectionStatus: 'PENDING',
        },
        select: { id: true },
      }),
      contactRefreshRevision !== null
        ? tx.eventInbox.findFirst({
            where: {
              workspaceId: ws,
              type: 'LeadQualifiedContactsRefreshed',
              aggregateId: leadId,
              projectionStatus: 'APPLIED',
            },
            orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
            select: { occurredAt: true },
          })
        : Promise.resolve(null),
      icpId
        ? tx.discoveryRunLink.findFirst({
            where: { workspaceId: ws, icpId },
            orderBy: [{ createdAt: 'desc' }],
            select: { runId: true, createdAt: true },
          })
        : Promise.resolve(null),
    ]);

    const projection: QualifiedProjectionState = {
      applied: true,
      icpId,
      qualifiedAt: (qualifiedEvent?.occurredAt ?? row.createdAt).toISOString(),
      contactRefreshRevision,
      lastRefreshAt: appliedRefresh?.occurredAt.toISOString() ?? null,
      contactRefCount,
      refreshPending: Boolean(pendingRefresh),
      latestRunId: latestRunLink?.runId ?? null,
      latestRunStartedAt: latestRunLink?.createdAt.toISOString() ?? null,
    };
    return { snapshot: row.snapshot as unknown, projection };
  });

  if (!state) return body;
  const { snapshot, projection } = state;

  if (!object(snapshot) || !object(snapshot.company_ref) || snapshot.company_ref.canonical_company_id !== companyId ||
      !validQualifiedDelivery(snapshot) || (!snapshot.company_channels && !snapshot.social_profiles)) {
    return { ...body, data: { ...pkg, qualifiedProjection: projection } };
  }
  const current = filterLiveCompanyContacts(rows(pkg.company_channels), rows(pkg.contact_points), rows(pkg.social_profiles));
  const suppressed = (row: Record<string, unknown>) => object(row.suppression) && row.suppression.suppressed === true;
  const live = new Map<string, Record<string, unknown>>();
  for (const c of current.company_channels) {
    if (suppressed(c) || !['VALID', 'RISKY', 'UNVERIFIED'].includes(String(c.status))) continue;
    if (c.channel === 'supplier_portal' && !isLiveSupplierPortal(c)) continue;
    const k = key(c.channel === 'form_url' ? 'form' : c.channel, c.value);
    if (k) live.set(k, c);
  }
  for (const c of current.contact_points) {
    if (suppressed(c) || c.kind !== 'contact_form' || !['VALID', 'UNVERIFIED'].includes(String(c.status))) continue;
    const k = key('form', c.url);
    if (k && !live.has(k)) live.set(k, { status: c.status, source_url: c.url });
  }
  // Legacy numeric profiles cannot authorize a company channel.
  const profiles = new Set(current.social_profiles
    .filter(p => p.platform !== 'whatsapp' && !suppressed(p))
    .map(p => key(p.platform, p.url)));
  const delivery: QualifiedDelivery = {};
  if (snapshot.company_channels) delivery.company_channels = snapshot.company_channels.flatMap(c => {
    const k = key(c.channel,c.value);
    if (!k) return [];
    const current = live.get(k);
    if (c.channel === 'supplier_portal' && current?.source_url !== c.source_url) return [];
    return current ? [{ ...c, status: current.status as typeof c.status,
      source_url: current.source_url === c.source_url ? c.source_url : null }] : [];
  });
  if (snapshot.social_profiles) delivery.social_profiles = snapshot.social_profiles.filter(p => {
    const k = key(p.platform, p.url);
    return profiles.has(k);
  });
  return { ...body, data: { ...pkg, qualifiedDelivery: delivery, qualifiedProjection: projection } };
}
