import 'dotenv/config';
import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import express from 'express';
import { HttpsProxyAgent } from 'https-proxy-agent';
import pino from 'pino';
import makeWASocket, { DisconnectReason, downloadMediaMessage, isLidUser, jidDecode, jidNormalizedUser } from '@whiskeysockets/baileys';
import { EncryptedEchoRegistry } from './echo-registry.js';
import { useEncryptedAuthState } from './encrypted-auth-state.js';
import { BridgeDeliveryPayload, DeliveryResult, EncryptedDeliveryOutbox } from './encrypted-delivery-outbox.js';
import {
  buildMessageEventId,
  isFilteredJid,
  parseInboundMessageContent,
  parseMessageTimestampIso,
  resolvePeerAddressing,
} from './inbound-message.js';
import { EncryptedMediaRetryCache, sanitizeMessageForRetry } from './media-retry-cache.js';
import {
  InboundAttachmentPayload,
  inspectInboundMediaBuffer,
  MAX_MESSAGE_ATTACHMENT_BYTES,
  MessageAttachment,
  MissingAttachment,
  parseMessageAttachments,
} from './message-attachments.js';
import { buildSendPlan, executeSendPlan } from './send-plan.js';

type SessionStatus = 'awaiting_qr' | 'connected' | 'disconnected' | 'error';
type Session = {
  workspaceId: string;
  channelId: string;
  id: string;
  generation: number;
  status: SessionStatus;
  qr?: string;
  qrExpiresAt?: number;
  socket?: ReturnType<typeof makeWASocket>;
  reconnectAttempt: number;
  inboundMessageCount: number;
  lastInboundAt?: string;
  messageUpsertCount: number;
  ignoredOwnMessageCount: number;
  unsupportedInboundMessageCount: number;
  lastMessageEventAt?: string;
  lastWebhookStatus?: number;
  lastWebhookAt?: string;
  webhookFailureCount: number;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  closing?: boolean;
};

const sessions = new Map<string, Session>();
const secret = process.env.BRIDGE_HMAC_SECRET ?? '';
const sessionRoot = resolve(process.env.SESSION_DATA_DIR ?? './var/sessions');
let enabled = process.env.PERSONAL_WHATSAPP_ENABLED === 'true';
const app = express();
app.use(express.json({ limit: '32mb' }));
// Baileys can log encrypted history-sync payloads and transport metadata.
// Keep the bridge silent: application logs must never contain message text,
// media URLs, pairing material, tokens, or phone identifiers.
const baileysLogger = pino({ level: 'silent' });

const deliveryOutbox = new EncryptedDeliveryOutbox(deliverToIntegration);
const echoRegistry = new EncryptedEchoRegistry({ root: sessionRoot });
const mediaRetryCache = new EncryptedMediaRetryCache({ root: sessionRoot });

function whatsappProxyAgent() {
  // Baileys' WebSocket client does not automatically inherit HTTP(S)_PROXY.
  // Use an explicit CONNECT agent when a deployment supplies a safe outbound
  // proxy, while preserving direct-connect behavior everywhere else.
  const proxyUrl = process.env.PERSONAL_WHATSAPP_PROXY_URL
    ?? process.env.HTTPS_PROXY
    ?? process.env.HTTP_PROXY
    ?? process.env.ALL_PROXY;
  return proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;
}

function signed(body: Buffer, timestamp: string) {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(body).digest('hex');
}

function verify(request: express.Request) {
  const timestamp = String(request.header('x-bridge-timestamp') ?? '');
  const signature = String(request.header('x-bridge-signature') ?? '').replace(/^sha256=/, '');
  const raw = Buffer.from(JSON.stringify(request.body ?? {}));
  if (!secret || !timestamp || Math.abs(Date.now() - Number(timestamp) * 1000) > 5 * 60_000) return false;
  const expected = signed(raw, timestamp);
  return signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
}

function phoneAddress(address: string): { phoneE164: string; sendAddress: string } | null {
  const jid = jidDecode(address);
  if (!jid?.user || jid.server === 'lid') return null;
  if (!/^[1-9]\d{6,14}$/.test(jid.user)) return null;
  return { phoneE164: '+' + jid.user, sendAddress: jidEncodePn(jid.user) };
}

