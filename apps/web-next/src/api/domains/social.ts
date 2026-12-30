/**
 * 社媒分发（/social）业务域 API 客户端（100% 对齐 apps/server 真实源码）。
 *
 * 后端路由源码对照：
 *  - apps/server/src/channels/channel-capabilities.controller.ts:12-16（GET /api/channels/capabilities）
 *  - apps/server/src/channels/accounts/channel-accounts.controller.ts:17-136（账号列表/OAuth 绑定/选主页/重授权/两阶段解绑）
 *  - apps/server/src/channels/assets/channel-assets.controller.ts:20-68（素材声明/状态/二进制流上传/取消）
 *  - apps/server/src/channels/publishing/publish-draft.controller.ts:16-173（草稿箱 CRUD + 素材流式预览 URL）
 *  - apps/server/src/channels/publishing/publish-batch.controller.ts:14-35（202 立即提交发布批次，必带 Idempotency-Key）
 *  - apps/server/src/channels/publishing/publish-result.controller.ts:15-102（发布记录/在线核对/对账/撤回/删帖）
 *  - apps/server/src/channels/engagement/post-engagement.controller.ts:21-175（帖子数据/评论列表/回复/隐藏点赞/X 互动）
 *
 * 硬红线：
 *  - Admin 专属（Member 严禁调用，防 403）：账号 OAuth 发起/轮询/授权/选主页/取消/重授权/停用/解绑；
 *  - 发起连接、选择主页、提交发布必带 8–128 位 Idempotency-Key，防重复绑号与重复发帖；
 *  - 账号停用与解绑强制携带正整数 expectedResourceVersion 乐观锁，且解绑支持 202 unbindPending 两阶段态。
 */

import { assertValidCompanyId } from './catalog';
import { ApiError, httpDelete, httpGet, httpPost, httpPut, httpRequest } from '../http';

const enc = encodeURIComponent;
const ACCOUNTS = '/channels/accounts';
const ASSETS = '/channels/content/assets';
const DRAFTS = '/channels/content/drafts';
const BATCHES = '/channels/content/publish-batches';
const TASKS = '/channels/content/publish-tasks';
const IDEMPOTENCY_RE = /^[A-Za-z0-9._:-]{8,128}$/;

function assertSocialKey(key: string): string {
  const t = key.trim();
  if (!IDEMPOTENCY_RE.test(t)) {
    throw new ApiError({ status: 400, code: 'IDEMPOTENCY_KEY_INVALID', message: 'Idempotency-Key 必须是 8–128 位的字母、数字或 ._:-' });
  }
  return t;
}
function assertPositiveVersion(version: number): number {
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new ApiError({ status: 400, code: 'VALIDATION_ERROR', message: 'expectedResourceVersion 必须是正整数' });
  }
  return version;
}

// ── 1. 平台能力与账号连接类型 ──

export type SocialProvider = 'facebook' | 'instagram' | 'tiktok' | 'x' | 'linkedin';
export { LINKEDIN, linkedInMediaAllowed } from '@/domains/social/publish-guards';
export const NO_DESTINATIONS_AVAILABLE = 'NO_DESTINATIONS_AVAILABLE';
export type SocialContentType = 'text' | 'photos' | 'video';
export type XEngagementKind = 'liking_users' | 'reposted_by' | 'quote_posts';
export type SocialCommentActionVerb = 'hide' | 'unhide' | 'like' | 'unlike' | 'pin' | 'unpin' | 'edit';

