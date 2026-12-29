import { ConflictException, Inject, Injectable, ServiceUnavailableException } from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { derivePeerIdentity, normalizePhoneJid } from './chat-peer-identity.js';
import { isWaStopped } from './lead-wa-progress-stop.js';
import { ChatProvisioningRepository } from './chat-provisioning.repository.js';
import { ChatProvisioningService } from './chat-provisioning.service.js';
import { ChatReadRepository, type WhatsappProjectionLease } from './chat-read.repository.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient } from './chatwoot-client.js';

export type LeadWaOpenInput = {
  workspaceId: string;
  userId: string;
  leadId: string;
  qualifiedLeadId: string;
  customerId?: string;
  contactId: string | null;
  contactPointId: string | null;
  channelAccountId: string;
  generation: number;
  phoneE164: string;
  targetId: string;
  requestId: string;
  digest: string;
};

function conflict(code = 'CHAT_PEER_ALIAS_CONFLICT'): never {
  const message = code === 'CHANNEL_DNC_SUPPRESSED' ? '客户已要求停止联系。'
    : code === 'CHAT_NOT_CONNECTED' ? '业务账号已断开或绑定已变化，请刷新后重试。'
    : code === 'PROJECTION_IN_FLIGHT' ? '此会话正在同步，请稍后刷新。'
    : '无法确认会话或号码归属，请在共享收件箱核对。';
  throw new ConflictException({ error: { code, message } });
}

function peerFor(workspaceId: string, phoneE164: string) {
  if (!/^\+[1-9]\d{6,14}$/u.test(phoneE164)) conflict('CHANNEL_PEER_INVALID');
  const peer = derivePeerIdentity(workspaceId, { sender: phoneE164 });
  if (!peer.pnJid || !peer.phoneFingerprint || !peer.phoneDigits) conflict('CHANNEL_PEER_INVALID');
  return { ...peer, pnJid: peer.pnJid, phoneFingerprint: peer.phoneFingerprint, phoneDigits: peer.phoneDigits };
}

type Peer = ReturnType<typeof peerFor>;
type Remote = { contactId: number; id: number };
type OpenResult = { conversationId: string; created: boolean; replayed: boolean };

/** Called only after the lead, precise recipient, policy and user confirmation have been verified.
 * Never create a conversation in the preview path. No inbound message is fabricated here. */
@Injectable()
export class LeadWaConversationService {
  constructor(
    private readonly database: ChannelDatabase,
    private readonly chat: ChatReadRepository,
    private readonly provisioning: ChatProvisioningService,
    private readonly bindings: ChatProvisioningRepository,
    @Inject(CHANNEL_CHATWOOT_CLIENT) private readonly client: ChatwootClient | null,
  ) {}

  async find(workspaceId: string, channelAccountId: string, phoneE164: string): Promise<string | null> {
    const peer = peerFor(workspaceId, phoneE164);
    const match = await this.chat.findExistingBusinessConversationByAliases(workspaceId, channelAccountId,
      peer.aliases, [peer.pnJid, phoneE164, peer.phoneDigits, peer.phoneDigits + '@c.us'], peer.phoneDigits, true);
    if (match === 'conflict' || (match && !match.id)) conflict();
    if (!match) return null;
    const mapping = await this.chat.conversationPeerMapping(workspaceId, match.id);
    if (!mapping || mapping.channel_account_id !== channelAccountId ||
        normalizePhoneJid(mapping.peer_identifier) !== peer.pnJid ||
        !mapping.account_inbox_id || mapping.conversation_inbox_id !== mapping.account_inbox_id) conflict();
    return match.id;
  }

