import { isRecoveryHeld } from '../../shared/recovery-hold.js';
import { createHmac } from 'node:crypto';

export const CHANNEL_WHATSAPP_BRIDGE_CLIENT = Symbol('CHANNEL_WHATSAPP_BRIDGE_CLIENT');

export type PersonalWhatsappBridgeErrorCode =
  | 'PERSONAL_WHATSAPP_BRIDGE_NOT_CONFIGURED'
  | 'PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE'
  | 'PERSONAL_WHATSAPP_BRIDGE_UNAUTHORIZED'
  | 'PERSONAL_WHATSAPP_QR_NOT_AVAILABLE'
  | 'PERSONAL_WHATSAPP_BRIDGE_CONFLICT'
  | 'PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED'
  | 'PERSONAL_WHATSAPP_CONTACT_UNRESOLVED';

export class PersonalWhatsappBridgeError extends Error {
  constructor(readonly code: PersonalWhatsappBridgeErrorCode, readonly status?: number) {
    super(code);
  }
}

export type PersonalWhatsappSessionStatus = {
  sessionId?: string;
  generation?: number;
  status: 'awaiting_qr' | 'connected' | 'disconnected' | 'error';
  qrExpiresAt?: string;
  accountProfile?: { name?: string; phoneLast4?: string; phoneE164?: string };
};

export type BridgeSendItemKind = 'text' | 'image' | 'audio' | 'video' | 'document';
export type BridgeSendItemStatus = 'submitted' | 'failed' | 'result_unknown' | 'not_attempted';

export type BridgeSendItemResult = {
  itemIndex: number;
  kind: BridgeSendItemKind;
  filename?: string | null;
  status: BridgeSendItemStatus;
  platformMessageId?: string | null;
  errorCode?: string | null;
};

export type BridgeSendStatus = 'submitted_to_device' | 'partially_submitted' | 'failed';

export type BridgeSendResponse = {
  status: BridgeSendStatus;
  attachmentCount: number;
  items: BridgeSendItemResult[];
  incompleteItems?: boolean;
};

export type PersonalWhatsappDeliveryInput = {
  deliveryId?: string;
  workspaceId: string;
  channelId: string;
  generation: number;
  recipient: string;
  content: string;
  attachments?: Array<{ mimeType: string; filename: string; dataBase64: string }>;
};

export type PersonalWhatsappSendMessageInput = {
  deliveryId?: string;
  workspaceId?: string;
  channelId?: string;
  accountId?: string;
  generation: number;
  recipient: string;
  content: string;
  attachments?: Array<{ mimeType: string; filename: string; dataBase64: string }>;
};

export type PersonalWhatsappDeliveryOutcome =
  | {
      outcome: 'submitted';
      status: 'submitted_to_device';
      attachmentCount: number;
      items: BridgeSendItemResult[];
      incompleteItems?: false;
    }
  | {
      outcome: 'partially_submitted';
      errorCode: string;
      status: 'partially_submitted';
      attachmentCount: number;
      items: BridgeSendItemResult[];
      incompleteItems?: boolean;
    }
  | {
      outcome: 'action_required';
      errorCode: 'SESSION_RECONNECT_REQUIRED' | 'DELIVERY_ALREADY_SUBMITTED_TO_DEVICE' |
        'ECHO_REGISTRY_UNREADABLE' | 'DELIVERY_RESULT_UNKNOWN_LOCKED' | 'DELIVERY_ALREADY_IN_FLIGHT';
      attachmentCount?: number;
      items?: BridgeSendItemResult[];
      incompleteItems?: boolean;
    }
  | {
      outcome: 'failed';
      errorCode: string;
      status?: 'failed';
      attachmentCount?: number;
      items?: BridgeSendItemResult[];
      incompleteItems?: boolean;
    }
  | {
      outcome: 'result_unknown';
      errorCode: string;
      attachmentCount?: number;
      items?: BridgeSendItemResult[];
      incompleteItems?: boolean;
    };

export type PersonalWhatsappMediaRetryInput = {
  accountId: string;
  generation: number;
  messageId: string;
  retrySenderFp: string;
  workspaceId?: string;
  channelId?: string;
};

export type BridgeMediaRetryAttachment = {
  filename: string;
  mimeType: string;
  declaredMimeType?: string | null;
  byteLength: number;
  contentBase64: string;
};

export type BridgeMediaRetryResult =
  | {
      status: 'downloaded';
      attachment: BridgeMediaRetryAttachment;
    }
  | {
      status: 'failed';
      httpStatus: number;
      errorCode: string;
    };

