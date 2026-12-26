import { Injectable } from '@nestjs/common';
import { ChannelDatabase } from './channel-database.js';

const workspaceUuid = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const resourceLookups = {
  account: 'SELECT id FROM channels.channel_accounts WHERE workspace_id = $1 AND id = $2',
  asset: 'SELECT id FROM channels.publish_assets WHERE workspace_id = $1 AND id = $2',
  batch: 'SELECT id FROM channels.publish_batches WHERE workspace_id = $1 AND id = $2',
  task: 'SELECT id FROM channels.publish_tasks WHERE workspace_id = $1 AND id = $2',
} as const;

export const CHANNEL_PLATFORM_PROVIDERS = ['facebook', 'x', 'tiktok', 'instagram', 'linkedin'] as const;
export type ChannelPlatformProvider = (typeof CHANNEL_PLATFORM_PROVIDERS)[number];

export function isChannelPlatformProvider(value: unknown): value is ChannelPlatformProvider {
  return typeof value === 'string' && (CHANNEL_PLATFORM_PROVIDERS as readonly string[]).includes(value);
}

export function channelWorkspaceId(value: string): string | null {
  return workspaceUuid.test(value) ? value.toLowerCase() : null;
}

export interface WorkspacePlatformFlags {
  facebook?: boolean;
  x?: boolean;
  tiktok?: boolean;
  instagram?: boolean;
  linkedin?: boolean;
  facebookMultiPage?: boolean;
  personalWhatsApp?: boolean;
}

@Injectable()
export class ChannelRepository {
  constructor(private readonly database: ChannelDatabase) {}

  /** 当前工作空间已启用（binding.active + publishing_enabled + provider flag）的渠道平台。 */
  async enabledProviders(workspaceId: string): Promise<ChannelPlatformProvider[]> {
    if (!this.database.configured) return [];
    const { rows } = await this.database.query<{ provider: ChannelPlatformProvider }>(`
      SELECT flag.provider
        FROM channels.workspace_bindings AS binding
        JOIN channels.platform_flags AS flag ON flag.workspace_id = binding.workspace_id
       WHERE binding.workspace_id = $1 AND binding.status = 'active' AND binding.publishing_enabled
         AND flag.enabled
       ORDER BY flag.provider
    `, [workspaceId]);
    return rows.map((row) => row.provider);
  }

