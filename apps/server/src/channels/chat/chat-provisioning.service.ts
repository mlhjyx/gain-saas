import { randomUUID } from 'node:crypto';
import { HttpException, Inject, Injectable, Logger } from '@nestjs/common';
import { CHANNEL_CONFIG, type ChannelConfig } from '../channel-config.js';
import { PiiCryptoService } from '../../shared/pii-crypto.service.js';
import { CHANNEL_CHATWOOT_CLIENT, ChatwootClient, ChatwootError } from './chatwoot-client.js';
import { ChatProvisioningRepository, type ChatBindingRow } from './chat-provisioning.repository.js';

const tokenPurpose = 'channels:chat:service-token';
const webhookSecretPurpose = 'channels:chat:webhook-secret';

export interface ChatPublicStatus {
  workspaceId: string;
  enabled: boolean;
  state: 'not_started' | 'provisioning' | 'active' | 'failed';
  accountId: number | null;
  userId: number | null;
  webhookId: number | null;
  inboxId: number | null;
  failureCode: string | null;
  retryAfterSeconds?: number;
}

@Injectable()
export class ChatProvisioningService {
  private readonly logger = new Logger(ChatProvisioningService.name);
  private readonly configured: boolean;

  private readonly callbackUrl: string | undefined;

  constructor(
    private readonly repository: ChatProvisioningRepository,
    private readonly crypto: PiiCryptoService,
    @Inject(CHANNEL_CHATWOOT_CLIENT) private readonly client: ChatwootClient | null,
    @Inject(CHANNEL_CONFIG) config: ChannelConfig,
  ) {
    this.configured = client !== null;
    this.callbackUrl = config.chatwoot.callbackUrl;
  }

  async status(workspaceId: string): Promise<ChatPublicStatus> {
    const binding = await this.repository.status(workspaceId);
    return this.publicStatus(workspaceId, binding);
  }

  /**
   * 串行开通：并发调用只允许一个 claim 持有者执行外部调用，其余返回 provisioning；
   * 已存在的完整检查点直接复用，不重复创建 Chatwoot 资源。
   */
  async provision(workspaceId: string, actorId = 'channel_chat_provisioning'): Promise<ChatPublicStatus & { outcome: string }> {
    if (!this.client || !this.configured) throw chatError(503, 'CHATWOOT_NOT_CONFIGURED', '聊天服务未配置');
    this.crypto.requireKeyring();
    const claimId = randomUUID();
    const claim = await this.repository.claim(workspaceId, claimId, actorId);
    if (claim.kind === 'missing_binding') throw chatError(409, 'CHANNEL_WORKSPACE_NOT_READY', '工作空间渠道资源尚未初始化');
    if (claim.kind === 'not_enabled') throw chatError(409, 'CHANNEL_CHAT_NOT_ENABLED', '当前工作空间未开放聊天');
    if (claim.kind === 'active') {
      return { ...this.publicStatus(workspaceId, claim.binding), outcome: 'existing' };
    }
    if (claim.kind === 'provisioning') {
      const binding = await this.repository.status(workspaceId);
      return {
        ...this.publicStatus(workspaceId, binding),
        state: 'provisioning',
        retryAfterSeconds: claim.retryAfterSeconds,
        outcome: 'provisioning',
      };
    }

    let binding: ChatBindingRow = claim.binding;
    try {
      const account = await this.ensureAccount(workspaceId, claimId, binding);
      binding = (await this.repository.status(workspaceId)) ?? binding;

      const user = await this.ensureServiceUser(workspaceId, claimId, binding);
      binding = (await this.repository.status(workspaceId)) ?? binding;
      await this.client.addAccountUser(account.id, user.id);

      await this.ensureWebhook(workspaceId, claimId, account.id, user.token, binding);
      binding = (await this.repository.status(workspaceId)) ?? binding;

      await this.ensureInbox(workspaceId, claimId, account.id, user.token, binding);
      await this.repository.activate(workspaceId, claimId, actorId);
      const final = await this.repository.status(workspaceId);
      return { ...this.publicStatus(workspaceId, final), outcome: 'created' };
    } catch (error) {
      const failureCode = failureCodeOf(error);
      await this.repository.fail(workspaceId, claimId, failureCode, actorId).catch(() => undefined);
      this.logger.warn('聊天开通失败 ' + failureCode);
      throw chatError(error instanceof ChatwootError && error.code === 'CHATWOOT_UNAVAILABLE' ? 503 : 502,
        failureCode, '聊天服务开通失败，请稍后重试');
    }
  }