export interface SocialPlatformCapability {
  provider: SocialProvider | string;
  contentTypes: SocialContentType[];
  limits: {
    maxImageBytes: number; maxImages: number; maxTargets: number; maxTextCodePoints: number;
    maxVideoBytes: number; imageMimeTypes: string[]; videoMimeTypes: string[];
    minVideoDurationSec: number; maxVideoDurationSec: number;
    linksSupported: boolean; maxOfficialWebsiteLinks: number; allowedOfficialWebsiteHosts: string[];
  };
  forms: Array<{
    form: string; contentType: SocialContentType; enabled: boolean;
    textRequired: boolean; mediaRequired: boolean; maxMedia: number; maxMediaBytes: number;
    maxTextCodePoints: number; mediaMimeTypes: string[];
    minVideoDurationSec?: number; maxVideoDurationSec?: number; maxVideoBytes?: number;
  }>;
}
export interface ChannelCapabilitiesData {
  publishing: { enabled: boolean; draftsAvailable: boolean; historyAvailable: boolean; providers: SocialPlatformCapability[] };
  personalWhatsApp: { enabled: boolean; state: string };
}
export interface SocialChannelAccount {
  id: string; provider: string; displayName: string;
  connectionStatus: string; healthStatus: string; riskStatus: string;
  capabilityVersion: string; resourceVersion: number; unbindPending: boolean;
  profileMissing?: boolean; externalIdentifier: string | null; generation: number | null;
}
export interface SocialConnectionAttempt {
  attemptId?: string; id?: string; provider: string; status: string;
  authorization?: { path: string }; accountId?: string; resourceVersion?: number; snapshotVersion?: number | null;
  destinations?: Array<{ id: string; displayName: string; externalId?: string; selected?: boolean; alreadyConnected?: boolean; availability?: 'available' | 'connected_here' | 'unavailable' }>;
  expiresAt?: string | null; errorCode?: string | null;
  [key: string]: unknown;
}
export interface TikTokPublishSettingsView {
  privacyLevelOptions: string[];
  disableComment: boolean; disableDuet: boolean; disableStitch: boolean;
  isAigcField: boolean; commercialDisclosureOptions: string[] | null;
  maxVideoPostDurationSec?: number | null;
  [key: string]: unknown;
}

// ── 2. 素材、草稿、发布批次、任务记录与互动评论类型 ──

export interface SocialAssetView {
  assetId?: string; id?: string; kind: 'image' | 'video'; mimeType: string;
  byteLength: number; status: string; width?: number | null; height?: number | null;
  durationMs?: number | null; cleanupRequestId?: string; sha256Hex?: string;
}
export interface DeclareSocialAssetInput {
  kind?: 'image' | 'video';
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'video/mp4';
  byteLength: number;
  sha256Hex: string;
}
export type SocialCustomText = Partial<Record<SocialProvider, string>>;
export interface SocialDraftAssetView {
  assetId: string; available: boolean; byteLength: number | null; durationMs: number | null;
  fileName: string | null; height: number | null; igCropped: boolean;
  kind: 'image' | 'video' | null; mimeType: string | null; position: number;
  previewUrl: string; provider: '' | SocialProvider; scope: 'shared' | 'override' | 'crop_source'; width: number | null;
}
export interface SocialPublishDraft {
  draftId: string; commonText: string; providers: SocialProvider[];
  editorState: Record<string, unknown> & { customText?: SocialCustomText }; assets: SocialDraftAssetView[];
  resourceVersion: number; schemaVersion: number;
  createdBy: string; createdByName: string | null; createdAt: string;
  updatedBy: string; updatedByName: string | null; updatedAt: string;
}
// POST records an actor-specific review. Selecting a product alone must not submit it.
export interface SocialReviewRecord {
  id: string;
  purpose: string;
  createdAt: string;
  allowed: boolean;
  currentlyAvailable: boolean;
  availabilityStatus: 'available' | 'expired' | 'revoked' | 'unavailable' | 'not_approved';
  facts: Array<Omit<SocialEvidence['facts'][number], 'statement'>>;
}

export function listSocialReviews(companyId: string, signal?: AbortSignal) {
  const id = assertValidCompanyId(companyId, 'listSocialReviews');
  return httpGet<SocialReviewRecord[]>(`/companies/${enc(id)}/content-evidence`, { noStore: true, signal });
}

export interface SocialEvidence {
  draft?: string;
  evidenceDraftId: string;
  cacheKey: string;
  evidenceRevision: string;
  facts: Array<{
    id: string; statement: string; offeringId: string | null; allowedPurposes: string[];
    version: number; versionedRef: string;
    evidence: Array<{ documentId: string | null; parseRevision: number | null }>;
  }>;
  gaps: Array<{ message: string }>;
  review: { allowed: boolean; issues: Array<{ message: string }>; matchedFactIds: string[] };
}

