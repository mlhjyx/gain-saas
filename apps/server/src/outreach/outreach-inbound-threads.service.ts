import {
  mailboxSnapshot, readableThreadReferences, threadHistory, threadLabelFields, verifyAfterHydration,
  type MailboxSnapshot,
} from './sent-history.js';
import { mailboxReadScope, type MailboxContentScope } from './mailbox-content.js';
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { z } from 'zod';
import type { AppConfig } from '../config/configuration.js';
import { followupRecord, followupUuid, lockFollowupProjection } from '../followup/delivery-projection.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { resolveMemberLeadAssignment } from '../followup/member-lead-access.js';
import { visiblePurchaseProjectWhere } from '../purchases/purchase-sources.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { PrismaService } from '../shared/prisma.service.js';
import {
  ContactAvatarsService,
  INBOUND_THREAD_AVATAR_MESSAGE_CAP,
  type ContactAvatarView,
} from '../tenant/contact-avatars.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';

export type InboundOriginKind =
  | 'offsite_first_inquiry'
  | 'possible_outbound_reply'
  | 'legacy_pending'
  | 'unmatched_bounce'
  | 'unmatched_complaint';

export type InboundAttributionTargetKind =
  | 'unassigned'
  | 'qualified_lead'
  | 'purchase_buyer'
  | 'offsite_customer';

export type InboundAssignedVia = 'auto_inbound' | 'inherited_sender' | 'sales_manual';

export type InboundMessageMatchedBy =
  | 'initial'
  | 'header_chain'
  | 'sender_subject'
  | 'sender_mismatch_isolated';

export interface InboundThreadAttributionView {
  targetKind: InboundAttributionTargetKind;
  qualifiedLeadId: string | null;
  leadId: string | null;
  buyerCompanyId: string | null;
  purchaseBuyerId: string | null;
  customerLabel: string | null;
  assignedVia: InboundAssignedVia;
  inheritedFromThreadId: string | null;
  linkedSendId: string | null;
  version: number;
  assignedByEmail: string | null;
  assignedAt: string | null;
  lastReason: string | null;
}

export interface InboundOutboundCandidateView {
  sendId: string;
  mailboxAddress: string;
  sentAt: string | null;
  subject: string | null;
  companyName: string | null;
  qualifiedLeadId: string | null;
  leadId: string | null;
  buyerCompanyId: string | null;
  canLink: boolean;
}

export interface InboundThreadSummaryView {
  externalHistory?: { id: string; sentAt: Date; kind: string }[];
  externallyAnswered?: boolean;
  id: string;
  originKind: InboundOriginKind;
  /** 仅当核验无历史外发（offsite_first_inquiry）时为 false；有疑似外发时为 true；历史遗留待认领未知为 null。 */
  hasOutboundHistory: boolean | null;
  hasDiscoveryTask: boolean | null;
  hasEngineAdoption: false;
  mailboxAddress: string | null;
  senderEmail: string | null;
  senderName: string | null;
  relayFromEmail: string | null;
  isSharedSender: boolean;
  subject: string | null;
  latestSnippet: string | null;
  latestKind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  latestClassification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  workspaceSuppressed: boolean;
  outboundCandidateCount: number;
  messageCount: number;
  firstMessageAt: string;
  latestMessageAt: string;
  headerRefMismatch: boolean;
  headerRefThreadId: string | null;
  contactAvatar?: ContactAvatarView | null;
  attribution: InboundThreadAttributionView;
}

export interface InboundThreadListPageView {
  items: InboundThreadSummaryView[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface InboundThreadMessageView {
  id: string;
  arrivedAt: string;
  senderEmail: string | null;
  senderName: string | null;
  relayFromEmail: string | null;
  subject: string | null;
  excerpt: string | null;
  kind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  classification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  replyIntent: string | null;
  workspaceSuppressed: boolean;
  matchedBy: InboundMessageMatchedBy;
}

export interface InboundThreadAuditEntryView {
  id: string;
  action:
    | 'outreach.inbound_thread.attributed'
    | 'outreach.inbound_thread.reassigned'
    | 'outreach.inbound_thread.unassigned'
    | 'outreach.inbound_thread.inherited'
    | 'outreach.inbound_thread.suppressed';
  at: string;
  actorId: string;
  actorEmail: string | null;
  actorRole: string | null;
  previousTargetKind: InboundAttributionTargetKind;
  previousCustomerLabel: string | null;
  nextTargetKind: InboundAttributionTargetKind;
  nextCustomerLabel: string | null;
  reason: string | null;
  version: number | null;
}

export interface InboundThreadDetailView extends InboundThreadSummaryView {
  canReassign: boolean;
  cannotReassignReason: string | null;
  outboundCandidates: InboundOutboundCandidateView[];
  messages: InboundThreadMessageView[];
  auditHistory: InboundThreadAuditEntryView[];
  relatedPurchaseProjects: Array<{ id: string; title: string; state: string; buyerName: string | null }>;
}

export interface InboundAttributionTargetsView {
  qualifiedLeads: Array<{
    qualifiedLeadId: string;
    leadId: string;
    buyerCompanyId: string | null;
    companyName: string;
    domain: string | null;
    country: string | null;
  }>;
  purchaseBuyers: Array<{
    purchaseBuyerId: string;
    name: string;
    canonicalId: string | null;
  }>;
  offsiteCustomers: Array<{
    customerLabel: string;
    threadCount: number;
  }>;
  more: boolean;
}

const CONTROL_CHAR_RE = /[\u0000-\u0008\u000b-\u001f\u007f]/u;

export const listInboundThreadsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(10_000).optional(),
  status: z.enum(['all', 'unassigned', 'attributed']).optional(),
  origin: z.enum(['all', 'offsite_first_inquiry', 'possible_outbound_reply', 'legacy_pending']).optional(),
  q: z.string().trim().max(160).optional(),
});

export const updateInboundAttributionSchema = z
  .strictObject({
    expectedVersion: z.number().int().min(0).max(2_147_483_646),
    targetKind: z.enum(['unassigned', 'qualified_lead', 'purchase_buyer', 'offsite_customer']),
    qualifiedLeadId: z.string().uuid().optional(),
    purchaseBuyerId: z.string().uuid().optional(),
    linkedSendId: z.string().uuid().optional(),
    customerLabel: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .refine((s) => !CONTROL_CHAR_RE.test(s), '客户名称包含非法控制字符')
      .optional(),
    reason: z
      .string()
      .trim()
      .min(1, '请填写归属或纠正说明')
      .max(500)
      .refine((s) => !CONTROL_CHAR_RE.test(s), '说明包含非法控制字符'),
  })
  .superRefine((val, ctx) => {
    if (val.linkedSendId && val.targetKind === 'unassigned') {
      ctx.addIssue({ code: 'custom', path: ['linkedSendId'], message: '解除归属时不能同时指定关联外发' });
      return;
    }
    if (val.linkedSendId) return;
    if (val.targetKind === 'qualified_lead' && !val.qualifiedLeadId) {
      ctx.addIssue({ code: 'custom', path: ['qualifiedLeadId'], message: '请选择要关联的线索' });
    }
    if (val.targetKind === 'purchase_buyer' && !val.purchaseBuyerId) {
      ctx.addIssue({ code: 'custom', path: ['purchaseBuyerId'], message: '请选择要关联的采购买家' });
    }
    if (val.targetKind === 'offsite_customer' && !val.customerLabel) {
      ctx.addIssue({ code: 'custom', path: ['customerLabel'], message: '请填写站外客户名称' });
    }
  });

export type UpdateInboundAttributionInput = z.infer<typeof updateInboundAttributionSchema>;

const ATTRIBUTION_AUDIT_ACTIONS = [
  'outreach.inbound_thread.attributed',
  'outreach.inbound_thread.reassigned',
  'outreach.inbound_thread.unassigned',
  'outreach.inbound_thread.inherited',
  'outreach.inbound_thread.suppressed',
] as const;

type DecodedPendingPayload = {
  from: string[];
  relayFrom: string | null;
  fromName: string | null;
  subject: string | null;
  excerpt: string | null;
  kind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  classification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  replyIntent: string | null;
  workspaceSuppressed: boolean;
  matchedBy: InboundMessageMatchedBy;
};

