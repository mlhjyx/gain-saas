import { Injectable, Logger } from '@nestjs/common';
import { ChannelDatabase, channelDatabaseErrorCode } from '../persistence/channel-database.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';

export type ChatProvisioningState = 'not_started' | 'provisioning' | 'active' | 'failed';

export interface ChatBindingRow {
  workspace_id: string;
  status: string;
  personal_whatsapp_enabled: boolean;
  chatwoot_account_id: string | null;
  chatwoot_user_id: string | null;
  chatwoot_token_cipher: string | null;
  chatwoot_webhook_id: string | null;
  chatwoot_webhook_secret_cipher: string | null;
  chatwoot_inbox_id: string | null;
  chat_provisioning_state: ChatProvisioningState;
  chat_failure_code: string | null;
  chat_provisioning_claim_id: string | null;
  chat_provisioning_started_at: Date | null;
  chat_provisioning_updated_at: Date | null;
}

export type ChatClaimResult =
  | { kind: 'active'; binding: ChatBindingRow }
  | { kind: 'provisioning'; retryAfterSeconds: number }
  | { kind: 'claimed'; binding: ChatBindingRow; claimId: string }
  | { kind: 'not_enabled' }
  | { kind: 'missing_binding' };

const claimStaleSeconds = 90;

@Injectable()
export class ChatProvisioningRepository {
  private readonly logger = new Logger(ChatProvisioningRepository.name);

  constructor(private readonly database: ChannelDatabase) {}

  async status(workspaceId: string): Promise<ChatBindingRow | null> {
    if (!this.database.configured) return null;
    try {
      return await this.readBinding(workspaceId);
    } catch (error) {
      this.logger.warn('聊天开通状态读取失败 ' + channelDatabaseErrorCode(error));
      return null;
    }
  }

