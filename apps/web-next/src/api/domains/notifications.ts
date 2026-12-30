/**
 * 站内通知与离职交接域 API 客户端。
 *
 * 100% 核实对齐后端真实源码：
 *  - apps/server/src/tenant/notifications.controller.ts
 *  - apps/server/src/handover/purchase-handover.controller.ts
 *
 * 关键红线：
 *  - 站内通知 items 截断前 50 条，unreadCount 为全量精确计数；
 *  - GET /api/purchase-handovers 在 FOLLOWUP_ENGAGEMENTS_ENABLED=false 返回 404 时静默降级空态；
 *  - 非 Admin 接收人兼容 title: null, formerOwnerName: null；
 *  - POST /api/purchase-handovers 遇到 409 HANDOVER_CHANGED 时须刷新列表重核 version/binding。
 */

import { ApiError, httpDelete, httpGet, httpPost } from '../http';

// ── 1. 站内通知（items 截断前 50 条，unreadCount 为全量精确计数） ──

export interface NotificationItem {
  id: string;
  type: string;
  refId: string | null;
  title: string;
  titleEn: string | null;
  readAt: string | null;
  createdAt: string;
  link?: string;
}

export interface NotificationsData {
  unreadCount: number;
  items: NotificationItem[];
}

export function fetchNotifications(signal?: AbortSignal): Promise<NotificationsData> {
  return httpGet<NotificationsData>('/notifications', { signal });
}

export function markAllNotificationsRead(): Promise<{ updated: number }> {
  return httpPost<{ updated: number }>('/notifications/read-all', {});
}

export function markNotificationRead(notificationId: string): Promise<{ ok: true }> {
  return httpPost<{ ok: true }>(`/notifications/${encodeURIComponent(notificationId)}/read`, {});
}

export function deleteNotification(notificationId: string): Promise<{ ok: true }> {
  return httpDelete<{ ok: true }>(`/notifications/${encodeURIComponent(notificationId)}`);
}

// ── 2. 离职交接（404 静默折叠 + 非 Admin 兼容 title: null / formerOwnerName: null） ──

export interface PurchaseHandoverCandidate {
  id: string;
  name: string;
}

export interface PurchaseHandoverItem {
  projectId: string;
  version: number;
  /** 非 Admin 时后端固定返回 null，前端应渲染「待接手采购项目 #projectId · 含 N 条关联跟进」。 */
  title: string | null;
  /** 非 Admin 时后端固定返回 null。 */
  formerOwnerName: string | null;
  recipientId: string | null;
  recipientName: string | null;
  canOffer: boolean;
  canCancel: boolean;
  canAccept: boolean;
  stale: boolean;
  followupCount: number;
  blocked: boolean;
}

export interface PurchaseHandoverListData {
  /** 交接不可用时静默折叠分组。 */
  enabled: boolean;
  disabledReason?: 'feature_disabled' | 'purchase_inactive';
  admin: boolean;
  total: number;
  nextCursor: string | null;
  candidates: PurchaseHandoverCandidate[];
  items: PurchaseHandoverItem[];
}

export type PurchaseHandoverCommand =
  | { action: 'offer'; projectId: string; version: number; requestId: string; recipientId: string }
  | { action: 'accept'; projectId: string; version: number; requestId: string }
  | { action: 'cancel'; projectId: string; version: number; requestId: string };

export interface PurchaseHandoverCommandReceipt {
  projectId: string;
  version: number;
  action: 'offer' | 'accept' | 'cancel';
  requestId: string;
}

/**
 * GET /api/purchase-handovers
 * 交接关闭或采购未启用时返回空态，并保留原因供首页判断特价访问权限。
 */
export async function fetchPurchaseHandovers(
  cursor?: string,
  signal?: AbortSignal,
): Promise<PurchaseHandoverListData> {
  try {
    const raw = await httpGet<Omit<PurchaseHandoverListData, 'enabled' | 'disabledReason'>>('/purchase-handovers', {
      params: cursor ? { cursor } : undefined,
      noStore: true,
      signal,
    });
    return { enabled: true, ...raw };
  } catch (err) {
    if (err instanceof ApiError && (err.status === 404 ||
      (err.status === 409 && (err.code === 'PURCHASE_INACTIVE' || err.engineCode === 'PURCHASE_INACTIVE')))) {
      return {
        enabled: false,
        disabledReason: err.status === 404 ? 'feature_disabled' : 'purchase_inactive',
        admin: false,
        total: 0,
        nextCursor: null,
        candidates: [],
        items: [],
      };
    }
    throw err;
  }
}

/** POST /api/purchase-handovers（409 HANDOVER_CHANGED 时须刷新列表重核 version/binding）。 */
export function submitPurchaseHandoverAction(
  command: PurchaseHandoverCommand,
): Promise<PurchaseHandoverCommandReceipt> {
  return httpPost<PurchaseHandoverCommandReceipt>('/purchase-handovers', command, { noStore: true });
}
