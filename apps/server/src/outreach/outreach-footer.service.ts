import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EngineHttp } from '../bff/engine-http.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { isCompletePostalAddress, renderFrEuSourceNotice } from './outreach-jurisdiction.js';

export type UsPostalAddressSource = 'manual' | 'engine_auto' | 'global_fallback' | 'missing';
export type FrSourceNoticeSource = 'manual' | 'global_fallback' | 'default';
export type TrustedEngineAddressField = 'legal_entity_address' | 'company_claim';
export type SuggestedEngineAddressField =
  | 'legal_entity_review'
  | 'company_claim_unverified'
  | 'company_summary'
  | 'incomplete_address';

export interface EnginePostalAddressInspection {
  /** 仅包含可信且完整的地址（引擎确认的确定性登记地址，或卖家已审批通过的地址类事实）。 */
  trusted: {
    address: string;
    field: TrustedEngineAddressField;
  } | null;
  /** 待复核的登记链接、未审批声明、公司简介或不完整地址，只作建议预填，不经确认绝不直接发信。 */
  suggested: {
    address: string;
    field: SuggestedEngineAddressField;
  } | null;
}

export interface OutreachFooterSettingsView {
  /** 当前生效的美国 CAN-SPAM 公司邮寄地址（工作空间手动 > 引擎可信自动提取 > 平台兜底）。 */
  usPostalAddress: string | null;
  usPostalAddressSource: UsPostalAddressSource;
  /** 工作空间已保存的地址（未手动覆盖时可能为空或缓存的可信自动提取值）。 */
  savedUsPostalAddress: string | null;
  /** 本次从引擎本空间卖家档案提取到的可信完整地址（如有）。 */
  engineAutoAddress: string | null;
  /** 引擎可信地址命中的字段来源（legal_entity_address | company_claim | null）。 */
  engineAutoField: TrustedEngineAddressField | null;
  /** 引擎中的待核建议地址（仅预填给管理员核对补全，绝不未经确认用于发信）。 */
  suggestedUsPostalAddress: string | null;
  suggestedUsPostalAddressField: SuggestedEngineAddressField | null;
  hasGlobalUsFallback: boolean;
  /** 租户自定义的法国/欧盟来源说明模板（留空表示使用默认法语+英语说明或平台兜底）。 */
  frSourceNoticeTemplate: string | null;
  frSourceNoticeSource: FrSourceNoticeSource;
  hasGlobalFrFallback: boolean;
  /** 预览：有具体出处（如 acme-industry.fr）时的最终页脚行（用于设置页示例）。 */
  frPreviewWithSource: string[];
  /** 预览：未查到具体出处时的最终页脚行（兜底「公开的企业信息来源」）。 */
  frPreviewFallback: string[];
  updatedAt: string | null;
  updatedBy: string | null;
}

export interface UpdateOutreachFooterSettingsInput {
  usPostalAddress?: string | null;
  resetUsPostalAddressToAuto?: boolean;
  frSourceNoticeTemplate?: string | null;
}

