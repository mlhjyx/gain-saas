import { isPublicChatMessage, type PublicChatMessage } from './inbox-privacy.js';
import { randomBytes } from 'node:crypto';

export const CHANNEL_CHATWOOT_CLIENT = Symbol('CHANNEL_CHATWOOT_CLIENT');

export type ChatwootErrorCode =
  | 'CHATWOOT_NOT_CONFIGURED'
  | 'CHATWOOT_UNAVAILABLE'
  | 'CHATWOOT_REQUEST_FAILED'
  | 'CHATWOOT_RESPONSE_INVALID'
  | 'CHATWOOT_RESOURCE_NOT_FOUND'
  | 'CHATWOOT_SERVICE_TOKEN_UNAVAILABLE';

export class ChatwootError extends Error {
  constructor(readonly code: ChatwootErrorCode, readonly status?: number) {
    super(code);
  }
}

export interface ChatwootAccount { id: number; name: string }
export interface ChatwootServiceUser { id: number; email: string; accessToken: string }
export interface ChatwootInbox { id: number; name: string }
export interface ChatwootWebhook { id: number; secret: string; url: string }

type ClientOptions = Readonly<{
  baseUrl: string;
  platformToken: string;
  requestTimeoutMs: number;
  fetchImpl?: typeof fetch;
}>;

const inboxChannelType = 'api';

/**
 * 私有 Chatwoot 客户端：平台 token 用于创建空间 Account / 技术身份，
 * 空间级 token 用于 Inbox 与 Webhook。仅通过平台 API 的公开路径操作，
 * 不记录 URL 之外的任何凭据或内容。
 */
export class ChatwootClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: ClientOptions) {
    this.baseUrl = new URL(options.baseUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (!['http:', 'https:'].includes(this.baseUrl.protocol) || !options.platformToken) {
      throw new ChatwootError('CHATWOOT_NOT_CONFIGURED');
    }
  }

  async listAccounts(): Promise<ChatwootAccount[]> {
    const body = await this.request('/platform/api/v1/accounts', {}, this.options.platformToken);
    return arrayFrom(body, ['accounts', 'payload', 'data']).flatMap((row) => {
      const id = positiveInteger((row as Record<string, unknown>).id);
      const name = (row as Record<string, unknown>).name;
      return id && typeof name === 'string' ? [{ id, name }] : [];
    });
  }

  async findAccountByName(name: string): Promise<ChatwootAccount | undefined> {
    return (await this.listAccounts()).find((account) => account.name === name);
  }

  async createAccount(name: string): Promise<ChatwootAccount> {
    const body = await this.request('/platform/api/v1/accounts', {
      method: 'POST', body: JSON.stringify({ name }),
    }, this.options.platformToken);
    const record = recordFrom(body);
    const id = positiveInteger(record?.id);
    if (!id) throw new ChatwootError('CHATWOOT_RESPONSE_INVALID');
    return { id, name };
  }

  async listUsers(): Promise<ChatwootServiceUser[]> {
    const body = await this.request('/platform/api/v1/users', {}, this.options.platformToken);
    return arrayFrom(body, ['users', 'payload', 'data']).flatMap((row) => {
      const record = row as Record<string, unknown>;
      const id = positiveInteger(record.id);
      const email = typeof record.email === 'string' ? record.email : '';
      const accessToken = typeof record.access_token === 'string' ? record.access_token : '';
      return id ? [{ id, email, accessToken }] : [];
    });
  }

  async findServiceUserByEmail(email: string): Promise<ChatwootServiceUser | undefined> {
    return (await this.listUsers()).find((user) => user.email === email);
  }

  async createServiceUser(input: { name: string; email: string }): Promise<ChatwootServiceUser> {
    const opaque = randomBytes(18).toString('hex');
    const body = await this.request('/platform/api/v1/users', {
      method: 'POST',
      body: JSON.stringify({
        name: input.name,
        display_name: input.name,
        email: input.email,
        password: opaque + 'Aa1!',
      }),
    }, this.options.platformToken);
    const record = recordFrom(body);
    const user = record?.user && typeof record.user === 'object'
      ? record.user as Record<string, unknown> : record;
    const id = positiveInteger(user?.id);
    const accessToken = typeof user?.access_token === 'string' ? user.access_token : '';
    if (!id || !accessToken) throw new ChatwootError('CHATWOOT_RESPONSE_INVALID');
    return { id, email: input.email, accessToken };
  }

