import { createHash } from 'node:crypto';
import { normalizePhoneDigits } from '@gain-saas/shared';
import {
  mediaCategoryForMimeType,
  normalizeChatAttachmentMimeType,
  type ChatAttachmentMediaCategory,
} from './chat-attachment-policy.js';

export const LAST_MESSAGE_PREVIEW_PURPOSE = 'channels:chat:last-message-preview';
export const MANUAL_NOTE_SUMMARY_PURPOSE = 'channels:chat:manual-note-summary';

const WHATSAPP_PN_JID_RE = /^([1-9]\d{6,14})(?::[0-9]+)?@(?:s\.whatsapp\.net|c\.us)$/iu;
const WHATSAPP_LID_JID_RE = /@lid$/iu;

export function extractWhatsappInboundPhoneDigits(
  senderIdentifier: string | null | undefined,
): string | null {
  if (typeof senderIdentifier !== 'string') return null;
  const trimmed = senderIdentifier.trim();
  if (!trimmed || WHATSAPP_LID_JID_RE.test(trimmed)) return null;
  const jid = WHATSAPP_PN_JID_RE.exec(trimmed);
  if (jid) return jid[1]!;
  if (trimmed.includes('@')) return null;
  return normalizePhoneDigits(trimmed);
}

// Avatar attribution requires the two available phone identities to agree.
// Do not change the canonical key used for routing or sending messages.
export function avatarPeerPhone(primary: string | null | undefined, sender: string | null | undefined) {
  const phone = extractWhatsappInboundPhoneDigits(primary);
  const from = extractWhatsappInboundPhoneDigits(sender);
  return phone && from && phone !== from ? null : phone ?? from;
}

export function computePeerRecipientBindingHash(input: {
  workspaceId: string;
  conversationId: string;
  peerCanonicalKey: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([input.workspaceId, input.conversationId, input.peerCanonicalKey.trim().toLowerCase()]))
    .digest('hex');
}

const PN_JID_RE = /^([1-9]\d{6,14})(?::[0-9]+)?@(?:s\.whatsapp\.net|c\.us)$/iu;
const LID_JID_RE = /^([0-9]{5,24})(?::[0-9]+)?@lid$/iu;
const E164_RE = /^\+([1-9]\d{6,14})$/u;
const RAW_DIGITS_RE = /^([1-9]\d{6,14})$/u;

export type PeerAliasEntry = {
  kind: 'pn_jid' | 'lid_jid' | 'phone_fp';
  value: string;
};

export type MissingAttachmentPlaceholder = {
  kind: string;
  declaredMimeType: string | null;
  filename: string | null;
  byteLength: number | null;
  reason: string;
  retryable: boolean;
};

export function normalizePhoneJid(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const pn = PN_JID_RE.exec(trimmed);
  if (pn?.[1]) return `${pn[1]}@s.whatsapp.net`;
  const e164 = E164_RE.exec(trimmed);
  if (e164?.[1]) return `${e164[1]}@s.whatsapp.net`;
  const digits = RAW_DIGITS_RE.exec(trimmed);
  if (digits?.[1]) return `${digits[1]}@s.whatsapp.net`;
  return null;
}

export function normalizeLidJid(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const lid = LID_JID_RE.exec(trimmed);
  if (lid?.[1]) return `${lid[1]}@lid`;
  return null;
}

export function computePhoneFingerprint(workspaceId: string, phoneDigits: string): string {
  return createHash('sha256')
    .update(JSON.stringify([workspaceId, 'wa-phone-fp', phoneDigits]))
    .digest('hex');
}

export function computeStableShortCode(workspaceId: string, canonicalPeerKey: string): string {
  const hex = createHash('sha256')
    .update(JSON.stringify([workspaceId, 'wa-short-code', canonicalPeerKey.trim().toLowerCase()]))
    .digest('hex')
    .slice(0, 6)
    .toUpperCase();
  return `WA-${hex}`;
}

export function maskPeerIdentifier(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const digits = extractWhatsappInboundPhoneDigits(trimmed);
  if (digits) {
    if (digits.length <= 4) return `+${'*'.repeat(digits.length)}`;
    if (digits.length <= 7) return `+${digits.slice(0, 2)}***${digits.slice(-2)}`;
    return `+${digits.slice(0, 2)}***${digits.slice(-4)}`;
  }
  const lid = LID_JID_RE.exec(trimmed);
  if (lid?.[1]) {
    const user = lid[1];
    if (user.length <= 6) return `LID-***${user.slice(-2)}`;
    return `LID-${user.slice(0, 2)}***${user.slice(-4)}`;
  }
  if (trimmed.length <= 6) return `***${trimmed.slice(-2)}`;
  return `${trimmed.slice(0, 2)}***${trimmed.slice(-4)}`;
}

