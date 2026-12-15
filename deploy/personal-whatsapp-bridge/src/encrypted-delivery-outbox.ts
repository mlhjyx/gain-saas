import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { decryptBridgeValue, encryptBridgeValue } from './encrypted-auth-state.js';

export type BridgeDeliveryPayload = {
  workspaceId: string;
  channelId: string;
  eventId: string;
  event: 'connected' | 'disconnected' | 'message';
  [key: string]: unknown;
};

type PendingDelivery = {
  schemaVersion: 1;
  payload: BridgeDeliveryPayload;
  createdAt: string;
  expiresAt: string;
  attemptCount: number;
  nextAttemptAt: string;
};

export type DeliveryHealth = {
  pendingDeliveryCount: number;
  expiredDeliveryCount: number;
  rejectedDeliveryCount: number;
  lastWebhookStatus?: number;
  lastWebhookErrorCode?: string;
  lastWebhookAt?: string;
  webhookFailureCount: number;
};

export type DeliveryResult = { ok: boolean; status?: number; errorCode?: string };
type DeliveryHealthState = DeliveryHealth & { pendingFiles: Set<string> };

// Keep recovery visible to an operator: a healthy service that comes back
// should receive its queued events within a minute, not after a long offline
// backoff tail. The queue is tiny and scoped to a linked personal device.
const retryDelaysMs = [1_000, 5_000, 15_000, 30_000, 60_000];

function validIdentity(workspaceId: unknown, channelId: unknown): workspaceId is string {
  return typeof workspaceId === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(workspaceId) &&
    typeof channelId === 'string' && /^[A-Za-z0-9-]{1,120}$/.test(channelId);
}

function keyOf(workspaceId: string, channelId: string) {
  return `${workspaceId}:${channelId}`;
}

function parseRetentionHours(value: string | undefined) {
  const hours = Number(value ?? '24');
  // An operator may shorten retention for a local test, but cannot configure a
  // zero-length queue or accidentally retain personal message payloads forever.
  if (!Number.isFinite(hours)) return 24;
  return Math.min(168, Math.max(1, hours));
}

function isNonRetryableClientError(status: number | undefined): boolean {
  return typeof status === 'number'
    && status >= 400
    && status < 500
    && status !== 408
    && status !== 429;
}

/**
 * Encrypted, bridge-local, temporary delivery outbox. A callback gets a fresh
 * delivery attempt every time, so its HMAC timestamp is always current. The
 * only data persisted here is the encrypted event itself; diagnostic state
 * intentionally excludes content, media, QR values, and phone identifiers.
 */
export class EncryptedDeliveryOutbox {
  private readonly root: string;
  private readonly retentionMs: number;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly inFlight = new Set<string>();
  private readonly healthBySession = new Map<string, DeliveryHealthState>();

  constructor(
    private readonly deliver: (payload: BridgeDeliveryPayload) => Promise<DeliveryResult>,
    options: { root?: string; retentionHours?: string } = {},
  ) {
    this.root = resolve(options.root ?? process.env.OUTBOX_DATA_DIR ?? './var/outbox');
    this.retentionMs = parseRetentionHours(options.retentionHours ?? process.env.PERSONAL_WHATSAPP_DELIVERY_RETENTION_HOURS) * 60 * 60_000;
  }

  health(workspaceId: string, channelId: string): DeliveryHealth {
    const health = this.healthBySession.get(keyOf(workspaceId, channelId));
    return {
      pendingDeliveryCount: health?.pendingFiles.size ?? 0,
      expiredDeliveryCount: health?.expiredDeliveryCount ?? 0,
      rejectedDeliveryCount: health?.rejectedDeliveryCount ?? 0,
      ...(health?.lastWebhookStatus ? { lastWebhookStatus: health.lastWebhookStatus } : {}),
      ...(health?.lastWebhookErrorCode ? { lastWebhookErrorCode: health.lastWebhookErrorCode } : {}),
      ...(health?.lastWebhookAt ? { lastWebhookAt: health.lastWebhookAt } : {}),
      webhookFailureCount: health?.webhookFailureCount ?? 0,
    };
  }

