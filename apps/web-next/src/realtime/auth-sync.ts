/**
 * 全站跨 Tab 认证、壳模式与偏好同步通道（严格对齐 00-权威口径总表 & 11-边缘闭环规范）。
 *
 * 唯一通道名：`gainos-auth-sync`
 * 统一 4 大核心事件 + 偏好通知：
 *  - SESSION_INVALIDATED（401/停权踢出）
 *  - AUTH_LOGOUT（主动登出）
 *  - AUTH_ACCOUNT_CHANGED（换号/切壳清洗防串号）
 *  - WORKSPACE_MODE_CHANGED（legacy -> active / paused 采购模式切换）
 *  - PREFERENCES_CHANGED（语言/主题同步）
 */

export const AUTH_SYNC_CHANNEL_NAME = 'gainos-auth-sync';
const STORAGE_FALLBACK_KEY = '__gainos_auth_sync_fallback__';

export type WorkspacePurchaseMode = 'legacy' | 'active' | 'paused';
export type ThemePreference = 'light' | 'dark' | 'system';

export type AuthSyncEvent =
  | {
      readonly type: 'SESSION_INVALIDATED';
      readonly reason?: string;
      readonly workspaceId?: string | null;
      readonly senderId: string;
      readonly ts: number;
    }
  | {
      readonly type: 'AUTH_LOGOUT';
      readonly userId?: string | null;
      readonly senderId: string;
      readonly ts: number;
    }
  | {
      readonly type: 'AUTH_ACCOUNT_CHANGED';
      readonly userId: string;
      readonly workspaceId: string;
      readonly role: string;
      readonly identityOnly: boolean;
      readonly canManageEmployees?: boolean;
      readonly senderId: string;
      readonly ts: number;
    }
  | {
      readonly type: 'WORKSPACE_MODE_CHANGED';
      readonly workspaceId?: string;
      readonly mode: WorkspacePurchaseMode;
      readonly senderId: string;
      readonly ts: number;
    }
  | {
      readonly type: 'PREFERENCES_CHANGED';
      readonly locale?: string;
      readonly theme?: ThemePreference;
      readonly senderId: string;
      readonly ts: number;
    };

export type AuthSyncEventInput =
  | Omit<Extract<AuthSyncEvent, { type: 'SESSION_INVALIDATED' }>, 'senderId' | 'ts'>
  | Omit<Extract<AuthSyncEvent, { type: 'AUTH_LOGOUT' }>, 'senderId' | 'ts'>
  | Omit<Extract<AuthSyncEvent, { type: 'AUTH_ACCOUNT_CHANGED' }>, 'senderId' | 'ts'>
  | Omit<Extract<AuthSyncEvent, { type: 'WORKSPACE_MODE_CHANGED' }>, 'senderId' | 'ts'>
  | Omit<Extract<AuthSyncEvent, { type: 'PREFERENCES_CHANGED' }>, 'senderId' | 'ts'>;

export type AuthSyncListener = (event: AuthSyncEvent) => void;

const VALID_EVENT_TYPES = new Set<AuthSyncEvent['type']>([
  'SESSION_INVALIDATED',
  'AUTH_LOGOUT',
  'AUTH_ACCOUNT_CHANGED',
  'WORKSPACE_MODE_CHANGED',
  'PREFERENCES_CHANGED',
]);

function generateTabId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `tab-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

const TAB_ID = generateTabId();
const listeners = new Set<AuthSyncListener>();
let channel: BroadcastChannel | null = null;
let storageBound = false;

export function getTabId(): string {
  return TAB_ID;
}

function isAuthSyncEvent(value: unknown): value is AuthSyncEvent {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.type === 'string' &&
    VALID_EVENT_TYPES.has(rec.type as AuthSyncEvent['type']) &&
    typeof rec.senderId === 'string' &&
    typeof rec.ts === 'number'
  );
}

function dispatchToListeners(raw: unknown): void {
  if (!isAuthSyncEvent(raw)) return;
  if (raw.senderId === TAB_ID) return;
  for (const listener of listeners) {
    try {
      listener(raw);
    } catch {
      // 单个监听器异常不得阻断其他 Tab 同步处理器
    }
  }
}

function handleStorageFallback(ev: StorageEvent): void {
  if (ev.key !== STORAGE_FALLBACK_KEY || !ev.newValue) return;
  try {
    dispatchToListeners(JSON.parse(ev.newValue));
  } catch {
    // 忽略损坏的非 JSON 存储项
  }
}

function ensureChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel !== 'undefined') {
    if (!channel) {
      channel = new BroadcastChannel(AUTH_SYNC_CHANNEL_NAME);
      channel.onmessage = (ev: MessageEvent) => {
        dispatchToListeners(ev.data);
      };
    }
    return channel;
  }
  if (!storageBound && typeof window !== 'undefined') {
    window.addEventListener('storage', handleStorageFallback);
    storageBound = true;
  }
  return null;
}

/** 广播跨 Tab 同步事件；自动附加当前 Tab 的 senderId 与时间戳，接收端自动过滤自发回环。 */
export function broadcastAuthSync(input: AuthSyncEventInput): AuthSyncEvent {
  const event = {
    ...input,
    senderId: TAB_ID,
    ts: Date.now(),
  } as AuthSyncEvent;

  const bc = ensureChannel();
  if (bc) {
    try {
      bc.postMessage(event);
    } catch {
      // BroadcastChannel 已关闭或受限时静默降级
    }
  } else if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_FALLBACK_KEY, JSON.stringify(event));
      localStorage.removeItem(STORAGE_FALLBACK_KEY);
    } catch {
      // 隐私模式或存储受限时忽略
    }
  }

  return event;
}

/** 订阅来自其他同源 Tab 的认证/模式/偏好事件，返回取消订阅函数。 */
export function subscribeAuthSync(listener: AuthSyncListener): () => void {
  ensureChannel();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 仅在测试清理或应用销毁时显式关闭通道。 */
export function closeAuthSyncChannel(): void {
  if (channel) {
    channel.close();
    channel = null;
  }
  if (storageBound && typeof window !== 'undefined') {
    window.removeEventListener('storage', handleStorageFallback);
    storageBound = false;
  }
  listeners.clear();
}

export function broadcastAuthEvent(
  eventOrType: AuthSyncEventInput | 'SESSION_INVALIDATED' | 'AUTH_LOGOUT',
  extra?: { reason?: string; workspaceId?: string | null; userId?: string | null },
): AuthSyncEvent {
  if (typeof eventOrType === 'string') {
    if (eventOrType === 'SESSION_INVALIDATED') {
      return broadcastAuthSync({
        type: 'SESSION_INVALIDATED',
        ...(extra?.reason !== undefined ? { reason: extra.reason } : {}),
        ...(extra?.workspaceId !== undefined ? { workspaceId: extra.workspaceId } : {}),
      });
    }
    return broadcastAuthSync({
      type: 'AUTH_LOGOUT',
      ...(extra?.userId !== undefined ? { userId: extra.userId } : {}),
    });
  }
  return broadcastAuthSync(eventOrType);
}

/** 面向 runtime-wiring 与业务层的统一跨 Tab 认证同步句柄。 */
export const authSync = {
  broadcast: broadcastAuthEvent,
  subscribe: subscribeAuthSync,
  close: closeAuthSyncChannel,
  getTabId,
} as const;