export function reviewSocialEvidence(companyId: string, input: {
  offeringIds: string[]; text?: string; expectedCacheKey?: string; expectedEvidenceRevision?: string;
}) {
  const id = assertValidCompanyId(companyId, 'reviewSocialEvidence');
  return httpPost<SocialEvidence>(`/companies/${enc(id)}/content-evidence`,
    { ...input, purpose: 'social' }, { noStore: true, requiredReceiptId: 'evidenceDraftId' });
}

export interface SocialPublishBatchInput {
  targetAccountIds: string[];
  content: { text: string; assetIds: string[] };
  platformAssetIds?: Partial<Record<SocialProvider, string[]>>;
  platformOptions?: Record<string, Record<string, string | number | boolean | null | string[]>>;
  evidenceDraftId?: string;
}
export interface SocialPublishBatchReceipt {
  batchId: string; status: string; createdAt: string; updatedAt: string;
  actorId: string | null; actorName: string | null; resourceVersion: number;
  summary: { total: number; succeeded: number; result_unknown: number };
  tasks: Array<{
    taskId: string; channelAccountId: string; provider: SocialProvider; status: string;
    contentType: SocialContentType; deleteState: string | null; resultUrl: string | null;
    errorCode: string | null; resourceVersion: number;
  }>;
  [key: string]: unknown;
}
export interface SocialPublishTaskItem {
  taskId: string; batchId: string; accountId: string; provider: SocialProvider | string;
  accountDisplayName?: string | null; status: string; contentType?: string;
  textPreview?: string | null; resultPublicUrl?: string | null;
  errorCode?: string | null; errorMessage?: string | null;
  manualDeleted?: boolean; createdAt: string; updatedAt: string;
  [key: string]: unknown;
}
export interface SocialPublishTaskListQuery {
  batchId?: string; mine?: boolean; provider?: SocialProvider; accountId?: string;
  status?: string; from?: string; to?: string; cursor?: string; limit?: number;
  groupBy?: 'account' | 'batch'; view?: 'all' | 'attention' | 'progress' | 'finished';
}
export interface SocialPostComment {
  id: string; externalCommentId: string; parentCommentId?: string | null;
  authorName: string | null; authorHandle?: string | null; message: string;
  isHidden?: boolean; isPinned?: boolean; isLiked?: boolean; likeCount?: number;
  replyCount?: number; publishedAt: string;
  [key: string]: unknown;
}

// ── 3. 能力与社媒账号管理 API（绑号/选主页/重授权/解绑均仅 Admin） ──

export const getChannelCapabilities = (signal?: AbortSignal) =>
  httpGet<ChannelCapabilitiesData>('/channels/capabilities', { noStore: true, signal });
export const listSocialAccounts = (signal?: AbortSignal) =>
  httpGet<SocialChannelAccount[]>(ACCOUNTS, { noStore: true, signal });
export const getTikTokAccountSettings = (accountId: string, signal?: AbortSignal) =>
  httpGet<TikTokPublishSettingsView>(`${ACCOUNTS}/${enc(accountId)}/tiktok-settings`, { noStore: true, signal });

/** 仅 Admin：发起社媒账号 OAuth 绑定尝试（必带 8–128 位 Idempotency-Key）。Member 严禁调用。 */
export const startSocialConnectionAttempt = (provider: SocialProvider, idempotencyKey: string) =>
  httpPost<SocialConnectionAttempt>(`${ACCOUNTS}/connection-attempts`, { provider }, { idempotencyKey: assertSocialKey(idempotencyKey), noStore: true });
/** 仅 Admin：轮询连接尝试状态与待选主页列表。 */
export const getSocialConnectionAttempt = (attemptId: string, signal?: AbortSignal) =>
  httpGet<SocialConnectionAttempt>(`${ACCOUNTS}/connection-attempts/${enc(attemptId)}`, { noStore: true, signal });