  async addAccountUser(accountId: number, userId: number): Promise<void> {
    try {
      await this.request(`/platform/api/v1/accounts/${accountId}/account_users`, {
        method: 'POST', body: JSON.stringify({ user_id: userId, role: 'administrator' }),
      }, this.options.platformToken);
    } catch (error) {
      // 重试可能发生在 Chatwoot 已接受成员关系之后；重复成员是安全状态。
      if (error instanceof ChatwootError && [409, 422].includes(error.status ?? 0)) return;
      throw error;
    }
  }

  async listInboxes(accountId: number, token: string): Promise<ChatwootInbox[]> {
    const body = await this.request(`/api/v1/accounts/${accountId}/inboxes`, {}, token);
    return arrayFrom(body, ['payload', 'inboxes', 'data']).flatMap((row) => {
      const record = row as Record<string, unknown>;
      const id = positiveInteger(record.id);
      const name = typeof record.name === 'string' ? record.name : '';
      return id && name ? [{ id, name }] : [];
    });
  }

  async findInboxByName(accountId: number, token: string, name: string): Promise<ChatwootInbox | undefined> {
    return (await this.listInboxes(accountId, token)).find((inbox) => inbox.name === name);
  }

  async createApiInbox(accountId: number, token: string, name: string): Promise<ChatwootInbox> {
    const body = await this.request(`/api/v1/accounts/${accountId}/inboxes`, {
      method: 'POST',
      body: JSON.stringify({ name, channel: { type: inboxChannelType } }),
    }, token);
    const record = recordFrom(body);
    const id = positiveInteger(record?.id);
    if (!id) throw new ChatwootError('CHATWOOT_RESPONSE_INVALID');
    return { id, name };
  }

  async listConversations(accountId: number, token: string, page = 1): Promise<Record<string, unknown>[]> {
    const body = await this.request(`/api/v1/accounts/${accountId}/conversations?page=${page}`, {}, token);
    const direct = arrayFrom(body, ['payload', 'conversations', 'data']).filter(isRecord);
    if (direct.length > 0) return direct;
    const nested = recordFrom(body)?.data;
    return arrayFrom(nested, ['payload', 'conversations', 'data']).filter(isRecord);
  }

  async conversationMessages(
    accountId: number, token: string, conversationId: number, beforeId?: number,
  ): Promise<PublicChatMessage[]> {
    return (await this.messagePage(accountId, token, conversationId, beforeId)).filter(isPublicChatMessage);
  }

  // Keep the raw cursor private so an all-private page cannot hide older public messages.
  private async messagePage(
    accountId: number, token: string, conversationId: number, beforeId?: number,
  ): Promise<Record<string, unknown>[]> {
    const query = beforeId && Number.isSafeInteger(beforeId) && beforeId > 0 ? `?before=${beforeId}` : '';
    const body = await this.request(
      `/api/v1/accounts/${accountId}/conversations/${conversationId}/messages${query}`, {}, token,
    );
    return arrayFrom(body, ['payload', 'messages', 'data']).filter(isRecord);
  }

  /** 按消息 ID 在会话中定位；超出上游默认最新窗口时按上游 ID 游标向前读。 */
  async findMessageById(
    accountId: number, token: string, conversationId: number, messageId: number,
  ): Promise<PublicChatMessage | null> {
    const seen = new Set<number>();
    let beforeId: number | undefined;
    for (let page = 0; page < 12; page += 1) {
      const batch = await this.messagePage(accountId, token, conversationId, beforeId);
      if (batch.length === 0) return null;
      for (const row of batch) {
        const id = positiveInteger(row.id);
        if (id === messageId) return isPublicChatMessage(row) ? row : null;
      }
      const ids = batch.map((row) => positiveInteger(row.id)).filter((id): id is number => Boolean(id));
      if (ids.length === 0) return null;
      const next = Math.min(...ids);
      if (seen.has(next)) return null;
      seen.add(next);
      beforeId = next;
    }
    return null;
  }

  async createContact(accountId: number, token: string, input: { name: string; identifier: string }): Promise<number> {
    const body = await this.request(`/api/v1/accounts/${accountId}/contacts`, {
      method: 'POST', body: JSON.stringify(input),
    }, token);
    const record = recordFrom(body);
    const nested = recordFrom(record?.payload)?.contact;
    const id = positiveInteger(record?.id) ?? positiveInteger(recordFrom(nested)?.id);
    if (!id) throw new ChatwootError('CHATWOOT_RESPONSE_INVALID');
    return id;
  }

