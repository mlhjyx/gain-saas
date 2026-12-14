import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { z } from 'zod';
import { followupRecord, followupUuid, lockFollowupProjection } from '../followup/delivery-projection.js';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';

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
  version: number;
  assignedByEmail: string | null;
  assignedAt: string | null;
  lastReason: string | null;
}

export interface InboundThreadSummaryView {
  id: string;
  originKind: 'offsite_first_inquiry';
  hasOutboundHistory: false;
  hasDiscoveryTask: false;
  hasEngineAdoption: false;
  mailboxAddress: string | null;
  senderEmail: string | null;
  senderName: string | null;
  subject: string | null;
  latestSnippet: string | null;
  latestKind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  latestClassification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  messageCount: number;
  firstMessageAt: string;
  latestMessageAt: string;
  headerRefMismatch: boolean;
  headerRefThreadId: string | null;
  attribution: InboundThreadAttributionView;
}

export interface InboundThreadMessageView {
  id: string;
  arrivedAt: string;
  senderEmail: string | null;
  senderName: string | null;
  subject: string | null;
  excerpt: string | null;
  kind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  classification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  replyIntent: string | null;
  matchedBy: InboundMessageMatchedBy;
}

export interface InboundThreadAuditEntryView {
  id: string;
  action: 'outreach.inbound_thread.attributed' | 'outreach.inbound_thread.reassigned' | 'outreach.inbound_thread.unassigned';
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
  status: z.enum(['all', 'unassigned', 'attributed']).optional(),
  q: z.string().trim().max(160).optional(),
});

export const updateInboundAttributionSchema = z
  .strictObject({
    expectedVersion: z.number().int().min(0).max(2_147_483_646),
    targetKind: z.enum(['unassigned', 'qualified_lead', 'purchase_buyer', 'offsite_customer']),
    qualifiedLeadId: z.string().uuid().optional(),
    purchaseBuyerId: z.string().uuid().optional(),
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
] as const;

type DecodedPendingPayload = {
  from: string[];
  fromName: string | null;
  subject: string | null;
  excerpt: string | null;
  kind: 'REPLY' | 'BOUNCE' | 'UNSUBSCRIBE' | 'COMPLAINT';
  classification: 'POSITIVE' | 'NEUTRAL' | 'NEGATIVE' | 'DELETION_REQUEST' | 'OUT_OF_OFFICE' | 'UNKNOWN';
  replyIntent: string | null;
  matchedBy: InboundMessageMatchedBy;
};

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
    fromName: typeof raw?.fromName === 'string' && raw.fromName.trim() ? raw.fromName.trim() : null,
    subject: typeof raw?.subject === 'string' && raw.subject.trim() ? raw.subject.trim() : null,
    excerpt: excerptRaw || null,
    kind: parseKind(raw?.kind),
    classification: parseClassification(raw?.classification),
    replyIntent: typeof raw?.replyIntent === 'string' && raw.replyIntent.trim() ? raw.replyIntent.trim() : null,
    matchedBy: parseMatchedBy(raw?.matchedBy),
  };
}

function buildTargetSignature(target: {
  targetKind: InboundAttributionTargetKind;
  qualifiedLeadId: string | null;
  purchaseBuyerId: string | null;
  customerLabel: string | null;
}): string {
  if (target.targetKind === 'unassigned') return 'unassigned';
  if (target.targetKind === 'qualified_lead') return `qualified_lead:${target.qualifiedLeadId ?? ''}`;
  if (target.targetKind === 'purchase_buyer') return `purchase_buyer:${target.purchaseBuyerId ?? ''}`;
  return `offsite_customer:${(target.customerLabel ?? '').trim().toLowerCase()}`;
}