/** 仅 Admin：获取 302 OAuth 跳转授权地址（浏览器顶层跳转或新窗口打开）。 */
export const getSocialAuthorizeUrl = (attemptId: string) =>
  `/api${ACCOUNTS}/connection-attempts/${enc(attemptId)}/authorize`;
/** 仅 Admin：主动刷新连接尝试上游主页快照。 */
export const refreshSocialConnectionAttempt = (attemptId: string) =>
  httpPost<SocialConnectionAttempt>(`${ACCOUNTS}/connection-attempts/${enc(attemptId)}/refresh`, {}, { noStore: true });
/** 仅 Admin：确认绑定选中的主页/账号目标（必带 Idempotency-Key 与 snapshotVersion）。 */
export const selectSocialDestinations = (attemptId: string, payload: { snapshotVersion: number; destinationIds: string[] }, idempotencyKey: string) =>
  httpPost<Array<{ account: SocialChannelAccount }>>(`${ACCOUNTS}/connection-attempts/${enc(attemptId)}/destinations`, payload, { idempotencyKey: assertSocialKey(idempotencyKey), noStore: true });
/** 仅 Admin：取消未完成的绑定尝试。 */
export const cancelSocialConnectionAttempt = (attemptId: string) =>
  httpPost<SocialConnectionAttempt>(`${ACCOUNTS}/connection-attempts/${enc(attemptId)}/cancel`, {}, { noStore: true });
/** 仅 Admin：对过期或权限不足的已绑账号发起重新授权。 */
export const reauthorizeSocialAccount = (accountId: string) =>
  httpPost<SocialConnectionAttempt>(`${ACCOUNTS}/${enc(accountId)}/reauthorize`, {}, { noStore: true });
/** 仅 Admin：两阶段解绑第 1 步——停用社媒账号（必带正整数乐观锁 expectedResourceVersion）。 */
export const disableSocialAccount = (accountId: string, expectedResourceVersion: number, idempotencyKey?: string) =>
  httpPost<SocialChannelAccount>(`${ACCOUNTS}/${enc(accountId)}/disable`, { expectedResourceVersion: assertPositiveVersion(expectedResourceVersion) }, {
    idempotencyKey: idempotencyKey ? assertSocialKey(idempotencyKey) : undefined, noStore: true,
  });
/** 仅 Admin：两阶段解绑第 2 步——解绑社媒账号（可能返回 202 unbindPending=true 等待清理回执）。 */
export const unbindSocialAccount = (accountId: string, expectedResourceVersion: number, idempotencyKey?: string) =>
  httpRequest<SocialChannelAccount>(`${ACCOUNTS}/${enc(accountId)}`, {
    method: 'DELETE', body: { expectedResourceVersion: assertPositiveVersion(expectedResourceVersion) },
    idempotencyKey: idempotencyKey ? assertSocialKey(idempotencyKey) : undefined, noStore: true,
  });

// ── 4. 素材上传、草稿箱 CRUD 与 202 幂等发布 ──

export const declareSocialAsset = (payload: DeclareSocialAssetInput, signal?: AbortSignal) => httpPost<SocialAssetView>(ASSETS, payload, { noStore: true, signal });
export const getSocialAsset = (assetId: string, signal?: AbortSignal) => httpGet<SocialAssetView>(`${ASSETS}/${enc(assetId)}`, { noStore: true, signal });
export const uploadSocialAssetContent = (assetId: string, file: Blob, mimeType: string, signal?: AbortSignal) =>
  httpPut<SocialAssetView>(`${ASSETS}/${enc(assetId)}/content`, file, { headers: { 'Content-Type': mimeType }, timeoutMs: 60_000, noStore: true, signal });
export const cancelSocialAsset = (assetId: string) => httpDelete<SocialAssetView>(`${ASSETS}/${enc(assetId)}`, { noStore: true });
export const getSocialDraftAssetPreviewUrl = (draftId: string, assetId: string) =>
  `/api${DRAFTS}/${enc(draftId)}/assets/${enc(assetId)}/content`;

