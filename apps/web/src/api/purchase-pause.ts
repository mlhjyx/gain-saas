import { communicationHeaders } from '#/api/communication';
import { resolveCommitmentDeadline } from '#/api/communication-commitment';
import { requestClient } from '#/api/request';
import { newAttemptId } from '#/utils/attempt-id';

export const MAIL_PAUSE_REASON_MIN = 1;
export const MAIL_PAUSE_REASON_MAX = 200;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HEX64_RE = /^[0-9a-f]{64}$/;
const UTC_ISO_MS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const UTC_ISO_ANY_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

export interface MailPauseTarget {
  jobId: string;
  projectId: string;
  originalId: string;
  draftId: string;
  buyerId: string;
  contactId: string;
  sellerId: string;
  revision: number;
  subject: string;
  contactLabel: string;
  projectLabel: string;
  otherPending: number;
  version: string;
}

export interface MailPausePreviewResult {
  targets: MailPauseTarget[];
}

export interface MailPauseSubmitRequest {
  requestId: string;
  jobId: string;
  version: string;
  confirmed: true;
  reason: string;
  nextAt: string;
  timeZone: string;
}

export interface MailPauseReceipt {
  status: 'paused';
  jobId: string;
  requestId: string;
  version: string;
  receiptId: string;
  confirmedAt: string;
  affectedJobIds: [string];
}

export type MailPauseErrorKind = 'conflict' | 'forbidden' | 'not_found' | 'unknown' | 'validation';

export type ResolvedMailPauseNextAt =
  | { ok: true; date: Date; iso: string }
  | { ok: false; reason: 'dst_gap' | 'empty' | 'invalid' | 'invalid_zone' | 'past' };

function requestOptions() {
  return { headers: communicationHeaders(), silentErrorToast: true };
}

function endpointOf(conversationId: string): string {
  const id = conversationId.trim();
  if (!id) throw new Error('INVALID_CONVERSATION_ID');
  return `/channels/chat/conversations/${encodeURIComponent(id)}/mail-pause`;
}

export function newMailPauseRequestId(): string {
  return newAttemptId().toLowerCase();
}

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function isUuidV4(value: unknown): value is string {
  return typeof value === 'string' && UUID_V4_RE.test(value);
}

export function isHex64Version(value: unknown): value is string {
  return typeof value === 'string' && HEX64_RE.test(value);
}

export function isValidUtcIsoMs(value: unknown): value is string {
  return typeof value === 'string' && UTC_ISO_MS_RE.test(value) && Number.isFinite(Date.parse(value));
}

export function isValidUtcIso(value: unknown): value is string {
  return typeof value === 'string' && UTC_ISO_ANY_RE.test(value) && Number.isFinite(Date.parse(value));
}

export function isValidIanaTimeZone(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: value }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function resolveMailPauseNextAt(
  localDateTime: string,
  timeZone: string,
  nowMs = Date.now(),
): ResolvedMailPauseNextAt {
  const resolved = resolveCommitmentDeadline(localDateTime, timeZone);
  if (!resolved.ok) return resolved;
  if (!isValidUtcIsoMs(resolved.iso)) return { ok: false, reason: 'invalid' };
  if (resolved.date.getTime() <= nowMs) return { ok: false, reason: 'past' };
  return resolved;
}

export function isValidMailPauseTarget(value: unknown): value is MailPauseTarget {
  if (!value || typeof value !== 'object') return false;
  const t = value as Record<string, unknown>;
  return (
    isUuid(t.jobId) &&
    isUuid(t.projectId) &&
    isUuid(t.originalId) &&
    isUuid(t.draftId) &&
    isUuid(t.buyerId) &&
    isUuid(t.contactId) &&
    isUuid(t.sellerId) &&
    typeof t.revision === 'number' &&
    Number.isInteger(t.revision) &&
    t.revision >= 0 &&
    typeof t.subject === 'string' &&
    t.subject.trim().length > 0 &&
    typeof t.contactLabel === 'string' &&
    t.contactLabel.trim().length > 0 &&
    typeof t.projectLabel === 'string' &&
    t.projectLabel.trim().length > 0 &&
    typeof t.otherPending === 'number' &&
    Number.isInteger(t.otherPending) &&
    t.otherPending >= 0 &&
    isHex64Version(t.version)
  );
}