type BridgeClientOptions = Readonly<{
  baseUrl: string;
  hmacSecret: string;
  requestTimeoutMs: number;
  fetchImpl?: typeof fetch;
}>;

/**
 * 私有个人 WhatsApp Bridge 客户端。请求使用共享 HMAC-SHA256：
 * x-bridge-timestamp + x-bridge-signature = HMAC(`${timestamp}.` + raw body)。
 * Bridge 只返回连接状态、短期二维码与脱敏账号信息；号码与二维码不落库。
 */
export class PersonalWhatsappBridgeClient {
  private readonly baseUrl: URL;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: BridgeClientOptions) {
    this.baseUrl = new URL(options.baseUrl);
    this.fetchImpl = options.fetchImpl ?? fetch;
    if (!['http:', 'https:'].includes(this.baseUrl.protocol) || !options.hmacSecret) {
      throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_NOT_CONFIGURED');
    }
  }

  async startSession(input: { workspaceId: string; channelId: string; generation: number }): Promise<PersonalWhatsappSessionStatus> {
    return this.data(await this.request('/v1/sessions', 'POST', input));
  }

  async health(workspaceId: string, channelId: string): Promise<PersonalWhatsappSessionStatus> {
    return this.data(await this.request(
      `/v1/sessions/${encodeURIComponent(workspaceId)}/${encodeURIComponent(channelId)}/health`, 'GET',
    ));
  }

  async qr(workspaceId: string, channelId: string): Promise<{ qr: string; expiresAt: string }> {
    const data = this.data(await this.request(
      `/v1/sessions/${encodeURIComponent(workspaceId)}/${encodeURIComponent(channelId)}/qr`, 'GET',
    ));
    return {
      qr: typeof data.qr === 'string' ? data.qr : '',
      expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    };
  }

  async rescan(input: { workspaceId: string; channelId: string; generation: number }): Promise<PersonalWhatsappSessionStatus> {
    return this.data(await this.request(
      `/v1/sessions/${encodeURIComponent(input.workspaceId)}/${encodeURIComponent(input.channelId)}/rescan`,
      'POST', { generation: input.generation },
    ));
  }

  async resolveContact(input: {
    workspaceId: string; channelId: string; generation: number; address: string;
  }): Promise<{ phoneE164: string; sendAddress: string }> {
    let response: Response;
    try {
      response = await this.signedFetch('/v1/contacts/resolve', 'POST', input);
    } catch {
      throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE');
    }
    const body = await this.parse(response);
    if (response.status === 404) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_CONTACT_UNRESOLVED', 404);
    if (response.status === 409) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_CONFLICT', 409);
    if (response.status === 401) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_UNAUTHORIZED', 401);
    if (!response.ok) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED', response.status);
    const data = this.data(body) as Record<string, unknown>;
    if (typeof data.phoneE164 !== 'string' || !/^\+[1-9]\d{6,14}$/u.test(data.phoneE164) ||
        typeof data.sendAddress !== 'string' || !/^[1-9]\d{6,14}@s\.whatsapp\.net$/u.test(data.sendAddress)) {
      throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED');
    }
    return { phoneE164: data.phoneE164, sendAddress: data.sendAddress };
  }

  async disconnect(workspaceId: string, channelId: string): Promise<PersonalWhatsappSessionStatus> {
    return this.data(await this.request(
      `/v1/sessions/${encodeURIComponent(workspaceId)}/${encodeURIComponent(channelId)}/disconnect`, 'POST',
    ));
  }

  async sendMessage(input: PersonalWhatsappSendMessageInput): Promise<BridgeSendResponse> {
    if (isRecoveryHeld(input.workspaceId)) throw new Error('RECOVERY_HOLD');
    const channelId = input.channelId ?? input.accountId;
    const payload: Record<string, unknown> = {
      ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      ...(channelId ? { channelId, accountId: channelId } : {}),
      generation: input.generation,
      recipient: input.recipient,
      content: input.content,
      ...(input.attachments ? { attachments: input.attachments } : {}),
    };
    let response: Response;
    try {
      response = await this.signedFetch('/v1/messages', 'POST', payload);
    } catch {
      throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE');
    }
    const body = await this.parse(response);
    if (response.status === 401) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_UNAUTHORIZED', 401);
    if (response.status === 409) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_CONFLICT', 409);
    if (!response.ok) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED', response.status);
    const data = this.data(body) as Record<string, unknown>;
    const parsed = parseBridgeSendResponse(data, input.attachments);
    if (!parsed) {
      throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED', response.status);
    }
    return parsed;
  }

  async sendDelivery(input: PersonalWhatsappDeliveryInput): Promise<PersonalWhatsappDeliveryOutcome> {
    if (isRecoveryHeld(input.workspaceId)) throw new Error('RECOVERY_HOLD');
    const payload: Record<string, unknown> = {
      ...(input.deliveryId ? { deliveryId: input.deliveryId } : {}),
      workspaceId: input.workspaceId,
      channelId: input.channelId,
      accountId: input.channelId,
      generation: input.generation,
      recipient: input.recipient,
      content: input.content,
      ...(input.attachments ? { attachments: input.attachments } : {}),
    };
    let response: Response;
    try {
      response = await this.signedFetch('/v1/messages', 'POST', payload);
    } catch {
      return { outcome: 'result_unknown', errorCode: 'DELIVERY_RESULT_UNKNOWN' };
    }
    if (response.status === 409) {
      // Reconnecting cannot resolve a prior or uncertain device handoff.
      const code = extractBridgeErrorCode(await this.parse(response));
      if (code === 'DELIVERY_ALREADY_SUBMITTED_TO_DEVICE' || code === 'ECHO_REGISTRY_UNREADABLE' ||
          code === 'DELIVERY_RESULT_UNKNOWN_LOCKED' || code === 'DELIVERY_ALREADY_IN_FLIGHT') {
        return { outcome: 'action_required', errorCode: code };
      }
    }
    if ([401, 409].includes(response.status)) {
      return { outcome: 'action_required', errorCode: 'SESSION_RECONNECT_REQUIRED' };
    }
    if ([400, 404, 422].includes(response.status)) {
      return { outcome: 'failed', errorCode: 'PLATFORM_INPUT_REJECTED' };
    }
    if (!response.ok) return { outcome: 'result_unknown', errorCode: 'DELIVERY_RESULT_UNKNOWN' };
    const body = await this.parse(response);
    const data = this.data(body) as Record<string, unknown>;
    const parsed = parseBridgeSendResponse(data, input.attachments);
    if (!parsed) {
      return { outcome: 'result_unknown', errorCode: 'DELIVERY_RESULT_UNKNOWN', incompleteItems: true };
    }
    if (parsed.incompleteItems) {
      const errorCode = parsed.items.find((item) => item.status !== 'submitted' && item.errorCode)?.errorCode;
      return {
        outcome: 'result_unknown',
        errorCode: errorCode ?? 'DELIVERY_RESULT_UNKNOWN',
        attachmentCount: parsed.attachmentCount,
        items: parsed.items,
        incompleteItems: true,
      };
    }
    if (parsed.status === 'submitted_to_device') {
      return {
        outcome: 'submitted',
        status: 'submitted_to_device',
        attachmentCount: parsed.attachmentCount,
        items: parsed.items,
        incompleteItems: false,
      };
    }
    if (parsed.status === 'partially_submitted') {
      const failedCode = parsed.items.find((item) => item.status !== 'submitted' && item.errorCode)?.errorCode;
      return {
        outcome: 'partially_submitted',
        errorCode: failedCode ?? 'DELIVERY_PARTIALLY_SUBMITTED',
        status: 'partially_submitted',
        attachmentCount: parsed.attachmentCount,
        items: parsed.items,
        incompleteItems: false,
      };
    }
    const failedCode = parsed.items.find((item) => item.errorCode)?.errorCode;
    return {
      outcome: 'failed',
      errorCode: failedCode ?? 'PLATFORM_SEND_FAILED',
      status: 'failed',
      attachmentCount: parsed.attachmentCount,
      items: parsed.items,
      incompleteItems: false,
    };
  }

  async retryInboundMedia(input: PersonalWhatsappMediaRetryInput): Promise<BridgeMediaRetryResult> {
    const channelId = input.channelId ?? input.accountId;
    const payload: Record<string, unknown> = {
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      channelId,
      accountId: input.accountId,
      generation: input.generation,
      messageId: input.messageId,
      retrySenderFp: input.retrySenderFp,
    };
    let response: Response;
    try {
      response = await this.signedFetch('/v2/messages/media-retry', 'POST', payload);
    } catch {
      return { status: 'failed', httpStatus: 503, errorCode: 'PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE' };
    }
    let body: unknown;
    try {
      body = await this.parse(response);
    } catch {
      return { status: 'failed', httpStatus: response.status, errorCode: 'PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED' };
    }
    const parsedCode = extractBridgeErrorCode(body);
    if (response.status === 401) {
      return { status: 'failed', httpStatus: 401, errorCode: parsedCode ?? 'PERSONAL_WHATSAPP_BRIDGE_UNAUTHORIZED' };
    }
    if (response.status === 404) {
      return { status: 'failed', httpStatus: 404, errorCode: parsedCode ?? 'MEDIA_RETRY_BRIDGE_UNAVAILABLE' };
    }
    if (response.status === 409) {
      return { status: 'failed', httpStatus: 409, errorCode: parsedCode ?? 'SESSION_RECONNECT_REQUIRED' };
    }
    if (response.status === 422) {
      return { status: 'failed', httpStatus: 422, errorCode: parsedCode ?? 'MEDIA_TYPE_UNSUPPORTED' };
    }
    if (!response.ok) {
      return { status: 'failed', httpStatus: response.status, errorCode: parsedCode ?? 'MEDIA_DOWNLOAD_FAILED' };
    }
    const data = this.data(body) as Record<string, unknown>;
    const rawAttachment = data.attachment;
    if (
      data.status !== 'downloaded'
      || data.retrySenderFp !== input.retrySenderFp
      || !rawAttachment
      || typeof rawAttachment !== 'object'
      || Array.isArray(rawAttachment)
    ) {
      return { status: 'failed', httpStatus: response.status, errorCode: parsedCode ?? 'MEDIA_DOWNLOAD_FAILED' };
    }
    const attachment = rawAttachment as Record<string, unknown>;
    const contentBase64 = typeof attachment.contentBase64 === 'string'
      ? attachment.contentBase64
      : typeof attachment.dataBase64 === 'string'
        ? attachment.dataBase64
        : '';
    const filename = typeof attachment.filename === 'string' ? attachment.filename : '';
    const mimeType = typeof attachment.mimeType === 'string' ? attachment.mimeType : '';
    if (!contentBase64 || !mimeType) {
      return { status: 'failed', httpStatus: response.status, errorCode: 'MEDIA_DOWNLOAD_FAILED' };
    }
    const byteLength = typeof attachment.byteLength === 'number' && Number.isSafeInteger(attachment.byteLength) && attachment.byteLength >= 0
      ? attachment.byteLength
      : Buffer.from(contentBase64, 'base64').length;
    const declaredMimeType = typeof attachment.declaredMimeType === 'string' ? attachment.declaredMimeType : null;
    return {
      status: 'downloaded',
      attachment: {
        filename: filename || 'attachment',
        mimeType,
        declaredMimeType,
        byteLength,
        contentBase64,
      },
    };
  }

  private async request(path: string, method: 'GET' | 'POST', payload?: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await this.signedFetch(path, method, payload);
    } catch {
      throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE');
    }
    const body = await this.parse(response);
    if (response.status === 404) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_QR_NOT_AVAILABLE', 404);
    if (response.status === 401) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_UNAUTHORIZED', 401);
    if (response.status === 409) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_CONFLICT', 409);
    if (!response.ok) throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED', response.status);
    return body;
  }

  private async signedFetch(path: string, method: 'GET' | 'POST', payload?: Record<string, unknown>): Promise<Response> {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const body = Buffer.from(JSON.stringify(payload ?? {}));
    const signature = createHmac('sha256', this.options.hmacSecret).update(`${timestamp}.`).update(body).digest('hex');
    const url = new URL(this.baseUrl.toString());
    url.pathname = path;
    return this.fetchImpl(url, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(this.options.requestTimeoutMs),
      headers: {
        accept: 'application/json',
        ...(method === 'GET' ? {} : { 'content-type': 'application/json' }),
        'x-bridge-timestamp': timestamp,
        'x-bridge-signature': signature,
      },
      ...(method === 'GET' ? {} : { body }),
    });
  }

  private async parse(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!text) return {};
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED', response.status);
    }
  }

  private data(parsed: unknown): Record<string, unknown> & PersonalWhatsappSessionStatus {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PersonalWhatsappBridgeError('PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED');
    }
    const value = parsed as Record<string, unknown>;
    const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data)
      ? value.data as Record<string, unknown> : value;
    return data as Record<string, unknown> & PersonalWhatsappSessionStatus;
  }
}