@Injectable()
export class OutreachInboundThreadsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly followup?: FollowupMailLinksService,
  ) {}

  private async requireActiveMember(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    userId: string,
  ): Promise<{ id: string; role: string; email: string }> {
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
    return { id: membership.id, role: membership.role, email: membership.user.email };
  }

  private buildSummary(
    workspaceId: string,
    thread: {
      id: string;
      createdAt: Date;
      mailbox: { address: string } | null;
      attribution: {
        targetKind: string;
        qualifiedLeadId: string | null;
        leadId: string | null;
        buyerCompanyId: string | null;
        purchaseBuyerId: string | null;
        customerLabel: string | null;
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
  ): { summary: InboundThreadSummaryView; messages: InboundThreadMessageView[] } {
    const decodedMessages: InboundThreadMessageView[] = thread.messages.map((msg) => {
      const payload = decodePendingPayload(this.followup, workspaceId, msg.encryptedPendingContent);
      return {
        id: msg.id,
        arrivedAt: msg.arrivedAt.toISOString(),
        senderEmail: payload.from[0] ?? null,
        senderName: payload.fromName,
        subject: payload.subject,
        excerpt: payload.excerpt,
        kind: payload.kind,
        classification: payload.classification,
        replyIntent: payload.replyIntent,
        matchedBy: payload.matchedBy,
      };
    });
    const first = decodedMessages[0];
    const latest = decodedMessages[decodedMessages.length - 1];
    const meta = this.followup?.decryptThreadMeta(workspaceId, thread.attribution?.encryptedMeta) ?? null;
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
    const subject =
      latest?.subject ||
      first?.subject ||
      (typeof meta?.initialSubject === 'string' && meta.initialSubject) ||
      null;
    const headerRefMismatch = meta?.headerRefMismatch === true;
    const headerRefThreadId = typeof meta?.headerRefThreadId === 'string' ? meta.headerRefThreadId : null;
    const attr = thread.attribution;

    const summary: InboundThreadSummaryView = {
      id: thread.id,
      originKind: 'offsite_first_inquiry',
      hasOutboundHistory: false,
      hasDiscoveryTask: false,
      hasEngineAdoption: false,
      mailboxAddress: thread.mailbox?.address ?? null,
      senderEmail,
      senderName,
      subject,
      latestSnippet: latest?.excerpt ? latest.excerpt.slice(0, 240) : null,
      latestKind: latest?.kind ?? 'REPLY',
      latestClassification: latest?.classification ?? 'UNKNOWN',
      messageCount: decodedMessages.length,
      firstMessageAt: first?.arrivedAt ?? thread.createdAt.toISOString(),
      latestMessageAt: latest?.arrivedAt ?? thread.createdAt.toISOString(),
      headerRefMismatch,
      headerRefThreadId,
      attribution: {
        targetKind: parseTargetKind(attr?.targetKind),
        qualifiedLeadId: attr?.qualifiedLeadId ?? null,
        leadId: attr?.leadId ?? null,
        buyerCompanyId: attr?.buyerCompanyId ?? null,
        purchaseBuyerId: attr?.purchaseBuyerId ?? null,
        customerLabel: attr?.customerLabel ?? null,
        assignedVia: parseAssignedVia(attr?.assignedVia),
        inheritedFromThreadId: attr?.inheritedFromThreadId ?? null,
        version: attr?.version ?? 0,
        assignedByEmail: attr?.assignedByUserId ? (userEmails.get(attr.assignedByUserId) ?? null) : null,
        assignedAt: attr?.assignedAt ? attr.assignedAt.toISOString() : null,
        lastReason: attr?.lastReason ?? null,
      },
    };
    return { summary, messages: decodedMessages };
  }

  async list(
    tenant: OutreachTenant,
    rawQuery: unknown = {},
  ): Promise<InboundThreadSummaryView[]> {
    const parsed = listInboundThreadsQuerySchema.safeParse(rawQuery ?? {});
    if (!parsed.success) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: '纯入站会话查询参数不合法' } });
    }
    const { limit = 50, status = 'all', q = '' } = parsed.data;
    const search = q.toLowerCase();

    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await this.requireActiveMember(tx, tenant.workspaceId, tenant.userId);
      const threads = await tx.followupThread.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          claimState: 'pending',
          messages: { some: { direction: 'inbound', erasedAt: null } },
          ...(status === 'unassigned'
            ? { OR: [{ attribution: { is: null } }, { attribution: { targetKind: 'unassigned' } }] }
            : status === 'attributed'
              ? { attribution: { targetKind: { not: 'unassigned' } } }
              : {}),
        },
        include: {
          mailbox: { select: { address: true } },
          attribution: true,
          messages: {
            where: { direction: 'inbound', erasedAt: null },
            orderBy: [{ arrivedAt: 'asc' }, { id: 'asc' }],
            select: { id: true, arrivedAt: true, encryptedPendingContent: true },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: Math.min(limit * 3, 200),
      });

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

      const summaries = threads
        .map((thread) => this.buildSummary(tenant.workspaceId, thread, userEmails).summary)
        .filter((item) => {
          if (!search) return true;
          const haystack = [
            item.senderEmail,
            item.senderName,
            item.subject,
            item.latestSnippet,
            item.attribution.customerLabel,
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          return haystack.includes(search);
        })
        .sort((a, b) => b.latestMessageAt.localeCompare(a.latestMessageAt))
        .slice(0, limit);

      return summaries;
    });
  }

  async detail(tenant: OutreachTenant, threadId: string): Promise<InboundThreadDetailView> {
    if (!followupUuid(threadId)) {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'threadId 必须是合法 UUID' } });
    }
    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await this.requireActiveMember(tx, tenant.workspaceId, tenant.userId);
      return this.loadDetailTx(tx, tenant.workspaceId, threadId);
    });
  }

  private async loadDetailTx(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    threadId: string,
  ): Promise<InboundThreadDetailView> {
    const thread = await tx.followupThread.findFirst({
      where: { workspaceId, id: threadId, claimState: 'pending' },
      include: {
        mailbox: { select: { address: true } },
        attribution: true,
        messages: {
          where: { direction: 'inbound', erasedAt: null },
          orderBy: [{ arrivedAt: 'asc' }, { id: 'asc' }],
          select: { id: true, arrivedAt: true, encryptedPendingContent: true },
        },
      },
    });
    if (!thread || thread.messages.length === 0) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '该纯入站会话不存在或已清理' } });
    }

    const [auditRows, linkedProjects] = await Promise.all([
      tx.auditLog.findMany({
        where: {
          realm: 'tenant',
          workspaceId,
          target: threadId,
          action: { in: [...ATTRIBUTION_AUDIT_ACTIONS] },
        },
        orderBy: [{ at: 'desc' }, { id: 'desc' }],
        take: 25,
      }),
      tx.purchaseProject.findMany({
        where: {
          workspaceId,
          links: { some: { active: true, source: { origin: 'mail', threadId } } },
        },
        select: { id: true, title: true, state: true, buyer: { select: { name: true } } },
        take: 10,
      }),
    ]);

    const userIds = [
      ...new Set(
        [
          thread.attribution?.assignedByUserId,
          ...auditRows.map((a) => followupUuid(a.actorId)),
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

    const { summary, messages } = this.buildSummary(workspaceId, thread, userEmails);

    const auditHistory: InboundThreadAuditEntryView[] = auditRows.map((row) => {
      const detail = followupRecord(row.detail) ?? {};
      const prev = followupRecord(detail.previousTarget) ?? {};
      const next = followupRecord(detail.nextTarget) ?? {};
      const action = (ATTRIBUTION_AUDIT_ACTIONS as readonly string[]).includes(row.action)
        ? (row.action as InboundThreadAuditEntryView['action'])
        : 'outreach.inbound_thread.reassigned';
      return {
        id: row.id,
        action,
        at: row.at.toISOString(),
        actorId: row.actorId,
        actorEmail: userEmails.get(row.actorId) ?? null,
        actorRole: typeof detail.actorRole === 'string' ? detail.actorRole : null,
        previousTargetKind: parseTargetKind(prev.targetKind),
        previousCustomerLabel: typeof prev.customerLabel === 'string' ? prev.customerLabel : null,
        nextTargetKind: parseTargetKind(next.targetKind),
        nextCustomerLabel: typeof next.customerLabel === 'string' ? next.customerLabel : null,
        reason: typeof detail.reason === 'string' ? detail.reason : null,
        version: typeof detail.version === 'number' ? detail.version : null,
      };
    });

    return {
      ...summary,
      canReassign: true,
      messages,
      auditHistory,
      relatedPurchaseProjects: linkedProjects.map((p) => ({
        id: p.id,
        title: p.title,
        state: p.state,
        buyerName: p.buyer?.name ?? null,
      })),
    };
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
      await this.requireActiveMember(tx, tenant.workspaceId, tenant.userId);
      const exists = await tx.followupThread.findFirst({
        where: { workspaceId: tenant.workspaceId, id: threadId, claimState: 'pending' },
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
        tx.followupThreadAttribution.findMany({
          where: {
            workspaceId: tenant.workspaceId,
            targetKind: 'offsite_customer',
            customerLabel: { not: null },
          },
          select: { customerLabel: true },
          take: 200,
        }),
      ]);

      const seenLeadIds = new Set<string>();
      const qualifiedLeads: InboundAttributionTargetsView['qualifiedLeads'] = [];
      let more = false;
      for (const row of leadsRaw) {
        const leadUuid = followupUuid(row.leadId);
        if (!leadUuid || seenLeadIds.has(leadUuid)) continue;
        seenLeadIds.add(leadUuid);
        const snap = followupRecord(row.snapshot);
        if (!snap || snap.redacted === true) continue;
        const company = followupRecord(snap.company_ref);
        const companyName = typeof company?.name === 'string' ? company.name.trim() : '';
        if (!companyName) continue;
        const domain = typeof company?.domain === 'string' && company.domain.trim() ? company.domain.trim() : null;
        const country = typeof company?.country === 'string' && company.country.trim() ? company.country.trim() : null;
        const buyerCompanyId = followupUuid(company?.canonical_company_id);
        if (search) {
          const hay = `${companyName} ${domain ?? ''} ${country ?? ''}`.toLowerCase();
          if (!hay.includes(search)) continue;
        }
        if (qualifiedLeads.length >= 30) {
          more = true;
          break;
        }
        qualifiedLeads.push({
          qualifiedLeadId: row.id,
          leadId: leadUuid,
          buyerCompanyId,
          companyName,
          domain,
          country,
        });
      }

      const purchaseBuyers = buyersRaw
        .filter((b) => !search || b.name.toLowerCase().includes(search))
        .slice(0, 30)
        .map((b) => ({
          purchaseBuyerId: b.id,
          name: b.name,
          canonicalId: b.canonicalId,
        }));
      if (buyersRaw.length > 30 && !search) more = true;

      const offsiteCount = new Map<string, { customerLabel: string; threadCount: number }>();
      for (const row of offsiteRaw) {
        const label = row.customerLabel?.trim();
        if (!label) continue;
        if (search && !label.toLowerCase().includes(search)) continue;
        const key = label.toLowerCase();
        const prev = offsiteCount.get(key);
        if (prev) prev.threadCount += 1;
        else offsiteCount.set(key, { customerLabel: label, threadCount: 1 });
      }
      const offsiteCustomers = [...offsiteCount.values()]
        .sort((a, b) => b.threadCount - a.threadCount || a.customerLabel.localeCompare(b.customerLabel))
        .slice(0, 30);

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
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? '归属参数不合法',
        },
      });
    }
    const input = parsed.data;

    return this.prisma.withWorkspace(tenant.workspaceId, async (tx) => {
      await lockFollowupProjection(tx, tenant.workspaceId);
      const member = await this.requireActiveMember(tx, tenant.workspaceId, tenant.userId);

      const thread = await tx.followupThread.findFirst({
        where: { workspaceId: tenant.workspaceId, id: threadId, claimState: 'pending' },
        include: {
          attribution: true,
          messages: {
            where: { direction: 'inbound', erasedAt: null },
            orderBy: [{ arrivedAt: 'asc' }, { id: 'asc' }],
            take: 1,
            select: { id: true, encryptedPendingContent: true },
          },
        },
      });
      if (!thread || thread.messages.length === 0) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: '该纯入站会话不存在或已清理' } });
      }

      const existing = thread.attribution;
      const currentVersion = existing?.version ?? 0;
      if (currentVersion !== input.expectedVersion) {
        throw new ConflictException({
          error: {
            code: 'INBOUND_THREAD_VERSION_CONFLICT',
            message: '该会话归属已被其他成员更新，请刷新后重试',
          },
        });
      }

      let nextQualifiedLeadId: string | null = null;
      let nextLeadId: string | null = null;
      let nextBuyerCompanyId: string | null = null;
      let nextPurchaseBuyerId: string | null = null;
      let nextCustomerLabel: string | null = null;

      if (input.targetKind === 'qualified_lead') {
        const ql = await tx.qualifiedLead.findFirst({
          where: { workspaceId: tenant.workspaceId, id: input.qualifiedLeadId! },
          select: { id: true, leadId: true, snapshot: true },
        });
        const snap = followupRecord(ql?.snapshot);
        const company = followupRecord(snap?.company_ref);
        const leadUuid = followupUuid(ql?.leadId);
        const companyName = typeof company?.name === 'string' ? company.name.trim() : '';
        if (!ql || !snap || snap.redacted === true || !leadUuid || !companyName) {
          throw new NotFoundException({
            error: { code: 'TARGET_NOT_FOUND', message: '所选线索不存在或当前工作空间无权关联' },
          });
        }
        nextQualifiedLeadId = ql.id;
        nextLeadId = leadUuid;
        nextBuyerCompanyId = followupUuid(company?.canonical_company_id);
        nextCustomerLabel = companyName.slice(0, 200);
      } else if (input.targetKind === 'purchase_buyer') {
        const buyer = await tx.purchaseBuyer.findFirst({
          where: { workspaceId: tenant.workspaceId, id: input.purchaseBuyerId! },
          select: { id: true, name: true, canonicalId: true },
        });
        if (!buyer) {
          throw new NotFoundException({
            error: { code: 'TARGET_NOT_FOUND', message: '所选采购买家不存在或当前工作空间无权关联' },
          });
        }
        nextPurchaseBuyerId = buyer.id;
        nextBuyerCompanyId = buyer.canonicalId;
        nextCustomerLabel = buyer.name.slice(0, 200);
      } else if (input.targetKind === 'offsite_customer') {
        nextCustomerLabel = input.customerLabel!.trim().slice(0, 200);
      }

      const previousTarget = {
        targetKind: parseTargetKind(existing?.targetKind),
        qualifiedLeadId: existing?.qualifiedLeadId ?? null,
        leadId: existing?.leadId ?? null,
        buyerCompanyId: existing?.buyerCompanyId ?? null,
        purchaseBuyerId: existing?.purchaseBuyerId ?? null,
        customerLabel: existing?.customerLabel ?? null,
      };
      const nextTarget = {
        targetKind: input.targetKind,
        qualifiedLeadId: nextQualifiedLeadId,
        leadId: nextLeadId,
        buyerCompanyId: nextBuyerCompanyId,
        purchaseBuyerId: nextPurchaseBuyerId,
        customerLabel: nextCustomerLabel,
      };

      if (buildTargetSignature(previousTarget) === buildTargetSignature(nextTarget)) {
        throw new BadRequestException({
          error: { code: 'VALIDATION_ERROR', message: '归属目标与当前一致，无需重复保存' },
        });
      }

      // 历史旧线程缺少 senderAddressKey 时，从最早入站消息的精确单一发件地址补齐，以便后续来信沿用纠正后的归属。
      let senderAddressKey = existing?.senderAddressKey ?? null;
      let encryptedMeta = existing?.encryptedMeta ?? null;
      if (!senderAddressKey || !encryptedMeta) {
        const firstPayload = decodePendingPayload(
          this.followup,
          tenant.workspaceId,
          thread.messages[0]!.encryptedPendingContent,
        );
        const firstSender = firstPayload.from.length === 1 ? firstPayload.from[0]! : null;
        if (!senderAddressKey && firstSender && this.followup) {
          senderAddressKey = this.followup.primaryAddressKey(tenant.workspaceId, firstSender);
        }
        if (!encryptedMeta && this.followup) {
          encryptedMeta = this.followup.encryptThreadMeta(tenant.workspaceId, {
            senderEmail: firstSender,
            senderName: firstPayload.fromName,
            initialSubject: firstPayload.subject,
            headerRefMismatch: false,
            headerRefThreadId: null,
          });
        }
      }

      const now = new Date();
      const nextVersion = currentVersion + 1;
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
            assignedVia: 'sales_manual',
            inheritedFromThreadId: null,
            version: nextVersion,
            assignedByUserId: tenant.userId,
            assignedAt: now,
            lastReason: input.reason,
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
            originKind: 'offsite_first_inquiry',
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
            originKind: 'offsite_first_inquiry',
            previousTarget,
            nextTarget,
            reason: input.reason,
            version: nextVersion,
            actorRole: member.role,
          } as Prisma.InputJsonValue,
        },
      });

      return this.loadDetailTx(tx, tenant.workspaceId, threadId);
    });
  }
}