// The common HTTP client does not decode binary images. Only accept the authenticated draft content route.
export async function readDraftCropImage(draftId: string, assetId: string, fileName: string, signal: AbortSignal) {
  const response = await fetch(getSocialDraftAssetPreviewUrl(draftId, assetId), {
    signal, credentials: 'same-origin', mode: 'same-origin', redirect: 'error', cache: 'no-store',
  });
  if (response.status !== 200 || Number(response.headers.get('content-length')) > 10_000_000) throw new Error('image');
  const blob = await response.blob();
  signal.throwIfAborted();
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(blob.type) || !blob.size || blob.size > 10_000_000) {
    throw new Error('image');
  }
  return new File([blob], fileName, { type: blob.type });
}

export async function listSocialDrafts(params: {
  mine?: boolean; provider?: SocialProvider; cursor?: string; limit?: number; q?: string;
} = {}, signal?: AbortSignal) {
  const raw = await httpRequest<{ data?: SocialPublishDraft[]; page?: { next_cursor?: string | null; total?: number } }>(
    DRAFTS, { method: 'GET', params, rawEnvelope: true, noStore: true, signal },
  );
  return { items: Array.isArray(raw?.data) ? raw.data : [], nextCursor: raw?.page?.next_cursor ?? null, total: raw?.page?.total ?? 0 };
}
export const getSocialDraft = (draftId: string, signal?: AbortSignal) => httpGet<SocialPublishDraft>(`${DRAFTS}/${enc(draftId)}`, { noStore: true, signal });
export const createSocialDraft = (payload: Record<string, unknown>, idempotencyKey?: string) =>
  httpPost<SocialPublishDraft>(DRAFTS, payload, { requiredReceiptId: 'draftId', idempotencyKey: idempotencyKey ? assertSocialKey(idempotencyKey) : undefined, noStore: true });
export const updateSocialDraft = (draftId: string, payload: Record<string, unknown>, idempotencyKey: string) =>
  httpPut<SocialPublishDraft>(`${DRAFTS}/${enc(draftId)}`, payload, { requiredReceiptId: 'draftId', idempotencyKey, noStore: true });
export const deleteSocialDraft = (draftId: string, expectedResourceVersion?: number) =>
  httpDelete<Record<string, unknown>>(`${DRAFTS}/${enc(draftId)}`, {
    params: expectedResourceVersion === undefined ? undefined : { expectedResourceVersion: assertPositiveVersion(expectedResourceVersion) }, noStore: true,
  });

/** 202 受理社媒发布批次（必带 8–128 位 Idempotency-Key 防重复发帖）。 */
export const submitSocialPublishBatch = (payload: SocialPublishBatchInput, idempotencyKey: string) =>
  httpPost<SocialPublishBatchReceipt>(BATCHES, payload, { requiredReceiptId: 'batchId', idempotencyKey: assertSocialKey(idempotencyKey), noStore: true });
export const getSocialPublishBatch = (batchId: string, signal?: AbortSignal) =>
  httpGet<SocialPublishBatchReceipt>(`${BATCHES}/${enc(batchId)}`, { noStore: true, signal });

// ── 5. 发布记录、在线状态核对、对账撤回删帖与评论互动 ──

export async function listSocialPublishTasks(params: SocialPublishTaskListQuery = {}, signal?: AbortSignal) {
  const raw = await httpRequest<{
    data?: SocialPublishTaskItem[]; counts?: Record<string, number>; page?: { next_cursor?: string | null; has_more?: boolean };
  }>(TASKS, { method: 'GET', params: params as Record<string, string | number | boolean | undefined>, rawEnvelope: true, noStore: true, signal });
  return { items: Array.isArray(raw?.data) ? raw.data : [], counts: raw?.counts ?? {}, nextCursor: raw?.page?.next_cursor ?? null, hasMore: Boolean(raw?.page?.has_more) };
}
export const checkSocialTasksPresence = (params: SocialPublishTaskListQuery = {}) =>
  httpPost<{ checked: number; removed: number; unknown: number }>(`${TASKS}/check-presence`, undefined, {
    params: params as Record<string, string | number | boolean | undefined>, noStore: true,
  });