function jidEncodePn(user: string): string {
  return user + '@s.whatsapp.net';
}

function validWorkspaceId(workspaceId: unknown): workspaceId is string {
  return typeof workspaceId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(workspaceId);
}

function validChannelId(channelId: unknown): channelId is string {
  return typeof channelId === 'string' && /^[A-Za-z0-9-]{1,120}$/.test(channelId);
}

function validIdentity(workspaceId: unknown, channelId: unknown): workspaceId is string {
  return validWorkspaceId(workspaceId) && validChannelId(channelId);
}

function keyOf(workspaceId: string, channelId: string) {
  return `${workspaceId}:${channelId}`;
}

function authDirectory(workspaceId: string, channelId: string) {
  const directory = resolve(sessionRoot, workspaceId, channelId);
  if (!directory.startsWith(`${sessionRoot}${sep}`)) throw new Error('invalid session data path');
  return directory;
}

function generationPath(workspaceId: string, channelId: string) {
  return resolve(authDirectory(workspaceId, channelId), 'generation');
}

async function persistGeneration(workspaceId: string, channelId: string, generation: number) {
  if (generation <= 0) return;
  await mkdir(authDirectory(workspaceId, channelId), { recursive: true, mode: 0o700 });
  await writeFile(generationPath(workspaceId, channelId), String(generation), { encoding: 'utf8', mode: 0o600 });
}

async function readGeneration(workspaceId: string, channelId: string) {
  try {
    const value = Number(await readFile(generationPath(workspaceId, channelId), 'utf8'));
    return Number.isSafeInteger(value) && value > 0 ? value : 0;
  } catch {
    return 0;
  }
}

function sessionFor(workspaceId: string, channelId: string) {
  return sessions.get(keyOf(workspaceId, channelId));
}

function resolveSessionFromBody(body: Record<string, unknown>): { valid: boolean; session?: Session } {
  const workspaceId = body.workspaceId;
  const effectiveChannelId = body.channelId ?? body.accountId;
  if (workspaceId !== undefined) {
    if (!validIdentity(workspaceId, effectiveChannelId)) return { valid: false };
    return { valid: true, session: sessionFor(workspaceId, effectiveChannelId as string) };
  }
  if (!validChannelId(effectiveChannelId)) return { valid: false };
  const matches = [...sessions.values()].filter((entry) => entry.channelId === effectiveChannelId);
  if (matches.length !== 1) return { valid: true, session: undefined };
  return { valid: true, session: matches[0] };
}

function safeStatus(session: Session) {
  const delivery = deliveryOutbox.health(session.workspaceId, session.channelId);
  // Operational diagnostics deliberately exclude sender identifiers, message
  // ids, text, media URLs, and QR material.
  return {
    sessionId: session.id, generation: session.generation, status: session.status, reconnectAttempt: session.reconnectAttempt,
    messageUpsertCount: session.messageUpsertCount,
    ignoredOwnMessageCount: session.ignoredOwnMessageCount, unsupportedInboundMessageCount: session.unsupportedInboundMessageCount,
    inboundMessageCount: session.inboundMessageCount, lastMessageEventAt: session.lastMessageEventAt, lastInboundAt: session.lastInboundAt,
    lastWebhookStatus: delivery.lastWebhookStatus ?? session.lastWebhookStatus,
    ...(delivery.lastWebhookErrorCode ? { lastWebhookErrorCode: delivery.lastWebhookErrorCode } : {}),
    lastWebhookAt: delivery.lastWebhookAt ?? session.lastWebhookAt,
    webhookFailureCount: delivery.webhookFailureCount + session.webhookFailureCount,
    pendingDeliveryCount: delivery.pendingDeliveryCount,
    expiredDeliveryCount: delivery.expiredDeliveryCount,
    rejectedDeliveryCount: delivery.rejectedDeliveryCount,
  };
}

