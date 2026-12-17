import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
import { BufferJSON, type WAMessage } from '@whiskeysockets/baileys';
import { decryptBridgeValue, encryptBridgeValue } from './encrypted-auth-state.js';
import type { InboundMediaKind } from './message-attachments.js';

export type CachedRetryMediaMeta = {
  kind: InboundMediaKind;
  declaredMimeType?: string | null;
  filename?: string | null;
  declaredByteLength?: number | null;
};

export type MediaRetryCacheEntry = {
  generation: number;
  recordedAt: string;
  message: WAMessage;
  media: CachedRetryMediaMeta;
};

type PersistedRetryFile = {
  schemaVersion: 2;
  entries: Array<[string, MediaRetryCacheEntry]>;
};

const DEFAULT_TTL_MS = 24 * 60 * 60_000;
const DEFAULT_MAX_ENTRIES = 200;

function validIdentity(workspaceId: unknown, channelId: unknown): workspaceId is string {
  return typeof workspaceId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(workspaceId)
    && typeof channelId === 'string' && /^[A-Za-z0-9-]{1,120}$/.test(channelId);
}

function sessionKey(workspaceId: string, channelId: string): string {
  return `${workspaceId}:${channelId}`;
}

/**
 * Strip display names, text captions, reactions, and receipts from a WAMessage,
 * retaining only the minimal key + media pointer required for Baileys
 * `updateMediaMessage` and `downloadMediaMessage`.
 */
export function sanitizeMessageForRetry(
  message: WAMessage,
  unwrappedMediaKey: 'imageMessage' | 'videoMessage' | 'audioMessage' | 'documentMessage' | 'stickerMessage' | 'ptvMessage',
  mediaObject: Record<string, unknown>,
): WAMessage {
  const sanitizedMedia: Record<string, unknown> = {};
  const allowedFields = [
    'url',
    'directPath',
    'mediaKey',
    'mediaKeyTimestamp',
    'fileEncSha256',
    'fileSha256',
    'fileLength',
    'mimetype',
    'fileName',
    'seconds',
    'ptt',
    'isAnimated',
    'thumbnailDirectPath',
  ];
  for (const field of allowedFields) {
    if (mediaObject[field] !== undefined && mediaObject[field] !== null) {
      sanitizedMedia[field] = mediaObject[field];
    }
  }
  return {
    key: {
      remoteJid: message.key.remoteJid ?? undefined,
      fromMe: Boolean(message.key.fromMe),
      id: message.key.id ?? undefined,
      ...(message.key.participant ? { participant: message.key.participant } : {}),
    },
    message: {
      [unwrappedMediaKey]: sanitizedMedia,
    },
  } as WAMessage;
}

export function retryPeer(workspace: string, channel: string, generation: number, sender: string, messageId: string) {
  return createHash('sha256').update(JSON.stringify([workspace, channel, generation, sender, messageId])).digest('hex');
}

export function retryKey(messageId: string, peer: string) {
  return JSON.stringify([messageId, peer]);
}

/**
 * Short-lived encrypted LRU cache of retryable failed media pointers (24h TTL, max 200 entries/session).
 */
export class EncryptedMediaRetryCache {
  private readonly root: string;
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly bySession = new Map<string, Map<string, MediaRetryCacheEntry>>();
  private readonly writeChains = new Map<string, Promise<void>>();