export function canonicalPeerKeyFor(input: {
  peerPhoneJid?: string | null;
  peerLid?: string | null;
  sender?: string | null;
  conversationId?: string;
}): string {
  const pn = normalizePhoneJid(input.peerPhoneJid) ?? normalizePhoneJid(input.sender);
  if (pn) return pn.toLowerCase();
  const lid = normalizeLidJid(input.peerLid) ?? normalizeLidJid(input.sender);
  if (lid) return lid.toLowerCase();
  if (typeof input.sender === 'string' && input.sender.trim()) {
    return input.sender.trim().toLowerCase();
  }
  return `conv:${input.conversationId ?? 'unknown'}`;
}

export function resolveConsistentPeerCanonicalKey(input: {
  primaryPnJid: string | null;
  primaryLidJid: string | null;
  personalSender: string | null;
  resolvedSendAddress: string;
  resolvedRawAddress: string;
  conversationId: string;
}): string {
  const dbPn = normalizePhoneJid(input.primaryPnJid) ?? normalizePhoneJid(input.personalSender);
  if (dbPn) {
    return input.resolvedSendAddress.toLowerCase();
  }
  return canonicalPeerKeyFor({
    peerPhoneJid: null,
    peerLid: input.primaryLidJid ?? input.resolvedRawAddress,
    sender: input.personalSender ?? input.resolvedRawAddress,
    conversationId: input.conversationId,
  });
}

export function derivePeerIdentity(
  workspaceId: string,
  input: {
    sender?: string | null;
    senderAlt?: string | null;
    peerPhoneJid?: string | null;
    peerLid?: string | null;
    conversationId?: string;
  },
): {
  pnJid: string | null;
  lidJid: string | null;
  phoneDigits: string | null;
  phoneFingerprint: string | null;
  canonicalKey: string;
  maskedIdentifier: string | null;
  stableShortCode: string;
  aliases: PeerAliasEntry[];
} {
  const pnJid =
    normalizePhoneJid(input.peerPhoneJid)
    ?? normalizePhoneJid(input.sender)
    ?? normalizePhoneJid(input.senderAlt);
  const lidJid =
    normalizeLidJid(input.peerLid)
    ?? normalizeLidJid(input.sender)
    ?? normalizeLidJid(input.senderAlt);
  const phoneDigits = extractWhatsappInboundPhoneDigits(pnJid ?? input.sender ?? input.senderAlt);
  const phoneFingerprint = phoneDigits ? computePhoneFingerprint(workspaceId, phoneDigits) : null;
  const canonicalKey = canonicalPeerKeyFor({
    peerPhoneJid: pnJid,
    peerLid: lidJid,
    sender: input.sender,
    conversationId: input.conversationId,
  });
  const maskedIdentifier = maskPeerIdentifier(pnJid ?? lidJid ?? input.sender ?? input.senderAlt);
  const stableShortCode = computeStableShortCode(workspaceId, canonicalKey);
  const aliases: PeerAliasEntry[] = [];
  if (pnJid) aliases.push({ kind: 'pn_jid', value: pnJid.toLowerCase() });
  if (lidJid) aliases.push({ kind: 'lid_jid', value: lidJid.toLowerCase() });
  if (phoneFingerprint) aliases.push({ kind: 'phone_fp', value: phoneFingerprint });
  return {
    pnJid,
    lidJid,
    phoneDigits,
    phoneFingerprint,
    canonicalKey,
    maskedIdentifier,
    stableShortCode,
    aliases,
  };
}

export function buildLastMessagePreview(input: {
  content: string;
  attachments?: ReadonlyArray<{ mediaCategory?: string | null; mimeType?: string | null }>;
  missingAttachments?: ReadonlyArray<{ kind: string }>;
}): { preview: string | null; mediaKind: string | null } {
  const firstAtt = input.attachments?.[0];
  const firstMissing = input.missingAttachments?.[0];
  let mediaKind: string | null = null;
  if (firstAtt) {
    if (firstAtt.mediaCategory) {
      mediaKind = firstAtt.mediaCategory;
    } else if (firstAtt.mimeType) {
      mediaKind = mediaCategoryForMimeType(firstAtt.mimeType);
    } else {
      mediaKind = 'document';
    }
  } else if (firstMissing?.kind) {
    mediaKind = firstMissing.kind;
  }

  const trimmed = input.content.replace(/\s+/g, ' ').trim();
  if (trimmed) {
    const preview = [...trimmed].length > 140 ? [...trimmed].slice(0, 140).join('') + '…' : trimmed;
    return { preview, mediaKind };
  }

  if (firstAtt) {
    const label = mediaKindLabel(mediaKind);
    return { preview: `[${label}]`, mediaKind };
  }
  if (firstMissing) {
    if (firstMissing.kind === 'location') return { preview: '[位置]', mediaKind };
    if (firstMissing.kind === 'contact') return { preview: '[名片]', mediaKind };
    return { preview: `[${mediaKindLabel(firstMissing.kind)}（未下载）]`, mediaKind };
  }
  return { preview: null, mediaKind };
}