  /** 取空间级 Chatwoot 上下文：仅状态 active 且凭据完整时返回。 */
  async accountChatContext(workspaceId: string): Promise<{ accountId: number; token: string }> {
    const binding = await this.repository.status(workspaceId);
    const accountId = numberOrNull(binding?.chatwoot_account_id);
    if (binding?.chat_provisioning_state !== 'active' || !accountId || !binding.chatwoot_token_cipher) {
      throw chatError(409, 'CHATWOOT_NOT_PROVISIONED', '当前工作空间聊天尚未开通');
    }
    return {
      accountId,
      token: this.crypto.decryptSecret(workspaceId, binding.chatwoot_token_cipher, tokenPurpose),
    };
  }

  /**
   * 按渠道账号查证/创建 API Inbox：先复用已有 Inbox，缺失时按稳定名称查证后创建。
   * 响应丢失时重试会按名称收编，不重复创建。
   */
  async ensureApiInbox(
    workspaceId: string,
    input: { name: string; existingInboxId: number | null },
  ): Promise<{ inboxId: number; created: boolean }> {
    if (!this.client) throw chatError(503, 'CHATWOOT_NOT_CONFIGURED', '聊天服务未配置');
    const context = await this.accountChatContext(workspaceId);
    if (input.existingInboxId) {
      const inboxes = await this.client.listInboxes(context.accountId, context.token);
      if (inboxes.some((inbox) => inbox.id === input.existingInboxId)) {
        return { inboxId: input.existingInboxId, created: false };
      }
    }
    const existing = await this.client.findInboxByName(context.accountId, context.token, input.name);
    if (existing) return { inboxId: existing.id, created: false };
    const created = await this.client.createApiInbox(context.accountId, context.token, input.name);
    return { inboxId: created.id, created: true };
  }

  /** CH-R07：整空间清理冻结后仍可按已确认映射删除 Chatwoot inbox。 */
  async deleteInboxForCleanup(workspaceId: string, inboxId: number): Promise<void> {
    if (!this.client) throw chatError(503, 'CHATWOOT_NOT_CONFIGURED', '聊天服务未配置');
    const binding = await this.repository.status(workspaceId);
    const accountId = numberOrNull(binding?.chatwoot_account_id);
    const tokenCipher = binding?.chatwoot_token_cipher;
    if (!accountId || !tokenCipher) {
      throw chatError(409, 'CHATWOOT_NOT_PROVISIONED', '聊天服务映射不完整');
    }
    const token = this.crypto.decryptSecret(workspaceId, tokenCipher, tokenPurpose);
    await this.client.deleteInbox(accountId, token, inboxId);
  }

  async deleteApiInbox(workspaceId: string, inboxId: number): Promise<void> {
    if (!this.client) throw chatError(503, 'CHATWOOT_NOT_CONFIGURED', '聊天服务未配置');
    const context = await this.accountChatContext(workspaceId);
    await this.client.deleteInbox(context.accountId, context.token, inboxId);
  }

  private async ensureAccount(workspaceId: string, claimId: string, binding: ChatBindingRow) {
    if (binding.chatwoot_account_id) return { id: Number(binding.chatwoot_account_id) };
    const name = accountName(workspaceId);
    const existing = await this.client!.findAccountByName(name);
    const account = existing ?? await this.client!.createAccount(name);
    await this.repository.recordAccount(workspaceId, claimId, account.id);
    return account;
  }