function accountProfile(session: Session) {
  const user = session.status === 'connected' ? session.socket?.user : undefined;
  if (!user) return undefined;
  const name = user.name?.trim().slice(0, 240);
  // Private device identity: the integration service derives a stable keyed
  // fingerprint from the full E.164 and never persists or exposes the number.
  const phoneE164 = /^([1-9]\d{6,14})(?::\d+)?@(?:s\.whatsapp\.net|c\.us)$/i.exec(user.id)?.[1];
  const phoneLast4 = phoneE164?.slice(-4);
  return name || phoneLast4 ? {
    ...(name ? { name } : {}),
    ...(phoneLast4 ? { phoneLast4 } : {}),
    ...(phoneE164 ? { phoneE164 } : {}),
  } : undefined;
}

function extractSafeWebhookErrorCode(body: unknown, status: number): string {
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const record = body as Record<string, unknown>;
    const nested = record.error && typeof record.error === 'object' && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>).code
      : undefined;
    const candidate = typeof nested === 'string'
      ? nested
      : typeof record.code === 'string'
        ? record.code
        : typeof record.error === 'string'
          ? record.error
          : undefined;
    if (candidate && /^[A-Z0-9_:-]{2,64}$/i.test(candidate)) {
      return candidate;
    }
  }
  return `HTTP_${status}`;
}

async function deliverToIntegration(payload: BridgeDeliveryPayload): Promise<DeliveryResult> {
  const destination = process.env.INTEGRATION_WEBHOOK_URL ?? '';
  if (!destination || !secret) return { ok: false, errorCode: 'WEBHOOK_NOT_CONFIGURED' };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = Buffer.from(JSON.stringify(payload));
  try {
    const response = await fetch(destination, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-bridge-timestamp': timestamp, 'x-bridge-signature': signed(body, timestamp) }, body,
    });
    if (response.ok) return { ok: true, status: response.status };
    const parsed = await response.json().catch(() => null);
    return {
      ok: false,
      status: response.status,
      errorCode: extractSafeWebhookErrorCode(parsed, response.status),
    };
  } catch {
    // Deliberately avoid logging message bodies, QR strings, access tokens, or phone identifiers.
    return { ok: false, errorCode: 'WEBHOOK_NETWORK_ERROR' };
  }
}

async function notify(session: Session, event: 'connected' | 'disconnected' | 'message', extra: Record<string, unknown> = {}, eventId: string = randomUUID()) {
  // Persist before the first network attempt. The encrypted outbox makes a
  // service restart or a temporary Chatwoot/API outage recoverable instead of
  // losing a WhatsApp event after a few in-memory retries.
  await deliveryOutbox.enqueue({
    workspaceId: session.workspaceId,
    channelId: session.channelId,
    accountId: session.channelId,
    generation: session.generation,
    eventId,
    event,
    ...extra,
  });
}

function loggedOut(update: any) {
  return update.lastDisconnect?.error?.output?.statusCode === DisconnectReason.loggedOut;
}

function scheduleReconnect(session: Session) {
  if (!enabled || session.closing || session.reconnectTimer) return;
  if (session.reconnectAttempt >= 5) {
    session.status = 'error';
    void notify(session, 'disconnected', { reason: 'reconnect_exhausted' });
    return;
  }
  const delay = [1_000, 2_000, 5_000, 10_000, 20_000][session.reconnectAttempt] ?? 20_000;
  session.reconnectAttempt += 1;
  session.reconnectTimer = setTimeout(() => {
    session.reconnectTimer = undefined;
    void startSafely(session);
  }, delay);
}