export const getSocialPublishTask = (taskId: string, signal?: AbortSignal) => httpGet<SocialPublishTaskItem>(`${TASKS}/${enc(taskId)}`, { noStore: true, signal });
export const reconcileSocialPublishTask = (taskId: string) => httpPost<SocialPublishTaskItem>(`${TASKS}/${enc(taskId)}/reconcile`, {}, { noStore: true });
export const withdrawSocialPublishTask = (taskId: string) => httpPost<SocialPublishTaskItem>(`${TASKS}/${enc(taskId)}/withdraw`, {}, { noStore: true });
export const deleteSocialPublishedPost = (taskId: string) => httpPost<SocialPublishTaskItem>(`${TASKS}/${enc(taskId)}/delete`, {}, { noStore: true });
export const markSocialPostManualDeleted = (taskId: string, deleted: false) =>
  httpPost<SocialPublishTaskItem>(`${TASKS}/${enc(taskId)}/manual-delete`, { deleted }, { noStore: true });

export const getSocialPostAnalytics = (taskId: string, signal?: AbortSignal) => httpGet<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/analytics`, { noStore: true, signal });
export const refreshSocialPostAnalytics = (taskId: string) => httpPost<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/analytics/refresh`, {}, { noStore: true });
export const syncFacebookPostInsights = (taskId: string) => httpPost<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/facebook-insights/sync`, {}, { noStore: true });

export async function listSocialPostComments(
  taskId: string,
  params: { parentCommentId?: string; includeHidden?: boolean; cursor?: string; limit?: number } = {},
  signal?: AbortSignal,
) {
  const raw = await httpRequest<{ data?: SocialPostComment[]; page?: { next_cursor?: string | null; has_more?: boolean } }>(
    `${TASKS}/${enc(taskId)}/comments`, { method: 'GET', params, rawEnvelope: true, noStore: true, signal },
  );
  return { items: Array.isArray(raw?.data) ? raw.data : [], nextCursor: raw?.page?.next_cursor ?? null, hasMore: Boolean(raw?.page?.has_more) };
}
export const createSocialPostComment = (taskId: string, payload: { message: string; parentCommentId?: string }, idempotencyKey: string) =>
  httpPost<{ comment: SocialPostComment; delayedIndexHint: boolean }>(`${TASKS}/${enc(taskId)}/comments`, payload, { idempotencyKey: assertSocialKey(idempotencyKey), noStore: true });
export const updateSocialCommentSettings = (taskId: string, payload: Record<string, unknown>) =>
  httpPost<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/comments/settings`, payload, { noStore: true });
export const sendSocialCommentPrivateReply = (taskId: string, commentId: string, payload: Record<string, unknown>, idempotencyKey: string) =>
  httpPost<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/comments/${enc(commentId)}/private-reply`, payload, { idempotencyKey: assertSocialKey(idempotencyKey), noStore: true });
export const actOnSocialComment = (taskId: string, commentId: string, payload: { action: SocialCommentActionVerb; message?: string }) =>
  httpPost<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/comments/${enc(commentId)}/action`, payload, { noStore: true });
export const deleteSocialComment = (taskId: string, commentId: string) =>
  httpDelete<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/comments/${enc(commentId)}`, { noStore: true });
export async function syncSocialCommentReplies(taskId: string, commentId: string) {
  const raw = await httpRequest<{ data?: SocialPostComment[]; page?: { next_cursor?: string | null; has_more?: boolean } }>(
    `${TASKS}/${enc(taskId)}/comments/${enc(commentId)}/replies/sync`, { method: 'POST', body: {}, rawEnvelope: true, noStore: true },
  );
  return { items: Array.isArray(raw?.data) ? raw.data : [], nextCursor: raw?.page?.next_cursor ?? null, hasMore: Boolean(raw?.page?.has_more) };
}
export const getSocialXEngagements = (taskId: string, kind: XEngagementKind, signal?: AbortSignal) =>
  httpGet<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/x-engagements`, { params: { kind }, noStore: true, signal });
export const syncSocialXEngagements = (taskId: string, payload: { kind: XEngagementKind; cursor?: string }) =>
  httpPost<Record<string, unknown>>(`${TASKS}/${enc(taskId)}/x-engagements/sync`, payload, { noStore: true });
