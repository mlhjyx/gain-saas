import { ConflictException, Inject, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { contentEvidenceUnavailable, digest, documentManifests, staleEvidence, type DocumentManifest } from '../content-evidence/content-evidence.service.js';
import { emailSalutationLength, reviewContent, unavailable } from '../content-evidence/review.js';
import { EngineHttp } from '../bff/engine-http.js';
import { EngineTokenSigner } from '../service/engine-token.signer.js';
import { AuditService } from '../shared/audit.service.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from '../outreach/outreach-consent.service.js';
import { localEmailSuppression } from '../outreach/outreach-dnc.checker.js';
import { heldRecipientAddresses } from '../outreach/outreach-recipient-review.store.js';
import { followupRecord, followupUuid, qualificationExpiry } from './delivery-projection.js';
import { draftSourceSchema, readDraftHandoff, sameDraftSource, currentDraftDelivery, type DraftSource } from './draft-source.js';
import { assertLegacyDelivery } from '../tenant/employee-customer-access.js';
import { requireDraftSession } from './lead-handoff-verify.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';

export interface FollowupDraftChoice {
  origin?: 'delivery' | 'unbound';
  confirmedProductDigest?: string;
  source?: DraftSource;
  engagementId?: string;
  deliveryId?: string;
  contactId?: string;
  contactPointId?: string | null;
  companyChannelRef?: string;
}

type DraftChoice = FollowupDraftChoice & {
  companyName?: string | null;
  countryCode?: string | null;
  attachments?: readonly { documentId: string }[];
};

type Selection = {
  engagementId: string;
  deliveryId: string;
  contactId: string | null;
  contactPointId: string | null;
  companyChannelRef: string | null;
};

// Selections are spread into both the single-email and batch write paths. Keep
// the request-only recheck across those copies without serializing the session.
const employeeCheck = Symbol('employeeCheck');

export type VerifiedSelection = Selection & {
  [employeeCheck]?: (tx: Prisma.TransactionClient, engagementVersion: number) => Promise<void>;
  source: DraftSource;
  liveValidUntil: Date;
  legacyOfferingIds: string[];
  email: string;
  attachments: DocumentManifest[];
};

type ProjectedDelivery = Prisma.FollowupDeliveryGetPayload<{
  include: { engagement: { select: { buyerCompanyId: true } }; qualifiedLead: { select: { snapshot: true } } };
}>;

// Compare the complete copy, including objects, quantities, qualifiers and
// footer. Normalize equivalent forms of address and phrasing, never a word
// overlap threshold. An unchecked change must stand on its own evidence.
function retainsGeneratedBody(original: unknown, body: string): boolean {
  if (typeof original !== 'string' || !original.trim()) return false;
  const canonical = (text: string, fromEngine: boolean) => {
    const copy = text.trim().normalize('NFKC');
    // An original addressee can be replaced by a personal greeting. Do not
    // excuse a new free-form organization line added by the editor.
    const originalAddress = fromEngine && /^Estimad[oa]s (?:señores|señoras) de (?:\p{Lu}[\p{L}'’-]+ ){0,5}\p{Lu}[\p{L}'’-]+:\r?\n/u.exec(copy);
    const start = originalAddress ? originalAddress[0].length : emailSalutationLength(copy);
    return copy.slice(start).trim().replace(/\s+/gu, ' ')
      .split(/(?<=[.!?]) /u)
      .map(sentence => sentence
        // Preserve the temporal qualification and the complete object.
        .replace(/\bderzeit\b/gu, 'aktuell')
        .replace(/^Wir bieten (?:Ihnen )?(?!Ihnen\b)(\p{Lu}[^.!?]+?)(?: an)?([.!]?)$/u, 'Wir liefern $1$2')
        .replace(/^([Ww]ir sind [^.!?]+ und )bieten (?=\p{Lu})/u, '$1liefern ')
        // First-person contact, inclusion and manufacturing are separate
        // actions. Never equate offering a quotation with delivering it.
        .replace(/^Je me permets de vous contacter\b/u, 'Je vous écris')
        .replace(/^(Notre (?:gamme|offre|catalogue) )comprend /u, '$1inclut ')
        .replace(/^Nous (?:vous )?(?:proposons|fournissons) (des .+)$/u, (_, items: string) =>
          'Nous fournissons ' + items.replace(/, notamment (?=des )/gu, ', dont '))
        .replace(/^Nos ponemos en contacto con ustedes\b/u, 'Les escribimos')
        .replace(/^Fabricamos /u, 'Producimos ')
        .replace(/^(?:Les )?(?:[Oo]frecemos|[Ss]uministramos) (\p{Ll}[\p{L}-]+s\b.+)$/u, (_, items: string) =>
          'Suministramos ' + items.replace(/, incluid[oa]s /gu, ', incluyendo ')))
      .join(' ');
  };
  const source = canonical(original, true);
  return !!source && (original.trim() === body.trim() || source === canonical(body, false));
}

function rejectLink(): never {
  throw new ConflictException({ error: { code: 'FOLLOWUP_DELIVERY_NOT_VERIFIED', message: '无法确认交付与收件地址的归属或有效期' } });
}

function rejectSanctions(status: unknown): never {
  const normalized = typeof status === 'string' ? status.trim() : '';
  if (normalized === 'potential_match' || normalized === 'confirmed_true_hit') {
    throw new ConflictException({
      error: {
        code: 'OUTREACH_SANCTIONS_HOLD',
        message: '买家命中或疑似命中制裁名单（OFAC / EU FSF），已拦截发送，请在线索页核查制裁复核结论',
      },
    });
  }
  throw new ConflictException({
    error: {
      code: 'OUTREACH_SANCTIONS_NOT_SCREENED',
      message: '买家尚未对照最新一期制裁名单完成核验，暂不发送，请稍后重试或联系平台运营重筛',
    },
  });
}

function records(value: unknown) {
  return Array.isArray(value) ? value.flatMap(item => {
    const record = followupRecord(item);
    return record ? [record] : [];
  }) : [];
}

function emailValue(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function containsCompanyEmail(value: unknown, buyerCompanyId: string, email: string): boolean {
  return records(value).some(channel => {
    const itemCompanyId = followupUuid(channel.company_id ?? channel.companyId);
    return channel.channel === 'email' &&
      channel.email_type !== 'personal' &&
      channel.status === 'VALID' &&
      channel.subject_verified !== false &&
      (!itemCompanyId || itemCompanyId === buyerCompanyId) &&
      !channel.review &&
      followupRecord(channel.suppression)?.suppressed !== true &&
      emailValue(channel.value) === email;
  });
}

/** 快照仅核对是否为同一公司邮箱（值与归属一致），核验状态以实时包为准。 */
function containsDeliveredCompanyEmail(value: unknown, buyerCompanyId: string, email: string): boolean {
  return records(value).some(channel => {
    const itemCompanyId = followupUuid(channel.company_id ?? channel.companyId);
    return channel.channel === 'email' &&
      channel.email_type !== 'personal' &&
      channel.subject_verified !== false &&
      (!itemCompanyId || itemCompanyId === buyerCompanyId) &&
      emailValue(channel.value) === email;
  });
}

function hasDeliveredContact(snapshot: Record<string, unknown>, id: string): boolean {
  return records(snapshot.contact_refs).some(ref => followupUuid(ref.contact_id) === id &&
    ref.has_verified_contact_point === true);
}

function checkedSnapshot(delivery: ProjectedDelivery) {
  const snapshot = followupRecord(delivery.qualifiedLead.snapshot);
  if (!snapshot || snapshot.redacted === true || snapshot.suppression_state === 'suppressed' ||
      !delivery.validUntil || delivery.validUntil.getTime() <= Date.now()) rejectLink();
  return snapshot;
}

const deliveryRelations = {
  engagement: { select: { buyerCompanyId: true } }, qualifiedLead: { select: { snapshot: true } },
} as const;

@Injectable()
export class FollowupDraftEvidenceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly engine: EngineHttp,
    private readonly signer: EngineTokenSigner,
    private readonly crypto: PiiCryptoService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() private readonly audit?: AuditService,
  ) {}

  // Review the actual submitted text. Additional references are obligations,
  // never a substitute for a body that no longer contains the generated copy.
  async reviewEmail(tenant: OutreachTenant, selection: VerifiedSelection, body: string, previous: string[]) {
    const { source, legacyOfferingIds } = selection;
    const result = await this.engine.call(tenant, 'GET', '/leads/' + source.leadId + '/outreach-drafts',
      { timeoutMs: 5000, redirect: 'error' }).catch(unavailable);
    const raw = followupRecord(result.body)?.data;
    const latest = followupRecord(raw);
    if (result.status !== 200 || (raw !== null && !latest)) unavailable();
    if (latest && (latest.stale !== false || latest.superseded === true || latest.preview === true ||
        (latest.leadId !== undefined && latest.leadId !== source.leadId))) staleEvidence();
    const claims = Array.isArray(latest?.usedFacts)
      ? latest.usedFacts.flatMap(key => typeof key === 'string' && key.startsWith('seller.claim:')
          ? [key.slice('seller.claim:'.length)] : [])
      : [];
    const required = [...new Set([...claims, ...previous])];
    const offeringIds = source.productRefs.length ? source.productRefs.map(ref => ref.offeringId) : legacyOfferingIds;
    const generated = claims.length && retainsGeneratedBody(latest?.body, body)
      ? { text: body, claimIds: claims } : undefined;
    const { snapshot } = await reviewContent(this.engine, tenant, source.sellerCompanyId,
      { offeringIds, purpose: 'email', text: body }, required, generated);
    if (required.some(id => !snapshot.evidenceIds.includes(id))) staleEvidence();
    if (!snapshot.allowed || snapshot.evidenceIds.length > 100) {
      throw new ConflictException({ error: {
        code: 'CONTENT_EVIDENCE_REQUIRED',
        message: '正文未能关联有效的已批事实。请补充已核实的产品事实或选择已复核稿件。',
      } });
    }
    return { ...snapshot, allowed: true as const, reviewedTextHash: digest(body) };
  }

  async select(
    tenant: OutreachTenant, choice: DraftChoice, contactRef: string, email: string,
  ): Promise<VerifiedSelection> {
    if (!choice.source || (choice.source.productIcpVersion !== undefined &&
        choice.confirmedProductDigest !== choice.source.productDigest)) rejectLink();
    return this.verifySelection(tenant, choice, contactRef, email);
  }

  private async verifySelection(
    tenant: OutreachTenant, choice: DraftChoice, contactRef: string, email: string,
    legacyDelivery?: ProjectedDelivery,
    purpose: 'OUTREACH' | 'MANUAL_REPLY' = 'OUTREACH',
  ): Promise<VerifiedSelection> {
    const original = choice.source ?? legacyDelivery;
    const deliveryId = followupUuid(choice.deliveryId);
    const engagementId = followupUuid(choice.engagementId);
    if (!original || !deliveryId || !engagementId || choice.origin !== 'delivery' ||
        original.workspaceId !== tenant.workspaceId ||
        (tenant.role !== 'admin' && tenant.role !== 'member' && !tenant.senderActor) ||
        !this.config.FOLLOWUP_ENGAGEMENTS_ENABLED || !this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED) rejectLink();
    const employee = !tenant.senderActor && tenant.role === 'member';
    if (employee) {
      requireDraftSession(tenant);
      if (choice.contactPointId != null
        ? !followupUuid(choice.contactPointId) || followupUuid(choice.contactId) !== contactRef ||
          choice.companyChannelRef !== undefined
        : choice.contactId !== undefined || contactRef !== (choice.source?.buyerCompanyId ??
            legacyDelivery?.engagement.buyerCompanyId)) rejectLink();
    }
    const keyring = this.crypto.requireKeyring();
    const bound = employee || (tenant.senderActor && choice.contactPointId)
      ? { contactRef, contactPointId: choice.contactPointId ?? null, email, engagementId, deliveryId, source: choice.source }
      : undefined;
    const current = await readDraftHandoff(this.prisma, this.engine, tenant,
      original.leadId, original.qualifiedLeadId, this.config.FOLLOWUP_MESSAGE_LINKS_ENABLED, this.crypto,
      bound, this.audit, purpose);
    const source = current.source;
    if (current.issue === 'screening') rejectSanctions(current.sanctionsStatus);
    // S-160：成员仅能为自己获分配（ownerState === 'mine'）的跟进交付写草稿；保留 #408 后台发信服务身份。
    if (tenant.role !== 'admin' && !tenant.senderActor && current.selected?.ownerState !== 'mine') rejectLink();
    if (!source || !current.selected || !current.liveValidUntil || current.issue ||
        current.selected.deliveryId !== deliveryId || current.selected.engagementId !== engagementId ||
        (!choice.source && source.productIcpVersion !== undefined) ||
        (choice.source && !sameDraftSource(source, choice.source)) ||
        (choice.countryCode?.trim().toUpperCase() ?? '') !== current.countryCode ||
        (choice.companyName?.trim() ?? '') !== current.companyName) rejectLink();
    const target = current.candidates.find(item => item.contactRef === followupUuid(contactRef) &&
      item.contactPointId === (choice.contactPointId ?? null) && item.email === email);
    if (!target) rejectLink();
    const attachments = await this.readDocumentManifests(tenant, source.sellerCompanyId, choice.attachments ?? []);
    const { engagementVersion } = current.selected;
    const verified = {
      deliveryId, engagementId, source, legacyOfferingIds: current.legacyOfferingIds,
      liveValidUntil: current.liveValidUntil, email, attachments,
      ...(employee && {
        [employeeCheck]: async (tx: Prisma.TransactionClient, version: number) => {
          if (version !== engagementVersion) rejectLink();
          await assertLegacyDelivery(tx, tenant, source.leadId, source.qualifiedLeadId, engagementId);
        },
      }),
    };
    if (target.kind === 'company_channel') {
      if (choice.contactId !== undefined || choice.contactPointId != null) rejectLink();
      const value = source.buyerCompanyId + ':email:' + email;
      const purpose = 'followup.company_email';
      const allowed = computeAllPiiBlindIndexes(keyring, tenant.workspaceId, value, purpose);
      const companyChannelRef = choice.companyChannelRef ?? this.crypto.blindIndex(tenant.workspaceId, value, purpose);
      if (!companyChannelRef || !allowed.includes(companyChannelRef)) rejectLink();
      return { ...verified, contactId: null, contactPointId: null, companyChannelRef };
    }
    if (!target.contactPointId || followupUuid(choice.contactId) !== target.contactRef ||
        choice.companyChannelRef !== undefined) rejectLink();
    return { ...verified, contactId: target.contactRef, contactPointId: target.contactPointId, companyChannelRef: null };
  }

  private async readDocumentManifests(tenant: OutreachTenant, companyId: string,
    attachments: readonly { documentId: string }[]) {
    if (!attachments.length) return [];
    const documentIds = attachments.map(file => file.documentId);
    const result = await this.engine.call(tenant, 'POST', '/companies/' + companyId + '/content-evidence/document-manifests', {
      body: { documentIds }, timeoutMs: 5000, redirect: 'error',
    }).catch(contentEvidenceUnavailable);
    if (result.status === 409) staleEvidence();
    if (result.status !== 200) contentEvidenceUnavailable();
    let files: DocumentManifest[];
    try {
      files = documentManifests(followupRecord(result.body)?.data);
    } catch {
      contentEvidenceUnavailable();
    }
    if (files.length !== documentIds.length || files.some((file, index) => file.documentId !== documentIds[index])) {
      contentEvidenceUnavailable();
    }
    return files;
  }

  /** Employee preflight keeps its own identity. Existing service evidence stays separate. */
  private async readPackage(delivery: ProjectedDelivery, tenant: OutreachTenant): Promise<Record<string, unknown>> {
    let pkg: Record<string, unknown> | null = null;
    let ok = false;
    try {
      if (!tenant.senderActor && tenant.role === 'member') {
        requireDraftSession(tenant);
        const response = await this.engine.call(tenant, 'GET', '/leads/' + delivery.leadId + '/package',
          { timeoutMs: 5000, redirect: 'error' });
        ok = response.status === 200;
        pkg = followupRecord(followupRecord(response.body)?.data);
      } else {
        const token = await this.signer.mint({
          subjectId: 'saas-event-consumer', workspaceId: delivery.workspaceId, roles: ['saas-event-consumer'],
        });
        const response = await fetch(new URL(`/api/v1/leads/${delivery.leadId}/package`, this.config.ENGINE_ORIGIN), {
          headers: { authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(5000), redirect: 'error',
        });
        ok = response.ok;
        pkg = followupRecord(followupRecord(await response.json())?.data);
      }
    } catch {
      // Do not carry upstream payloads or addresses into user-visible errors.
      return rejectLink();
    }
    const expiry = qualificationExpiry(pkg?.valid_until);
    const sanctions = followupRecord(pkg?.sanctions)?.status;
    if (ok && pkg && followupUuid(pkg.lead_id) === delivery.leadId &&
        followupUuid(followupRecord(pkg.company)?.canonical_company_id) === delivery.engagement.buyerCompanyId &&
        ['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(String(pkg.status))) {
      if (sanctions !== 'clear' && sanctions !== 'cleared_false_positive') {
        rejectSanctions(sanctions);
      }
      if (expiry && expiry.getTime() > Date.now()) {
        return pkg;
      }
    }
    return rejectLink();
  }

  /** 只读核查批次内草稿的实时制裁状态（fail-closed：查询异常、非 200 或缺交付绑定一律记为未完成核验）。 */
  async inspectDraftSanctions(
    tenant: OutreachTenant,
    draftIds: readonly string[],
  ): Promise<Map<string, { code: 'OUTREACH_SANCTIONS_HOLD' | 'OUTREACH_SANCTIONS_NOT_SCREENED'; message: string }>> {
    const issues = new Map<string, { code: 'OUTREACH_SANCTIONS_HOLD' | 'OUTREACH_SANCTIONS_NOT_SCREENED'; message: string }>();
    if (!draftIds.length) return issues;
    const touches = await this.prisma.withWorkspace(tenant.workspaceId, (tx) =>
      tx.followupTouch.findMany({
        where: { workspaceId: tenant.workspaceId, draftId: { in: [...draftIds] } },
        select: { draftId: true, delivery: { select: { leadId: true } } },
      }),
    );
    const touchByDraft = new Map(touches.map((item) => [item.draftId, item.delivery.leadId]));
    const leadIds = [...new Set(touches.map((item) => item.delivery.leadId))];
    const sanctionsByLead = new Map<string, { ok: boolean; status: string | null }>();
    await Promise.all(
      leadIds.map(async (leadId) => {
        try {
          const result = await this.engine.call(tenant, 'GET', `/leads/${leadId}/package`, {
            timeoutMs: 5000,
            redirect: 'error',
          });
          if (result.status !== 200) {
            sanctionsByLead.set(leadId, { ok: false, status: null });
            return;
          }
          const pkg = followupRecord(followupRecord(result.body)?.data);
          const status = followupRecord(pkg?.sanctions)?.status;
          sanctionsByLead.set(leadId, {
            ok: true,
            status: typeof status === 'string' ? status.trim() : null,
          });
        } catch {
          sanctionsByLead.set(leadId, { ok: false, status: null });
        }
      }),
    );
    for (const draftId of draftIds) {
      const leadId = touchByDraft.get(draftId);
      if (!leadId) {
        issues.set(draftId, {
          code: 'OUTREACH_SANCTIONS_NOT_SCREENED',
          message: '暂时无法核实该草稿关联买家的最新制裁筛查状态，暂不发送，请稍后重试或联系平台运营核查',
        });
        continue;
      }
      const outcome = sanctionsByLead.get(leadId);
      if (!outcome?.ok) {
        issues.set(draftId, {
          code: 'OUTREACH_SANCTIONS_NOT_SCREENED',
          message: '暂时无法取得最新制裁名单核验结果，暂不发送，请稍后重试或联系平台运营核查',
        });
        continue;
      }
      const status = outcome.status;
      if (status === 'clear' || status === 'cleared_false_positive') continue;
      if (status === 'potential_match' || status === 'confirmed_true_hit') {
        issues.set(draftId, {
          code: 'OUTREACH_SANCTIONS_HOLD',
          message: '买家命中或疑似命中制裁名单（OFAC / EU FSF），已拦截发送，请在线索页核查制裁复核结论',
        });
      } else {
        issues.set(draftId, {
          code: 'OUTREACH_SANCTIONS_NOT_SCREENED',
          message: '买家尚未对照最新一期制裁名单完成核验，暂不发送，请稍后重试或联系平台运营重筛',
        });
      }
    }
    return issues;
  }

  async verifySend(
    workspaceId: string,
    draftId: string,
    email: string,
    context: {
      tenant: OutreachTenant;
      batchId: string;
      draft: { contactRef: string; contactPointId?: string | null; companyName?: string | null; countryCode?: string | null };
      purpose?: 'OUTREACH' | 'MANUAL_REPLY';
    },
  ): Promise<VerifiedSelection & { touchId: string }> {
    const { tenant, batchId, draft } = context;
    const purpose = context.purpose ?? 'OUTREACH';
    if (tenant.workspaceId !== workspaceId) rejectLink();
    const { touch, proof, legacy } = await this.prisma.withWorkspace(workspaceId, async tx => {
      const touch = await tx.followupTouch.findUnique({
        where: { workspaceId_draftId: { workspaceId, draftId } },
        include: { delivery: { include: deliveryRelations } },
      });
      // A deleted delivery can cascade to its touch. The immutable draft event
      // preserves its history. A missing touch can never authorize sending.
      const proof = await tx.outreachBatchEvent.findFirst({
        where: {
          workspaceId, batchId, type: { in: ['DRAFT_ADDED', 'DRAFT_EDITED'] },
          AND: [
            { detail: { path: ['draftId'], equals: draftId } },
            { detail: { path: ['source'], not: Prisma.AnyNull } },
          ],
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: { detail: true },
      });
      // Before source snapshots were recorded, DRAFT_ADDED contained exactly
      // these two identifiers. Missing events and partial proofs cannot qualify.
      const legacy = touch && !proof ? await tx.outreachBatchEvent.findFirst({
        where: { workspaceId, batchId, type: 'DRAFT_ADDED', detail: { path: ['draftId'], equals: draftId } },
        select: { detail: true },
      }) : null;
      return { touch, proof, legacy };
    });
    const detail = followupRecord(proof?.detail ?? legacy?.detail);
    if (!touch || !detail || detail.draftId !== draftId || detail.contactRef !== draft.contactRef ||
        (!touch.contactId && !touch.companyChannelRef) ||
        touch.contactPointId !== (draft.contactPointId ?? null) ||
        touch.delivery.id !== touch.deliveryId || touch.delivery.engagementId !== touch.engagementId) rejectLink();
    let source: DraftSource | undefined;
    if (proof) {
      const parsed = draftSourceSchema.safeParse(detail.source);
      if (!parsed.success || detail.deliveryId !== touch.deliveryId || detail.engagementId !== touch.engagementId) rejectLink();
      source = parsed.data;
    } else if (Object.keys(detail).length !== 2 || touch.operationKey !== draftId ||
        touch.origin !== 'seller_draft' || touch.channel !== 'email') rejectLink();
    this.requireCurrentLink(touch, email);
    // Reuse the creation-time validation against the current seller, product
    // revision, buyer, person, point and address. Never auto-substitute a target.
    const verified = await this.verifySelection(tenant, {
      origin: 'delivery', source, deliveryId: touch.deliveryId,
      engagementId: touch.engagementId, contactPointId: touch.contactPointId,
      contactId: touch.contactId ?? undefined, companyChannelRef: touch.companyChannelRef ?? undefined,
      companyName: draft.companyName, countryCode: draft.countryCode,
    }, draft.contactRef, email, touch.delivery, purpose);
    const pkg = await this.readPackage(touch.delivery, tenant);
    if (touch.companyChannelRef && !containsCompanyEmail(pkg.company_channels, touch.delivery.engagement.buyerCompanyId, email)) rejectLink();
    return { ...verified, touchId: touch.id };
  }

  /** Recheck the original ORDINARY delivery and contact binding for a single manual reply using server-fixed MANUAL_REPLY purpose. */
  async verifyManualReplyOrigin(
    workspaceId: string,
    originDraftId: string,
    email: string,
    context: {
      tenant: OutreachTenant;
      batchId: string;
      draft: { contactRef: string; contactPointId?: string | null; companyName?: string | null; countryCode?: string | null };
    },
  ): Promise<VerifiedSelection & { touchId: string }> {
    return this.verifySend(workspaceId, originDraftId, email, { ...context, purpose: 'MANUAL_REPLY' });
  }

  requireCurrentLink(selection: Selection & { delivery: ProjectedDelivery }, email: string) {
    const snapshot = checkedSnapshot(selection.delivery);
    if (selection.contactId ? !hasDeliveredContact(snapshot, selection.contactId)
      : !containsDeliveredCompanyEmail(snapshot.company_channels, selection.delivery.engagement.buyerCompanyId, email)) rejectLink();
  }

  async recheckDraft(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    selection: VerifiedSelection,
    purpose: 'OUTREACH' | 'MANUAL_REPLY' = 'OUTREACH',
  ) {
    const { source, deliveryId, engagementId, contactId, liveValidUntil } = selection;
    if (source.workspaceId !== workspaceId || liveValidUntil.getTime() <= Date.now()) rejectLink();
    const delivery = await currentDraftDelivery(tx, source, deliveryId, engagementId, contactId ?? source.buyerCompanyId);
    if (!delivery) rejectLink();
    if (await localEmailSuppression(tx, workspaceId, this.crypto, selection.email,
      { contactRef: contactId ?? source.buyerCompanyId }, purpose) !== 'NO_LOCAL_MATCH') rejectLink();
    if ((await heldRecipientAddresses(tx, workspaceId, [selection.email], this.crypto)).size > 0) rejectLink();
    this.requireCurrentLink({ ...selection, delivery }, selection.email);
    await selection[employeeCheck]?.(tx, delivery.engagement.version);
  }

  async bindDraft(tx: Prisma.TransactionClient, workspaceId: string, draftId: string, selection: VerifiedSelection) {
    await this.recheckDraft(tx, workspaceId, selection);
    const { deliveryId, engagementId, contactId, contactPointId, companyChannelRef } = selection;
    await tx.followupTouch.create({ data: {
      workspaceId, draftId, deliveryId, engagementId, contactId, contactPointId, companyChannelRef, operationKey: draftId,
    } });
  }

  /** S-20：未提交且零尝试草稿更换交付/收件人时，在锁内重查新交付并以 DELETE+INSERT 重建 FollowupTouch（保持 gain_saas_app 最小权限无 UPDATE）。 */
  async rebindDraft(tx: Prisma.TransactionClient, workspaceId: string, draftId: string, selection: VerifiedSelection) {
    await this.recheckDraft(tx, workspaceId, selection);
    const { deliveryId, engagementId, contactId, contactPointId, companyChannelRef } = selection;
    await tx.followupTouch.deleteMany({ where: { workspaceId, draftId } });
    await tx.followupTouch.create({
      data: {
        workspaceId, draftId, deliveryId, engagementId, contactId, contactPointId, companyChannelRef, operationKey: draftId,
      },
    });
  }
}
