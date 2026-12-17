import { communicationHeaders } from '#/api/communication';
import { requestClient } from '#/api/request';
import { newAttemptId } from '#/utils/attempt-id';

export interface CommitmentCandidateRequest {
  requestId: string;
  startedAt: string;
  messageId: string;
  version: string;
}

export interface CommitmentCandidate {
  kind: 'candidate';
  quote: string;
  note: string;
  dateHint: string | null;
  proof: string;
  expiresAt: string;
}

export type CommitmentCandidateResult = { kind: 'none' } | CommitmentCandidate;

export interface CommitmentReminderRequest {
  requestId: string;
  messageId: string;
  version: string;
  proof: string;
  expiresAt: string;
  confirmed: true;
  dueAt: string;
  timeZone: string;
  note: string;
}

export interface CommitmentReminderResult {
  id: string;
}

export type CommitmentErrorKind =
  | 'expired'
  | 'failed'
  | 'quota'
  | 'revoked'
  | 'source_changed'
  | 'timeout';

export type ResolvedCommitmentDeadline =
  | { ok: true; date: Date; iso: string }
  | { ok: false; reason: 'dst_gap' | 'empty' | 'invalid' | 'invalid_zone' };

const LOCAL_DATETIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

function requestOptions() {
  return { headers: communicationHeaders(), silentErrorToast: true };
}

export function newCommitmentRequestId(): string {
  return newAttemptId().toLowerCase();
}

export function extractCommitmentCandidate(
  conversationId: string,
  input: {
    messageId: string;
    version: string;
    requestId?: string;
    startedAt?: string;
  },
): Promise<CommitmentCandidateResult> {
  const payload: CommitmentCandidateRequest = {
    requestId: (input.requestId ?? newCommitmentRequestId()).toLowerCase(),
    startedAt: input.startedAt ?? new Date().toISOString(),
    messageId: input.messageId,
    version: input.version,
  };
  return requestClient.post<CommitmentCandidateResult>(
    `/channels/chat/conversations/${encodeURIComponent(conversationId)}/commitment-candidate`,
    payload,
    requestOptions(),
  );
}

export function createCommitmentReminder(
  conversationId: string,
  input: CommitmentReminderRequest,
): Promise<CommitmentReminderResult> {
  const payload: CommitmentReminderRequest = {
    requestId: input.requestId,
    messageId: input.messageId,
    version: input.version,
    proof: input.proof,
    expiresAt: input.expiresAt,
    confirmed: true,
    dueAt: input.dueAt,
    timeZone: input.timeZone,
    note: input.note,
  };
  return requestClient.post<CommitmentReminderResult>(
    `/channels/chat/conversations/${encodeURIComponent(conversationId)}/commitment-reminder`,
    payload,
    requestOptions(),
  );
}

export function isValidCandidatePayload(value: unknown): value is CommitmentCandidate {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.kind === 'candidate' &&
    typeof v.quote === 'string' &&
    v.quote.trim().length > 0 &&
    typeof v.note === 'string' &&
    (v.dateHint === null || typeof v.dateHint === 'string') &&
    typeof v.proof === 'string' &&
    v.proof.trim().length > 0 &&
    typeof v.expiresAt === 'string' &&
    Number.isFinite(Date.parse(v.expiresAt))
  );
}

export function classifyCommitmentError(error: unknown): CommitmentErrorKind {
  const e = error as {
    code?: string;
    status?: number;
    statusCode?: number;
    response?: { status?: number; data?: { error?: { code?: string } } };
  };
  const status = e?.response?.status ?? e?.status ?? e?.statusCode;
  const code = String(e?.response?.data?.error?.code ?? e?.code ?? '');

  if (status === 401 || status === 403 || status === 404) return 'revoked';
  if (/unauthori[sz]ed|forbidden|revoked|disabled|not_found/i.test(code)) return 'revoked';
  if (status === 410 || /expired|gone/i.test(code)) return 'expired';
  if (
    status === 409 ||
    status === 422 ||
    /source_changed|version|conflict|stale|proof|mismatch|ineligible/i.test(code)
  ) {
    return 'source_changed';
  }
  if (status === 429 || /quota|limit|rate|budget/i.test(code)) return 'quota';
  if (status === 408 || status === 504 || /timeout/i.test(code)) return 'timeout';
  return 'failed';
}

export function isTerminalCommitmentError(
  kind: CommitmentErrorKind,
): kind is 'expired' | 'revoked' | 'source_changed' {
  return kind === 'revoked' || kind === 'expired' || kind === 'source_changed';
}

function getZonedParts(date: Date, formatter: Intl.DateTimeFormat) {
  const parts = formatter.formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value);
  const rawHour = read('hour');
  return {
    year: read('year'),
    month: read('month'),
    day: read('day'),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: read('minute'),
    second: read('second'),
  };
}

/**
 * Resolves a wall-clock YYYY-MM-DDTHH:mm string in the given IANA timeZone to a UTC instant.
 * Rejects invalid calendar dates, invalid IANA zones, and DST spring-forward gaps.
 */
export function resolveCommitmentDeadline(
  localDateTime: string,
  timeZone: string,
): ResolvedCommitmentDeadline {
  const trimmed = localDateTime.trim();
  if (!trimmed) return { ok: false, reason: 'empty' };

  const match = LOCAL_DATETIME_RE.exec(trimmed);
  if (!match) return { ok: false, reason: 'invalid' };

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);

  const wallUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const check = new Date(wallUtcMs);
  if (
    !Number.isFinite(wallUtcMs) ||
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() + 1 !== month ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute
  ) {
    return { ok: false, reason: 'invalid' };
  }

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    // Validate timezone immediately.
    formatter.formatToParts(check);
  } catch {
    return { ok: false, reason: 'invalid_zone' };
  }

  const offsetAt = (instantMs: number) => {
    const p = getZonedParts(new Date(instantMs), formatter);
    const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
    return asUtc - instantMs;
  };

  const t0 = wallUtcMs - offsetAt(wallUtcMs);
  const t1 = wallUtcMs - offsetAt(t0);
  const probes = [
    t0,
    t1,
    wallUtcMs - offsetAt(t1),
    wallUtcMs - offsetAt(wallUtcMs - 3 * 3_600_000),
    wallUtcMs - offsetAt(wallUtcMs + 3 * 3_600_000),
    wallUtcMs - offsetAt(wallUtcMs - 14 * 3_600_000),
    wallUtcMs - offsetAt(wallUtcMs + 14 * 3_600_000),
  ];

  const validInstants = new Set<number>();
  for (const candidateMs of probes) {
    if (!Number.isFinite(candidateMs)) continue;
    const p = getZonedParts(new Date(candidateMs), formatter);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute &&
      p.second === 0
    ) {
      validInstants.add(candidateMs);
    }
  }

  if (validInstants.size === 0) {
    return { ok: false, reason: 'dst_gap' };
  }

  // For fall-back folds (2 matches), pick the earliest occurrence deterministically.
  const bestMs = Math.min(...validInstants);
  const date = new Date(bestMs);
  return { ok: true, date, iso: date.toISOString() };
}
