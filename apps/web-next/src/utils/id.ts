/**
 * 通用 UUIDv4 与幂等意图键锁定工具（红线 4 核心守卫）：
 * - `createUuidV4()`：优先使用 `crypto.randomUUID()`，次选 `crypto.getRandomValues()` 按 RFC 4122 v4 构造，
 *   严禁退化为全零静态常量；
 * - `createIdempotencyLocker()`：为单次用户写意图锁定同一 `commandId` / `Idempotency-Key`，
 *   仅在请求成功或明确终态 4xx（除 408/429）时释放；超时/断网/5xx 结果未知时严禁换新 key 重试，
 *   防止重复发单、重复建询或重复扣费。
 */

export function createUuidV4(): string {
  const c = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID();
  }
  const bytes = new Uint8Array(16);
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    throw new Error('Secure random generator unavailable');
  }
  // RFC 4122 version 4 & variant 10xx
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * 判断错误是否属于“结果未知”（断网、超时、5xx、408、429）：
 * 若返回 true，调用方必须保留原幂等键，严禁生成新 key 重试。
 */
export function isUnknownOutcomeError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  const uncertain = ['RESULT_UNKNOWN', 'EXECUTION_UNCERTAIN', 'DISPATCH_UNCERTAIN',
    'COMMENT_DELIVERY_UNCERTAIN', 'COMMENT_WRITE_UNCONFIRMED', 'COMMENT_DUPLICATE_UNCONFIRMED',
    'OUTCOME_UNKNOWN', 'UPSTREAM_TIMEOUT'];
  const rec = err as { code?: string; engineCode?: string; status?: unknown; isNetwork?: unknown; isTimeout?: unknown };
  if (uncertain.includes(rec.code ?? '') || uncertain.includes(rec.engineCode ?? '')) return true;
  if (rec.isNetwork === true || rec.isTimeout === true) return true;
  const status = typeof rec.status === 'number' ? rec.status : 0;
  if (status === 0 || status === 408 || status === 429 || status >= 500) return true;
  return false;
}

export interface IdempotencyLocker {
  /** 获取或沿用指定意图槽位的锁定 UUID */
  acquire(slotKey: string): string;
  /** 明确成功或终态 4xx 后释放槽位，允许下一次全新意图生成新 UUID */
  release(slotKey: string): void;
  /** 根据错误类型智能决定：仅非未知态终态错误才释放；未知态继续锁原 key */
  settleError(slotKey: string, err: unknown): boolean;
  /** 检查槽位是否正处于未知态锁 key 中 */
  isLocked(slotKey: string): boolean;
  /** 清空所有已锁定意图（如关闭弹窗并由用户显式取消后） */
  clearAll(): void;
}

export function createIdempotencyLocker(): IdempotencyLocker {
  const locked = new Map<string, string>();
  return {
    acquire(slotKey: string): string {
      const existing = locked.get(slotKey);
      if (existing) return existing;
      const fresh = createUuidV4();
      locked.set(slotKey, fresh);
      return fresh;
    },
    release(slotKey: string): void {
      locked.delete(slotKey);
    },
    settleError(slotKey: string, err: unknown): boolean {
      if (isUnknownOutcomeError(err)) {
        return true;
      }
      locked.delete(slotKey);
      return false;
    },
    isLocked(slotKey: string): boolean {
      return locked.has(slotKey);
    },
    clearAll(): void {
      locked.clear();
    },
  };
}

/** JSON request bodies only. Never pair a previous key with edited input. */
export function createWriteIntents(conflict: () => Error) {
  const keys = createIdempotencyLocker();
  const pending = new Map<string, { json: string; running: boolean; startedAt: string }>();
  return async function write<P, R>(
    slot: string, input: P, send: (snapshot: P, key: string, startedAt: string) => Promise<R>,
  ): Promise<R> {
    const json = JSON.stringify(input);
    const intent = pending.get(slot) ?? { json, running: false, startedAt: new Date().toISOString() };
    if (intent.running || intent.json !== json) throw conflict();
    const key = keys.acquire(slot);
    intent.running = true;
    pending.set(slot, intent);
    try {
      const result = await send(JSON.parse(intent.json) as P, key, intent.startedAt);
      keys.release(slot);
      pending.delete(slot);
      return result;
    } catch (err) {
      if (!keys.settleError(slot, err)) pending.delete(slot);
      throw err;
    } finally {
      intent.running = false;
    }
  };
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function uuidValidator(makeError: (field: string) => Error) {
  return function assertUuid(value: string, field: string) {
    const id = value.trim();
    if (!isUuid(id)) throw makeError(field);
    return id;
  };
}