export interface ResolvedOutreachFooters {
  usPostalAddress: string | undefined;
  usPostalAddressSource: UsPostalAddressSource;
  suggestedUsPostalAddress: string | null;
  suggestedUsPostalAddressField: SuggestedEngineAddressField | null;
  frSourceNoticeTemplate: string | undefined;
  globalFrSourceNotice: string | undefined;
  provenanceByDraftId: Map<string, string | null>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INTERNAL_REF_RE = /^(?:qualify|batch|lead|contact|cp|company|evt|job|icp):/i;
const INTERNAL_HOST_RE = /(?:^localhost$|\.local$|\.internal$|\.lan$|\.test$|\.example$|^\d{1,3}(?:\.\d{1,3}){3}$)/i;
const ADDRESS_KEY_RE =
  /(?:address|postal|headquarter|registered_office|office_location|street|地址|注册地|办公地|邮寄)/i;
const LABELED_ADDRESS_RE =
  /(?:^|[\n;；|.。])\s*(?:registered\s+address|postal\s+address|office\s+address|headquarters|company\s+address|address|公司地址|邮寄地址|注册地址|办公地址|地址)\s*[:：]\s*([^\n;；|。]{6,240})/iu;
const LEADING_ADDRESS_LABEL_RE =
  /^(?:registered\s+address|postal\s+address|office\s+address|headquarters|company\s+address|address|公司地址|邮寄地址|注册地址|办公地址|地址)\s*[:：]\s*/iu;

/**
 * 公开名录与官方工商登记白名单（CNIL / GDPR 来源告知仅允许输出公开域名或下列真实公开名录名称，
 * 绝不透出 model_web_search、prospeo、apollo 等内部工具/供应商或任意自由文本）。
 */
const PUBLIC_DIRECTORY_SOURCE_WHITELIST = new Map<string, string>([
  ['wikidata', 'Wikidata'],
  ['openstreetmap', 'OpenStreetMap'],
  ['google_places', 'Google Maps'],
  ['google maps', 'Google Maps'],
  ['google maps places', 'Google Maps'],
  ['ted', 'TED'],
  ['ted notices', 'TED'],
  ['openfda', 'openFDA'],
  ['samgov', 'SAM.gov'],
  ['sam.gov', 'SAM.gov'],
  ['companies_house_registry', 'UK Companies House'],
  ['companies_house', 'UK Companies House'],
  ['uk companies house', 'UK Companies House'],
  ['uk companies house registry', 'UK Companies House'],
  ['opencorporates', 'OpenCorporates'],
  ['opencorporates registry', 'OpenCorporates'],
  ['gleif', 'GLEIF'],
  ['gleif lei registry', 'GLEIF'],
  ['vies', 'EU VIES'],
  ['eu vies', 'EU VIES'],
  ['inpi_rne', 'INPI'],
  ['inpi', 'INPI'],
  ['france inpi registry', 'INPI'],
  ['google_patents', 'Google Patents'],
  ['google patents', 'Google Patents'],
  ['kompass', 'Kompass'],
  ['europages', 'Europages'],
  ['thomasnet', 'Thomasnet'],
  ['dnb', 'Dun & Bradstreet'],
  ['dun & bradstreet', 'Dun & Bradstreet'],
  ['linkedin', 'LinkedIn'],
]);

function sanitizePostalAddress(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?|\n/g, ', ')
    .replace(/\s*,\s*/g, ', ')
    .replace(/(?:,\s*){2,}/g, ', ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^,+|,+$/g, '')
    .trim();
  if (!normalized) return null;
  return normalized.slice(0, 300);
}

function sanitizeNoticeTemplate(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\r\n?/g, '\n')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, 1500);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function normalizeHost(rawHost: string): string | null {
  const host = rawHost.trim().toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
  if (!host || !host.includes('.') || host.length > 120) return null;
  if (INTERNAL_HOST_RE.test(host)) return null;
  if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)) return null;
  return host;
}

function emailDomain(email: string): string | null {
  const at = email.lastIndexOf('@');
  if (at <= 0) return null;
  return normalizeHost(email.slice(at + 1));
}

function emailMatchesCompanyDomain(email: string, domain: string): boolean {
  const eDom = emailDomain(email);
  const cDom = normalizeHost(domain);
  if (!eDom || !cDom) return false;
  return eDom === cDom || eDom.endsWith(`.${cDom}`);
}

/**
 * 严格白名单净化可写入法国/欧盟邮件页脚的联系方式公开出处：
 * - 仅接受合法公开 URL 域名、裸公开域名或 PUBLIC_DIRECTORY_SOURCE_WHITELIST 登记的公开名录/工商库名称；
 * - 拒绝内部 UUID、系统引用、内部工具名（如 model_web_search、prospeo 等）及任意未登记自由文本。
 */
export function normalizeProvenanceSourceLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw
    .replace(/[\r\n\t\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!trimmed || trimmed.length > 500) return null;
  if (UUID_RE.test(trimmed) || INTERNAL_REF_RE.test(trimmed)) return null;
  if (trimmed.includes('@') && !/^https?:\/\//i.test(trimmed)) return null;

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return normalizeHost(parsed.hostname);
    } catch {
      return null;
    }
  }

  const whitelisted = PUBLIC_DIRECTORY_SOURCE_WHITELIST.get(trimmed.toLowerCase());
  if (whitelisted) return whitelisted;

  // 裸公开域名格式（如 www.acme-ind.fr/contact）
  if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?$/i.test(trimmed)) {
    return normalizeHost(trimmed.split('/')[0]!);
  }

  return null;
}

function extractSourceFromObject(obj: Record<string, unknown> | null): string | null {
  if (!obj) return null;
  const preferredKeys = [
    'source_name',
    'sourceName',
    'directory_name',
    'directoryName',
    'directory',
    'source_url',
    'sourceUrl',
    'page_url',
    'pageUrl',
    'origin_url',
    'originUrl',
    'evidence_url',
    'evidenceUrl',
    'url',
    'website',
    'domain',
    'provider_key',
    'providerKey',
    'source',
    'provider',
  ];
  for (const key of preferredKeys) {
    const label = normalizeProvenanceSourceLabel(obj[key]);
    if (label) return label;
  }
  return null;
}

/**
 * 从交付快照与发现来源引用中提取收件人联系方式的实际公开出处：
 * - 具名联系人（contactId / contactPointId 非空且非公司渠道）：仅采用该联系人/联系点自身记录的实际出处
 *   （或精确匹配同一邮箱的 company_channels 出处）；拿不到时返回 null 由上层输出通用说明，绝不误写为买家公司官网域名。
 * - 公司官方渠道（company_channel）：优先采用该渠道记录的 source_url；若渠道命中但未记 URL 且收件邮箱域名
 *   与买家官网域名一致，方采用买家官网域名，否则仅接受白名单内的公开名录或返回 null。
 */
export function extractContactProvenanceFromSnapshot(input: {
  recipientEmail: string;
  contactId?: string | null;
  contactPointId?: string | null;
  companyChannelRef?: string | null;
  snapshot: unknown;
  discoverySourceRefs?: unknown;
}): string | null {
  const emailLower = input.recipientEmail.trim().toLowerCase();
  const snap = asRecord(input.snapshot);
  const isNamedContact = Boolean(input.contactId || input.contactPointId) && !input.companyChannelRef;

  let matchedCompanyChannel = Boolean(input.companyChannelRef);

  if (snap) {
    // 1. 匹配 company_channels 中精确对应同一邮箱或 companyChannelRef 的渠道记录
    for (const item of asArray(snap.company_channels)) {
      const rec = asRecord(item);
      if (!rec) continue;
      const value = typeof rec.value === 'string' ? rec.value.trim().toLowerCase() : '';
      const email = typeof rec.email === 'string' ? rec.email.trim().toLowerCase() : '';
      const ref = typeof rec.ref === 'string' ? rec.ref.trim() : typeof rec.id === 'string' ? rec.id.trim() : '';
      const matched =
        (emailLower && (value === emailLower || email === emailLower)) ||
        (input.companyChannelRef && ref === input.companyChannelRef);
      if (matched) {
        matchedCompanyChannel = true;
        const label = extractSourceFromObject(rec);
        if (label) return label;
      }
    }

    // 2. 匹配具名联系人 / 联系点数组
    const contactLists = [asArray(snap.contact_refs), asArray(snap.contacts), asArray(snap.contact_points)];
    for (const list of contactLists) {
      for (const item of list) {
        const rec = asRecord(item);
        if (!rec) continue;
        const recEmail = typeof rec.email === 'string' ? rec.email.trim().toLowerCase() : '';
        const recValue = typeof rec.value === 'string' ? rec.value.trim().toLowerCase() : '';
        const recCpId = typeof rec.contact_point_id === 'string'
          ? rec.contact_point_id
          : typeof rec.contactPointId === 'string'
            ? rec.contactPointId
            : '';
        const recContactId = typeof rec.contact_id === 'string'
          ? rec.contact_id
          : typeof rec.contactId === 'string'
            ? rec.contactId
            : typeof rec.id === 'string'
              ? rec.id
              : '';
        const matched =
          (input.contactPointId && recCpId === input.contactPointId) ||
          (input.contactId && recContactId === input.contactId) ||
          (emailLower && (recEmail === emailLower || recValue === emailLower));
        if (matched) {
          const label = extractSourceFromObject(rec);
          if (label) return label;
        }
      }
    }
  }

  // 具名联系人拿不到联系人级实际出处时，直接返回 null 走通用公开信息说明，绝不回落为买家公司域名或公司级搜网来源。
  if (isNamedContact) {
    return null;
  }

  // 3. 公司官方渠道：若确认是公司官网渠道且收件邮箱域名与公司官网域名一致，允许使用公司官网域名
  if (snap && matchedCompanyChannel) {
    const companyRef = asRecord(snap.company_ref) ?? asRecord(snap.company);
    const companyDomain = extractSourceFromObject(companyRef);
    if (companyDomain && emailMatchesCompanyDomain(emailLower, companyDomain)) {
      return companyDomain;
    }
  }

  // 4. 非具名渠道：检查白名单内的公开名录/工商库发现来源（不接受内部工具名或自由文本）
  if (snap) {
    const snapDiscovery = asRecord(snap.discovery_source_ref);
    const snapDiscoveryLabel =
      extractSourceFromObject(snapDiscovery) ?? normalizeProvenanceSourceLabel(snap.discovery_source_ref);
    if (snapDiscoveryLabel) return snapDiscoveryLabel;
  }
  for (const item of asArray(input.discoverySourceRefs)) {
    const label = extractSourceFromObject(asRecord(item)) ?? normalizeProvenanceSourceLabel(item);
    if (label) return label;
  }

  return null;
}

