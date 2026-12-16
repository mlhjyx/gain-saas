import { createHmac } from 'node:crypto';
import { jidNormalizedUser } from '@whiskeysockets/baileys';
import { isFilteredJid, normalizeLidJid, normalizePhoneJid } from './inbound-message.js';

export type FromMeEligibilityPayload = {
  accountId: string;
  generation: number;
  sender: string;
  senderAlt: string | null;
  peerPhoneJid: string | null;
  peerLid: string | null;
};

export type FromMeEligibilityOptions = {
  webhookUrl: string;
  secret: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
};

const DEFAULT_ELIGIBILITY_TIMEOUT_MS = 3_000;
const DEFAULT_MAX_VERIFIED_PEERS = 10_000;

export function canonicalizePeerIdentifiers(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  for (const raw of values) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || isFilteredJid(trimmed)) continue;

    const phoneJid = normalizePhoneJid(trimmed);
    if (phoneJid) {
      seen.add(phoneJid);
      continue;
    }

    const lidJid = normalizeLidJid(trimmed);
    if (lidJid) {
      seen.add(lidJid);
      continue;
    }

    const plainDigits = /^\+?([1-9]\d{6,14})$/.exec(trimmed)?.[1];
    if (plainDigits) {
      seen.add(`${plainDigits}@s.whatsapp.net`);
      continue;
    }

    if (trimmed.includes('@')) {
      const normalized = jidNormalizedUser(trimmed).trim().toLowerCase();
      if (normalized && !isFilteredJid(normalized)) {
        seen.add(normalized);
      }
    }
  }
  return [...seen];
}

/**
 * In-memory, per-session cache of peers already confirmed to belong to an
 * active business conversation for a specific `(accountId, generation)`.
 * Automatically resets whenever `accountId` or `generation` changes, and
 * must be cleared on logout, rescan, disconnect, or platform disable.
 */
export class VerifiedBusinessPeerCache {
  private accountId: string;
  private generation: number;
  private readonly maxEntries: number;
  private readonly peers = new Set<string>();

  constructor(accountId: string, generation: number, maxEntries = DEFAULT_MAX_VERIFIED_PEERS) {
    this.accountId = accountId;
    this.generation = generation;
    this.maxEntries = maxEntries;
  }

  hasAny(accountId: string, generation: number, candidates: Array<string | null | undefined>): boolean {
    this.ensureScope(accountId, generation);
    const canonical = canonicalizePeerIdentifiers(candidates);
    for (const id of canonical) {
      if (this.peers.has(id)) return true;
    }
    return false;
  }

  add(accountId: string, generation: number, candidates: Array<string | null | undefined>): void {
    this.ensureScope(accountId, generation);
    const canonical = canonicalizePeerIdentifiers(candidates);
    for (const id of canonical) {
      if (this.peers.has(id)) this.peers.delete(id);
      this.peers.add(id);
      while (this.peers.size > this.maxEntries) {
        const oldest = this.peers.values().next().value;
        if (oldest === undefined) break;
        this.peers.delete(oldest);
      }
    }
  }

  clear(): void {
    this.peers.clear();
  }

  size(): number {
    return this.peers.size;
  }

  private ensureScope(accountId: string, generation: number): void {
    if (this.accountId !== accountId || this.generation !== generation) {
      this.peers.clear();
      this.accountId = accountId;
      this.generation = generation;
    }
  }
}

export function buildFromMeEligibilityUrl(webhookUrl: string): string | null {
  const trimmed = webhookUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, '')}/from-me-eligibility`;
    return parsed.toString();
  } catch {
    return `${trimmed.replace(/\/+$/, '')}/from-me-eligibility`;
  }
}

/**
 * Lightweight, fail-closed business-conversation precheck for `fromMe: true`
 * messages. Sends ONLY peer identifiers (never message text, pushName,
 * attachments, or media metadata) to `POST ${webhookBase}/from-me-eligibility`.
 */
export async function checkFromMeEligibility(
  payload: FromMeEligibilityPayload,
  options: FromMeEligibilityOptions,
): Promise<boolean> {
  const url = buildFromMeEligibilityUrl(options.webhookUrl);
  if (!url || !options.secret) return false;

  const bodyObject: FromMeEligibilityPayload = {
    accountId: payload.accountId,
    generation: payload.generation,
    sender: payload.sender,
    senderAlt: payload.senderAlt,
    peerPhoneJid: payload.peerPhoneJid,
    peerLid: payload.peerLid,
  };
  const body = Buffer.from(JSON.stringify(bodyObject));
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', options.secret)
    .update(`${timestamp}.`)
    .update(body)
    .digest('hex');

  const controller = new AbortController();
  const timeoutMs = options.timeoutMs ?? DEFAULT_ELIGIBILITY_TIMEOUT_MS;
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const fetchFn = options.fetchImpl ?? fetch;
    const response = await fetchFn(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-bridge-timestamp': timestamp,
        'x-bridge-signature': signature,
      },
      body,
      signal: controller.signal,
    });
    if (response.status !== 200) return false;
    const parsed = await response.json().catch(() => null) as { data?: { eligible?: unknown } } | null;
    return parsed?.data?.eligible === true;
  } catch {
    // Fail-closed on network error, timeout, or malformed response.
    return false;
  } finally {
    clearTimeout(timer);
  }
}