  private async ensureServiceUser(workspaceId: string, claimId: string, binding: ChatBindingRow) {
    if (binding.chatwoot_user_id && binding.chatwoot_token_cipher) {
      return {
        id: Number(binding.chatwoot_user_id),
        token: this.crypto.decryptSecret(workspaceId, binding.chatwoot_token_cipher, tokenPurpose),
      };
    }
    const email = serviceUserEmail(workspaceId);
    const existing = await this.client!.findServiceUserByEmail(email);
    if (existing && !existing.accessToken) {
      // 平台列表不返回 token 时无法安全收编技术身份，留待人工核对（不重复创建）。
      throw new ChatwootError('CHATWOOT_SERVICE_TOKEN_UNAVAILABLE');
    }
    if (existing?.accessToken) {
      await this.repository.recordServiceUser(
        workspaceId, claimId, existing.id,
        this.crypto.encryptSecret(workspaceId, existing.accessToken, tokenPurpose).ciphertext,
      );
      return { id: existing.id, token: existing.accessToken };
    }
    const created = await this.client!.createServiceUser({ name: serviceUserName(workspaceId), email });
    await this.repository.recordServiceUser(
      workspaceId, claimId, created.id,
      this.crypto.encryptSecret(workspaceId, created.accessToken, tokenPurpose).ciphertext,
    );
    return { id: created.id, token: created.accessToken };
  }

  private async ensureWebhook(
    workspaceId: string,
    claimId: string,
    accountId: number,
    token: string,
    binding: ChatBindingRow,
  ) {
    if (binding.chatwoot_webhook_id && binding.chatwoot_webhook_secret_cipher) return;
    if (!this.callbackUrl) throw new ChatwootError('CHATWOOT_NOT_CONFIGURED');
    const webhook = await this.client!.ensureWebhook(accountId, token, this.callbackUrl);
    await this.repository.recordWebhook(
      workspaceId, claimId, webhook.id,
      this.crypto.encryptSecret(workspaceId, webhook.secret, webhookSecretPurpose).ciphertext,
    );
  }

  private async ensureInbox(
    workspaceId: string,
    claimId: string,
    accountId: number,
    token: string,
    binding: ChatBindingRow,
  ) {
    if (binding.chatwoot_inbox_id) return;
    const name = inboxName(workspaceId);
    const existing = await this.client!.findInboxByName(accountId, token, name);
    const inbox = existing ?? await this.client!.createApiInbox(accountId, token, name);
    await this.repository.recordInbox(workspaceId, claimId, inbox.id);
  }

  private publicStatus(workspaceId: string, binding: ChatBindingRow | null): ChatPublicStatus {
    const state = binding?.chat_provisioning_state ?? 'not_started';
    return {
      workspaceId,
      enabled: binding?.personal_whatsapp_enabled === true && state === 'active',
      state,
      accountId: numberOrNull(binding?.chatwoot_account_id),
      userId: numberOrNull(binding?.chatwoot_user_id),
      webhookId: numberOrNull(binding?.chatwoot_webhook_id),
      inboxId: numberOrNull(binding?.chatwoot_inbox_id),
      failureCode: binding?.chat_failure_code ?? null,
    };
  }
}

function accountName(workspaceId: string): string {
  return 'GainOS workspace ' + workspaceId;
}

function serviceUserName(workspaceId: string): string {
  return 'GainOS messaging ' + workspaceId;
}

function serviceUserEmail(workspaceId: string): string {
  return 'messaging-' + workspaceId.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 60) + '@internal.invalid';
}

function inboxName(workspaceId: string): string {
  return 'GainOS chat ' + workspaceId;
}


function failureCodeOf(error: unknown): string {
  if (error instanceof ChatwootError) return error.code;
  return 'CHATWOOT_PROVISIONING_FAILED';
}

function numberOrNull(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function chatError(status: number, code: string, message: string): HttpException {
  return new HttpException({ error: { code, message } }, status);
}
