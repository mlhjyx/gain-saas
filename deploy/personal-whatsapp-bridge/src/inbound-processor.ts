import type { WAMessage } from '@whiskeysockets/baileys';
import type { EncryptedEchoRegistry } from './echo-registry.js';
import type { FromMeEligibilityPayload, VerifiedBusinessPeerCache } from './from-me-gate.js';
import {
  buildMessageEventId,
  isFilteredJid,
  type LidMappingLike,
  type ParsedInboundContent,
  parseInboundMessageContent,
  parseMessageTimestampIso,
  resolvePeerAddressing,
} from './inbound-message.js';
import { type EncryptedMediaRetryCache, sanitizeMessageForRetry } from './media-retry-cache.js';
import {
  type InboundAttachmentPayload,
  inspectInboundMediaBuffer,
  MAX_MESSAGE_ATTACHMENT_BYTES,
  type MissingAttachment,
} from './message-attachments.js';

export type UpsertSessionState = {
  workspaceId: string;
  channelId: string;
  generation: number;
  messageUpsertCount: number;
  inboundMessageCount: number;
  ignoredOwnMessageCount: number;
  ignoredPrivateMessageCount: number;
  unsupportedInboundMessageCount: number;
  lastMessageEventAt?: string;
  lastInboundAt?: string;
  verifiedBusinessPeers: VerifiedBusinessPeerCache;
};

export type InboundProcessorDeps = {
  echoRegistry: Pick<EncryptedEchoRegistry, 'lookup'>;
  mediaRetryCache: Pick<EncryptedMediaRetryCache, 'put'>;
  lidMapping?: LidMappingLike | null;
  downloadMedia: (message: WAMessage) => Promise<Buffer>;
  checkFromMeEligibility: (payload: FromMeEligibilityPayload) => Promise<boolean>;
  notifyMessage: (payload: Record<string, unknown>, eventId: string) => Promise<void>;
};

export type ProcessUpsertOutcome =
  | 'unsupported'
  | 'echo_reconciled'
  | 'ignored_private'
  | 'delivered_from_me'
  | 'delivered_inbound';

