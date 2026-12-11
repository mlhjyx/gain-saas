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

export type PersonalWhatsappDeliveryInput = {
  deliveryId: string;
  workspaceId: string;
  channelId: string;
  generation: number;
  recipient: string;
  content: string;
  attachments?: Array<{ mimeType: string; filename: string; dataBase64: string }>;
};

export type PersonalWhatsappDeliveryOutcome =
  | { outcome: 'submitted' }
  | { outcome: 'action_required'; errorCode: 'SESSION_RECONNECT_REQUIRED' }
  | { outcome: 'failed'; errorCode: 'PLATFORM_INPUT_REJECTED' }
  | { outcome: 'result_unknown'; errorCode: 'DELIVERY_RESULT_UNKNOWN' };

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

  async sendDelivery(input: PersonalWhatsappDeliveryInput): Promise<PersonalWhatsappDeliveryOutcome> {
    let response: Response;
    try {
      response = await this.signedFetch('/v1/messages', 'POST', input);
    } catch {
      return { outcome: 'result_unknown', errorCode: 'DELIVERY_RESULT_UNKNOWN' };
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
    return data.status === 'submitted_to_device'
      ? { outcome: 'submitted' }
      : { outcome: 'result_unknown', errorCode: 'DELIVERY_RESULT_UNKNOWN' };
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