  async getContact(accountId: number, token: string, contactId: number): Promise<Record<string, unknown> | null> {
    try {
      const body = await this.request(`/api/v1/accounts/${accountId}/contacts/${contactId}`, {}, token);
      const record = recordFrom(body);
      const payload = recordFrom(record?.payload);
      if (payload) {
        const nested = recordFrom(payload.contact);
        return nested ?? payload;
      }
      return record ?? null;
    } catch (error) {
      if (error instanceof ChatwootError && error.code === 'CHATWOOT_RESOURCE_NOT_FOUND') return null;
      throw error;
    }
  }

  async searchContacts(accountId: number, token: string, query: string): Promise<Record<string, unknown>[]> {
    const body = await this.request(
      `/api/v1/accounts/${accountId}/contacts/search?q=${encodeURIComponent(query)}`, {}, token,
    );
    return arrayFrom(body, ['payload', 'contacts', 'data']).filter(isRecord);
  }

  async createConversation(accountId: number, token: string, input: { inboxId: number; contactId: number; sourceId: string }): Promise<number> {
    const body = await this.request(`/api/v1/accounts/${accountId}/conversations`, {
      method: 'POST',
      body: JSON.stringify({ inbox_id: input.inboxId, contact_id: input.contactId, source_id: input.sourceId }),
    }, token);
    const id = positiveInteger(recordFrom(body)?.id);
    if (!id) throw new ChatwootError('CHATWOOT_RESPONSE_INVALID');
    return id;
  }

  async createOutgoingMessage(
    accountId: number,
    token: string,
    conversationId: number,
    content: string,
    attachments: ReadonlyArray<{ filename: string; mimeType: string; bytes: Buffer }> = [],
    sourceId?: string,
  ): Promise<number> {
    return this.createMessage(accountId, token, conversationId, content, attachments, 'outgoing', sourceId);
  }

  async createIncomingMessage(
    accountId: number,
    token: string,
    conversationId: number,
    content: string,
    attachments: ReadonlyArray<{ filename: string; mimeType: string; bytes: Buffer }> = [],
    sourceId?: string,
  ): Promise<number> {
    return this.createMessage(accountId, token, conversationId, content, attachments, 'incoming', sourceId);
  }

  /** 在账号/收件箱/联系人范围内查证已创建会话，用于响应丢失后的收编。 */
  async findConversationForContact(
    accountId: number, token: string,
    input: { inboxId: number; contactId: number; sourceId: string },
  ): Promise<number | null> {
    for (let page = 1; page <= 5; page += 1) {
      const rows = await this.listConversations(accountId, token, page);
      for (const row of rows) {
        const id = positiveInteger(row.id);
        if (!id) continue;
        const inboxId = positiveInteger(row.inbox_id);
        const sourceId = typeof row.source_id === 'string' ? row.source_id : null;
        const meta = isRecord(row.meta) ? row.meta : undefined;
        const contactId = positiveInteger(meta?.sender && isRecord(meta.sender) ? meta.sender.id : undefined);
        const metaSourceId = typeof meta?.sender === 'object' && isRecord(meta.sender) && typeof meta.sender.identifier === 'string'
          ? meta.sender.identifier : null;
        if (inboxId === input.inboxId && contactId === input.contactId
          && (sourceId === input.sourceId || metaSourceId === input.sourceId)) return id;
      }
      if (rows.length === 0) break;
    }
    return null;
  }

  private async createMessage(
    accountId: number,
    token: string,
    conversationId: number,
    content: string,
    attachments: ReadonlyArray<{ filename: string; mimeType: string; bytes: Buffer }>,
    messageType: 'incoming' | 'outgoing',
    sourceId?: string,
  ): Promise<number> {
    let body: unknown;
    if (!attachments.length) {
      body = await this.request(`/api/v1/accounts/${accountId}/conversations/${conversationId}/messages`, {
        method: 'POST',
        body: JSON.stringify({
          content, message_type: messageType, private: false, content_type: 'text',
          ...(sourceId ? { source_id: sourceId } : {}),
        }),
      }, token);
    } else {
      const form = new FormData();
      form.append('content', content);
      form.append('message_type', messageType);
      form.append('private', 'false');
      form.append('content_type', 'text');
      if (sourceId) form.append('source_id', sourceId);
      for (const attachment of attachments.slice(0, 3)) {
        form.append('attachments[]', new Blob([new Uint8Array(attachment.bytes)], { type: attachment.mimeType }), attachment.filename);
      }
      body = await this.request(`/api/v1/accounts/${accountId}/conversations/${conversationId}/messages`, {
        method: 'POST', body: form,
      }, token);
    }
    const id = positiveInteger(recordFrom(body)?.id);
    if (!id) throw new ChatwootError('CHATWOOT_RESPONSE_INVALID');
    return id;
  }

