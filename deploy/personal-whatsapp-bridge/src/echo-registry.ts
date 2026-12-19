import type { SendItemKind } from './send-plan.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { decryptBridgeValue, encryptBridgeValue } from './encrypted-auth-state.js';

export type EchoRegistryEntry = {
  deliveryId: string;
  itemIndex: number;
  generation: number;
  itemKind?: SendItemKind;
  peerIdentifiers: string[];
  recordedAt: string;
};

export type EchoDeliveryReceipt = EchoRegistryEntry & {
  platformMessageId: string;
};

export type UnknownDeliveryEntry = {
  deliveryId: string;
  generation: number;
  errorCode: string;
  recordedAt: string;
};

type PersistedEchoFile = {
  schemaVersion: 1 | 2;
  entries: Array<[string, EchoRegistryEntry | EchoDeliveryReceipt]>;
  unknownDeliveries?: Array<[string, UnknownDeliveryEntry]>;
};

const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_ENTRIES = 2_000;

function validIdentity(workspaceId: unknown, channelId: unknown): workspaceId is string {
  return typeof workspaceId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(workspaceId)
    && typeof channelId === 'string' && /^[A-Za-z0-9-]{1,120}$/.test(channelId);
}

function sessionKey(workspaceId: string, channelId: string): string {
  return `${workspaceId}:${channelId}`;
}

/**
 * Short-lived, per-session echo registry mapping outbound WhatsApp platformMessageId
 * to SaaS deliveryId + itemIndex.
 *
 * Updates are applied synchronously in memory before persisting encrypted JSON to disk,
 * eliminating the race where Baileys emits `messages.upsert` (fromMe=true) before the
 * HTTP response of `POST /v1/messages` returns.
 */
export class EncryptedEchoRegistry {
  private readonly root: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly bySession = new Map<string, Map<string, EchoDeliveryReceipt>>();
  private readonly unknownBySession = new Map<string, Map<string, UnknownDeliveryEntry>>();
  private readonly writeChains = new Map<string, Promise<void>>();
  private readonly restoredSessions = new Set<string>();
  private readonly restorePromises = new Map<string, Promise<void>>();
  private readonly unreadableSessions = new Set<string>();