  async open(input: LeadWaOpenInput): Promise<OpenResult> {
    const { workspaceId, channelAccountId, generation, phoneE164 } = input;
    const peer = peerFor(workspaceId, phoneE164);
    const mapping = await this.chat.findAccountInbox(workspaceId, channelAccountId, generation);
    const inbox = Number(mapping?.chatwoot_inbox_id);
    if (!mapping || !Number.isSafeInteger(inbox) || inbox < 1) conflict('CHAT_NOT_CONNECTED');
    const binding = await this.bindings.status(workspaceId);
    const account = Number(binding?.chatwoot_account_id);
    if (!binding?.personal_whatsapp_enabled || binding.status !== 'active' ||
      binding.chat_provisioning_state !== 'active' || !Number.isSafeInteger(account) || account < 1) {
      conflict('CHATWOOT_NOT_PROVISIONED');
    }
    const leases: WhatsappProjectionLease[] = [];
    try {
      let existing = await this.find(workspaceId, channelAccountId, phoneE164);
      if (!existing) {
        // Use exactly the same per-alias lease keys and ordering as the inbound projector.
        const ids = peer.aliases.map(({ kind, value }) => 'wa:peer:' + createHash('sha256')
          .update(JSON.stringify([workspaceId, channelAccountId, generation, [kind, value]])).digest('base64url')).sort();
        const owner = randomUUID();
        for (const key of ids) {
          const lease = await this.chat.claimWhatsappProjection(workspaceId, 'personal_whatsapp_peer_init', key, owner);
          if (!lease || lease === 'projected') conflict('PROJECTION_IN_FLIGHT');
          leases.push(lease);
        }
        existing = await this.find(workspaceId, channelAccountId, phoneE164);
      }
      if (!existing && await isWaStopped(this.database, workspaceId, peer.phoneDigits)) conflict('CHANNEL_DNC_SUPPRESSED');
      const remote = existing ? null : await this.prepareRemote(input, peer, leases, account, inbox);
      return await this.database.transaction(async client => {
        await this.lockBinding(client, input, account, inbox);
        // A STOP may have arrived while Chatwoot was creating the remote peer.
        if (!existing && await isWaStopped(client, workspaceId, peer.phoneDigits)) conflict('CHANNEL_DNC_SUPPRESSED');
        const conversationId = existing ?? await this.insert(client, input, peer, inbox, remote!, leases);
        return this.link(client, input, peer, inbox, conversationId, !existing);
      });
    } catch (cause) {
      if (cause instanceof ConflictException) throw cause;
      if (cause instanceof Error && ['CHAT_PEER_ALIAS_CONFLICT', 'PROJECTION_IN_FLIGHT'].includes(cause.message)) {
        conflict(cause.message);
      }
      throw new ServiceUnavailableException({ error: {
        code: 'LEAD_WHATSAPP_UNCONFIRMED', message: '暂时无法确认会话状态，请刷新核对，勿重复发送。',
      } });
    } finally {
      for (const lease of leases) {
        await this.chat.markReceipt(lease.workspaceId, lease.source, lease.eventId, 'failed', undefined,
          lease.workerId, lease.attemptCount).catch(() => undefined);
      }
    }
  }