  constructor(options: { root?: string; ttlMs?: number; maxEntries?: number } = {}) {
    this.root = resolve(options.root ?? process.env.SESSION_DATA_DIR ?? './var/sessions');
    this.ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  put(
    workspaceId: string,
    channelId: string,
    messageId: string,
    entry: Omit<MediaRetryCacheEntry, 'recordedAt'> & { recordedAt?: string },
  ): void {
    if (!validIdentity(workspaceId, channelId) || !messageId) return;
    const sender = entry.message.key.remoteJid;
    if (!sender || entry.message.key.fromMe || entry.message.key.id !== messageId) return;
    messageId = retryKey(messageId, retryPeer(workspaceId, channelId, entry.generation, sender, messageId));
    const key = sessionKey(workspaceId, channelId);
    const map = this.ensureMap(key);
    this.pruneMap(map, Date.now());
    if (map.has(messageId)) map.delete(messageId);
    map.set(messageId, {
      generation: entry.generation,
      recordedAt: entry.recordedAt ?? new Date().toISOString(),
      message: entry.message,
      media: entry.media,
    });
    while (map.size > this.maxEntries) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    this.enqueuePersist(workspaceId, channelId);
  }

  get(
    workspaceId: string,
    channelId: string,
    messageId: string,
    nowMs = Date.now(),
  ): MediaRetryCacheEntry | undefined {
    if (!validIdentity(workspaceId, channelId) || !messageId) return undefined;
    const map = this.bySession.get(sessionKey(workspaceId, channelId));
    if (!map) return undefined;
    const entry = map.get(messageId);
    if (!entry) return undefined;
    const recordedMs = Date.parse(entry.recordedAt);
    if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) {
      map.delete(messageId);
      this.enqueuePersist(workspaceId, channelId);
      return undefined;
    }
    // Refresh LRU position.
    map.delete(messageId);
    map.set(messageId, entry);
    return entry;
  }

  delete(workspaceId: string, channelId: string, messageId: string): void {
    if (!validIdentity(workspaceId, channelId) || !messageId) return;
    const map = this.bySession.get(sessionKey(workspaceId, channelId));
    if (!map || !map.delete(messageId)) return;
    this.enqueuePersist(workspaceId, channelId);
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
      const parsed = JSON.parse(decryptBridgeValue(raw), BufferJSON.reviver) as PersistedRetryFile;
      if (parsed?.schemaVersion !== 2 || !Array.isArray(parsed.entries)) return;
      const key = sessionKey(workspaceId, channelId);
      const map = this.ensureMap(key);
      const nowMs = Date.now();
      for (const pair of parsed.entries) {
        if (!Array.isArray(pair) || pair.length !== 2) continue;
        const [messageId, value] = pair;
        if (
          typeof messageId !== 'string' || !messageId
          || !value || typeof value !== 'object'
          || !Number.isSafeInteger(value.generation)
          || typeof value.recordedAt !== 'string'
          || !value.message?.key || !value.media
        ) {
          continue;
        }
        const recordedMs = Date.parse(value.recordedAt);
        if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) continue;
        if (!map.has(messageId)) {
          map.set(messageId, value);
        }
      }
      while (map.size > this.maxEntries) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    } catch {
      // Unreadable ciphertext: ignore silently.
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

  private ensureMap(key: string): Map<string, MediaRetryCacheEntry> {
    let map = this.bySession.get(key);
    if (!map) {
      map = new Map();
      this.bySession.set(key, map);
    }
    return map;
  }

  private pruneMap(map: Map<string, MediaRetryCacheEntry>, nowMs: number): void {
    for (const [id, entry] of map) {
      const recordedMs = Date.parse(entry.recordedAt);
      if (!Number.isFinite(recordedMs) || nowMs - recordedMs > this.ttlMs) {
        map.delete(id);
      }
    }
  }

  private fileFor(workspaceId: string, channelId: string): string {
    const directory = resolve(this.root, workspaceId, channelId);
    if (!directory.startsWith(`${this.root}${sep}`)) throw new Error('invalid media retry cache path');
    return resolve(directory, 'media-retry-cache.enc');
  }

  private enqueuePersist(workspaceId: string, channelId: string): void {
    const key = sessionKey(workspaceId, channelId);
    const previous = this.writeChains.get(key) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(async () => {
      const map = this.bySession.get(key);
      if (!map) return;
      this.pruneMap(map, Date.now());
      const payload: PersistedRetryFile = {
        schemaVersion: 2,
        entries: [...map.entries()],
      };
      const file = this.fileFor(workspaceId, channelId);
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${randomUUID()}.tmp`;
      await writeFile(temp, encryptBridgeValue(JSON.stringify(payload, BufferJSON.replacer)), { mode: 0o600 });
      await rename(temp, file);
    }).catch(() => undefined);
    this.writeChains.set(key, next);
  }
}