const VALID_SEND_STATUSES = new Set<BridgeSendStatus>([
  'submitted_to_device',
  'partially_submitted',
  'failed',
]);

const VALID_ITEM_KINDS = new Set<BridgeSendItemKind>([
  'text',
  'image',
  'audio',
  'video',
  'document',
]);

const VALID_ITEM_STATUSES = new Set<BridgeSendItemStatus>([
  'submitted',
  'failed',
  'result_unknown',
  'not_attempted',
]);

function parseBridgeSendResponse(
  data: Record<string, unknown>,
  attachments?: Array<{ mimeType: string; filename: string; dataBase64: string }>,
): BridgeSendResponse | null {
  if (typeof data.status !== 'string' || !VALID_SEND_STATUSES.has(data.status as BridgeSendStatus)) {
    return null;
  }
  const status = data.status as BridgeSendStatus;
  const attachmentCount = typeof data.attachmentCount === 'number'
    && Number.isSafeInteger(data.attachmentCount)
    && data.attachmentCount >= 0
    ? data.attachmentCount
    : (attachments?.length ?? 0);

  // P1-06：缺少逐件回执（含旧版 Bridge 兼容响应）绝不伪造 submitted，统一标记 incompleteItems=true。
  if (!Array.isArray(data.items) || data.items.length === 0) {
    return { status, attachmentCount, items: [], incompleteItems: true };
  }

  let incompleteItems = false;
  const items: BridgeSendItemResult[] = [];
  for (let i = 0; i < data.items.length; i += 1) {
    const parsed = parseBridgeSendItem(data.items[i], i);
    if (parsed.incomplete) incompleteItems = true;
    items.push(parsed.item);
  }
  return { status, attachmentCount, items, incompleteItems };
}