function parseOriginKind(raw: unknown, hasAttributionRow: boolean): InboundOriginKind {
  if (!hasAttributionRow) return 'legacy_pending';
  if (
    raw === 'offsite_first_inquiry' ||
    raw === 'possible_outbound_reply' ||
    raw === 'legacy_pending' ||
    raw === 'unmatched_bounce' ||
    raw === 'unmatched_complaint'
  ) {
    return raw;
  }
  return 'legacy_pending';
}

function parseKind(raw: unknown): DecodedPendingPayload['kind'] {
  if (raw === 'BOUNCE' || raw === 'UNSUBSCRIBE' || raw === 'COMPLAINT' || raw === 'REPLY') return raw;
  return 'REPLY';
}

function parseClassification(raw: unknown): DecodedPendingPayload['classification'] {
  if (
    raw === 'POSITIVE' ||
    raw === 'NEUTRAL' ||
    raw === 'NEGATIVE' ||
    raw === 'DELETION_REQUEST' ||
    raw === 'OUT_OF_OFFICE' ||
    raw === 'UNKNOWN'
  ) {
    return raw;
  }
  return 'UNKNOWN';
}

function parseMatchedBy(raw: unknown): InboundMessageMatchedBy {
  if (
    raw === 'initial' ||
    raw === 'header_chain' ||
    raw === 'sender_subject' ||
    raw === 'sender_mismatch_isolated'
  ) {
    return raw;
  }
  return 'initial';
}

function parseTargetKind(raw: unknown): InboundAttributionTargetKind {
  if (
    raw === 'unassigned' ||
    raw === 'qualified_lead' ||
    raw === 'purchase_buyer' ||
    raw === 'offsite_customer'
  ) {
    return raw;
  }
  return 'unassigned';
}

function parseAssignedVia(raw: unknown): InboundAssignedVia {
  if (raw === 'auto_inbound' || raw === 'inherited_sender' || raw === 'sales_manual') return raw;
  return 'auto_inbound';
}

function decodePendingPayload(
  followup: FollowupMailLinksService | undefined,
  workspaceId: string,
  ciphertext: string | null,
): DecodedPendingPayload {
  const raw = followup?.decryptPendingContent(workspaceId, ciphertext);
  const from = Array.isArray(raw?.from)
    ? raw.from.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    : [];
  const excerptRaw = typeof raw?.excerpt === 'string' ? raw.excerpt.trim() : '';
  return {
    from,
    relayFrom: typeof raw?.relayFrom === 'string' && raw.relayFrom.trim() ? raw.relayFrom.trim() : null,
    fromName: typeof raw?.fromName === 'string' && raw.fromName.trim() ? raw.fromName.trim() : null,
    subject: typeof raw?.subject === 'string' && raw.subject.trim() ? raw.subject.trim() : null,
    excerpt: excerptRaw || null,
    kind: parseKind(raw?.kind),
    classification: parseClassification(raw?.classification),
    replyIntent: typeof raw?.replyIntent === 'string' && raw.replyIntent.trim() ? raw.replyIntent.trim() : null,
    workspaceSuppressed: raw?.workspaceSuppressed === true,
    matchedBy: parseMatchedBy(raw?.matchedBy),
  };
}

function buildTargetSignature(target: {
  targetKind: InboundAttributionTargetKind;
  qualifiedLeadId: string | null;
  purchaseBuyerId: string | null;
  customerLabel: string | null;
  linkedSendId?: string | null;
}): string {
  const sendSuffix = target.linkedSendId ? `#send:${target.linkedSendId}` : '';
  if (target.targetKind === 'unassigned') return 'unassigned';
  if (target.targetKind === 'qualified_lead') return `qualified_lead:${target.qualifiedLeadId ?? ''}${sendSuffix}`;
  if (target.targetKind === 'purchase_buyer') return `purchase_buyer:${target.purchaseBuyerId ?? ''}${sendSuffix}`;
  return `offsite_customer:${(target.customerLabel ?? '').trim().toLowerCase()}${sendSuffix}`;
}

function extractLeadCompanyRef(snapshot: unknown): {
  companyName: string | null;
  buyerCompanyId: string | null;
  domain: string | null;
  country: string | null;
} {
  const snap = followupRecord(snapshot);
  const ref = followupRecord(snap?.company_ref);
  return {
    companyName: typeof ref?.name === 'string' && ref.name.trim() ? ref.name.trim() : null,
    buyerCompanyId: followupUuid(ref?.canonical_company_id),
    domain: typeof ref?.domain === 'string' && ref.domain.trim() ? ref.domain.trim() : null,
    country: typeof ref?.country === 'string' && ref.country.trim() ? ref.country.trim() : null,
  };
}

type RankedThreadRow = {
  id: string;
  latest_at: Date;
  first_at: Date;
  msg_count: number;
  total_count: number;
};

type ReadScope = MailboxContentScope | null;
type ThreadReferences = Awaited<ReturnType<typeof readableThreadReferences>>;