export function buildMissingPlaceholderChatwootText(
  missing: ReadonlyArray<MissingAttachmentPlaceholder>,
): string {
  const first = missing[0];
  if (!first) return '[媒体消息]';
  if (first.kind === 'location') return '[位置]';
  if (first.kind === 'contact') return '[名片]';
  return `[${mediaKindLabel(first.kind)}未能下载]`;
}

export function mediaKindLabel(kind: string | null | undefined): string {
  switch (kind) {
    case 'image':
      return '图片';
    case 'audio':
      return '语音';
    case 'video':
      return '视频';
    case 'sticker':
      return '贴纸';
    case 'location':
      return '位置';
    case 'contact':
      return '名片';
    case 'document':
      return '文件';
    default:
      return '附件';
  }
}

export function normalizeMissingAttachmentPlaceholders(raw: unknown): MissingAttachmentPlaceholder[] {
  if (!Array.isArray(raw)) return [];
  const result: MissingAttachmentPlaceholder[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const kind = typeof rec.kind === 'string' && rec.kind.trim() ? rec.kind.trim().slice(0, 32) : 'unknown';
    const reason = typeof rec.reason === 'string' && rec.reason.trim()
      ? rec.reason.trim().slice(0, 64)
      : 'MEDIA_DOWNLOAD_FAILED';
    const declaredMimeType = typeof rec.declaredMimeType === 'string' && rec.declaredMimeType.trim()
      ? rec.declaredMimeType.trim().slice(0, 120)
      : null;
    const filename = typeof rec.filename === 'string' && rec.filename.trim()
      ? rec.filename.trim().slice(0, 160)
      : null;
    const byteLength = typeof rec.byteLength === 'number' && Number.isSafeInteger(rec.byteLength) && rec.byteLength >= 0
      ? rec.byteLength
      : null;
    const retryable = rec.retryable === true;
    result.push({ kind, declaredMimeType, filename, byteLength, reason, retryable });
  }
  return result;
}

export function resolveAttachmentMimeAndCategory(input: {
  detectedMimeType?: string | null;
  legacyMimeType?: string | null;
  mediaCategory?: string | null;
}): { mimeType: string; mediaCategory: ChatAttachmentMediaCategory | 'unknown' } {
  const detected = normalizeChatAttachmentMimeType(input.detectedMimeType);
  if (detected) {
    return {
      mimeType: detected,
      mediaCategory: normalizeCategory(input.mediaCategory) ?? mediaCategoryForMimeType(detected),
    };
  }
  const legacyNorm = normalizeChatAttachmentMimeType(input.legacyMimeType);
  if (legacyNorm) {
    return {
      mimeType: legacyNorm,
      mediaCategory: normalizeCategory(input.mediaCategory) ?? mediaCategoryForMimeType(legacyNorm),
    };
  }
  const rawLegacy = typeof input.legacyMimeType === 'string' ? input.legacyMimeType.trim().toLowerCase() : '';
  if (rawLegacy.includes('/')) {
    return {
      mimeType: rawLegacy,
      mediaCategory: normalizeCategory(input.mediaCategory) ?? mediaCategoryForMimeType(rawLegacy),
    };
  }
  const category = normalizeCategory(input.mediaCategory)
    ?? (rawLegacy === 'image' ? 'image'
      : rawLegacy === 'audio' ? 'audio'
        : rawLegacy === 'video' ? 'video'
          : rawLegacy === 'file' ? 'document' : 'unknown');
  return {
    mimeType: 'application/octet-stream',
    mediaCategory: category,
  };
}

function normalizeCategory(raw: string | null | undefined): ChatAttachmentMediaCategory | null {
  if (raw === 'image' || raw === 'audio' || raw === 'video' || raw === 'document') return raw;
  return null;
}

export function maskMemberDisplayName(email: string | null | undefined): string {
  if (!email || typeof email !== 'string') return '空间成员';
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0) return '空间成员';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  if (local.length <= 2) {
    return `${local[0] ?? '*'}***@${domain}`;
  }
  if (local.length <= 4) {
    return `${local.slice(0, 2)}***@${domain}`;
  }
  return `${local.slice(0, 2)}***${local.slice(-1)}@${domain}`;
}