async function startSafely(session: Session) {
  if (!enabled || session.closing) return;
  try {
    const state = await useEncryptedAuthState(authDirectory(session.workspaceId, session.channelId));
    const socket = makeWASocket({
      auth: state.state,
      agent: whatsappProxyAgent(),
      logger: baileysLogger,
      printQRInTerminal: false,
      syncFullHistory: false,
      markOnlineOnConnect: false,
    });
    session.socket = socket;
    socket.ev.on('creds.update', state.saveCreds);
    socket.ev.on('connection.update', async (update) => {
      if (session.closing) return;
      if (update.qr) {
        session.qr = update.qr;
        session.qrExpiresAt = Date.now() + 55_000;
        session.status = 'awaiting_qr';
      }
      if (update.connection === 'open') {
        session.status = 'connected';
        session.reconnectAttempt = 0;
        session.qr = undefined;
        session.qrExpiresAt = undefined;
        await notify(session, 'connected');
      }
      if (update.connection === 'close') {
        session.socket = undefined;
        session.status = 'disconnected';
        // Do not reflect low-level library error text; it can include device details.
        await notify(session, 'disconnected', { reason: loggedOut(update) ? 'logged_out' : 'connection_closed' });
        if (!loggedOut(update)) scheduleReconnect(session);
      }
    });
    socket.ev.on('messages.upsert', async (event) => {
      const upsertType = event.type === 'notify' || event.type === 'append' ? event.type : undefined;
      for (const message of event.messages) {
        session.messageUpsertCount += 1;
        session.lastMessageEventAt = new Date().toISOString();

        const messageId = typeof message.key?.id === 'string' ? message.key.id : '';
        const sender = typeof message.key?.remoteJid === 'string' ? message.key.remoteJid : '';
        if (!messageId || !sender || isFilteredJid(sender)) {
          session.unsupportedInboundMessageCount += 1;
          continue;
        }

        const fromMe = Boolean(message.key?.fromMe);
        const parsed = parseInboundMessageContent(message.message);
        if (parsed.isProtocolOnly) {
          session.unsupportedInboundMessageCount += 1;
          continue;
        }

        const echoCandidate = fromMe
          ? echoRegistry.lookup(session.workspaceId, session.channelId, messageId)
          : undefined;
        const echoHit = echoCandidate && echoCandidate.generation === session.generation
          ? echoCandidate
          : undefined;
        const remoteJidAlt = typeof message.key.remoteJidAlt === 'string' ? message.key.remoteJidAlt : null;
        const { senderAlt, peerPhoneJid, peerLid } = await resolvePeerAddressing(
          sender,
          remoteJidAlt,
          socket.signalRepository?.lidMapping,
        );
        const sentAt = parseMessageTimestampIso(message.messageTimestamp);
        const senderName = !fromMe && /@(?:s\.whatsapp\.net|c\.us|lid)$/i.test(sender)
          ? (message.pushName?.trim().slice(0, 240) || null)
          : null;

        const attachments: InboundAttachmentPayload[] = [];
        const missingAttachments: MissingAttachment[] = [];

        if (parsed.media) {
          if (parsed.media.declaredByteLength !== null && parsed.media.declaredByteLength > MAX_MESSAGE_ATTACHMENT_BYTES) {
            missingAttachments.push({
              kind: parsed.media.kind,
              declaredMimeType: parsed.media.declaredMimeType,
              filename: parsed.media.sanitizedFilename,
              byteLength: parsed.media.declaredByteLength,
              reason: 'MEDIA_TOO_LARGE',
              retryable: false,
            });
          } else {
            try {
              const bytes = await downloadMediaMessage(
                message,
                'buffer',
                { options: { httpsAgent: whatsappProxyAgent() } } as any,
                { logger: baileysLogger, reuploadRequest: socket.updateMediaMessage },
              );
              const inspected = inspectInboundMediaBuffer(bytes, {
                kind: parsed.media.kind,
                declaredMimeType: parsed.media.declaredMimeType,
                filename: parsed.media.sanitizedFilename,
                messageId,
              });
              if (inspected.ok) {
                attachments.push(inspected.attachment);
              } else {
                missingAttachments.push(inspected.missing);
                if (inspected.missing.retryable) {
                  mediaRetryCache.put(session.workspaceId, session.channelId, messageId, {
                    generation: session.generation,
                    message: sanitizeMessageForRetry(message, parsed.media.messageKey, parsed.media.rawMedia),
                    media: {
                      kind: parsed.media.kind,
                      declaredMimeType: parsed.media.declaredMimeType,
                      filename: parsed.media.sanitizedFilename,
                      declaredByteLength: parsed.media.declaredByteLength,
                    },
                  });
                }
              }
            } catch {
              // Do not leak media URLs, message IDs, or device details in logs.
              missingAttachments.push({
                kind: parsed.media.kind,
                declaredMimeType: parsed.media.declaredMimeType,
                filename: parsed.media.sanitizedFilename,
                byteLength: parsed.media.declaredByteLength,
                reason: 'MEDIA_DOWNLOAD_FAILED',
                retryable: true,
              });
              mediaRetryCache.put(session.workspaceId, session.channelId, messageId, {
                generation: session.generation,
                message: sanitizeMessageForRetry(message, parsed.media.messageKey, parsed.media.rawMedia),
                media: {
                  kind: parsed.media.kind,
                  declaredMimeType: parsed.media.declaredMimeType,
                  filename: parsed.media.sanitizedFilename,
                  declaredByteLength: parsed.media.declaredByteLength,
                },
              });
            }
          }
        }

        if (parsed.placeholderMissing) {
          missingAttachments.push(parsed.placeholderMissing);
        }

        if (!parsed.content && !attachments.length && !missingAttachments.length) {
          session.unsupportedInboundMessageCount += 1;
          continue;
        }

        session.inboundMessageCount += 1;
        session.lastInboundAt = new Date().toISOString();
        await notify(
          session,
          'message',
          {
            messageId,
            fromMe,
            ...(upsertType ? { upsertType } : {}),
            sender,
            senderAlt,
            peerPhoneJid,
            peerLid,
            senderName,
            sentAt,
            ...(sentAt ? { timestamp: sentAt } : {}),
            chatType: 'direct',
            isGroup: false,
            content: parsed.content,
            echoDeliveryId: echoHit?.deliveryId ?? null,
            echoItemIndex: echoHit ? echoHit.itemIndex : null,
            attachments,
            missingAttachments,
          },
          buildMessageEventId(session.channelId, session.generation, fromMe, messageId),
        );
      }
    });
  } catch {
    session.socket = undefined;
    session.status = 'error';
    await notify(session, 'disconnected', { reason: 'bridge_start_failed' });
    scheduleReconnect(session);
  }
}

