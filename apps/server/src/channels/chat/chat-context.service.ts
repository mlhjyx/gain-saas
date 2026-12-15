import { Inject, Injectable, Logger } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { resolveMemberLeadAssignment } from '../../followup/member-lead-access.js';
import { APP_CONFIG } from '../../shared/config.module.js';
import type { AppConfig } from '../../config/configuration.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { EngineTokenSigner } from '../../service/engine-token.signer.js';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { ChatBuyerLeadService, type BuyerLeadChoice, type NewBuyerLead } from './chat-buyer-lead.service.js';

export type ChatContextLinkKind = 'lead' | 'customer';
export type ChatContextActor = { userId: string; role: string };
export type ChatContextLink = {
  kind: ChatContextLinkKind;
  referenceId: string;
  updatedAt: string;
  updatedBy: string | null;
};

export class ChatContextReferenceError extends Error {
  constructor(readonly kind: ChatContextLinkKind) {
    super('CHAT_CONTEXT_REFERENCE_INVALID');
  }
}

export class ChatContextVersionError extends Error {
  constructor() { super('CHAT_CONTEXT_VERSION_CONFLICT'); }
}

/**
 * CH-R06：会话上下关联按发起人自身的资料权限读取和写入。
 * - customerRef = GainOS FollowupEngagement.id；管理员或该记录 owner 可读。
 * - leadRef = 引擎 leadId；用当前用户角色的短时身份走现有 lead package 读合同。
 * - 写入按 conversation revision 乐观并发；受限资料不返回引用，也不会被误清。
 */
@Injectable()
export class ChatContextService {
  private readonly logger = new Logger(ChatContextService.name);

  constructor(
    private readonly database: ChannelDatabase,
    private readonly prisma: PrismaService,
    private readonly signer: EngineTokenSigner,
    private readonly buyers: ChatBuyerLeadService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
  ) {}