  constructor(options: { root?: string; ttlMs?: number; maxEntries?: number } = {}) {
    this.root = resolve(options.root ?? process.env.SESSION_DATA_DIR ?? './var/sessions');
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  record(
    workspaceId: string,
    channelId: string,
    platformMessageId: string,
    entry: Omit<EchoRegistryEntry, 'recordedAt' | 'peerIdentifiers'> & { recordedAt?: string; peerIdentifiers?: string[] },
  ): void {
    if (!validIdentity(workspaceId, channelId) || !platformMessageId) return;
    const key = sessionKey(workspaceId, channelId);
    const map = this.ensureMap(key);
    this.pruneMap(map, Date.now());
    const itemKey = JSON.stringify([entry.deliveryId, entry.itemIndex]);
    if (map.has(itemKey)) return;
    map.set(itemKey, {
      ...entry,
      platformMessageId,
      peerIdentifiers: entry.peerIdentifiers ?? [],
      recordedAt: entry.recordedAt ?? new Date().toISOString(),
    });
    while (map.size > this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    this.enqueuePersist(workspaceId, channelId);
  }

  recordUnknownDelivery(
    workspaceId: string,
    channelId: string,
    deliveryId: string,
    entry: { generation: number; errorCode: string; recordedAt?: string },
  ): void {
    const trimmedDeliveryId = typeof deliveryId === 'string' ? deliveryId.trim() : '';
    if (!validIdentity(workspaceId, channelId) || !trimmedDeliveryId) return;
    const key = sessionKey(workspaceId, channelId);
    const map = this.ensureUnknownMap(key);
    this.pruneUnknownMap(map, Date.now());
    if (map.has(trimmedDeliveryId)) map.delete(trimmedDeliveryId);
    map.set(trimmedDeliveryId, {
      deliveryId: trimmedDeliveryId,
      generation: entry.generation,
      errorCode: entry.errorCode || 'DELIVERY_RESULT_UNKNOWN',
      recordedAt: entry.recordedAt ?? new Date().toISOString(),
    });
    while (map.size > this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    this.enqueuePersist(workspaceId, channelId);
  }

  lookup(
    workspaceId: string,
    channelId: string,
    platformMessageId: string,
    generation: number,
    peers: string[],
    nowMs = Date.now(),
  ): EchoDeliveryReceipt | 'conflict' | undefined {
    if (!validIdentity(workspaceId, channelId) || !platformMessageId) return undefined;
    const map = this.bySession.get(sessionKey(workspaceId, channelId));
    if (!map) return undefined;
    this.pruneMap(map, nowMs);
    let match: EchoDeliveryReceipt | undefined;
    for (const entry of map.values()) {
      if (entry.generation !== generation || entry.platformMessageId !== platformMessageId) continue;
      if (!entry.peerIdentifiers.some(peer => peers.includes(peer))) continue;
      // A shared alias cannot override conflicting evidence in the other address family.
      if (entry.peerIdentifiers.some(peer =>
        peers.some(candidate => peer.split('@')[1] === candidate.split('@')[1] && !entry.peerIdentifiers.includes(candidate)),
      )) return 'conflict';
      if (match) return 'conflict';
      match = entry;
    }
    return match;
  }

  findByDeliveryId(
    workspaceId: string,
    channelId: string,
    deliveryId: string,
    nowMs = Date.now(),
  ): EchoDeliveryReceipt[] {
    const trimmedDeliveryId = typeof deliveryId === 'string' ? deliveryId.trim() : '';
    if (!validIdentity(workspaceId, channelId) || !trimmedDeliveryId) return [];
    const map = this.bySession.get(sessionKey(workspaceId, channelId));
    if (!map) return [];
    const beforeSize = map.size;
    this.pruneMap(map, nowMs);
    if (map.size !== beforeSize) {
      this.enqueuePersist(workspaceId, channelId);
    }
    const matches: EchoDeliveryReceipt[] = [];
    for (const entry of map.values()) {
      if (entry.deliveryId === trimmedDeliveryId) matches.push(entry);
    }
    matches.sort((a, b) => (
      a.itemIndex - b.itemIndex
      || a.recordedAt.localeCompare(b.recordedAt)
      || a.platformMessageId.localeCompare(b.platformMessageId)
    ));
    return matches;
  }

  lookupUnknownDelivery(
    workspaceId: string,
    channelId: string,
    deliveryId: string,
    nowMs = Date.now(),
  ): UnknownDeliveryEntry | undefined {
    const trimmedDeliveryId = typeof deliveryId === 'string' ? deliveryId.trim() : '';
    if (!validIdentity(workspaceId, channelId) || !trimmedDeliveryId) return undefined;
    const map = this.unknownBySession.get(sessionKey(workspaceId, channelId));
    if (!map) return undefined;
    const entry = map.get(trimmedDeliveryId);
    if (!entry) return undefined;
    const recordedMs = Date.parse(entry.recordedAt);
    if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) {
      map.delete(trimmedDeliveryId);
      this.enqueuePersist(workspaceId, channelId);
      return undefined;
    }
    return entry;
  }

  isUnreadable(workspaceId: string, channelId: string): boolean {
    if (!validIdentity(workspaceId, channelId)) return false;
    return this.unreadableSessions.has(sessionKey(workspaceId, channelId));
  }

  async ensureRestored(workspaceId: string, channelId: string): Promise<void> {
    if (!validIdentity(workspaceId, channelId)) return;
    const key = sessionKey(workspaceId, channelId);
    if (this.restoredSessions.has(key)) return;
    const inFlight = this.restorePromises.get(key);
    if (inFlight) {
      await inFlight;
      return;
    }
    const promise = this.restore(workspaceId, channelId).finally(() => {
      if (this.restorePromises.get(key) === promise) {
        this.restorePromises.delete(key);
      }
    });
    this.restorePromises.set(key, promise);
    await promise;
  }

  async flush(workspaceId: string, channelId: string): Promise<void> {
    const chain = this.writeChains.get(sessionKey(workspaceId, channelId));
    if (chain) await chain;
  }

  async restore(workspaceId: string, channelId: string): Promise<void> {
    if (!validIdentity(workspaceId, channelId)) return;
    const key = sessionKey(workspaceId, channelId);
    const file = this.fileFor(workspaceId, channelId);
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === 'ENOENT') {
        this.unreadableSessions.delete(key);
      } else {
        // Non-ENOENT read error (e.g. EACCES/EIO): fail closed so existing receipts cannot be bypassed.
        this.unreadableSessions.add(key);
      }
      this.restoredSessions.add(key);
      return;
    }
    try {
      const parsed = JSON.parse(decryptBridgeValue(raw)) as PersistedEchoFile;
      if (
        (parsed?.schemaVersion !== 1 && parsed?.schemaVersion !== 2)
        || !Array.isArray(parsed.entries)
        || (parsed.unknownDeliveries !== undefined && !Array.isArray(parsed.unknownDeliveries))
      ) {
        this.unreadableSessions.add(key);
        this.restoredSessions.add(key);
        return;
      }
      const map = this.ensureMap(key);
      const nowMs = Date.now();
      let hadMalformedEntry = false;
      for (const pair of parsed.entries) {
        if (!Array.isArray(pair) || pair.length !== 2) {
          hadMalformedEntry = true;
          continue;
        }
        const [key, value] = pair;
        const platformMessageId = parsed.schemaVersion === 1 ? key
          : value && 'platformMessageId' in value ? value.platformMessageId : null;
        if (
          typeof platformMessageId !== 'string' || !platformMessageId
          || !value || typeof value !== 'object'
          || typeof value.deliveryId !== 'string' || !value.deliveryId
          || !Number.isInteger(value.itemIndex) || value.itemIndex < 0
          || !Number.isSafeInteger(value.generation)
          || typeof value.recordedAt !== 'string'
          || (parsed.schemaVersion === 2 && (!Array.isArray(value.peerIdentifiers)
            || !value.peerIdentifiers.every(peer => typeof peer === 'string')))
        ) {
          hadMalformedEntry = true;
          continue;
        }
        const recordedMs = Date.parse(value.recordedAt);
        if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) continue;
        const itemKey = JSON.stringify([value.deliveryId, value.itemIndex]);
        if (!map.has(itemKey)) {
          map.set(itemKey, {
            ...value,
            platformMessageId,
            peerIdentifiers: parsed.schemaVersion === 1 ? [] : value.peerIdentifiers,
          });
        } else {
          hadMalformedEntry = true;
        }
      }
      while (map.size > this.maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }

      if (Array.isArray(parsed.unknownDeliveries)) {
        const unknownMap = this.ensureUnknownMap(key);
        for (const pair of parsed.unknownDeliveries) {
          if (!Array.isArray(pair) || pair.length !== 2) {
            hadMalformedEntry = true;
            continue;
          }
          const [deliveryId, value] = pair;
          if (
            typeof deliveryId !== 'string' || !deliveryId.trim()
            || !value || typeof value !== 'object'
            || typeof value.deliveryId !== 'string' || value.deliveryId !== deliveryId
            || !Number.isSafeInteger(value.generation)
            || typeof value.errorCode !== 'string' || !value.errorCode
            || typeof value.recordedAt !== 'string'
          ) {
            hadMalformedEntry = true;
            continue;
          }
          const recordedMs = Date.parse(value.recordedAt);
          if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) continue;
          if (!unknownMap.has(deliveryId)) {
            unknownMap.set(deliveryId, value);
          }
        }
        while (unknownMap.size > this.maxEntries) {
          const oldest = unknownMap.keys().next().value;
          if (oldest === undefined) break;
          unknownMap.delete(oldest);
        }
      }