async function stop(session: Session, clearCredentials: boolean) {
  session.closing = true;
  if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
  session.reconnectTimer = undefined;
  await session.socket?.logout().catch(() => undefined);
  session.socket = undefined;
  session.status = 'disconnected';
  if (clearCredentials) {
    await Promise.all([
      echoRegistry.clearSession(session.workspaceId, session.channelId),
      mediaRetryCache.clearSession(session.workspaceId, session.channelId),
      deliveryOutbox.clearSession(session.workspaceId, session.channelId),
    ]);
    await rm(authDirectory(session.workspaceId, session.channelId), { recursive: true, force: true });
  }
}

async function createSession(workspaceId: string, channelId: string, generation = 0) {
  const session: Session = {
    id: randomUUID(), workspaceId, channelId, generation, status: 'awaiting_qr', reconnectAttempt: 0,
    inboundMessageCount: 0, messageUpsertCount: 0, ignoredOwnMessageCount: 0, unsupportedInboundMessageCount: 0,
    webhookFailureCount: 0,
  };
  sessions.set(keyOf(workspaceId, channelId), session);
  await persistGeneration(workspaceId, channelId, generation);
  await Promise.all([
    echoRegistry.restore(workspaceId, channelId),
    mediaRetryCache.restore(workspaceId, channelId),
  ]);
  await startSafely(session);
  return session;
}

async function restorePersistedSessions() {
  // Bridge process restarts must not silently leave previously scanned devices
  // marked connected in the SaaS database while no WebSocket is active.
  if (!enabled) return;
  const workspaceEntries = await readdir(sessionRoot, { withFileTypes: true }).catch(() => []);
  for (const workspaceEntry of workspaceEntries) {
    if (!workspaceEntry.isDirectory()) continue;
    const workspaceId = workspaceEntry.name;
    const channelEntries = await readdir(resolve(sessionRoot, workspaceId), { withFileTypes: true }).catch(() => []);
    for (const channelEntry of channelEntries) {
      if (!channelEntry.isDirectory() || !validIdentity(workspaceId, channelEntry.name) || sessionFor(workspaceId, channelEntry.name)) continue;
      await createSession(workspaceId, channelEntry.name, await readGeneration(workspaceId, channelEntry.name)).catch(() => undefined);
    }
  }
}

