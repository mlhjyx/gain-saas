import { createHash } from 'node:crypto';
import { extractMessageContent, isLidUser, jidDecode } from '@whiskeysockets/baileys';
import {
  rawMimeBase,
  sanitizeFilename,
  type InboundMediaKind,
  type MissingAttachment,
} from './message-attachments.js';

export type DownloadableMediaMessageKey =
  | 'imageMessage'
  | 'videoMessage'
  | 'audioMessage'
  | 'documentMessage'
  | 'stickerMessage'
  | 'ptvMessage';

export type ParsedInboundMedia = {
  messageKey: DownloadableMediaMessageKey;
  kind: InboundMediaKind;
  rawMedia: Record<string, unknown>;
  declaredMimeType: string | null;
  sanitizedFilename: string | null;
  declaredByteLength: number | null;
};

export type ParsedInboundContent = {
  isProtocolOnly: boolean;
  content: string;
  media?: ParsedInboundMedia;
  placeholderMissing?: MissingAttachment;
};

export type LidMappingLike = {
  getPNForLID?: (lid: string) => Promise<string | null | undefined>;
  getLIDForPN?: (pn: string) => Promise<string | null | undefined>;
};

const PROTOCOL_ONLY_KEYS = new Set([
  'protocolMessage',
  'senderKeyDistributionMessage',
  'reactionMessage',
  'encReactionMessage',
  'messageContextInfo',
  'keepInChatMessage',
  'pinInChatMessage',
  'pollUpdateMessage',
  'encEventResponseMessage',
]);

export function isFilteredJid(jid: string | null | undefined): boolean {
  if (!jid || typeof jid !== 'string') return true;
  const trimmed = jid.trim();
  if (!trimmed) return true;
  if (trimmed === 'status@broadcast') return true;
  if (/@broadcast$/i.test(trimmed)) return true;
  if (/@newsletter$/i.test(trimmed)) return true;
  if (/@g\.us$/i.test(trimmed)) return true;
  return false;
}

export function buildMessageEventId(
  workspaceId: string,
  accountId: string,
  generation: number,
  fromMe: boolean,
  messageId: string,
  peer: string,
): string {
  const peerHash = createHash('sha256').update(JSON.stringify([workspaceId, peer])).digest('hex');
  return `wa:v2:${accountId}:${generation}:${fromMe ? 'out' : 'in'}:${peerHash}:${messageId}`;
}

function numericFromLongLike(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    const asNumber = Number(value);
    return Number.isFinite(asNumber) ? asNumber : null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    if (typeof record.toNumber === 'function') {
      try {
        const num = Number((record.toNumber as () => unknown)());
        return Number.isFinite(num) ? num : null;
      } catch {
        return null;
      }
    }
    if (typeof record.low === 'number' && typeof record.high === 'number') {
      const high = record.unsigned ? (record.high >>> 0) : record.high;
      const low = record.low >>> 0;
      const combined = high * 4294967296 + low;
      return Number.isFinite(combined) ? combined : null;
    }
  }
  return null;
}

export function parseMessageTimestampIso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string' && !/^\d+$/.test(value.trim())) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
  }
  const numeric = numericFromLongLike(value);
  if (numeric === null || numeric <= 0) return null;
  // WhatsApp messageTimestamp is Unix seconds (~1.7e9); accept milliseconds if > 1e12.
  const ms = numeric > 1e12 ? numeric : numeric * 1000;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function normalizePhoneJid(address: string | null | undefined): string | null {
  if (!address || typeof address !== 'string') return null;
  const decoded = jidDecode(address.trim().toLowerCase());
  if (!decoded?.user) return null;
  if (decoded.server !== 's.whatsapp.net' && decoded.server !== 'c.us') return null;
  if (!/^[1-9]\d{6,14}$/.test(decoded.user)) return null;
  return `${decoded.user}@s.whatsapp.net`;
}

export function normalizeLidJid(address: string | null | undefined): string | null {
  if (!address || typeof address !== 'string') return null;
  const normalized = address.trim().toLowerCase();
  if (!isLidUser(normalized) && !normalized.endsWith('@lid')) return null;
  const decoded = jidDecode(normalized);
  if (!decoded?.user || decoded.server !== 'lid') return null;
  return `${decoded.user}@lid`;
}