  private async prepareRemote(input: LeadWaOpenInput, peer: Peer, leases: WhatsappProjectionLease[],
    account: number, inboxId: number): Promise<Remote> {
    const { workspaceId, requestId } = input;
    const prior = await this.database.query(
      'SELECT 1 FROM channels.lead_whatsapp_origins WHERE workspace_id=$1 AND request_id=$2', [workspaceId, requestId]);
    if (prior.rowCount) conflict('IDEMPOTENCY_CONFLICT');
    const client = this.client;
    if (!client) conflict('CHATWOOT_NOT_PROVISIONED');
    const { accountId, token } = await this.provisioning.accountChatContext(workspaceId);
    if (accountId !== account) conflict('CHAT_NOT_CONNECTED');
    const sourceId = peer.pnJid;
    const hits = await client.searchContacts(accountId, token, sourceId);
    const exact = hits.filter(item => item.identifier === sourceId);
    const priorWrite = leases.some(lease => lease.writeStarted);
    if (exact.length > 1) conflict();
    let contactId: number;
    if (exact.length) {
      contactId = Number(exact[0]!.id);
      if (!Number.isSafeInteger(contactId) || contactId < 1) conflict();
      const id = await client.findConversationForContact(accountId, token, { inboxId, contactId, sourceId });
      if (id) {
        // A previously unassociated upstream conversation is not a new business thread.
        if (!priorWrite || leases.some(lease => lease.conversationId !== null && lease.conversationId !== id)) conflict();
        await this.chat.recordWhatsappWriteIntent(leases, id);
        return { contactId, id };
      }
    } else {
      if (priorWrite) conflict('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
      await this.chat.recordWhatsappWriteIntent(leases, null);
      contactId = await client.createContact(accountId, token, {
        identifier: sourceId, name: peer.maskedIdentifier ?? peer.stableShortCode,
      });
    }
    if (priorWrite) conflict('WHATSAPP_UPSTREAM_WRITE_UNCONFIRMED');
    await this.chat.recordWhatsappWriteIntent(leases, null);
    const id = await client.createConversation(accountId, token, { inboxId, contactId, sourceId });
    await this.chat.recordWhatsappWriteIntent(leases, id);
    return { contactId, id };
  }

  private async lockBinding(client: PoolClient, input: LeadWaOpenInput, account: number, inbox: number) {
    const { workspaceId, channelAccountId, generation } = input;
    const binding = await client.query(`
      SELECT 1 FROM channels.workspace_bindings
       WHERE workspace_id=$1 AND status='active' AND personal_whatsapp_enabled
         AND chat_provisioning_state='active' AND chatwoot_account_id=$2 FOR UPDATE
    `, [workspaceId, account]);
    if (!binding.rowCount) conflict('CHAT_NOT_CONNECTED');
    const current = await client.query(`
      SELECT 1 FROM channels.channel_accounts a
        JOIN channels.channel_device_sessions s ON s.workspace_id=a.workspace_id AND s.channel_account_id=a.id
         AND s.generation=a.connection_generation AND s.revoked_at IS NULL AND s.status='connected'
       WHERE a.workspace_id=$1 AND a.id=$2 AND a.provider='whatsapp' AND a.status='connected'
         AND a.connection_generation=$3 AND a.chatwoot_inbox_id=$4 AND a.account_fingerprint IS NOT NULL
         AND a.unbound_at IS NULL AND a.unbind_requested_at IS NULL FOR UPDATE OF a,s
    `, [workspaceId, channelAccountId, generation, inbox]);
    if (!current.rowCount) conflict('CHAT_NOT_CONNECTED');
  }

  private async insert(client: PoolClient, input: LeadWaOpenInput, peer: Peer, inbox: number, remote: Remote,
    leases: WhatsappProjectionLease[]) {
    const { workspaceId, channelAccountId } = input;
    for (const lease of leases) {
      const held = await client.query(`
        SELECT 1 FROM channels.webhook_receipts WHERE workspace_id=$1 AND source=$2 AND event_id=$3
          AND lease_owner=$4 AND attempt_count=$5 AND status='processing'
          AND upstream_conversation_id=$6 AND lease_expires_at>clock_timestamp() FOR UPDATE
      `, [workspaceId, lease.source, lease.eventId, lease.workerId, lease.attemptCount, remote.id]);
      if (!held.rowCount) conflict('PROJECTION_IN_FLIGHT');
    }
    // Chatwoot's conversation-created callback may arrive before its create response.
    // Only adopt an empty placeholder owned by this exact account and inbox.
    const { rows: [row] } = await client.query<{id: string; channel_account_id: string}>(`
      INSERT INTO channels.chat_conversations AS c
        (workspace_id,id,channel_account_id,origin_channel_account_id,chatwoot_conversation_id,inbox_id,
         status,peer_masked_identifier,peer_stable_short_code)
      VALUES ($1,gen_random_uuid(),$2,$2,$3,$4,'open',$5,$6)
      ON CONFLICT (workspace_id,chatwoot_conversation_id) DO UPDATE
         SET peer_masked_identifier=EXCLUDED.peer_masked_identifier,peer_stable_short_code=EXCLUDED.peer_stable_short_code,
             resource_version=c.resource_version+1,updated_at=now()
       WHERE c.channel_account_id=$2 AND c.inbox_id=$4 AND c.primary_participant_id IS NULL
         AND c.last_inbound_at IS NULL AND c.last_outbound_at IS NULL AND c.status='open'
         AND NOT EXISTS (SELECT 1 FROM channels.chat_messages m WHERE m.workspace_id=$1 AND m.conversation_id=c.id)
         AND NOT EXISTS (SELECT 1 FROM channels.chat_conversation_peer_aliases a WHERE a.workspace_id=$1 AND a.conversation_id=c.id)
         AND NOT EXISTS (SELECT 1 FROM channels.personal_conversations p WHERE p.workspace_id=$1 AND p.chatwoot_conversation_id=$3)
      RETURNING id,channel_account_id
    `, [workspaceId, channelAccountId, remote.id, inbox, peer.maskedIdentifier, peer.stableShortCode]);
    if (!row) conflict();
    await this.chat.savePersonalConversation({
      workspaceId, channelId: channelAccountId, sender: peer.pnJid,
      chatwootContactId: remote.contactId, chatwootConversationId: remote.id,
    }, client);
    await this.chat.savePeerAliases(client, workspaceId, row, peer.aliases);
    return row.id;
  }

  private async link(client: PoolClient, input: LeadWaOpenInput, peer: Peer, inbox: number, conversationId: string,
    created: boolean): Promise<OpenResult> {
    const { workspaceId, channelAccountId, leadId, qualifiedLeadId, requestId, userId, contactId, contactPointId } = input;
    const exact = await client.query(`
      SELECT 1 FROM channels.chat_conversations c WHERE c.workspace_id=$1 AND c.id=$2
        AND c.channel_account_id=$3 AND c.inbox_id=$4 AND c.status<>'resolved' FOR UPDATE
    `, [workspaceId, conversationId, channelAccountId, inbox]);
    if (!exact.rowCount) conflict();
    await client.query(`
      INSERT INTO channels.chat_context_revisions (workspace_id,conversation_id,version)
      VALUES ($1,$2,1) ON CONFLICT DO NOTHING
    `, [workspaceId, conversationId]);
    await client.query(`
      SELECT version FROM channels.chat_context_revisions WHERE workspace_id=$1 AND conversation_id=$2 FOR UPDATE
    `, [workspaceId, conversationId]);
    const { rows: links } = await client.query<{kind: string; reference_id: string}>(`
      SELECT kind,reference_id FROM channels.chat_context_links WHERE workspace_id=$1 AND conversation_id=$2
    `, [workspaceId, conversationId]);
    if (created ? links.length > 0 : !links.some(l => l.kind === 'lead' && l.reference_id === leadId)) conflict('CHAT_LEAD_CONFLICT');
    const { rows: origins } = await client.query<{ replay: boolean; matches: boolean; same_target: boolean }>(`
      SELECT request_id=$3 AS replay,
             (conversation_id=$2 AND user_id=$4 AND target_id=$5 AND digest=$6 AND
              channel_account_id=$9 AND generation=$10) AS matches,
             (lead_id=$7 AND qualified_lead_id=$8 AND phone_fingerprint=$11
              AND contact_id IS NOT DISTINCT FROM $12::uuid
              AND contact_point_id IS NOT DISTINCT FROM $13::uuid) AS same_target
        FROM channels.lead_whatsapp_origins
       WHERE workspace_id=$1 AND (request_id=$3 OR conversation_id=$2)
    `, [workspaceId, conversationId, requestId, userId, input.targetId, input.digest, leadId, qualifiedLeadId,
      channelAccountId, input.generation, peer.phoneFingerprint, contactId, contactPointId]);
    if (origins.some(o => o.replay && (!o.matches || !o.same_target))) conflict('IDEMPOTENCY_CONFLICT');
    if (origins.some(o => !o.same_target)) conflict('CHAT_LEAD_CONFLICT');
    if (!created) return { conversationId, created: false, replayed: origins.some(o => o.replay) };
    await client.query(`
      INSERT INTO channels.chat_context_links (workspace_id,conversation_id,kind,reference_id,updated_by,version)
      VALUES ($1,$2,'lead',$3,$4,1)
    `, [workspaceId, conversationId, leadId, userId]);
    if (input.customerId) await client.query(`
      INSERT INTO channels.chat_context_links (workspace_id,conversation_id,kind,reference_id,updated_by,version)
      VALUES ($1,$2,'customer',$3,$4,1)
    `, [workspaceId, conversationId, input.customerId, userId]);
    await client.query(`
      UPDATE channels.chat_context_revisions SET version=version+1, updated_at=now() WHERE workspace_id=$1 AND conversation_id=$2
    `, [workspaceId, conversationId]);
    await client.query(`
      INSERT INTO channels.lead_whatsapp_origins
        (workspace_id,conversation_id,channel_account_id,generation,lead_id,qualified_lead_id,
         user_id,request_id,contact_id,contact_point_id,phone_fingerprint,target_id,digest)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
    `, [workspaceId, conversationId, channelAccountId, input.generation, leadId, qualifiedLeadId, userId, requestId,
      contactId, contactPointId, peer.phoneFingerprint, input.targetId, input.digest]);
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1,$2,'lead_whatsapp.open',$3,'CONFIRMED')
    `, [workspaceId, userId, conversationId]);
    return { conversationId, created: true, replayed: false };
  }
}