/**
 * L-S1-F：工作空间级发信页脚服务。
 * - 美国 CAN-SPAM 公司邮寄地址：
 *   1) 仅本工作空间 onboardingCompanyId 对应的卖家档案可参与提取，绝不查 /companies?limit=1 借用其他公司；
 *   2) 仅「status=auto 且 matchMethod=deterministic 的法人登记地址」或「卖家已审批（APPROVED）的地址类事实」
 *      且通过完整地址校验时才自动用于发信；
 *   3) 待复核法人链接、未审批声明、公司简介及不完整地址只作为 suggestedUsPostalAddress 预填进补填弹窗，
 *      管理员核对补全并确认保存为 manual 后方可用于发信；
 *   4) GET 与只读预检绝不写库。
 * - 法国及欧盟/欧洲经济区来源说明：租户自定义模板 > 平台环境变量兜底 > 内置法语+英语双语说明。
 */
@Injectable()
export class OutreachFooterService {
  private readonly logger = new Logger(OutreachFooterService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly engine?: EngineHttp,
  ) {}

  private globalUsFallback(): string | null {
    const candidate = sanitizePostalAddress(this.config.OUTREACH_US_POSTAL_ADDRESS);
    return candidate && isCompletePostalAddress(candidate) ? candidate : null;
  }

  private globalFrFallback(): string | null {
    return sanitizeNoticeTemplate(this.config.OUTREACH_FR_SOURCE_NOTICE);
  }

  private canQueryEngineForTenant(tenant: OutreachTenant): boolean {
    return Boolean(this.engine && (tenant.role === 'admin' || tenant.role === 'member') && UUID_RE.test(tenant.userId));
  }

