import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { decryptBridgeValue, encryptBridgeValue } from './encrypted-auth-state.js';

export type EchoRegistryEntry = {
  deliveryId: string;
  itemIndex: number;
  generation: number;
  recordedAt: string;
};

type PersistedEchoFile = {
  schemaVersion: 1;
  entries: Array<[string, EchoRegistryEntry]>;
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
  private readonly bySession = new Map<string, Map<string, EchoRegistryEntry>>();
  private readonly writeChains = new Map<string, Promise<void>>();

  constructor(options: { root?: string; ttlMs?: number; maxEntries?: number } = {}) {
    this.root = resolve(options.root ?? process.env.SESSION_DATA_DIR ?? './var/sessions');
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  record(
    workspaceId: string,
    channelId: string,
    platformMessageId: string,
    entry: Omit<EchoRegistryEntry, 'recordedAt'> & { recordedAt?: string },
  ): void {
    if (!validIdentity(workspaceId, channelId) || !platformMessageId) return;
    const key = sessionKey(workspaceId, channelId);
    const map = this.ensureMap(key);
    this.pruneMap(map, Date.now());
    if (map.has(platformMessageId)) map.delete(platformMessageId);
    map.set(platformMessageId, {
      deliveryId: entry.deliveryId,
      itemIndex: entry.itemIndex,
      generation: entry.generation,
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
    nowMs = Date.now(),
  ): EchoRegistryEntry | undefined {
    if (!validIdentity(workspaceId, channelId) || !platformMessageId) return undefined;
    const map = this.bySession.get(sessionKey(workspaceId, channelId));
    if (!map) return undefined;
    const entry = map.get(platformMessageId);
    if (!entry) return undefined;
    const recordedMs = Date.parse(entry.recordedAt);
    if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) {
      map.delete(platformMessageId);
      this.enqueuePersist(workspaceId, channelId);
      return undefined;
    }
    return entry;
  }

  async flush(workspaceId: string, channelId: string): Promise<void> {
    const chain = this.writeChains.get(sessionKey(workspaceId, channelId));
    if (chain) await chain;
  }

  async restore(workspaceId: string, channelId: string): Promise<void> {
    if (!validIdentity(workspaceId, channelId)) return;
    const file = this.fileFor(workspaceId, channelId);
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(decryptBridgeValue(raw)) as PersistedEchoFile;
      if (parsed?.schemaVersion !== 1 || !Array.isArray(parsed.entries)) return;
      const key = sessionKey(workspaceId, channelId);
      const map = this.ensureMap(key);
      const nowMs = Date.now();
      for (const pair of parsed.entries) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [platformMessageId, value] = pair;
        if (
          typeof platformMessageId !== 'string' || !platformMessageId
          || !value || typeof value !== 'object'
          || typeof value.deliveryId !== 'string' || !value.deliveryId
          || !Number.isInteger(value.itemIndex) || value.itemIndex < 0
          || !Number.isSafeInteger(value.generation)
          || typeof value.recordedAt !== 'string'
        ) {
          continue;
        }
        const recordedMs = Date.parse(value.recordedAt);
        if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) continue;
        if (!map.has(platformMessageId)) {
          map.set(platformMessageId, value);
        }
      }
      while (map.size > this.maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    } catch {
      // Unreadable ciphertext: ignore without leaking key/file details.
    }
  }

  async clearSession(workspaceId: string, channelId: string): Promise<void> {
    if (!validIdentity(workspaceId, channelId)) return;
    const key = sessionKey(workspaceId, channelId);
    this.bySession.delete(key);
    const pending = this.writeChains.get(key);
    this.writeChains.delete(key);
    if (pending) await pending.catch(() => undefined);
    await rm(this.fileFor(workspaceId, channelId), { force: true }).catch(() => undefined);
  }

  async clearAll(): Promise<void> {
    const keys = [...this.bySession.keys()];
    const pending = [...this.writeChains.values()];
    this.bySession.clear();
    this.writeChains.clear();
    await Promise.all(pending.map((p) => p.catch(() => undefined)));
    await Promise.all(keys.map(async (key) => {
      const idx = key.indexOf(':');
      if (idx <= 0) return;
      const workspaceId = key.slice(0, idx);
      const channelId = key.slice(idx + 1);
      if (validIdentity(workspaceId, channelId)) {
        await rm(this.fileFor(workspaceId, channelId), { force: true }).catch(() => undefined);
      }
    }));
  }

  private ensureMap(key: string): Map<string, EchoRegistryEntry> {
    let map = this.bySession.get(key);
    if (!map) {
      map = new Map();
      this.bySession.set(key, map);
    }
    return map;
  }

  private pruneMap(map: Map<string, EchoRegistryEntry>, nowMs: number): void {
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
    const previous = this.writeChains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const map = this.bySession.get(key);
      if (!map) return;
      this.pruneMap(map, Date.now());
      const payload: PersistedEchoFile = {
        schemaVersion: 1,
        entries: [...map.entries()],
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