export function parseMailPausePreview(raw: unknown): MailPausePreviewResult | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.targets)) return null;
  const seen = new Set<string>();
  const targets: MailPauseTarget[] = [];
  for (const item of obj.targets) {
    if (!isValidMailPauseTarget(item)) return null;
    if (seen.has(item.jobId)) return null;
    seen.add(item.jobId);
    targets.push({
      jobId: item.jobId,
      projectId: item.projectId,
      originalId: item.originalId,
      draftId: item.draftId,
      buyerId: item.buyerId,
      contactId: item.contactId,
      sellerId: item.sellerId,
      revision: item.revision,
      subject: item.subject,
      contactLabel: item.contactLabel,
      projectLabel: item.projectLabel,
      otherPending: item.otherPending,
      version: item.version,
    });
  }
  return { targets };
}

export function validateMailPauseSubmitRequest(
  input: unknown,
  options: { requireFuture?: boolean; nowMs?: number } = {},
): MailPauseSubmitRequest | null {
  if (!input || typeof input !== 'object') return null;
  const v = input as Record<string, unknown>;
  if (!isUuidV4(v.requestId)) return null;
  if (!isUuid(v.jobId)) return null;
  if (!isHex64Version(v.version)) return null;
  if (v.confirmed !== true) return null;
  if (typeof v.reason !== 'string') return null;
  const reason = v.reason.trim();
  if (reason.length < MAIL_PAUSE_REASON_MIN || reason.length > MAIL_PAUSE_REASON_MAX) return null;
  if (!isValidUtcIsoMs(v.nextAt)) return null;
  const requireFuture = options.requireFuture !== false;
  if (requireFuture && Date.parse(v.nextAt) <= (options.nowMs ?? Date.now())) return null;
  if (!isValidIanaTimeZone(v.timeZone)) return null;
  return {
    requestId: v.requestId,
    jobId: v.jobId,
    version: v.version,
    confirmed: true,
    reason,
    nextAt: v.nextAt,
    timeZone: v.timeZone,
  };
}

export function verifyMailPauseReceipt(
  raw: unknown,
  expected: { jobId: string; requestId: string; version: string },
): MailPauseReceipt | null {
  if (!raw || typeof raw !== 'object') return null;
  if (!isUuid(expected.jobId) || !isUuidV4(expected.requestId) || !isHex64Version(expected.version)) {
    return null;
  }
  const r = raw as Record<string, unknown>;
  if (r.status !== 'paused') return null;
  if (r.jobId !== expected.jobId) return null;
  if (r.requestId !== expected.requestId) return null;
  if (r.version !== expected.version) return null;
  if (!isUuid(r.receiptId)) return null;
  if (!isValidUtcIso(r.confirmedAt)) return null;
  if (
    !Array.isArray(r.affectedJobIds) ||
    r.affectedJobIds.length !== 1 ||
    r.affectedJobIds[0] !== expected.jobId
  ) {
    return null;
  }
  return {
    status: 'paused',
    jobId: r.jobId,
    requestId: r.requestId,
    version: r.version,
    receiptId: r.receiptId,
    confirmedAt: r.confirmedAt,
    affectedJobIds: [r.jobId],
  };
}

export function classifyMailPauseError(error: unknown): MailPauseErrorKind {
  const e = error as {
    status?: number;
    statusCode?: number;
    response?: { status?: number };
  };
  const status = e?.response?.status ?? e?.status ?? e?.statusCode;
  if (status === 401 || status === 403) return 'forbidden';
  if (status === 404) return 'not_found';
  if (status === 409) return 'conflict';
  if (status === 400 || status === 422) return 'validation';
  return 'unknown';
}

export async function previewMailPauseTargets(
  conversationId: string,
): Promise<MailPausePreviewResult> {
  const raw = await requestClient.get<unknown>(endpointOf(conversationId), requestOptions());
  const parsed = parseMailPausePreview(raw);
  if (!parsed) {
    const err = new Error('MAIL_PAUSE_INVALID_PREVIEW');
    throw err;
  }
  return parsed;
}

export async function submitMailPause(
  conversationId: string,
  input: MailPauseSubmitRequest,
  options: { requireFuture?: boolean; nowMs?: number } = {},
): Promise<MailPauseReceipt> {
  const payload = validateMailPauseSubmitRequest(input, options);
  if (!payload) {
    const err = new Error('MAIL_PAUSE_INVALID_REQUEST') as Error & { status?: number };
    err.status = 422;
    throw err;
  }
  const raw = await requestClient.post<unknown>(endpointOf(conversationId), payload, requestOptions());
  const receipt = verifyMailPauseReceipt(raw, payload);
  if (!receipt) {
    const err = new Error('MAIL_PAUSE_RECEIPT_MISMATCH');
    throw err;
  }
  return receipt;
}