@Injectable()
export class OutreachInboundThreadsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly followup?: FollowupMailLinksService,
    @Optional() private readonly contactAvatars?: ContactAvatarsService,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}

  private async requireActiveMember(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    userId: string,
  ): Promise<{ id: string; role: string; email: string; isAdmin: boolean }> {
    const [workspace, membership] = await Promise.all([
      tx.workspace.findUnique({ where: { id: workspaceId }, select: { status: true } }),
      tx.membership.findFirst({
        where: { workspaceId, userId, status: 'active', user: { status: 'active' } },
        select: { id: true, role: true, user: { select: { email: true } } },
      }),
    ]);
    if (workspace?.status !== 'ACTIVE' || !membership) {
      throw new ForbiddenException({
        error: { code: 'FORBIDDEN', message: '当前账号无权访问该工作空间的纯入站会话' },
      });
    }
    return {
      id: membership.id,
      role: membership.role,
      email: membership.user.email,
      isAdmin: membership.role === 'admin',
    };
  }

  /**
   * 按 12-15 负责人口径校验成员是否可访问某个采购买家：
   * 管理员放行；有 canonicalId 时复用主线 resolveMemberLeadAssignment；
   * 同时核查直接挂在该买家的采购项目负责人，有负责人则仅本人可访问，无负责人全空间成员可访问。
   */
  private async canMemberAccessPurchaseBuyer(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    userId: string,
    member: { id: string; isAdmin: boolean },
    buyer: { id: string; canonicalId: string | null },
  ): Promise<boolean> {
    if (member.isAdmin) return true;
    if (buyer.canonicalId) {
      const assignment = await resolveMemberLeadAssignment(tx, workspaceId, userId, {
        buyerCompanyId: buyer.canonicalId,
      });
      if (!assignment.canAccessLead) return false;
    }
    const [mine, anyOwned] = await Promise.all([
      tx.purchaseProject.findFirst({
        where: { workspaceId, buyerId: buyer.id, ownerMembershipId: member.id },
        select: { id: true },
      }),
      tx.purchaseProject.findFirst({
        where: { workspaceId, buyerId: buyer.id, ownerMembershipId: { not: null } },
        select: { id: true },
      }),
    ]);
    if (anyOwned && !mine) return false;
    return true;
  }

  /** 判断当前用户是否有权对某会话发起归属、改挂或解除。 */
  private async evaluateReassignPermission(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    userId: string,
    member: { id: string; isAdmin: boolean },
    attr: {
      targetKind: string;
      qualifiedLeadId: string | null;
      leadId: string | null;
      buyerCompanyId: string | null;
      purchaseBuyerId: string | null;
      assignedByUserId: string | null;
    } | null,
  ): Promise<{ canReassign: boolean; reason: string | null }> {
    if (member.isAdmin) return { canReassign: true, reason: null };
    const currentKind = parseTargetKind(attr?.targetKind);
    if (!attr || currentKind === 'unassigned') {
      return { canReassign: true, reason: null };
    }
    // 别人已经做好的归属（含继承自他人归属），只有管理员可以改挂或解除。
    if (!attr.assignedByUserId || attr.assignedByUserId !== userId) {
      return {
        canReassign: false,
        reason: '该会话已有其他成员归属，只有管理员可以改挂或解除',
      };
    }
    // 本人曾归属的会话，若原挂接对象已分配给其他负责人，同样只允许管理员变更。
    if (currentKind === 'qualified_lead') {
      const access = await resolveMemberLeadAssignment(tx, workspaceId, userId, {
        leadId: attr.leadId,
        buyerCompanyId: attr.buyerCompanyId,
      });
      if (!access.canAccessLead) {
        return {
          canReassign: false,
          reason: '当前归属线索已指定其他负责人，只有管理员可以改挂或解除',
        };
      }
    } else if (currentKind === 'purchase_buyer' && attr.purchaseBuyerId) {
      const buyer = await tx.purchaseBuyer.findFirst({
        where: { workspaceId, id: attr.purchaseBuyerId },
        select: { id: true, canonicalId: true },
      });
      if (buyer && !(await this.canMemberAccessPurchaseBuyer(tx, workspaceId, userId, member, buyer))) {
        return {
          canReassign: false,
          reason: '当前归属买家已指定其他负责人，只有管理员可以改挂或解除',
        };
      }
    }
    return { canReassign: true, reason: null };
  }

  private async loadOutboundCandidates(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    userId: string,
    member: { id: string; isAdmin: boolean },
    candidateSendIds: readonly string[],
    scope: ReadScope,
  ): Promise<InboundOutboundCandidateView[]> {
    const validIds = [...new Set(candidateSendIds.map((id) => followupUuid(id)).filter((id): id is string => Boolean(id)))].slice(0, 5);
    if (!validIds.length) return [];

    const sends = await tx.outreachSend.findMany({
      where: { workspaceId, id: { in: validIds }, ...(scope && { AND: [scope.send] }) },
      select: {
        id: true,
        draftId: true,
        mailboxAddress: true,
        sentAt: true,
        createdAt: true,
      },
    });
    if (!sends.length) return [];

    const draftIds = [...new Set(sends.map((s) => s.draftId))];
    const [drafts, touches] = await Promise.all([
      tx.outreachDraft.findMany({
        where: { workspaceId, id: { in: draftIds } },
        select: { id: true, subject: true, companyName: true },
      }),
      tx.followupTouch.findMany({
        where: { workspaceId, draftId: { in: draftIds } },
        select: {
          draftId: true,
          delivery: {
            select: {
              qualifiedLeadId: true,
              leadId: true,
              engagement: { select: { buyerCompanyId: true } },
            },
          },
        },
      }),
    ]);

    const draftMap = new Map(drafts.map((d) => [d.id, d]));
    const touchByDraftId = new Map(
      touches
        .filter((t): t is typeof t & { draftId: string } => Boolean(t.draftId))
        .map((t) => [t.draftId, t.delivery]),
    );
    const sendMap = new Map(sends.map((s) => [s.id, s]));

    const results: InboundOutboundCandidateView[] = [];
    for (const sendId of validIds) {
      const send = sendMap.get(sendId);
      if (!send) continue;
      const draft = draftMap.get(send.draftId);
      const delivery = touchByDraftId.get(send.draftId);
      const qualifiedLeadId = delivery?.qualifiedLeadId ?? null;
      const leadId = delivery?.leadId ?? null;
      const buyerCompanyId = delivery?.engagement?.buyerCompanyId ?? null;
      let canLink = true;
      if (!member.isAdmin && (leadId || buyerCompanyId)) {
        const access = await resolveMemberLeadAssignment(tx, workspaceId, userId, {
          leadId,
          buyerCompanyId,
        });
        canLink = access.canAccessLead;
      }
      results.push({
        sendId: send.id,
        mailboxAddress: send.mailboxAddress,
        sentAt: (send.sentAt ?? send.createdAt).toISOString(),
        subject: draft?.subject ?? null,
        companyName: draft?.companyName ?? null,
        qualifiedLeadId,
        leadId,
        buyerCompanyId,
        canLink,
      });
    }
    return results;
  }

  private buildSummary(
    workspaceId: string,
    thread: {
      id: string;
      createdAt: Date;
      mailbox: { address: string } | null;
      attribution: {
        originKind: string;
        targetKind: string;
        qualifiedLeadId: string | null;
        leadId: string | null;
        buyerCompanyId: string | null;
        purchaseBuyerId: string | null;
        customerLabel: string | null;
        isSharedSender: boolean;
        encryptedMeta: string | null;
        assignedVia: string;
        inheritedFromThreadId: string | null;
        version: number;
        assignedByUserId: string | null;
        assignedAt: Date | null;
        lastReason: string | null;
      } | null;
      messages: Array<{
        id: string;
        arrivedAt: Date;
        encryptedPendingContent: string | null;
      }>;
    },
    userEmails: ReadonlyMap<string, string>,
    references: ThreadReferences,
    stats?: { messageCount: number; firstMessageAt: Date; latestMessageAt: Date },
  ): {
    summary: InboundThreadSummaryView;
    messages: InboundThreadMessageView[];
    candidateSendIds: string[];
    distinctSenderEmails: string[];
    hasMultiFromMessage: boolean;
  } {
    let hasMultiFromMessage = false;
    const allMessageFromEmails: string[] = [];
    const decodedMessages: InboundThreadMessageView[] = thread.messages.map((msg) => {
      const payload = decodePendingPayload(this.followup, workspaceId, msg.encryptedPendingContent);
      if (payload.from.length !== 1) {
        hasMultiFromMessage = true;
      }
      for (const addr of payload.from) {
        allMessageFromEmails.push(addr);
      }
      return {
        id: msg.id,
        arrivedAt: msg.arrivedAt.toISOString(),
        senderEmail: payload.from[0] ?? null,
        senderName: payload.fromName,
        relayFromEmail: payload.relayFrom,
        subject: payload.subject,
        excerpt: payload.excerpt,
        kind: payload.kind,
        classification: payload.classification,
        replyIntent: payload.replyIntent,
        workspaceSuppressed: payload.workspaceSuppressed,
        matchedBy: payload.matchedBy,
      };
    });
    const first = decodedMessages[0];
    const latest = decodedMessages[decodedMessages.length - 1];
    const attr = thread.attribution;
    const meta = references ? references.meta(attr) : this.followup?.decryptThreadMeta(workspaceId, attr?.encryptedMeta) ?? null;
    const visibleTarget = !references || references.canReadLabel(attr);

    const originKind = parseOriginKind(attr?.originKind, Boolean(attr));
    const hasOutboundHistory: boolean | null =
      originKind === 'offsite_first_inquiry'
        ? false
        : originKind === 'possible_outbound_reply'
          ? true
          : null;
    const hasDiscoveryTask: boolean | null = originKind === 'offsite_first_inquiry' ? false : null;

    const senderEmail =
      (typeof meta?.senderEmail === 'string' && meta.senderEmail) ||
      first?.senderEmail ||
      latest?.senderEmail ||
      null;
    const senderName =
      (typeof meta?.senderName === 'string' && meta.senderName) ||
      first?.senderName ||
      latest?.senderName ||
      null;
    const relayFromEmail =
      (typeof meta?.relayFromEmail === 'string' && meta.relayFromEmail) ||
      latest?.relayFromEmail ||
      first?.relayFromEmail ||
      null;
    const subject =
      latest?.subject ||
      first?.subject ||
      (typeof meta?.initialSubject === 'string' && meta.initialSubject) ||
      null;
    const headerRefMismatch = meta?.headerRefMismatch === true;
    const headerRefThreadId = typeof meta?.headerRefThreadId === 'string' &&
      (!references || references.canReadThread(meta.headerRefThreadId)) ? meta.headerRefThreadId : null;
    const linkedSendId = typeof meta?.linkedSendId === 'string' &&
      (!references || references.canReadSend(meta.linkedSendId)) ? followupUuid(meta.linkedSendId) : null;
    const candidateSendIds = Array.isArray(meta?.candidateSendIds)
      ? meta.candidateSendIds.filter((v): v is string => typeof v === 'string' && Boolean(followupUuid(v))
        && (!references || references.canReadSend(v)))
      : [];
    const workspaceSuppressed = decodedMessages.some((m) => m.workspaceSuppressed);
    const distinctSenderEmails = [
      ...new Set(
        [
          typeof meta?.senderEmail === 'string' ? meta.senderEmail : null,
          ...allMessageFromEmails,
        ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0),
      ),
    ];

    const summary: InboundThreadSummaryView = {
      id: thread.id,
      originKind,
      hasOutboundHistory,
      hasDiscoveryTask,
      hasEngineAdoption: false,
      mailboxAddress: thread.mailbox?.address ?? null,
      senderEmail,
      senderName,
      relayFromEmail,
      isSharedSender: attr?.isSharedSender === true,
      subject,
      latestSnippet: latest?.excerpt ? latest.excerpt.slice(0, 240) : null,
      latestKind: latest?.kind ?? 'REPLY',
      latestClassification: latest?.classification ?? 'UNKNOWN',
      workspaceSuppressed,
      outboundCandidateCount: candidateSendIds.length,
      messageCount: stats?.messageCount ?? decodedMessages.length,
      firstMessageAt: (stats?.firstMessageAt ?? (first ? new Date(first.arrivedAt) : thread.createdAt)).toISOString(),
      latestMessageAt: (stats?.latestMessageAt ?? (latest ? new Date(latest.arrivedAt) : thread.createdAt)).toISOString(),
      headerRefMismatch,
      headerRefThreadId,
      contactAvatar: null,
      attribution: {
        targetKind: parseTargetKind(attr?.targetKind),
        qualifiedLeadId: visibleTarget ? attr?.qualifiedLeadId ?? null : null,
        leadId: visibleTarget ? attr?.leadId ?? null : null,
        buyerCompanyId: visibleTarget ? attr?.buyerCompanyId ?? null : null,
        purchaseBuyerId: visibleTarget ? attr?.purchaseBuyerId ?? null : null,
        customerLabel: visibleTarget ? attr?.customerLabel ?? null : null,
        assignedVia: parseAssignedVia(attr?.assignedVia),
        inheritedFromThreadId: visibleTarget ? attr?.inheritedFromThreadId ?? null : null,
        linkedSendId,
        version: attr?.version ?? 0,
        assignedByEmail: visibleTarget && attr?.assignedByUserId ? (userEmails.get(attr.assignedByUserId) ?? null) : null,
        assignedAt: attr?.assignedAt ? attr.assignedAt.toISOString() : null,
        lastReason: visibleTarget ? attr?.lastReason ?? null : null,
      },
    };
    return { summary, messages: decodedMessages, candidateSendIds, distinctSenderEmails, hasMultiFromMessage };
  }

  private extractThreadAvatarEvidence(
    workspaceId: string,
    encryptedMeta: string | null | undefined,
    rawMessagesInChronologicalOrder: ReadonlyArray<{
      id: string;
      encryptedPendingContent: string | null;
    }>,
    knownMessageCount?: number,
  ): {
    meta: Record<string, unknown> | null;
    messagePayloads: Array<Record<string, unknown>>;
    messageCount: number;
  } | null {
    if (!this.followup) return null;
    if (
      rawMessagesInChronologicalOrder.length === 0 ||
      rawMessagesInChronologicalOrder.length > INBOUND_THREAD_AVATAR_MESSAGE_CAP
    ) {
      return null;
    }
    if (
      typeof knownMessageCount === 'number' &&
      (knownMessageCount < 1 ||
        knownMessageCount > INBOUND_THREAD_AVATAR_MESSAGE_CAP ||
        rawMessagesInChronologicalOrder.length < knownMessageCount)
    ) {
      return null;
    }

    let meta: Record<string, unknown> | null = null;
    if (typeof encryptedMeta === 'string' && encryptedMeta.trim().length > 0) {
      meta = this.followup.decryptThreadMeta(workspaceId, encryptedMeta);
      if (!meta) return null;
    }

    const messagePayloads: Array<Record<string, unknown>> = [];
    for (const msg of rawMessagesInChronologicalOrder) {
      if (typeof msg.encryptedPendingContent !== 'string' || !msg.encryptedPendingContent.trim()) {
        return null;
      }
      const decoded = this.followup.decryptPendingContent(workspaceId, msg.encryptedPendingContent);
      if (!decoded) return null;
      messagePayloads.push(decoded);
    }

    return {
      meta,
      messagePayloads,
      messageCount: Math.max(rawMessagesInChronologicalOrder.length, knownMessageCount ?? 0),
    };
  }

  /**
   * 按最近来信活动时间（MAX(arrived_at) DESC）排序并支持真实分页；
   * 列表仅解密每条会话最新 1 封消息，不截断 200 条创建时间窗口，默认排除未匹配退信/投诉。
   */
  async listPage(
    tenant: OutreachTenant,
    rawQuery: unknown = {},
  ): Promise<InboundThreadListPageView> {
    const parsed = listInboundThreadsQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '纯入站会话查询参数不合法' } });
    }
    const { limit = 20, offset = 0, status = 'all', origin = 'all', q = '' } = parsed.data;
    const search = q.toLowerCase();

    const txResult = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await this.requireActiveMember(tx, tenant.workspaceId, tenant.userId);
      const scope = await mailboxReadScope(tx, tenant, this.config);
      // Keep the same mailbox boundary in the ranking query and its Prisma readback.
      // A deleted mailbox also has a NULL id. Only explicit manual records are unbound.
      const mailboxClause = scope ? Prisma.sql`
        AND ((t.mailbox_id = ANY(${scope.ids}::uuid[]) AND t.mailbox_scope = 'mailbox:' || t.mailbox_id::text)
             OR (t.mailbox_id IS NULL AND t.mailbox_scope = 'manual'))
        AND m.mailbox_id IS NOT DISTINCT FROM t.mailbox_id
        AND m.mailbox_scope = t.mailbox_scope
        AND m.erasure_hold_at IS NULL
        AND (m.retention_until IS NULL OR m.retention_until > ${new Date()})` : Prisma.empty;

      const statusClause =
        status === 'unassigned'
          ? Prisma.sql`AND (a.thread_id IS NULL OR a.target_kind = 'unassigned')`
          : status === 'attributed'
            ? Prisma.sql`AND a.target_kind IS NOT NULL AND a.target_kind <> 'unassigned'`
            : Prisma.empty;

      const originClause =
        origin === 'offsite_first_inquiry'
          ? Prisma.sql`AND a.origin_kind = 'offsite_first_inquiry'`
          : origin === 'possible_outbound_reply'
            ? Prisma.sql`AND a.origin_kind = 'possible_outbound_reply'`
            : origin === 'legacy_pending'
              ? Prisma.sql`AND (a.thread_id IS NULL OR a.origin_kind = 'legacy_pending')`
              : Prisma.sql`AND coalesce(a.origin_kind, 'legacy_pending') NOT IN ('unmatched_bounce', 'unmatched_complaint')`;

      // 有搜索词时因为发件人/主题为租户加密字段，在最近活动的 500 个会话窗口内过滤并分页；无搜索词时直接数据库精确分页。
      const sqlLimit = search ? 500 : limit;
      const sqlOffset = search ? 0 : offset;

      const ranked = await tx.$queryRaw<RankedThreadRow[]>`
        SELECT
          t.id,
          MAX(m.arrived_at) AS latest_at,
          MIN(m.arrived_at) AS first_at,
          COUNT(m.id)::int AS msg_count,
          COUNT(*) OVER()::int AS total_count
        FROM public.followup_thread t
        INNER JOIN public.followup_message m
          ON m.workspace_id = t.workspace_id
         AND m.thread_id = t.id
         AND m.direction = 'inbound'
         AND m.erased_at IS NULL
        LEFT JOIN public.followup_thread_attribution a
          ON a.workspace_id = t.workspace_id
         AND a.thread_id = t.id
        WHERE t.workspace_id = ${tenant.workspaceId}::uuid
          AND t.claim_state = 'pending'
          ${mailboxClause}
          ${statusClause}
          ${originClause}
        GROUP BY t.id
        ORDER BY MAX(m.arrived_at) DESC, t.id DESC
        LIMIT ${sqlLimit}
        OFFSET ${sqlOffset}
      `;

      if (!ranked.length) {
        return {
          page: { items: [] as InboundThreadSummaryView[], total: 0, limit, offset, hasMore: false },
          avatarTargets: [] as import('../tenant/contact-avatars.service.js').PreparedInboundThreadAvatarTarget[],
          snapshot: null,
        };
      }

      const rankedIds = ranked.map((r) => r.id);
      const statsById = new Map(
        ranked.map((r) => [
          r.id,
          {
            messageCount: Number(r.msg_count),
            firstMessageAt: new Date(r.first_at),
            latestMessageAt: new Date(r.latest_at),
          },
        ]),
      );

      const checkAvatars = Boolean(this.contactAvatars?.canReadPersonalAvatars(tenant));
      const threads = await tx.followupThread.findMany({
        where: { workspaceId: tenant.workspaceId, id: { in: rankedIds }, ...(scope && { AND: [scope.thread] }) },
        include: {
          mailbox: { select: { address: true } },
          attribution: true,
          sentRecords: threadHistory(scope?.sent),
          messages: {
            where: { direction: 'inbound', erasedAt: null, ...(scope && { AND: [scope.message] }) },
            orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }],
            take: checkAvatars ? INBOUND_THREAD_AVATAR_MESSAGE_CAP + 1 : 1,
            select: { id: true, arrivedAt: true, encryptedPendingContent: true },
          },
        },
      });
      const threadById = new Map(threads.map((t) => [t.id, t]));
      const references = await readableThreadReferences(
        tx, tenant.workspaceId, scope, this.followup, threads.map(t => t.attribution),
      );

      const userIds = [
        ...new Set(
          threads
            .map((t) => t.attribution?.assignedByUserId)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      const members = userIds.length
        ? await tx.membership.findMany({
            where: { workspaceId: tenant.workspaceId, userId: { in: userIds } },
            select: { userId: true, user: { select: { email: true } } },
          })
        : [];
      const userEmails = new Map(members.map((m) => [m.userId, m.user.email]));

      const orderedSummaries: InboundThreadSummaryView[] = [];
      for (const id of rankedIds) {
        const thread = threadById.get(id);
        if (!thread || (scope && !thread.messages.length)) continue;
        // Preserve exact original list summary semantics (latest 1 message only).
        const { summary } = this.buildSummary(
          tenant.workspaceId,
          { ...thread, messages: thread.messages.slice(0, 1) },
          userEmails,
          references,
          statsById.get(id),
        );
        if (search) {
          const haystack = [
            summary.senderEmail,
            summary.senderName,
            summary.relayFromEmail,
            summary.subject,
            summary.latestSnippet,
            summary.attribution.customerLabel,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!haystack.includes(search)) continue;
        }
        orderedSummaries.push({ ...summary,
          externalHistory: (thread.sentRecords ?? []).map(({ id, sentAt, kind }) => ({ id, sentAt, kind })),
          externallyAnswered: thread.sentRecords?.some(r => r.kind === 'reply' && r.anchorId === thread.messages[0]?.id),
        });
      }

      const prepareTargets = async (items: InboundThreadSummaryView[]) => {
        if (!items.length || !checkAvatars || !this.contactAvatars) return [];
        const verifiedThreads: Array<
          Parameters<ContactAvatarsService['prepareInboundThreadTargetsTx']>[2][number]
        > = [];
        for (const item of items) {
          if (
            item.attribution.targetKind !== 'qualified_lead' &&
            item.attribution.targetKind !== 'purchase_buyer'
          ) {
            continue;
          }
          if (
            item.isSharedSender ||
            item.headerRefMismatch ||
            item.workspaceSuppressed ||
            item.originKind === 'unmatched_bounce' ||
            item.originKind === 'unmatched_complaint'
          ) {
            continue;
          }
          const thread = threadById.get(item.id);
          if (!thread) continue;
          const chronologicalMessages = [...thread.messages].reverse();
          const evidence = this.extractThreadAvatarEvidence(
            tenant.workspaceId,
            thread.attribution?.encryptedMeta,
            chronologicalMessages,
            statsById.get(item.id)?.messageCount,
          );
          if (!evidence) continue;
          verifiedThreads.push({
            ...item,
            meta: evidence.meta,
            messagePayloads: evidence.messagePayloads,
            messageCount: evidence.messageCount,
          });
        }
        if (verifiedThreads.length === 0) return [];
        return this.contactAvatars.prepareInboundThreadTargetsTx(tx, tenant, verifiedThreads, scope);
      };

      if (search) {
        const total = orderedSummaries.length;
        const pageItems = orderedSummaries.slice(offset, offset + limit);
        const avatarTargets = await prepareTargets(pageItems);
        return {
          page: { items: pageItems, total, limit, offset, hasMore: offset + pageItems.length < total },
          avatarTargets,
          snapshot: mailboxSnapshot(scope),
        };
      }

      const total = Number(ranked[0]!.total_count);
      const avatarTargets = await prepareTargets(orderedSummaries);
      return {
        page: {
          items: orderedSummaries,
          total,
          limit,
          offset,
          hasMore: offset + orderedSummaries.length < total,
        },
        avatarTargets,
        snapshot: mailboxSnapshot(scope),
      };
    });

    if (txResult.avatarTargets.length === 0 || !this.contactAvatars) {
      return txResult.page;
    }
    const avatars = await this.contactAvatars.hydrateInboundThreadAvatars(tenant, txResult.avatarTargets);
    await verifyAfterHydration(this.prisma, tenant, this.config, txResult.snapshot);
    return {
      ...txResult.page,
      items: txResult.page.items.map((item) => ({
        ...item,
        contactAvatar: avatars.get(item.id) ?? null,
      })),
    };
  }

  async list(
    tenant: OutreachTenant,
    rawQuery: unknown = {},
  ): Promise<InboundThreadSummaryView[]> {
    const page = await this.listPage(tenant, { limit: 50, ...(typeof rawQuery === 'object' && rawQuery ? rawQuery : {}) });
    return page.items;
  }

  async detail(tenant: OutreachTenant, threadId: string): Promise<InboundThreadDetailView> {
    if (!followupUuid(threadId)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'threadId 必须是合法 UUID' } });
    }
    const loaded = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const member = await this.requireActiveMember(tx, tenant.workspaceId, tenant.userId);
      const scope = await mailboxReadScope(tx, tenant, this.config);
      return this.loadDetailWithTargetsTx(tx, tenant.workspaceId, tenant.userId, member, threadId, scope);
    });
    return this.hydrateDetailAvatar(tenant, loaded);
  }

  private async hydrateDetailAvatar(
    tenant: OutreachTenant,
    loaded: Awaited<ReturnType<OutreachInboundThreadsService['loadDetailWithTargetsTx']>>,
  ): Promise<InboundThreadDetailView> {
    const { actor, view, avatarTargets, snapshot } = loaded;
    if (avatarTargets.length === 0 || !this.contactAvatars) return view;
    const avatars = await this.contactAvatars.hydrateInboundThreadAvatars(actor, avatarTargets);
    await verifyAfterHydration(this.prisma, tenant, this.config, snapshot);
    return {
      ...view,
      contactAvatar: avatars.get(view.id) ?? null,
    };
  }

  private async loadDetailWithTargetsTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    userId: string,
    member: { id: string; role: string; email: string; isAdmin: boolean },
    threadId: string,
    scope: ReadScope,
  ): Promise<{
    view: InboundThreadDetailView;
    avatarTargets: import('../tenant/contact-avatars.service.js').PreparedInboundThreadAvatarTarget[];
    actor: { workspaceId: string; userId: string; role: 'admin' | 'member' };
    snapshot: MailboxSnapshot;
  }> {
    const thread = await tx.followupThread.findFirst({
      where: { workspaceId, id: threadId, claimState: 'pending', ...(scope && { AND: [scope.thread] }) },
      include: {
        mailbox: { select: { address: true } },
        attribution: true,
        sentRecords: threadHistory(scope?.sent),
        messages: {
          where: { direction: 'inbound', erasedAt: null, ...(scope && { AND: [scope.message] }) },
          orderBy: [{ arrivedAt: 'asc' }, { id: 'asc' }],
          select: { id: true, arrivedAt: true, encryptedPendingContent: true },
        },
      },
    });
    if (!thread || thread.messages.length === 0) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '该纯入站会话不存在或已清理' } });
    }

    const [auditRows, linkedProjects, perm] = await Promise.all([
      tx.auditLog.findMany({
        where: {
          realm: { in: ['tenant', 'service'] },
          workspaceId,
          target: threadId,
          action: { in: [...ATTRIBUTION_AUDIT_ACTIONS] },
        },
        orderBy: [{ at: 'desc' }, { id: 'desc' }],
        take: 30,
      }),
      tx.purchaseProject.findMany({
        where: {
          ...visiblePurchaseProjectWhere(workspaceId,{id:member.id,admin:member.isAdmin}),
          links: { some: { active: true, source: { origin: 'mail', threadId } } },
        },
        select: { id: true, title: true, state: true, buyer: { select: { name: true } } },
        take: 10,
      }),
      this.evaluateReassignPermission(tx, workspaceId, userId, member, thread.attribution),
    ]);

    const userIds = [
      ...new Set(
        [
          thread.attribution?.assignedByUserId,
          ...auditRows.filter((a) => a.realm === 'tenant').map((a) => followupUuid(a.actorId)),
        ].filter((id): id is string => Boolean(id)),
      ),
    ];
    const members = userIds.length
      ? await tx.membership.findMany({
          where: { workspaceId, userId: { in: userIds } },
          select: { userId: true, user: { select: { email: true } } },
        })
      : [];
    const userEmails = new Map(members.map((m) => [m.userId, m.user.email]));

    const references = await readableThreadReferences(tx, workspaceId, scope, this.followup, [thread.attribution], auditRows);
    const { summary, messages, candidateSendIds } = this.buildSummary(
      workspaceId,
      thread,
      userEmails,
      references,
    );
    const outboundCandidates = await this.loadOutboundCandidates(tx, workspaceId, userId, member, candidateSendIds, scope);
    const detailActor = { workspaceId, userId, role: (member.isAdmin ? 'admin' : 'member') as 'admin' | 'member' };
    const detailEvidence = this.contactAvatars?.canReadPersonalAvatars(detailActor)
      ? this.extractThreadAvatarEvidence(
          workspaceId,
          thread.attribution?.encryptedMeta,
          thread.messages,
          thread.messages.length,
        )
      : null;
    const avatarTargets =
      detailEvidence && this.contactAvatars
        ? await this.contactAvatars.prepareInboundThreadTargetsTx(tx, detailActor, [
            {
              ...summary,
              meta: detailEvidence.meta,
              messagePayloads: detailEvidence.messagePayloads,
              messageCount: detailEvidence.messageCount,
            },
          ], scope)
        : [];

    // Initial automatic inheritance used a flat audit entry. Its first manual
    // reassignment repeated the old label without repeating the source id.
    const initial = auditRows.find(row => followupRecord(row.detail)?.version === 1);
    const initialDetail = followupRecord(initial?.detail);
    const visibleInitial = !references || (initial && (initial.action !== 'outreach.inbound_thread.inherited' ||
      references.inheritedLabel(initialDetail?.inheritedFromThreadId, initialDetail?.nextCustomerLabel)));
    const auditHistory: InboundThreadAuditEntryView[] = auditRows.map((row) => {
      const detail = followupRecord(row.detail) ?? {};
      const prev = followupRecord(detail.previousTarget) ?? {};
      const next = followupRecord(detail.nextTarget) ?? {};
      const action = (ATTRIBUTION_AUDIT_ACTIONS as readonly string[]).includes(row.action)
        ? (row.action as InboundThreadAuditEntryView['action'])
        : 'outreach.inbound_thread.reassigned';
      const visiblePrevious = !references || ((prev.linkedSendId == null || references.canReadSend(prev.linkedSendId))
        && (detail.version !== 2 || (prev.customerLabel ?? detail.previousCustomerLabel) == null || visibleInitial));
      const visibleNext = !references || ((next.linkedSendId == null || references.canReadSend(next.linkedSendId))
        && (action !== 'outreach.inbound_thread.inherited' ||
          references.inheritedLabel(detail.inheritedFromThreadId, detail.nextCustomerLabel)));
      return {
        id: row.id,
        action,
        at: row.at.toISOString(),
        actorId: row.actorId,
        actorEmail: row.realm === 'service' || !visibleNext ? null : (userEmails.get(row.actorId) ?? null),
        actorRole:
          row.realm === 'service'
            ? 'system'
            : typeof detail.actorRole === 'string'
              ? detail.actorRole
              : null,
        previousTargetKind: parseTargetKind(prev.targetKind ?? detail.previousTargetKind),
        previousCustomerLabel: !visiblePrevious ? null :
          typeof prev.customerLabel === 'string'
            ? prev.customerLabel
            : typeof detail.previousCustomerLabel === 'string'
              ? detail.previousCustomerLabel
              : null,
        nextTargetKind: parseTargetKind(next.targetKind ?? detail.nextTargetKind),
        nextCustomerLabel: !visibleNext ? null :
          typeof next.customerLabel === 'string'
            ? next.customerLabel
            : typeof detail.nextCustomerLabel === 'string'
              ? detail.nextCustomerLabel
              : null,
        reason: visibleNext && visiblePrevious && typeof detail.reason === 'string' ? detail.reason : null,
        version: typeof detail.version === 'number' ? detail.version : null,
      };
    });

    const view: InboundThreadDetailView = {
      ...summary,
      contactAvatar: null,
      externalHistory: (thread.sentRecords ?? []).map(({ id, sentAt, kind }) => ({ id, sentAt, kind })),
      externallyAnswered: thread.sentRecords?.some(r => r.kind === 'reply' && r.anchorId === thread.messages.at(-1)?.id),
      outboundCandidateCount: outboundCandidates.length,
      canReassign: perm.canReassign,
      cannotReassignReason: perm.reason,
      outboundCandidates,
      messages,
      auditHistory,
      relatedPurchaseProjects: linkedProjects.map((p) => ({
        id: p.id,
        title: p.title,
        state: p.state,
        buyerName: p.buyer?.name ?? null,
      })),
    };
    return { view, avatarTargets, actor: detailActor, snapshot: mailboxSnapshot(scope) };
  }

  private async offsiteTargets(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    scope: ReadScope,
    thread: Prisma.FollowupThreadWhereInput | undefined,
  ) {
    const where = { workspaceId, targetKind: 'offsite_customer', customerLabel: { not: null } };
    if (!scope) return tx.followupThreadAttribution.findMany({
      where, select: { customerLabel: true }, take: 200,
    });
    // The historical source of a label is encrypted. Check visible sources in
    // batches so an inaccessible inherited label cannot consume a candidate slot.
    const labels: { customerLabel: string | null }[] = [];
    let after: string | undefined;
    while (labels.length < 200) {
      const rows = await tx.followupThreadAttribution.findMany({
        where: { ...where, thread, ...(after && { threadId: { gt: after } }) },
        select: { threadId: true, ...threadLabelFields(scope) },
        orderBy: { threadId: 'asc' }, take: 200,
      });
      const references = await readableThreadReferences(tx, workspaceId, scope, this.followup, rows);
      for (const row of rows) {
        if (references?.canReadLabel(row)) labels.push({ customerLabel: row.customerLabel });
        if (labels.length >= 200) break;
      }
      if (rows.length < 200) break;
      after = rows.at(-1)!.threadId;
    }
    return labels;
  }

  async listTargets(
    tenant: OutreachTenant,
    threadId: string,
    rawSearch = '',
  ): Promise<InboundAttributionTargetsView> {
    if (!followupUuid(threadId)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'threadId 必须是合法 UUID' } });
    }
    const search = (typeof rawSearch === 'string' ? rawSearch : '').trim().slice(0, 160).toLowerCase();

    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      const member = await this.requireActiveMember(tx, tenant.workspaceId, tenant.userId);
      const scope = await mailboxReadScope(tx, tenant, this.config);
      const readableThread = scope ? {
        AND: [scope.thread], messages: { some: { direction: 'inbound', AND: [scope.message] } },
      } : undefined;
      const exists = await tx.followupThread.findFirst({
        where: { workspaceId: tenant.workspaceId, id: threadId, claimState: 'pending', ...readableThread },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '该纯入站会话不存在' } });
      }

      const [leadsRaw, buyersRaw, offsiteRaw] = await Promise.all([
        tx.qualifiedLead.findMany({
          where: { workspaceId: tenant.workspaceId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 200,
          select: { id: true, leadId: true, snapshot: true },
        }),
        tx.purchaseBuyer.findMany({
          where: { workspaceId: tenant.workspaceId },
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          take: 100,
          select: { id: true, name: true, canonicalId: true },
        }),
        this.offsiteTargets(tx, tenant.workspaceId, scope, readableThread),
      ]);

      const seenLeadIds = new Set<string>();
      const qualifiedLeads: InboundAttributionTargetsView['qualifiedLeads'] = [];
      let more = false;
      for (const row of leadsRaw) {
        const leadUuid = followupUuid(row.leadId);
        if (!leadUuid || seenLeadIds.has(leadUuid)) continue;
        seenLeadIds.add(leadUuid);
        const ref = extractLeadCompanyRef(row.snapshot);
        const companyName = ref.companyName ?? row.leadId;
        if (search) {
          const hit = [companyName, ref.domain, ref.country].filter(Boolean).join(' ').toLowerCase().includes(search);
          if (!hit) continue;
        }
        // 成员只能看到自己负责或无负责人的线索（复用主线 resolveMemberLeadAssignment）。
        if (!member.isAdmin) {
          const access = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, {
            leadId: leadUuid,
            buyerCompanyId: ref.buyerCompanyId,
          });
          if (!access.canAccessLead) continue;
        }
        if (qualifiedLeads.length >= 40) {
          more = true;
          break;
        }
        qualifiedLeads.push({
          qualifiedLeadId: row.id,
          leadId: leadUuid,
          buyerCompanyId: ref.buyerCompanyId,
          companyName,
          domain: ref.domain,
          country: ref.country,
        });
      }

      const purchaseBuyers: InboundAttributionTargetsView['purchaseBuyers'] = [];
      for (const b of buyersRaw) {
        if (search && !b.name.toLowerCase().includes(search)) continue;
        if (!(await this.canMemberAccessPurchaseBuyer(tx, tenant.workspaceId, tenant.userId, member, b))) {
          continue;
        }
        purchaseBuyers.push({ purchaseBuyerId: b.id, name: b.name, canonicalId: b.canonicalId });
        if (purchaseBuyers.length >= 40) {
          more = true;
          break;
        }
      }

      const offsiteCounts = new Map<string, { label: string; count: number }>();
      for (const row of offsiteRaw) {
        const label = row.customerLabel?.trim();
        if (!label) continue;
        if (search && !label.toLowerCase().includes(search)) continue;
        const key = label.toLowerCase();
        const prev = offsiteCounts.get(key);
        if (prev) prev.count += 1;
        else offsiteCounts.set(key, { label, count: 1 });
      }
      const offsiteCustomers = [...offsiteCounts.values()]
        .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label))
        .slice(0, 30)
        .map((item) => ({ customerLabel: item.label, threadCount: item.count }));

      return { qualifiedLeads, purchaseBuyers, offsiteCustomers, more };
    });
  }

  async updateAttribution(
    tenant: OutreachTenant,
    threadId: string,
    rawBody: unknown,
  ): Promise<InboundThreadDetailView> {
    if (!followupUuid(threadId)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'threadId 必须是合法 UUID' } });
    }
    const parsed = updateInboundAttributionSchema.safeParse(rawBody);
    if (!parsed.success) {
      const msg = parsed.error.issues[0]?.message ?? '归属纠偏参数不合法';
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: msg } });
    }
    const input = parsed.data;

    const assigned = await this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockFollowupProjection(tx, tenant.workspaceId);
      const member = await this.requireActiveMember(tx, tenant.workspaceId, tenant.userId);
      const scope = await mailboxReadScope(tx, tenant, this.config);

      const thread = await tx.followupThread.findFirst({
        where: { workspaceId: tenant.workspaceId, id: threadId, claimState: 'pending', ...(scope && { AND: [scope.thread] }) },
        include: {
          attribution: true,
          messages: {
            where: { direction: 'inbound', erasedAt: null, ...(scope && { AND: [scope.message] }) },
            orderBy: [{ arrivedAt: 'asc' }, { id: 'asc' }],
            select: { id: true, arrivedAt: true, encryptedPendingContent: true },
          },
        },
      });
      if (!thread || thread.messages.length === 0) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '该纯入站会话不存在或已清理' } });
      }

      const existing = thread.attribution;
      const currentVersion = existing?.version ?? 0;
      if (input.expectedVersion !== currentVersion) {
        throw new ConflictException({
          error: {
            code: 'INBOUND_THREAD_VERSION_CONFLICT',
            message: '该会话归属已被其他成员更新，请刷新后重试',
            currentVersion,
          },
        });
      }

      // 1. 核验当前会话是否允许本用户改挂/解除（别人已归属的会话仅管理员可改挂或解除）。
      const perm = await this.evaluateReassignPermission(
        tx,
        tenant.workspaceId,
        tenant.userId,
        member,
        existing,
      );
      if (!perm.canReassign) {
        throw new ForbiddenException({
          error: {
            code: 'INBOUND_THREAD_REASSIGN_FORBIDDEN',
            message: perm.reason ?? '只有管理员可以改挂或解除该会话归属',
          },
        });
      }

      // 2. 校验并解析新目标（支持一键关联候选外发 linkedSendId），并按 12-15 负责人口径校验成员权限。
      let resolvedTargetKind: InboundAttributionTargetKind = input.targetKind;
      let resolvedQualifiedLeadId: string | null = null;
      let resolvedLeadId: string | null = null;
      let resolvedBuyerCompanyId: string | null = null;
      let resolvedPurchaseBuyerId: string | null = null;
      let resolvedCustomerLabel: string | null = null;
      let resolvedLinkedSendId: string | null = null;

      if (input.linkedSendId) {
        const send = await tx.outreachSend.findFirst({
          where: { workspaceId: tenant.workspaceId, id: input.linkedSendId, ...(scope && { AND: [scope.send] }) },
          select: { id: true, draftId: true, mailboxAddress: true },
        });
        if (!send) {
          throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '指定的候选外发记录不存在' } });
        }
        resolvedLinkedSendId = send.id;
        const [draft, touch] = await Promise.all([
          tx.outreachDraft.findFirst({
            where: { workspaceId: tenant.workspaceId, id: send.draftId },
            select: { companyName: true, subject: true },
          }),
          tx.followupTouch.findFirst({
            where: { workspaceId: tenant.workspaceId, draftId: send.draftId },
            select: {
              delivery: {
                select: {
                  qualifiedLeadId: true,
                  leadId: true,
                  engagement: { select: { buyerCompanyId: true } },
                  qualifiedLead: { select: { snapshot: true } },
                },
              },
            },
          }),
        ]);
        if (touch?.delivery) {
          const leadUuid = followupUuid(touch.delivery.leadId);
          const buyerCompanyId = touch.delivery.engagement?.buyerCompanyId ?? null;
          if (!member.isAdmin) {
            const access = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, {
              leadId: leadUuid,
              buyerCompanyId,
            });
            if (!access.canAccessLead) {
              throw new ForbiddenException({
                error: { code: 'LEAD_ACCESS_FORBIDDEN', message: '该外发关联的线索已指定其他负责人，仅负责人或管理员可关联' },
              });
            }
          }
          const ref = extractLeadCompanyRef(touch.delivery.qualifiedLead?.snapshot);
          resolvedTargetKind = 'qualified_lead';
          resolvedQualifiedLeadId = touch.delivery.qualifiedLeadId;
          resolvedLeadId = leadUuid;
          resolvedBuyerCompanyId = buyerCompanyId ?? ref.buyerCompanyId;
          resolvedCustomerLabel = (input.customerLabel ?? ref.companyName ?? draft?.companyName ?? touch.delivery.leadId).slice(0, 200);
        } else {
          resolvedTargetKind = 'offsite_customer';
          // A customer label also appears in workspace-wide business history. Do not
          // copy a private subject or sender account into that history.
          const label = input.customerLabel ?? draft?.companyName ?? (scope ? null : draft?.subject ?? send.mailboxAddress);
          if (label == null || (scope && !label.trim())) {
            throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '请填写站外客户名称' } });
          }
          resolvedCustomerLabel = label.slice(0, 200);
        }
      } else if (input.targetKind === 'qualified_lead') {
        const ql = await tx.qualifiedLead.findFirst({
          where: { workspaceId: tenant.workspaceId, id: input.qualifiedLeadId! },
          select: { id: true, leadId: true, snapshot: true },
        });
        if (!ql) {
          throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '所选线索不存在或不在当前工作空间' } });
        }
        const leadUuid = followupUuid(ql.leadId);
        if (!leadUuid) {
          throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '所选线索标识异常，无法关联' } });
        }
        const ref = extractLeadCompanyRef(ql.snapshot);
        if (!member.isAdmin) {
          const access = await resolveMemberLeadAssignment(tx, tenant.workspaceId, tenant.userId, {
            leadId: leadUuid,
            buyerCompanyId: ref.buyerCompanyId,
          });
          if (!access.canAccessLead) {
            throw new ForbiddenException({
              error: { code: 'LEAD_ACCESS_FORBIDDEN', message: '该线索已指定其他负责人，只有负责人本人或管理员可挂接' },
            });
          }
        }
        resolvedQualifiedLeadId = ql.id;
        resolvedLeadId = leadUuid;
        resolvedBuyerCompanyId = ref.buyerCompanyId;
        resolvedCustomerLabel = (input.customerLabel ?? ref.companyName ?? ql.leadId).slice(0, 200);
      } else if (input.targetKind === 'purchase_buyer') {
        const buyer = await tx.purchaseBuyer.findFirst({
          where: { workspaceId: tenant.workspaceId, id: input.purchaseBuyerId! },
          select: { id: true, name: true, canonicalId: true },
        });
        if (!buyer) {
          throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '所选采购买家不存在或不在当前工作空间' } });
        }
        if (!(await this.canMemberAccessPurchaseBuyer(tx, tenant.workspaceId, tenant.userId, member, buyer))) {
          throw new ForbiddenException({
            error: { code: 'BUYER_ACCESS_FORBIDDEN', message: '该采购买家已指定其他负责人，只有负责人本人或管理员可挂接' },
          });
        }
        resolvedPurchaseBuyerId = buyer.id;
        resolvedBuyerCompanyId = buyer.canonicalId ?? null;
        resolvedCustomerLabel = buyer.name.slice(0, 200);
      } else if (input.targetKind === 'offsite_customer') {
        resolvedCustomerLabel = input.customerLabel!.slice(0, 200);
      }

      const prevMeta = this.followup?.decryptThreadMeta(tenant.workspaceId, existing?.encryptedMeta) ?? {};
      const previousTarget = {
        targetKind: parseTargetKind(existing?.targetKind),
        qualifiedLeadId: existing?.qualifiedLeadId ?? null,
        leadId: existing?.leadId ?? null,
        buyerCompanyId: existing?.buyerCompanyId ?? null,
        purchaseBuyerId: existing?.purchaseBuyerId ?? null,
        customerLabel: existing?.customerLabel ?? null,
        linkedSendId: typeof prevMeta.linkedSendId === 'string' ? followupUuid(prevMeta.linkedSendId) : null,
      };
      const nextTarget = {
        targetKind: resolvedTargetKind,
        qualifiedLeadId: resolvedQualifiedLeadId,
        leadId: resolvedLeadId,
        buyerCompanyId: resolvedBuyerCompanyId,
        purchaseBuyerId: resolvedPurchaseBuyerId,
        customerLabel: resolvedCustomerLabel,
        linkedSendId: resolvedTargetKind === 'unassigned' ? null : resolvedLinkedSendId,
      };

      if (buildTargetSignature(previousTarget) === buildTargetSignature(nextTarget)) {
        throw new BadRequestException({
          error: { code: 'ATTRIBUTION_UNCHANGED', message: '新的归属目标与当前归属一致，无需重复保存' },
        });
      }

      // 历史旧线程缺少 senderAddressKey / encryptedMeta 时补齐，且保持 originKind='legacy_pending'，绝不回写成「无外发」。
      let senderAddressKey = existing?.senderAddressKey ?? null;
      let encryptedMeta = existing?.encryptedMeta ?? null;
      const firstPayload = decodePendingPayload(
        this.followup,
        tenant.workspaceId,
        thread.messages[0]!.encryptedPendingContent,
      );
      const firstSender = firstPayload.from.length === 1 ? firstPayload.from[0]! : null;
      if (!senderAddressKey && firstSender && this.followup) {
        senderAddressKey = this.followup.primaryAddressKey(tenant.workspaceId, firstSender);
      }
      if (this.followup && (!encryptedMeta || nextTarget.linkedSendId !== previousTarget.linkedSendId)) {
        encryptedMeta = this.followup.encryptThreadMeta(tenant.workspaceId, {
          ...prevMeta,
          senderEmail: prevMeta.senderEmail ?? firstSender,
          senderName: prevMeta.senderName ?? firstPayload.fromName,
          relayFromEmail: prevMeta.relayFromEmail ?? firstPayload.relayFrom,
          initialSubject: prevMeta.initialSubject ?? firstPayload.subject,
          headerRefMismatch: prevMeta.headerRefMismatch === true,
          headerRefThreadId: typeof prevMeta.headerRefThreadId === 'string' ? prevMeta.headerRefThreadId : null,
          linkedSendId: nextTarget.linkedSendId,
        });
      }

      const now = new Date();
      const lastMessageAt = thread.messages[thread.messages.length - 1]!.arrivedAt;
      const nextVersion = currentVersion + 1;
      const persistedOriginKind = parseOriginKind(existing?.originKind, Boolean(existing));

      if (existing) {
        const updated = await tx.followupThreadAttribution.updateMany({
          where: {
            workspaceId: tenant.workspaceId,
            threadId,
            version: currentVersion,
          },
          data: {
            targetKind: nextTarget.targetKind,
            qualifiedLeadId: nextTarget.qualifiedLeadId,
            leadId: nextTarget.leadId,
            buyerCompanyId: nextTarget.buyerCompanyId,
            purchaseBuyerId: nextTarget.purchaseBuyerId,
            customerLabel: nextTarget.customerLabel,
            senderAddressKey,
            encryptedMeta,
            // 即使解除归属仍保持 assignedVia='sales_manual'，保证已人工处置过的会话不会被 90 天清理立刻粉碎。
            assignedVia: 'sales_manual',
            inheritedFromThreadId: null,
            version: nextVersion,
            assignedByUserId: tenant.userId,
            assignedAt: now,
            lastReason: input.reason,
            lastMessageAt,
            updatedAt: now,
          },
        });
        if (updated.count !== 1) {
          throw new ConflictException({
            error: {
              code: 'INBOUND_THREAD_VERSION_CONFLICT',
              message: '该会话归属已被其他成员更新，请刷新后重试',
            },
          });
        }
      } else {
        await tx.followupThreadAttribution.create({
          data: {
            workspaceId: tenant.workspaceId,
            threadId,
            originKind: persistedOriginKind,
            targetKind: nextTarget.targetKind,
            qualifiedLeadId: nextTarget.qualifiedLeadId,
            leadId: nextTarget.leadId,
            buyerCompanyId: nextTarget.buyerCompanyId,
            purchaseBuyerId: nextTarget.purchaseBuyerId,
            customerLabel: nextTarget.customerLabel,
            senderAddressKey,
            encryptedMeta,
            assignedVia: 'sales_manual',
            inheritedFromThreadId: null,
            version: nextVersion,
            assignedByUserId: tenant.userId,
            assignedAt: now,
            lastReason: input.reason,
            lastMessageAt,
          },
        });
      }

      const action: InboundThreadAuditEntryView['action'] =
        nextTarget.targetKind === 'unassigned'
          ? 'outreach.inbound_thread.unassigned'
          : previousTarget.targetKind === 'unassigned'
            ? 'outreach.inbound_thread.attributed'
            : 'outreach.inbound_thread.reassigned';

      await tx.auditLog.create({
        data: {
          realm: 'tenant',
          actorId: tenant.userId,
          workspaceId: tenant.workspaceId,
          action,
          target: threadId,
          detail: {
            originKind: persistedOriginKind,
            previousTarget: scope && (previousTarget.linkedSendId || existing?.inheritedFromThreadId)
              ? { ...previousTarget, customerLabel: null } : previousTarget,
            nextTarget,
            reason: input.reason,
            version: nextVersion,
            actorRole: member.role,
          } as Prisma.InputJsonValue,
        },
      });

      return this.loadDetailWithTargetsTx(tx, tenant.workspaceId, tenant.userId, member, threadId, scope);
    });
    return this.hydrateDetailAvatar(tenant, assigned);
  }
}
