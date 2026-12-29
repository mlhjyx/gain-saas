import { createHash, randomUUID } from 'node:crypto';
import { ConflictException, Injectable, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import {
  inspectAttachmentBytes,
  MAX_CHAT_ATTACHMENT_BYTES,
  MAX_CHAT_ATTACHMENTS,
  MAX_CHAT_TOTAL_ATTACHMENT_BYTES,
} from '../channels/chat/chat-attachment-policy.js';
import { analyzeWhatsappText, containsInternalAttachmentInfo } from '../content-evidence/whatsapp-content-guard.js';
import { containsInternalInfo, digest } from '../content-evidence/content-evidence.service.js';
import { lockActiveOwner } from '../followup/ownership.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { ContactAvatarsService } from '../tenant/contact-avatars.service.js';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';
import { conflict, forbidden, invalid, missing, uuid } from './purchase-command.js';
import { actorForWrite, lockScope, requireActive, type Tx } from './purchase-scope.js';
import { PurchaseResultError, replayPurchase } from './purchase-results.js';
import {
  canReadPurchaseProjectQuotes,
  canWritePurchaseProject,
  PROJECT_OWNER_SELECT,
  readablePurchaseProjectQuotesWhere,
  requireOutcomeSource,
  type ProjectOwnerSnapshot,
} from './purchase-sources.js';

const MAX_QUOTE_ATTACHMENTS = MAX_CHAT_ATTACHMENTS;
const MAX_QUOTE_ATTACHMENT_BYTES = MAX_CHAT_ATTACHMENT_BYTES;
const MAX_QUOTE_TOTAL_ATTACHMENT_BYTES = MAX_CHAT_TOTAL_ATTACHMENT_BYTES;
const QUOTE_ATTACHMENT_PURPOSE = 'purchase_quote_attachment';

const safeText = (max = 500) =>
  z.string().trim().min(1).max(max).refine((s) => !/[\u0000-\u0008\u000b-\u001f\u007f]/u.test(s));

const decimalString = z
  .string()
  .trim()
  .regex(/^\d+(?:\.\d{1,6})?$/, '金额或数量须为有效十进制数字');

const attachmentInputSchema = z.strictObject({
  filename: safeText(180),
  mimeType: safeText(120),
  contentBase64: z.string().min(1).max(16 * 1024 * 1024),
});

const createQuoteSchema = z.strictObject({
  quoteId: uuid.optional(),
  projectId: uuid,
  conversationId: uuid,
  channelAccountId: uuid.optional(),
  recipientBindingHash: z.string().regex(/^[0-9a-f]{64}$/),
  modelOrOfferingRefs: z.array(safeText(160)).max(20).default([]),
  quantityTerms: z
    .strictObject({
      min: decimalString,
      max: decimalString.optional(),
      unit: safeText(32),
      note: safeText(200).optional(),
    })
    .optional(),
  currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/).optional(),
  priceTerms: z
    .strictObject({
      unitPrice: decimalString,
      totalPrice: decimalString.optional(),
      basis: safeText(120).optional(),
      note: safeText(300).optional(),
    })
    .optional(),
  incoterm: safeText(40).optional(),
  namedPlace: safeText(160).optional(),
  leadTimeTerms: z
    .strictObject({
      value: z.number().int().positive().max(3650),
      unit: z.enum(['days', 'business_days', 'weeks']),
      startEvent: safeText(120),
    })
    .optional(),
  paymentTerms: safeText(300).optional(),
  validUntil: z.iso.datetime({ offset: true }),
  specialDiscount: z.boolean().default(false),
  specialDiscountReason: safeText(300).optional(),
  pendingFields: z.array(safeText(120)).max(20).default([]),
  renderedSummary: z.string().trim().max(4000).default(''),
  attachments: z.array(attachmentInputSchema).max(MAX_QUOTE_ATTACHMENTS).default([]),
  confirmImmediately: z.boolean().default(false),
});

const revokeQuoteSchema = z.strictObject({
  reason: safeText(300),
});

const externalRecordSchema = z.strictObject({
  idempotencyKey: safeText(120),
  conversationId: uuid.optional(),
  recipientBindingHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  externalChannelNote: safeText(300),
});

const recordOutcomeSchema = z.strictObject({
  commandId: uuid,
  dispatchId: uuid,
  evidence: safeText(500),
  reminder: z
    .strictObject({
      commandId: uuid,
      dueAt: z.iso.datetime({ offset: true }),
      timeZone: safeText(80),
      note: safeText(400),
      messageId: uuid.optional(),
      messageExcerpt: safeText(300).optional(),
    })
    .optional(),
});

const ALLOWED_QUOTE_MIME_TYPES = new Set([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/vnd.ms-powerpoint',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  'text/plain',
  'text/csv',
]);

function collectCustomerFacingQuoteTexts(source: {
  modelOrOfferingRefs?: unknown;
  quantityTerms?: unknown;
  priceTerms?: unknown;
  incoterm?: unknown;
  namedPlace?: unknown;
  leadTimeTerms?: unknown;
  paymentTerms?: unknown;
  pendingFields?: unknown;
  renderedSummary?: unknown;
}): string[] {
  const texts: string[] = [];
  if (Array.isArray(source.modelOrOfferingRefs)) {
    for (const item of source.modelOrOfferingRefs) {
      if (typeof item === 'string' && item.trim()) texts.push(item);
    }
  }
  const qty = source.quantityTerms as Record<string, unknown> | null | undefined;
  if (qty && typeof qty === 'object') {
    if (typeof qty.unit === 'string' && qty.unit.trim()) texts.push(qty.unit);
    if (typeof qty.note === 'string' && qty.note.trim()) texts.push(qty.note);
  }
  const price = source.priceTerms as Record<string, unknown> | null | undefined;
  if (price && typeof price === 'object') {
    if (typeof price.basis === 'string' && price.basis.trim()) texts.push(price.basis);
    if (typeof price.note === 'string' && price.note.trim()) texts.push(price.note);
  }
  if (typeof source.incoterm === 'string' && source.incoterm.trim()) texts.push(source.incoterm);
  if (typeof source.namedPlace === 'string' && source.namedPlace.trim()) texts.push(source.namedPlace);
  const lead = source.leadTimeTerms as Record<string, unknown> | null | undefined;
  if (lead && typeof lead === 'object' && typeof lead.startEvent === 'string' && lead.startEvent.trim()) {
    texts.push(lead.startEvent);
  }
  if (typeof source.paymentTerms === 'string' && source.paymentTerms.trim()) texts.push(source.paymentTerms);
  if (Array.isArray(source.pendingFields)) {
    for (const item of source.pendingFields) {
      if (typeof item === 'string' && item.trim()) texts.push(item);
    }
  }
  if (typeof source.renderedSummary === 'string' && source.renderedSummary.trim()) {
    texts.push(source.renderedSummary);
  }
  return texts;
}

function rejectInternalInfo(): never {
  conflict(
    'WHATSAPP_QUOTE_INTERNAL_INFO_FORBIDDEN',
    '对外报价条款、摘要、附件名及附件内容不得包含内部成本、底价或仅供内部信息，请清理后再保存或发送',
  );
}

function requireNoInternalInfoLeak(source: Parameters<typeof collectCustomerFacingQuoteTexts>[0]): void {
  if (collectCustomerFacingQuoteTexts(source).some(containsInternalInfo)) rejectInternalInfo();
}

const COMMERCIAL_TERM_KEYS = [
  'quantityTerms',
  'currency',
  'priceTerms',
  'incoterm',
  'namedPlace',
  'leadTimeTerms',
  'paymentTerms',
] as const;

// Persisted JSON must satisfy the same closed contract as a new quote.
const quantitySchema = createQuoteSchema.shape.quantityTerms.unwrap();
const priceSchema = createQuoteSchema.shape.priceTerms.unwrap();
const leadTimeSchema = createQuoteSchema.shape.leadTimeTerms.unwrap();
type StructuredQuantityTerms = z.infer<typeof quantitySchema>;
type StructuredPriceTerms = z.infer<typeof priceSchema>;
type StructuredLeadTimeTerms = z.infer<typeof leadTimeSchema>;

const deliveryItemsSchema = z.array(z.object({
  itemIndex: z.number().int(),
  kind: z.string().optional(),
  itemKind: z.string().optional(),
  filename: z.string().nullish(),
  status: z.string(),
  platformMessageId: z.string().nullish(),
  errorCode: z.string().nullish(),
}));

function isNonEmptyText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function decimalToMicroUnits(value: string): bigint {
  const [intPart, fracPart = ''] = value.trim().split('.');
  const padded = (fracPart + '000000').slice(0, 6);
  return BigInt(intPart || '0') * 1_000_000n + BigInt(padded);
}

function hasValidQuantityTerms(raw: unknown): raw is StructuredQuantityTerms {
  return quantitySchema.safeParse(raw).success;
}

function hasValidPriceTerms(raw: unknown): raw is StructuredPriceTerms {
  return priceSchema.safeParse(raw).success;
}