export async function resolvePeerAddressing(
  sender: string,
  senderAltRaw: string | null | undefined,
  lidMapping?: LidMappingLike | null,
): Promise<{
  senderAlt: string | null;
  peerPhoneJid: string | null;
  peerLid: string | null;
}> {
  let senderAlt = typeof senderAltRaw === 'string' && senderAltRaw.trim() ? senderAltRaw.trim() : null;
  const senderPhone = normalizePhoneJid(sender);
  const senderLid = normalizeLidJid(sender);
  const altPhone = normalizePhoneJid(senderAlt);
  const altLid = normalizeLidJid(senderAlt);
  if ((!altPhone && !altLid) || (senderPhone && altPhone && senderPhone !== altPhone)
    || (senderLid && altLid && senderLid !== altLid)) {
    senderAlt = null;
  }
  let peerPhoneJid = senderPhone ?? (senderAlt ? altPhone : null);
  let peerLid = senderLid ?? (senderAlt ? altLid : null);

  if (peerLid && !peerPhoneJid && lidMapping?.getPNForLID) {
    try {
      const mapped = await lidMapping.getPNForLID(peerLid);
      peerPhoneJid = normalizePhoneJid(mapped);
    } catch {
      // Best-effort lookup; never block message delivery.
    }
  }

  if (peerPhoneJid && !peerLid && lidMapping?.getLIDForPN) {
    try {
      const mapped = await lidMapping.getLIDForPN(peerPhoneJid);
      peerLid = normalizeLidJid(mapped);
    } catch {
      // Best-effort lookup; never block message delivery.
    }
  }

  return { senderAlt, peerPhoneJid, peerLid };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Unwrap nested WhatsApp containers: ephemeralMessage, viewOnceMessage,
 * viewOnceMessageV2, viewOnceMessageV2Extension, documentWithCaptionMessage.
 */
export function unwrapMessageContent(raw: unknown): Record<string, unknown> | undefined {
  if (!isRecord(raw)) return undefined;
  let current: Record<string, unknown> = raw;
  for (let depth = 0; depth < 8; depth += 1) {
    const wrapper =
      (isRecord(current.ephemeralMessage) && isRecord(current.ephemeralMessage.message) && current.ephemeralMessage.message)
      || (isRecord(current.viewOnceMessage) && isRecord(current.viewOnceMessage.message) && current.viewOnceMessage.message)
      || (isRecord(current.viewOnceMessageV2) && isRecord(current.viewOnceMessageV2.message) && current.viewOnceMessageV2.message)
      || (isRecord(current.viewOnceMessageV2Extension) && isRecord(current.viewOnceMessageV2Extension.message) && current.viewOnceMessageV2Extension.message)
      || (isRecord(current.documentWithCaptionMessage) && isRecord(current.documentWithCaptionMessage.message) && current.documentWithCaptionMessage.message);
    if (!wrapper) break;
    current = wrapper;
  }
  const extracted = extractMessageContent(current as never);
  return isRecord(extracted) ? extracted : current;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function declaredByteLength(media: Record<string, unknown>): number | null {
  const numeric = numericFromLongLike(media.fileLength);
  return numeric !== null && numeric >= 0 ? Math.trunc(numeric) : null;
}

function buildLocationPlaceholder(location: Record<string, unknown>): string {
  const name = nonEmptyString(location.name);
  const address = nonEmptyString(location.address);
  const parts = [name, address].filter((v): v is string => Boolean(v));
  if (parts.length > 0) return `[位置] ${parts.join(' - ').slice(0, 200)}`;
  const lat = typeof location.degreesLatitude === 'number' ? location.degreesLatitude : null;
  const lng = typeof location.degreesLongitude === 'number' ? location.degreesLongitude : null;
  if (lat !== null && lng !== null && Number.isFinite(lat) && Number.isFinite(lng)) {
    return `[位置] (${lat.toFixed(5)}, ${lng.toFixed(5)})`;
  }
  return '[位置]';
}

function buildContactPlaceholder(contact: Record<string, unknown>): string {
  const displayName = nonEmptyString(contact.displayName);
  return displayName ? `[名片] ${displayName.slice(0, 120)}` : '[名片]';
}

function buildContactsArrayPlaceholder(contactsArray: Record<string, unknown>): string {
  const displayName = nonEmptyString(contactsArray.displayName);
  if (displayName) return `[名片] ${displayName.slice(0, 120)}`;
  const contacts = Array.isArray(contactsArray.contacts) ? contactsArray.contacts : [];
  const names = contacts
    .map((entry) => (isRecord(entry) ? nonEmptyString(entry.displayName) : undefined))
    .filter((v): v is string => Boolean(v))
    .slice(0, 3);
  if (names.length > 0) return `[名片] ${names.join(', ').slice(0, 160)}`;
  return contacts.length > 1 ? `[名片 x${contacts.length}]` : '[名片]';
}

export function parseInboundMessageContent(rawMessage: unknown): ParsedInboundContent {
  const content = unwrapMessageContent(rawMessage);
  if (!content) {
    return { isProtocolOnly: true, content: '' };
  }

  const imageMessage = isRecord(content.imageMessage) ? content.imageMessage : undefined;
  const videoMessage = isRecord(content.videoMessage) ? content.videoMessage : undefined;
  const audioMessage = isRecord(content.audioMessage) ? content.audioMessage : undefined;
  const documentMessage = isRecord(content.documentMessage) ? content.documentMessage : undefined;
  const stickerMessage = isRecord(content.stickerMessage) ? content.stickerMessage : undefined;
  const ptvMessage = isRecord(content.ptvMessage) ? content.ptvMessage : undefined;
  const locationMessage = isRecord(content.locationMessage)
    ? content.locationMessage
    : isRecord(content.liveLocationMessage)
      ? content.liveLocationMessage
      : undefined;
  const contactMessage = isRecord(content.contactMessage) ? content.contactMessage : undefined;
  const contactsArrayMessage = isRecord(content.contactsArrayMessage) ? content.contactsArrayMessage : undefined;

  const extendedText = isRecord(content.extendedTextMessage) ? content.extendedTextMessage : undefined;
  let text =
    nonEmptyString(content.conversation)
    ?? nonEmptyString(extendedText?.text)
    ?? nonEmptyString(imageMessage?.caption)
    ?? nonEmptyString(videoMessage?.caption)
    ?? nonEmptyString(documentMessage?.caption)
    ?? nonEmptyString(ptvMessage?.caption)
    ?? '';

  let media: ParsedInboundMedia | undefined;
  if (documentMessage) {
    media = {
      messageKey: 'documentMessage',
      kind: 'document',
      rawMedia: documentMessage,
      declaredMimeType: rawMimeBase(documentMessage.mimetype) ?? null,
      sanitizedFilename: sanitizeFilename(documentMessage.fileName) ?? null,
      declaredByteLength: declaredByteLength(documentMessage),
    };
  } else if (imageMessage) {
    media = {
      messageKey: 'imageMessage',
      kind: 'image',
      rawMedia: imageMessage,
      declaredMimeType: rawMimeBase(imageMessage.mimetype) ?? null,
      sanitizedFilename: null,
      declaredByteLength: declaredByteLength(imageMessage),
    };
  } else if (videoMessage) {
    media = {
      messageKey: 'videoMessage',
      kind: 'video',
      rawMedia: videoMessage,
      declaredMimeType: rawMimeBase(videoMessage.mimetype) ?? null,
      sanitizedFilename: null,
      declaredByteLength: declaredByteLength(videoMessage),
    };
  } else if (ptvMessage) {
    media = {
      messageKey: 'ptvMessage',
      kind: 'video',
      rawMedia: ptvMessage,
      declaredMimeType: rawMimeBase(ptvMessage.mimetype) ?? 'video/mp4',
      sanitizedFilename: null,
      declaredByteLength: declaredByteLength(ptvMessage),
    };
  } else if (audioMessage) {
    media = {
      messageKey: 'audioMessage',
      kind: 'audio',
      rawMedia: audioMessage,
      declaredMimeType: rawMimeBase(audioMessage.mimetype) ?? null,
      sanitizedFilename: null,
      declaredByteLength: declaredByteLength(audioMessage),
    };
  } else if (stickerMessage) {
    media = {
      messageKey: 'stickerMessage',
      kind: 'sticker',
      rawMedia: stickerMessage,
      declaredMimeType: rawMimeBase(stickerMessage.mimetype) ?? 'image/webp',
      sanitizedFilename: null,
      declaredByteLength: declaredByteLength(stickerMessage),
    };
  }

  let placeholderMissing: MissingAttachment | undefined;
  if (!media) {
    if (locationMessage) {
      if (!text) text = buildLocationPlaceholder(locationMessage);
      placeholderMissing = {
        kind: 'location',
        declaredMimeType: null,
        filename: null,
        byteLength: null,
        reason: 'MEDIA_UNSUPPORTED_MESSAGE_KIND',
        retryable: false,
      };
    } else if (contactMessage) {
      if (!text) text = buildContactPlaceholder(contactMessage);
      const vcard = typeof contactMessage.vcard === 'string' ? contactMessage.vcard : undefined;
      const displayName = sanitizeFilename(contactMessage.displayName);
      placeholderMissing = {
        kind: 'contact',
        declaredMimeType: 'text/vcard',
        filename: displayName ? `${displayName}.vcf` : null,
        byteLength: vcard ? Buffer.byteLength(vcard, 'utf8') : null,
        reason: 'MEDIA_UNSUPPORTED_MESSAGE_KIND',
        retryable: false,
      };
    } else if (contactsArrayMessage) {
      if (!text) text = buildContactsArrayPlaceholder(contactsArrayMessage);
      placeholderMissing = {
        kind: 'contact',
        declaredMimeType: 'text/vcard',
        filename: null,
        byteLength: null,
        reason: 'MEDIA_UNSUPPORTED_MESSAGE_KIND',
        retryable: false,
      };
    }
  }

  if (!text && !media && !placeholderMissing) {
    const keys = Object.keys(content).filter((k) => content[k] !== undefined && content[k] !== null);
    const allProtocol = keys.length === 0 || keys.every((k) => PROTOCOL_ONLY_KEYS.has(k));
    return { isProtocolOnly: allProtocol || true, content: '' };
  }

  return {
    isProtocolOnly: false,
    content: text,
    ...(media ? { media } : {}),
    ...(placeholderMissing ? { placeholderMissing } : {}),
  };
}