app.post('/v1/sessions', async (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  if (!enabled) return response.status(409).json({ error: 'personal WhatsApp is disabled by platform policy' });
  const { workspaceId, channelId, generation } = request.body ?? {};
  if (!validIdentity(workspaceId, channelId)) return response.status(422).json({ error: 'workspaceId and channelId are invalid' });
  const requestedGeneration = Number.isSafeInteger(generation) && generation > 0 ? generation : 0;
  const existing = sessionFor(workspaceId, channelId);
  const session = existing ?? await createSession(workspaceId, channelId, requestedGeneration);
  if (!existing && requestedGeneration === 0) await persistGeneration(workspaceId, channelId, session.generation);
  return response.status(202).json({ data: safeStatus(session) });
});

app.get('/v1/sessions/:workspaceId/:channelId/health', (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  const { workspaceId, channelId } = request.params;
  if (!validIdentity(workspaceId, channelId)) return response.status(422).json({ error: 'workspaceId and channelId are invalid' });
  const session = sessionFor(workspaceId, channelId);
  const profile = session && accountProfile(session);
  const status = session ? safeStatus(session) : { status: 'disconnected', reconnectAttempt: 0 };
  response.setHeader('cache-control', 'no-store');
  return response.json({ data: { ...status, risk: 'non_official_personal_whatsapp', ...(profile ? { accountProfile: profile } : {}) } });
});

app.get('/v1/sessions/:workspaceId/:channelId/qr', (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  const { workspaceId, channelId } = request.params;
  if (!validIdentity(workspaceId, channelId)) return response.status(422).json({ error: 'workspaceId and channelId are invalid' });
  const session = sessionFor(workspaceId, channelId);
  if (!session || !session.qr || !session.qrExpiresAt || session.qrExpiresAt <= Date.now()) return response.status(404).json({ error: 'no active QR; request a new connection session' });
  response.setHeader('cache-control', 'no-store');
  return response.json({ data: { qr: session.qr, expiresAt: new Date(session.qrExpiresAt).toISOString(), risk: 'non_official_personal_whatsapp' } });
});

app.post('/v1/sessions/:workspaceId/:channelId/rescan', async (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  if (!enabled) return response.status(409).json({ error: 'personal WhatsApp is disabled by platform policy' });
  const { workspaceId, channelId } = request.params;
  if (!validIdentity(workspaceId, channelId)) return response.status(422).json({ error: 'workspaceId and channelId are invalid' });
  const requestedGeneration = Number.isSafeInteger(request.body?.generation) && request.body.generation > 0 ? request.body.generation : 0;
  const key = keyOf(workspaceId, channelId);
  const prior = sessions.get(key);
  const priorGeneration = prior?.generation ?? await readGeneration(workspaceId, channelId);
  const generation = Math.max(requestedGeneration, priorGeneration + 1);
  if (prior) await stop(prior, true);
  else {
    await Promise.all([
      echoRegistry.clearSession(workspaceId, channelId),
      mediaRetryCache.clearSession(workspaceId, channelId),
      deliveryOutbox.clearSession(workspaceId, channelId),
    ]);
    await rm(authDirectory(workspaceId, channelId), { recursive: true, force: true });
  }
  sessions.delete(key);
  const session = await createSession(workspaceId, channelId, generation);
  return response.status(202).json({ data: { ...safeStatus(session), risk: 'non_official_personal_whatsapp' } });
});

