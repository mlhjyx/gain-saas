import { isRecoveryHeld } from '../shared/recovery-hold.js';
import { createHash } from 'node:crypto';
import { ConflictException, Injectable, ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { PrismaService } from '../shared/prisma.service.js';
import { resolveMemberLeadAssignment } from '../followup/member-lead-access.js';
import type { DraftSource } from '../followup/draft-source.js';

const snapshotSchema = z.object({
  offeringIds: z.array(z.uuid()),
  evidenceIds: z.array(z.string().min(1)).min(1),
  versions: z.record(z.string(), z.string().min(1)),
  scopeHash: z.string(),
  fingerprints: z.record(z.string(), z.string().regex(/^[0-9a-f]{64}$/)),
  allowed: z.literal(true),
  targetHash: z.string().optional(),
  attachmentHash: z.string().optional(),
});
type Actor = { workspaceId: string; userId: string };
type Action = {
  purpose: 'email' | 'whatsapp' | 'social';
  id: string;
  text: string;
  target: unknown;
  attachments: unknown;
  subject?: string;
  required?: boolean;
};

function canonical(input: unknown): unknown {
  if (Array.isArray(input)) return input.map(canonical);
  if (input && typeof input === 'object') return Object.fromEntries(
    Object.entries(input).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, value]) => [key, canonical(value)]),
  );
  return input;
}

export function digest(input: unknown) {
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}

export function draftReference(input: unknown) {
  if (!input || typeof input !== 'object' || !('evidenceDraftId' in input)) return undefined;
  const result = z.uuid().safeParse(input.evidenceDraftId);
  if (!result.success) invalid();
  return result.data;
}

export function emailAction(draft: {
  id: string; subject: string; body: string; recipientEmail: string; contactRef: string; contactPointId: string | null;
}, attachments: unknown): Action {
  return {
    purpose: 'email', id: draft.id, text: draft.body, subject: draft.subject, attachments,
    target: [draft.contactRef, draft.contactPointId, draft.recipientEmail.trim().toLowerCase(), draft.subject],
  };
}