  /**
   * 仅从当前工作空间自己的卖家档案（workspace.onboardingCompanyId）检查邮寄地址（严格只读）：
   * - trusted：可直接自动用于发信的完整可信地址（auto + deterministic 法人地址，或 APPROVED 地址声明）；
   * - suggested：待核来源或不完整地址，仅作补填弹窗预填建议，绝不未经管理员确认直接用于发信。
   */
  async extractSellerPostalAddressFromEngine(
    tenant: OutreachTenant,
  ): Promise<EnginePostalAddressInspection> {
    const empty: EnginePostalAddressInspection = { trusted: null, suggested: null };
    if (!this.canQueryEngineForTenant(tenant) || !this.engine) return empty;

    let companyId: string | null = null;
    try {
      const ws = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        tx.workspace.findUnique({
          where: { id: tenant.workspaceId },
          select: { onboardingCompanyId: true },
        }),
      );
      companyId = ws?.onboardingCompanyId ?? null;
    } catch {
      return empty;
    }

    // 严格只读本工作空间自己的卖家档案，绝不回落到 /companies?limit=1。
    if (!companyId || !UUID_RE.test(companyId)) return empty;

    const callGet = async (path: string): Promise<unknown | null> => {
      try {
        const res = await this.engine!.call(tenant, 'GET', path, { timeoutMs: 5_000 });
        if (res.status !== 200) return null;
        return res.body;
      } catch {
        return null;
      }
    };

    let suggested: EnginePostalAddressInspection['suggested'] = null;
    const recordSuggestion = (address: string, field: SuggestedEngineAddressField) => {
      if (!suggested) {
        suggested = { address, field };
      }
    };