function hasValidLeadTimeTerms(raw: unknown): raw is StructuredLeadTimeTerms {
  return leadTimeSchema.safeParse(raw).success;
}

function listMissingCommercialTerms(source: {
  quantityTerms?: unknown;
  currency?: unknown;
  priceTerms?: unknown;
  incoterm?: unknown;
  namedPlace?: unknown;
  leadTimeTerms?: unknown;
  paymentTerms?: unknown;
}): string[] {
  const missingFields: string[] = [];
  if (!hasValidQuantityTerms(source.quantityTerms)) missingFields.push('数量条款');
  if (typeof source.currency !== 'string' || !/^[A-Z]{3}$/.test(source.currency)) missingFields.push('币种');
  if (!hasValidPriceTerms(source.priceTerms)) missingFields.push('价格条款');
  if (!isNonEmptyText(source.incoterm)) missingFields.push('贸易条款');
  if (!isNonEmptyText(source.namedPlace)) missingFields.push('交货地点');
  if (!hasValidLeadTimeTerms(source.leadTimeTerms)) missingFields.push('交期条款');
  if (!isNonEmptyText(source.paymentTerms)) missingFields.push('付款方式');
  return missingFields;
}

function requireCompleteCommercialTerms(quote: Record<string, unknown>): void {
  const hasTermColumn = COMMERCIAL_TERM_KEYS.some((key) =>
    Object.prototype.hasOwnProperty.call(quote, key),
  );
  if (!hasTermColumn) return;
  const missingFields = listMissingCommercialTerms(quote);
  if (missingFields.length > 0) {
    conflict(
      'WHATSAPP_QUOTE_PENDING_FIELDS',
      `报价缺少完整商业条款（${missingFields.join('、')}），请补齐条款并新建版本后再确认或批准`,
    );
  }
}

function requireQuoteModel(refs: unknown): void {
  if (!Array.isArray(refs) || !refs.length || !refs.every((ref) => typeof ref === 'string' && ref.trim().length > 0)) {
    conflict('WHATSAPP_QUOTE_PENDING_FIELDS', '确认报价前请补充型号或产品，信息待核时可先保存草稿');
  }
}

function buildDefaultQuoteSummary(input: {
  modelOrOfferingRefs: string[];
  quantityTerms: Pick<StructuredQuantityTerms, 'min' | 'max' | 'unit'>;
  currency: string;
  priceTerms: Pick<StructuredPriceTerms, 'unitPrice' | 'totalPrice'>;
  incoterm: string;
  namedPlace: string;
  leadTimeTerms: StructuredLeadTimeTerms;
  paymentTerms: string;
  validUntil: string;
}): string {
  const models = input.modelOrOfferingRefs.length > 0 ? input.modelOrOfferingRefs.join(', ') : '指定型号';
  const qty = input.quantityTerms.max
    ? `${input.quantityTerms.min}-${input.quantityTerms.max} ${input.quantityTerms.unit}`
    : `${input.quantityTerms.min} ${input.quantityTerms.unit}`;
  const leadUnit =
    input.leadTimeTerms.unit === 'business_days'
      ? '个工作日'
      : input.leadTimeTerms.unit === 'weeks'
        ? '周'
        : '天';
  const validDate = input.validUntil.slice(0, 10);
  return [
    `单客报价：${models}`,
    `数量：${qty}`,
    `单价：${input.currency} ${input.priceTerms.unitPrice}${input.priceTerms.totalPrice ? `（总价 ${input.currency} ${input.priceTerms.totalPrice}）` : ''}`,
    `贸易条款：${input.incoterm} ${input.namedPlace}`,
    `交期：${input.leadTimeTerms.startEvent}后 ${input.leadTimeTerms.value} ${leadUnit}`,
    `付款方式：${input.paymentTerms}`,
    `有效期至：${validDate}`,
  ].join('\n');
}

function assertValidTimeZone(tz: string): void {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    invalid();
  }
}

async function appendProjectAuditEvent(
  tx: Tx,
  workspaceId: string,
  projectId: string,
  actorUserId: string,
  kind: string,
  detail: Prisma.InputJsonObject,
): Promise<string> {
  const project = await tx.purchaseProject.findFirst({
    where: { workspaceId, id: projectId },
    select: { id: true, version: true },
  });
  if (!project) missing();
  const nextVersion = project.version + 1;
  const updated = await tx.purchaseProject.updateMany({
    where: { workspaceId, id: projectId, version: project.version },
    data: { version: nextVersion },
  });
  if (updated.count !== 1) conflict('PURCHASE_VERSION_CONFLICT', '采购项目已更新，请刷新后重试');
  const commandId = randomUUID();
  const event = await tx.purchaseEvent.create({
    data: {
      workspaceId,
      projectId,
      commandId,
      digest: digest([kind, projectId, detail, commandId]),
      actorId: actorUserId,
      kind,
      version: nextVersion,
      occurredAt: new Date(),
      detail,
    },
    select: { id: true },
  });
  return event.id;
}