  async enqueue(payload: BridgeDeliveryPayload) {
    if (!validIdentity(payload.workspaceId, payload.channelId) || typeof payload.eventId !== 'string' || !payload.eventId) {
      throw new Error('delivery event identity is invalid');
    }
    const file = this.fileFor(payload.workspaceId, payload.channelId, payload.eventId);
    const existing = await this.read(file);
    if (!existing) {
      // An unreadable encrypted record can only be recovered by an operator
      // with the original bridge key. Never overwrite it with a later retry of
      // the same stable event id; preserving the ciphertext is safer than
      // silently discarding a user's message.
      if (await this.fileExists(file)) return;
      const now = Date.now();
      const record: PendingDelivery = {
        schemaVersion: 1,
        payload,
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + this.retentionMs).toISOString(),
        attemptCount: 0,
        nextAttemptAt: new Date(now).toISOString(),
      };
      await this.write(file, record);
      this.markPending(record, file);
    } else {
      this.markPending(existing, file);
    }
    await this.deliverFile(file);
  }

  async restore() {
    const workspaceEntries = await readdir(this.root, { withFileTypes: true }).catch(() => []);
    for (const workspaceEntry of workspaceEntries) {
      if (!workspaceEntry.isDirectory()) continue;
      const workspaceId = workspaceEntry.name;
      const channelEntries = await readdir(join(this.root, workspaceId), { withFileTypes: true }).catch(() => []);
      for (const channelEntry of channelEntries) {
        if (!channelEntry.isDirectory() || !validIdentity(workspaceId, channelEntry.name)) continue;
        const directory = join(this.root, workspaceId, channelEntry.name);
        const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith('.enc')) continue;
          const file = join(directory, entry.name);
          const record = await this.read(file);
          if (!record) continue;
          if (record.payload.workspaceId !== workspaceId || record.payload.channelId !== channelEntry.name) continue;
          this.markPending(record, file);
          // A bridge restart is itself a recovery signal. Try each encrypted
          // pending event now, with a fresh HMAC timestamp, rather than
          // preserving an outdated wait timer from before the restart.
          this.schedule(file, 0);
        }
      }
    }
  }

  async clearSession(workspaceId: string, channelId: string) {
    if (!validIdentity(workspaceId, channelId)) return;
    const directory = this.directoryFor(workspaceId, channelId);
    const prefix = `${directory}${sep}`;
    for (const [file, timer] of this.timers) {
      if (file.startsWith(prefix)) {
        clearTimeout(timer);
        this.timers.delete(file);
      }
    }
    await rm(directory, { recursive: true, force: true });
    this.healthBySession.delete(keyOf(workspaceId, channelId));
  }

  async clearAll() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.inFlight.clear();
    await rm(this.root, { recursive: true, force: true });
    this.healthBySession.clear();
  }

  private directoryFor(workspaceId: string, channelId: string) {
    const directory = resolve(this.root, workspaceId, channelId);
    if (!directory.startsWith(`${this.root}${sep}`)) throw new Error('invalid outbox data path');
    return directory;
  }

  private fileFor(workspaceId: string, channelId: string, eventId: string) {
    // Never use a message event id itself as a file name. Hashing avoids path
    // tricks and prevents the bridge's private message identifier appearing in
    // volume listings or filesystem telemetry.
    const filename = `${createHash('sha256').update(`${workspaceId}\n${channelId}\n${eventId}`).digest('hex')}.enc`;
    return join(this.directoryFor(workspaceId, channelId), filename);
  }

  private async read(file: string): Promise<PendingDelivery | undefined> {
    try {
      const parsed = JSON.parse(decryptBridgeValue(await readFile(file, 'utf8'))) as PendingDelivery;
      if (parsed.schemaVersion !== 1 || !parsed.payload || !validIdentity(parsed.payload.workspaceId, parsed.payload.channelId) ||
        typeof parsed.payload.eventId !== 'string' || typeof parsed.payload.event !== 'string' ||
        !Number.isInteger(parsed.attemptCount) || !parsed.createdAt || !parsed.expiresAt || !parsed.nextAttemptAt) return undefined;
      return parsed;
    } catch {
      // Do not log or delete an unreadable encrypted payload. Keeping it in
      // place preserves the audit/recovery option without exposing its content.
      return undefined;
    }
  }

  private async fileExists(file: string) {
    try {
      await readFile(file);
      return true;
    } catch {
      return false;
    }
  }

  private async write(file: string, record: PendingDelivery) {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, encryptBridgeValue(JSON.stringify(record)), { mode: 0o600 });
    await rename(temporary, file);
  }

  private state(record: PendingDelivery): DeliveryHealthState {
    const id = keyOf(record.payload.workspaceId, record.payload.channelId);
    let state = this.healthBySession.get(id);
    if (!state) {
      state = {
        pendingDeliveryCount: 0,
        expiredDeliveryCount: 0,
        rejectedDeliveryCount: 0,
        webhookFailureCount: 0,
        pendingFiles: new Set(),
      };
      this.healthBySession.set(id, state);
    }
    return state;
  }

  private markPending(record: PendingDelivery, file: string) {
    const state = this.state(record);
    state.pendingFiles.add(file);
    state.pendingDeliveryCount = state.pendingFiles.size;
  }

  private markComplete(record: PendingDelivery, file: string) {
    const state = this.state(record);
    state.pendingFiles.delete(file);
    state.pendingDeliveryCount = state.pendingFiles.size;
  }

  private schedule(file: string, delayMs: number) {
    if (this.timers.has(file)) return;
    const timer = setTimeout(() => {
      this.timers.delete(file);
      void this.deliverFile(file);
    }, delayMs);
    timer.unref();
    this.timers.set(file, timer);
  }

  private async deliverFile(file: string) {
    if (this.inFlight.has(file)) return;
    this.inFlight.add(file);
    try {
      const record = await this.read(file);
      if (!record) return;
      const expiresAt = Date.parse(record.expiresAt);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        await unlink(file).catch(() => undefined);
        const state = this.state(record);
        state.expiredDeliveryCount += 1;
        this.markComplete(record, file);
        return;
      }
      const result: DeliveryResult = await this.deliver(record.payload).catch((): DeliveryResult => ({
        ok: false,
        errorCode: 'WEBHOOK_NETWORK_ERROR',
      }));
      const state = this.state(record);
      state.lastWebhookAt = new Date().toISOString();
      if (typeof result.status === 'number') state.lastWebhookStatus = result.status;
      if (result.ok) {
        state.lastWebhookErrorCode = undefined;
        await unlink(file).catch(() => undefined);
        this.markComplete(record, file);
        return;
      }
      state.webhookFailureCount += 1;
      state.lastWebhookErrorCode = result.errorCode
        ?? (typeof result.status === 'number' ? `HTTP_${result.status}` : 'WEBHOOK_DELIVERY_FAILED');

      // Permanent 4xx client errors (except 408 Request Timeout and 429 Too Many Requests)
      // will not succeed on retry (e.g. 413 Payload Too Large, 422 Unprocessable Entity).
      // Drop from the retry queue immediately to prevent silent 24h retry loops.
      if (isNonRetryableClientError(result.status)) {
        await unlink(file).catch(() => undefined);
        state.rejectedDeliveryCount += 1;
        this.markComplete(record, file);
        return;
      }

      record.attemptCount += 1;
      const delay = retryDelaysMs[Math.min(record.attemptCount - 1, retryDelaysMs.length - 1)];
      record.nextAttemptAt = new Date(Date.now() + delay).toISOString();
      await this.write(file, record);
      this.schedule(file, delay);
    } finally {
      this.inFlight.delete(file);
    }
  }
}
