import { followupRecord, followupUuid } from '../followup/delivery-projection.js';
import { validDiscoverySource } from '../followup/discovery-source-ref.js';

export type DiscoverySourceLabel = {
  zh: string;
  en: string;
};

export type DeliveryDiscoverySourceView =
  | {
      status: 'recorded';
      scope: 'scoring_run_first';
      label: DiscoverySourceLabel;
      knownProvider: boolean;
    }
  | {
      status: 'missing';
      reason: 'not_recorded_at_delivery' | 'unverified';
    };

export const DELIVERY_DISCOVERY_SELECT = {
  workspaceId: true,
  leadId: true,
  icpId: true,
  qualificationEventId: true,
  snapshotVersion: true,
  candidateBatchRef: true,
  discoverySourceRefs: true,
  engagement: { select: { buyerCompanyId: true, sellerCompanyId: true } },
  qualifiedLead: { select: { workspaceId: true, leadId: true, icpId: true, eventId: true, snapshot: true } },
} as const;

export type DeliveryDiscoveryRow = {
  workspaceId: string;
  leadId: string;
  icpId: string;
  qualificationEventId: string;
  snapshotVersion: number;
  candidateBatchRef: string | null;
  discoverySourceRefs: unknown;
  engagement: { buyerCompanyId: string; sellerCompanyId: string | null };
  qualifiedLead: {
    workspaceId: string;
    leadId: string;
    icpId: string | null;
    eventId: string;
    snapshot: unknown;
  };
};

// Keep labels aligned with gainos.runs.traceSource. Using Map avoids Object.prototype lookups
// for adversarial keys such as "constructor" or "toString".
const DISCOVERY_SOURCE_LABELS = new Map<string, DiscoverySourceLabel>([
  ['wikidata', { zh: '维基数据', en: 'Wikidata' }],
  ['openstreetmap', { zh: 'OpenStreetMap 地图', en: 'OpenStreetMap' }],
  ['google_places', { zh: 'Google 地图商家', en: 'Google Maps Places' }],
  ['ted', { zh: 'TED 招标公告', en: 'TED notices' }],
  ['openfda', { zh: 'openFDA 医疗数据', en: 'openFDA' }],
  ['public_web', { zh: '公开网络搜索', en: 'Public web search' }],
  ['model_web_search', { zh: 'AI 实时搜网', en: 'AI live web search' }],
  ['directory', { zh: '行业名录', en: 'Trade directories' }],
  ['trade_fair', { zh: '展会名录', en: 'Trade fairs' }],
  ['channel_catalog', { zh: '本地展会与渠道库', en: 'Local trade fair & channel catalog' }],
  ['manufacturer_network', { zh: '制造商与渠道网络', en: 'Manufacturer & dealer network' }],
  ['samgov', { zh: 'SAM.gov 联邦机会', en: 'SAM.gov opportunities' }],
  ['companies_house_registry', { zh: '英国工商注册', en: 'UK Companies House registry' }],
  ['companies_house', { zh: '英国企业董事库', en: 'UK Companies House officers' }],
  ['opencorporates', { zh: 'OpenCorporates 工商库', en: 'OpenCorporates registry' }],
  ['registry_frame', { zh: '官方工商名录库', en: 'Official registry frame' }],
  ['gleif', { zh: 'GLEIF 法人识别库', en: 'GLEIF LEI registry' }],
  ['vies', { zh: '欧盟 VIES 税号核验', en: 'EU VIES VAT verification' }],
  ['inpi_rne', { zh: '法国 INPI 工商库', en: 'France INPI registry' }],
  ['google_patents', { zh: 'Google 专利发明人', en: 'Google Patents inventors' }],
  ['decision_maker', { zh: '决策人商业搜人', en: 'Decision-maker search' }],
  ['social_presence', { zh: '企业社媒与领英', en: 'Social & LinkedIn presence' }],
  ['company_contact', { zh: '官网联系信息', en: 'Website contacts' }],
  ['website_profile', { zh: '官网业务画像', en: 'Website profile' }],
  ['digital_footprint', { zh: '数字足迹核验', en: 'Digital footprint' }],
  ['structured_harvest', { zh: '结构化名录抓取', en: 'Structured directory harvest' }],
  ['web_watch', { zh: '网页变更监控', en: 'Web change monitor' }],
  ['prospeo', { zh: 'Prospeo 商业联系人', en: 'Prospeo contacts' }],
  ['apollo', { zh: 'Apollo 商业联系人', en: 'Apollo contacts' }],
  ['hunter', { zh: 'Hunter 邮箱检索', en: 'Hunter email finder' }],
  ['findymail', { zh: 'Findymail 邮箱检索', en: 'Findymail email finder' }],
  ['pdl', { zh: 'PDL 商业档案', en: 'People Data Labs' }],
  ['emailable', { zh: 'Emailable 邮箱验真', en: 'Emailable verification' }],
  ['smtp_self', { zh: 'SMTP 邮箱验真', en: 'SMTP verification' }],
  ['zerobounce', { zh: 'ZeroBounce 邮箱验真', en: 'ZeroBounce verification' }],
  ['millionverifier', { zh: 'MillionVerifier 邮箱验真', en: 'MillionVerifier verification' }],
  ['truelist', { zh: 'Truelist 邮箱验真', en: 'Truelist verification' }],
]);

const OTHER_DISCOVERY_SOURCE_LABEL: DiscoverySourceLabel = {
  zh: '其它已核对发现来源',
  en: 'Other verified discovery source',
};