  async deleteInbox(accountId: number, token: string, inboxId: number): Promise<void> {
    try {
      await this.request(`/api/v1/accounts/${accountId}/inboxes/${inboxId}`, { method: 'DELETE' }, token);
    } catch (error) {
      if (error instanceof ChatwootError && error.code === 'CHATWOOT_RESOURCE_NOT_FOUND') return;
      throw error;
    }
  }

  async ensureWebhook(accountId: number, token: string, url: string): Promise<ChatwootWebhook> {
    const existing = await this.request(`/api/v1/accounts/${accountId}/webhooks`, {}, token);
    const webhooks = arrayFrom(existing, ['payload', 'webhooks', 'data']).flatMap((row) => {
      const record = row as Record<string, unknown>;
      const id = positiveInteger(record.id);
      const candidateUrl = typeof record.url === 'string' ? record.url : '';
      const secret = typeof record.secret === 'string' ? record.secret : '';
      return id ? [{ id, url: candidateUrl, secret }] : [];
    });
    const match = webhooks.find((webhook) => webhook.url === url);
    if (match?.id && match.secret) return match;
    if (match?.id) throw new ChatwootError('CHATWOOT_RESPONSE_INVALID');

    const created = await this.request(`/api/v1/accounts/${accountId}/webhooks`, {
      method: 'POST',
      body: JSON.stringify({
        webhook: {
          name: 'GainOS messaging relay',
          url,
          subscriptions: ['conversation_created', 'conversation_updated', 'message_created', 'message_updated'],
        },
      }),
    }, token);
    const record = recordFrom(created);
    const nested = record?.webhook ?? record?.payload;
    const webhook = (nested && typeof nested === 'object'
      ? (nested as Record<string, unknown>).webhook ?? nested
      : record) as Record<string, unknown> | undefined;
    const id = positiveInteger(webhook?.id);
    const secret = typeof webhook?.secret === 'string' ? webhook.secret : '';
    if (!id || !secret) throw new ChatwootError('CHATWOOT_RESPONSE_INVALID');
    return { id, secret, url };
  }

  private async request(
    path: string,
    options: RequestInit,
    token: string,
  ): Promise<unknown> {
    const url = new URL(path, this.baseUrl);
    if (url.origin !== this.baseUrl.origin) throw new ChatwootError('CHATWOOT_REQUEST_FAILED');
    const signal = AbortSignal.any([
      options.signal ?? new AbortController().signal,
      AbortSignal.timeout(this.options.requestTimeoutMs),
    ]);
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        ...options,
        redirect: 'error',
        signal,
        headers: {
          accept: 'application/json',
          ...(options.body && !(options.body instanceof FormData) ? { 'content-type': 'application/json' } : {}),
          api_access_token: token,
          ...(options.headers ?? {}),
        },
      });
    } catch {
      throw new ChatwootError('CHATWOOT_UNAVAILABLE');
    }
    const text = await response.text();
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : undefined;
    } catch {
      throw new ChatwootError('CHATWOOT_RESPONSE_INVALID', response.status);
    }
    if (response.status === 404) throw new ChatwootError('CHATWOOT_RESOURCE_NOT_FOUND', 404);
    if (!response.ok) throw new ChatwootError('CHATWOOT_REQUEST_FAILED', response.status);
    return body;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function recordFrom(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function arrayFrom(value: unknown, keys: readonly string[]): unknown[] {
  if (Array.isArray(value)) return value;
  const record = recordFrom(value);
  if (!record) return [];
  for (const key of keys) {
    const candidate = record[key];
    if (Array.isArray(candidate)) return candidate;
  }
  return [];
}

function positiveInteger(value: unknown): number | undefined {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}
