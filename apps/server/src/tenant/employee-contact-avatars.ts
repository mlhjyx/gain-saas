import { BadGatewayException, ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { z } from 'zod';
import { inspectAttachmentBytes } from '../channels/chat/chat-attachment-policy.js';
import { isRoleOrSharedAddress } from '../outreach/role-address.js';

const MAX_AVATAR_BASE64_LENGTH = 86_000;
const MAX_AVATAR_WEBP_BYTES = Math.floor((MAX_AVATAR_BASE64_LENGTH * 3) / 4);
const RIFF_MAGIC = Buffer.from('RIFF', 'ascii');
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii');
const VALID_WEBP_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X']);
const PRIVACY_NOTICE_MAILBOX_RE = /^aviso[._-]?(?:de[._-]?)?privacidad(?:\+[^@]*)?@/iu;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

export interface RawEmployeeAvatarContact {
  contactId: string;
  contactPointId: string;
  name: string;
  nameDerivedPendingReview: false;
  email: string;
  avatarVersion: string;
}

export interface EmployeeContactAvatarItem {
  qualifiedLeadId: string;
  contactId: string;
  contactPointId: string;
  fullName: string;
  avatarUrl: string;
}

function readHeader(req: Request, name: string): string | undefined {
  if (typeof req.get === 'function') {
    const val = req.get(name);
    return typeof val === 'string' ? val : undefined;
  }
  const raw = req.headers?.[name.toLowerCase()];
  if (typeof raw === 'string') return raw;
  if (Array.isArray(raw)) return raw[0];
  return undefined;
}

export function requireEmployeeAvatarSameOrigin(req: Request): void {
  const deny = (): never => {
    throw new ForbiddenException({
      error: {
        code: 'CONTACT_AVATAR_ORIGIN_FORBIDDEN',
        message: '联系人头像接口仅接受 GainOS 同源请求',
      },
    });
  };

  const site = readHeader(req, 'sec-fetch-site')?.trim().toLowerCase();
  const origin = readHeader(req, 'origin')?.trim();
  const referer = readHeader(req, 'referer')?.trim();
  const host = readHeader(req, 'host')?.trim();
  const protocol = typeof req.protocol === 'string' && req.protocol ? req.protocol : 'http';
  const expectedOrigin = host ? `${protocol}://${host}`.toLowerCase() : null;

  if (site === 'cross-site' || site === 'same-site' || origin?.toLowerCase() === 'null') {
    deny();
  }
  if (origin && site !== 'same-origin' && (!expectedOrigin || origin.toLowerCase() !== expectedOrigin)) {
    deny();
  }
  if (!origin && referer && site !== 'same-origin') {
    if (!expectedOrigin || !URL.canParse(referer)) deny();
    if (new URL(referer).origin.toLowerCase() !== expectedOrigin) deny();
  }
}

export function decodeEmployeeAvatarWebp(rawBase64: string): Buffer {
  const invalidUpstream = (): never => {
    throw new BadGatewayException({
      error: {
        code: 'CONTACT_AVATAR_UPSTREAM_INVALID',
        message: '上游头像数据未通过 WebP 格式校验',
      },
    });
  };

  const trimmed = rawBase64.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_AVATAR_BASE64_LENGTH ||
    trimmed.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed)
  ) {
    invalidUpstream();
  }

  const bytes = Buffer.from(trimmed, 'base64');
  if (
    bytes.length < 20 ||
    bytes.length > MAX_AVATAR_WEBP_BYTES ||
    bytes.toString('base64') !== trimmed
  ) {
    invalidUpstream();
  }

  if (!bytes.subarray(0, 4).equals(RIFF_MAGIC) || !bytes.subarray(8, 12).equals(WEBP_MAGIC)) {
    invalidUpstream();
  }

  const chunkFourCc = bytes.subarray(12, 16).toString('ascii');
  if (!VALID_WEBP_CHUNKS.has(chunkFourCc)) {
    invalidUpstream();
  }

  const riffPayloadSize = bytes.readUInt32LE(4);
  const firstChunkSize = bytes.readUInt32LE(16);
  const paddedFirstChunk = firstChunkSize + (firstChunkSize % 2);
  if (
    riffPayloadSize < 12 ||
    riffPayloadSize + 8 !== bytes.length ||
    20 + paddedFirstChunk > bytes.length
  ) {
    invalidUpstream();
  }

  const inspected = inspectAttachmentBytes(bytes, 'image/webp', 'avatar.webp');
  if (!inspected.ok || inspected.mimeType !== 'image/webp') {
    invalidUpstream();
  }

  return bytes;
}