const BATCH_REF_PATTERN = /^qualify:[\w:-]{1,140}$/;

function accessibleSnapshot(
  workspaceId: string,
  sellerCompanyId: string | null,
  row: DeliveryDiscoveryRow,
): Record<string, unknown> | null {
  const expectedWorkspace = followupUuid(workspaceId);
  if (
    !expectedWorkspace ||
    followupUuid(row.workspaceId) !== expectedWorkspace ||
    followupUuid(row.qualifiedLead.workspaceId) !== expectedWorkspace
  ) {
    return null;
  }
  if (row.engagement.sellerCompanyId !== null && row.engagement.sellerCompanyId !== sellerCompanyId) {
    return null;
  }
  const snapshot = followupRecord(row.qualifiedLead.snapshot);
  if (!snapshot || snapshot.redacted === true) return null;
  if (followupUuid(snapshot.workspace_id) !== expectedWorkspace) return null;
  return snapshot;
}

function classifyDiscoverySource(
  row: DeliveryDiscoveryRow,
  snapshot: Record<string, unknown>,
  expectedEventId?: string,
): DeliveryDiscoverySourceView {
  const snapshotLeadId = followupUuid(snapshot.lead_id);
  const snapshotIcpId = followupUuid(snapshot.icp_id);
  const rowLeadId = followupUuid(row.leadId);
  const qualifiedLeadId = followupUuid(row.qualifiedLead.leadId);
  const rowIcpId = followupUuid(row.icpId);
  const qualifiedIcpId = row.qualifiedLead.icpId === null ? snapshotIcpId : followupUuid(row.qualifiedLead.icpId);
  const snapshotBuyerId = followupUuid(followupRecord(snapshot.company_ref)?.canonical_company_id);
  const rowBuyerId = followupUuid(row.engagement.buyerCompanyId);
  const snapshotVersion = snapshot.snapshot_version;

  if (
    !snapshotLeadId ||
    !snapshotIcpId ||
    !rowLeadId ||
    !qualifiedLeadId ||
    !rowIcpId ||
    !qualifiedIcpId ||
    !snapshotBuyerId ||
    !rowBuyerId ||
    snapshotLeadId !== rowLeadId ||
    qualifiedLeadId !== rowLeadId ||
    snapshotIcpId !== rowIcpId ||
    qualifiedIcpId !== rowIcpId ||
    snapshotBuyerId !== rowBuyerId ||
    row.qualificationEventId !== row.qualifiedLead.eventId ||
    (expectedEventId !== undefined && row.qualificationEventId !== expectedEventId) ||
    (snapshotVersion !== 1 && snapshotVersion !== 2) ||
    row.snapshotVersion !== snapshotVersion
  ) {
    return { status: 'missing', reason: 'unverified' };
  }

  const snapshotBatchRef =
    typeof snapshot.candidate_batch_ref === 'string' && BATCH_REF_PATTERN.test(snapshot.candidate_batch_ref)
      ? snapshot.candidate_batch_ref
      : null;
  if (row.candidateBatchRef !== snapshotBatchRef) {
    return { status: 'missing', reason: 'unverified' };
  }

  const stored = row.discoverySourceRefs;
  const snapRef = snapshot.discovery_source_ref;

  if (Array.isArray(stored) && stored.length === 0 && snapRef === undefined) {
    return { status: 'missing', reason: 'not_recorded_at_delivery' };
  }

  if (
    snapshotVersion === 2 &&
    snapshotBatchRef !== null &&
    Array.isArray(stored) &&
    stored.length === 1 &&
    validDiscoverySource(stored[0], snapshotBatchRef) &&
    validDiscoverySource(snapRef, snapshotBatchRef) &&
    stored[0].run_id === snapRef.run_id &&
    stored[0].provider_key === snapRef.provider_key &&
    stored[0].query_ordinal === snapRef.query_ordinal &&
    stored[0].record_index === snapRef.record_index
  ) {
    const known = DISCOVERY_SOURCE_LABELS.get(stored[0].provider_key.toLowerCase());
    return {
      status: 'recorded',
      scope: 'scoring_run_first',
      label: known ? { ...known } : { ...OTHER_DISCOVERY_SOURCE_LABEL },
      knownProvider: Boolean(known),
    };
  }

  return { status: 'missing', reason: 'unverified' };
}

export function inspectDeliveryForPurchase(
  workspaceId: string,
  sellerCompanyId: string | null,
  row: DeliveryDiscoveryRow,
): { companyName: string | null; discoverySource: DeliveryDiscoverySourceView } | null {
  const snapshot = accessibleSnapshot(workspaceId, sellerCompanyId, row);
  if (!snapshot) return null;
  const companyRef = followupRecord(snapshot.company_ref);
  return {
    companyName: typeof companyRef?.name === 'string' ? companyRef.name : null,
    discoverySource: classifyDiscoverySource(row, snapshot),
  };
}

export function resolveDeliveryDiscoverySource(
  workspaceId: string,
  sellerCompanyId: string | null,
  row: DeliveryDiscoveryRow | null,
  expectedEventId?: string,
): DeliveryDiscoverySourceView {
  if (!row) return { status: 'missing', reason: 'unverified' };
  const snapshot = accessibleSnapshot(workspaceId, sellerCompanyId, row);
  if (!snapshot) return { status: 'missing', reason: 'unverified' };
  return classifyDiscoverySource(row, snapshot, expectedEventId);
}