  async conversationExists(workspaceId: string, conversationId: string): Promise<boolean> {
    const { rowCount } = await this.database.query(`
      SELECT 1 FROM channels.chat_conversations WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, conversationId]);
    return rowCount === 1;
  }

  async read(workspaceId: string, conversationId: string, actor: ChatContextActor) {
    if (!(await this.conversationExists(workspaceId, conversationId))) return null;
    // Capture the version before the visibility reads. A concurrent write then requires a refresh.
    const version = await this.revisionVersion(workspaceId, conversationId);
    const rows = await this.rawLinks(workspaceId, conversationId);
    const membershipId = await this.membershipId(workspaceId, actor.userId);
    const visible = [];
    let buyerLead: BuyerLeadChoice | null = null;
    for (const row of rows) {
      if (row.kind === 'lead') {
        buyerLead = await this.buyerLead(workspaceId, actor, row.reference_id);
        if (buyerLead) visible.push(row);
      } else if (await this.referenceVisible(workspaceId, actor, membershipId, row.kind, row.reference_id)) {
        visible.push(row);
      }
    }
    return { ...linksPayload(conversationId, visible, version), buyerLead };
  }

  async buyerChoices(workspaceId: string, conversationId: string, search: string, actor?: ChatContextActor) {
    if (!(await this.conversationExists(workspaceId, conversationId))) return null;
    return this.buyers.list(workspaceId, search, actor);
  }

  async createBuyer(
    workspaceId: string, conversationId: string, actor: ChatContextActor, input: NewBuyerLead, expectedVersion: number,
  ) {
    if (!(await this.conversationExists(workspaceId, conversationId))) return null;
    const current = (await this.rawLinks(workspaceId, conversationId)).find(({ kind }) => kind === 'lead');
    if (current && !(await this.buyerLead(workspaceId, actor, current.reference_id))) {
      throw new ChatContextReferenceError('lead');
    }
    return this.database.transaction(async (client) => {
      const { rows: [binding] } = await client.query<{ status: string }>(`
        SELECT status FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE
      `, [workspaceId]);
      if (binding?.status !== 'active') return null;
      const found = await client.query(
        'SELECT 1 FROM channels.chat_conversations WHERE workspace_id = $1 AND id = $2',
        [workspaceId, conversationId],
      );
      if (found.rowCount !== 1) return null;
      await this.lockRevision(client, workspaceId, conversationId, expectedVersion);
      const buyerLead = await this.buyers.create(client, workspaceId, actor.userId, input);
      await this.writeLink(client, workspaceId, conversationId, actor.userId, 'lead', buyerLead.id);
      await this.advanceRevision(client, workspaceId, conversationId);
      return { buyerLead, version: expectedVersion + 1 };
    });
  }

  async update(
    workspaceId: string, conversationId: string, actor: ChatContextActor,
    input: { leadRef?: null | string; customerRef?: null | string },
    expectedVersion?: number,
  ) {
    if (!(await this.conversationExists(workspaceId, conversationId))) return null;
    const existing = await this.rawLinks(workspaceId, conversationId);
    const membershipId = await this.membershipId(workspaceId, actor.userId);
    // 改绑/解除前核验当前引用；受限时保护原关联，不执行任何写入。
    for (const [kind, value] of [['lead', input.leadRef], ['customer', input.customerRef]] as const) {
      if (value === undefined) continue;
      const current = existing.find((row) => row.kind === kind);
      if (current && !(await this.referenceVisible(workspaceId, actor, membershipId, kind, current.reference_id))) {
        throw new ChatContextReferenceError(kind);
      }
    }
    if (input.customerRef) {
      const customer = await this.prisma.withWorkspace(workspaceId, (tx) =>
        tx.followupEngagement.findFirst({
          where: { workspaceId, id: input.customerRef! }, select: { id: true, ownerMembershipId: true },
        }));
      if (!customer || (actor.role !== 'admin' && customer.ownerMembershipId !== membershipId)) {
        throw new ChatContextReferenceError('customer');
      }
    }
    if (input.leadRef && !(await this.buyerLead(workspaceId, actor, input.leadRef))) {
      throw new ChatContextReferenceError('lead');
    }
    await this.database.transaction(async (client) => {
      await this.lockRevision(client, workspaceId, conversationId, expectedVersion);
      for (const [kind, reference] of [['lead', input.leadRef], ['customer', input.customerRef]] as const) {
        if (reference === undefined) continue;
        if (reference === null) {
          await client.query(`
            DELETE FROM channels.chat_context_links WHERE workspace_id = $1 AND conversation_id = $2 AND kind = $3
          `, [workspaceId, conversationId, kind]);
        } else {
          await this.writeLink(client, workspaceId, conversationId, actor.userId, kind, reference);
        }
      }
      await this.advanceRevision(client, workspaceId, conversationId);
    });
    return this.read(workspaceId, conversationId, actor);
  }

  async clear(
    workspaceId: string, conversationId: string, actor: ChatContextActor, expectedVersion?: number,
  ): Promise<boolean> {
    if (!(await this.conversationExists(workspaceId, conversationId))) return false;
    const existing = await this.rawLinks(workspaceId, conversationId);
    const membershipId = await this.membershipId(workspaceId, actor.userId);
    for (const row of existing) {
      if (!(await this.referenceVisible(workspaceId, actor, membershipId, row.kind, row.reference_id))) {
        throw new ChatContextReferenceError(row.kind);
      }
    }
    await this.database.transaction(async (client) => {
      await this.lockRevision(client, workspaceId, conversationId, expectedVersion);
      await client.query(`
        DELETE FROM channels.chat_context_links WHERE workspace_id = $1 AND conversation_id = $2
      `, [workspaceId, conversationId]);
      await this.advanceRevision(client, workspaceId, conversationId);
    });
    return true;
  }

  private async lockRevision(client: PoolClient, workspaceId: string, conversationId: string, version?: number) {
    await client.query(`
      INSERT INTO channels.chat_context_revisions (workspace_id, conversation_id, version)
      VALUES ($1, $2, 1) ON CONFLICT (workspace_id, conversation_id) DO NOTHING
    `, [workspaceId, conversationId]);
    const { rows: [revision] } = await client.query<{ version: string }>(`
      SELECT version::text FROM channels.chat_context_revisions
       WHERE workspace_id = $1 AND conversation_id = $2 FOR UPDATE
    `, [workspaceId, conversationId]);
    if (version !== undefined && version !== Number(revision.version)) throw new ChatContextVersionError();
  }

  private async advanceRevision(client: PoolClient, workspaceId: string, conversationId: string) {
    await client.query(`
      UPDATE channels.chat_context_revisions
         SET version = version + 1, updated_at = now()
       WHERE workspace_id = $1 AND conversation_id = $2
    `, [workspaceId, conversationId]);
  }

  private async writeLink(
    client: PoolClient, workspaceId: string, conversationId: string, userId: string,
    kind: ChatContextLinkKind, reference: string,
  ) {
    await client.query(`
      INSERT INTO channels.chat_context_links (workspace_id, conversation_id, kind, reference_id, updated_by, version)
      VALUES ($1, $2, $3, $4, $5, 1)
      ON CONFLICT (workspace_id, conversation_id, kind) DO UPDATE
        SET reference_id = EXCLUDED.reference_id, updated_by = EXCLUDED.updated_by,
            version = channels.chat_context_links.version + 1, updated_at = now()
    `, [workspaceId, conversationId, kind, reference, userId]);
  }

  private async rawLinks(workspaceId: string, conversationId: string) {
    const { rows } = await this.database.query<{
      kind: ChatContextLinkKind; reference_id: string; updated_at: Date; updated_by: string | null;
    }>(`
      SELECT kind, reference_id, updated_at, updated_by
        FROM channels.chat_context_links WHERE workspace_id = $1 AND conversation_id = $2
    `, [workspaceId, conversationId]);
    return rows;
  }

  private async revisionVersion(workspaceId: string, conversationId: string): Promise<number> {
    const { rows: [row] } = await this.database.query<{ version: string }>(`
      SELECT version::text FROM channels.chat_context_revisions
       WHERE workspace_id = $1 AND conversation_id = $2
    `, [workspaceId, conversationId]);
    return row ? Number(row.version) : 1;
  }

  private async membershipId(workspaceId: string, userId: string): Promise<string | null> {
    const membership = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.membership.findFirst({
        where: { workspaceId, userId, status: 'active' }, select: { id: true },
      }));
    return membership?.id ?? null;
  }

  private async referenceVisible(
    workspaceId: string, actor: ChatContextActor, membershipId: string | null,
    kind: ChatContextLinkKind, referenceId: string,
  ): Promise<boolean> {
    if (kind === 'lead') return Boolean(await this.buyerLead(workspaceId, actor, referenceId));
    const customer = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.followupEngagement.findFirst({
        where: { workspaceId, id: referenceId }, select: { id: true, ownerMembershipId: true },
      }));
    if (!customer) return false;
    return actor.role === 'admin' || (membershipId !== null && customer.ownerMembershipId === membershipId);
  }

  private async buyerLead(workspaceId: string, actor: ChatContextActor, leadRef: string): Promise<BuyerLeadChoice | null> {
    const manual = await this.buyers.findManual(workspaceId, leadRef);
    if (manual) return manual;
    if (actor.role !== 'admin') {
      const access = await this.prisma.withWorkspace(workspaceId, (tx) =>
        resolveMemberLeadAssignment(tx, workspaceId, actor.userId, { leadId: leadRef }),
      );
      if (!access.canAccessLead) return null;
    }
    try {
      const token = await this.signer.mint({
        subjectId: actor.userId, workspaceId,
        roles: [actor.role === 'admin' ? 'saas-admin' : 'saas-member'],
      });
      const response = await fetch(new URL(`/api/v1/leads/${encodeURIComponent(leadRef)}/package`, this.config.ENGINE_ORIGIN), {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(5_000),
      });
      if (response.status !== 200) return null;
      const { data } = await response.json() as {
        data?: { lead_id?: string; leadId?: string; company?: { name?: string; domain?: string; country?: string } };
      };
      if (data?.lead_id !== leadRef && data?.leadId !== leadRef) return null;
      return {
        id: leadRef, source: 'confirmed', name: null, company: data.company?.name ?? null,
        hint: data.company?.domain ?? data.company?.country ?? null,
      };
    } catch {
      this.logger.warn('上下文线索资料读取失败');
      return null;
    }
  }
}

function linksPayload(
  conversationId: string,
  rows: Array<{
    kind: ChatContextLinkKind; reference_id: string; updated_at: Date; updated_by: string | null;
  }>,
  version: number,
) {
  const links = rows.map((row) => ({
    kind: row.kind,
    referenceId: row.reference_id,
    updatedAt: row.updated_at.toISOString(),
    updatedBy: row.updated_by,
  }));
  const latest = rows.reduce<Date | null>((current, row) =>
    !current || row.updated_at > current ? row.updated_at : current, null);
  return {
    conversationId,
    leadRef: rows.find((row) => row.kind === 'lead')?.reference_id ?? null,
    customerRef: rows.find((row) => row.kind === 'customer')?.reference_id ?? null,
    links,
    version,
    updatedAt: latest?.toISOString() ?? null,
  };
}
