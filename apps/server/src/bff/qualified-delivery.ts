import { validQualifiedDelivery, type QualifiedDelivery } from '@gain-saas/shared';
import type { PrismaService } from '../shared/prisma.service.js';

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const rows = (v: unknown) => Array.isArray(v) ? v.filter(object) : [];
const urlKey = (v: string) => v.replace(/\/$/u, '');
const key = (kind: unknown, value: unknown) => {
  if (typeof value !== 'string') return '';
  if (kind === 'phone') return 'phone:' + value.replace(/[\s()/-]/gu, '').replace(/^00/u, '+');
  if (kind === 'email') return 'email:' + value.toLowerCase();
  return String(kind) + ':' + urlKey(value);
};

/** Return only delivered values still present in the successful live package. A prior snapshot
 * cannot reintroduce a channel removed by a DNC, screening decision or subsequent correction. */
export async function withQualifiedDelivery(db: PrismaService, ws: string, leadId: string, body: unknown) {
  if (!object(body) || !object(body.data)) return body;
  const pkg = body.data;
  if (pkg.lead_id !== leadId || !['QUALIFIED','CONTACTED','CONVERTED'].includes(String(pkg.status)) ||
      !object(pkg.company) || !object(pkg.sanctions) ||
      !['clear','cleared_false_positive','not_screened'].includes(String(pkg.sanctions.status))) return body;
  const companyId = pkg.company.canonical_company_id;
  if (typeof companyId !== 'string' || !companyId) return body;
  const row = await db.withWorkspace(ws, tx => tx.qualifiedLead.findFirst({
    where: { workspaceId: ws, leadId }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { snapshot: true },
  }));
  const snapshot: unknown = row?.snapshot;
  if (!object(snapshot) || !object(snapshot.company_ref) || snapshot.company_ref.canonical_company_id !== companyId ||
      !validQualifiedDelivery(snapshot) || (!snapshot.company_channels && !snapshot.social_profiles)) return body;
  const live = new Map<string, Record<string, unknown>>();
  for (const c of rows(pkg.company_channels)) {
    if (['VALID','RISKY','UNVERIFIED'].includes(String(c.status))) live.set(key(c.channel === 'form_url' ? 'form' : c.channel,c.value),c);
  }
  for (const c of rows(pkg.contact_points)) {
    const formKey = key('form', c.url);
    if (c.kind === 'contact_form' && !live.has(formKey) && ['VALID','UNVERIFIED'].includes(String(c.status))) {
      live.set(formKey, { status: c.status, source_url: c.url });
    }
  }
  const profiles = new Set(rows(pkg.social_profiles).map(p => key(p.platform,p.url)));
  const delivery: QualifiedDelivery = {};
  if (snapshot.company_channels) delivery.company_channels = snapshot.company_channels.flatMap(c => {
    const k = key(c.channel,c.value);
    const current = live.get(k);
    if (c.channel === 'whatsapp' && profiles.has(k)) return [{ ...c, source_url: null }];
    return current ? [{ ...c, status: current.status as typeof c.status,
      source_url: current.source_url === c.source_url ? c.source_url : null }] : [];
  });
  if (snapshot.social_profiles) delivery.social_profiles = snapshot.social_profiles.filter(p => profiles.has(key(p.platform,p.url)));
  return { ...body, data: { ...pkg, qualifiedDelivery: delivery } };
}