  /**
   * 串行开通声明：短事务内使用 advisory 锁 + 行锁决定唯一开通者。
   * 外部 Chatwoot 调用在事务外执行，之后按 claimId 写入检查点。
   */
  async claim(workspaceId: string, claimId: string, actorId = 'channel_chat_provisioning'): Promise<ChatClaimResult> {
    const workspace = channelWorkspaceId(workspaceId);
    if (!workspace) return { kind: 'missing_binding' };
    return this.database.transaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext('gainos:channels:chat-provision'), hashtext($1))", [workspace]);
      const { rows: [binding] } = await client.query<ChatBindingRow>(`
        SELECT workspace_id, status, personal_whatsapp_enabled,
               chatwoot_account_id::text, chatwoot_user_id::text, chatwoot_token_cipher,
               chatwoot_webhook_id::text, chatwoot_webhook_secret_cipher, chatwoot_inbox_id::text,
               chat_provisioning_state, chat_failure_code, chat_provisioning_claim_id::text,
               chat_provisioning_started_at, chat_provisioning_updated_at
          FROM channels.workspace_bindings
         WHERE workspace_id = $1
         FOR UPDATE
      `, [workspace]);
      if (!binding) return { kind: 'missing_binding' };
      if (binding.status !== 'active') return { kind: 'not_enabled' };
      if (!binding.personal_whatsapp_enabled) return { kind: 'not_enabled' };
      const complete = binding.chatwoot_account_id && binding.chatwoot_user_id
        && binding.chatwoot_token_cipher && binding.chatwoot_webhook_id
        && binding.chatwoot_webhook_secret_cipher && binding.chatwoot_inbox_id;
      if (binding.chat_provisioning_state === 'active' && complete) return { kind: 'active', binding };
      if (binding.chat_provisioning_state === 'provisioning' && binding.chat_provisioning_started_at
        && Date.now() - binding.chat_provisioning_started_at.getTime() < claimStaleSeconds * 1000) {
        return { kind: 'provisioning', retryAfterSeconds: 3 };
      }
      const { rows: [claimed] } = await client.query<ChatBindingRow>(`
        UPDATE channels.workspace_bindings
           SET chat_provisioning_state = 'provisioning',
               chat_provisioning_claim_id = $2,
               chat_provisioning_started_at = now(),
               chat_provisioning_updated_at = now(),
               chat_failure_code = NULL,
               updated_at = now()
         WHERE workspace_id = $1
        RETURNING workspace_id, status, personal_whatsapp_enabled,
                  chatwoot_account_id::text, chatwoot_user_id::text, chatwoot_token_cipher,
                  chatwoot_webhook_id::text, chatwoot_webhook_secret_cipher, chatwoot_inbox_id::text,
                  chat_provisioning_state, chat_failure_code, chat_provisioning_claim_id::text,
                  chat_provisioning_started_at, chat_provisioning_updated_at
      `, [workspace, claimId]);
      await this.audit(client, workspace, actorId, 'chat.provisioning_claimed', claimId);
      return { kind: 'claimed', binding: claimed, claimId };
    });
  }

  async recordAccount(workspaceId: string, claimId: string, accountId: number): Promise<void> {
    await this.record(workspaceId, claimId, 'chatwoot_account_id = $3', [accountId]);
  }

  async recordServiceUser(workspaceId: string, claimId: string, userId: number, tokenCipher: string): Promise<void> {
    await this.record(workspaceId, claimId, 'chatwoot_user_id = $3, chatwoot_token_cipher = $4', [userId, tokenCipher]);
  }

  async recordWebhook(workspaceId: string, claimId: string, webhookId: number, secretCipher: string): Promise<void> {
    await this.record(workspaceId, claimId, 'chatwoot_webhook_id = $3, chatwoot_webhook_secret_cipher = $4', [webhookId, secretCipher]);
  }

  async recordInbox(workspaceId: string, claimId: string, inboxId: number): Promise<void> {
    await this.record(workspaceId, claimId, 'chatwoot_inbox_id = $3', [inboxId]);
  }

  async activate(workspaceId: string, claimId: string, actorId = 'channel_chat_provisioning'): Promise<void> {
    const workspace = channelWorkspaceId(workspaceId);
    if (!workspace) throw new Error('CHANNEL_WORKSPACE_INVALID');
    await this.database.transaction(async (client) => {
      const { rowCount } = await client.query(`
        UPDATE channels.workspace_bindings
           SET chat_provisioning_state = 'active',
               chat_provisioning_claim_id = NULL,
               chat_provisioning_updated_at = now(),
               chat_failure_code = NULL,
               updated_at = now()
         WHERE workspace_id = $1 AND chat_provisioning_claim_id = $2
      `, [workspace, claimId]);
      if (rowCount !== 1) throw new Error('CHAT_PROVISIONING_CLAIM_LOST');
      await this.audit(client, workspace, actorId, 'chat.provisioned', claimId);
    });
  }

  async fail(workspaceId: string, claimId: string, failureCode: string, actorId = 'channel_chat_provisioning'): Promise<void> {
    const workspace = channelWorkspaceId(workspaceId);
    if (!workspace) return;
    await this.database.transaction(async (client) => {
      await client.query(`
        UPDATE channels.workspace_bindings
           SET chat_provisioning_state = 'failed',
               chat_failure_code = $3,
               chat_provisioning_claim_id = NULL,
               chat_provisioning_updated_at = now(),
               updated_at = now()
         WHERE workspace_id = $1 AND chat_provisioning_claim_id = $2
      `, [workspace, claimId, failureCode]);
      await this.audit(client, workspace, actorId, 'chat.provisioning_failed', claimId, failureCode);
    });
  }

  private async record(workspaceId: string, claimId: string, assignment: string, values: readonly unknown[]): Promise<void> {
    const workspace = channelWorkspaceId(workspaceId);
    if (!workspace) throw new Error('CHANNEL_WORKSPACE_INVALID');
    const placeholders = values.map((_, index) => '$' + (index + 3)).join(', ');
    const { rowCount } = await this.database.query(`
      UPDATE channels.workspace_bindings
         SET ${assignment}, chat_provisioning_updated_at = now(), updated_at = now()
       WHERE workspace_id = $1 AND chat_provisioning_claim_id = $2
    `, [workspace, claimId, ...values]);
    if (rowCount !== 1 && placeholders.length > 0) throw new Error('CHAT_PROVISIONING_CLAIM_LOST');
  }

  private async readBinding(workspaceId: string): Promise<ChatBindingRow | null> {
    const { rows: [binding] } = await this.database.query<ChatBindingRow>(`
      SELECT workspace_id, status, personal_whatsapp_enabled,
             chatwoot_account_id::text, chatwoot_user_id::text, chatwoot_token_cipher,
             chatwoot_webhook_id::text, chatwoot_webhook_secret_cipher, chatwoot_inbox_id::text,
             chat_provisioning_state, chat_failure_code, chat_provisioning_claim_id::text,
             chat_provisioning_started_at, chat_provisioning_updated_at
        FROM channels.workspace_bindings WHERE workspace_id = $1
    `, [workspaceId]);
    return binding ?? null;
  }

  private async audit(
    client: { query: (text: string, values?: readonly unknown[]) => Promise<unknown> },
    workspaceId: string,
    actorId: string,
    action: string,
    targetId: string,
    resultCode = 'OK',
  ): Promise<void> {
    await client.query(`
      INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
      VALUES ($1, $2, $3, NULL, $4)
    `, [workspaceId, actorId, action, resultCode]);
  }
}