app.post('/v1/contacts/resolve', async (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  const { workspaceId, channelId, generation, address } = request.body ?? {};
  if (!validIdentity(workspaceId, channelId) || typeof address !== 'string') {
    return response.status(422).json({ error: 'workspaceId, channelId and address are required' });
  }
  const session = sessionFor(workspaceId, channelId);
  if (!session?.socket || session.status !== 'connected') {
    return response.status(409).json({ error: 'personal WhatsApp session is not connected' });
  }
  if (Number.isSafeInteger(generation) && generation > 0 && generation !== session.generation) {
    return response.status(409).json({ error: 'personal WhatsApp session generation is stale' });
  }
  const direct = phoneAddress(address);
  if (direct) return response.json({ data: direct });
  if (!isLidUser(address)) return response.status(422).json({ error: 'address is not a supported WhatsApp user' });
  const mapped = await session.socket.signalRepository.lidMapping.getPNForLID(address).catch(() => null);
  if (!mapped) return response.status(404).json({ error: 'contact mapping is not confirmed' });
  const normalized = phoneAddress(mapped) ?? (isLidUser(mapped) ? phoneAddress(jidNormalizedUser(mapped)) : null);
  if (!normalized) return response.status(404).json({ error: 'contact mapping is not confirmed' });
  return response.json({ data: normalized });
});

app.post('/v1/messages', async (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  const body = (request.body ?? {}) as Record<string, unknown>;
  const { generation, recipient, content, attachments: attachmentsInput, deliveryId } = body;
  const resolved = resolveSessionFromBody(body);
  if (!resolved.valid) return response.status(422).json({ error: 'workspaceId and channelId are invalid' });
  const session = resolved.session;
  if (!session?.socket || session.status !== 'connected') {
    return response.status(409).json({ error: 'personal WhatsApp session is not connected; delivery state is unknown' });
  }
  if (Number.isSafeInteger(generation) && (generation as number) > 0 && generation !== session.generation) {
    return response.status(409).json({ error: 'personal WhatsApp session generation is stale' });
  }
  if (deliveryId !== undefined && (typeof deliveryId !== 'string' || !deliveryId.trim() || deliveryId.length > 128)) {
    return response.status(422).json({ error: 'deliveryId is invalid' });
  }
  const normalizedDeliveryId = typeof deliveryId === 'string' ? deliveryId.trim() : undefined;

  let attachments: MessageAttachment[];
  try {
    attachments = parseMessageAttachments(attachmentsInput);
  } catch {
    return response.status(422).json({ error: 'attachments must be supported files, at most 3 items, 10 MB each and 20 MB in total' });
  }
  if (
    typeof recipient !== 'string'
    || !recipient.trim()
    || typeof content !== 'string'
    || (!content.trim() && !attachments.length)
    || content.length > 20_000
  ) {
    return response.status(422).json({ error: 'recipient and message content are invalid' });
  }

  // WhatsApp 新账号使用 LID 寻址；发送前按 Baileys LID 映射换回手机号 JID。
  let target = recipient;
  if (isLidUser(recipient)) {
    const mapped = await session.socket.signalRepository?.lidMapping?.getPNForLID(recipient).catch(() => null);
    if (mapped) target = mapped;
  }

  const plan = buildSendPlan(content, attachments);
  const result = await executeSendPlan(plan, attachments.length, {
    isConnected: () => Boolean(session.socket && session.status === 'connected' && !session.closing),
    send: (payload) => session.socket!.sendMessage(target, payload),
    onSubmitted: (itemIndex, platformMessageId) => {
      if (!normalizedDeliveryId) return;
      // Record synchronously in memory before returning HTTP response so
      // an immediate `messages.upsert` (fromMe=true) echoes with deliveryId + itemIndex.
      echoRegistry.record(session.workspaceId, session.channelId, platformMessageId, {
        deliveryId: normalizedDeliveryId,
        itemIndex,
        generation: session.generation,
      });
    },
  });

  if (normalizedDeliveryId) {
    await echoRegistry.flush(session.workspaceId, session.channelId).catch(() => undefined);
  }

  return response.status(200).json({ data: result });
});