export function normalizeAvatarPersonalEmail(raw: string): string | null {
  const text = raw.trim().toLowerCase();
  if (!text || text.length > 320 || !z.email().safeParse(text).success) return null;
  if (PRIVACY_NOTICE_MAILBOX_RE.test(text) || isRoleOrSharedAddress(text)) return null;
  return text;
}

export function normalizeComparableAvatarName(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

export function buildEmployeeContactAvatarUrl(
  leadId: string,
  qualifiedLeadId: string,
  contactId: string,
  contactPointId: string,
  avatarVersion: string,
): string {
  return `/api/employees/customers/${leadId}/deliveries/${qualifiedLeadId}/contact-avatars/${contactId}/${contactPointId}/${avatarVersion}`;
}

/**
 * Filter and deduplicate avatar contacts using full pre-restriction rows to detect
 * shared-email or identity/version conflicts ("不认错人，仅返回有图且身份明确去重的行").
 */
export function filterUnambiguousAvatarContacts<T extends RawEmployeeAvatarContact>(
  allRawRows: ReadonlyArray<RawEmployeeAvatarContact>,
  candidateRows: ReadonlyArray<T>,
): T[] {
  const emailClaimants = new Map<string, Set<string>>();
  const contactIdentity = new Map<
    string,
    { normName: string; avatarVersion: string; conflicted: boolean }
  >();

  for (const row of allRawRows) {
    const emailKey = row.email.trim().toLowerCase();
    if (emailKey) {
      let set = emailClaimants.get(emailKey);
      if (!set) {
        set = new Set<string>();
        emailClaimants.set(emailKey, set);
      }
      set.add(row.contactId);
    }

    const fullName = row.name.trim();
    const normName = normalizeComparableAvatarName(fullName);
    const validIds =
      UUID_RE.test(row.contactId) &&
      UUID_RE.test(row.contactPointId) &&
      UUID_RE.test(row.avatarVersion);
    const prior = contactIdentity.get(row.contactId);
    if (!fullName || !normName || !validIds) {
      contactIdentity.set(row.contactId, {
        normName,
        avatarVersion: row.avatarVersion,
        conflicted: true,
      });
    } else if (!prior) {
      contactIdentity.set(row.contactId, {
        normName,
        avatarVersion: row.avatarVersion,
        conflicted: false,
      });
    } else if (prior.conflicted || prior.normName !== normName || prior.avatarVersion !== row.avatarVersion) {
      prior.conflicted = true;
    }
  }

  const seenContactIds = new Set<string>();
  const out: T[] = [];
  for (const row of candidateRows) {
    if (seenContactIds.has(row.contactId)) continue;
    const identity = contactIdentity.get(row.contactId);
    if (!identity || identity.conflicted) continue;
    const fullName = row.name.trim();
    if (!fullName) continue;
    const personalEmail = normalizeAvatarPersonalEmail(row.email);
    if (!personalEmail) continue;
    const claimants = emailClaimants.get(personalEmail);
    if (!claimants || claimants.size !== 1 || !claimants.has(row.contactId)) continue;
    seenContactIds.add(row.contactId);
    out.push(row);
  }
  return out;
}

export function serializeEmployeeContactAvatars(
  leadId: string,
  allRawRows: ReadonlyArray<RawEmployeeAvatarContact>,
  allowedDeliveries: ReadonlyArray<{
    qualifiedLeadId: string;
    contacts: ReadonlyArray<RawEmployeeAvatarContact>;
  }>,
): EmployeeContactAvatarItem[] {
  const tagged = allowedDeliveries.flatMap(({ qualifiedLeadId, contacts }) =>
    contacts.map((contact) => ({ ...contact, qualifiedLeadId })),
  );
  const resolved = filterUnambiguousAvatarContacts(allRawRows, tagged);
  return resolved.map((row) => ({
    qualifiedLeadId: row.qualifiedLeadId,
    contactId: row.contactId,
    contactPointId: row.contactPointId,
    fullName: row.name.trim(),
    avatarUrl: buildEmployeeContactAvatarUrl(
      leadId,
      row.qualifiedLeadId,
      row.contactId,
      row.contactPointId,
      row.avatarVersion,
    ),
  }));
}