      if (hadMalformedEntry) {
        // Keep valid entries in memory for echo matching, but fail closed on outbound dedupe
        // and refuse to overwrite the persisted ciphertext on disk.
        this.unreadableSessions.add(key);
      } else {
        this.unreadableSessions.delete(key);
      }
      this.restoredSessions.add(key);
    } catch {
      // Unreadable ciphertext: fail closed without leaking key/file details, and preserve disk file.
      this.unreadableSessions.add(key);
      this.restoredSessions.add(key);
    }
  }

  async clearSession(workspaceId: string, channelId: string): Promise<void> {
    if (!validIdentity(workspaceId, channelId)) return;
    const key = sessionKey(workspaceId, channelId);
    const restoring = this.restorePromises.get(key);
    if (restoring) await restoring.catch(() => undefined);
    this.restorePromises.delete(key);
    this.bySession.delete(key);
    this.unknownBySession.delete(key);
    this.unreadableSessions.delete(key);
    this.restoredSessions.delete(key);
    const pending = this.writeChains.get(key);
    this.writeChains.delete(key);
    if (pending) await pending.catch(() => undefined);
    await rm(this.fileFor(workspaceId, channelId), { force: true }).catch(() => undefined);
  }

  async clearAll(): Promise<void> {
    const keys = new Set<string>([
      ...this.bySession.keys(),
      ...this.unknownBySession.keys(),
      ...this.unreadableSessions.keys(),
      ...this.restoredSessions.keys(),
    ]);
    const restoring = [...this.restorePromises.values()];
    const pending = [...this.writeChains.values()];
    this.restorePromises.clear();
    this.bySession.clear();
    this.unknownBySession.clear();
    this.unreadableSessions.clear();
    this.restoredSessions.clear();
    this.writeChains.clear();
    await Promise.all([
      ...restoring.map((p) => p.catch(() => undefined)),
      ...pending.map((p) => p.catch(() => undefined)),
    ]);
    await Promise.all([...keys].map(async (key) => {
      const idx = key.indexOf(':');
      if (idx <= 0) return;
      const workspaceId = key.slice(0, idx);
      const channelId = key.slice(idx + 1);
      if (validIdentity(workspaceId, channelId)) {
        await rm(this.fileFor(workspaceId, channelId), { force: true }).catch(() => undefined);
      }
    }));
  }

  private ensureMap(key: string): Map<string, EchoDeliveryReceipt> {
    let map = this.bySession.get(key);
    if (!map) {
      map = new Map();
      this.bySession.set(key, map);
    }
    return map;
  }

  private ensureUnknownMap(key: string): Map<string, UnknownDeliveryEntry> {
    let map = this.unknownBySession.get(key);
    if (!map) {
      map = new Map();
      this.unknownBySession.set(key, map);
    }
    return map;
  }

  private pruneMap(map: Map<string, EchoDeliveryReceipt>, nowMs: number): void {
    for (const [id, entry] of map) {
      const recordedMs = Date.parse(entry.recordedAt);
      if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) {
        map.delete(id);
      }
    }
  }

  private pruneUnknownMap(map: Map<string, UnknownDeliveryEntry>, nowMs: number): void {
    for (const [id, entry] of map) {
      const recordedMs = Date.parse(entry.recordedAt);
      if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) {
        map.delete(id);
      }
    }
  }

  private fileFor(workspaceId: string, channelId: string): string {
    const directory = resolve(this.root, workspaceId, channelId);
    if (!directory.startsWith(`${this.root}${sep}`)) throw new Error('invalid echo registry path');
    return resolve(directory, 'echo-registry.enc');
  }

  private enqueuePersist(workspaceId: string, channelId: string): void {
    const key = sessionKey(workspaceId, channelId);
    if (this.unreadableSessions.has(key)) return;
    const previous = this.writeChains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      if (this.unreadableSessions.has(key)) return;
      const map = this.bySession.get(key);
      const unknownMap = this.unknownBySession.get(key);
      if (!map && !unknownMap) return;
      const nowMs = Date.now();
      if (map) this.pruneMap(map, nowMs);
      if (unknownMap) this.pruneUnknownMap(unknownMap, nowMs);
      const unknownEntries = unknownMap ? [...unknownMap.entries()] : [];
      const payload: PersistedEchoFile = {
        schemaVersion: 2,
        entries: map ? [...map.entries()] : [],
        ...(unknownEntries.length > 0 ? { unknownDeliveries: unknownEntries } : {}),
      };
      const file = this.fileFor(workspaceId, channelId);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}.tmp`;
      await writeFile(temp, encryptBridgeValue(JSON.stringify(payload)), { mode: 0o600 });
      await rename(temp, file);
    }).catch(() => undefined);
    this.writeChains.set(key, next);
  }
}
