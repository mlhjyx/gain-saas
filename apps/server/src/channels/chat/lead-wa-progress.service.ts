import { visibleSent } from '../../outreach/sent-history.js';
import { Injectable } from '@nestjs/common';
import { followupUuid } from '../../followup/delivery-projection.js';
import { resolveMemberLeadAssignment } from '../../followup/member-lead-access.js';
import { canAccessPurchaseProject, PROJECT_OWNER_SELECT } from '../../purchases/purchase-sources.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { maskPeerIdentifier } from './chat-peer-identity.js';

type Actor = { userId: string; role: string };
type Access = { membershipId: string; admin: boolean; allowedLeadIds: string[] };
type LeadWaStatus = 'created' | 'sending' | 'submitted' | 'sent' | 'delivered' | 'read'
  | 'incoming' | 'replied' | 'failed' | 'unknown';
export type LeadWaActivity = {
  leadId: string;
  accountId: string;
  conversationId: string;
  contactId?: string;
  phoneMasked: string;
  status: LeadWaStatus;
  at: string | null;
};

type Row = {
  lead_id: string;
  account_id: string;
  conversation_id: string;
  contact_id: string | null;
  customer_ref: string | null;
  masked: string | null;
  sender: string | null;
  direction: 'incoming' | 'outgoing' | 'command' | null;
  event_at: Date | null;
  state: string | null;
  handoff: string | null;
  prior_outgoing: boolean;
};

function progress(row: Row): LeadWaStatus {
  if (!row.direction) return 'created';
  if (row.direction === 'incoming') return row.prior_outgoing ? 'replied' : 'incoming';
  const state = row.handoff ?? row.state;
  switch (state) {
    case 'failed': case 'action_required': return 'failed';
    case 'queued': case 'preparing': case 'submitting': case 'processing': case 'accepted': return 'sending';
    case 'submitted': case 'submitted_to_device':
      return row.state === 'read' || row.state === 'delivered' ? row.state : 'submitted';
    case 'delivered': case 'read': return state;
    // Chatwoot can label the message sent before the device worker has submitted it.
    case 'sent': return 'sending';
    default: return 'unknown';
  }
}

@Injectable()
export class LeadWaProgressService {
  constructor(private readonly prisma: PrismaService, private readonly database: ChannelDatabase) {}

  private async access(workspaceId: string, leadIds: string[], actor: Actor): Promise<Access | null> {
    const ids = [...new Set(leadIds.map(followupUuid).filter((id): id is string => !!id))];
    if (!ids.length) return null;
    return this.prisma.withWorkspace(workspaceId, async tx => {
      const membership = await tx.membership.findFirst({
        where: { workspaceId, userId: actor.userId, status: 'active', user: { status: 'active' }, workspace: { status: 'ACTIVE' } },
        select: { id: true, role: true },
      });
      if (!membership || membership.role !== actor.role) return null;
      const candidates = await tx.$queryRaw<{ lead_id: string; buyer: string | null }[]>`
        WITH latest AS (
          SELECT DISTINCT ON (lead_id) id, lead_id, snapshot, workspace_id
            FROM public.qualified_lead
           WHERE workspace_id=${workspaceId}::uuid AND lead_id=ANY(${ids}::text[])
           ORDER BY lead_id, created_at DESC, id DESC
        )
        SELECT l.lead_id, COALESCE(e.buyer_company_id::text, l.snapshot #>> '{company_ref,canonical_company_id}') AS buyer
          FROM latest l
          LEFT JOIN public.followup_delivery d ON d.workspace_id=l.workspace_id AND d.qualified_lead_id=l.id
          LEFT JOIN public.followup_engagement e ON e.workspace_id=l.workspace_id AND e.id=d.engagement_id
         WHERE l.snapshot->'redacted' IS DISTINCT FROM 'true'::jsonb
           AND (d.id IS NULL OR d.lead_id::text=l.lead_id)`;
      const allowed = new Set<string>();
      for (const lead of candidates) {
        if (membership.role !== 'admin') {
          const access = await resolveMemberLeadAssignment(tx, workspaceId, actor.userId, {
            leadId: lead.lead_id, buyerCompanyId: lead.buyer,
          });
          if (!access.canAccessLead) continue;
        }
        allowed.add(lead.lead_id);
      }
      return { membershipId: membership.id, admin: membership.role === 'admin', allowedLeadIds: ids.filter(id => allowed.has(id)) };
    });
  }