app.post('/v1/messages/media-retry', async (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  const body = (request.body ?? {}) as Record<string, unknown>;
  const { generation, messageId } = body;
  const resolved = resolveSessionFromBody(body);
  if (!resolved.valid || typeof messageId !== 'string' || !messageId.trim() || messageId.length > 200) {
    return response.status(422).json({ error: 'INVALID_MEDIA_RETRY_REQUEST', code: 'INVALID_MEDIA_RETRY_REQUEST' });
  }
  const session = resolved.session;
  if (!session?.socket || session.status !== 'connected' || session.closing) {
    return response.status(409).json({ error: 'SESSION_NOT_CONNECTED', code: 'SESSION_NOT_CONNECTED' });
  }
  if (Number.isSafeInteger(generation) && (generation as number) > 0 && generation !== session.generation) {
    return response.status(409).json({ error: 'SESSION_GENERATION_STALE', code: 'SESSION_GENERATION_STALE' });
  }

  const trimmedMessageId = messageId.trim();
  const cached = mediaRetryCache.get(session.workspaceId, session.channelId, trimmedMessageId);
  if (!cached) {
    return response.status(404).json({ error: 'MEDIA_RETRY_CACHE_MISS', code: 'MEDIA_RETRY_CACHE_MISS' });
  }
  if (cached.generation !== session.generation) {
    return response.status(409).json({ error: 'SESSION_GENERATION_STALE', code: 'SESSION_GENERATION_STALE' });
  }

  let bytes: Buffer;
  try {
    const refreshed = await session.socket.updateMediaMessage(cached.message).catch(() => cached.message);
    bytes = await downloadMediaMessage(
      refreshed,
      'buffer',
      { options: { httpsAgent: whatsappProxyAgent() } } as any,
      { logger: baileysLogger, reuploadRequest: session.socket.updateMediaMessage },
    );
  } catch {
    return response.status(502).json({ error: 'MEDIA_DOWNLOAD_FAILED', code: 'MEDIA_DOWNLOAD_FAILED' });
  }

  const inspected = inspectInboundMediaBuffer(bytes, {
    kind: cached.media.kind,
    declaredMimeType: cached.media.declaredMimeType,
    filename: cached.media.filename,
    messageId: trimmedMessageId,
  });
  if (!inspected.ok) {
    if (!inspected.missing.retryable) {
      mediaRetryCache.delete(session.workspaceId, session.channelId, trimmedMessageId);
    }
    return response.status(422).json({ error: inspected.missing.reason, code: inspected.missing.reason });
  }

  mediaRetryCache.delete(session.workspaceId, session.channelId, trimmedMessageId);
  return response.status(200).json({
    data: {
      status: 'downloaded',
      attachment: inspected.attachment,
    },
  });
});

app.post('/v1/platform/disable', async (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  enabled = false;
  await Promise.all([...sessions.values()].map((session) => stop(session, true)));
  sessions.clear();
  await Promise.all([
    echoRegistry.clearAll(),
    mediaRetryCache.clearAll(),
    deliveryOutbox.clearAll(),
  ]);
  return response.json({ data: { enabled: false } });
});

app.post('/v1/sessions/:workspaceId/:channelId/disconnect', async (request, response) => {
  if (!verify(request)) return response.status(401).json({ error: 'invalid bridge credential' });
  const { workspaceId, channelId } = request.params;
  if (!validIdentity(workspaceId, channelId)) return response.status(422).json({ error: 'workspaceId and channelId are invalid' });
  const key = keyOf(workspaceId, channelId);
  const session = sessions.get(key);
  if (session) await stop(session, true);
  else {
    await Promise.all([
      echoRegistry.clearSession(workspaceId, channelId),
      mediaRetryCache.clearSession(workspaceId, channelId),
      deliveryOutbox.clearSession(workspaceId, channelId),
    ]);
    await rm(authDirectory(workspaceId, channelId), { recursive: true, force: true });
  }
  sessions.delete(key);
  return response.json({ data: { status: 'disconnected' } });
});

app.listen(Number(process.env.PORT ?? 3211), '0.0.0.0', () => {
  if (enabled) {
    void deliveryOutbox.restore();
    void restorePersistedSessions();
  }
});