export async function emailAttachments(tx: Prisma.TransactionClient, workspaceId: string, batchId: string, id: string) {
  const event = await tx.outreachBatchEvent.findFirst({
    where: { workspaceId, batchId, type: 'DRAFT_ATTACHMENTS_SET', detail: { path: ['draftId'], equals: id } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
  });
  if (!event) return [];
  const parsed = z.object({ attachments: z.array(z.unknown()) }).safeParse(event.detail);
  if (!parsed.success) invalid();
  // Preserve the exact historical payload for hashing. A recorded non-ready
  // status already rules out use, even if the old digest still matches.
  if (parsed.data.attachments.some(file => file && typeof file === 'object' && 'status' in file &&
      typeof file.status === 'string' && file.status.trim().toLowerCase() !== 'ready')) staleEvidence();
  return parsed.data.attachments;
}

export function staleEvidence(): never {
  throw new ConflictException({ error: {
    code: 'CONTENT_EVIDENCE_STALE',
    message: '草稿依赖的事实或产品版本已失效。请重新生成并新建邮件，原稿仍保留。',
  } });
}

async function emailBinding(tx: Prisma.TransactionClient, workspaceId: string, id: string) {
  const row = await tx.contentEvidenceDraft.findFirst({
    where: { workspaceId, actionKey: 'email:' + id },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { companyId: true, snapshot: true },
  });
  if (!row) return null;
  const parsed = snapshotSchema.safeParse(row.snapshot);
  if (!parsed.success) staleEvidence();
  return { companyId: row.companyId, ...parsed.data };
}

function invalid(message = '请到公司产品资料中核对正文、用途和产品版本后重新提交。标题请勿添加未经核对的承诺。'): never {
  throw new ConflictException({ error: {
    code: 'CONTENT_EVIDENCE_REQUIRED',
    message,
  } });
}

const INTERNAL_INFO_PATTERNS = [
  /(?:内部成本|成本价|出厂成本|工厂成本|底价|内部价|内部核价|仅[供限]内部|毛利率?|内部利润)/u,
  /\b(?:(?:internal|factory|confidential)[\s_-]+cost|(?:cost|floor|bottom)[\s_-]+price|(?:minimum|profit)[\s_-]+margin)\b/iu,
  /\b(?:internal[\s_-]+(?:use[\s_-]+)?only|do\s+not\s+share\s+with\s+(?:client|customer|buyer))\b/iu,
];

export function containsInternalInfo(text: string): boolean {
  // These words span unrelated Chinese morphemes. Preserve all other
  // checks in the same field, including a second, genuine price floor.
  const normalized = text.normalize('NFKC').replace(/羊毛利用率|[到年月季]底价(?:格|目|单)|[鞋锅瓶盒箱桶车]底价格/gu, ' ');
  return INTERNAL_INFO_PATTERNS.some(pattern => pattern.test(normalized));
}

// Approval of a product claim cannot authorize public disclosure of a
// customer-specific price or personal contact. Require context for numbers.
const privatePostPatterns = [
  /(?:私价(?!值)|私[密下]报价|客户特价|(?:客户|买家)专(?:属|享)(?:报?价|特价|折扣)|协议特价|保密报?价|特批价)/u,
  /\b(?:private|confidential|(?:buyer|client|customer)[- ](?:only|specific))[- ]+(?:prices?|pricing|quotes?|quotations?|terms?)\b/iu,
  /(?:(?:手机|(?<!公司|企业|客服|办公|公开|官方|热线|服务|售后|咨询|销售|总机|公司联系|企业联系)电话)(?:号码?)?|\b(?:mobile|cell|whatsapp|(?<!(?:company|office|business|support|service|hotline|public|sales|official) )(?:phone|tel))(?:\s+(?:phone|number))?\b)\s*[:=为是]?\s*\(?\+?\(?\d(?:[ ().-]{0,3}\d){6,14}(?!\d)/iu,
  /(?:微信号|(?:加我?|个人|我的)微信|\b(?:wechat\s+id|my\s+wechat\s+is)\b)\s*[:=为是]?\s*[a-z0-9][a-z0-9_-]{5,}/iu,
  /(?:微信|\bwechat)\s*[:=]\s*(?:[a-z0-9][a-z0-9_-]{5,}(?=\s*(?:$|[.,;!，。！；]))|[a-z0-9](?=[a-z0-9_-]*[0-9_-])[a-z0-9_-]{5,})/iu,
  /(?:(?:个人|私人|我的)邮箱|\b(?:personal|private|my)\s+e-?mail)\s*[:=为是]?\s*[\w.+%-]+@[\w.-]+\.\w{2,}/iu,
];

function assertPublicText(text: string) {
  const normalized = text.normalize('NFKC');
  if (containsInternalInfo(normalized) || privatePostPatterns.some(pattern => pattern.test(normalized))) {
    invalid('请移除公开正文里的私价、内部信息或个人联系方式后重新提交。');
  }
}

function assertCustomerFields(action: Action) {
  if (action.purpose === 'social') assertPublicText(action.text);
  if (action.purpose !== 'email') return;
  const files: unknown[] = Array.isArray(action.attachments) ? action.attachments : [];
  const internalFile = files.some(file => {
    if (!file || typeof file !== 'object') return false;
    const name = 'filename' in file ? file.filename : 'originalFilename' in file ? file.originalFilename : undefined;
    return typeof name === 'string' && containsInternalInfo(name.replace(/[._-]+/gu, ' '));
  });
  if (internalFile || containsInternalInfo(action.text) || containsInternalInfo(action.subject ?? '')) {
    invalid('请移除邮件主题、正文或附件名称中的内部成本与底价信息。');
  }
}

// Pasted, unlinked text cannot inherit a previous approval. Detect common
// technical and commercial assertions even when the caller omits a draft ID.
const claimPatterns = [
  /(?:ATEX|T[ÜU]V|RoHS|ISO\s*\d+|IATF\s*\d+|IEC\s*\d+|\bCE\b|\bFDA\b|\bUL\b)(?:\s|认证|证书|合格|标准|[、。，]|$)/iu,
  /(?:客户特价|(?:客户|买家)专(?:属|享)|协议特价|保密报价|仅供.{1,36}(?:客户|买家|公司)|(?:private|confidential|exclusive|buyer[- ]specific)\s+(?:price|quote|terms?))/iu,
  /(?:现货.{0,4}发|(?:当天|立即|次日)(?:发货|发出|送达)|\d+\s*(?:个?工作日|天|日|周|小时).{0,10}(?:交货|发货|发出|出货|交付|到货)|(?:交期|起订量|报价|MOQ).{0,10}\d)/iu,
  /(?:\d\s*(?:W|kWh|kW|MW|MPa|kg|Pa|psi|V|Hz|pcs|rpm|°[CF])(?:\b|[。；，、])|\d\s*元\s*\/|已附上|please find attached|we have attached)/iu,
  /\b(?:ISO|IATF|IEC)\s*\d+|\b(?:CE|FDA|UL|RoHS)\s+(?:approved|certified)|(?:通过|取得|获得).{0,16}认证/iu,
  /(?:保证|承诺|可在).{0,15}(?:交货|交付|发货)|客户专享|专属报价|独家代理|(?:交期|发货期)\s*[:为]?\s*\d+/u,
  /\b(?:guaranteed delivery|exclusive price|special price for|certified to|customer[- ]only price)\b/iu,
  /\b(?:lead time|deliver(?:y)?|ship(?:ping)?|Lieferzeit)\b.{0,24}\d+\s*(?:hours?|days?|weeks?|Tage[n]?|Wochen?)\b/iu,
  /(?:[$€£¥]|\b(?:USD|EUR|CNY))\s*\d|\d\s*(?:USD|EUR|CNY)\b/iu,
  /\d\s*(?:mbar|kpa|mpa|bar|pa|m3\/h|l\/min|mm|kw|rpm|°c)\b/iu,
];
function material(text: string, purpose?: Action['purpose']) {
  const normalized = text.normalize('NFKC');
  if (purpose === 'social' && /(?:[\w.+%-]+@[\w.-]+\.\w{2,}|\+[1-9](?:[ ().-]*\d){7,14})/u.test(normalized)) return true;
  return claimPatterns.some(pattern => pattern.test(normalized));
}

// Salutation and sign-off may change without changing product claims. The
// full, actual body is still bound to the outgoing target and approval.
function withoutSalutation(text: string) {
  return text.trim()
    .replace(/^(?:Dear|Hello|Hi|Guten Tag) [\p{L}' .-]{1,56}[,!]?\r?\n+/iu, '')
    .replace(/\r?\n+(?:Best regards|Kind regards|Regards|Mit freundlichen Grüßen|顺祝商祺)[,！!]?(?:\r?\n[\p{L}' .-]{1,56})?$/iu, '')
    .trim();
}

function plainSubjectSupported(subject: string, body: string) {
  if (!material(subject)) return true;
  // No facts may be borrowed from a different draft or replaced by a number
  // that merely appears elsewhere in the text.
  const normal = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[()。，,]/gu, ' ').replace(/\s+/gu, ' ').trim();
  const topic = normal(subject).replace(/^(re: |quotation for )/u, '').replace(/(?: quotation| 规格资料| 产品资料)$/u, '');
  return !!topic && normal(body).includes(topic);
}

@Injectable()
export class ContentEvidenceService {
  constructor(private readonly prisma: PrismaService) {}

  private async assertActorAuthorized(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    actorId: string,
    purpose: Action['purpose'],
    actionId: string,
  ) {
    const member = await tx.membership.findFirst({
      where: {
        workspaceId,
        userId: actorId,
        status: 'active',
        user: { status: 'active' },
        workspace: { status: 'ACTIVE' },
      },
      select: { id: true, role: true },
    });
    if (!member) invalid();
    if (purpose === 'email' && member.role !== 'admin') {
      const touch = await tx.followupTouch.findUnique({
        where: { workspaceId_draftId: { workspaceId, draftId: actionId } },
        select: {
          engagementId: true,
          delivery: {
            select: {
              leadId: true,
              engagement: { select: { buyerCompanyId: true } },
            },
          },
        },
      });
      if (!touch) invalid();
      const assignment = await resolveMemberLeadAssignment(tx, workspaceId, actorId, {
        leadId: touch.delivery.leadId,
        buyerCompanyId: touch.delivery.engagement.buyerCompanyId,
      });
      if (!assignment.assigned || !assignment.engagementIds.includes(touch.engagementId)) invalid();
    }
  }

  async previousEmailClaims(workspaceId: string, draftId: string) {
    const prior = await this.prisma.withWorkspace(workspaceId, tx => emailBinding(tx, workspaceId, draftId));
    return prior?.evidenceIds ?? [];
  }

  async bind(
    actor: Actor, action: Action, reference?: string, source?: DraftSource,
    transaction?: Prisma.TransactionClient, legacyOfferingIds: readonly string[] = [],
    review?: z.infer<typeof snapshotSchema> & { reviewedTextHash: string },
  ) {
    const { workspaceId, userId } = actor;
    const { purpose, text, id, target, attachments } = action;
    const actionKey = purpose + ':' + id;
    const textHash = digest(text.trim());
    const save = async (tx: Prisma.TransactionClient) => {
      await this.assertActorAuthorized(tx, workspaceId, userId, purpose, id);
      assertCustomerFields(action);
      if (!plainSubjectSupported(action.subject ?? '', text)) invalid();
      // Re-read under the caller's batch lock, including explicit picker edits.
      // A concurrent edit or a re-approved version must not replace old proof.
      const prior = purpose === 'email' ? await emailBinding(tx, workspaceId, id) : null;
      const preserve = (companyId: string, next: z.infer<typeof snapshotSchema>) => {
        if (prior && (prior.companyId !== companyId || prior.evidenceIds.some(key =>
          !next.evidenceIds.includes(key) || prior.versions[key] !== next.versions[key] ||
          prior.fingerprints[key] !== next.fingerprints[key]))) staleEvidence();
      };
      if (purpose === 'email' && !reference) {
        if (!source || source.workspaceId !== workspaceId || !review || review.reviewedTextHash !== textHash ||
            !snapshotSchema.safeParse(review).success ||
            review.scopeHash !== digest([source.sellerCompanyId, [...review.offeringIds].sort()])) invalid();
        preserve(source.sellerCompanyId, review);
        await tx.contentEvidenceDraft.create({ data: {
          workspaceId, actorId: userId, companyId: source.sellerCompanyId, purpose, textHash, actionKey,
          snapshot: { ...review, targetHash: digest(target), attachmentHash: digest(attachments) },
        } });
        return true;
      }
      const query = { workspaceId, actorId: userId, purpose, actionKey: null, textHash };
      const allowed = { path: ['allowed'], equals: true };
      const findDraft = (hash: string) => tx.contentEvidenceDraft.findFirst({
        where: { ...query, textHash: hash, ...(reference ? { id: reference } : { snapshot: allowed }) },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const paragraph = withoutSalutation(text);
      const draft = await findDraft(textHash) ??
        (purpose === 'email' && paragraph && paragraph !== text.trim() ? await findDraft(digest(paragraph)) : null);
      if (!draft) {
        if (reference || material(text, purpose) ||
            await tx.contentEvidenceDraft.findFirst({
              where: { workspaceId, actionKey: null, textHash },
              select: { id: true },
            })) invalid();
        if (await tx.contentEvidenceDraft.findFirst({ where: { workspaceId, actionKey } })) invalid();
        return;
      }
      const parsed = snapshotSchema.safeParse(draft.snapshot);
      if (!parsed.success) invalid();
      const snapshot = parsed.data;
      preserve(draft.companyId, snapshot);
      // A pasted body can be identical for two sellers or two models.
      // Do not select a product by recency when the scope is ambiguous.
      if (!reference && await tx.contentEvidenceDraft.findFirst({
        where: { ...query, textHash: draft.textHash, AND: [{ snapshot: allowed }, { snapshot: { path: ['scopeHash'], not: snapshot.scopeHash } }] },
        select: { id: true },
      })) invalid();
      if (source && (source.sellerCompanyId !== draft.companyId ||
          snapshot.offeringIds.some(offering => !source.productRefs.some(ref => ref.offeringId === offering)
            && (source.productRefs.length > 0 || !legacyOfferingIds.includes(offering))))) invalid();
      await tx.contentEvidenceDraft.create({ data: {
        workspaceId, actorId: userId, companyId: draft.companyId, purpose, textHash, actionKey,
        snapshot: { ...(draft.snapshot as Prisma.JsonObject), draftId: draft.id,
          targetHash: digest(target), attachmentHash: digest(attachments) } as Prisma.InputJsonObject,
      } });
      return true;
    };
    return transaction ? save(transaction) : this.prisma.withWorkspace(workspaceId, save);
  }

  async verify(workspaceId: string, action: Action) {
    if (isRecoveryHeld(workspaceId)) {
      throw new ServiceUnavailableException({ error: { code: 'RECOVERY_HOLD', message: '恢复期间无法确认旧稿有效性' } });
    }
    const { purpose, id, text, target, attachments } = action;
    assertCustomerFields(action);
    const binding = await this.prisma.withWorkspace(workspaceId, async tx => {
      const row = await tx.contentEvidenceDraft.findFirst({
        where: { workspaceId, actionKey: purpose + ':' + id },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      if (!row) return null;
      if (purpose === 'social') {
        // 社媒任务在受理时已验证发布人成员资格；执行期核验空间仍有效，避免成员离职中断已受理任务（R1 #6）。
        const workspace = await tx.workspace.findFirst({
          where: { id: workspaceId, status: 'ACTIVE' },
          select: { id: true },
        });
        if (!workspace) invalid();
      } else {
        await this.assertActorAuthorized(tx, workspaceId, row.actorId, purpose, id);
      }
      return row;
    });
    // Legacy unbound emails and plain edit markers cannot prove a current revision.
    if (!binding) {
      if (action.required || purpose === 'email') invalid();
      return;
    }
    const parsed = snapshotSchema.safeParse(binding.snapshot);
    if (!parsed.success || binding.purpose !== purpose || digest(text.trim()) !== binding.textHash ||
        parsed.data.targetHash !== digest(target) || parsed.data.attachmentHash !== digest(attachments)) invalid();
    const { offeringIds, evidenceIds, versions, fingerprints } = parsed.data;
    if (evidenceIds.some(key => !Object.hasOwn(versions, key) || !Object.hasOwn(fingerprints, key))) invalid();
    const token = process.env.CONTENT_EVIDENCE_SERVICE_TOKEN?.trim();
    const origin = process.env.ENGINE_ORIGIN?.trim() || 'http://127.0.0.1:3000';
    const unavailable = () => new ServiceUnavailableException('CONTENT_EVIDENCE_UNAVAILABLE');
    if (!token || token.length < 32) throw unavailable();
    const endpoint = URL.parse(origin);
    if (!endpoint || !['http:', 'https:'].includes(endpoint.protocol) || endpoint.username || endpoint.password) {
      throw unavailable();
    }
    const url = new URL('/api/v1/companies/' + encodeURIComponent(binding.companyId) + '/content-evidence/current', endpoint);
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000), cache: 'no-store',
      headers: { 'x-service-token': token, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId, offeringIds, purpose, evidenceIds, versions, fingerprints }),
    }).catch(() => { throw unavailable(); });
    if (response.status === 409) invalid();
    // An unavailable or incompatible review service says nothing about the fact.
    if (!response.ok) throw unavailable();
    const result = await response.json().catch(() => null);
    if (result?.data?.current === false) invalid();
    if (result?.data?.current !== true) throw unavailable();
    return true;
  }
}
