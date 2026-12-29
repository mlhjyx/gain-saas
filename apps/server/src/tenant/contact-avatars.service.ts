import {
  BadGatewayException,
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  UnauthorizedException,
} from '@nestjs/common';
import { normalizePhoneDigits } from '@gain-saas/shared';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { z } from 'zod';
import { EngineHttp } from '../bff/engine-http.js';
import { requireChannelSameOrigin } from '../channels/channel-origin.js';
import { inspectAttachmentBytes } from '../channels/chat/chat-attachment-policy.js';
import {
  canonicalPeerKeyFor,
  computePeerRecipientBindingHash,
  avatarPeerPhone,
} from '../channels/chat/chat-peer-identity.js';
import { ChannelDatabase } from '../channels/persistence/channel-database.js';
import type { AppConfig } from '../config/configuration.js';
import {
  ADDRESS_PURPOSE,
  PENDING_CONTENT_PURPOSE,
  THREAD_META_PURPOSE,
} from '../followup/followup-pii.constants.js';
import { mailboxReadScope, type MailboxContentScope } from '../outreach/mailbox-content.js';
import { hasClassifiedMailboxes } from '../outreach/mailbox-ownership.js';
import { OUTREACH_PII_PURPOSE } from '../outreach/outreach-pii.constants.js';
import { isRoleOrSharedAddress } from '../outreach/role-address.js';
import { AuditService } from '../shared/audit.service.js';
import { APP_CONFIG } from '../shared/config.module.js';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { requireLoginWorkspace } from './employment.js';
import type { TenantRequestContext } from './tenant.guard.js';

export interface ContactAvatarView {
  contactId: string;
  fullName: string;
  avatarUrl: string | null;
}

export const CONTACT_AVATAR_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;

export const CONTACT_AVATAR_URL_RE =
  /^\/api\/contact-avatars\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu;

const MAX_AVATAR_BASE64_LENGTH = 86_000;
const MAX_AVATAR_WEBP_BYTES = Math.floor((MAX_AVATAR_BASE64_LENGTH * 3) / 4);
const COMPANY_LOOKUP_CONCURRENCY = 8;
const COMPANY_LOOKUP_BUDGET_MS = 1_500;
export const INBOUND_THREAD_AVATAR_MESSAGE_CAP = 50;

const RIFF_MAGIC = Buffer.from('RIFF', 'ascii');
const WEBP_MAGIC = Buffer.from('WEBP', 'ascii');
const VALID_WEBP_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X']);

const UNUSABLE_POINT_STATES = new Set([
  'INVALID',
  'BLOCKED',
  'SUPPRESSED',
  'REJECTED',
  'FAILED',
  'BOUNCED',
  'INACTIVE',
  'DELETED',
]);

const PRIVACY_NOTICE_MAILBOX_RE = /^aviso[._-]?(?:de[._-]?)?privacidad(?:\+[^@]*)?@/iu;

const avatarReadEnvelopeSchema = z.object({
  data: z.object({
    contentBase64: z.string().min(16).max(MAX_AVATAR_BASE64_LENGTH),
    contactId: z.uuid().optional(),
    version: z.uuid().optional(),
    workspaceId: z.uuid().optional(),
    mimeType: z.string().optional(),
    contentType: z.string().optional(),
  }),
});

const avatarRejectEnvelopeSchema = z.object({
  data: z.object({
    changed: z.boolean(),
  }),
});

const emptyObjectBodySchema = z.strictObject({});

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function recordRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.map(asRecord).filter((row): row is Record<string, unknown> => row !== null);
}

function safeTrim(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeEmail(raw: unknown): string | null {
  const text = safeTrim(raw).toLowerCase();
  if (!text || text.length > 320 || !z.email().safeParse(text).success) return null;
  return text;
}

const inboundSenderSubjects = {
  where: { subjectKind: 'address', role: 'sender' },
  select: { subjectId: true },
} as const;

// Ingestion can retain the outbound address when From is absent. Only the
// inbound message subjects come from From itself, including key rotations.
function matchesInboundSender(
  crypto: PiiCryptoService | undefined,
  workspaceId: string,
  email: string,
  subjects: ReadonlyArray<{ subjectId: string }> | undefined,
): boolean {
  if (!crypto || !subjects?.length) return false;
  try {
    const keys = computeAllPiiBlindIndexes(crypto.requireKeyring(), workspaceId, email, ADDRESS_PURPOSE);
    return subjects.every(({ subjectId }) => keys.includes(subjectId));
  } catch {
    return false;
  }
}

function isSharedOrRoleEmail(email: string): boolean {
  return PRIVACY_NOTICE_MAILBOX_RE.test(email) || isRoleOrSharedAddress(email);
}

function isCurrentAffiliation(raw: unknown): boolean {
  const status = safeTrim(raw).toUpperCase();
  return !status || status === 'CURRENT';
}

function extractAllPhoneDigits(row: Record<string, unknown>): string[] {
  const out = new Set<string>();
  for (const candidate of [
    row.outreachPhoneE164,
    row.outreach_phone_e164,
    row.copyValue,
    row.copy_value,
    row.value,
  ]) {
    const digits = normalizePhoneDigits(safeTrim(candidate) || undefined);
    if (digits) out.add(digits);
  }
  return [...out];
}

function addSetEntry(map: Map<string, Set<string>>, key: string, value: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set<string>();
    map.set(key, set);
  }
  set.add(value);
}

function isPointDisqualified(row: Record<string, unknown>, kind: 'email' | 'phone'): boolean {
  if (asRecord(row.suppression)?.suppressed === true) return true;
  if (Boolean(safeTrim(row.review))) return true;
  if (row.subjectVerified === false || row.subject_verified === false) return true;
  if (!isCurrentAffiliation(row.affiliationStatus ?? row.affiliation_status)) return true;
  if (safeTrim(row.outreachMode ?? row.outreach_mode).toUpperCase() === 'BLOCKED') return true;

  const status = safeTrim(row.status).toUpperCase();
  const verState = safeTrim(row.verificationState ?? row.verification_state).toUpperCase();
  if (UNUSABLE_POINT_STATES.has(status) || UNUSABLE_POINT_STATES.has(verState)) return true;

  const pageLocation = safeTrim(row.pageLocation ?? row.page_location).toLowerCase();
  if (
    pageLocation === 'image_ocr' &&
    (verState && verState !== 'UNKNOWN' ? verState : status) !== 'VALID'
  ) {
    return true;
  }

  const sourceType = safeTrim(row.sourceType ?? row.source_type).toLowerCase();
  const acquisitionMethod = safeTrim(row.acquisitionMethod ?? row.acquisition_method).toLowerCase();
  const verificationMethod = safeTrim(row.verificationMethod ?? row.verification_method).toLowerCase();
  const isPatternGuess =
    sourceType === 'pattern_guess' ||
    acquisitionMethod === 'pattern_guess' ||
    verificationMethod === 'pattern_guess';
  if (isPatternGuess && (status !== 'VALID' || (verState !== '' && verState !== 'VALID'))) {
    return true;
  }

  if (row.alsoCompanyHotline === true || row.also_company_hotline === true) return true;
  const scope = safeTrim(row.scope).toUpperCase();
  if (scope === 'COMPANY') return true;
  const pubCat = safeTrim(row.publishedCategory ?? row.published_category).toUpperCase();
  if (pubCat === 'COMPANY_HOTLINE' || pubCat === 'UNVERIFIED') return true;

  if (kind === 'email') {
    const emailType = safeTrim(row.emailType ?? row.email_type).toLowerCase();
    if (emailType === 'generic' || emailType === 'role' || emailType === 'shared' || emailType === 'company') {
      return true;
    }
  } else if (Boolean(safeTrim(row.phoneExt ?? row.phone_ext))) {
    return true;
  }

  return false;
}