  /** 当前工作空间是否存在任何社媒发布记录（用于在发帖开关关闭时仍允许查看历史与删帖）。 */
  async hasPublishHistory(workspaceId: string): Promise<boolean> {
    if (!this.database.configured) return false;
    const { rows } = await this.database.query<{ exists: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM channels.publish_tasks WHERE workspace_id = $1 LIMIT 1
      ) AS exists
    `, [workspaceId]);
    return rows[0]?.exists === true;
  }

  /** 草稿存储就绪状态与存量草稿探测（v30 未就绪时统一返回 ready=false，避免向前端宣告未就绪入口）。 */
  async publishDraftsStatus(workspaceId: string): Promise<{ ready: boolean; hasDrafts: boolean }> {
    if (!this.database.configured) return { ready: false, hasDrafts: false };
    if (!(await this.database.hasMigration(30))) return { ready: false, hasDrafts: false };
    const { rows } = await this.database.query<{ exists: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM channels.publish_drafts WHERE workspace_id = $1 LIMIT 1
      ) AS exists
    `, [workspaceId]);
    return { ready: true, hasDrafts: rows[0]?.exists === true };
  }

  /** 空间级 Facebook 多 Page 试点开关（P0 空间保持单目标）。 */
  async facebookMultiPageEnabled(workspaceId: string): Promise<boolean> {
    if (!this.database.configured) return false;
    const { rows } = await this.database.query<{ enabled: boolean }>(`
      SELECT facebook_multi_page_enabled AS enabled
        FROM channels.workspace_bindings
       WHERE workspace_id = $1 AND status = 'active'
    `, [workspaceId]);
    return rows[0]?.enabled === true;
  }

  /** P1 聊天能力：空间开关 + 开通状态。未配置 Chatwoot 时 P0 分发不受影响。 */
  async personalWhatsAppStatus(workspaceId: string): Promise<{ enabled: boolean; state: string }> {
    if (!this.database.configured) return { enabled: false, state: 'not_started' };
    const { rows } = await this.database.query<{ enabled: boolean; state: string }>(`
      SELECT personal_whatsapp_enabled AS enabled, chat_provisioning_state AS state
        FROM channels.workspace_bindings WHERE workspace_id = $1 AND status = 'active'
    `, [workspaceId]);
    const row = rows[0];
    return { enabled: row?.enabled === true && row.state === 'active', state: row?.state ?? 'not_started' };
  }

  async isProviderEnabled(workspaceId: string, provider: ChannelPlatformProvider): Promise<boolean> {
    if (!this.database.configured) return false;
    const { rows } = await this.database.query<{ enabled: boolean }>(`
      SELECT EXISTS (
        SELECT 1
          FROM channels.workspace_bindings AS binding
          JOIN channels.platform_flags AS flag ON flag.workspace_id = binding.workspace_id
         WHERE binding.workspace_id = $1 AND binding.status = 'active' AND binding.publishing_enabled
           AND flag.provider = $2 AND flag.enabled
      ) AS enabled
    `, [workspaceId, provider]);
    return rows[0]?.enabled ?? false;
  }

  async findPublicResource(kind: keyof typeof resourceLookups, workspaceId: string, id: string) {
    const workspace = channelWorkspaceId(workspaceId);
    if (!workspace || !workspaceUuid.test(id)) return null;
    const { rows } = await this.database.query<{ id: string }>(resourceLookups[kind], [workspace, id]);
    return rows[0] ?? null;
  }

  async configureWorkspace(workspaceId: string, flags: WorkspacePlatformFlags = {}): Promise<void> {
    const providers = CHANNEL_PLATFORM_PROVIDERS.filter((provider) => flags[provider] !== undefined);
    await this.database.transaction(async (client) => {
      const binding = await client.query(`
        INSERT INTO channels.workspace_bindings (workspace_id)
        VALUES ($1) ON CONFLICT (workspace_id) DO NOTHING
      `, [workspaceId]);

      let changed = binding.rowCount === 1;
      if (providers.length) {
        await client.query('SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE', [workspaceId]);
        for (const provider of providers) {
          const enabled = flags[provider] === true;
          const flag = await client.query(`
            INSERT INTO channels.platform_flags AS flag (workspace_id, provider, enabled)
            VALUES ($1, $2, $3)
            ON CONFLICT (workspace_id, provider) DO UPDATE SET enabled = EXCLUDED.enabled, updated_at = now()
            WHERE flag.enabled IS DISTINCT FROM EXCLUDED.enabled
          `, [workspaceId, provider, enabled]);
          if (flag.rowCount === 1) {
            changed = true;
            await client.query(`
              INSERT INTO channels.audit_log (workspace_id, actor_id, action, result_code)
              VALUES ($1, 'channel_workspace_cli', $2, 'OK')
            `, [workspaceId, provider + (enabled ? '_enabled' : '_disabled')]);
          }
        }
        const anyEnabled = (
          await client.query<{ enabled: boolean }>(`
            SELECT EXISTS (
              SELECT 1 FROM channels.platform_flags WHERE workspace_id = $1 AND enabled
            ) AS enabled
          `, [workspaceId])
        ).rows[0]?.enabled ?? false;
        const publishing = await client.query(`
          UPDATE channels.workspace_bindings
             SET publishing_enabled = $2, updated_at = now()
           WHERE workspace_id = $1 AND publishing_enabled IS DISTINCT FROM $2
        `, [workspaceId, anyEnabled]);
        changed ||= publishing.rowCount === 1;
      }
      if (flags.personalWhatsApp !== undefined) {
        await client.query('SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE', [workspaceId]);
        const whatsapp = await client.query(`
          UPDATE channels.workspace_bindings
             SET personal_whatsapp_enabled = $2, updated_at = now()
           WHERE workspace_id = $1 AND personal_whatsapp_enabled IS DISTINCT FROM $2
        `, [workspaceId, flags.personalWhatsApp]);
        if (whatsapp.rowCount === 1) {
          changed = true;
          await client.query(`
            INSERT INTO channels.audit_log (workspace_id, actor_id, action, result_code)
            VALUES ($1, 'channel_workspace_cli', $2, 'OK')
          `, [workspaceId, flags.personalWhatsApp ? 'personal_whatsapp_enabled' : 'personal_whatsapp_disabled']);
        }
      }
      if (flags.facebookMultiPage !== undefined) {
        await client.query('SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR UPDATE', [workspaceId]);
        const multiPage = await client.query(`
          UPDATE channels.workspace_bindings
             SET facebook_multi_page_enabled = $2, updated_at = now()
           WHERE workspace_id = $1 AND facebook_multi_page_enabled IS DISTINCT FROM $2
        `, [workspaceId, flags.facebookMultiPage]);
        if (multiPage.rowCount === 1) {
          changed = true;
          await client.query(`
            INSERT INTO channels.audit_log (workspace_id, actor_id, action, result_code)
            VALUES ($1, 'channel_workspace_cli', $2, 'OK')
          `, [workspaceId, flags.facebookMultiPage ? 'facebook_multi_page_enabled' : 'facebook_multi_page_disabled']);
        }
      }
      if (changed && !providers.length && flags.facebookMultiPage === undefined && flags.personalWhatsApp === undefined) {
        await client.query(`
          INSERT INTO channels.audit_log (workspace_id, actor_id, action, result_code)
          VALUES ($1, 'channel_workspace_cli', 'workspace_initialized', 'OK')
        `, [workspaceId]);
      }
    });
  }
}
