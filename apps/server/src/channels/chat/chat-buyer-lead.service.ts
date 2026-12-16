import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { resolveMemberLeadAssignment } from '../../followup/member-lead-access.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { PrismaService } from '../../shared/prisma.service.js';
import { ChannelDatabase } from '../persistence/channel-database.js';

export type NewBuyerLead = { name: string; company?: string; email?: string; phone?: string };
type BuyerLeadFields = { id: string; name: string | null; company: string | null; hint: string | null };
export type BuyerLeadChoice = BuyerLeadFields & { source: 'confirmed' | 'manual' };

const MAX_RESULTS = 30;
const MEMBER_SCAN_LIMIT = 120;
const contactPurpose = 'channels:chat-buyer-lead:contact';

@Injectable()
export class ChatBuyerLeadService {
  constructor(
    private readonly database: ChannelDatabase,
    private readonly prisma: PrismaService,
    private readonly crypto: PiiCryptoService,
  ) {}

  async list(
    workspaceId: string,
    search: string,
    actor?: { userId: string; role: string },
  ) {
    const [manual, confirmed] = await Promise.all([
      this.database.query<BuyerLeadFields>(`
        SELECT id, buyer_name AS name, company_name AS company, contact_hint AS hint
          FROM channels.chat_buyer_leads
         WHERE workspace_id = $1
           AND strpos(lower(concat_ws(' ', buyer_name, company_name)), lower($2)) > 0
         ORDER BY created_at DESC, id
         LIMIT $3
      `, [workspaceId, search, MAX_RESULTS + 1]),
      this.listPermittedConfirmedLeads(workspaceId, search, actor),
    ]);
    return {
      choices: [
        ...confirmed.slice(0, MAX_RESULTS).map((row) => ({ ...row, source: 'confirmed' as const })),
        ...manual.rows.slice(0, MAX_RESULTS).map((row) => ({ ...row, source: 'manual' as const })),
      ],
      more: confirmed.length > MAX_RESULTS || manual.rows.length > MAX_RESULTS,
    };
  }

  private async listPermittedConfirmedLeads(
    workspaceId: string,
    search: string,
    actor?: { userId: string; role: string },
  ): Promise<BuyerLeadFields[]> {
    // 缺省 actor 时 fail-closed，不暴露受限线索。
    if (!actor?.userId) return [];

    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const membership = await tx.membership.findFirst({
        where: { workspaceId, userId: actor.userId, status: 'active', user: { status: 'active' } },
        select: { id: true, role: true },
      });
      if (!membership) return [];
      const isAdmin = membership.role === 'admin';
      const scanLimit = isAdmin ? MAX_RESULTS + 1 : MEMBER_SCAN_LIMIT;

      const candidates = await tx.$queryRaw<BuyerLeadFields[]>`
        WITH latest AS (
          SELECT DISTINCT ON (lead_id) lead_id AS id, snapshot, created_at
            FROM public.qualified_lead
           WHERE workspace_id = ${workspaceId}::uuid
             AND lead_id ~ '^[0-9a-fA-F-]{36}$'
           ORDER BY lead_id, created_at DESC, qualified_lead.id DESC
        )
        SELECT id, NULL::text AS name,
               snapshot #>> '{company_ref,name}' AS company,
               COALESCE(snapshot #>> '{company_ref,domain}', snapshot #>> '{company_ref,country}') AS hint
          FROM latest
         WHERE snapshot->'redacted' IS DISTINCT FROM 'true'::jsonb
           AND NULLIF(snapshot #>> '{company_ref,name}', '') IS NOT NULL
           AND strpos(lower(concat_ws(' ', snapshot #>> '{company_ref,name}',
                 snapshot #>> '{company_ref,domain}', snapshot #>> '{company_ref,country}')), lower(${search})) > 0
         ORDER BY created_at DESC, id
         LIMIT ${scanLimit}
      `;

      if (isAdmin) return candidates;

      const visible: BuyerLeadFields[] = [];
      for (const row of candidates) {
        const access = await resolveMemberLeadAssignment(tx, workspaceId, actor.userId, { leadId: row.id });
        if (access.canAccessLead) {
          visible.push(row);
          if (visible.length > MAX_RESULTS) break;
        }
      }
      return visible;
    });
  }

  async findManual(workspaceId: string, id: string): Promise<BuyerLeadChoice | null> {
    const { rows: [row] } = await this.database.query<BuyerLeadFields>(`
      SELECT id, buyer_name AS name, company_name AS company, contact_hint AS hint
        FROM channels.chat_buyer_leads WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, id]);
    return row ? { ...row, source: 'manual' } : null;
  }

  async create(client: PoolClient, workspaceId: string, userId: string, buyer: NewBuyerLead): Promise<BuyerLeadChoice> {
    const { name, company, phone, email } = buyer;
    const contact = phone || email
      ? this.crypto.encryptSecret(workspaceId, JSON.stringify({ phone, email }), contactPurpose).ciphertext
      : null;
    const phoneDigits = phone?.replace(/\D/g, '');
    const hint = phoneDigits ? '电话尾号 ' + phoneDigits.slice(-4) : email ? '邮箱已填写' : null;
    const { rows: [row] } = await client.query<BuyerLeadFields>(`
      INSERT INTO channels.chat_buyer_leads
        (workspace_id, buyer_name, company_name, contact_ciphertext, contact_hint, created_by)
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING id, buyer_name AS name, company_name AS company, contact_hint AS hint
    `, [workspaceId, name, company ?? null, contact, hint, userId]);
    return { ...row, source: 'manual' };
  }
}