export function normalizeContactAvatarUuid(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return CONTACT_AVATAR_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

export function normalizeContactAvatarUrl(raw: unknown, expectedContactId: string): string | null {
  const expected = normalizeContactAvatarUuid(expectedContactId);
  if (!expected || typeof raw !== 'string') return null;
  const match = CONTACT_AVATAR_URL_RE.exec(raw.trim());
  if (!match) return null;
  const contactId = match[1]!.toLowerCase();
  const version = match[2]!.toLowerCase();
  if (contactId !== expected) return null;
  return `/api/contact-avatars/${contactId}/${version}`;
}

export function requireContactAvatarSameOrigin(req: Request, mode: 'read' | 'mutate'): void {
  const deny = (): never => {
    throw new ForbiddenException({
      error: {
        code: 'CONTACT_AVATAR_ORIGIN_FORBIDDEN',
        message: '联系人头像接口仅接受 GainOS 同源请求',
      },
    });
  };

  try {
    requireChannelSameOrigin(req, '联系人头像操作');
  } catch {
    deny();
  }

  const site = req.get('sec-fetch-site')?.trim().toLowerCase();
  const origin = req.get('origin')?.trim();
  const referer = req.get('referer')?.trim();
  const host = req.get('host')?.trim();
  const expectedOrigin = host ? `${req.protocol}://${host}`.toLowerCase() : null;

  if (origin && site !== 'same-origin' && (!expectedOrigin || origin.toLowerCase() !== expectedOrigin)) {
    deny();
  }
  if (!origin && referer && site !== 'same-origin') {
    if (!expectedOrigin || !URL.canParse(referer)) deny();
    if (new URL(referer).origin.toLowerCase() !== expectedOrigin) deny();
  }

  if (mode === 'mutate') {
    const fetchMode = req.get('sec-fetch-mode')?.trim().toLowerCase();
    if (site === 'none' || fetchMode === 'navigate' || fetchMode === 'nested-navigate') {
      deny();
    }
    const rawContentType = req.get('content-type');
    const baseContentType = rawContentType?.split(';', 1)[0]?.trim().toLowerCase();
    if (baseContentType && baseContentType !== 'application/json') {
      deny();
    }
  }
}

export function decodeVerifiedWebpThumbnail(rawBase64: string): Buffer {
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

  if (
    !bytes.subarray(0, 4).equals(RIFF_MAGIC) ||
    !bytes.subarray(8, 12).equals(WEBP_MAGIC)
  ) {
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

interface TrustedContactEntry {
  view: ContactAvatarView;
  usablePointIds: Set<string>;
  usableEmailByPointId: Map<string, string>;
  personalEmails: Set<string>;
  personalPhones: Set<string>;
}

class CompanyAvatarDirectory {
  readonly companyName: string | null = null;
  private readonly byContactId = new Map<string, TrustedContactEntry>();
  private readonly byEmail = new Map<string, ContactAvatarView>();
  private readonly byPhone = new Map<string, ContactAvatarView>();
  private readonly companyEmails = new Set<string>();
  private readonly companyPhones = new Set<string>();

  constructor(companyId: string, rawPayload: unknown) {
    const data = asRecord(asRecord(rawPayload)?.data);
    const company = asRecord(data?.company);
    if (!data || !company) return;
    if (normalizeContactAvatarUuid(company.id) !== companyId) return;
    if (safeTrim(company.status).toUpperCase() === 'SUPPRESSED') return;
    this.companyName = safeTrim(company.name) || null;

    const emailClaimants = new Map<string, Set<string>>();
    const phoneClaimants = new Map<string, Set<string>>();
    const disqualifiedEmailsByContact = new Map<string, Set<string>>();
    const disqualifiedPhonesByContact = new Map<string, Set<string>>();

    for (const ch of recordRows(data.contactChannels)) {
      const channel = safeTrim(ch.channel).toLowerCase();
      if (channel === 'email') {
        const email = normalizeEmail(ch.value);
        if (email && safeTrim(ch.email_type ?? ch.emailType).toLowerCase() !== 'personal') {
          this.companyEmails.add(email);
        }
      } else if (channel === 'phone' || channel === 'whatsapp') {
        for (const digits of extractAllPhoneDigits(ch)) {
          this.companyPhones.add(digits);
        }
      }
    }

    for (const pt of recordRows(data.contactPoints)) {
      const kind = safeTrim(pt.kind).toLowerCase();
      if (kind === 'email') {
        const email = normalizeEmail(pt.value);
        if (email) this.companyEmails.add(email);
      } else if (kind === 'phone' || kind === 'whatsapp') {
        for (const digits of extractAllPhoneDigits(pt)) {
          this.companyPhones.add(digits);
        }
      }
    }

    const publishedNumbers = recordRows(data.publishedNumbers);
    for (const num of publishedNumbers) {
      const assignedContactId = normalizeContactAvatarUuid(num.contactId);
      const isCompanyHotline =
        !assignedContactId ||
        num.alsoCompanyHotline === true ||
        num.also_company_hotline === true ||
        safeTrim(num.scope).toUpperCase() === 'COMPANY' ||
        safeTrim(num.publishedCategory ?? num.published_category).toUpperCase() === 'COMPANY_HOTLINE';
      const disqualified = isPointDisqualified(num, 'phone');
      for (const digits of extractAllPhoneDigits(num)) {
        if (isCompanyHotline) {
          this.companyPhones.add(digits);
        }
        if (assignedContactId) {
          addSetEntry(phoneClaimants, digits, assignedContactId);
          if (disqualified) {
            addSetEntry(disqualifiedPhonesByContact, assignedContactId, digits);
          }
        }
      }
    }

    for (const um of recordRows(data.unifiedContactMethods)) {
      const assignedContactId = normalizeContactAvatarUuid(um.contactId);
      const channel = safeTrim(um.channel).toLowerCase();
      const isCompanyScope =
        !assignedContactId ||
        um.alsoCompanyHotline === true ||
        um.also_company_hotline === true ||
        safeTrim(um.scope).toUpperCase() === 'COMPANY' ||
        safeTrim(um.publishedCategory ?? um.published_category).toUpperCase() === 'COMPANY_HOTLINE';
      if (channel === 'email') {
        const email = normalizeEmail(um.value);
        if (!email) continue;
        if (isCompanyScope || isSharedOrRoleEmail(email)) {
          this.companyEmails.add(email);
        }
        if (assignedContactId) {
          addSetEntry(emailClaimants, email, assignedContactId);
          if (isPointDisqualified(um, 'email')) {
            addSetEntry(disqualifiedEmailsByContact, assignedContactId, email);
          }
        }
      } else if (channel === 'phone' || channel === 'whatsapp') {
        const disqualified = isPointDisqualified(um, 'phone');
        for (const digits of extractAllPhoneDigits(um)) {
          if (isCompanyScope) {
            this.companyPhones.add(digits);
          }
          if (assignedContactId) {
            addSetEntry(phoneClaimants, digits, assignedContactId);
            if (disqualified) {
              addSetEntry(disqualifiedPhonesByContact, assignedContactId, digits);
            }
          }
        }
      }
    }

    // Pass 1 over ALL contacts (including pending-name, former, invalid, or suppressed)
    // so shared emails/phones with an ineligible contact B are never falsely attributed to A.
    const rawContacts = recordRows(company.contacts);
    rawContacts.forEach((rawContact, index) => {
      const validContactId = normalizeContactAvatarUuid(rawContact.id);
      const claimantKey = validContactId ?? `__anon_contact_${index}`;
      for (const pt of recordRows(rawContact.contactPoints)) {
        const pointOwnerKey =
          pt.contactId != null
            ? (normalizeContactAvatarUuid(pt.contactId) ?? `__foreign_point_${index}`)
            : claimantKey;
        const type = safeTrim(pt.type).toLowerCase();
        if (type === 'email') {
          const email = normalizeEmail(pt.value);
          if (!email) continue;
          addSetEntry(emailClaimants, email, pointOwnerKey);
          const emailType = safeTrim(pt.emailType ?? pt.email_type).toLowerCase();
          if (
            isSharedOrRoleEmail(email) ||
            emailType === 'generic' ||
            emailType === 'role' ||
            emailType === 'shared' ||
            emailType === 'company' ||
            pt.alsoCompanyHotline === true ||
            pt.also_company_hotline === true
          ) {
            this.companyEmails.add(email);
          }
          if (validContactId && pointOwnerKey === validContactId && isPointDisqualified(pt, 'email')) {
            addSetEntry(disqualifiedEmailsByContact, validContactId, email);
          }
        } else if (type === 'phone' || type === 'whatsapp') {
          const isHotline =
            pt.alsoCompanyHotline === true ||
            pt.also_company_hotline === true ||
            safeTrim(pt.scope).toUpperCase() === 'COMPANY' ||
            safeTrim(pt.publishedCategory ?? pt.published_category).toUpperCase() === 'COMPANY_HOTLINE';
          const disqualified = isPointDisqualified(pt, 'phone');
          for (const digits of extractAllPhoneDigits(pt)) {
            addSetEntry(phoneClaimants, digits, pointOwnerKey);
            if (isHotline) {
              this.companyPhones.add(digits);
            }
            if (validContactId && pointOwnerKey === validContactId && disqualified) {
              addSetEntry(disqualifiedPhonesByContact, validContactId, digits);
            }
          }
        }
      }
    });

    // Pass 2: index only trusted current contacts and strictly usable unique personal points.
    for (const rawContact of rawContacts) {
      const contactId = normalizeContactAvatarUuid(rawContact.id);
      if (!contactId) continue;
      if (rawContact.companyId != null && normalizeContactAvatarUuid(rawContact.companyId) !== companyId) continue;
      if (asRecord(rawContact.suppression)?.suppressed === true) continue;
      if (UNUSABLE_POINT_STATES.has(safeTrim(rawContact.status).toUpperCase())) continue;
      if (!isCurrentAffiliation(rawContact.affiliationStatus ?? rawContact.affiliation_status)) continue;
      if (rawContact.nameDerivedPendingReview === true) continue;

      const fullName = safeTrim(rawContact.fullName);
      if (!fullName) continue;

      const view: ContactAvatarView = {
        contactId,
        fullName,
        avatarUrl: normalizeContactAvatarUrl(rawContact.avatarUrl, contactId),
      };

      const entry: TrustedContactEntry = {
        view,
        usablePointIds: new Set<string>(),
        usableEmailByPointId: new Map<string, string>(),
        personalEmails: new Set<string>(),
        personalPhones: new Set<string>(),
      };

      for (const pt of recordRows(rawContact.contactPoints)) {
        if (pt.contactId != null && normalizeContactAvatarUuid(pt.contactId) !== contactId) continue;
        const pointId = normalizeContactAvatarUuid(pt.id);
        const type = safeTrim(pt.type).toLowerCase();

        if (type === 'email') {
          if (isPointDisqualified(pt, 'email')) continue;
          const email = normalizeEmail(pt.value);
          if (!email || isSharedOrRoleEmail(email) || this.companyEmails.has(email)) continue;
          if (disqualifiedEmailsByContact.get(contactId)?.has(email)) continue;
          const claimants = emailClaimants.get(email);
          if (!claimants || claimants.size !== 1 || !claimants.has(contactId)) continue;

          entry.personalEmails.add(email);
          this.byEmail.set(email, view);
          if (pointId) {
            entry.usablePointIds.add(pointId);
            entry.usableEmailByPointId.set(pointId, email);
          }
        } else if (type === 'phone' || type === 'whatsapp') {
          if (isPointDisqualified(pt, 'phone')) continue;
          let registeredAny = false;
          for (const digits of extractAllPhoneDigits(pt)) {
            if (this.companyPhones.has(digits)) continue;
            if (disqualifiedPhonesByContact.get(contactId)?.has(digits)) continue;
            const claimants = phoneClaimants.get(digits);
            if (!claimants || claimants.size !== 1 || !claimants.has(contactId)) continue;

            entry.personalPhones.add(digits);
            this.byPhone.set(digits, view);
            registeredAny = true;
          }
          if (registeredAny && pointId) {
            entry.usablePointIds.add(pointId);
          }
        }
      }

      this.byContactId.set(contactId, entry);
    }

    for (const num of publishedNumbers) {
      const contactId = normalizeContactAvatarUuid(num.contactId);
      if (!contactId) continue;
      const entry = this.byContactId.get(contactId);
      if (!entry) continue;
      if (num.companyId != null && normalizeContactAvatarUuid(num.companyId) !== companyId) continue;
      if (isPointDisqualified(num, 'phone')) continue;

      for (const digits of extractAllPhoneDigits(num)) {
        if (this.companyPhones.has(digits)) continue;
        if (disqualifiedPhonesByContact.get(contactId)?.has(digits)) continue;
        const claimants = phoneClaimants.get(digits);
        if (!claimants || claimants.size !== 1 || !claimants.has(contactId)) continue;
        entry.personalPhones.add(digits);
        this.byPhone.set(digits, entry.view);
      }
    }
  }

  matchContactPoint(
    rawContactId: string | null | undefined,
    options?: { contactPointId?: string | null; email?: string | null },
  ): ContactAvatarView | null {
    const contactId = normalizeContactAvatarUuid(rawContactId);
    if (!contactId) return null;
    const entry = this.byContactId.get(contactId);
    if (!entry) return null;

    const hasPointArg =
      options?.contactPointId !== undefined &&
      options.contactPointId !== null &&
      safeTrim(options.contactPointId) !== '';
    const hasEmailArg = options?.email !== undefined;

    if (!hasPointArg && (!hasEmailArg || options?.email === null)) {
      return null;
    }

    let pointId: string | null = null;
    if (hasPointArg) {
      pointId = normalizeContactAvatarUuid(options!.contactPointId);
      if (!pointId || !entry.usablePointIds.has(pointId)) return null;
    }

    if (hasEmailArg) {
      const email = normalizeEmail(options!.email);
      if (!email || !entry.personalEmails.has(email)) return null;
      if (pointId && entry.usableEmailByPointId.get(pointId) !== email) return null;
    }

    return entry.view;
  }

  matchUniqueEmail(rawEmail: string | null | undefined): ContactAvatarView | null {
    const email = normalizeEmail(rawEmail);
    if (!email || isSharedOrRoleEmail(email) || this.companyEmails.has(email)) return null;
    return this.byEmail.get(email) ?? null;
  }

  matchUniquePhone(rawDigits: string | null | undefined): ContactAvatarView | null {
    const digits = normalizePhoneDigits(rawDigits ?? undefined);
    if (!digits || this.companyPhones.has(digits)) return null;
    return this.byPhone.get(digits) ?? null;
  }
}

function normalizeComparableName(name: string): string {
  return name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
}

const ALLOWED_INBOUND_MATCHED_BY = new Set(['initial', 'header_chain', 'sender_subject']);

function decryptJsonRecord(
  crypto: PiiCryptoService | undefined,
  workspaceId: string,
  ciphertext: string | null | undefined,
  purpose: string,
): { ok: true; value: Record<string, unknown> | null } | { ok: false } {
  const trimmed = safeTrim(ciphertext);
  if (!trimmed) return { ok: true, value: null };
  if (typeof crypto?.decryptSecret !== 'function') return { ok: false };
  try {
    const parsed = JSON.parse(crypto.decryptSecret(workspaceId, trimmed, purpose));
    const rec = asRecord(parsed);
    return rec ? { ok: true, value: rec } : { ok: false };
  } catch {
    return { ok: false };
  }
}

function inspectPendingInboundMailPayloads(input: {
  originKind?: string | null;
  isSharedSender?: boolean;
  headerRefMismatch?: boolean;
  workspaceSuppressed?: boolean;
  hasSenderMismatch?: boolean;
  exceededMessageCap?: boolean;
  messageCount?: number;
  meta?: Record<string, unknown> | null;
  messagePayloads?: ReadonlyArray<Record<string, unknown> | null>;
  fallbackSenderEmail?: string | null;
  fallbackRelayEmail?: string | null;
  fallbackDistinctSenders?: ReadonlyArray<string | null | undefined>;
}): { ok: true; senderEmail: string } | { ok: false } {
  if (
    input.isSharedSender ||
    input.headerRefMismatch ||
    input.workspaceSuppressed ||
    input.hasSenderMismatch ||
    input.exceededMessageCap
  ) {
    return { ok: false };
  }
  if (
    typeof input.messageCount === 'number' &&
    (!Number.isFinite(input.messageCount) ||
      input.messageCount < 1 ||
      input.messageCount > INBOUND_THREAD_AVATAR_MESSAGE_CAP)
  ) {
    return { ok: false };
  }
  const origin = safeTrim(input.originKind);
  if (origin === 'unmatched_bounce' || origin === 'unmatched_complaint') {
    return { ok: false };
  }
  if (input.meta?.headerRefMismatch === true) {
    return { ok: false };
  }

  const distinctSenders = new Set<string>();
  const relayEmails = new Set<string>();

  if (typeof input.meta?.senderEmail === 'string' && input.meta.senderEmail.trim()) {
    const metaSender = normalizeEmail(input.meta.senderEmail);
    if (!metaSender || isSharedOrRoleEmail(metaSender)) return { ok: false };
    distinctSenders.add(metaSender);
  }
  if (typeof input.meta?.relayFromEmail === 'string' && input.meta.relayFromEmail.trim()) {
    const metaRelay = normalizeEmail(input.meta.relayFromEmail);
    if (!metaRelay) return { ok: false };
    relayEmails.add(metaRelay);
  }

  if (input.messagePayloads !== undefined) {
    if (
      input.messagePayloads.length === 0 ||
      input.messagePayloads.length > INBOUND_THREAD_AVATAR_MESSAGE_CAP
    ) {
      return { ok: false };
    }
    for (const payload of input.messagePayloads) {
      if (!payload) return { ok: false };
      if (payload.workspaceSuppressed === true || payload.headerRefMismatch === true) {
        return { ok: false };
      }
      const matchedBy = safeTrim(payload.matchedBy);
      if (matchedBy && !ALLOWED_INBOUND_MATCHED_BY.has(matchedBy)) {
        return { ok: false };
      }
      const kind = safeTrim(payload.kind).toUpperCase();
      if (kind === 'BOUNCE' || kind === 'COMPLAINT') {
        return { ok: false };
      }
      const fromList = Array.isArray(payload.from)
        ? payload.from.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : [];
      if (fromList.length !== 1) return { ok: false };
      const msgSender = normalizeEmail(fromList[0]);
      if (!msgSender || isSharedOrRoleEmail(msgSender)) return { ok: false };
      distinctSenders.add(msgSender);

      if (typeof payload.relayFrom === 'string' && payload.relayFrom.trim()) {
        const msgRelay = normalizeEmail(payload.relayFrom);
        if (!msgRelay) return { ok: false };
        relayEmails.add(msgRelay);
      }
    }
  } else {
    const sender = normalizeEmail(input.fallbackSenderEmail);
    if (!sender || isSharedOrRoleEmail(sender)) return { ok: false };
    distinctSenders.add(sender);

    if (typeof input.fallbackRelayEmail === 'string' && input.fallbackRelayEmail.trim()) {
      const relay = normalizeEmail(input.fallbackRelayEmail);
      if (!relay) return { ok: false };
      relayEmails.add(relay);
    }
    if (input.fallbackDistinctSenders) {
      for (const raw of input.fallbackDistinctSenders) {
        if (typeof raw === 'string' && raw.trim()) {
          const norm = normalizeEmail(raw);
          if (!norm) return { ok: false };
          distinctSenders.add(norm);
        }
      }
    }
  }

  if (distinctSenders.size !== 1) return { ok: false };
  const senderEmail = [...distinctSenders][0]!;
  for (const relay of relayEmails) {
    if (relay !== senderEmail) return { ok: false };
  }
  return { ok: true, senderEmail };
}

interface SharedWhatsappConversationContext {
  conversationId: string;
  phoneDigits: string | null;
  recipientBindingHash: string | null;
  companyIds: Set<string>;
  knownCompanyNames: Set<string>;
  manualBuyerNames: Set<string>;
  manualCompanyNames: Set<string>;
  hasConflict: boolean;
}

function evaluateSharedWhatsappConversation(
  ctx: {
    phoneDigits: string | null;
    companyIds: Iterable<string | null | undefined>;
    knownCompanyNames?: Iterable<string | null | undefined>;
    manualBuyerNames?: Iterable<string | null | undefined>;
    manualCompanyNames?: Iterable<string | null | undefined>;
    hasConflict?: boolean;
  },
  directories: ReadonlyMap<string, CompanyAvatarDirectory>,
): ContactAvatarView | null {
  if (ctx.hasConflict) return null;
  const phoneDigits = normalizePhoneDigits(ctx.phoneDigits ?? undefined);
  if (!phoneDigits) return null;

  const uniqueCompanies = new Set<string>();
  for (const rawCid of ctx.companyIds) {
    const cid = normalizeContactAvatarUuid(rawCid);
    if (cid) uniqueCompanies.add(cid);
  }
  if (uniqueCompanies.size !== 1) return null;
  const companyId = [...uniqueCompanies][0]!;

  const manualBuyerMap = new Map<string, string>();
  for (const rawName of ctx.manualBuyerNames ?? []) {
    const trimmed = safeTrim(rawName);
    if (trimmed) manualBuyerMap.set(normalizeComparableName(trimmed), trimmed);
  }
  if (manualBuyerMap.size > 1) return null;

  const manualCompanyMap = new Map<string, string>();
  for (const rawCompany of ctx.manualCompanyNames ?? []) {
    const trimmed = safeTrim(rawCompany);
    if (trimmed) manualCompanyMap.set(normalizeComparableName(trimmed), trimmed);
  }
  if (manualCompanyMap.size > 1) return null;

  const dir = directories.get(companyId);
  if (!dir) return null;

  if (manualCompanyMap.size === 1) {
    const expectedCompanyNorm = [...manualCompanyMap.keys()][0]!;
    if (dir.companyName && normalizeComparableName(dir.companyName) !== expectedCompanyNorm) {
      return null;
    }
    for (const rawKnown of ctx.knownCompanyNames ?? []) {
      const known = safeTrim(rawKnown);
      if (known && normalizeComparableName(known) !== expectedCompanyNorm) {
        return null;
      }
    }
  }

  const matched = dir.matchUniquePhone(phoneDigits);
  if (!matched) return null;

  if (manualBuyerMap.size === 1) {
    const expectedBuyerNorm = [...manualBuyerMap.keys()][0]!;
    if (normalizeComparableName(matched.fullName) !== expectedBuyerNorm) {
      return null;
    }
  }

  return matched;
}

function resolveStrongPersonBinding(input: {
  buyerCompanyId: string;
  touchContactId: string | null;
  touchContactPointId: string | null;
  draftContactRef?: string | null;
  replyContactRef?: string | null;
}): { kind: 'conflict' } | { kind: 'person'; contactId: string; contactPointId: string | null } | { kind: 'company' } {
  const personIds = new Set<string>();
  if (input.touchContactId) personIds.add(input.touchContactId);
  for (const rawRef of [input.draftContactRef, input.replyContactRef]) {
    const uuid = normalizeContactAvatarUuid(rawRef);
    if (uuid && uuid !== input.buyerCompanyId) {
      personIds.add(uuid);
    }
  }
  if (personIds.size > 1) {
    return { kind: 'conflict' };
  }
  if (personIds.size === 1) {
    return {
      kind: 'person',
      contactId: [...personIds][0]!,
      contactPointId: input.touchContactPointId,
    };
  }
  if (input.touchContactPointId) {
    return { kind: 'conflict' };
  }
  return { kind: 'company' };
}

export type AvatarReaderActor = Pick<TenantRequestContext, 'userId' | 'workspaceId' | 'role'> & {
  jti?: string;
  exp?: number;
  initialExp?: number;
  identityOnly?: boolean;
  mailboxOwnership?: true;
  senderActor?: unknown;
};

// Apply access to the message, its linked reply, and any outgoing draft used
// to disambiguate the sender. An attributed thread alone grants no mail access.
function avatarInboundMessage(scope: MailboxContentScope): Prisma.FollowupMessageWhereInput {
  return {
    direction: 'inbound',
    AND: [scope.message, { OR: [{ replyId: null }, { reply: { is: scope.reply } }] }],
  };
}

function avatarMailThread(scope: MailboxContentScope): Prisma.FollowupThreadWhereInput {
  const batch: Prisma.OutreachBatchWhereInput = {
    workspaceId: scope.workspaceId,
    mailboxId: { in: scope.ids },
  };
  return {
    AND: [
      scope.thread,
      {
        OR: [
          { touchId: null },
          { touch: { is: { draft: { is: { batch: { is: batch } } } } } },
        ],
      },
    ],
  };
}

export interface PreparedOutreachReplyAvatarTarget {
  replyId: string;
  buyerCompanyId: string;
  mode:
    | { kind: 'person'; contactId: string; contactPointId: string | null; email: string | null }
    | { kind: 'email'; email: string };
}

export interface PreparedInboundThreadAvatarTarget {
  threadId: string;
  companyId: string;
  senderEmail: string;
}

export interface PreparedRecipientReviewAvatarTarget {
  reviewId: string;
  buyerCompanyId: string;
  contactId: string;
  contactPointId: string | null;
  email: string | null;
}

export interface PreparedPurchaseProjectMailSource {
  kind: 'person' | 'email';
  contactId: string | null;
  contactPointId: string | null;
  senderEmail: string;
}

export interface PreparedPurchaseProjectAvatarTarget {
  projectId: string;
  companyId: string;
  chatThreadIds: string[];
  mailSources: PreparedPurchaseProjectMailSource[];
}

export interface PreparedPurchaseQuoteAvatarTarget {
  quoteId: string;
  companyId: string;
  conversationId: string;
  recipientBindingHash: string;
}

@Injectable()
export class ContactAvatarsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly engine?: EngineHttp,
    @Optional() private readonly audit?: AuditService,
    @Optional() private readonly channelDb?: ChannelDatabase,
    @Optional() private readonly crypto?: PiiCryptoService,
    @Optional()
    @Inject(APP_CONFIG)
    private readonly config?: Pick<
      AppConfig,
      'CONTACT_AVATAR_ENABLED' | 'CONTACT_AVATAR_WORKSPACES' | 'OUTREACH_MAILBOX_OWNERSHIP_ENABLED'
    >,
  ) {}

  isEnabled(rawWorkspaceId?: string | null): boolean {
    if (this.config?.CONTACT_AVATAR_ENABLED !== true) return false;
    if (rawWorkspaceId === undefined) {
      return (
        Array.isArray(this.config.CONTACT_AVATAR_WORKSPACES) &&
        this.config.CONTACT_AVATAR_WORKSPACES.some((entry) => normalizeContactAvatarUuid(entry) !== null)
      );
    }
    return this.isWorkspaceEnabled(rawWorkspaceId);
  }

  isWorkspaceEnabled(rawWorkspaceId: string | null | undefined): boolean {
    if (this.config?.CONTACT_AVATAR_ENABLED !== true) return false;
    const workspaceId = normalizeContactAvatarUuid(rawWorkspaceId);
    if (!workspaceId || !Array.isArray(this.config.CONTACT_AVATAR_WORKSPACES)) return false;
    return this.config.CONTACT_AVATAR_WORKSPACES.some(
      (entry) => normalizeContactAvatarUuid(entry) === workspaceId,
    );
  }

  canReadPersonalAvatars(tenant: AvatarReaderActor | null | undefined): tenant is AvatarReaderActor {
    return Boolean(
      tenant &&
        tenant.role === 'admin' &&
        !tenant.identityOnly &&
        !tenant.senderActor &&
        this.isWorkspaceEnabled(tenant.workspaceId) &&
        normalizeContactAvatarUuid(tenant.userId),
    );
  }

  // Callers may pass the scope they already locked in this transaction.
  // null means a legacy workspace. false excludes mail without excluding
  // independent evidence such as a verified WhatsApp contact.
  private async avatarMailScope(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor,
    current?: MailboxContentScope | null,
  ): Promise<MailboxContentScope | null | false> {
    try {
      const enabled = this.config?.OUTREACH_MAILBOX_OWNERSHIP_ENABLED ?? tenant.mailboxOwnership;
      if (enabled === true) {
        if (current) {
          return current.workspaceId === tenant.workspaceId && current.readerUserId === tenant.userId
            ? current
            : false;
        }
        const { userId, workspaceId, role, jti, exp, initialExp, identityOnly } = tenant;
        const scope = await mailboxReadScope(
          tx,
          { userId, workspaceId, role, jti, exp, initialExp, identityOnly },
          { OUTREACH_MAILBOX_OWNERSHIP_ENABLED: true },
        );
        return scope ?? false;
      }
      return (await hasClassifiedMailboxes(tx, tenant.workspaceId)) ? false : null;
    } catch {
      return false;
    }
  }

  private disabled(): never {
    throw new NotFoundException({
      error: {
        code: 'CONTACT_AVATAR_DISABLED',
        message: '联系人头像功能未启用',
      },
    });
  }

  private requireEnabled(): void {
    if (this.config?.CONTACT_AVATAR_ENABLED !== true) {
      this.disabled();
    }
  }

  private requireWorkspaceEnabled(workspaceId: string): void {
    if (!this.isWorkspaceEnabled(workspaceId)) {
      this.disabled();
    }
  }

  private invalid(message: string): never {
    throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
  }

  async assertAdminContactProfileAccess(tenant: AvatarReaderActor | null | undefined): Promise<{
    workspaceId: string;
    userId: string;
  }> {
    if (!tenant || tenant.senderActor) {
      throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '请先登录' } });
    }
    const workspaceId = normalizeContactAvatarUuid(tenant.workspaceId);
    const userId = normalizeContactAvatarUuid(tenant.userId);
    if (!workspaceId || !userId) {
      throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '会话无效，请重新登录' } });
    }
    if (typeof tenant.exp === 'number' && (!Number.isFinite(tenant.exp) || tenant.exp * 1000 <= Date.now())) {
      throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '会话已过期，请重新登录' } });
    }
    if (tenant.identityOnly) {
      throw new ForbiddenException({ error: { code: 'COMPANY_ACCESS_PENDING' } });
    }
    if (tenant.role !== 'admin') {
      throw new ForbiddenException({ error: { code: 'ADMIN_REQUIRED', message: '联系人头像仅工作空间管理员可访问' } });
    }
    this.requireWorkspaceEnabled(workspaceId);

    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('workspace-membership'), hashtext(${workspaceId}))`;
      await requireLoginWorkspace(tx, userId, workspaceId);

      const membership = await tx.membership.findFirst({
        where: {
          workspaceId,
          userId,
          status: 'active',
          user: { status: 'active' },
        },
        include: {
          workspace: {
            select: {
              status: true,
              employeePolicy: { select: { workspaceId: true } },
              ownerActivation: { select: { workspaceId: true } },
            },
          },
        },
      });
      if (!membership) {
        const ws = await tx.workspace.findUnique({ where: { id: workspaceId }, select: { status: true } });
        if (ws && ws.status !== 'ACTIVE') {
          throw new ForbiddenException({
            error: { code: 'WORKSPACE_DISABLED', message: '该工作空间已停用，请联系运营' },
          });
        }
        throw new ForbiddenException({ error: { code: 'ADMIN_REQUIRED', message: '工作空间管理员资格已失效' } });
      }
      if (membership.workspace.status !== 'ACTIVE') {
        throw new ForbiddenException({
          error: { code: 'WORKSPACE_DISABLED', message: '该工作空间已停用，请联系运营' },
        });
      }
      if (membership.workspace.employeePolicy || membership.workspace.ownerActivation) {
        throw new ForbiddenException({ error: { code: 'COMPANY_ACCESS_PENDING' } });
      }
      if (membership.role !== 'admin') {
        throw new ForbiddenException({ error: { code: 'ADMIN_REQUIRED', message: '该操作需要管理员权限' } });
      }

      if (!tenant.jti) {
        throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '会话缺失，请重新登录' } });
      }
      const session = await tx.session.findUnique({ where: { jti: tenant.jti } });
      if (
        !session ||
        session.realm !== 'tenant' ||
        session.subjectType !== 'user' ||
        session.subjectId.toLowerCase() !== userId ||
        session.revokedAt !== null ||
        session.expiresAt.getTime() <= Date.now() ||
        (session.workspaceId !== null && session.workspaceId.toLowerCase() !== workspaceId)
      ) {
        throw new UnauthorizedException({ error: { code: 'AUTH_REQUIRED', message: '会话已过期，请重新登录' } });
      }
    });

    return { workspaceId, userId };
  }

  async readAvatarImage(
    req: Request,
    rawContactId: string,
    rawVersion: string,
  ): Promise<{ bytes: Buffer; contentType: 'image/webp' }> {
    requireContactAvatarSameOrigin(req, 'read');
    if (
      req.originalUrl.includes('?') ||
      req.originalUrl.includes('#') ||
      req.headers['transfer-encoding'] !== undefined ||
      (req.headers['content-length'] !== undefined && req.headers['content-length'] !== '0')
    ) {
      this.invalid('联系人头像请求参数不合法');
    }
    const contactId = normalizeContactAvatarUuid(rawContactId) ?? this.invalid('contactId 必须是有效的 UUID');
    const version = normalizeContactAvatarUuid(rawVersion) ?? this.invalid('version 必须是有效的 UUID');
    this.requireEnabled();

    const actor = await this.assertAdminContactProfileAccess(req.tenant);
    if (!this.engine) {
      throw new BadGatewayException({ error: { code: 'CONTACT_AVATAR_UPSTREAM_UNAVAILABLE' } });
    }

    const upstream = await this.engine.call(
      { ...req.tenant!, workspaceId: actor.workspaceId, userId: actor.userId, role: 'admin' },
      'GET',
      `/contact-avatars/${encodeURIComponent(contactId)}/${encodeURIComponent(version)}`,
      { timeoutMs: 10_000, redirect: 'error', cache: 'no-store' },
    );

    if (upstream.status >= 400) {
      throw this.engine.clientException(upstream.status, upstream.body, upstream.headers);
    }
    if (
      upstream.status !== 200 ||
      Buffer.isBuffer(upstream.body) ||
      !upstream.contentType.toLowerCase().includes('application/json')
    ) {
      throw new BadGatewayException({ error: { code: 'CONTACT_AVATAR_UPSTREAM_INVALID' } });
    }

    const parsed = avatarReadEnvelopeSchema.safeParse(upstream.body);
    if (!parsed.success) {
      throw new BadGatewayException({ error: { code: 'CONTACT_AVATAR_UPSTREAM_INVALID' } });
    }
    const { data } = parsed.data;
    if (
      (data.contactId && data.contactId.toLowerCase() !== contactId) ||
      (data.version && data.version.toLowerCase() !== version) ||
      (data.workspaceId && data.workspaceId.toLowerCase() !== actor.workspaceId)
    ) {
      throw new BadGatewayException({ error: { code: 'CONTACT_AVATAR_UPSTREAM_INVALID' } });
    }
    for (const declaredMime of [data.mimeType, data.contentType]) {
      if (declaredMime !== undefined) {
        const base = declaredMime.split(';', 1)[0]?.trim().toLowerCase();
        if (base !== 'image/webp') {
          throw new BadGatewayException({ error: { code: 'CONTACT_AVATAR_UPSTREAM_INVALID' } });
        }
      }
    }

    const bytes = decodeVerifiedWebpThumbnail(data.contentBase64);
    await this.assertAdminContactProfileAccess(req.tenant);
    return { bytes, contentType: 'image/webp' };
  }

  async rejectAvatarImage(
    req: Request,
    rawContactId: string,
    rawVersion: string,
    rawBody: unknown,
  ): Promise<{ changed: boolean }> {
    requireContactAvatarSameOrigin(req, 'mutate');
    if (req.originalUrl.includes('?') || req.originalUrl.includes('#')) {
      this.invalid('联系人头像拒绝请求参数不合法');
    }
    const contactId = normalizeContactAvatarUuid(rawContactId) ?? this.invalid('contactId 必须是有效的 UUID');
    const version = normalizeContactAvatarUuid(rawVersion) ?? this.invalid('version 必须是有效的 UUID');
    if (rawBody !== undefined && !emptyObjectBodySchema.safeParse(rawBody).success) {
      this.invalid('请求体必须为空 JSON 对象 {}');
    }
    this.requireEnabled();

    const actor = await this.assertAdminContactProfileAccess(req.tenant);
    if (!this.engine) {
      throw new BadGatewayException({ error: { code: 'CONTACT_AVATAR_UPSTREAM_UNAVAILABLE' } });
    }

    const idempotencyKey = req.get('idempotency-key')?.trim();
    const upstream = await this.engine.call(
      { ...req.tenant!, workspaceId: actor.workspaceId, userId: actor.userId, role: 'admin' },
      'POST',
      `/contact-avatars/${encodeURIComponent(contactId)}/${encodeURIComponent(version)}/reject`,
      {
        body: {},
        ...(idempotencyKey ? { headers: { 'idempotency-key': idempotencyKey } } : {}),
        timeoutMs: 10_000,
        redirect: 'error',
        cache: 'no-store',
      },
    );

    if (upstream.status >= 400) {
      throw this.engine.clientException(upstream.status, upstream.body, upstream.headers);
    }
    if (
      upstream.status !== 200 ||
      Buffer.isBuffer(upstream.body) ||
      !upstream.contentType.toLowerCase().includes('application/json')
    ) {
      throw new BadGatewayException({ error: { code: 'CONTACT_AVATAR_UPSTREAM_INVALID' } });
    }
    const parsed = avatarRejectEnvelopeSchema.safeParse(upstream.body);
    if (!parsed.success) {
      throw new BadGatewayException({ error: { code: 'CONTACT_AVATAR_UPSTREAM_INVALID' } });
    }

    await this.audit?.record({
      realm: 'tenant',
      actorId: actor.userId,
      workspaceId: actor.workspaceId,
      action: 'contact_avatar.rejected',
      target: contactId,
      detail: { contactId, version, changed: parsed.data.data.changed },
    });

    return { changed: parsed.data.data.changed };
  }

  /**
   * Bounded company lookup: deduplicates company IDs per request and executes in sequential
   * waves of at most 8 concurrent requests within a single 1500ms overall wall-clock budget.
   */
  private async loadCompanyDirectories(
    tenant: AvatarReaderActor,
    rawCompanyIds: Iterable<string | null | undefined>,
  ): Promise<Map<string, CompanyAvatarDirectory>> {
    const map = new Map<string, CompanyAvatarDirectory>();
    if (!this.engine || !this.canReadPersonalAvatars(tenant)) return map;

    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawCompanyIds) {
      const id = normalizeContactAvatarUuid(raw);
      if (!id || seen.has(id)) continue;
      seen.add(id);
      uniqueIds.push(id);
    }
    if (uniqueIds.length === 0) return map;

    const deadline = Date.now() + COMPANY_LOOKUP_BUDGET_MS;
    for (let offset = 0; offset < uniqueIds.length; offset += COMPANY_LOOKUP_CONCURRENCY) {
      if (deadline - Date.now() <= 0) break;
      const wave = uniqueIds.slice(offset, offset + COMPANY_LOOKUP_CONCURRENCY);
      await Promise.all(
        wave.map(async (companyId) => {
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) return;
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const timeoutSentinel = new Promise<null>((resolve) => {
              timer = setTimeout(() => resolve(null), remainingMs);
              timer.unref?.();
            });
            const res = await Promise.race([
              this.engine!.call(
                { userId: tenant.userId, workspaceId: tenant.workspaceId, role: 'admin' },
                'GET',
                `/canonical-companies/${encodeURIComponent(companyId)}`,
                { timeoutMs: remainingMs, redirect: 'error', cache: 'no-store' },
              ),
              timeoutSentinel,
            ]);
            if (res && res.status === 200 && !Buffer.isBuffer(res.body) && Date.now() <= deadline + 20) {
              map.set(companyId, new CompanyAvatarDirectory(companyId, res.body));
            }
          } catch {
            // Fail closed to null avatar without disrupting main business reads.
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
        }),
      );
    }
    return map;
  }

  private async loadSharedWhatsappConversationContexts(
    workspaceId: string,
    rawConversationIds: Iterable<string | null | undefined>,
  ): Promise<Map<string, SharedWhatsappConversationContext>> {
    const result = new Map<string, SharedWhatsappConversationContext>();
    if (!this.isWorkspaceEnabled(workspaceId)) return result;
    const ids = [
      ...new Set(
        [...rawConversationIds]
          .map(normalizeContactAvatarUuid)
          .filter((id): id is string => id !== null),
      ),
    ];
    if (ids.length === 0) return result;

    for (const id of ids) {
      result.set(id, {
        conversationId: id,
        phoneDigits: null,
        recipientBindingHash: null,
        companyIds: new Set<string>(),
        knownCompanyNames: new Set<string>(),
        manualBuyerNames: new Set<string>(),
        manualCompanyNames: new Set<string>(),
        hasConflict: false,
      });
    }

    const leadRefsByConv = new Map<string, Set<string>>();
    const customerRefsByConv = new Map<string, Set<string>>();
    const allLeadIds = new Set<string>();
    const allCustomerIds = new Set<string>();

    if (!this.channelDb?.configured) {
      for (const ctx of result.values()) {
        ctx.hasConflict = true;
        ctx.phoneDigits = null;
        ctx.recipientBindingHash = null;
      }
      return result;
    }

    try {
      const [peersRes, linksRes] = await Promise.all([
        this.channelDb.query<{
          id: string;
          personal_sender_identifier: string | null;
          primary_pn_jid: string | null;
          primary_lid_jid: string | null;
        }>(`
          SELECT conversation.id,
                 personal.sender_identifier AS personal_sender_identifier,
                 pn_alias.alias_value AS primary_pn_jid,
                 lid_alias.alias_value AS primary_lid_jid
            FROM channels.chat_conversations AS conversation
            LEFT JOIN LATERAL (
              SELECT sender_identifier FROM channels.personal_conversations AS p
               WHERE p.workspace_id = conversation.workspace_id
                 AND p.channel_id = conversation.channel_account_id
                 AND p.chatwoot_conversation_id = conversation.chatwoot_conversation_id
               ORDER BY p.updated_at DESC LIMIT 1
            ) AS personal ON true
            LEFT JOIN LATERAL (
              SELECT alias_value FROM channels.chat_conversation_peer_aliases AS a
               WHERE a.workspace_id = conversation.workspace_id
                 AND a.conversation_id = conversation.id
                 AND a.active = true AND a.alias_kind = 'pn_jid'
               ORDER BY a.updated_at DESC LIMIT 1
            ) AS pn_alias ON true
            LEFT JOIN LATERAL (
              SELECT alias_value FROM channels.chat_conversation_peer_aliases AS a
               WHERE a.workspace_id = conversation.workspace_id
                 AND a.conversation_id = conversation.id
                 AND a.active = true AND a.alias_kind = 'lid_jid'
               ORDER BY a.updated_at DESC LIMIT 1
            ) AS lid_alias ON true
           WHERE conversation.workspace_id = $1
             AND conversation.id = ANY($2::uuid[])
        `, [workspaceId, ids]),
        this.channelDb.query<{
          conversation_id: string;
          kind: string;
          reference_id: string;
          manual_buyer_name: string | null;
          manual_company_name: string | null;
        }>(`
          SELECT link.conversation_id, link.kind, link.reference_id,
                 buyer.buyer_name AS manual_buyer_name,
                 buyer.company_name AS manual_company_name
            FROM channels.chat_context_links AS link
            LEFT JOIN channels.chat_buyer_leads AS buyer
              ON buyer.workspace_id = link.workspace_id
             AND link.kind = 'lead'
             AND buyer.id::text = link.reference_id
           WHERE link.workspace_id = $1 AND link.conversation_id = ANY($2::uuid[])
        `, [workspaceId, ids]),
      ]);

      if (!Array.isArray(peersRes?.rows) || !Array.isArray(linksRes?.rows)) {
        throw new Error('Invalid channel context query response');
      }

      for (const row of peersRes.rows) {
        const cid = normalizeContactAvatarUuid(row?.id);
        const ctx = cid ? result.get(cid) : undefined;
        if (!ctx) continue;
        const canonicalKey = canonicalPeerKeyFor({
          peerPhoneJid: row.primary_pn_jid,
          peerLid: row.primary_lid_jid,
          sender: row.personal_sender_identifier,
          conversationId: row.id,
        });
        ctx.recipientBindingHash = computePeerRecipientBindingHash({
          workspaceId,
          conversationId: row.id,
          peerCanonicalKey: canonicalKey,
        });
        ctx.phoneDigits = avatarPeerPhone(row.primary_pn_jid, row.personal_sender_identifier);
        if (!ctx.phoneDigits) ctx.hasConflict = true;
      }

      for (const link of linksRes.rows) {
        if (!link || typeof link.conversation_id !== 'string') {
          continue;
        }
        const convId = normalizeContactAvatarUuid(link.conversation_id);
        const ctx = convId ? result.get(convId) : undefined;
        if (!ctx || !convId) continue;

        if (link.kind === 'lead') {
          const manualBuyer = safeTrim(link.manual_buyer_name);
          const manualCompany = safeTrim(link.manual_company_name);
          if (manualBuyer || manualCompany) {
            if (manualBuyer) ctx.manualBuyerNames.add(manualBuyer);
            if (manualCompany) ctx.manualCompanyNames.add(manualCompany);
          } else {
            const refId = normalizeContactAvatarUuid(link.reference_id);
            if (refId) {
              addSetEntry(leadRefsByConv, convId, refId);
              allLeadIds.add(refId);
            } else {
              ctx.hasConflict = true;
            }
          }
        } else if (link.kind === 'customer') {
          const refId = normalizeContactAvatarUuid(link.reference_id);
          if (refId) {
            addSetEntry(customerRefsByConv, convId, refId);
            allCustomerIds.add(refId);
          } else {
            ctx.hasConflict = true;
          }
        } else {
          ctx.hasConflict = true;
        }
      }
    } catch {
      for (const ctx of result.values()) {
        ctx.hasConflict = true;
        ctx.phoneDigits = null;
        ctx.recipientBindingHash = null;
      }
      return result;
    }

    if (typeof this.prisma?.withWorkspace === 'function') {
      try {
        await this.prisma.withWorkspace(workspaceId, async (tx) => {
          if (typeof tx.purchaseSource?.findMany === 'function') {
            const sources = await tx.purchaseSource.findMany({
              where: {
                workspaceId,
                origin: 'chat',
                kind: 'whatsapp',
                threadId: { in: ids },
              },
              select: {
                threadId: true,
                links: {
                  where: { active: true },
                  select: {
                    project: {
                      select: {
                        buyerId: true,
                        buyer: { select: { name: true, canonicalId: true } },
                        links: {
                          where: { active: true, source: { origin: 'delivery', kind: 'delivery' } },
                          select: {
                            source: {
                              select: {
                                delivery: { select: { engagement: { select: { buyerCompanyId: true } } } },
                              },
                            },
                          },
                        },
                      },
                    },
                  },
                },
              },
            });

            for (const src of sources ?? []) {
              const convId = normalizeContactAvatarUuid(src?.threadId);
              const ctx = convId ? result.get(convId) : undefined;
              if (!ctx) continue;
              for (const l of src.links ?? []) {
                const proj = l.project;
                if (!proj) continue;
                const buyerName = safeTrim(proj.buyer?.name);
                if (buyerName) ctx.knownCompanyNames.add(buyerName);
                const buyerCid = normalizeContactAvatarUuid(proj.buyer?.canonicalId);
                if (buyerCid) {
                  ctx.companyIds.add(buyerCid);
                } else if (proj.buyerId) {
                  ctx.hasConflict = true;
                }
                for (const dl of proj.links ?? []) {
                  const delivCid = normalizeContactAvatarUuid(dl.source?.delivery?.engagement?.buyerCompanyId);
                  if (delivCid) {
                    ctx.companyIds.add(delivCid);
                  } else {
                    ctx.hasConflict = true;
                  }
                }
              }
            }
          }

          if (allLeadIds.size > 0) {
            const resolvedLeads = new Map<string, { companyId: string | null; companyName: string | null }>();
            if (typeof tx.$queryRaw === 'function') {
              const idsArr = [...allLeadIds];
              const rows = await tx.$queryRaw<
                Array<{ id: string; company_name: string | null; buyer_company_id: string | null }>
              >`
                WITH latest AS (
                  SELECT DISTINCT ON (lead_id) lead_id AS id, qualified_lead.id AS qualified_id, snapshot, workspace_id
                    FROM public.qualified_lead
                   WHERE workspace_id = ${workspaceId}::uuid
                     AND lead_id = ANY(${idsArr}::text[])
                   ORDER BY lead_id, created_at DESC, qualified_lead.id DESC
                )
                SELECT l.id, l.snapshot #>> '{company_ref,name}' AS company_name,
                       COALESCE(e.buyer_company_id::text, l.snapshot #>> '{company_ref,canonical_company_id}') AS buyer_company_id
                  FROM latest l
                  LEFT JOIN public.followup_delivery d ON d.workspace_id = l.workspace_id AND d.qualified_lead_id = l.qualified_id
                  LEFT JOIN public.followup_engagement e ON e.workspace_id = d.workspace_id AND e.id = d.engagement_id
                 WHERE l.snapshot->'redacted' IS DISTINCT FROM 'true'::jsonb
                   AND (d.id IS NULL OR d.lead_id::text = l.id)
              `;
              for (const row of rows ?? []) {
                const lid = normalizeContactAvatarUuid(row?.id);
                if (lid) {
                  resolvedLeads.set(lid, {
                    companyId: normalizeContactAvatarUuid(row.buyer_company_id),
                    companyName: safeTrim(row.company_name) || null,
                  });
                }
              }
            } else if (typeof tx.qualifiedLead?.findMany === 'function') {
              const qlRows = await tx.qualifiedLead.findMany({
                where: { workspaceId, leadId: { in: [...allLeadIds] } },
                select: { leadId: true, snapshot: true },
              });
              for (const ql of qlRows ?? []) {
                const lid = normalizeContactAvatarUuid(ql.leadId);
                const snap = asRecord(ql.snapshot);
                if (!lid || snap?.redacted === true || resolvedLeads.has(lid)) continue;
                const ref = asRecord(snap?.company_ref);
                resolvedLeads.set(lid, {
                  companyId: normalizeContactAvatarUuid(ref?.canonical_company_id),
                  companyName: safeTrim(ref?.name) || null,
                });
              }
            }

            for (const [convId, leadRefs] of leadRefsByConv) {
              const ctx = result.get(convId);
              if (!ctx) continue;
              for (const lid of leadRefs) {
                const resolved = resolvedLeads.get(lid);
                if (!resolved?.companyId) {
                  ctx.hasConflict = true;
                } else {
                  ctx.companyIds.add(resolved.companyId);
                  if (resolved.companyName) ctx.knownCompanyNames.add(resolved.companyName);
                }
              }
            }
          }

          if (allCustomerIds.size > 0) {
            const resolvedEngagements = new Map<string, string>();
            if (typeof tx.followupEngagement?.findMany === 'function') {
              const engagements = await tx.followupEngagement.findMany({
                where: { workspaceId, id: { in: [...allCustomerIds] } },
                select: { id: true, buyerCompanyId: true },
              });
              for (const eng of engagements ?? []) {
                const eid = normalizeContactAvatarUuid(eng.id);
                const cid = normalizeContactAvatarUuid(eng.buyerCompanyId);
                if (eid && cid) resolvedEngagements.set(eid, cid);
              }
            }
            for (const [convId, custRefs] of customerRefsByConv) {
              const ctx = result.get(convId);
              if (!ctx) continue;
              for (const eid of custRefs) {
                const cid = resolvedEngagements.get(eid);
                if (!cid) {
                  ctx.hasConflict = true;
                } else {
                  ctx.companyIds.add(cid);
                }
              }
            }
          }
        });
      } catch {
        for (const ctx of result.values()) {
          ctx.hasConflict = true;
        }
      }
    } else if (allLeadIds.size > 0 || allCustomerIds.size > 0) {
      for (const [convId] of leadRefsByConv) {
        const ctx = result.get(convId);
        if (ctx) ctx.hasConflict = true;
      }
      for (const [convId] of customerRefsByConv) {
        const ctx = result.get(convId);
        if (ctx) ctx.hasConflict = true;
      }
    }

    return result;
  }

  async resolveForChatConversations(
    tenant: AvatarReaderActor | null | undefined,
    conversations: ReadonlyArray<{
      conversationId: string;
      peerPhoneDigits: string | null;
      candidateCompanyIds: ReadonlyArray<string | null | undefined>;
      knownCompanyNames?: ReadonlyArray<string | null | undefined>;
      manualBuyerName?: string | null;
      manualBuyerNames?: ReadonlyArray<string | null | undefined>;
      manualCompanyNames?: ReadonlyArray<string | null | undefined>;
      hasConflict?: boolean;
    }>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const out = new Map<string, ContactAvatarView | null>();
    if (!this.canReadPersonalAvatars(tenant) || conversations.length === 0) return out;

    try {
      const eligibleItems: Array<{
        conversationId: string;
        companyId: string;
        phoneDigits: string;
        knownCompanyNames: ReadonlyArray<string | null | undefined>;
        manualBuyerNames: ReadonlyArray<string | null | undefined>;
        manualCompanyNames: ReadonlyArray<string | null | undefined>;
      }> = [];

      for (const item of conversations) {
        const uniqueCompanies = [
          ...new Set(
            item.candidateCompanyIds
              .map(normalizeContactAvatarUuid)
              .filter((id): id is string => id !== null),
          ),
        ];
        const phoneDigits = normalizePhoneDigits(item.peerPhoneDigits ?? undefined);
        const manualBuyerNames = item.manualBuyerNames ?? (item.manualBuyerName ? [item.manualBuyerName] : []);
        const manualCompanyNames = item.manualCompanyNames ?? [];
        const distinctBuyerNames = new Set(
          manualBuyerNames.map((n) => safeTrim(n)).filter(Boolean).map(normalizeComparableName),
        );
        const distinctCompanyNames = new Set(
          manualCompanyNames.map((n) => safeTrim(n)).filter(Boolean).map(normalizeComparableName),
        );

        if (
          !item.hasConflict &&
          uniqueCompanies.length === 1 &&
          phoneDigits &&
          distinctBuyerNames.size <= 1 &&
          distinctCompanyNames.size <= 1
        ) {
          eligibleItems.push({
            conversationId: item.conversationId,
            companyId: uniqueCompanies[0]!,
            phoneDigits,
            knownCompanyNames: item.knownCompanyNames ?? [],
            manualBuyerNames,
            manualCompanyNames,
          });
        } else {
          out.set(item.conversationId, null);
        }
      }

      if (eligibleItems.length === 0) return out;
      const directories = await this.loadCompanyDirectories(
        tenant,
        eligibleItems.map((t) => t.companyId),
      );

      for (const item of eligibleItems) {
        out.set(
          item.conversationId,
          evaluateSharedWhatsappConversation(
            {
              phoneDigits: item.phoneDigits,
              companyIds: [item.companyId],
              knownCompanyNames: item.knownCompanyNames,
              manualBuyerNames: item.manualBuyerNames,
              manualCompanyNames: item.manualCompanyNames,
              hasConflict: false,
            },
            directories,
          ),
        );
      }
    } catch {
      // Upstream or parsing errors never fail chat list/detail reads.
    }
    return out;
  }

  async prepareOutreachReplyTargetsTx(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    replies: ReadonlyArray<{
      id: string;
      contactRef: string;
      kind: string;
      recipientEmail: string | null;
    }>,
    crypto?: PiiCryptoService,
    currentScope?: MailboxContentScope | null,
  ): Promise<PreparedOutreachReplyAvatarTarget[]> {
    if (!this.canReadPersonalAvatars(tenant) || replies.length === 0) return [];
    if (typeof tx.followupMessage?.findMany !== 'function') return [];

    const effectiveCrypto = crypto ?? this.crypto;
    const replyIds = replies
      .map((r) => normalizeContactAvatarUuid(r.id))
      .filter((id): id is string => id !== null);
    if (replyIds.length === 0) return [];
    const scope = await this.avatarMailScope(tx, tenant, currentScope);
    if (scope === false) return [];

    let linkedMessages: Array<{
      replyId: string | null;
      subjects: { subjectId: string }[];
      thread: {
        claimState: string;
        touch: {
          contactId: string | null;
          contactPointId: string | null;
          draft: { contactRef?: string | null; recipientEmail: string };
          delivery: {
            leadId: string;
            engagement: { buyerCompanyId: string };
            qualifiedLead: { leadId: string; snapshot: unknown };
          };
        } | null;
      } | null;
    }> = [];

    try {
      linkedMessages = await tx.followupMessage.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          replyId: { in: replyIds },
          direction: 'inbound',
          erasedAt: null,
          erasureHoldAt: null,
          ...(scope && {
            AND: [scope.message],
            reply: { is: scope.reply },
            thread: { is: avatarMailThread(scope) },
          }),
        },
        select: {
          replyId: true,
          subjects: inboundSenderSubjects,
          thread: {
            select: {
              claimState: true,
              touch: {
                select: {
                  contactId: true,
                  contactPointId: true,
                  draft: { select: { contactRef: true, recipientEmail: true } },
                  delivery: {
                    select: {
                      leadId: true,
                      engagement: { select: { buyerCompanyId: true } },
                      qualifiedLead: { select: { leadId: true, snapshot: true } },
                    },
                  },
                },
              },
            },
          },
        },
      });
    } catch {
      return [];
    }

    const linkByReplyId = new Map<
      string,
      {
        buyerCompanyId: string;
        touchContactId: string | null;
        touchContactPointId: string | null;
        draftContactRef: string | null;
        subjects: { subjectId: string }[];
        outboundRecipientEmail: string | null;
      }
    >();
    const conflictedReplyIds = new Set<string>();

    for (const msg of linkedMessages) {
      const replyId = normalizeContactAvatarUuid(msg.replyId);
      if (!replyId) continue;
      if (conflictedReplyIds.has(replyId) || linkByReplyId.has(replyId)) {
        conflictedReplyIds.add(replyId);
        linkByReplyId.delete(replyId);
        continue;
      }
      const touch = msg.thread?.claimState === 'linked' ? msg.thread.touch : null;
      if (!touch) {
        conflictedReplyIds.add(replyId);
        continue;
      }
      const snap = asRecord(touch.delivery.qualifiedLead.snapshot);
      if (snap?.redacted === true || touch.delivery.qualifiedLead.leadId !== touch.delivery.leadId) {
        conflictedReplyIds.add(replyId);
        continue;
      }
      const buyerCompanyId = normalizeContactAvatarUuid(touch.delivery.engagement.buyerCompanyId);
      if (!buyerCompanyId) {
        conflictedReplyIds.add(replyId);
        continue;
      }

      let outboundEmail: string | null = null;
      let outboundEmailBroken = false;
      try {
        const plain = effectiveCrypto
          ? effectiveCrypto.decryptNullableField(
              tenant.workspaceId,
              touch.draft.recipientEmail,
              OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
            )
          : touch.draft.recipientEmail;
        outboundEmail = normalizeEmail(plain);
      } catch {
        outboundEmailBroken = true;
      }
      if (outboundEmailBroken) {
        conflictedReplyIds.add(replyId);
        continue;
      }

      linkByReplyId.set(replyId, {
        buyerCompanyId,
        touchContactId: normalizeContactAvatarUuid(touch.contactId),
        touchContactPointId: normalizeContactAvatarUuid(touch.contactPointId),
        draftContactRef: safeTrim(touch.draft.contactRef) || null,
        subjects: msg.subjects,
        outboundRecipientEmail: outboundEmail,
      });
    }

    const targets: PreparedOutreachReplyAvatarTarget[] = [];
    for (const row of replies) {
      const replyUuid = normalizeContactAvatarUuid(row.id);
      const link = replyUuid ? linkByReplyId.get(replyUuid) : undefined;
      if (!link) continue;

      const replyEmail = normalizeEmail(row.recipientEmail);
      if (row.kind !== 'REPLY' || !replyEmail || isSharedOrRoleEmail(replyEmail) ||
          !matchesInboundSender(effectiveCrypto, tenant.workspaceId, replyEmail, link.subjects)) continue;
      const binding = resolveStrongPersonBinding({
        buyerCompanyId: link.buyerCompanyId,
        touchContactId: link.touchContactId,
        touchContactPointId: link.touchContactPointId,
        draftContactRef: link.draftContactRef,
        replyContactRef: row.contactRef,
      });
      if (binding.kind === 'conflict') continue;

      if (binding.kind === 'person') {
        if (link.outboundRecipientEmail && replyEmail !== link.outboundRecipientEmail) {
          // Strong-reference conflict: reply sender address diverges from the person-bound touch target.
          continue;
        }
        targets.push({
          replyId: row.id,
          buyerCompanyId: link.buyerCompanyId,
          mode: {
            kind: 'person',
            contactId: binding.contactId,
            contactPointId: binding.contactPointId,
            email: replyEmail,
          },
        });
      } else {
        targets.push({
          replyId: row.id,
          buyerCompanyId: link.buyerCompanyId,
          mode: { kind: 'email', email: replyEmail },
        });
      }
    }
    return targets;
  }

  async hydrateOutreachReplyAvatars(
    tenant: AvatarReaderActor | null | undefined,
    targets: ReadonlyArray<PreparedOutreachReplyAvatarTarget>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const out = new Map<string, ContactAvatarView | null>();
    if (!this.canReadPersonalAvatars(tenant) || targets.length === 0) return out;

    try {
      const directories = await this.loadCompanyDirectories(
        tenant,
        targets.map((t) => t.buyerCompanyId),
      );
      for (const target of targets) {
        const dir = directories.get(target.buyerCompanyId);
        if (!dir) {
          out.set(target.replyId, null);
          continue;
        }
        if (target.mode.kind === 'person') {
          // Never fall back to matchUniqueEmail when a strong person reference exists!
          out.set(
            target.replyId,
            dir.matchContactPoint(target.mode.contactId, {
              contactPointId: target.mode.contactPointId,
              ...(target.mode.email !== null ? { email: target.mode.email } : {}),
            }),
          );
        } else {
          out.set(target.replyId, dir.matchUniqueEmail(target.mode.email));
        }
      }
    } catch {
      // Upstream failures must not disrupt reply list reads.
    }
    return out;
  }

  async resolveForOutreachReplies(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    replies: ReadonlyArray<{
      id: string;
      contactRef: string;
      kind: string;
      recipientEmail: string | null;
    }>,
    crypto?: PiiCryptoService,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const prepared = await this.prepareOutreachReplyTargetsTx(tx, tenant, replies, crypto);
    return this.hydrateOutreachReplyAvatars(tenant, prepared);
  }

  async prepareInboundThreadTargetsTx(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    threads: ReadonlyArray<{
      id: string;
      originKind?: string | null;
      isSharedSender: boolean;
      workspaceSuppressed: boolean;
      headerRefMismatch: boolean;
      hasSenderMismatch?: boolean;
      exceededMessageCap?: boolean;
      messageCount?: number;
      meta?: Record<string, unknown> | null;
      messagePayloads?: ReadonlyArray<Record<string, unknown> | null>;
      senderEmail?: string | null;
      relayFromEmail?: string | null;
      distinctSenderEmails?: ReadonlyArray<string | null | undefined>;
      attribution: {
        targetKind: string;
        buyerCompanyId: string | null;
        qualifiedLeadId: string | null;
        purchaseBuyerId: string | null;
      };
    }>,
    currentScope?: MailboxContentScope | null,
  ): Promise<PreparedInboundThreadAvatarTarget[]> {
    if (!this.canReadPersonalAvatars(tenant) || threads.length === 0) return [];
    const scope = await this.avatarMailScope(tx, tenant, currentScope);
    if (scope === false) return [];
    if (scope) {
      // Never match a caller-provided sender address without its readable
      // source. Reject a thread with a mix of readable and hidden senders.
      const ids = threads.map((t) => normalizeContactAvatarUuid(t.id)).filter((id): id is string => !!id);
      if (!ids.length) return [];
      const inbound = avatarInboundMessage(scope);
      const allowed = await tx.followupThread.findMany({
        where: {
          ...avatarMailThread(scope),
          workspaceId: tenant.workspaceId,
          id: { in: ids },
          messages: {
            some: inbound,
            none: { direction: 'inbound', erasedAt: null, NOT: inbound },
          },
        },
        select: { id: true },
      });
      const readable = new Set(allowed.map((row) => row.id));
      threads = threads.filter((t) => readable.has(safeTrim(t.id).toLowerCase()));
      if (!threads.length) return [];
    }

    const missingLeadIds = new Set<string>();
    const missingBuyerIds = new Set<string>();
    for (const t of threads) {
      if (
        !t.isSharedSender &&
        !t.workspaceSuppressed &&
        !t.headerRefMismatch &&
        !t.hasSenderMismatch &&
        !t.exceededMessageCap &&
        (t.messageCount === undefined ||
          (t.messageCount >= 1 && t.messageCount <= INBOUND_THREAD_AVATAR_MESSAGE_CAP)) &&
        (t.messagePayloads === undefined ||
          (t.messagePayloads.length >= 1 &&
            t.messagePayloads.length <= INBOUND_THREAD_AVATAR_MESSAGE_CAP)) &&
        (t.attribution.targetKind === 'qualified_lead' || t.attribution.targetKind === 'purchase_buyer') &&
        !normalizeContactAvatarUuid(t.attribution.buyerCompanyId)
      ) {
        const qlId = normalizeContactAvatarUuid(t.attribution.qualifiedLeadId);
        const pbId = normalizeContactAvatarUuid(t.attribution.purchaseBuyerId);
        if (qlId) missingLeadIds.add(qlId);
        if (pbId) missingBuyerIds.add(pbId);
      }
    }

    const companyByQualifiedLead = new Map<string, string>();
    const companyByPurchaseBuyer = new Map<string, string>();
    try {
      if (missingLeadIds.size > 0 && typeof tx.qualifiedLead?.findMany === 'function') {
        const qlRows = await tx.qualifiedLead.findMany({
          where: { workspaceId: tenant.workspaceId, id: { in: [...missingLeadIds] } },
          select: { id: true, snapshot: true },
        });
        for (const ql of qlRows) {
          const snap = asRecord(ql.snapshot);
          if (snap?.redacted === true) continue;
          const cid = normalizeContactAvatarUuid(asRecord(snap?.company_ref)?.canonical_company_id);
          if (cid) companyByQualifiedLead.set(ql.id.toLowerCase(), cid);
        }
      }
      if (missingBuyerIds.size > 0 && typeof tx.purchaseBuyer?.findMany === 'function') {
        const buyers = await tx.purchaseBuyer.findMany({
          where: { workspaceId: tenant.workspaceId, id: { in: [...missingBuyerIds] } },
          select: { id: true, canonicalId: true },
        });
        for (const b of buyers) {
          const cid = normalizeContactAvatarUuid(b.canonicalId);
          if (cid) companyByPurchaseBuyer.set(b.id.toLowerCase(), cid);
        }
      }
    } catch {
      return [];
    }

    const targets: PreparedInboundThreadAvatarTarget[] = [];
    for (const t of threads) {
      if (t.attribution.targetKind !== 'qualified_lead' && t.attribution.targetKind !== 'purchase_buyer') {
        continue;
      }
      const checked = inspectPendingInboundMailPayloads({
        originKind: t.originKind,
        isSharedSender: t.isSharedSender,
        headerRefMismatch: t.headerRefMismatch,
        workspaceSuppressed: t.workspaceSuppressed,
        hasSenderMismatch: t.hasSenderMismatch,
        exceededMessageCap: t.exceededMessageCap,
        messageCount: t.messageCount,
        meta: t.meta,
        messagePayloads: t.messagePayloads,
        fallbackSenderEmail: t.senderEmail,
        fallbackRelayEmail: t.relayFromEmail,
        fallbackDistinctSenders: t.distinctSenderEmails,
      });
      if (!checked.ok) continue;

      const qlId = normalizeContactAvatarUuid(t.attribution.qualifiedLeadId);
      const pbId = normalizeContactAvatarUuid(t.attribution.purchaseBuyerId);
      const companyId =
        normalizeContactAvatarUuid(t.attribution.buyerCompanyId) ??
        (qlId ? companyByQualifiedLead.get(qlId) : undefined) ??
        (pbId ? companyByPurchaseBuyer.get(pbId) : undefined) ??
        null;
      if (!companyId) continue;
      targets.push({ threadId: t.id, companyId, senderEmail: checked.senderEmail });
    }
    return targets;
  }

  async hydrateInboundThreadAvatars(
    tenant: AvatarReaderActor | null | undefined,
    targets: ReadonlyArray<PreparedInboundThreadAvatarTarget>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const out = new Map<string, ContactAvatarView | null>();
    if (!this.canReadPersonalAvatars(tenant) || targets.length === 0) return out;

    try {
      const directories = await this.loadCompanyDirectories(
        tenant,
        targets.map((c) => c.companyId),
      );
      for (const target of targets) {
        out.set(target.threadId, directories.get(target.companyId)?.matchUniqueEmail(target.senderEmail) ?? null);
      }
    } catch {
      // Upstream failures must not disrupt inbound thread reads.
    }
    return out;
  }

  async resolveForInboundThreads(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    threads: ReadonlyArray<{
      id: string;
      originKind?: string | null;
      isSharedSender: boolean;
      workspaceSuppressed: boolean;
      headerRefMismatch: boolean;
      hasSenderMismatch?: boolean;
      exceededMessageCap?: boolean;
      messageCount?: number;
      meta?: Record<string, unknown> | null;
      messagePayloads?: ReadonlyArray<Record<string, unknown> | null>;
      senderEmail?: string | null;
      relayFromEmail?: string | null;
      distinctSenderEmails?: ReadonlyArray<string | null | undefined>;
      attribution: {
        targetKind: string;
        buyerCompanyId: string | null;
        qualifiedLeadId: string | null;
        purchaseBuyerId: string | null;
      };
    }>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const prepared = await this.prepareInboundThreadTargetsTx(tx, tenant, threads);
    return this.hydrateInboundThreadAvatars(tenant, prepared);
  }

  async prepareRecipientReviewTargetsTx(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    reviews: ReadonlyArray<{
      id: string;
      draftId: string;
      contactRef: string;
      contactPointId: string | null;
      recipientEmail: string | null;
    }>,
    crypto?: PiiCryptoService,
    currentScope?: MailboxContentScope | null,
  ): Promise<PreparedRecipientReviewAvatarTarget[]> {
    if (!this.canReadPersonalAvatars(tenant) || reviews.length === 0) return [];
    if (typeof tx.followupTouch?.findMany !== 'function') return [];
    const scope = await this.avatarMailScope(tx, tenant, currentScope);
    if (scope === false) return [];
    if (scope) {
      const ids = reviews.map((r) => normalizeContactAvatarUuid(r.id)).filter((id): id is string => !!id);
      if (!ids.length) return [];
      const allowed = await tx.outreachRecipientReview.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          id: { in: ids },
          AND: [scope.review],
          send: { is: scope.send },
        },
        select: { id: true, draftId: true },
      });
      const readable = new Map(allowed.map((row) => [row.id, row.draftId]));
      reviews = reviews.filter((r) => readable.get(safeTrim(r.id).toLowerCase()) === safeTrim(r.draftId).toLowerCase());
      if (!reviews.length) return [];
    }

    const effectiveCrypto = crypto ?? this.crypto;
    const draftIds = [
      ...new Set(
        reviews
          .map((r) => normalizeContactAvatarUuid(r.draftId))
          .filter((id): id is string => id !== null),
      ),
    ];
    if (draftIds.length === 0) return [];

    let touches: Array<{
      draftId: string;
      contactId: string | null;
      contactPointId: string | null;
      draft?: { contactRef?: string | null; recipientEmail?: string | null } | null;
      delivery: {
        leadId: string;
        engagement: { buyerCompanyId: string };
        qualifiedLead: { leadId: string; snapshot: unknown };
      };
    }> = [];

    try {
      touches = await tx.followupTouch.findMany({
        where: { workspaceId: tenant.workspaceId, draftId: { in: draftIds } },
        select: {
          draftId: true,
          contactId: true,
          contactPointId: true,
          draft: { select: { contactRef: true, recipientEmail: true } },
          delivery: {
            select: {
              leadId: true,
              engagement: { select: { buyerCompanyId: true } },
              qualifiedLead: { select: { leadId: true, snapshot: true } },
            },
          },
        },
      });
    } catch {
      return [];
    }

    const touchByDraftId = new Map<
      string,
      {
        buyerCompanyId: string;
        contactId: string;
        contactPointId: string | null;
        draftContactRef: string | null;
        outboundEmail: string | null;
      }
    >();
    const conflictedDraftIds = new Set<string>();

    for (const touch of touches) {
      const draftId = normalizeContactAvatarUuid(touch.draftId);
      if (!draftId) continue;
      if (conflictedDraftIds.has(draftId) || touchByDraftId.has(draftId)) {
        conflictedDraftIds.add(draftId);
        touchByDraftId.delete(draftId);
        continue;
      }
      const contactId = normalizeContactAvatarUuid(touch.contactId);
      const buyerCompanyId = normalizeContactAvatarUuid(touch.delivery.engagement.buyerCompanyId);
      const snap = asRecord(touch.delivery.qualifiedLead.snapshot);
      if (
        !contactId ||
        !buyerCompanyId ||
        snap?.redacted === true ||
        touch.delivery.qualifiedLead.leadId !== touch.delivery.leadId
      ) {
        conflictedDraftIds.add(draftId);
        continue;
      }

      let outboundEmail: string | null = null;
      if (typeof touch.draft?.recipientEmail === 'string' && touch.draft.recipientEmail) {
        try {
          const plain = effectiveCrypto
            ? effectiveCrypto.decryptNullableField(
                tenant.workspaceId,
                touch.draft.recipientEmail,
                OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
              )
            : touch.draft.recipientEmail;
          outboundEmail = normalizeEmail(plain);
        } catch {
          conflictedDraftIds.add(draftId);
          continue;
        }
      }

      touchByDraftId.set(draftId, {
        buyerCompanyId,
        contactId,
        contactPointId: normalizeContactAvatarUuid(touch.contactPointId),
        draftContactRef: safeTrim(touch.draft?.contactRef) || null,
        outboundEmail,
      });
    }

    const targets: PreparedRecipientReviewAvatarTarget[] = [];
    for (const review of reviews) {
      const draftId = normalizeContactAvatarUuid(review.draftId);
      const touch = draftId ? touchByDraftId.get(draftId) : undefined;
      if (!touch) continue;

      const binding = resolveStrongPersonBinding({
        buyerCompanyId: touch.buyerCompanyId,
        touchContactId: touch.contactId,
        touchContactPointId: touch.contactPointId,
        draftContactRef: touch.draftContactRef,
        replyContactRef: review.contactRef,
      });
      if (binding.kind !== 'person') continue;

      const reviewPointId = normalizeContactAvatarUuid(review.contactPointId);
      if (reviewPointId && touch.contactPointId && reviewPointId !== touch.contactPointId) {
        continue;
      }
      const reviewEmail = normalizeEmail(review.recipientEmail);
      if (touch.outboundEmail && reviewEmail && reviewEmail !== touch.outboundEmail) {
        continue;
      }
      const effectiveEmail = reviewEmail ?? touch.outboundEmail;
      const effectivePointId = reviewPointId ?? touch.contactPointId;
      if (!effectivePointId && !effectiveEmail) continue;
      if (effectiveEmail && isSharedOrRoleEmail(effectiveEmail)) continue;

      targets.push({
        reviewId: review.id,
        buyerCompanyId: touch.buyerCompanyId,
        contactId: binding.contactId,
        contactPointId: effectivePointId,
        email: effectiveEmail,
      });
    }
    return targets;
  }

  async hydrateRecipientReviewAvatars(
    tenant: AvatarReaderActor | null | undefined,
    targets: ReadonlyArray<PreparedRecipientReviewAvatarTarget>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const out = new Map<string, ContactAvatarView | null>();
    if (!this.canReadPersonalAvatars(tenant) || targets.length === 0) return out;

    try {
      const directories = await this.loadCompanyDirectories(
        tenant,
        targets.map((t) => t.buyerCompanyId),
      );
      for (const target of targets) {
        const dir = directories.get(target.buyerCompanyId);
        out.set(
          target.reviewId,
          dir?.matchContactPoint(target.contactId, {
            contactPointId: target.contactPointId,
            ...(target.email !== null ? { email: target.email } : {}),
          }) ?? null,
        );
      }
    } catch {
      // Upstream failures must not disrupt recipient review list/detail reads.
    }
    return out;
  }

  async resolveForRecipientReviews(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    reviews: ReadonlyArray<{
      id: string;
      draftId: string;
      contactRef: string;
      contactPointId: string | null;
      recipientEmail: string | null;
    }>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const prepared = await this.prepareRecipientReviewTargetsTx(tx, tenant, reviews);
    return this.hydrateRecipientReviewAvatars(tenant, prepared);
  }

  async preparePurchaseProjectTargetsTx(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    projects: ReadonlyArray<{
      id: string;
      buyerCanonicalId: string | null;
      sources: ReadonlyArray<{
        id: string;
        origin: string;
        kind: string;
        threadId: string | null;
        externalId: string;
        summary: string;
        deliveryBuyerCompanyId: string | null;
      }>;
    }>,
    currentScope?: MailboxContentScope | null,
  ): Promise<PreparedPurchaseProjectAvatarTarget[]> {
    if (!this.canReadPersonalAvatars(tenant) || projects.length === 0) return [];

    const purchaseMail = projects.flatMap((project) => project.sources.filter((src) => src.origin === 'mail'));
    const scope = purchaseMail.length ? await this.avatarMailScope(tx, tenant, currentScope) : null;
    const hiddenMailSourceIds = new Set<string>();
    if (scope !== null) {
      // The immutable purchase account records the original mailbox even if
      // the message is gone. Manual imports use 'shared' and survive rollback.
      // Only an explicit mailbox exclusion can remove a source from conflict checks.
      try {
        const hidden = await tx.purchaseSource.findMany({
          where: {
            workspaceId: tenant.workspaceId,
            origin: 'mail',
            id: { in: purchaseMail.flatMap((src) => normalizeContactAvatarUuid(src.id) ?? []) },
            account: { notIn: ['shared', ...(scope ? scope.ids : [])] },
          },
          select: { id: true },
        });
        for (const src of hidden) hiddenMailSourceIds.add(src.id.toLowerCase());
      } catch {
        return [];
      }
    }

    const mailMessageIds = new Set<string>();
    for (const src of purchaseMail) {
      if (
        !hiddenMailSourceIds.has(src.id.toLowerCase()) &&
        src.kind === 'email' &&
        (src.summary === 'INBOUND_MESSAGE' || src.summary === 'OFFSITE_FIRST_INQUIRY')
      ) {
        const mid = normalizeContactAvatarUuid(src.externalId);
        if (mid) mailMessageIds.add(mid);
      }
    }

    const mailInfoByMessageId = new Map<
      string,
      {
        buyerCompanyId: string | null;
        resolved: PreparedPurchaseProjectMailSource | null;
        invalidOrConflict: boolean;
      }
    >();

    if (scope !== false && mailMessageIds.size > 0 && typeof tx.followupMessage?.findMany === 'function') {
      try {
        const messages = await tx.followupMessage.findMany({
          where: {
            workspaceId: tenant.workspaceId,
            id: { in: [...mailMessageIds] },
            direction: 'inbound',
            erasedAt: null,
            erasureHoldAt: null,
            ...(scope && {
              AND: [
                avatarInboundMessage(scope),
                { OR: [{ threadId: null }, { thread: { is: avatarMailThread(scope) } }] },
              ],
            }),
          },
          select: {
            id: true,
            encryptedPendingContent: true,
            subjects: inboundSenderSubjects,
            reply: { select: { contactRef: true, recipientEmail: true, kind: true } },
            thread: {
              select: {
                claimState: true,
                attribution: {
                  select: {
                    originKind: true,
                    targetKind: true,
                    isSharedSender: true,
                    buyerCompanyId: true,
                    qualifiedLeadId: true,
                    purchaseBuyerId: true,
                    encryptedMeta: true,
                  },
                },
                messages: {
                  where: {
                    direction: 'inbound',
                    erasedAt: null,
                    ...(scope && { AND: [avatarInboundMessage(scope)] }),
                  },
                  orderBy: [{ arrivedAt: 'asc' }, { id: 'asc' }],
                  take: INBOUND_THREAD_AVATAR_MESSAGE_CAP + 1,
                  select: {
                    id: true,
                    encryptedPendingContent: true,
                    subjects: inboundSenderSubjects,
                    reply: { select: { contactRef: true, recipientEmail: true, kind: true } },
                  },
                },
                touch: {
                  select: {
                    contactId: true,
                    contactPointId: true,
                    draft: { select: { contactRef: true, recipientEmail: true } },
                    delivery: {
                      select: {
                        leadId: true,
                        engagement: { select: { buyerCompanyId: true } },
                        qualifiedLead: { select: { leadId: true, snapshot: true } },
                      },
                    },
                  },
                },
              },
            },
          },
        });

        const missingAttrLeadIds = new Set<string>();
        const missingAttrBuyerIds = new Set<string>();
        for (const msg of messages) {
          const attr = msg.thread?.attribution;
          if (attr && !normalizeContactAvatarUuid(attr.buyerCompanyId)) {
            const qlId = normalizeContactAvatarUuid(attr.qualifiedLeadId);
            const pbId = normalizeContactAvatarUuid(attr.purchaseBuyerId);
            if (qlId) missingAttrLeadIds.add(qlId);
            if (pbId) missingAttrBuyerIds.add(pbId);
          }
        }
        const companyByAttrQl = new Map<string, string>();
        const companyByAttrPb = new Map<string, string>();
        if (missingAttrLeadIds.size > 0 && typeof tx.qualifiedLead?.findMany === 'function') {
          const qlRows = await tx.qualifiedLead.findMany({
            where: { workspaceId: tenant.workspaceId, id: { in: [...missingAttrLeadIds] } },
            select: { id: true, snapshot: true },
          });
          for (const ql of qlRows ?? []) {
            const snap = asRecord(ql.snapshot);
            if (snap?.redacted === true) continue;
            const cid = normalizeContactAvatarUuid(asRecord(snap?.company_ref)?.canonical_company_id);
            if (cid) companyByAttrQl.set(ql.id.toLowerCase(), cid);
          }
        }
        if (missingAttrBuyerIds.size > 0 && typeof tx.purchaseBuyer?.findMany === 'function') {
          const buyers = await tx.purchaseBuyer.findMany({
            where: { workspaceId: tenant.workspaceId, id: { in: [...missingAttrBuyerIds] } },
            select: { id: true, canonicalId: true },
          });
          for (const b of buyers ?? []) {
            const cid = normalizeContactAvatarUuid(b.canonicalId);
            if (cid) companyByAttrPb.set(b.id.toLowerCase(), cid);
          }
        }

        for (const msg of messages) {
          const mid = msg.id.toLowerCase();
          const attr = msg.thread?.attribution;
          if (
            attr?.isSharedSender === true ||
            attr?.targetKind === 'offsite_customer' ||
            attr?.originKind === 'unmatched_bounce' ||
            attr?.originKind === 'unmatched_complaint'
          ) {
            mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
            continue;
          }

          const replyKind = safeTrim(msg.reply?.kind).toUpperCase();
          if (msg.reply && (replyKind !== 'REPLY' || !msg.reply.recipientEmail)) {
            mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
            continue;
          }

          // Shared thread-meta & pending-content check (identical to OutreachInboundThreadsService)
          const metaDecoded = decryptJsonRecord(
            this.crypto,
            tenant.workspaceId,
            attr?.encryptedMeta,
            THREAD_META_PURPOSE,
          );
          if (!metaDecoded.ok || metaDecoded.value?.headerRefMismatch === true) {
            mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
            continue;
          }

          const isLinkedThread = msg.thread?.claimState === 'linked';
          const hasThreadMessagesArray = Array.isArray(msg.thread?.messages);
          if (hasThreadMessagesArray) {
            const threadMessages = msg.thread!.messages!;
            if (
              threadMessages.length === 0 ||
              threadMessages.length > INBOUND_THREAD_AVATAR_MESSAGE_CAP ||
              !threadMessages.some((m) => m.id.toLowerCase() === mid)
            ) {
              mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
              continue;
            }
          }

          let senderEmail: string | null = null;
          if (!isLinkedThread) {
            const sourceMessages = hasThreadMessagesArray
              ? msg.thread!.messages!
              : msg.encryptedPendingContent
                ? [{ id: msg.id, encryptedPendingContent: msg.encryptedPendingContent }]
                : [];
            if (
              sourceMessages.length === 0 ||
              sourceMessages.length > INBOUND_THREAD_AVATAR_MESSAGE_CAP
            ) {
              mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
              continue;
            }
            const decodedPayloads: Array<Record<string, unknown>> = [];
            let payloadDecryptFailed = false;
            for (const tm of sourceMessages) {
              const cipher = safeTrim(tm.encryptedPendingContent);
              if (!cipher) {
                payloadDecryptFailed = true;
                break;
              }
              const dec = decryptJsonRecord(
                this.crypto,
                tenant.workspaceId,
                cipher,
                PENDING_CONTENT_PURPOSE,
              );
              if (!dec.ok || !dec.value) {
                payloadDecryptFailed = true;
                break;
              }
              decodedPayloads.push(dec.value);
            }
            if (payloadDecryptFailed) {
              mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
              continue;
            }
            const pendingCheck = inspectPendingInboundMailPayloads({
              originKind: attr?.originKind,
              isSharedSender: false,
              meta: metaDecoded.value,
              messagePayloads: decodedPayloads,
              messageCount: sourceMessages.length,
            });
            if (!pendingCheck.ok) {
              mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
              continue;
            }
            if (msg.reply?.recipientEmail) {
              let replySender: string | null = null;
              try {
                const plain = this.crypto
                  ? this.crypto.decryptNullableField(
                      tenant.workspaceId,
                      msg.reply.recipientEmail,
                      OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL,
                    )
                  : msg.reply.recipientEmail;
                replySender = normalizeEmail(plain);
              } catch {
                replySender = null;
              }
              if (!replySender || replySender !== pendingCheck.senderEmail ||
                  !matchesInboundSender(this.crypto, tenant.workspaceId, replySender, msg.subjects)) {
                mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
                continue;
              }
            }
            senderEmail = pendingCheck.senderEmail;
          } else {
            const sourceMessages: Array<{
              id: string;
              encryptedPendingContent: string | null;
              subjects: { subjectId: string }[];
              reply?: { contactRef?: string | null; recipientEmail?: string | null; kind?: string | null } | null;
            }> = hasThreadMessagesArray ? msg.thread!.messages! : [msg];
            const decodedPayloads: Array<Record<string, unknown>> = [];
            const distinctLinkedSenders = new Set<string>();
            let linkedInvalid = false;

            for (const tm of sourceMessages) {
              const tmKind = safeTrim(tm.reply?.kind).toUpperCase();
              if (tm.reply && (tmKind !== 'REPLY' || !tm.reply.recipientEmail)) {
                linkedInvalid = true;
                break;
              }
              const hasCipher = Boolean(safeTrim(tm.encryptedPendingContent));
              const hasReplyEmail = Boolean(tm.reply?.recipientEmail);
              if (!hasCipher && !hasReplyEmail) {
                linkedInvalid = true;
                break;
              }
              if (hasCipher) {
                const dec = decryptJsonRecord(
                  this.crypto,
                  tenant.workspaceId,
                  tm.encryptedPendingContent,
                  PENDING_CONTENT_PURPOSE,
                );
                if (!dec.ok || !dec.value) {
                  linkedInvalid = true;
                  break;
                }
                decodedPayloads.push(dec.value);
              }
              if (tm.reply?.recipientEmail) {
                try {
                  const plain = this.crypto
                    ? this.crypto.decryptNullableField(
                        tenant.workspaceId,
                        tm.reply.recipientEmail,
                        OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL,
                      )
                    : tm.reply.recipientEmail;
                  const norm = normalizeEmail(plain);
                  if (!norm || isSharedOrRoleEmail(norm) ||
                      !matchesInboundSender(this.crypto, tenant.workspaceId, norm, tm.subjects)) {
                    linkedInvalid = true;
                    break;
                  }
                  distinctLinkedSenders.add(norm);
                } catch {
                  linkedInvalid = true;
                  break;
                }
              }
            }
            if (linkedInvalid) {
              mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
              continue;
            }
            if (decodedPayloads.length > 0) {
              const pendingCheck = inspectPendingInboundMailPayloads({
                originKind: attr?.originKind,
                isSharedSender: false,
                meta: metaDecoded.value,
                messagePayloads: decodedPayloads,
              });
              if (!pendingCheck.ok) {
                mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
                continue;
              }
              distinctLinkedSenders.add(pendingCheck.senderEmail);
            } else if (metaDecoded.value) {
              const metaCheck = inspectPendingInboundMailPayloads({
                originKind: attr?.originKind,
                isSharedSender: false,
                meta: metaDecoded.value,
                fallbackSenderEmail: [...distinctLinkedSenders][0] ?? null,
              });
              if (!metaCheck.ok) {
                mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
                continue;
              }
              distinctLinkedSenders.add(metaCheck.senderEmail);
            }
            if (distinctLinkedSenders.size !== 1) {
              mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
              continue;
            }
            senderEmail = [...distinctLinkedSenders][0]!;
          }

          const touch = msg.thread?.claimState === 'linked' ? msg.thread.touch : null;
          const snap = asRecord(touch?.delivery.qualifiedLead.snapshot);
          const validTouch =
            touch &&
            snap?.redacted !== true &&
            touch.delivery.qualifiedLead.leadId === touch.delivery.leadId
              ? touch
              : null;

          if (msg.thread?.claimState === 'linked' && !validTouch) {
            mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
            continue;
          }

          let outboundEmail: string | null = null;
          if (validTouch) {
            try {
              const plain = this.crypto
                ? this.crypto.decryptNullableField(
                    tenant.workspaceId,
                    validTouch.draft.recipientEmail,
                    OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL,
                  )
                : validTouch.draft.recipientEmail;
              outboundEmail = normalizeEmail(plain);
            } catch {
              mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
              continue;
            }
          }

          const attrQlId = normalizeContactAvatarUuid(attr?.qualifiedLeadId);
          const attrPbId = normalizeContactAvatarUuid(attr?.purchaseBuyerId);
          const attrCompanyId =
            normalizeContactAvatarUuid(attr?.buyerCompanyId) ??
            (attrQlId ? companyByAttrQl.get(attrQlId) : undefined) ??
            (attrPbId ? companyByAttrPb.get(attrPbId) : undefined) ??
            null;
          const expectsAttrCompany =
            attr?.targetKind === 'qualified_lead' ||
            attr?.targetKind === 'purchase_buyer' ||
            Boolean(attrQlId) ||
            Boolean(attrPbId);
          if (expectsAttrCompany && !attrCompanyId) {
            mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
            continue;
          }
          const touchCompanyId = normalizeContactAvatarUuid(validTouch?.delivery.engagement.buyerCompanyId);
          if (touchCompanyId && attrCompanyId && touchCompanyId !== attrCompanyId) {
            mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
            continue;
          }
          const buyerCompanyId = touchCompanyId ?? attrCompanyId ?? null;

          if (!senderEmail || isSharedOrRoleEmail(senderEmail)) {
            mailInfoByMessageId.set(mid, { buyerCompanyId, resolved: null, invalidOrConflict: true });
            continue;
          }

          if (validTouch) {
            if (!buyerCompanyId) {
              mailInfoByMessageId.set(mid, { buyerCompanyId: null, resolved: null, invalidOrConflict: true });
              continue;
            }
            const binding = resolveStrongPersonBinding({
              buyerCompanyId,
              touchContactId: normalizeContactAvatarUuid(validTouch.contactId),
              touchContactPointId: normalizeContactAvatarUuid(validTouch.contactPointId),
              draftContactRef: safeTrim(validTouch.draft.contactRef) || null,
              replyContactRef: safeTrim(msg.reply?.contactRef) || null,
            });
            if (binding.kind === 'conflict') {
              mailInfoByMessageId.set(mid, { buyerCompanyId, resolved: null, invalidOrConflict: true });
              continue;
            }
            if (binding.kind === 'person') {
              if (outboundEmail && senderEmail !== outboundEmail) {
                mailInfoByMessageId.set(mid, { buyerCompanyId, resolved: null, invalidOrConflict: true });
                continue;
              }
              mailInfoByMessageId.set(mid, {
                buyerCompanyId,
                resolved: {
                  kind: 'person',
                  contactId: binding.contactId,
                  contactPointId: binding.contactPointId,
                  senderEmail,
                },
                invalidOrConflict: false,
              });
            } else {
              mailInfoByMessageId.set(mid, {
                buyerCompanyId,
                resolved: {
                  kind: 'email',
                  contactId: null,
                  contactPointId: null,
                  senderEmail,
                },
                invalidOrConflict: false,
              });
            }
          } else {
            // Pending / offsite inbound message: company may come from thread attribution or unambiguous project buyer.
            mailInfoByMessageId.set(mid, {
              buyerCompanyId,
              resolved: {
                kind: 'email',
                contactId: null,
                contactPointId: null,
                senderEmail,
              },
              invalidOrConflict: false,
            });
          }
        }
      } catch {
        return [];
      }
    }

    const targets: PreparedPurchaseProjectAvatarTarget[] = [];
    for (const project of projects) {
      const candidateCompanies = new Set<string>();
      const buyerCid = normalizeContactAvatarUuid(project.buyerCanonicalId);
      if (buyerCid) candidateCompanies.add(buyerCid);

      const chatThreadIds = new Set<string>();
      const mailSources: PreparedPurchaseProjectMailSource[] = [];
      const seenMailMessages = new Set<string>();
      let invalidPersonalSource = false;

      for (const src of project.sources) {
        // A hidden mail source must neither identify a person nor change
        // the independent identity established by a different channel.
        if (src.origin === 'mail' && hiddenMailSourceIds.has(src.id.toLowerCase())) continue;
        const deliveryCid = normalizeContactAvatarUuid(src.deliveryBuyerCompanyId);
        if (deliveryCid) candidateCompanies.add(deliveryCid);

        if (src.origin === 'delivery') {
          if (!deliveryCid) {
            invalidPersonalSource = true;
            break;
          }
        } else if (src.origin === 'chat') {
          if (src.kind !== 'whatsapp') {
            invalidPersonalSource = true;
            break;
          }
          const tid = normalizeContactAvatarUuid(src.threadId);
          if (!tid) {
            invalidPersonalSource = true;
            break;
          }
          chatThreadIds.add(tid);
        } else if (src.origin === 'mail') {
          if (
            src.kind !== 'email' ||
            (src.summary !== 'INBOUND_MESSAGE' && src.summary !== 'OFFSITE_FIRST_INQUIRY')
          ) {
            invalidPersonalSource = true;
            break;
          }
          const mid = normalizeContactAvatarUuid(src.externalId);
          if (!mid) {
            invalidPersonalSource = true;
            break;
          }
          if (seenMailMessages.has(mid)) continue;
          seenMailMessages.add(mid);
          const info = mailInfoByMessageId.get(mid);
          if (info?.buyerCompanyId) candidateCompanies.add(info.buyerCompanyId);
          if (!info || info.invalidOrConflict || !info.resolved) {
            invalidPersonalSource = true;
            break;
          }
          mailSources.push(info.resolved);
        } else {
          invalidPersonalSource = true;
          break;
        }
      }

      if (invalidPersonalSource || candidateCompanies.size !== 1) continue;
      if (chatThreadIds.size === 0 && mailSources.length === 0) continue;

      targets.push({
        projectId: project.id,
        companyId: [...candidateCompanies][0]!,
        chatThreadIds: [...chatThreadIds],
        mailSources,
      });
    }

    return targets;
  }

  async hydratePurchaseProjectAvatars(
    tenant: AvatarReaderActor | null | undefined,
    targets: ReadonlyArray<PreparedPurchaseProjectAvatarTarget>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const out = new Map<string, ContactAvatarView | null>();
    if (!this.canReadPersonalAvatars(tenant) || targets.length === 0) return out;

    try {
      const allChatThreadIds = new Set<string>();
      for (const target of targets) {
        for (const tid of target.chatThreadIds) allChatThreadIds.add(tid);
      }
      const chatContexts = await this.loadSharedWhatsappConversationContexts(
        tenant.workspaceId,
        allChatThreadIds,
      );

      const viableTargets = targets.filter((target) =>
        target.chatThreadIds.every((tid) => {
          const ctx = chatContexts.get(tid);
          if (!ctx || ctx.hasConflict || !ctx.phoneDigits) return false;
          for (const convCid of ctx.companyIds) {
            if (convCid !== target.companyId) return false;
          }
          return ctx.manualBuyerNames.size <= 1 && ctx.manualCompanyNames.size <= 1;
        }),
      );
      if (viableTargets.length === 0) return out;

      const directories = await this.loadCompanyDirectories(
        tenant,
        viableTargets.map((t) => t.companyId),
      );

      for (const target of viableTargets) {
        const dir = directories.get(target.companyId);
        if (!dir) {
          out.set(target.projectId, null);
          continue;
        }

        const matchedByContactId = new Map<string, ContactAvatarView>();
        let unresolvedOrConflict = false;

        for (const tid of target.chatThreadIds) {
          const ctx = chatContexts.get(tid);
          const matched = ctx
            ? evaluateSharedWhatsappConversation(
                {
                  phoneDigits: ctx.phoneDigits,
                  companyIds: [target.companyId, ...ctx.companyIds],
                  knownCompanyNames: ctx.knownCompanyNames,
                  manualBuyerNames: ctx.manualBuyerNames,
                  manualCompanyNames: ctx.manualCompanyNames,
                  hasConflict: ctx.hasConflict,
                },
                directories,
              )
            : null;
          if (!matched) {
            unresolvedOrConflict = true;
            break;
          }
          matchedByContactId.set(matched.contactId, matched);
        }

        if (!unresolvedOrConflict) {
          for (const mail of target.mailSources) {
            const matched =
              mail.kind === 'person' && mail.contactId
                ? dir.matchContactPoint(mail.contactId, {
                    contactPointId: mail.contactPointId,
                    email: mail.senderEmail,
                  })
                : dir.matchUniqueEmail(mail.senderEmail);
            if (!matched) {
              unresolvedOrConflict = true;
              break;
            }
            matchedByContactId.set(matched.contactId, matched);
          }
        }

        if (!unresolvedOrConflict && matchedByContactId.size === 1) {
          out.set(target.projectId, [...matchedByContactId.values()][0]!);
        } else {
          out.set(target.projectId, null);
        }
      }
    } catch {
      // Upstream or channel DB failures must not disrupt purchase reads.
    }
    return out;
  }

  async resolveForPurchaseProjects(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    projects: ReadonlyArray<{
      id: string;
      buyerCanonicalId: string | null;
      sources: ReadonlyArray<{
        id: string;
        origin: string;
        kind: string;
        threadId: string | null;
        externalId: string;
        summary: string;
        deliveryBuyerCompanyId: string | null;
      }>;
    }>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const prepared = await this.preparePurchaseProjectTargetsTx(tx, tenant, projects);
    return this.hydratePurchaseProjectAvatars(tenant, prepared);
  }

  async preparePurchaseQuoteTargetsTx(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    quotes: ReadonlyArray<{
      id: string;
      projectId: string;
      buyerId: string;
      projectBuyerId: string | null;
      buyerCanonicalId: string | null;
      conversationId: string;
      recipientBindingHash: string;
    }>,
  ): Promise<PreparedPurchaseQuoteAvatarTarget[]> {
    if (!this.canReadPersonalAvatars(tenant) || quotes.length === 0) return [];
    if (typeof tx.purchaseLink?.findMany !== 'function') return [];

    const projectIds = [...new Set(quotes.map((q) => q.projectId))];
    const activeChatThreadsByProject = new Map<string, Set<string>>();
    const deliveryCanonicalsByProject = new Map<string, Set<string>>();
    const conflictedProjects = new Set<string>();

    try {
      const links = await tx.purchaseLink.findMany({
        where: {
          workspaceId: tenant.workspaceId,
          projectId: { in: projectIds },
          active: true,
        },
        select: {
          projectId: true,
          source: {
            select: {
              origin: true,
              kind: true,
              threadId: true,
              delivery: { select: { engagement: { select: { buyerCompanyId: true } } } },
            },
          },
        },
      });
      for (const link of links) {
        if (link.source.origin === 'chat' && link.source.kind === 'whatsapp') {
          const tid = normalizeContactAvatarUuid(link.source.threadId);
          if (tid) {
            addSetEntry(activeChatThreadsByProject, link.projectId, tid);
          }
        } else if (link.source.origin === 'delivery' && link.source.kind === 'delivery') {
          const cid = normalizeContactAvatarUuid(link.source.delivery?.engagement?.buyerCompanyId);
          if (cid) {
            addSetEntry(deliveryCanonicalsByProject, link.projectId, cid);
          } else {
            conflictedProjects.add(link.projectId);
          }
        }
      }
    } catch {
      return [];
    }

    const targets: PreparedPurchaseQuoteAvatarTarget[] = [];
    for (const q of quotes) {
      if (conflictedProjects.has(q.projectId)) continue;
      const convId = normalizeContactAvatarUuid(q.conversationId);
      if (!convId || !q.projectBuyerId || q.projectBuyerId !== q.buyerId) continue;
      if (!activeChatThreadsByProject.get(q.projectId)?.has(convId)) continue;

      const candidateCompanies = new Set<string>();
      const buyerCid = normalizeContactAvatarUuid(q.buyerCanonicalId);
      if (buyerCid) candidateCompanies.add(buyerCid);
      for (const cid of deliveryCanonicalsByProject.get(q.projectId) ?? []) {
        candidateCompanies.add(cid);
      }
      if (candidateCompanies.size !== 1) continue;

      targets.push({
        quoteId: q.id,
        companyId: [...candidateCompanies][0]!,
        conversationId: convId,
        recipientBindingHash: q.recipientBindingHash,
      });
    }
    return targets;
  }

  async hydratePurchaseQuoteAvatars(
    tenant: AvatarReaderActor | null | undefined,
    targets: ReadonlyArray<PreparedPurchaseQuoteAvatarTarget>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const out = new Map<string, ContactAvatarView | null>();
    if (!this.canReadPersonalAvatars(tenant) || targets.length === 0) return out;

    try {
      const chatContexts = await this.loadSharedWhatsappConversationContexts(
        tenant.workspaceId,
        targets.map((t) => t.conversationId),
      );
      const verifiedTargets: Array<{
        quoteId: string;
        companyId: string;
        ctx: SharedWhatsappConversationContext;
      }> = [];

      for (const target of targets) {
        const ctx = chatContexts.get(target.conversationId);
        if (
          !ctx ||
          ctx.hasConflict ||
          !ctx.phoneDigits ||
          ctx.recipientBindingHash !== target.recipientBindingHash ||
          ctx.manualBuyerNames.size > 1 ||
          ctx.manualCompanyNames.size > 1
        ) {
          out.set(target.quoteId, null);
          continue;
        }
        let companyConflict = false;
        for (const convCid of ctx.companyIds) {
          if (convCid !== target.companyId) {
            companyConflict = true;
            break;
          }
        }
        if (companyConflict) {
          out.set(target.quoteId, null);
          continue;
        }
        verifiedTargets.push({
          quoteId: target.quoteId,
          companyId: target.companyId,
          ctx,
        });
      }
      if (verifiedTargets.length === 0) return out;

      const directories = await this.loadCompanyDirectories(
        tenant,
        verifiedTargets.map((t) => t.companyId),
      );
      for (const item of verifiedTargets) {
        out.set(
          item.quoteId,
          evaluateSharedWhatsappConversation(
            {
              phoneDigits: item.ctx.phoneDigits,
              companyIds: [item.companyId, ...item.ctx.companyIds],
              knownCompanyNames: item.ctx.knownCompanyNames,
              manualBuyerNames: item.ctx.manualBuyerNames,
              manualCompanyNames: item.ctx.manualCompanyNames,
              hasConflict: item.ctx.hasConflict,
            },
            directories,
          ),
        );
      }
    } catch {
      // Upstream or channel DB failures must not disrupt quote reads.
    }
    return out;
  }

  async resolveForPurchaseQuotes(
    tx: Prisma.TransactionClient,
    tenant: AvatarReaderActor | null | undefined,
    quotes: ReadonlyArray<{
      id: string;
      projectId: string;
      buyerId: string;
      projectBuyerId: string | null;
      buyerCanonicalId: string | null;
      conversationId: string;
      recipientBindingHash: string;
    }>,
  ): Promise<Map<string, ContactAvatarView | null>> {
    const prepared = await this.preparePurchaseQuoteTargetsTx(tx, tenant, quotes);
    return this.hydratePurchaseQuoteAvatars(tenant, prepared);
  }
}