    // 1. 法人实体链接（GET /api/v1/companies/{companyId}/legal-links）
    //    仅 status === 'auto' && matchMethod === 'deterministic' 且地址完整才可信自动使用；
    //    review / probabilistic / 地址不完整只作建议。
    const legalBody = asRecord(await callGet(`/companies/${companyId}/legal-links`));
    const links = asArray(legalBody?.data ?? legalBody?.items)
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item && String(item.status ?? '').toLowerCase() !== 'rejected'))
      .sort((a, b) => Number(b.confidence ?? 0) - Number(a.confidence ?? 0));
    for (const link of links) {
      const entity = asRecord(link.legalEntity ?? link.legal_entity);
      const addr = sanitizePostalAddress(
        typeof entity?.address === 'string' ? entity.address : undefined,
      );
      if (!addr) continue;
      const status = String(link.status ?? '').toLowerCase();
      const matchMethod = String(link.matchMethod ?? link.match_method ?? '').toLowerCase();
      const isTrustedLink = status === 'auto' && matchMethod === 'deterministic';
      if (isTrustedLink && isCompletePostalAddress(addr)) {
        return {
          trusted: { address: addr, field: 'legal_entity_address' },
          suggested: null,
        };
      }
      recordSuggestion(
        addr,
        isTrustedLink ? 'incomplete_address' : 'legal_entity_review',
      );
    }

    // 2. 卖家公司声明（GET /api/v1/companies/{companyId}/claims）
    //    匹配 factKey / type / category / field 等地址键；仅 status === 'APPROVED' 且地址完整才可信自动使用；
    //    其余未审批状态（NEEDS_REVIEW / EXTRACTED / INGESTED）或不完整地址只作建议。
    const claimsBody = asRecord(await callGet(`/companies/${companyId}/claims`));
    for (const item of asArray(claimsBody?.data ?? claimsBody?.items)) {
      const rec = asRecord(item);
      if (!rec) continue;
      const status = typeof rec.status === 'string' ? rec.status.toUpperCase() : '';
      if (status === 'REVOKED' || status === 'REJECTED' || status === 'EXPIRED') continue;
      const keyHints = [rec.factKey, rec.fact_key, rec.category, rec.field, rec.key, rec.predicate, rec.title, rec.type]
        .filter((v): v is string => typeof v === 'string')
        .join(' ');
      if (!ADDRESS_KEY_RE.test(keyHints)) continue;
      for (const valueKey of ['value', 'statement', 'text', 'object', 'content']) {
        const rawVal = typeof rec[valueKey] === 'string' ? (rec[valueKey] as string) : undefined;
        if (!rawVal) continue;
        const stripped = rawVal.replace(LEADING_ADDRESS_LABEL_RE, '');
        const candidate = sanitizePostalAddress(stripped);
        if (!candidate || candidate.length < 6) continue;
        if (status === 'APPROVED' && isCompletePostalAddress(candidate)) {
          return {
            trusted: { address: candidate, field: 'company_claim' },
            suggested: null,
          };
        }
        recordSuggestion(
          candidate,
          status === 'APPROVED' ? 'incomplete_address' : 'company_claim_unverified',
        );
        break;
      }
    }

    // 3. 公司档案简介（GET /api/v1/companies/{companyId}）：summary 中的地址行一律只作建议，绝不自动用于发信。
    if (!suggested) {
      const companyBody = asRecord(await callGet(`/companies/${companyId}`));
      const company = asRecord(companyBody?.data) ?? companyBody;
      const summary = typeof company?.summary === 'string' ? company.summary : '';
      if (summary) {
        const match = LABELED_ADDRESS_RE.exec(summary);
        const candidate = sanitizePostalAddress(match?.[1]);
        if (candidate && candidate.length >= 6) {
          recordSuggestion(candidate, 'company_summary');
        }
      }
    }

    return { trusted: null, suggested };
  }

  private async loadConfigRow(workspaceId: string) {
    return this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.outreachWorkspaceFooterConfig.findUnique({
        where: { workspaceId },
      }),
    );
  }

  private buildSettingsView(input: {
    row: {
      usPostalAddress: string | null;
      usPostalAddressSource: string | null;
      frSourceNoticeTemplate: string | null;
      updatedAt: Date;
      updatedBy: string | null;
    } | null;
    engineInspection: EnginePostalAddressInspection;
  }): OutreachFooterSettingsView {
    const globalUs = this.globalUsFallback();
    const globalFr = this.globalFrFallback();
    const rawSavedUs = sanitizePostalAddress(input.row?.usPostalAddress);
    const savedUs = rawSavedUs && isCompletePostalAddress(rawSavedUs) ? rawSavedUs : null;
    const savedUsSource = input.row?.usPostalAddressSource ?? null;
    const trusted = input.engineInspection.trusted;
    const suggested = input.engineInspection.suggested;

    let effectiveUs: string | null = null;
    let effectiveUsSource: UsPostalAddressSource = 'missing';
    if (savedUs && savedUsSource === 'manual') {
      effectiveUs = savedUs;
      effectiveUsSource = 'manual';
    } else if (savedUs && savedUsSource === 'engine_auto') {
      effectiveUs = savedUs;
      effectiveUsSource = 'engine_auto';
    } else if (savedUs) {
      effectiveUs = savedUs;
      effectiveUsSource = 'manual';
    } else if (savedUsSource !== 'manual' && trusted?.address) {
      effectiveUs = trusted.address;
      effectiveUsSource = 'engine_auto';
    } else if (globalUs) {
      effectiveUs = globalUs;
      effectiveUsSource = 'global_fallback';
    }

    const customFr = sanitizeNoticeTemplate(input.row?.frSourceNoticeTemplate);
    const frSourceNoticeSource: FrSourceNoticeSource = customFr
      ? 'manual'
      : globalFr
        ? 'global_fallback'
        : 'default';

    return {
      usPostalAddress: effectiveUs,
      usPostalAddressSource: effectiveUsSource,
      savedUsPostalAddress: savedUs,
      engineAutoAddress: trusted?.address ?? (savedUsSource === 'engine_auto' ? savedUs : null),
      engineAutoField: trusted?.field ?? null,
      suggestedUsPostalAddress: effectiveUs ? null : (suggested?.address ?? null),
      suggestedUsPostalAddressField: effectiveUs ? null : (suggested?.field ?? null),
      hasGlobalUsFallback: Boolean(globalUs),
      frSourceNoticeTemplate: customFr,
      frSourceNoticeSource,
      hasGlobalFrFallback: Boolean(globalFr),
      frPreviewWithSource: renderFrEuSourceNotice({
        customTemplate: customFr,
        globalFallback: globalFr,
        provenanceSource: 'acme-industry.fr',
      }),
      frPreviewFallback: renderFrEuSourceNotice({
        customTemplate: customFr,
        globalFallback: globalFr,
        provenanceSource: null,
      }),
      updatedAt: input.row?.updatedAt ? input.row.updatedAt.toISOString() : null,
      updatedBy: input.row?.updatedBy ?? null,
    };
  }

  /**
   * 严格只读读取页脚设置（绝不执行写库操作）。
   */
  async getSettings(tenant: OutreachTenant): Promise<OutreachFooterSettingsView> {
    const row = await this.loadConfigRow(tenant.workspaceId);
    const savedValid = Boolean(
      row?.usPostalAddress && isCompletePostalAddress(sanitizePostalAddress(row.usPostalAddress)),
    );
    let engineInspection: EnginePostalAddressInspection = { trusted: null, suggested: null };

    // 仅当尚无有效手动地址时，只读查询引擎卖家档案以展示可信自动地址或待确认建议地址。
    const shouldInspectEngine = !savedValid || row?.usPostalAddressSource !== 'manual';
    if (shouldInspectEngine) {
      engineInspection = await this.extractSellerPostalAddressFromEngine(tenant);
    }

    return this.buildSettingsView({ row, engineInspection });
  }

  async updateSettings(
    tenant: OutreachTenant,
    input: UpdateOutreachFooterSettingsInput,
  ): Promise<OutreachFooterSettingsView> {
    const existing = await this.loadConfigRow(tenant.workspaceId);
    let nextUsAddress = existing?.usPostalAddress ?? null;
    let nextUsSource = existing?.usPostalAddressSource ?? null;
    let engineInspection: EnginePostalAddressInspection = { trusted: null, suggested: null };

    if (input.resetUsPostalAddressToAuto === true) {
      engineInspection = await this.extractSellerPostalAddressFromEngine(tenant);
      nextUsAddress = engineInspection.trusted?.address ?? null;
      nextUsSource = engineInspection.trusted?.address ? 'engine_auto' : null;
    } else if (input.usPostalAddress !== undefined) {
      if (input.usPostalAddress === null || input.usPostalAddress.trim() === '') {
        nextUsAddress = null;
        nextUsSource = 'manual';
      } else {
        const cleaned = sanitizePostalAddress(input.usPostalAddress);
        if (!cleaned || !isCompletePostalAddress(cleaned)) {
          throw new BadRequestException({
            error: {
              code: 'VALIDATION_ERROR',
              message:
                '公司邮寄地址不完整，请填写包含街道门牌、城市、州或地区、邮编与国家的完整邮寄地址（仅填写城市名无法通过美国 CAN-SPAM 合规校验）',
            },
          });
        }
        nextUsAddress = cleaned;
        nextUsSource = 'manual';
      }
    }

    let nextFrTemplate = existing?.frSourceNoticeTemplate ?? null;
    if (input.frSourceNoticeTemplate !== undefined) {
      nextFrTemplate = sanitizeNoticeTemplate(input.frSourceNoticeTemplate);
    }

    const updated = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.outreachWorkspaceFooterConfig.upsert({
        where: { workspaceId: tenant.workspaceId },
        create: {
          workspaceId: tenant.workspaceId,
          usPostalAddress: nextUsAddress,
          usPostalAddressSource: nextUsSource,
          frSourceNoticeTemplate: nextFrTemplate,
          updatedBy: tenant.userId,
        },
        update: {
          usPostalAddress: nextUsAddress,
          usPostalAddressSource: nextUsSource,
          frSourceNoticeTemplate: nextFrTemplate,
          updatedBy: tenant.userId,
        },
      }),
    );

    await this.audit.record({
      realm: 'tenant',
      actorId: tenant.userId,
      workspaceId: tenant.workspaceId,
      action: 'outreach.footer_settings.updated',
      target: tenant.workspaceId,
      detail: {
        usPostalAddressConfigured: Boolean(updated.usPostalAddress),
        usPostalAddressSource: updated.usPostalAddressSource ?? 'none',
        frSourceNoticeCustomized: Boolean(updated.frSourceNoticeTemplate),
        resetToAuto: input.resetUsPostalAddressToAuto === true,
      },
    });

    return this.buildSettingsView({ row: updated, engineInspection });
  }

  /**
   * 为预检或发送执行器批量解析工作空间页脚与每封草稿对应的联系方式公开出处（严格只读，不写库）。
   */
  async resolveForDrafts(
    tenant: OutreachTenant,
    drafts: ReadonlyArray<{ id: string; recipientEmail: string; countryCode: string | null }>,
    options: { includeUsEngineLookup?: boolean } = {},
  ): Promise<ResolvedOutreachFooters> {
    const row = await this.loadConfigRow(tenant.workspaceId);
    const rawSavedUs = sanitizePostalAddress(row?.usPostalAddress);
    const savedUs = rawSavedUs && isCompletePostalAddress(rawSavedUs) ? rawSavedUs : null;
    const savedUsSource = row?.usPostalAddressSource ?? null;

    const hasUsDraft =
      options.includeUsEngineLookup === true ||
      drafts.some((draft) => (draft.countryCode ?? '').trim().toUpperCase() === 'US');

    let engineInspection: EnginePostalAddressInspection = { trusted: null, suggested: null };
    if (hasUsDraft && !savedUs) {
      engineInspection = await this.extractSellerPostalAddressFromEngine(tenant);
    }

    const globalUs = this.globalUsFallback();
    const globalFr = this.globalFrFallback();

    let usPostalAddress: string | undefined;
    let usPostalAddressSource: UsPostalAddressSource = 'missing';
    if (savedUs) {
      usPostalAddress = savedUs;
      usPostalAddressSource = savedUsSource === 'engine_auto' ? 'engine_auto' : 'manual';
    } else if (savedUsSource !== 'manual' && engineInspection.trusted?.address) {
      usPostalAddress = engineInspection.trusted.address;
      usPostalAddressSource = 'engine_auto';
    } else if (globalUs) {
      usPostalAddress = globalUs;
      usPostalAddressSource = 'global_fallback';
    }

    const suggestedUsPostalAddress = usPostalAddress ? null : (engineInspection.suggested?.address ?? null);
    const suggestedUsPostalAddressField = usPostalAddress ? null : (engineInspection.suggested?.field ?? null);
    const frSourceNoticeTemplate = sanitizeNoticeTemplate(row?.frSourceNoticeTemplate) ?? undefined;

    const provenanceByDraftId = new Map<string, string | null>();
    const draftIds = drafts.map((d) => d.id);
    if (draftIds.length > 0) {
      const draftById = new Map(drafts.map((d) => [d.id, d]));
      const touches = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
        tx.followupTouch.findMany({
          where: { workspaceId: tenant.workspaceId, draftId: { in: draftIds } },
          select: {
            draftId: true,
            contactId: true,
            contactPointId: true,
            companyChannelRef: true,
            delivery: {
              select: {
                discoverySourceRefs: true,
                qualifiedLead: { select: { snapshot: true } },
              },
            },
          },
        }),
      );
      for (const touch of touches) {
        const draft = draftById.get(touch.draftId);
        if (!draft) continue;
        const source = extractContactProvenanceFromSnapshot({
          recipientEmail: draft.recipientEmail,
          contactId: touch.contactId,
          contactPointId: touch.contactPointId,
          companyChannelRef: touch.companyChannelRef,
          snapshot: touch.delivery?.qualifiedLead?.snapshot,
          discoverySourceRefs: touch.delivery?.discoverySourceRefs,
        });
        provenanceByDraftId.set(touch.draftId, source);
      }
    }

    return {
      usPostalAddress,
      usPostalAddressSource,
      suggestedUsPostalAddress,
      suggestedUsPostalAddressField,
      frSourceNoticeTemplate,
      globalFrSourceNotice: globalFr ?? undefined,
      provenanceByDraftId,
    };
  }
}
