import { BadRequestException, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { EngineHttp } from '../bff/engine-http.js';
import type { AppConfig } from '../config/configuration.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { renderFrEuSourceNotice } from './outreach-jurisdiction.js';

export type UsPostalAddressSource = 'manual' | 'engine_auto' | 'global_fallback' | 'missing';
export type FrSourceNoticeSource = 'manual' | 'global_fallback' | 'default';

export interface OutreachFooterSettingsView {
  /** 当前生效的美国 CAN-SPAM 公司邮寄地址（工作空间手动 > 引擎建档自动提取 > 平台兜底）。 */
  usPostalAddress: string | null;
  usPostalAddressSource: UsPostalAddressSource;
  /** 工作空间已保存的地址（未手动覆盖时可能为空或缓存的自动提取值）。 */
  savedUsPostalAddress: string | null;
  /** 本次从引擎卖家公司档案提取到的地址（如有）。 */
  engineAutoAddress: string | null;
  /** 引擎中实际命中的字段来源（legal_entity_address | company_claim | company_summary | null）。 */
  engineAutoField: 'legal_entity_address' | 'company_claim' | 'company_summary' | null;
  hasGlobalUsFallback: boolean;
  /** 租户自定义的法国/欧盟来源说明模板（留空表示使用默认法语+英语说明或平台兜底）。 */
  frSourceNoticeTemplate: string | null;
  frSourceNoticeSource: FrSourceNoticeSource;
  hasGlobalFrFallback: boolean;
  /** 预览：有具体出处（如 acme-industry.fr）时的最终页脚行。 */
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
  frSourceNoticeTemplate: string | undefined;
  globalFrSourceNotice: string | undefined;
  provenanceByDraftId: Map<string, string | null>;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INTERNAL_REF_RE = /^(?:qualify|batch|lead|contact|cp|company|evt|job|icp):/i;
const ADDRESS_KEY_RE = /(?:address|postal|headquarter|registered_office|office_location|street|地址|注册地|办公地|邮寄)/i;
const LABELED_ADDRESS_RE =
  /(?:^|[\n;；|.。])\s*(?:registered\s+address|postal\s+address|office\s+address|headquarters|company\s+address|address|公司地址|邮寄地址|注册地址|办公地址|地址)\s*[:：]\s*([^\n;；|。]{6,240})/iu;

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

/**
 * 将 URL / 域名 / 公开名录名称净化为可安全写入邮件页脚的出处文案：
 * - URL 提取不含路径参数与凭据的干净域名（去掉前缀 www.）；
 * - 过滤内部 UUID、邮箱地址与系统内部引用前缀（如 qualify:...）。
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
      const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
      if (!host || !host.includes('.')) return null;
      return host.slice(0, 120);
    } catch {
      return null;
    }
  }
  // 裸域名格式（如 www.acme-ind.fr/contact）
  if (/^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:\/[^\s]*)?$/i.test(trimmed)) {
    const host = trimmed.split('/')[0]!.toLowerCase().replace(/^www\./, '');
    return host.slice(0, 120);
  }
  return trimmed.slice(0, 120);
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
 * 从交付快照与发现来源引用中提取收件人联系方式的实际公开出处（官网域名或公开名录名称）。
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

  if (snap) {
    // 1. 优先匹配 company_channels 中对应的渠道/邮箱记录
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

    // 3. 快照级发现来源
    const snapDiscovery = asRecord(snap.discovery_source_ref);
    const snapDiscoveryLabel = extractSourceFromObject(snapDiscovery) ?? normalizeProvenanceSourceLabel(snap.discovery_source_ref);
    if (snapDiscoveryLabel) return snapDiscoveryLabel;
  }

  // 4. 交付投影中的 discoverySourceRefs
  for (const item of asArray(input.discoverySourceRefs)) {
    const label = extractSourceFromObject(asRecord(item)) ?? normalizeProvenanceSourceLabel(item);
    if (label) return label;
  }

  // 5. 买家公司官网域名兜底
  if (snap) {
    const companyRef = asRecord(snap.company_ref) ?? asRecord(snap.company);
    const companyLabel = extractSourceFromObject(companyRef);
    if (companyLabel) return companyLabel;
  }

  return null;
}

/**
 * L-S1-F：工作空间级发信页脚服务。
 * - 美国 CAN-SPAM 公司邮寄地址：租户手动配置 > 引擎卖家建档自动提取（工商法人实体地址 / 声明 / 公司简介）> 平台环境变量兜底；
 * - 法国及欧盟/欧洲经济区来源说明：租户自定义模板 > 平台环境变量兜底 > 内置法语+英语双语说明，自动填入联系方式出处或「公开的企业信息来源」。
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
    return sanitizePostalAddress(this.config.OUTREACH_US_POSTAL_ADDRESS);
  }

  private globalFrFallback(): string | null {
    return sanitizeNoticeTemplate(this.config.OUTREACH_FR_SOURCE_NOTICE);
  }

  private canQueryEngineForTenant(tenant: OutreachTenant): boolean {
    return Boolean(this.engine && (tenant.role === 'admin' || tenant.role === 'member') && UUID_RE.test(tenant.userId));
  }

  /**
   * 尝试从引擎卖家公司档案提取邮寄地址（只读，失败时返回 null 不影响发信流程）。
   * 已核对引擎 OpenAPI 端点：
   * 1) GET /api/v1/companies/{companyId}/legal-links -> legalEntity.address（工商法人实体登记地址）
   * 2) GET /api/v1/companies/{companyId}/claims -> 地址类有效声明
   * 3) GET /api/v1/companies/{companyId} -> summary 中带明确地址标签的行
   */
  async extractSellerPostalAddressFromEngine(
    tenant: OutreachTenant,
  ): Promise<{
    address: string;
    field: 'legal_entity_address' | 'company_claim' | 'company_summary';
  } | null> {
    if (!this.canQueryEngineForTenant(tenant) || !this.engine) return null;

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
      return null;
    }

    const callGet = async (path: string): Promise<unknown | null> => {
      try {
        const res = await this.engine!.call(tenant, 'GET', path, { timeoutMs: 5_000 });
        if (res.status !== 200) return null;
        return res.body;
      } catch {
        return null;
      }
    };

    if (!companyId) {
      const listBody = asRecord(await callGet('/companies?limit=1'));
      const first = asArray(listBody?.data ?? listBody?.items)[0];
      const firstId = asRecord(first)?.id;
      if (typeof firstId === 'string' && UUID_RE.test(firstId)) {
        companyId = firstId;
      }
    }
    if (!companyId) return null;

    // 1. 法人实体链接（工商登记地址，按置信度倒序，排除已拒绝链接）
    const legalBody = asRecord(await callGet(`/companies/${companyId}/legal-links`));
    const links = asArray(legalBody?.data ?? legalBody?.items)
      .map((item) => asRecord(item))
      .filter((item): item is Record<string, unknown> => Boolean(item && item.status !== 'rejected'))
      .sort((a, b) => Number(b.confidence ?? 0) - Number(a.confidence ?? 0));
    for (const link of links) {
      const entity = asRecord(link.legalEntity ?? link.legal_entity);
      const addr = sanitizePostalAddress(
        typeof entity?.address === 'string' ? entity.address : undefined,
      );
      if (addr) {
        return { address: addr, field: 'legal_entity_address' };
      }
    }

    // 2. 卖家公司声明（claims）中的地址类声明
    const claimsBody = asRecord(await callGet(`/companies/${companyId}/claims`));
    for (const item of asArray(claimsBody?.data ?? claimsBody?.items)) {
      const rec = asRecord(item);
      if (!rec) continue;
      const status = typeof rec.status === 'string' ? rec.status.toUpperCase() : '';
      if (status === 'REVOKED' || status === 'REJECTED') continue;
      const keyHints = [rec.category, rec.field, rec.key, rec.predicate, rec.title, rec.type]
        .filter((v): v is string => typeof v === 'string')
        .join(' ');
      if (!ADDRESS_KEY_RE.test(keyHints)) continue;
      for (const valueKey of ['value', 'text', 'statement', 'object', 'content']) {
        const candidate = sanitizePostalAddress(
          typeof rec[valueKey] === 'string' ? (rec[valueKey] as string) : undefined,
        );
        if (candidate && candidate.length >= 6) {
          return { address: candidate, field: 'company_claim' };
        }
      }
    }

    // 3. 公司档案简介（summary）中明确标注的地址行
    const companyBody = asRecord(await callGet(`/companies/${companyId}`));
    const company = asRecord(companyBody?.data) ?? companyBody;
    const summary = typeof company?.summary === 'string' ? company.summary : '';
    if (summary) {
      const match = LABELED_ADDRESS_RE.exec(summary);
      const candidate = sanitizePostalAddress(match?.[1]);
      if (candidate && candidate.length >= 6) {
        return { address: candidate, field: 'company_summary' };
      }
    }

    return null;
  }

  private async loadConfigRow(workspaceId: string) {
    return this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.outreachWorkspaceFooterConfig.findUnique({
        where: { workspaceId },
      }),
    );
  }

  private async persistAutoAddress(workspaceId: string, address: string): Promise<void> {
    try {
      await this.prisma.withWorkspace(workspaceId, (tx) =>
        tx.outreachWorkspaceFooterConfig.upsert({
          where: { workspaceId },
          create: {
            workspaceId,
            usPostalAddress: address,
            usPostalAddressSource: 'engine_auto',
          },
          update: {
            usPostalAddress: address,
            usPostalAddressSource: 'engine_auto',
          },
        }),
      );
    } catch (error) {
      this.logger.warn(
        `缓存引擎提取邮寄地址失败（不影响当次使用）: ${error instanceof Error ? error.message : 'unknown'}`,
      );
    }
  }

  private buildSettingsView(input: {
    row: {
      usPostalAddress: string | null;
      usPostalAddressSource: string | null;
      frSourceNoticeTemplate: string | null;
      updatedAt: Date;
      updatedBy: string | null;
    } | null;
    engineAuto: { address: string; field: 'legal_entity_address' | 'company_claim' | 'company_summary' } | null;
  }): OutreachFooterSettingsView {
    const globalUs = this.globalUsFallback();
    const globalFr = this.globalFrFallback();
    const savedUs = sanitizePostalAddress(input.row?.usPostalAddress);
    const savedUsSource = input.row?.usPostalAddressSource ?? null;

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
    } else if (savedUsSource !== 'manual' && input.engineAuto?.address) {
      effectiveUs = input.engineAuto.address;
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
      engineAutoAddress: input.engineAuto?.address ?? (savedUsSource === 'engine_auto' ? savedUs : null),
      engineAutoField: input.engineAuto?.field ?? null,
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

  async getSettings(tenant: OutreachTenant): Promise<OutreachFooterSettingsView> {
    let row = await this.loadConfigRow(tenant.workspaceId);
    let engineAuto: {
      address: string;
      field: 'legal_entity_address' | 'company_claim' | 'company_summary';
    } | null = null;

    // 仅当租户尚未手动保存/清空，且尚无缓存的自动地址时，尝试从引擎卖家公司档案提取并缓存。
    const shouldAutoExtract =
      !row || (!row.usPostalAddress && row.usPostalAddressSource !== 'manual');
    if (shouldAutoExtract) {
      engineAuto = await this.extractSellerPostalAddressFromEngine(tenant);
      if (engineAuto?.address) {
        await this.persistAutoAddress(tenant.workspaceId, engineAuto.address);
        row = await this.loadConfigRow(tenant.workspaceId);
      }
    }

    return this.buildSettingsView({ row, engineAuto });
  }

  async updateSettings(
    tenant: OutreachTenant,
    input: UpdateOutreachFooterSettingsInput,
  ): Promise<OutreachFooterSettingsView> {
    const existing = await this.loadConfigRow(tenant.workspaceId);
    let nextUsAddress = existing?.usPostalAddress ?? null;
    let nextUsSource = existing?.usPostalAddressSource ?? null;
    let engineAuto: {
      address: string;
      field: 'legal_entity_address' | 'company_claim' | 'company_summary';
    } | null = null;

    if (input.resetUsPostalAddressToAuto === true) {
      engineAuto = await this.extractSellerPostalAddressFromEngine(tenant);
      nextUsAddress = engineAuto?.address ?? null;
      nextUsSource = engineAuto?.address ? 'engine_auto' : null;
    } else if (input.usPostalAddress !== undefined) {
      if (input.usPostalAddress === null || input.usPostalAddress.trim() === '') {
        nextUsAddress = null;
        nextUsSource = 'manual';
      } else {
        const cleaned = sanitizePostalAddress(input.usPostalAddress);
        if (!cleaned || cleaned.length < 5) {
          throw new BadRequestException({
            error: {
              code: 'VALIDATION_ERROR',
              message: '公司邮寄地址过短，请填写完整的街道、城市及邮编/国家信息',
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

    return this.buildSettingsView({ row: updated, engineAuto });
  }

  /**
   * 为预检或发送执行器批量解析工作空间页脚与每封草稿对应的联系方式公开出处。
   */
  async resolveForDrafts(
    tenant: OutreachTenant,
    drafts: ReadonlyArray<{ id: string; recipientEmail: string; countryCode: string | null }>,
  ): Promise<ResolvedOutreachFooters> {
    let row = await this.loadConfigRow(tenant.workspaceId);
    const hasUsDraft = drafts.some(
      (draft) => (draft.countryCode ?? '').trim().toUpperCase() === 'US',
    );
    if (
      hasUsDraft &&
      (!row || (!row.usPostalAddress && row.usPostalAddressSource !== 'manual'))
    ) {
      const extracted = await this.extractSellerPostalAddressFromEngine(tenant);
      if (extracted?.address) {
        await this.persistAutoAddress(tenant.workspaceId, extracted.address);
        row = await this.loadConfigRow(tenant.workspaceId);
      }
    }

    const globalUs = this.globalUsFallback();
    const globalFr = this.globalFrFallback();
    const savedUs = sanitizePostalAddress(row?.usPostalAddress);
    const savedUsSource = row?.usPostalAddressSource ?? null;

    let usPostalAddress: string | undefined;
    let usPostalAddressSource: UsPostalAddressSource = 'missing';
    if (savedUs) {
      usPostalAddress = savedUs;
      usPostalAddressSource = savedUsSource === 'engine_auto' ? 'engine_auto' : 'manual';
    } else if (globalUs) {
      usPostalAddress = globalUs;
      usPostalAddressSource = 'global_fallback';
    }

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
      frSourceNoticeTemplate,
      globalFrSourceNotice: globalFr ?? undefined,
      provenanceByDraftId,
    };
  }
}