@Injectable()
export class PurchaseQuoteService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: PiiCryptoService,
    @Optional() private readonly contactAvatars?: ContactAvatarsService,
  ) {}

  private canReadProject(
    member: { id: string; admin: boolean },
    project: ProjectOwnerSnapshot,
  ): boolean {
    return canReadPurchaseProjectQuotes(member, project);
  }

  private async requireWritableProject(
    tx: Tx, workspaceId: string,
    member: { id: string; admin: boolean },
    project: ProjectOwnerSnapshot,
  ): Promise<void> {
    if (!canWritePurchaseProject(member, project)) forbidden();
    if (project.ownerMembershipId !== null &&
        !await lockActiveOwner(tx, workspaceId, project.ownerMembershipId, 'current')) forbidden();
  }

  private async verifyQuoteSourceAndBuyer(
    tx: Tx,
    workspaceId: string,
    quote: {
      projectId: string;
      sellerCompanyId?: string;
      buyerId: string;
      conversationId: string;
      project?: { buyerId?: string | null; sellerCompanyId?: string | null } | null;
    },
  ): Promise<void> {
    if (quote.project && (!quote.project.buyerId || quote.project.buyerId !== quote.buyerId)) {
      conflict('WHATSAPP_QUOTE_BUYER_MISMATCH', '采购项目买方已变更，原报价版本不再适用，请重新核对并新建报价');
    }
    if (
      quote.project?.sellerCompanyId &&
      quote.sellerCompanyId &&
      quote.project.sellerCompanyId !== quote.sellerCompanyId
    ) {
      conflict('WHATSAPP_QUOTE_SERIES_MISMATCH', '采购项目卖方与原报价不一致，请重新核对并新建报价');
    }
    const linkedConversation = await tx.purchaseLink.findFirst({
      where: {
        workspaceId,
        projectId: quote.projectId,
        active: true,
        source: { origin: 'chat', threadId: quote.conversationId },
      },
      select: { sourceId: true },
    });
    if (!linkedConversation) {
      conflict(
        'WHATSAPP_QUOTE_CONVERSATION_UNLINKED',
        '当前会话与该采购项目的来源关联已失效，不能继续确认、批准或登记该报价版本',
      );
    }
  }

  async listQuotes(
    ctx: TenantRequestContext,
    query: { projectId?: string; conversationId?: string; includeFileDrafts?: boolean },
  ) {
    const projectId = query.projectId ? uuid.safeParse(query.projectId) : null;
    const conversationId = query.conversationId ? uuid.safeParse(query.conversationId) : null;
    if ((projectId && !projectId.success) || (conversationId && !conversationId.success)) {
      invalid();
    }

    const { baseResult, avatarTargets } = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true, role: true },
      });
      if (!me) forbidden();
      const member = { id: me.id, admin: me.role === 'admin' };

      const resolveAvatars = Boolean(this.contactAvatars?.canReadPersonalAvatars(ctx));
      const rows = await tx.purchaseQuoteVersion.findMany({
        where: {
          workspaceId: ctx.workspaceId,
          ...(member.admin
            ? {}
            : { project: readablePurchaseProjectQuotesWhere(ctx.workspaceId, member) }),
          // Filter before pagination. Older clients expect every commercial term to be present.
          ...(query.includeFileDrafts === true ? {} : {
            quantityTerms: { not: Prisma.AnyNull },
            currency: { not: null },
            priceTerms: { not: Prisma.AnyNull },
            incoterm: { not: null },
            namedPlace: { not: null },
            leadTimeTerms: { not: Prisma.AnyNull },
            paymentTerms: { not: null },
          }),
          ...(projectId?.success ? { projectId: projectId.data } : {}),
          ...(conversationId?.success ? { conversationId: conversationId.data } : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { revision: 'desc' }],
        take: 100,
        include: {
          project: {
            select: {
              id: true,
              title: true,
              state: true,
              ...(resolveAvatars ? { buyerId: true } : {}),
              ...PROJECT_OWNER_SELECT,
            },
          },
          buyer: {
            select: {
              id: true,
              name: true,
              ...(resolveAvatars ? { canonicalId: true } : {}),
            },
          },
          attachments: {
            orderBy: { ordinal: 'asc' },
            select: {
              id: true,
              ordinal: true,
              originalFilename: true,
              verifiedMimeType: true,
              byteLength: true,
              sha256: true,
              createdAt: true,
            },
          },
          dispatches: {
            orderBy: { createdAt: 'desc' },
            take: 10,
            select: {
              id: true,
              state: true,
              channelCommandId: true,
              deliveryItemsJson: true,
              lastFailureCode: true,
              lastObservedAt: true,
              deviceSubmittedAt: true,
              customerConfirmedAt: true,
              purchaseEventId: true,
              externalChannelNote: true,
              createdAt: true,
            },
          },
        },
      });

      const visible = rows.filter((row) => this.canReadProject(member, row.project)
        && (query.includeFileDrafts === true || listMissingCommercialTerms(row).length === 0));
      const preparedTargets = resolveAvatars
        ? await this.contactAvatars!.preparePurchaseQuoteTargetsTx(
            tx,
            ctx,
            visible.map((q) => ({
              id: q.id,
              projectId: q.projectId,
              buyerId: q.buyerId,
              projectBuyerId: (q.project as { buyerId?: string | null }).buyerId ?? null,
              buyerCanonicalId: (q.buyer as { canonicalId?: string | null }).canonicalId ?? null,
              conversationId: q.conversationId,
              recipientBindingHash: q.recipientBindingHash,
            })),
          )
        : [];
      const nowMs = Date.now();
      return {
        avatarTargets: preparedTargets,
        baseResult: {
          canApproveSpecialDiscount: member.admin,
          quotes: visible.map((q) => {
            const termsComplete = listMissingCommercialTerms(q).length === 0;
            return {
              id: q.id,
              quoteId: q.quoteId,
              revision: q.revision,
              projectId: q.projectId,
              projectTitle: q.project.title,
              projectState: q.project.state,
              sellerCompanyId: q.sellerCompanyId,
              buyerId: q.buyerId,
              buyerName: q.buyer.name,
              contactAvatar: null as import('../tenant/contact-avatars.service.js').ContactAvatarView | null,
              conversationId: q.conversationId,
            channelAccountId: q.channelAccountId,
            recipientBindingHash: q.recipientBindingHash,
            termsComplete,
            modelOrOfferingRefs: createQuoteSchema.shape.modelOrOfferingRefs.safeParse(q.modelOrOfferingRefs).data ?? [],
            quantityTerms: hasValidQuantityTerms(q.quantityTerms) ? q.quantityTerms : null,
            currency: q.currency ?? null,
            priceTerms: hasValidPriceTerms(q.priceTerms) ? q.priceTerms : {},
            incoterm: q.incoterm ?? null,
            namedPlace: q.namedPlace ?? null,
            leadTimeTerms: hasValidLeadTimeTerms(q.leadTimeTerms) ? q.leadTimeTerms : null,
            paymentTerms: q.paymentTerms ?? null,
            validUntil: q.validUntil.toISOString(),
            expired: q.validUntil.getTime() <= nowMs,
            specialDiscount: q.specialDiscount,
            specialDiscountReason: q.specialDiscountReason,
            pendingFields: z.array(z.string()).safeParse(q.pendingFields).data ?? [],
            renderedSummary: q.renderedSummary,
            status: q.status,
            supersededById: q.supersededById,
            createdByMembershipId: q.createdByMembershipId,
            confirmedAt: q.confirmedAt?.toISOString() ?? null,
            approvedAt: q.approvedAt?.toISOString() ?? null,
            revokedAt: q.revokedAt?.toISOString() ?? null,
            revokeReason: q.revokeReason,
            createdAt: q.createdAt.toISOString(),
            attachments: q.attachments.map((a) => ({
              id: a.id,
              ordinal: a.ordinal,
              filename: a.originalFilename,
              mimeType: a.verifiedMimeType,
              byteLength: a.byteLength,
              sha256: a.sha256,
            })),
            dispatches: q.dispatches.map((d) => ({
              id: d.id,
              state: d.state,
              channelCommandId: d.channelCommandId,
              deliveryItems: deliveryItemsSchema.safeParse(d.deliveryItemsJson).data ?? null,
              lastFailureCode: d.lastFailureCode,
              lastObservedAt: d.lastObservedAt?.toISOString() ?? null,
              deviceSubmittedAt: d.deviceSubmittedAt?.toISOString() ?? null,
              customerConfirmedAt: d.customerConfirmedAt?.toISOString() ?? null,
              purchaseEventId: d.purchaseEventId,
              externalChannelNote: d.externalChannelNote,
              createdAt: d.createdAt.toISOString(),
            })),
          };
        }),
        },
      };
    });
    if (avatarTargets.length === 0 || !this.contactAvatars) {
      return baseResult;
    }
    const quoteAvatars = await this.contactAvatars.hydratePurchaseQuoteAvatars(ctx, avatarTargets);
    return {
      ...baseResult,
      quotes: baseResult.quotes.map((q) => ({
        ...q,
        contactAvatar: quoteAvatars.get(q.id) ?? null,
      })),
    };
  }

  async createQuoteVersion(ctx: TenantRequestContext, raw: unknown) {
    const parsed = createQuoteSchema.safeParse(raw);
    if (!parsed.success) invalid();
    const input = parsed.data;
    if (input.quantityTerms) {
      if (decimalToMicroUnits(input.quantityTerms.min) <= 0n) {
        conflict('WHATSAPP_QUOTE_INVALID_QUANTITY_RANGE', '数量下限必须大于 0');
      }
      if (
        input.quantityTerms.max &&
        decimalToMicroUnits(input.quantityTerms.max) < decimalToMicroUnits(input.quantityTerms.min)
      ) {
        conflict('WHATSAPP_QUOTE_INVALID_QUANTITY_RANGE', '数量上限不能小于数量下限');
      }
    }
    if (input.priceTerms) {
      if (decimalToMicroUnits(input.priceTerms.unitPrice) <= 0n) {
        conflict('WHATSAPP_QUOTE_INVALID_PRICE', '报价单价必须大于 0');
      }
      if (input.priceTerms.totalPrice && decimalToMicroUnits(input.priceTerms.totalPrice) <= 0n) {
        conflict('WHATSAPP_QUOTE_INVALID_PRICE', '报价总价必须大于 0');
      }
    }
    const missingTerms = listMissingCommercialTerms(input);
    const termsComplete = missingTerms.length === 0;
    if (!termsComplete && input.attachments.length === 0) {
      conflict(
        'WHATSAPP_QUOTE_TERMS_OR_ATTACHMENT_REQUIRED',
        '请填写完整结构化报价条款，或至少上传 1 份报价文件以保存文件草稿',
      );
    }
    if (input.confirmImmediately) {
      if (!termsComplete) {
        conflict(
          'WHATSAPP_QUOTE_PENDING_FIELDS',
          `仅含报价文件的草稿缺少待确认商业条款（${missingTerms.join('、')}），只能保存草稿，补齐条款后再确认或提交审批`,
        );
      }
      requireQuoteModel(input.modelOrOfferingRefs);
    }
    const validUntil = new Date(input.validUntil);
    if (Number.isNaN(validUntil.getTime()) || validUntil.getTime() <= Date.now()) {
      conflict('WHATSAPP_QUOTE_INVALID_VALIDITY', '报价有效期必须晚于当前时间');
    }

    // 解码并经魔数校验报价附件（加密与写入在租户事务权限校验后执行，绝不进入通用资料库）
    let totalBytes = 0;
    const validatedAttachments = input.attachments.map((att, ordinal) => {
      const bytes = Buffer.from(att.contentBase64, 'base64');
      if (bytes.length === 0 || bytes.length > MAX_QUOTE_ATTACHMENT_BYTES) {
        conflict('WHATSAPP_QUOTE_ATTACHMENT_SIZE_INVALID', '单个报价附件须小于 10 MiB 且不能为空');
      }
      const inspected = inspectAttachmentBytes(bytes, att.mimeType, att.filename);
      if (!inspected.ok || !ALLOWED_QUOTE_MIME_TYPES.has(inspected.mimeType)) {
        conflict(
          'WHATSAPP_QUOTE_ATTACHMENT_TYPE_INVALID',
          `报价附件格式未通过内容校验（${att.filename}）`,
        );
      }
      totalBytes += bytes.length;
      if (totalBytes > MAX_QUOTE_TOTAL_ATTACHMENT_BYTES) {
        conflict('WHATSAPP_QUOTE_ATTACHMENT_SIZE_INVALID', '单次报价附件总大小不能超过 20 MiB');
      }
      if (containsInternalAttachmentInfo({ filename: inspected.filename, mimeType: inspected.mimeType, bytes })) {
        rejectInternalInfo();
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      return {
        ordinal,
        originalFilename: inspected.filename,
        verifiedMimeType: inspected.mimeType,
        byteLength: bytes.length,
        sha256,
        bytesBase64: bytes.toString('base64'),
      };
    });

    const effectivePendingFields = termsComplete
      ? Array.from(new Set(input.pendingFields))
      : Array.from(
          new Set([
            ...input.pendingFields,
            ...missingTerms,
            ...(input.modelOrOfferingRefs.length === 0 ? ['型号或产品'] : []),
          ]),
        );

    // P0-03：仅当结构化条款完整时由服务端确定性生成报价正文；仅文件草稿绝不伪造条款摘要
    const canonicalSummary = termsComplete
      ? buildDefaultQuoteSummary({
          modelOrOfferingRefs: input.modelOrOfferingRefs,
          quantityTerms: {
            min: input.quantityTerms!.min,
            max: input.quantityTerms!.max,
            unit: input.quantityTerms!.unit,
          },
          currency: input.currency!,
          priceTerms: {
            unitPrice: input.priceTerms!.unitPrice,
            totalPrice: input.priceTerms!.totalPrice,
          },
          incoterm: input.incoterm!,
          namedPlace: input.namedPlace!,
          leadTimeTerms: input.leadTimeTerms!,
          paymentTerms: input.paymentTerms!,
          validUntil: input.validUntil,
        })
      : '';
    const customNote = input.renderedSummary.trim();
    const noteAnalysis = customNote
      ? analyzeWhatsappText(customNote, { attachmentCount: validatedAttachments.length })
      : null;
    if (customNote && customNote !== canonicalSummary) {
      if (!termsComplete) {
        if (noteAnalysis?.hasCommercialCommitment || noteAnalysis?.hasCertificationClaim) {
          conflict(
            'WHATSAPP_QUOTE_SUMMARY_DRIFT',
            '仅文件草稿的备注不得填写未经结构化确认的价格、交期或认证声明，请补齐结构化条款后再新建版本。',
          );
        }
      } else if (noteAnalysis?.hasCommercialCommitment || noteAnalysis?.hasCertificationClaim) {
        // 如果附注额外写了与结构化条款不同的商业/价格/交期/认证表述，检查是否已被规范条款包含
        const extraLines = customNote
          .normalize('NFKC')
          .split(/\r?\n+/u)
          .map((l) => l.trim())
          .filter((l) => l && !canonicalSummary.includes(l));
        if (extraLines.length > 0) {
          const extraAnalysis = analyzeWhatsappText(extraLines.join('\n'), {
            attachmentCount: validatedAttachments.length,
          });
          if (
            extraAnalysis.hasCertificationClaim ||
            (extraAnalysis.hasCommercialCommitment && !input.specialDiscount)
          ) {
            conflict(
              'WHATSAPP_QUOTE_SUMMARY_DRIFT',
              '报价备注不得包含与结构化条款不同的价格、交期或未核准认证声明，请直接在结构化字段中填写。',
            );
          }
        }
      }
    }
    const renderedSummary = canonicalSummary;
    requireNoInternalInfoLeak({ ...input, renderedSummary: customNote });
    const structuredTexts = [
      ...input.modelOrOfferingRefs,
      input.quantityTerms?.unit,
      input.quantityTerms?.note,
      input.priceTerms?.basis,
      input.priceTerms?.note,
      input.incoterm,
      input.namedPlace,
      input.leadTimeTerms?.startEvent,
      input.paymentTerms,
      input.specialDiscountReason,
    ].filter((s): s is string => typeof s === 'string' && s.trim().length > 0);
    const structuredAnalysis =
      structuredTexts.length > 0
        ? analyzeWhatsappText(structuredTexts.join('\n'), { attachmentCount: validatedAttachments.length })
        : null;
    if (structuredAnalysis?.hasCertificationClaim) {
      conflict(
        'WHATSAPP_QUOTE_SUMMARY_DRIFT',
        '单客报价条款或型号说明不得夹带未核准认证声明，请走核准产品证据流程。',
      );
    }
    const effectiveSpecialDiscount =
      input.specialDiscount ||
      Boolean(noteAnalysis?.hasSpecialDiscount) ||
      Boolean(structuredAnalysis?.hasSpecialDiscount);
    if (effectiveSpecialDiscount && !input.specialDiscountReason?.trim() && input.specialDiscount) {
      conflict('WHATSAPP_SPECIAL_DISCOUNT_REASON_REQUIRED', '特价或特殊折扣报价须说明申请原因');
    }

    const termsDigest = digest({
      modelOrOfferingRefs: input.modelOrOfferingRefs,
      quantityTerms: input.quantityTerms ?? null,
      currency: input.currency ?? null,
      priceTerms: input.priceTerms ?? null,
      incoterm: input.incoterm ?? null,
      namedPlace: input.namedPlace ?? null,
      leadTimeTerms: input.leadTimeTerms ?? null,
      paymentTerms: input.paymentTerms ?? null,
      validUntil: validUntil.toISOString(),
      specialDiscount: effectiveSpecialDiscount,
      pendingFields: effectivePendingFields,
      renderedSummary,
    });
    const attachmentManifestDigest = digest(
      validatedAttachments.map((a) => ({
        ordinal: a.ordinal,
        filename: a.originalFilename,
        mime: a.verifiedMimeType,
        sha256: a.sha256,
      })),
    );

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const space = await lockScope(tx, ctx.workspaceId);
      requireActive(space.purchaseMode?.mode);
      const actor = await actorForWrite(tx, ctx);

      const project = await tx.purchaseProject.findFirst({
        where: { workspaceId: ctx.workspaceId, id: input.projectId },
        include: {
          buyer: true,
          owner: { select: { status: true, user: { select: { status: true } } } },
        },
      });
      if (!project) missing();
      await this.requireWritableProject(tx, ctx.workspaceId, actor, project);
      if (!project.buyerId || !project.buyer) {
        conflict('WHATSAPP_QUOTE_BUYER_REQUIRED', '请先在采购项目中确认买方主体，再创建单客报价');
      }

      // P0-05：严格校验目标采购项目与当前会话存在活跃关联，防止把客户甲的项目错绑到客户乙会话
      const linkedConversation = await tx.purchaseLink.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          projectId: project.id,
          active: true,
          source: { origin: 'chat', threadId: input.conversationId },
        },
        select: { sourceId: true },
      });
      if (!linkedConversation) {
        conflict(
          'WHATSAPP_QUOTE_CONVERSATION_UNLINKED',
          '当前会话尚未归入该采购项目，请先将客户消息归入对应采购项目后再创建单客报价。',
        );
      }

      let quoteId = input.quoteId ?? randomUUID();
      let revision = 1;
      if (input.quoteId) {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('purchase-quote-series'), hashtext(${input.quoteId}))`;
        const latest = await tx.purchaseQuoteVersion.findFirst({
          where: { workspaceId: ctx.workspaceId, quoteId: input.quoteId },
          orderBy: { revision: 'desc' },
          select: {
            revision: true,
            projectId: true,
            sellerCompanyId: true,
            buyerId: true,
            conversationId: true,
            recipientBindingHash: true,
          },
        });
        if (!latest) missing();
        if (
          latest.projectId !== project.id ||
          (latest.sellerCompanyId && latest.sellerCompanyId !== project.sellerCompanyId) ||
          latest.buyerId !== project.buyerId ||
          latest.conversationId !== input.conversationId ||
          (latest.recipientBindingHash && latest.recipientBindingHash !== input.recipientBindingHash)
        ) {
          conflict('WHATSAPP_QUOTE_SERIES_MISMATCH', '报价修订版必须属于原采购项目、原卖方、原买方、原会话与原对端');
        }
        revision = latest.revision + 1;
      }

      const now = new Date();
      let initialStatus: 'draft' | 'confirmed' | 'pending_approval' = 'draft';
      if (termsComplete && input.confirmImmediately) {
        if (effectivePendingFields.length > 0) {
          conflict('WHATSAPP_QUOTE_PENDING_FIELDS', '存在待确认条款时只能保存草稿，无法直接确认生效');
        }
        initialStatus = effectiveSpecialDiscount ? 'pending_approval' : 'confirmed';
      }

      const created = await tx.purchaseQuoteVersion.create({
        data: {
          workspaceId: ctx.workspaceId,
          quoteId,
          revision,
          projectId: project.id,
          sellerCompanyId: project.sellerCompanyId,
          buyerId: project.buyerId,
          conversationId: input.conversationId,
          channelAccountId: input.channelAccountId ?? null,
          recipientBindingHash: input.recipientBindingHash,
          modelOrOfferingRefs: input.modelOrOfferingRefs,
          ...(input.quantityTerms ? { quantityTerms: input.quantityTerms } : {}),
          currency: input.currency ?? null,
          ...(input.priceTerms ? { priceTerms: input.priceTerms } : {}),
          incoterm: input.incoterm ?? null,
          namedPlace: input.namedPlace ?? null,
          ...(input.leadTimeTerms ? { leadTimeTerms: input.leadTimeTerms } : {}),
          paymentTerms: input.paymentTerms ?? null,
          validUntil,
          specialDiscount: effectiveSpecialDiscount,
          specialDiscountReason: input.specialDiscountReason ?? null,
          pendingFields: effectivePendingFields,
          renderedSummary,
          termsDigest,
          attachmentManifestDigest,
          status: initialStatus,
          createdByMembershipId: actor.id,
          confirmedByMembershipId: initialStatus === 'confirmed' ? actor.id : null,
          confirmedAt: initialStatus === 'confirmed' ? now : null,
        },
      });

      if (validatedAttachments.length > 0) {
        const encryptedAttachments = validatedAttachments.map((att) => {
          const { ciphertext } = this.crypto.encryptSecret(
            ctx.workspaceId,
            att.bytesBase64,
            QUOTE_ATTACHMENT_PURPOSE,
          );
          return {
            workspaceId: ctx.workspaceId,
            quoteVersionId: created.id,
            ordinal: att.ordinal,
            originalFilename: att.originalFilename,
            verifiedMimeType: att.verifiedMimeType,
            byteLength: att.byteLength,
            sha256: att.sha256,
            contentCiphertext: ciphertext,
          };
        });
        await tx.purchaseQuoteAttachment.createMany({
          data: encryptedAttachments,
        });
      }

      if (initialStatus === 'confirmed') {
        await tx.purchaseQuoteVersion.updateMany({
          where: {
            workspaceId: ctx.workspaceId,
            quoteId,
            revision: { lt: revision },
            status: { in: ['confirmed', 'approved'] },
          },
          data: { status: 'superseded', supersededById: created.id },
        });
      }

      await appendProjectAuditEvent(tx, ctx.workspaceId, project.id, ctx.userId, 'quote_version_created', {
        quoteVersionId: created.id,
        quoteId,
        revision,
        currency: created.currency,
        termsComplete,
        specialDiscount: effectiveSpecialDiscount,
        status: initialStatus,
      });

      return {
        id: created.id,
        quoteId: created.quoteId,
        revision: created.revision,
        status: created.status,
        termsComplete,
        pendingFields: effectivePendingFields,
        specialDiscount: created.specialDiscount,
        requiresAdminApproval: effectiveSpecialDiscount && created.status !== 'approved',
        renderedSummary: created.renderedSummary,
        attachmentCount: validatedAttachments.length,
      };
    });
  }

  private async verifyStoredFiles(tx: Prisma.TransactionClient, workspaceId: string, quoteVersionId: string) {
    const rows = await tx.purchaseQuoteAttachment.findMany({
      where: { workspaceId, quoteVersionId },
      select: { originalFilename: true, verifiedMimeType: true, contentCiphertext: true },
    });
    for (const row of rows) {
      const data = this.crypto.decryptSecret(workspaceId, row.contentCiphertext, QUOTE_ATTACHMENT_PURPOSE);
      if (containsInternalAttachmentInfo({
        filename: row.originalFilename, mimeType: row.verifiedMimeType, bytes: Buffer.from(data, 'base64'),
      })) rejectInternalInfo();
    }
  }

  async confirmQuoteVersion(ctx: TenantRequestContext, quoteVersionId: string) {
    if (!uuid.safeParse(quoteVersionId).success) invalid();
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const space = await lockScope(tx, ctx.workspaceId);
      requireActive(space.purchaseMode?.mode);
      const actor = await actorForWrite(tx, ctx);

      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId: ctx.workspaceId, id: quoteVersionId },
        include: {
          project: {
            include: {
              owner: { select: { status: true, user: { select: { status: true } } } },
              events: { orderBy: { version: 'asc' } },
              links: { where: { active: true }, include: { source: true } },
            },
          },
        },
      });
      if (!quote) missing();
      await this.requireWritableProject(tx, ctx.workspaceId, actor, quote.project);
      if (quote.status !== 'draft') {
        conflict('WHATSAPP_QUOTE_INVALID_TRANSITION', `当前状态（${quote.status}）不可执行确认操作`);
      }
      if (quote.validUntil.getTime() <= Date.now()) {
        conflict('WHATSAPP_QUOTE_EXPIRED', '该报价已过有效期，请新建版本');
      }
      requireQuoteModel(quote.modelOrOfferingRefs);
      requireCompleteCommercialTerms(quote as unknown as Record<string, unknown>);
      requireNoInternalInfoLeak(quote as unknown as Record<string, unknown>);
      await this.verifyStoredFiles(tx, ctx.workspaceId, quoteVersionId);
      if (Array.isArray(quote.pendingFields) && quote.pendingFields.length > 0) {
        conflict('WHATSAPP_QUOTE_PENDING_FIELDS', '报价仍有未确认字段，请补齐后新建版本再确认');
      }
      await this.verifyQuoteSourceAndBuyer(tx, ctx.workspaceId, quote);

      const now = new Date();
      // P1-08：锁定报价序列，禁止旧草稿反向替代已确认/已批准的更高版本
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('purchase-quote-series'), hashtext(${quote.quoteId}))`;
      const newerEffective = await tx.purchaseQuoteVersion.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          quoteId: quote.quoteId,
          revision: { gt: quote.revision },
          status: { in: ['confirmed', 'approved'] },
        },
        select: { id: true, revision: true },
      });
      if (newerEffective) {
        conflict(
          'WHATSAPP_QUOTE_SUPERSEDED_BY_NEWER',
          `已存在更新的生效版本（v${newerEffective.revision}），旧版本不能反向覆盖。如需沿用旧条款请新建修订版本。`,
        );
      }

      const nextStatus = quote.specialDiscount ? 'pending_approval' : 'confirmed';
      const updated = await tx.purchaseQuoteVersion.updateMany({
        where: { workspaceId: ctx.workspaceId, id: quote.id, status: 'draft' },
        data: {
          status: nextStatus,
          ...(nextStatus === 'confirmed'
            ? { confirmedByMembershipId: actor.id, confirmedAt: now }
            : {}),
        },
      });
      if (updated.count !== 1) {
        conflict('WHATSAPP_QUOTE_INVALID_TRANSITION', '报价状态已变更，请刷新后重试');
      }

      if (nextStatus === 'confirmed') {
        await tx.purchaseQuoteVersion.updateMany({
          where: {
            workspaceId: ctx.workspaceId,
            quoteId: quote.quoteId,
            revision: { lt: quote.revision },
            status: { in: ['confirmed', 'approved'] },
          },
          data: { status: 'superseded', supersededById: quote.id },
        });
      }

      await appendProjectAuditEvent(
        tx,
        ctx.workspaceId,
        quote.projectId,
        ctx.userId,
        nextStatus === 'confirmed' ? 'quote_version_confirmed' : 'quote_approval_requested',
        { quoteVersionId: quote.id, quoteId: quote.quoteId, revision: quote.revision, status: nextStatus },
      );

      return { id: quote.id, status: nextStatus, requiresAdminApproval: nextStatus === 'pending_approval' };
    });
  }

  async approveQuoteVersion(ctx: TenantRequestContext, quoteVersionId: string) {
    if (!uuid.safeParse(quoteVersionId).success) invalid();
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const space = await lockScope(tx, ctx.workspaceId);
      requireActive(space.purchaseMode?.mode);
      const actor = await actorForWrite(tx, ctx);
      if (!actor.admin) forbidden();

      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId: ctx.workspaceId, id: quoteVersionId },
        include: {
          project: { select: { id: true, buyerId: true, sellerCompanyId: true, ...PROJECT_OWNER_SELECT } },
        },
      });
      if (!quote) missing();
      await this.requireWritableProject(tx, ctx.workspaceId, actor, quote.project);
      if (quote.status !== 'pending_approval') {
        conflict('WHATSAPP_QUOTE_INVALID_TRANSITION', '仅待管理员批准的报价可执行批准');
      }
      if (quote.validUntil.getTime() <= Date.now()) {
        conflict('WHATSAPP_QUOTE_EXPIRED', '该报价已过有效期，请新建版本');
      }
      requireQuoteModel(quote.modelOrOfferingRefs);
      requireCompleteCommercialTerms(quote as unknown as Record<string, unknown>);
      requireNoInternalInfoLeak(quote as unknown as Record<string, unknown>);
      await this.verifyStoredFiles(tx, ctx.workspaceId, quoteVersionId);
      if (Array.isArray(quote.pendingFields) && quote.pendingFields.length > 0) {
        conflict('WHATSAPP_QUOTE_PENDING_FIELDS', '报价仍有未确认字段，不能批准');
      }
      await this.verifyQuoteSourceAndBuyer(tx, ctx.workspaceId, quote);

      const now = new Date();
      // P1-08：锁定报价序列，禁止迟到审批的旧版本反向替代已生效的更高版本
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('purchase-quote-series'), hashtext(${quote.quoteId}))`;
      const newerEffective = await tx.purchaseQuoteVersion.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          quoteId: quote.quoteId,
          revision: { gt: quote.revision },
          status: { in: ['confirmed', 'approved'] },
        },
        select: { id: true, revision: true },
      });
      if (newerEffective) {
        conflict(
          'WHATSAPP_QUOTE_SUPERSEDED_BY_NEWER',
          `已存在更新的生效版本（v${newerEffective.revision}），不能再批准旧版本覆盖新版本。`,
        );
      }

      const updated = await tx.purchaseQuoteVersion.updateMany({
        where: { workspaceId: ctx.workspaceId, id: quote.id, status: 'pending_approval' },
        data: {
          status: 'approved',
          approvedByMembershipId: actor.id,
          approvedAt: now,
        },
      });
      if (updated.count !== 1) {
        conflict('WHATSAPP_QUOTE_INVALID_TRANSITION', '报价状态已变更，请刷新后重试');
      }
      await tx.purchaseQuoteVersion.updateMany({
        where: {
          workspaceId: ctx.workspaceId,
          quoteId: quote.quoteId,
          revision: { lt: quote.revision },
          status: { in: ['confirmed', 'approved'] },
        },
        data: { status: 'superseded', supersededById: quote.id },
      });

      await appendProjectAuditEvent(tx, ctx.workspaceId, quote.projectId, ctx.userId, 'quote_version_approved', {
        quoteVersionId: quote.id,
        quoteId: quote.quoteId,
        revision: quote.revision,
        approvedByMembershipId: actor.id,
      });

      return { id: quote.id, status: 'approved', approvedAt: now.toISOString() };
    });
  }

  async revokeQuoteVersion(ctx: TenantRequestContext, quoteVersionId: string, raw: unknown) {
    if (!uuid.safeParse(quoteVersionId).success) invalid();
    const parsed = revokeQuoteSchema.safeParse(raw);
    if (!parsed.success) invalid();

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const space = await lockScope(tx, ctx.workspaceId);
      requireActive(space.purchaseMode?.mode);
      const actor = await actorForWrite(tx, ctx);

      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId: ctx.workspaceId, id: quoteVersionId },
        include: {
          project: {
            include: {
              owner: { select: { status: true, user: { select: { status: true } } } },
              events: { orderBy: { version: 'asc' } },
              links: { where: { active: true }, include: { source: true } },
            },
          },
        },
      });
      if (!quote) missing();
      await this.requireWritableProject(tx, ctx.workspaceId, actor, quote.project);
      if (quote.status === 'revoked') {
        return { id: quote.id, status: 'revoked' };
      }

      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('purchase-quote-series'), hashtext(${quote.quoteId}))`;
      const now = new Date();
      const updated = await tx.purchaseQuoteVersion.updateMany({
        where: { workspaceId: ctx.workspaceId, id: quote.id, status: { not: 'revoked' } },
        data: {
          status: 'revoked',
          revokedByMembershipId: actor.id,
          revokedAt: now,
          revokeReason: parsed.data.reason,
        },
      });
      if (updated.count === 0) {
        return { id: quote.id, status: 'revoked' };
      }

      await appendProjectAuditEvent(tx, ctx.workspaceId, quote.projectId, ctx.userId, 'quote_version_revoked', {
        quoteVersionId: quote.id,
        quoteId: quote.quoteId,
        revision: quote.revision,
        reason: parsed.data.reason,
      });

      return { id: quote.id, status: 'revoked', revokedAt: now.toISOString() };
    });
  }

  /**
   * 报价提交前轻量鉴权与附件元数据读取（零解密、零状态泄露）：
   * 先核验发件人活跃成员与当前项目写入/发送权限，再返回明文附件元数据供请求摘要与上限校验。
   */
  async inspectQuoteAttachmentsForSubmit(
    actor: { workspaceId: string; userId: string },
    quoteVersionId: string,
    purpose: 'submit' | 'replay' = 'submit',
  ): Promise<{
    quoteVersionId: string;
    attachments: Array<{ filename: string; mimeType: string; byteLength: number; sha256: string }>;
  }> {
    if (!uuid.safeParse(quoteVersionId).success) {
      throw new ConflictException({
        error: {
          code: 'WHATSAPP_QUOTE_NOT_FOUND',
          message: '未找到关联的单客报价版本，请重新选择。',
          issues: [],
          recoveryActions: ['select_quote'],
        },
      });
    }
    return this.prisma.withWorkspace(actor.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: actor.workspaceId,
          userId: actor.userId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true, role: true },
      });
      if (!me) {
        throw new ConflictException({
          error: {
            code: 'WHATSAPP_ACTOR_MEMBERSHIP_INACTIVE',
            message: '当前账号已不再是有效工作空间成员，无法继续对外发送。',
            issues: [],
            recoveryActions: ['refresh_session'],
          },
        });
      }
      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId: actor.workspaceId, id: quoteVersionId },
        select: {
          id: true,
          project: { select: PROJECT_OWNER_SELECT },
          attachments: {
            orderBy: { ordinal: 'asc' },
            select: {
              originalFilename: true,
              verifiedMimeType: true,
              byteLength: true,
              sha256: true,
            },
          },
        },
      });
      if (!quote) {
        throw new ConflictException({
          error: {
            code: 'WHATSAPP_QUOTE_NOT_FOUND',
            message: '未找到关联的单客报价版本，请重新选择。',
            issues: [],
            recoveryActions: ['select_quote'],
          },
        });
      }
      const canInspect = purpose === 'replay' ? canReadPurchaseProjectQuotes : canWritePurchaseProject;
      if (!canInspect({ id: me.id, admin: me.role === 'admin' }, quote.project)) {
        throw new ConflictException({
          error: {
            code: 'WHATSAPP_QUOTE_PERMISSION_DENIED',
            message: '当前成员无该采购项目的报价发送权限（需项目负责人或工作空间管理员）。',
            issues: [],
            recoveryActions: [],
            quoteVersionId: quote.id,
          },
        });
      }
      return {
        quoteVersionId: quote.id,
        attachments: quote.attachments.map((att) => ({
          filename: att.originalFilename,
          mimeType: att.verifiedMimeType,
          byteLength: att.byteLength,
          sha256: att.sha256,
        })),
      };
    });
  }

  async readQuoteAttachmentForSend(
    actor: { workspaceId: string; userId: string },
    quoteVersionId: string,
  ): Promise<Array<{ filename: string; mimeType: string; bytes: Buffer; sha256: string }>> {
    const { workspaceId, userId } = actor;
    const rows = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId,
          userId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true, role: true },
      });
      if (!me) {
        throw new ConflictException({
          error: {
            code: 'WHATSAPP_ACTOR_MEMBERSHIP_INACTIVE',
            message: '当前账号已不再是有效工作空间成员，无法继续对外发送。',
            issues: [],
            recoveryActions: ['refresh_session'],
          },
        });
      }
      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId, id: quoteVersionId },
        include: {
          project: { select: { id: true, buyerId: true, sellerCompanyId: true, ...PROJECT_OWNER_SELECT } },
        },
      });
      if (!quote) {
        throw new ConflictException({
          error: {
            code: 'WHATSAPP_QUOTE_NOT_FOUND',
            message: '未找到关联的单客报价版本，请重新选择。',
            issues: [],
            recoveryActions: ['select_quote'],
          },
        });
      }
      if (!canWritePurchaseProject({ id: me.id, admin: me.role === 'admin' }, quote.project)) {
        throw new ConflictException({
          error: {
            code: 'WHATSAPP_QUOTE_PERMISSION_DENIED',
            message: '当前成员无该采购项目的报价发送权限（需项目负责人或工作空间管理员）。',
            issues: [],
            recoveryActions: [],
            quoteVersionId: quote.id,
          },
        });
      }
      if (quote.specialDiscount && (quote.status === 'pending_approval' || quote.status === 'confirmed')) {
        conflict('WHATSAPP_SPECIAL_DISCOUNT_APPROVAL_REQUIRED', '特价报价需管理员批准后才可发送附件');
      }
      if (quote.status !== 'confirmed' && quote.status !== 'approved') {
        conflict('WHATSAPP_QUOTE_NOT_CONFIRMED', '该单客报价仍处于草稿或未生效状态，禁止携带报价附件发送');
      }
      if (quote.validUntil.getTime() <= Date.now()) {
        conflict('WHATSAPP_QUOTE_EXPIRED', '该报价版本已过有效期，请新建修订版本后再发送');
      }
      requireQuoteModel(quote.modelOrOfferingRefs);
      requireCompleteCommercialTerms(quote as unknown as Record<string, unknown>);
      requireNoInternalInfoLeak(quote as unknown as Record<string, unknown>);
      if (Array.isArray(quote.pendingFields) && quote.pendingFields.length > 0) {
        conflict('WHATSAPP_QUOTE_PENDING_FIELDS', '该报价版本仍有未确认条款，禁止携带报价附件发送');
      }
      await this.verifyQuoteSourceAndBuyer(tx, workspaceId, quote);
      return tx.purchaseQuoteAttachment.findMany({
        where: { workspaceId, quoteVersionId },
        orderBy: { ordinal: 'asc' },
      });
    });
    return rows.map((row) => {
      const base64 = this.crypto.decryptSecret(
        workspaceId,
        row.contentCiphertext,
        QUOTE_ATTACHMENT_PURPOSE,
      );
      const file = {
        filename: row.originalFilename,
        mimeType: row.verifiedMimeType,
        bytes: Buffer.from(base64, 'base64'),
        sha256: row.sha256,
      };
      if (containsInternalAttachmentInfo(file)) rejectInternalInfo();
      return file;
    });
  }

  async downloadQuoteAttachment(
    ctx: TenantRequestContext,
    quoteVersionId: string,
    attachmentId: string,
  ) {
    if (!uuid.safeParse(quoteVersionId).success || !uuid.safeParse(attachmentId).success) invalid();
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const me = await tx.membership.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          userId: ctx.userId,
          status: 'active',
          user: { status: 'active' },
          workspace: { status: 'ACTIVE' },
        },
        select: { id: true, role: true },
      });
      if (!me) forbidden();
      const attachment = await tx.purchaseQuoteAttachment.findFirst({
        where: { workspaceId: ctx.workspaceId, quoteVersionId, id: attachmentId },
        include: {
          quoteVersion: { include: { project: { select: PROJECT_OWNER_SELECT } } },
        },
      });
      if (!attachment) missing();
      if (!this.canReadProject({ id: me.id, admin: me.role === 'admin' }, attachment.quoteVersion.project)) {
        forbidden();
      }
      const base64 = this.crypto.decryptSecret(
        ctx.workspaceId,
        attachment.contentCiphertext,
        QUOTE_ATTACHMENT_PURPOSE,
      );
      return {
        filename: attachment.originalFilename,
        mimeType: attachment.verifiedMimeType,
        bytes: Buffer.from(base64, 'base64'),
      };
    });
  }

  async recordExternalDispatch(ctx: TenantRequestContext, quoteVersionId: string, raw: unknown) {
    if (!uuid.safeParse(quoteVersionId).success) invalid();
    const parsed = externalRecordSchema.safeParse(raw);
    if (!parsed.success) invalid();
    const input = parsed.data;

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const space = await lockScope(tx, ctx.workspaceId);
      requireActive(space.purchaseMode?.mode);
      const actor = await actorForWrite(tx, ctx);

      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId: ctx.workspaceId, id: quoteVersionId },
        include: {
          project: {
            include: {
              owner: { select: { status: true, user: { select: { status: true } } } },
              events: { orderBy: { version: 'asc' } },
              links: { where: { active: true }, include: { source: true } },
            },
          },
        },
      });
      if (!quote) missing();
      if (!this.canReadProject(actor, quote.project)) forbidden();
      const requestDigest = digest([
        'external',
        quote.id,
        actor.id,
        quote.conversationId,
        quote.recipientBindingHash,
        input.externalChannelNote,
      ]);

      // P1-10：幂等重放严格校验原报价版本、操作人和请求摘要
      const existing = await tx.purchaseQuoteDispatch.findUnique({
        where: {
          workspaceId_idempotencyKey: {
            workspaceId: ctx.workspaceId,
            idempotencyKey: input.idempotencyKey,
          },
        },
      });
      if (existing?.state === 'external_recorded' && existing.quoteVersionId === quote.id &&
          existing.actorMembershipId === actor.id && existing.requestDigest === requestDigest &&
          (!input.conversationId || input.conversationId === quote.conversationId) &&
          (!input.recipientBindingHash || input.recipientBindingHash === quote.recipientBindingHash)) {
        return { id: existing.id, state: existing.state };
      }

      await this.requireWritableProject(tx, ctx.workspaceId, actor, quote.project);
      if (existing) {
        conflict('WHATSAPP_QUOTE_DISPATCH_IDEMPOTENCY_CONFLICT', '相同请求编号已用于其他报价或内容');
      }
      if (quote.specialDiscount && (quote.status === 'pending_approval' || quote.status === 'confirmed')) {
        conflict('WHATSAPP_SPECIAL_DISCOUNT_APPROVAL_REQUIRED', '特价报价须经管理员批准后才可补记外部发送');
      }
      if (quote.status !== 'confirmed' && quote.status !== 'approved') {
        conflict('WHATSAPP_QUOTE_NOT_CONFIRMED', '仅已确认或已批准的报价版本可补记外部发送');
      }
      if (quote.validUntil.getTime() <= Date.now()) {
        conflict('WHATSAPP_QUOTE_EXPIRED', '该报价版本已过有效期，不能补记外部发送');
      }
      requireQuoteModel(quote.modelOrOfferingRefs);
      requireCompleteCommercialTerms(quote as unknown as Record<string, unknown>);
      requireNoInternalInfoLeak(quote as unknown as Record<string, unknown>);
      await this.verifyStoredFiles(tx, ctx.workspaceId, quoteVersionId);
      if (Array.isArray(quote.pendingFields) && quote.pendingFields.length > 0) {
        conflict('WHATSAPP_QUOTE_PENDING_FIELDS', '报价仍有未确认字段，不能补记外部发送');
      }
      if (input.conversationId && input.conversationId !== quote.conversationId) {
        conflict('WHATSAPP_QUOTE_RECIPIENT_MISMATCH', '外部补记会话与报价绑定会话不一致');
      }
      if (input.recipientBindingHash && input.recipientBindingHash !== quote.recipientBindingHash) {
        conflict('WHATSAPP_QUOTE_RECIPIENT_MISMATCH', '外部补记收件人与报价绑定对象不一致');
      }
      await this.verifyQuoteSourceAndBuyer(tx, ctx.workspaceId, quote);

      // P1-10：外部发送不虚构连接代次（connectionGeneration = null），渠道账号沿用报价原记录
      const created = await tx.purchaseQuoteDispatch.create({
        data: {
          workspaceId: ctx.workspaceId,
          quoteVersionId: quote.id,
          actorMembershipId: actor.id,
          conversationId: quote.conversationId,
          channelAccountId: quote.channelAccountId ?? null,
          connectionGeneration: null,
          recipientBindingHash: quote.recipientBindingHash,
          actualBodyHash: quote.termsDigest,
          attachmentManifestHash: quote.attachmentManifestDigest,
          idempotencyKey: input.idempotencyKey,
          requestDigest,
          state: 'external_recorded',
          externalChannelNote: input.externalChannelNote,
          lastObservedAt: new Date(),
        },
      });

      await appendProjectAuditEvent(
        tx,
        ctx.workspaceId,
        quote.projectId,
        ctx.userId,
        'quote_external_recorded',
        { quoteVersionId: quote.id, dispatchId: created.id, note: input.externalChannelNote },
      );

      return { id: created.id, state: created.state };
    });
  }

  async markCustomerConfirmed(ctx: TenantRequestContext, dispatchId: string) {
    if (!uuid.safeParse(dispatchId).success) invalid();
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const space = await lockScope(tx, ctx.workspaceId);
      requireActive(space.purchaseMode?.mode);
      const actor = await actorForWrite(tx, ctx);

      const dispatch = await tx.purchaseQuoteDispatch.findFirst({
        where: { workspaceId: ctx.workspaceId, id: dispatchId },
        include: {
          quoteVersion: {
            include: {
              project: {
                include: { owner: { select: { status: true, user: { select: { status: true } } } } },
              },
            },
          },
        },
      });
      if (!dispatch) missing();
      if (!this.canReadProject(actor, dispatch.quoteVersion.project)) forbidden();
      if (!dispatch.customerConfirmedAt) {
        await this.requireWritableProject(tx, ctx.workspaceId, actor, dispatch.quoteVersion.project);
      }
      if (dispatch.state !== 'device_submitted' && dispatch.state !== 'external_recorded') {
        conflict('WHATSAPP_QUOTE_DISPATCH_NOT_SENT', '仅明确已发出或已补记外部发出的报价可标记客户确认收到');
      }

      const now = dispatch.customerConfirmedAt ?? new Date();
      if (!dispatch.customerConfirmedAt) {
        await tx.purchaseQuoteDispatch.updateMany({
          where: { workspaceId: ctx.workspaceId, id: dispatch.id },
          data: { customerConfirmedAt: now, lastObservedAt: now },
        });
      }
      return { id: dispatch.id, customerConfirmedAt: now.toISOString() };
    });
  }

  async recordQuoteOutcome(ctx: TenantRequestContext, quoteVersionId: string, raw: unknown) {
    if (!uuid.safeParse(quoteVersionId).success) invalid();
    const parsed = recordOutcomeSchema.safeParse(raw);
    if (!parsed.success) invalid();
    const input = parsed.data;
    if (input.reminder) {
      assertValidTimeZone(input.reminder.timeZone);
    }

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const space = await lockScope(tx, ctx.workspaceId);
      requireActive(space.purchaseMode?.mode);
      const actor = await actorForWrite(tx, ctx);

      const quote = await tx.purchaseQuoteVersion.findFirst({
        where: { workspaceId: ctx.workspaceId, id: quoteVersionId },
        include: {
          project: {
            include: {
              owner: { select: { status: true, user: { select: { status: true } } } },
              events: { orderBy: { version: 'asc' } },
              links: { where: { active: true }, include: { source: true } },
            },
          },
        },
      });
      if (!quote) missing();
      if (!this.canReadProject(actor, quote.project)) forbidden();
      // The command, actor and digest must identify the original event. A dispatch
      // already linked to some event is not sufficient to replay a new command.
      const expectedDigest = digest([
        'quote',
        ctx.userId,
        quote.projectId,
        quote.id,
        input.dispatchId,
        input.evidence,
      ]);

      const existingEvent = await tx.purchaseEvent.findUnique({
        where: { workspaceId_commandId: { workspaceId: ctx.workspaceId, commandId: input.commandId } },
        select: { id: true, projectId: true, actorId: true, digest: true, kind: true, detail: true },
      });
      const requireOutcomeWrite = async () => {
        await this.requireWritableProject(tx, ctx.workspaceId, actor, quote.project);
        if (!quote.project.buyerId || quote.project.buyerId !== quote.buyerId) {
          conflict('WHATSAPP_QUOTE_BUYER_MISMATCH', '采购项目买方已变更，原报价记录不能迁移登记至当前买方');
        }
        if (quote.project.sellerCompanyId !== quote.sellerCompanyId) {
          conflict('WHATSAPP_QUOTE_SERIES_MISMATCH', '采购项目卖方与原报价不一致，不能登记该报价进展');
        }
      };
      // A later command may reuse the original quote event. Its receipt
      // belongs to the command, not to a second project revision.
      const receiptDigest = digest(['quote_outcome_receipt', actor.id, expectedDigest, input.reminder ?? null]);
      if (existingEvent?.kind === 'quote_outcome_receipt') {
        if (existingEvent.actorId !== ctx.userId || existingEvent.digest !== receiptDigest) {
          await requireOutcomeWrite();
          conflict('PURCHASE_COMMAND_CONFLICT', '相同请求编号已用于其他采购项目或报价操作');
        }
        const receipt = z.strictObject({projectId: uuid, eventId: uuid, reminderId: uuid.nullable()})
          .safeParse(existingEvent.detail);
        const original = await tx.purchaseQuoteDispatch.findFirst({
          where: {workspaceId: ctx.workspaceId, id: input.dispatchId, quoteVersionId: quote.id},
          select: {purchaseEventId: true},
        });
        if (!receipt.success || receipt.data.projectId !== quote.projectId ||
            receipt.data.eventId !== original?.purchaseEventId || !!receipt.data.reminderId !== !!input.reminder) {
          conflict('PURCHASE_COMMAND_CONFLICT', '原操作回执与报价记录不一致，请核对原发送记录');
        }
        return receipt.data;
      }
      if (!existingEvent || existingEvent.projectId !== quote.projectId || existingEvent.kind !== 'quote' ||
          existingEvent.actorId !== ctx.userId || existingEvent.digest !== expectedDigest) {
        await requireOutcomeWrite();
        if (existingEvent) {
          conflict('PURCHASE_COMMAND_CONFLICT', '相同请求编号已用于其他采购项目或报价操作');
        }
      }

      const dispatch = await tx.purchaseQuoteDispatch.findFirst({
        where: { workspaceId: ctx.workspaceId, id: input.dispatchId, quoteVersionId: quote.id },
      });
      if (!dispatch) missing();
      if (dispatch.state !== 'device_submitted' && dispatch.state !== 'external_recorded') {
        conflict(
          'WHATSAPP_QUOTE_RESULT_NOT_CONFIRMED',
          '该次报价发送结果尚未确认成功（未知/部分失败/待处理），不能登记为已报价。请先核对实际发送结果。',
        );
      }

      if (existingEvent && dispatch.purchaseEventId !== existingEvent.id) {
        conflict('PURCHASE_COMMAND_CONFLICT', '该采购事件与报价发送记录不一致');
      }
      let eventId = existingEvent?.id ?? dispatch.purchaseEventId;

      if (!eventId) {
        const occurredAt = dispatch.deviceSubmittedAt ?? dispatch.createdAt;
        if (occurredAt.getTime() > Date.now() + 60_000) {
          conflict('PURCHASE_INVALID_TIME', '报价发生时间不能晚于当前时间');
        }

        const nextVersion = quote.project.version + 1;
        const candidateDetail: Prisma.InputJsonObject = {
          outcome: 'quote',
          evidence: input.evidence,
          quoteVersionId: quote.id,
          quoteRevision: quote.revision,
          dispatchId: dispatch.id,
          sourceKind: dispatch.state === 'external_recorded' ? 'external' : 'whatsapp_device',
        };
        const candidateEventId = randomUUID();

        // 直接复用现行 replayPurchase 引擎校验状态机、接手前置、买方一致性与发生时间顺序
        const sources = quote.project.links.map(link => link.source);
        let replayedState: string;
        try {
          const replayed = replayPurchase(
            {
              id: quote.project.id,
              buyerId: quote.project.buyerId,
              state: quote.project.state,
              sourceIds: quote.project.links.map((l) => l.sourceId),
              events: [
                ...quote.project.events,
                {
                  id: candidateEventId,
                  version: nextVersion,
                  kind: 'quote',
                  occurredAt,
                  detail: candidateDetail,
                },
              ],
            },
            sources,
          );
          await requireOutcomeSource(tx, ctx.workspaceId, actor, sources, replayed.outcomeSourceId);
          replayedState = replayed.state;
        } catch (err) {
          if (err instanceof PurchaseResultError) conflict(err.code, err.message);
          throw err;
        }

        const updated = await tx.purchaseProject.updateMany({
          where: { workspaceId: ctx.workspaceId, id: quote.projectId, version: quote.project.version },
          data: { version: nextVersion, state: replayedState },
        });
        if (updated.count !== 1) conflict('PURCHASE_VERSION_CONFLICT', '采购项目已更新，请刷新后重试');

        // 写入现行采购规则识别的标准 kind='quote' 事件，绝不计入成交额（无 amount / transactionRef）
        const event = await tx.purchaseEvent.create({
          data: {
            id: candidateEventId,
            workspaceId: ctx.workspaceId,
            projectId: quote.projectId,
            commandId: input.commandId,
            digest: expectedDigest,
            actorId: ctx.userId,
            kind: 'quote',
            version: nextVersion,
            occurredAt,
            detail: candidateDetail,
          },
          select: { id: true },
        });
        eventId = event.id;
        await tx.purchaseQuoteDispatch.updateMany({
          where: { workspaceId: ctx.workspaceId, id: dispatch.id },
          data: { purchaseEventId: eventId, lastObservedAt: new Date() },
        });
      }

      let reminderId: string | null = null;
      if (input.reminder) {
        const dueAt = new Date(input.reminder.dueAt);
        if (Number.isNaN(dueAt.getTime())) invalid();
        const existingReminder = await tx.chatPersonalReminder.findUnique({
          where: {
            workspaceId_membershipId_commandId: {
              workspaceId: ctx.workspaceId,
              membershipId: actor.id,
              commandId: input.reminder.commandId,
            },
          },
          select: {
            id: true,
            conversationId: true,
            messageId: true,
            messageExcerpt: true,
            projectId: true,
            quoteVersionId: true,
            dueAt: true,
            timeZone: true,
            originalDueAt: true,
            originalTimeZone: true,
            note: true,
            version: true,
          },
        });
        if (existingReminder) {
          const origDue = existingReminder.originalDueAt ?? existingReminder.dueAt;
          const origTz = existingReminder.originalTimeZone ?? existingReminder.timeZone;
          if (
            existingReminder.conversationId !== quote.conversationId ||
            existingReminder.projectId !== quote.projectId ||
            existingReminder.quoteVersionId !== quote.id ||
            existingReminder.messageId !== (input.reminder.messageId ?? null) ||
            existingReminder.messageExcerpt !== (input.reminder.messageExcerpt ?? null) ||
            origDue.getTime() !== dueAt.getTime() ||
            origTz !== input.reminder.timeZone ||
            ((existingReminder.version === 1 || !canWritePurchaseProject(actor, quote.project)) &&
              existingReminder.note !== input.reminder.note)
          ) {
            conflict('REMINDER_COMMAND_CONFLICT', '相同提醒请求编号已用于其他会话或提醒内容');
          }
          reminderId = existingReminder.id;
        } else {
          // An existing outcome does not grant permission to add a reminder.
          if (existingEvent) await requireOutcomeWrite();
          const createdReminder = await tx.chatPersonalReminder.create({
            data: {
              workspaceId: ctx.workspaceId,
              membershipId: actor.id,
              conversationId: quote.conversationId,
              messageId: input.reminder.messageId ?? null,
              messageExcerpt: input.reminder.messageExcerpt ?? null,
              projectId: quote.projectId,
              quoteVersionId: quote.id,
              dueAt,
              timeZone: input.reminder.timeZone,
              originalDueAt: dueAt,
              originalTimeZone: input.reminder.timeZone,
              rescheduleHistory: [],
              note: input.reminder.note,
              commandId: input.reminder.commandId,
            },
            select: { id: true },
          });
          reminderId = createdReminder.id;
        }
      }

      const receipt = { projectId: quote.projectId, eventId, reminderId };
      if (!existingEvent && dispatch.purchaseEventId) {
        // Keep the command and any new reminder atomic. The null project/version
        // pair excludes the receipt from project history and financial replay.
        await tx.purchaseEvent.create({ data: {
          workspaceId: ctx.workspaceId, commandId: input.commandId, actorId: ctx.userId,
          kind: 'quote_outcome_receipt', occurredAt: new Date(), digest: receiptDigest, detail: receipt,
        } });
      }
      return receipt;
    });
  }
}