function parseBridgeSendItem(
  entry: unknown,
  fallbackIndex: number,
): { item: BridgeSendItemResult; incomplete: boolean } {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return {
      incomplete: true,
      item: {
        itemIndex: fallbackIndex,
        kind: 'document',
        filename: null,
        status: 'result_unknown',
        platformMessageId: null,
        errorCode: 'BRIDGE_ITEM_MALFORMED',
      },
    };
  }
  const record = entry as Record<string, unknown>;
  const hasValidIndex =
    typeof record.itemIndex === 'number' && Number.isSafeInteger(record.itemIndex) && record.itemIndex >= 0;
  const itemIndex = hasValidIndex ? (record.itemIndex as number) : fallbackIndex;

  const hasValidKind = typeof record.kind === 'string' && VALID_ITEM_KINDS.has(record.kind as BridgeSendItemKind);
  const kind: BridgeSendItemKind = hasValidKind ? (record.kind as BridgeSendItemKind) : 'document';

  const hasValidStatus =
    typeof record.status === 'string' && VALID_ITEM_STATUSES.has(record.status as BridgeSendItemStatus);
  let status: BridgeSendItemStatus = hasValidStatus ? (record.status as BridgeSendItemStatus) : 'result_unknown';

  const filename = typeof record.filename === 'string' ? record.filename : null;
  const platformMessageId = typeof record.platformMessageId === 'string' && record.platformMessageId.trim()
    ? record.platformMessageId.trim()
    : null;
  let errorCode = typeof record.errorCode === 'string' && record.errorCode.trim()
    ? record.errorCode.trim()
    : null;

  let incomplete = !hasValidIndex || !hasValidKind || !hasValidStatus;
  if (incomplete) {
    status = 'result_unknown';
    errorCode = errorCode ?? 'BRIDGE_ITEM_MALFORMED';
  } else if (status === 'submitted' && !platformMessageId) {
    // P1-06：声称 submitted 但缺少 platformMessageId 一律降级为 result_unknown。
    status = 'result_unknown';
    errorCode = errorCode ?? 'MISSING_PLATFORM_MESSAGE_ID';
    incomplete = true;
  }

  return {
    incomplete,
    item: {
      itemIndex,
      kind,
      filename,
      status,
      platformMessageId,
      errorCode,
    },
  };
}

function extractBridgeErrorCode(body: unknown): string | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const record = body as Record<string, unknown>;
  const nestedError = record.error && typeof record.error === 'object' && !Array.isArray(record.error)
    ? record.error as Record<string, unknown>
    : null;
  const candidates = [
    record.code,
    record.errorCode,
    nestedError?.code,
    record.error,
  ];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && /^[A-Z][A-Z0-9_]{2,63}$/.test(candidate)) {
      return candidate;
    }
  }
  return null;
}