async function collectInboundMedia(
  session: UpsertSessionState,
  message: WAMessage,
  messageId: string,
  parsed: ParsedInboundContent,
  deps: InboundProcessorDeps,
): Promise<{
  attachments: InboundAttachmentPayload[];
  missingAttachments: MissingAttachment[];
}> {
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
        const bytes = await deps.downloadMedia(message);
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
            deps.mediaRetryCache.put(session.workspaceId, session.channelId, messageId, {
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
        deps.mediaRetryCache.put(session.workspaceId, session.channelId, messageId, {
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

  return { attachments, missingAttachments };
}

/**
 * Process a single `messages.upsert` entry with strict privacy pre-gating for
 * `fromMe === true` messages:
 * 1) Check `echoRegistry` first: if matched, emit minimal echo reconciliation
 *    event without parsing content, downloading media, or touching `mediaRetryCache`.
 * 2) Otherwise check `verifiedBusinessPeers` (scoped to `accountId + generation`),
 *    falling back to lightweight peer-only `/from-me-eligibility` precheck.
 *    Fail-closed: drop immediately before parsing content, downloading media,
 *    writing `mediaRetryCache`, or enqueuing `deliveryOutbox`.
 */
export async function processUpsertMessage(
  session: UpsertSessionState,
  message: WAMessage,
  upsertType: 'notify' | 'append' | undefined,
  deps: InboundProcessorDeps,
): Promise<ProcessUpsertOutcome> {
  session.messageUpsertCount += 1;
  session.lastMessageEventAt = new Date().toISOString();

  const messageId = typeof message.key?.id === 'string' ? message.key.id : '';
  const sender = typeof message.key?.remoteJid === 'string' ? message.key.remoteJid : '';
  if (!messageId || !sender || isFilteredJid(sender)) {
    session.unsupportedInboundMessageCount += 1;
    return 'unsupported';
  }

  const fromMe = Boolean(message.key?.fromMe);
  const remoteJidAlt = typeof message.key?.remoteJidAlt === 'string' ? message.key.remoteJidAlt : null;

  const { senderAlt, peerPhoneJid, peerLid } = await resolvePeerAddressing(
    sender, remoteJidAlt, deps.lidMapping,
  );
  const peerCandidates = [peerPhoneJid, peerLid].filter((peer): peer is string => peer !== null);
  const eventId = buildMessageEventId(
    session.workspaceId, session.channelId, session.generation, fromMe, messageId,
    peerPhoneJid ?? peerLid ?? sender.trim().toLowerCase(),
  );

  if (fromMe) {
    const echoHit = deps.echoRegistry.lookup(
      session.workspaceId, session.channelId, messageId, session.generation, peerCandidates,
    );
    if (echoHit && echoHit !== 'conflict') {
      session.verifiedBusinessPeers.add(session.channelId, session.generation, peerCandidates);
      const sentAt = parseMessageTimestampIso(message.messageTimestamp);
      session.inboundMessageCount += 1;
      session.lastInboundAt = new Date().toISOString();
      await deps.notifyMessage(
        {
          messageId,
          fromMe: true,
          ...(upsertType ? { upsertType } : {}),
          sender,
          senderAlt,
          peerPhoneJid,
          peerLid,
          senderName: null,
          sentAt,
          ...(sentAt ? { timestamp: sentAt } : {}),
          chatType: 'direct',
          isGroup: false,
          content: '',
          echoDeliveryId: echoHit.deliveryId,
          echoItemIndex: echoHit.itemIndex,
          attachments: [],
          missingAttachments: [],
        },
        eventId,
      );
      return 'echo_reconciled';
    }

    if (!message.message && echoHit !== 'conflict') {
      session.unsupportedInboundMessageCount += 1;
      return 'unsupported';
    }

    // 1(b). Pre-gate business conversation eligibility BEFORE parsing text,
    // downloading media, writing mediaRetryCache, or enqueuing deliveryOutbox.
    let eligible = echoHit !== 'conflict' && session.verifiedBusinessPeers.hasAny(
      session.channelId,
      session.generation,
      peerCandidates,
    );
    if (!eligible) {
      eligible = await deps.checkFromMeEligibility({
        accountId: session.channelId,
        generation: session.generation,
        sender,
        senderAlt,
        peerPhoneJid,
        peerLid,
      });
    }
    if (!eligible) {
      session.ignoredPrivateMessageCount += 1;
      return 'ignored_private';
    }
    if (echoHit !== 'conflict') {
      session.verifiedBusinessPeers.add(session.channelId, session.generation, peerCandidates);
    }

    // Conflicts need an attributable event for review, without copying phone content.
    const parsed = echoHit === 'conflict' ? null : parseInboundMessageContent(message.message);
    if (parsed?.isProtocolOnly) {
      session.unsupportedInboundMessageCount += 1;
      return 'unsupported';
    }

    const { attachments, missingAttachments } = parsed ? await collectInboundMedia(
      session,
      message,
      messageId,
      parsed,
      deps,
    ) : { attachments: [], missingAttachments: [] };

    if (parsed && !parsed.content && !attachments.length && !missingAttachments.length) {
      session.unsupportedInboundMessageCount += 1;
      return 'unsupported';
    }

    const sentAt = parseMessageTimestampIso(message.messageTimestamp);
    session.inboundMessageCount += 1;
    session.lastInboundAt = new Date().toISOString();
    await deps.notifyMessage(
      {
        messageId,
        fromMe: true,
        ...(upsertType ? { upsertType } : {}),
        sender,
        senderAlt,
        peerPhoneJid,
        peerLid,
        senderName: null,
        sentAt,
        ...(sentAt ? { timestamp: sentAt } : {}),
        chatType: 'direct',
        isGroup: false,
        content: parsed?.content ?? '',
        ...(echoHit === 'conflict' ? { echoConflict: true } : {}),
        echoDeliveryId: null,
        echoItemIndex: null,
        attachments,
        missingAttachments,
      },
      eventId,
    );
    return 'delivered_from_me';
  }

  // Inbound customer message (fromMe === false)
  const parsed = parseInboundMessageContent(message.message);
  if (parsed.isProtocolOnly) {
    session.unsupportedInboundMessageCount += 1;
    return 'unsupported';
  }


  const sentAt = parseMessageTimestampIso(message.messageTimestamp);
  const senderName = /@(?:s\.whatsapp\.net|c\.us|lid)$/i.test(sender)
    ? (message.pushName?.trim().slice(0, 240) || null)
    : null;

  const { attachments, missingAttachments } = await collectInboundMedia(
    session,
    message,
    messageId,
    parsed,
    deps,
  );

  if (!parsed.content && !attachments.length && !missingAttachments.length) {
    session.unsupportedInboundMessageCount += 1;
    return 'unsupported';
  }

  // P0-01: Do NOT add peer to verifiedBusinessPeers on unconfirmed inbound messages.
  // Only an explicit SaaS eligibility confirmation (`checkFromMeEligibility === true`)
  // may promote a peer into the per-generation verified business peer cache.
  session.inboundMessageCount += 1;
  session.lastInboundAt = new Date().toISOString();
  await deps.notifyMessage(
    {
      messageId,
      fromMe: false,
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
      echoDeliveryId: null,
      echoItemIndex: null,
      attachments,
      missingAttachments,
    },
    eventId,
  );
  return 'delivered_inbound';
}