  async authorized(workspaceId: string, leadIds: string[], actor: Actor): Promise<string[]> {
    return (await this.access(workspaceId, leadIds, actor))?.allowedLeadIds ?? [];
  }

  /** Timeline metadata only. Never infer a relationship from an address or a company name. */
  async mailEvents(workspaceId: string, leadId: string, actor: Actor) {
    const access = await this.access(workspaceId, [leadId], actor);
    if (!access?.allowedLeadIds.includes(leadId)) return [];
    return this.prisma.withWorkspace(workspaceId, async tx => {
      const thread = { workspaceId, OR: [
        { touch: { delivery: { workspaceId, leadId, ...(!access.admin && {
          engagement: { ownerMembershipId: access.membershipId },
        }) } }, attribution: null },
        ...(access.admin ? [{ attribution: { workspaceId, leadId, targetKind: 'qualified_lead' }, touchId: null }] : []),
      ] };
      const live = { workspaceId, erasedAt: null, erasureHoldAt: null, thread,
        OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }] };
      const received = await tx.followupMessage.findMany({
        where: { ...live, direction: 'inbound' },
        select: { id: true, arrivedAt: true }, orderBy: [{ arrivedAt: 'desc' }, { id: 'desc' }], take: 50,
      });
      // A followup_message is written at reservation time, before any SMTP receipt.
      // Require the original send ledger or the manual reply's exact batch + send pair.
      const accepted = access.admin ? await tx.outreachSend.findMany({
        where: { workspaceId, status: 'SENT', sentAt: { not: null },
          OR: [{ deliveryState: 'ACCEPTED' }, { deliveryState: null }],
          followupMessage: { ...live, direction: 'outbound' } },
        select: { id: true, sentAt: true }, orderBy: [{ sentAt: 'desc' }, { id: 'desc' }], take: 50,
      }) : [];
      const manual = access.admin ? await tx.$queryRaw<{ id: string; sentAt: Date }[]>`
        SELECT s.id, s.sent_at AS "sentAt"
          FROM public.outreach_manual_reply r
          JOIN public.followup_message m ON m.workspace_id=r.workspace_id AND m.id=r.message_id
            AND m.thread_id=r.thread_id AND m.reply_id=r.reply_id AND m.direction='inbound'
          JOIN public.followup_thread t ON t.workspace_id=m.workspace_id AND t.id=m.thread_id
          JOIN public.followup_touch x ON x.workspace_id=t.workspace_id AND x.id=t.touch_id
          JOIN public.followup_delivery d ON d.workspace_id=x.workspace_id AND d.id=x.delivery_id
          JOIN public.outreach_batch b ON b.workspace_id=r.workspace_id AND b.manual_reply_id=r.reply_id
          JOIN public.outreach_send s ON s.workspace_id=b.workspace_id AND s.batch_id=b.id AND s.id=b.manual_send_id
         WHERE r.workspace_id=${workspaceId}::uuid AND d.lead_id=${leadId}::uuid
           AND m.erased_at IS NULL AND m.erasure_hold_at IS NULL AND (m.retention_until IS NULL OR m.retention_until>now())
           AND NOT EXISTS (SELECT 1 FROM public.followup_thread_attribution a WHERE a.workspace_id=t.workspace_id AND a.thread_id=t.id)
           AND s.status='SENT' AND s.delivery_state='ACCEPTED' AND s.sent_at IS NOT NULL
         ORDER BY s.sent_at DESC,s.id DESC LIMIT 50` : [];
      const sent = access.admin ? await tx.outreachSentRecord.findMany({
        where: { workspaceId, thread, ...visibleSent() },
        select: { id: true, sentAt: true }, orderBy: [{ sentAt: 'desc' }, { id: 'desc' }], take: 50,
      }) : [];
      const outbound = [...new Map([...accepted, ...manual, ...sent].map(item => [item.id, item])).values()]
        .filter((item): item is { id: string; sentAt: Date } => item.sentAt !== null)
        .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime() || b.id.localeCompare(a.id)).slice(0, 50);
      return [
        ...received.map(m => ({ id: m.id, at: m.arrivedAt.toISOString(), direction: 'inbound' })),
        ...outbound.map(m => ({ id: m.id, at: m.sentAt.toISOString(), direction: 'outbound' })),
      ];
    });
  }

  async history(workspaceId: string, leadIds: string[], actor: Actor): Promise<{
    allowedLeadIds: string[]; items: LeadWaActivity[];
  }> {
    const access = await this.access(workspaceId, leadIds, actor);
    if (!access?.allowedLeadIds.length) return { allowedLeadIds: [], items: [] };
    const { allowedLeadIds } = access;
    // Current context only. Historical phone matches and manual customer notes are not
    // a conversation link. Do not expose bodies, lead snapshots or raw identifiers.
    const { rows } = await this.database.query<Row>(`
      SELECT link.reference_id AS lead_id,c.id AS conversation_id,c.channel_account_id AS account_id,
             o.contact_id,customer.reference_id AS customer_ref,c.peer_masked_identifier AS masked,
             peer.sender_identifier AS sender,ev.direction,ev.event_at,ev.state,delivery.status AS handoff,
             ev.direction='incoming' AND EXISTS (
               SELECT 1 FROM channels.chat_messages prev
                WHERE prev.workspace_id=c.workspace_id AND prev.conversation_id=c.id
                  AND prev.direction='outgoing' AND prev.origin IN ('saas_web','other_device')
                  AND prev.delivery_status IN ('submitted_to_device','delivered','read')
                  AND COALESCE(prev.sent_at,prev.created_at)<ev.event_at
             ) AS prior_outgoing
        FROM channels.chat_context_links link
        JOIN channels.chat_conversations c ON c.workspace_id=link.workspace_id AND c.id=link.conversation_id
        JOIN channels.channel_accounts a ON a.workspace_id=c.workspace_id AND a.id=c.channel_account_id
          AND a.provider='whatsapp' AND a.unbound_at IS NULL
        LEFT JOIN channels.lead_whatsapp_origins o ON o.workspace_id=c.workspace_id AND o.conversation_id=c.id
        LEFT JOIN channels.chat_context_links customer ON customer.workspace_id=c.workspace_id
          AND customer.conversation_id=c.id AND customer.kind='customer'
        LEFT JOIN LATERAL (
          SELECT sender_identifier FROM channels.personal_conversations pc
           WHERE pc.workspace_id=c.workspace_id AND pc.channel_id=c.channel_account_id
             AND pc.chatwoot_conversation_id=c.chatwoot_conversation_id
           ORDER BY pc.updated_at DESC LIMIT 1
        ) peer ON true
        LEFT JOIN LATERAL (
          (SELECT m.id,m.direction,m.delivery_status AS state,COALESCE(m.sent_at,m.created_at) AS event_at,
                  (m.direction='incoming') AS incoming
             FROM channels.chat_messages m
            WHERE m.workspace_id=c.workspace_id AND m.conversation_id=c.id
              AND ((m.direction='incoming' AND m.origin='inbound_peer' AND m.delivery_status='received')
                   OR (m.direction='outgoing' AND m.origin IN ('saas_web','other_device')))
            ORDER BY COALESCE(m.sent_at,m.created_at) DESC, (m.direction='incoming') DESC,m.id DESC LIMIT 1)
          UNION ALL
          (SELECT cmd.id,'command',cmd.status,cmd.created_at,false FROM channels.chat_commands cmd
            WHERE cmd.workspace_id=c.workspace_id AND cmd.conversation_id=c.id AND NOT EXISTS (
              SELECT 1 FROM channels.chat_messages msg
               WHERE msg.workspace_id=c.workspace_id AND msg.conversation_id=c.id
                 AND msg.direction='outgoing' AND msg.origin='saas_web'
                 AND (msg.command_id=cmd.id OR msg.chatwoot_message_id=cmd.upstream_message_id)
            )
            ORDER BY cmd.created_at DESC,cmd.id DESC LIMIT 1)
          ORDER BY event_at DESC,incoming DESC,id DESC LIMIT 1
        ) ev ON true
        LEFT JOIN LATERAL (
          SELECT d.status FROM channels.chat_platform_deliveries d
           WHERE d.workspace_id=c.workspace_id AND d.channel_account_id=c.channel_account_id
             AND d.conversation_id=c.id AND d.message_id=ev.id AND ev.direction='outgoing'
           ORDER BY d.created_at DESC,d.id DESC LIMIT 1
        ) delivery ON true
       WHERE link.workspace_id=$1 AND link.kind='lead' AND link.reference_id=ANY($2::text[])
         AND (o.conversation_id IS NULL OR (o.lead_id::text=link.reference_id AND (
           o.channel_account_id=c.channel_account_id OR EXISTS (
             SELECT 1 FROM channels.channel_account_rebind_links r
              WHERE r.workspace_id=c.workspace_id AND r.previous_account_id=o.channel_account_id
                AND r.current_account_id=c.channel_account_id AND r.proof_kind='verified_same_fingerprint'
                AND r.account_fingerprint=a.account_fingerprint
           ))))
       ORDER BY ev.event_at DESC NULLS LAST,c.created_at DESC,c.id DESC`, [workspaceId, allowedLeadIds]);
    const visible = access.admin || !rows.length ? rows : await this.visibleRows(workspaceId, access.membershipId, rows);
    return {
      allowedLeadIds,
      items: visible.map(row => ({
        leadId: row.lead_id, accountId: row.account_id, conversationId: row.conversation_id,
        ...(access.admin && row.contact_id ? { contactId: row.contact_id } : {}),
        phoneMasked: maskPeerIdentifier(row.sender) ?? (row.masked && /^(?:\+|LID-)?\d{0,2}\*{3,}\d{0,4}$/.test(row.masked) ? row.masked : ''),
        status: progress(row), at: row.event_at?.toISOString() ?? null,
      })),
    };
  }

  private async visibleRows(workspaceId: string, membershipId: string, rows: Row[]) {
    const customers = rows.flatMap(row => followupUuid(row.customer_ref) ?? []);
    return this.prisma.withWorkspace(workspaceId, async tx => {
      const owned = customers.length ? await tx.followupEngagement.findMany({
        where: { workspaceId, id: { in: customers }, ownerMembershipId: membershipId },
        select: { id: true },
      }) : [];
      const permitted = new Set(owned.map(row => row.id));
      const sources = await tx.purchaseSource.findMany({
        where: { workspaceId, origin: 'chat', threadId: { in: rows.map(row => row.conversation_id) } },
        select: { threadId: true, links: { where: { active: true }, select: { project: { select: PROJECT_OWNER_SELECT } } } },
      });
      const hidden = new Set(sources.filter(source => source.links.some(link =>
        !canAccessPurchaseProject({ id: membershipId, admin: false }, link.project),
      )).map(source => source.threadId));
      return rows.filter(row => !hidden.has(row.conversation_id)
        && (row.customer_ref === null || permitted.has(row.customer_ref)));
    });
  }
}
