import { preferences } from '@vben/preferences';

import { baseRequestClient, requestClient } from '#/api/request';
import { $t } from '#/locales';

export type ChannelProvider = 'facebook' | 'instagram' | 'linkedin' | 'tiktok' | 'whatsapp' | 'x';
export type PersonalWhatsAppQrStatus = 'awaiting_qr' | 'connected';
export type PersonalWhatsAppDeviceStatus = 'awaiting_qr' | 'connected' | 'disconnected' | 'error' | 'pending';
export type PublishStatus = 'action_required' | 'cancelled' | 'failed' | 'preparing'
  | 'queued' | 'result_unknown' | 'submitting' | 'succeeded' | 'uploading';
export type BatchStatus = 'cancelled' | 'failed' | 'partially_succeeded' | 'queued'
  | 'result_unknown' | 'running' | 'succeeded';
export type PublishContentType = 'photos' | 'text' | 'video';
export type PublishMediaKind = 'image' | 'video';
export type PublishDeleteState = 'delete_failed' | 'deleted' | 'deleted_missing' | 'deleting' | 'manual_deleted';
export type PublishOptionValue = boolean | string | string[];
export type PublishOptionsMap = Record<string, PublishOptionValue>;

export type PublishHistoryView = 'all' | 'attention' | 'finished' | 'progress';
export type PublishHistoryGrouping = 'account' | 'batch';

export interface PublishHistoryQuery {
  groupBy?: PublishHistoryGrouping;
  view?: PublishHistoryView;
  accountId?: string;
  cursor?: null | string;
  from?: string;
  limit?: number;
  mine?: boolean;
  provider?: string;
  status?: string;
  to?: string;
}

export interface PublishPresenceResult {
  checked: number;
  removed: number;
  unknown: number;
}

/**
 * 能力目录中的一种发布形态。
 * `form` 是服务端形态标识；前端按 `contentType` 决定素材与文案校验，不依赖具体命名。
 * 旧服务端只返回 `contentTypes` 时由前端降级合成形态。
 */
export interface PlatformPublishForm {
  form: string;
  contentType: PublishContentType;
  enabled: boolean;
  textRequired: boolean;
  mediaRequired: boolean;
  maxMedia: number;
  maxMediaBytes: number;
  maxTextCodePoints: number;
  mediaMimeTypes: string[];
  minVideoDurationSec?: number;
  maxVideoDurationSec?: number;
  maxVideoBytes?: number;
}
export interface PlatformLimits {
  maxImageBytes?: number;
  maxImages?: number;
  maxTargets: number;
  maxTextCodePoints?: number;
  imageMimeTypes?: string[];
  videoMimeTypes?: string[];
  maxVideoBytes?: number;
  minVideoDurationSec?: number;
  maxVideoDurationSec?: number;
  /** S-126：经渠道验证支持时 X 可携带最多 1 个企业官网链接。 */
  linksSupported?: boolean;
  maxOfficialWebsiteLinks?: number;
  allowedOfficialWebsiteHosts?: string[];
}
export interface PlatformCapability {
  provider: ChannelProvider;
  /** 形态目录；缺少时按旧字段 `contentTypes` 降级。 */
  forms?: PlatformPublishForm[];
  /** 旧能力字段，保留兼容。 */
  contentTypes: string[];
  limits: PlatformLimits;
}
export interface ChannelCapabilities {
  publishing: {
    draftsAvailable?: boolean;
    enabled: boolean;
    historyAvailable?: boolean;
    providers: PlatformCapability[];
  };
  personalWhatsApp: { enabled: boolean; state: string };
}
export interface ChannelAccount {
  id: string;
  provider: ChannelProvider;
  displayName: string;
  connectionStatus: 'action_required' | 'connected' | 'disabled' | 'disconnected' | 'pending';
  /** 脱敏外部标识（个人 WhatsApp 为脱敏号码），仅用于展示。 */
  externalIdentifier?: string;
  healthStatus: string;
  profileMissing?: boolean;
  resourceVersion: number;
  riskStatus?: string;
  unbindPending: boolean;
}

/** 为当前空间创建待扫码的个人 WhatsApp 渠道账号。 */
export interface PersonalWhatsAppAccount {
  /** 创建结果的新账号 ID（契约字段）。 */
  accountId: string;
  /** 兼容后端直接返回渠道账号对象（含 id）时的读取。 */
  id?: string;
}
/** 发起/复用扫码会话或重扫后的简短状态（不含二维码原文）。 */
export interface PersonalWhatsAppSession {
  status: PersonalWhatsAppSessionStatus;
  generation: number;
  expiresAt?: string;
}
/** 正常发起时为 awaiting_qr / connected；后端可能透传桥接的终态。 */
export type PersonalWhatsAppSessionStatus = PersonalWhatsAppQrStatus | 'disconnected' | 'error';
export interface PersonalWhatsAppQrCode {
  status: 'awaiting_qr';
  generation: number;
  /** 后端只返回可直接展示的 data URL，前端不保存二维码原文。 */
  qrDataUrl: string;
  expiresAt: string;
}
export interface PersonalWhatsAppQrConnected {
  status: 'connected';
  generation: number;
}
export type PersonalWhatsAppQr = PersonalWhatsAppQrCode | PersonalWhatsAppQrConnected;
export interface PersonalWhatsAppDeviceProfile {
  name?: string;
  phoneLast4?: string;
}
export interface PersonalWhatsAppDevice {
  status: PersonalWhatsAppDeviceStatus;
  generation: number;
  accountProfile?: PersonalWhatsAppDeviceProfile;
  /** 后端设备视图可能直接返回账号展示字段（脱敏号码等），作为 accountProfile 的兜底。 */
  displayName?: string;
  externalIdentifier?: string;
}
export interface ConnectionAttempt {
  id: string;
  provider: ChannelProvider;
  status: string;
  accountId?: string;
  authorization?: { path: string };
  account?: ChannelAccount;
  profileShared?: boolean;
  snapshotVersion?: number;
  destinations?: { id: string; displayName: string; availability: string }[];
}
export interface SelectedChannelAccount {
  account: ChannelAccount;
  disposition: 'created' | 'existing';
}

export interface PublishMetricsSummary {
  viewsCount: null | number;
  reachCount: null | number;
  likesCount: null | number;
  commentsCount: null | number;
  sharesCount: null | number;
  savesCount: null | number;
  fromSnapshot: boolean;
  asOf: null | string;
  syncStatus: null | string;
}

export interface PublishRow {
  taskId: string;
  channelAccountId: string;
  provider: string;
  contentType: PublishContentType;
  status: PublishStatus;
  progressStage: PublishStatus;
  errorCode: null | string;
  resourceVersion: number;
  resultUrl: null | string;
  actorId?: null | string;
  actorName?: null | string;
  platformOptions?: Record<string, unknown>;
  deleteState?: null | PublishDeleteState;
  deletedAt?: null | string;
  deletedBy?: null | string;
  deletedByName?: null | string;
  deleteErrorCode?: null | string;
  cancelledAt?: null | string;
  cancelledBy?: null | string;
  cancelledByName?: null | string;
  /** 供应商返回的可读警告（当前服务端未持久化，字段缺失时忽略）。 */
  warning?: null | string;
  metricsSummary?: null | PublishMetricsSummary;
}

export interface PostAnalyticsHistoryPoint {
  bucketAt: string;
  viewsCount: null | number;
  reachCount: null | number;
  likesCount: null | number;
  commentsCount: null | number;
  sharesCount: null | number;
  savesCount: null | number;
}

export interface FacebookInsightsView {
  postMediaView: null | number;
  reactionsByType: null | Record<string, number>;
  clicksByType: null | Record<string, number>;
  videoViewTimeMs: null | number;
  videoRetentionGraph: null | Record<string, number>;
}

export interface PostAnalyticsDetail {
  taskId: string;
  provider: 'facebook' | 'instagram' | 'tiktok' | 'x';
  contentType: string;
  status: string;
  resultUrl: null | string;
  publishedAt: string;
  accountId: string;
  accountDisplayName: string;
  accountStatus: string;
  accountCapabilities: string[];
  upstreamPostId: null | string;
  core: null | {
    viewsCount: null | number;
    reachCount: null | number;
    likesCount: null | number;
    commentsCount: null | number;
    sharesCount: null | number;
    savesCount: null | number;
  };
  missingFields: Record<string, string>;
  platformMetrics: Record<string, unknown>;
  facebookInsights: null | FacebookInsightsView;
  facebookInsightsCachedAt: null | string;
  sync: {
    status: string;
    errorCode: null | string;
    asOf: null | string;
    cooldownUntil: null | string;
    fromSnapshot: boolean;
    snapshotNotice: null | string;
  };
  history: PostAnalyticsHistoryPoint[];
}

export interface PostCommentItem {
  id: string;
  taskId: string;
  provider: 'facebook' | 'instagram' | 'tiktok' | 'x';
  parentCommentId: null | string;
  parentExternalId: null | string;
  externalCommentId: string;
  authorHandle: null | string;
  authorDisplayName: null | string;
  authorAvatarUrl: null | string;
  bodyText: string;
  likeCount: number;
  replyCount: number;
  isHidden: boolean;
  isPinned: boolean;
  isLikedByAccount: boolean;
  isOwnComment: boolean;
  privateRepliedAt: null | string;
  platformExtra: Record<string, unknown>;
  commentedAt: string;
}

export type XEngagementKind = 'liking_users' | 'quote_posts' | 'reposted_by';
export type CommentActionVerb = 'edit' | 'hide' | 'like' | 'pin' | 'unhide' | 'unlike' | 'unpin';

export interface XEngagementsResult {
  kind: XEngagementKind;
  data: Array<Record<string, unknown>>;
  cachedAt: null | string;
  nextSyncAllowedAt?: null | string;
  fromCache: boolean;
  /** S-137：X 互动列表下一页游标，存在时允许按需加载下一页。 */
  nextCursor?: null | string;
  hasMore?: boolean;
}

export interface VerifiedInboundWhatsappResult {
  verified: boolean;
  phoneMatched: boolean;
  conversationId: null | string;
  inboundPhoneDigits: null | string;
  inboundPhoneMasked: null | string;
  lastInboundAt: null | string;
  mismatchReason: 'NO_INBOUND_PHONE' | 'PHONE_MISMATCH' | null;
}
export interface PublishTask extends PublishRow {
  batchId: string;
  batchTaskCount?: number;
  matchesFilter?: boolean;
  batchStatus?: BatchStatus;
  batchVersion?: number;
  text: string;
  assetIds: string[];
  createdAt: string;
  updatedAt: string;
}
export interface PublishBatch {
  batchId: string;
  actorId?: null | string;
  actorName?: null | string;
  status: BatchStatus;
  resourceVersion: number;
  summary: Record<PublishStatus, number> & { total: number };
  tasks: PublishRow[];
  createdAt: string;
  updatedAt: string;
}

export interface PublishAsset {
  id: string;
  kind?: PublishMediaKind;
  mimeType?: string;
  status: string;
  byteLength?: number;
  width?: null | number;
  height?: null | number;
  /** 服务端校验后返回，未校验/图片为 null。 */
  durationMs?: null | number;
}
/** 素材声明时可选携带的客户端元数据；服务端会独立校验，不信任这些值。 */
export interface PublishAssetMetadata {
  durationMs?: number;
  height?: number;
  width?: number;
}

/**
 * 账号级 TikTok 发布设置（`GET /channels/accounts/:id/tiktok-settings`）。
 * 拿到 200 即代表设置可用；不可用时由错误码表达，不存在半成功。
 * `disableComment` 等为 true 表示账号本身已关闭该交互，前端应禁用对应开关。
 */
export interface TikTokAccountSettings {
  provider: 'tiktok';
  privacyLevelOptions: string[];
  disableComment: boolean;
  disableDuet: boolean;
  disableStitch: boolean;
  maxVideoPostDurationSec: number;
  commercialDisclosureOptions: null | string[];
  isAigcField: boolean;
  refreshedAt: string;
}

export type DraftAssetScope = 'crop_source' | 'override' | 'shared';

export interface DraftAccountSnapshot {
  displayName: string;
  provider: ChannelProvider;
}

export interface PublishDraftAsset {
  assetId: string;
  available: boolean;
  byteLength: null | number;
  durationMs: null | number;
  fileName: null | string;
  height: null | number;
  igCropped: boolean;
  kind: null | PublishMediaKind;
  mimeType: null | string;
  position: number;
  previewUrl: string;
  provider: '' | ChannelProvider;
  scope: DraftAssetScope;
  width: null | number;
}

export interface PublishDraftEditorState {
  customText: Partial<Record<ChannelProvider, string>>;
  evidenceDraftId?: string;
  mediaOverrideProviders: ChannelProvider[];
  pinnedForms: Partial<Record<ChannelProvider, boolean>>;
  providerOptions: Partial<Record<ChannelProvider, PublishOptionsMap>>;
  selectedForms: Partial<Record<ChannelProvider, string>>;
  targetAccountIds: string[];
  targetAccountSnapshots: Record<string, DraftAccountSnapshot>;
}

export interface PublishDraft {
  assets: PublishDraftAsset[];
  commonText: string;
  createdAt: string;
  createdBy: string;
  createdByName: null | string;
  draftId: string;
  editorState: PublishDraftEditorState;
  providers: ChannelProvider[];
  resourceVersion: number;
  schemaVersion: number;
  updatedAt: string;
  updatedBy: string;
  updatedByName: null | string;
}

export interface SavePublishDraftAssetInput {
  assetId: string;
  fileName?: string;
  igCropped?: boolean;
  position: number;
  provider?: '' | ChannelProvider;
  scope: DraftAssetScope;
}

export interface SavePublishDraftInput {
  assets: SavePublishDraftAssetInput[];
  commonText: string;
  editorState: PublishDraftEditorState;
  expectedResourceVersion?: number;
}

export const DRAFT_SEARCH_MAX_LENGTH = 200;

export function normalizeDraftSearchQuery(raw: null | string | undefined): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const normalized = trimmed.normalize('NFC');
  let out = '';
  let count = 0;
  for (const ch of normalized) {
    if (count >= DRAFT_SEARCH_MAX_LENGTH) break;
    out += ch;
    count += 1;
  }
  return out.trimEnd();
}

export interface PublishDraftListQuery {
  cursor?: null | string;
  limit?: number;
  mine?: boolean;
  provider?: string;
  q?: string;
}

const accounts = '/channels/accounts';
const whatsappAccounts = '/channels/whatsapp/accounts';
const batches = '/channels/content/publish-batches';
const tasks = '/channels/content/publish-tasks';
const drafts = '/channels/content/drafts';
const assets = '/channels/content/assets';
const silent = { silentErrorToast: true } as Record<string, unknown>;
const id = encodeURIComponent;
const attempts = accounts + '/connection-attempts';
function attempt(value: string) { return attempts + '/' + id(value); }
function idempotent(key: string) {
  return { ...silent, headers: { 'Idempotency-Key': key } };
}

function publishHistoryParams(query: PublishHistoryQuery) {
  const params: Record<string, unknown> = { limit: query.limit ?? 12 };
  if (query.cursor) params.cursor = query.cursor;
  if (query.groupBy) params.groupBy = query.groupBy;
  if (query.view) params.view = query.view;
  if (query.mine) params.mine = 'true';
  if (query.provider) params.provider = query.provider;
  if (query.accountId) params.accountId = query.accountId;
  if (query.status) params.status = query.status;
  if (query.from) params.from = query.from;
  if (query.to) params.to = query.to;
  return params;
}

export const channelsApi = {
  capabilities: (options?: { signal?: AbortSignal }) =>
    requestClient.get<ChannelCapabilities>('/channels/capabilities', { ...silent, signal: options?.signal }),
  accounts: (options?: { signal?: AbortSignal }) =>
    requestClient.get<ChannelAccount[]>(accounts, { ...silent, signal: options?.signal }),
  syncAccounts: (options?: { signal?: AbortSignal }) =>
    requestClient.post<{ checked: number; changed: number; unverifiedAccountIds: string[] }>(
      accounts + '/sync', undefined, { ...silent, signal: options?.signal },
    ),
  start: (provider: ChannelProvider, key: string) =>
    requestClient.post<ConnectionAttempt>(attempts, { provider }, idempotent(key)),
  attempt: (attemptId: string) => requestClient.get<ConnectionAttempt>(attempt(attemptId), silent),
  refreshAttempt: (attemptId: string) => requestClient.post<ConnectionAttempt>(attempt(attemptId) + '/refresh', {}, silent),
  cancelAttempt: (attemptId: string) => requestClient.post<ConnectionAttempt>(attempt(attemptId) + '/cancel', {}, silent),
  select: (attemptId: string, snapshotVersion: number, destinationIds: string[], key: string) =>
    requestClient.post<SelectedChannelAccount[]>(attempt(attemptId) + '/destinations', {
      snapshotVersion, destinationIds,
    }, idempotent(key)),
  reauthorize: (accountId: string) => requestClient.post<ConnectionAttempt>(accounts + '/' + id(accountId) + '/reauthorize', {}, silent),
  disable: (accountId: string, expectedResourceVersion?: number, key?: string) => requestClient.post<ChannelAccount>(
    accounts + '/' + id(accountId) + '/disable',
    expectedResourceVersion === undefined ? {} : { expectedResourceVersion },
    {
      ...silent,
      headers: {
        ...(expectedResourceVersion === undefined ? {} : { 'X-Resource-Version': String(expectedResourceVersion) }),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
    },
  ),
  unbind: (accountId: string, expectedResourceVersion?: number, key?: string) => requestClient.delete<ChannelAccount>(
    accounts + '/' + id(accountId),
    {
      ...silent,
      ...(expectedResourceVersion === undefined ? {} : { params: { expectedResourceVersion } }),
      headers: {
        ...(expectedResourceVersion === undefined ? {} : { 'X-Resource-Version': String(expectedResourceVersion) }),
        ...(key ? { 'Idempotency-Key': key } : {}),
      },
    },
  ),
  createPersonalWhatsAppAccount: (displayName?: string) => requestClient.post<PersonalWhatsAppAccount>(
    whatsappAccounts, displayName ? { displayName } : {}, silent,
  ),
  startPersonalWhatsAppQr: (accountId: string) => requestClient.post<PersonalWhatsAppSession>(
    accounts + '/' + id(accountId) + '/qr', {}, silent,
  ),
  personalWhatsAppQr: (accountId: string) => requestClient.get<PersonalWhatsAppQr>(
    accounts + '/' + id(accountId) + '/qr', silent,
  ),
  personalWhatsAppDevice: (accountId: string) => requestClient.get<PersonalWhatsAppDevice>(
    accounts + '/' + id(accountId) + '/device', silent,
  ),
  rescanPersonalWhatsApp: (accountId: string) => requestClient.post<PersonalWhatsAppSession>(
    accounts + '/' + id(accountId) + '/rescan', {}, silent,
  ),
  logoutPersonalWhatsApp: (accountId: string) => requestClient.post<{ status: 'disconnected' }>(
    accounts + '/' + id(accountId) + '/logout', {}, silent,
  ),
  disconnectPersonalWhatsApp: (accountId: string) => requestClient.post<{ status: 'disconnected' }>(
    accounts + '/' + id(accountId) + '/disconnect', {}, silent,
  ),
  /** 声明素材；`kind` 缺省按图片兼容旧调用。可选元数据仅作参考，服务端会独立校验。 */
  declareAsset: (
    file: File,
    sha256Hex: string,
    kind: PublishMediaKind = 'image',
    metadata: PublishAssetMetadata = {},
    options?: { signal?: AbortSignal },
  ) => requestClient.post<PublishAsset>(assets, {
    kind,
    mimeType: file.type,
    byteLength: file.size,
    sha256Hex,
    ...(metadata.durationMs === undefined ? {} : { durationMs: metadata.durationMs }),
    ...(metadata.width === undefined ? {} : { width: metadata.width }),
    ...(metadata.height === undefined ? {} : { height: metadata.height }),
  }, { ...silent, signal: options?.signal }),
  getAsset: (assetId: string, options?: { signal?: AbortSignal }) =>
    requestClient.get<PublishAsset>(assets + '/' + id(assetId), { ...silent, signal: options?.signal }),
  declareImage: (file: File, sha256Hex: string) => requestClient.post<PublishAsset>(assets, {
    kind: 'image', mimeType: file.type, byteLength: file.size, sha256Hex,
  }, silent),
  uploadAsset: (assetId: string, file: File, options?: { signal?: AbortSignal }) => requestClient.put<PublishAsset>(assets + '/' + id(assetId) + '/content', file, {
    ...silent, signal: options?.signal, headers: { 'Content-Type': file.type },
  }),
  uploadImage: (assetId: string, file: File) => requestClient.put<PublishAsset>(assets + '/' + id(assetId) + '/content', file, {
    ...silent, headers: { 'Content-Type': file.type },
  }),
  tiktokSettings: (accountId: string, options?: { signal?: AbortSignal }) => requestClient.get<TikTokAccountSettings>(
    accounts + '/' + id(accountId) + '/tiktok-settings', { ...silent, signal: options?.signal },
  ),
  publish: (
    accountIds: string[],
    text: string,
    platformAssetIds: Record<string, string[]>,
    platformOptions: Record<string, PublishOptionsMap>,
    key: string,
    evidenceDraftId?: string,
  ) => requestClient.post<PublishBatch>(batches, {
    ...(evidenceDraftId ? { evidenceDraftId } : {}),
    content: { text, assetIds: [] }, targetAccountIds: accountIds, platformAssetIds, platformOptions,
  }, idempotent(key)),
  batch: (batchId: string, options?: { signal?: AbortSignal }) =>
    requestClient.get<PublishBatch>(batches + '/' + id(batchId), { ...silent, signal: options?.signal }),
  task: (taskId: string, options?: { signal?: AbortSignal }) =>
    requestClient.get<PublishTask>(tasks + '/' + id(taskId), { ...silent, signal: options?.signal }),
  reconcile: (taskId: string) => requestClient.post<PublishTask>(tasks + '/' + id(taskId) + '/reconcile', {}, silent),
  withdraw: (taskId: string) => requestClient.post<PublishTask>(tasks + '/' + id(taskId) + '/withdraw', {}, silent),
  deletePost: (taskId: string) => requestClient.post<PublishTask>(tasks + '/' + id(taskId) + '/delete', {}, silent),
  setManualDeleted: (taskId: string, deleted: boolean) =>
    requestClient.post<PublishTask>(tasks + '/' + id(taskId) + '/manual-delete', { deleted }, silent),
  async history(input: null | PublishHistoryQuery | string, options?: { signal?: AbortSignal }) {
    const query: PublishHistoryQuery = typeof input === 'string' || input === null
      ? { cursor: input }
      : input;
    const response = await baseRequestClient.get<unknown>(tasks, {
      headers: { 'Accept-Language': preferences.app.locale },
      params: publishHistoryParams(query),
      signal: options?.signal,
    });
    const envelope = (response as { data: { data: PublishTask[]; counts?: Record<PublishHistoryView, number>; page: { next_cursor: null | string } } }).data;
    return { items: envelope.data, nextCursor: envelope.page.next_cursor, counts: envelope.counts };
  },
  checkPublishPresence: (query: PublishHistoryQuery, options?: { signal?: AbortSignal }) =>
    requestClient.post<PublishPresenceResult>(tasks + '/check-presence', {}, {
      ...silent, params: publishHistoryParams(query), signal: options?.signal,
    }),
  postAnalytics: (taskId: string) =>
    requestClient.get<PostAnalyticsDetail>(tasks + '/' + id(taskId) + '/analytics', silent),
  refreshPostAnalytics: (taskId: string) =>
    requestClient.post<PostAnalyticsDetail>(tasks + '/' + id(taskId) + '/analytics/refresh', {}, silent),
  syncFacebookInsights: (taskId: string) =>
    requestClient.post<PostAnalyticsDetail>(tasks + '/' + id(taskId) + '/facebook-insights/sync', {}, silent),
  async postComments(
    taskId: string,
    params: { cursor?: null | string; includeHidden?: boolean; limit?: number; parentCommentId?: string } = {},
  ) {
    const response = await baseRequestClient.get<unknown>(tasks + '/' + id(taskId) + '/comments', {
      headers: { 'Accept-Language': preferences.app.locale },
      params: {
        limit: params.limit ?? 20,
        includeHidden: params.includeHidden === false ? 'false' : 'true',
        ...(params.cursor ? { cursor: params.cursor } : {}),
        ...(params.parentCommentId ? { parentCommentId: params.parentCommentId } : {}),
      },
    });
    const envelope = (response as { data: { data: PostCommentItem[]; page: { next_cursor: null | string } } }).data;
    return { items: envelope.data, nextCursor: envelope.page.next_cursor };
  },
  async syncCommentReplies(taskId: string, commentId: string) {
    const response = await baseRequestClient.post<unknown>(
      tasks + '/' + id(taskId) + '/comments/' + id(commentId) + '/replies/sync',
      {},
      { headers: { 'Accept-Language': preferences.app.locale } },
    );
    const envelope = (response as { data: { data: PostCommentItem[]; page: { next_cursor: null | string } } }).data;
    return { items: envelope.data, nextCursor: envelope.page.next_cursor };
  },
  createComment: (
    taskId: string,
    payload: { message: string; parentCommentId?: string },
    key: string,
  ) => requestClient.post<{ comment: PostCommentItem; delayedIndexHint: boolean }>(
    tasks + '/' + id(taskId) + '/comments',
    payload,
    idempotent(key),
  ),
  sendPrivateReply: (
    taskId: string,
    commentId: string,
    payload: { buttons?: Array<{ title: string; url: string }>; message: string },
    key: string,
  ) => requestClient.post<{ messageId: null | string; privateRepliedAt: string }>(
    tasks + '/' + id(taskId) + '/comments/' + id(commentId) + '/private-reply',
    payload,
    idempotent(key),
  ),
  actOnComment: (
    taskId: string,
    commentId: string,
    payload: { action: CommentActionVerb; message?: string },
  ) => requestClient.post<{ comment: PostCommentItem }>(
    tasks + '/' + id(taskId) + '/comments/' + id(commentId) + '/action',
    payload,
    silent,
  ),
  updateCommentSettings: (taskId: string, enabled: boolean) =>
    requestClient.post<{ commentsEnabled: boolean }>(
      tasks + '/' + id(taskId) + '/comments/settings',
      { enabled },
      silent,
    ),
  deleteComment: (taskId: string, commentId: string) =>
    requestClient.delete<{ deleted: true }>(
      tasks + '/' + id(taskId) + '/comments/' + id(commentId),
      silent,
    ),
  xEngagements: (taskId: string, kind: XEngagementKind) =>
    requestClient.get<XEngagementsResult>(tasks + '/' + id(taskId) + '/x-engagements', { ...silent, params: { kind } }),
  syncXEngagements: (taskId: string, kind: XEngagementKind, cursor?: string) =>
    requestClient.post<XEngagementsResult>(
      tasks + '/' + id(taskId) + '/x-engagements/sync',
      cursor ? { kind, cursor } : { kind },
      silent,
    ),
  /** S-114：查询线索/号码在当前空间是否已有已核实客户来询的 WhatsApp 原会话。 */
  verifiedInboundWhatsapp: (params: { leadId?: string; phone?: string }) =>
    requestClient.get<VerifiedInboundWhatsappResult>('/channels/chat/verified-inbound', {
      ...silent,
      params: {
        ...(params.leadId ? { leadId: params.leadId } : {}),
        ...(params.phone ? { phone: params.phone } : {}),
      },
    }),
  /** 社媒内容草稿箱（空间内共享查看、作者与管理员写删、乐观锁保护）。 */
  drafts: {
    async list(query: PublishDraftListQuery = {}, options?: { signal?: AbortSignal }) {
      const params: Record<string, unknown> = { limit: query.limit ?? 20 };
      if (query.cursor) params.cursor = query.cursor;
      if (query.mine) params.mine = 'true';
      if (query.provider) params.provider = query.provider;
      const q = normalizeDraftSearchQuery(query.q);
      if (q) params.q = q;
      const response = await baseRequestClient.get<unknown>(drafts, {
        headers: { 'Accept-Language': preferences.app.locale },
        params,
        signal: options?.signal,
      });
      const envelope = (response as {
        data: {
          data: PublishDraft[];
          page: { next_cursor: null | string; total?: number };
        };
      }).data;
      const total = typeof envelope.page?.total === 'number'
        && Number.isFinite(envelope.page.total)
        && envelope.page.total >= 0
        ? envelope.page.total
        : null;
      return { items: envelope.data, nextCursor: envelope.page.next_cursor, total };
    },
    get: (draftId: string, options?: { signal?: AbortSignal }) =>
      requestClient.get<PublishDraft>(drafts + '/' + id(draftId), { ...silent, signal: options?.signal }),
    create: (payload: SavePublishDraftInput, key: string, options?: { signal?: AbortSignal }) =>
      requestClient.post<PublishDraft>(drafts, payload, { ...idempotent(key), signal: options?.signal }),
    update: (draftId: string, payload: SavePublishDraftInput & { expectedResourceVersion: number }, options?: { signal?: AbortSignal }) =>
      requestClient.put<PublishDraft>(drafts + '/' + id(draftId), payload, { ...silent, signal: options?.signal }),
    remove: (draftId: string, expectedResourceVersion?: number, options?: { signal?: AbortSignal }) =>
      requestClient.delete<{ deleted: true; draftId: string }>(drafts + '/' + id(draftId), {
        ...silent, signal: options?.signal,
        ...(expectedResourceVersion === undefined ? {} : { params: { expectedResourceVersion } }),
      }),
  },
};

export function authorizationPath(value: ConnectionAttempt): null | string {
  const expected = '/api' + attempt(value.id) + '/authorize';
  return value.authorization?.path === expected ? expected : null;
}

/** 从错误响应信封读取公共错误码；不读取、不展示原始响应对象。 */
export function channelErrorCode(error: unknown): string | undefined {
  const code = (error as { response?: { data?: { error?: { code?: unknown } } } })?.response?.data?.error?.code;
  return typeof code === 'string' ? code : undefined;
}

export function isAbortError(error: unknown): boolean {
  const err = error as { code?: unknown; name?: unknown } | null | undefined;
  return err?.code === 'ERR_CANCELED' || err?.name === 'AbortError' || err?.name === 'CanceledError';
}

export function channelError(error: unknown): string {
  return channelErrorText(channelErrorCode(error));
}

/** 按公共错误码映射文案；未知错误码回退到可重试提示。 */
export function channelErrorText(code: null | string | undefined): string {
  if (code === 'DELETE_IDENTITY_CHANGED') return $t('gainosChannels.history.verifyDeletion');
  const key = code ? channelErrorKeys[code] : undefined;
  return $t('gainosChannels.errors.' + (key ?? 'retry'));
}

const channelErrorKeys: Record<string, string> = {
  ACCOUNT_NOT_CONNECTED: 'account',
  ACCOUNT_REAUTH_REQUIRED: 'account',
  PUBLISH_ACTOR_REAUTH_REQUIRED: 'publishActorReauth',
  ACCOUNT_VERSION_CONFLICT: 'retry',
  ACCOUNT_HAS_ACTIVE_TASKS: 'activeTasks',
  ADMIN_REQUIRED: 'adminRequired',
  ASSET_DECLARATION_INVALID: 'assetDeclaration',
  ASSET_OBJECT_UNAVAILABLE: 'asset',
  ASSET_SIZE_EXCEEDED: 'assetSize',
  ASSET_STATE_INVALID: 'assetState',
  ASSET_UPLOAD_DEADLINE_EXCEEDED: 'uploadTimeout',
  ASSET_VALIDATION_FAILED: 'asset',
  CHATWOOT_NOT_PROVISIONED: 'chatwootNotProvisioned',
  CHANNEL_PLATFORM_DISABLED: 'platformDisabled',
  CHANNEL_PLATFORM_UNSUPPORTED: 'platformUnsupported',
  CHANNEL_PROVIDER_UNAVAILABLE: 'providerUnavailable',
  CHANNEL_PUBLISHING_DISABLED: 'unavailable',
  CHANNEL_PUBLISHING_NOT_READY: 'unavailable',
  CHANNEL_PUBLISH_CONTRACT_UNAVAILABLE: 'contractUnavailable',
  CHANNEL_RESOURCE_NOT_FOUND: 'notFound',
  CHANNEL_STORAGE_UNAVAILABLE: 'unavailable',
  CHANNEL_TIKTOK_SETTINGS_UNSUPPORTED: 'tiktokSettingsUnsupported',
  CONNECTION_OPTIONS_EXPIRED: 'connectionExpired',
  CONNECTION_OPTIONS_INVALID: 'connectionOptionsInvalid',
  CONTENT_LENGTH_REQUIRED: 'uploadIncomplete',
  CONTENT_TYPE_UNSUPPORTED: 'contentType',
  DESTINATION_ALREADY_BOUND: 'channelAlreadyBound',
  DRAFT_EMPTY: 'draftEmpty',
  DRAFT_VALIDATION_FAILED: 'draftValidation',
  IDEMPOTENCY_CONFLICT: 'idempotency',
  IDEMPOTENCY_KEY_INVALID: 'retry',
  IDEMPOTENCY_KEY_REQUIRED: 'reloadAndRetry',
  DELETE_RESULT_UNKNOWN: 'deleteResultUnknown',
  UPSTREAM_REQUEST_FAILED: 'upstreamRequestFailed',
  UPSTREAM_RESPONSE_INVALID: 'resultInvalid',
  COMMENT_WRITE_UNCONFIRMED: 'commentWriteUnconfirmed',
  COMMENT_WRITE_IN_PROGRESS: 'commentWriteInProgress',
  COMMENT_DUPLICATE_UNCONFIRMED: 'commentDuplicateUnconfirmed',
  COMMENT_NOT_SYNCED: 'commentNotSynced',
  PRIVATE_REPLY_ALREADY_SENT: 'privateReplyAlreadySent',
  UPSTREAM_POST_IDENTITY_MISMATCH: 'postIdentityUnverified',
  UPSTREAM_POST_IDENTITY_UNVERIFIED: 'postIdentityUnverified',
  IDEMPOTENCY_KEY_REUSED: 'idempotency',
  NO_DESTINATIONS_AVAILABLE: 'noDestinations',
  PLATFORM_CONSTRAINT_REJECTED: 'platformConstraint',
  PROFILE_LIMIT_REACHED: 'profileLimit',
  PUBLISH_ASSET_INTEGRITY_INVALID: 'asset',
  PUBLISH_ASSET_NOT_FOUND: 'asset',
  PUBLISH_ASSET_STORAGE_UNAVAILABLE: 'unavailable',
  PUBLISH_CONTRACT_UNAVAILABLE: 'contractUnavailable',
  PUBLISH_DRAFT_FORBIDDEN: 'draftForbidden',
  PUBLISH_DRAFT_NOT_FOUND: 'draftNotFound',
  PUBLISH_DRAFT_VERSION_CONFLICT: 'draftVersionConflict',
  PUBLISH_EXECUTION_PAUSED: 'executionPaused',
  PUBLISH_EXECUTION_TIMEOUT: 'executionTimeout',
  PUBLISH_FORM_MEDIA_MISMATCH: 'formMediaMismatch',
  PUBLISH_FORM_NOT_RELEASED: 'formNotReleased',
  PUBLISH_IMAGE_DIMENSIONS_INVALID: 'imageDimensions',
  PUBLISH_LEASE_EXPIRED: 'leaseExpired',
  PUBLISH_LINKS_NOT_RELEASED: 'links',
  PUBLISH_MEDIA_LIMIT_EXCEEDED: 'mediaLimit',
  PUBLISH_MEDIA_REQUIRED: 'mediaRequired',
  PUBLISH_MEDIA_TYPE_UNSUPPORTED: 'mediaType',
  PUBLISH_RECONCILIATION_NOT_ALLOWED: 'reconcileUnsupported',
  PUBLISH_RECONCILIATION_UNSUPPORTED: 'reconcileUnsupported',
  PUBLISH_RESULT_INVALID: 'resultInvalid',
  PUBLISH_RESULT_STILL_UNKNOWN: 'unknown',
  PUBLISH_RESULT_UNKNOWN: 'resultUnknown',
  PUBLISH_RETRY_EXHAUSTED: 'retryExhausted',
  PUBLISH_SETTINGS_CONFLICT: 'settingsConflict',
  PUBLISH_SETTINGS_REQUIRED: 'settingsRequired',
  PUBLISH_SETTINGS_STALE: 'settingsStale',
  PUBLISH_SUBMISSION_CHECK_UNAVAILABLE: 'resultUnknown',
  PUBLISH_TARGETS_NOT_RELEASED: 'targetsNotReleased',
  PUBLISH_VIDEO_CODEC_INVALID: 'videoCodec',
  PUBLISH_VIDEO_DURATION_INVALID: 'videoDuration',
  PUBLISH_VIDEO_INVALID: 'video',
  PUBLISH_WORKER_STOPPING: 'unavailable',
  PUBLISH_WORKER_UNAVAILABLE: 'unavailable',
  PUBLISH_WORKSPACE_UNAVAILABLE: 'unavailable',
  PUBLISH_WORK_ITEM_INVALID: 'workItemInvalid',
  TIKTOK_INBOX_FALLBACK_REJECTED: 'draft',
  TIKTOK_RECONNECT_REQUIRED: 'tiktokReconnect',
  UPSTREAM_RATE_LIMITED: 'rateLimited',
  UPSTREAM_UNAVAILABLE: 'unavailable',
  VALIDATION_ERROR: 'retry',
  X_LINKS_NOT_SUPPORTED: 'xLinks',
  X_LINK_LIMIT_EXCEEDED: 'xLinkLimitExceeded',
  X_OFFICIAL_WEBSITE_LINK_ONLY: 'xOfficialWebsiteLinkOnly',
  ACCOUNT_OCCUPIED: 'accountOccupied',
  QR_NOT_AVAILABLE: 'qrNotAvailable',
  PERSONAL_WHATSAPP_BRIDGE_CONFLICT: 'unavailable',
  PERSONAL_WHATSAPP_BRIDGE_REQUEST_FAILED: 'unavailable',
  PERSONAL_WHATSAPP_BRIDGE_UNAVAILABLE: 'unavailable',
  PERSONAL_WHATSAPP_NOT_CONFIGURED: 'personalWhatsAppNotConfigured',
  PERSONAL_WHATSAPP_NOT_ENABLED: 'personalWhatsAppNotEnabled',
  ENGAGEMENT_REFRESH_COOLDOWN: 'engagementCooldown',
  ENGAGEMENT_SYNC_IN_PROGRESS: 'engagementBusy',
  ENGAGEMENT_UPSTREAM_NOT_CONFIGURED: 'unavailable',
  X_DAILY_READ_BUDGET: 'xDailyReadBudget',
  X_MANUAL_REFRESH_LIMIT: 'xManualRefreshLimit',
  X_DAILY_WRITE_LIMIT: 'xDailyWriteLimit',
  INSTAGRAM_DAILY_WRITE_LIMIT: 'instagramDailyWriteLimit',
  PRIVATE_REPLY_WINDOW_EXPIRED: 'privateReplyExpired',
  PRIVATE_REPLY_UNSUPPORTED: 'privateReplyUnsupported',
  COMMENT_NOT_FOUND: 'commentNotFound',
  COMMENT_ACTION_UNSUPPORTED: 'commentActionUnsupported',
  COMMENT_SETTINGS_UNSUPPORTED: 'commentActionUnsupported',
  UPSTREAM_POST_ID_MISSING: 'upstreamPostIdMissing',
  UPSTREAM_ACTION_FORBIDDEN: 'upstreamActionForbidden',
  X_RECONNECT_REQUIRED: 'xReconnectRequired',
  FORBIDDEN: 'forbidden',
  PUBLISH_WITHDRAW_NOT_ALLOWED: 'withdrawNotAllowed',
  PUBLISH_DELETE_NOT_ALLOWED: 'deleteNotAllowed',
  PUBLISH_DELETE_UNSUPPORTED: 'deleteUnsupported',
  PUBLISH_MANUAL_DELETE_UNSUPPORTED: 'manualDeleteUnsupported',
  PUBLISH_DELETE_IN_PROGRESS: 'deleteInProgress',
  PUBLISH_DELETE_NOT_REVERSIBLE: 'deleteNotReversible',
  PUBLISH_POST_DELETED: 'postDeleted',
};

/** 个人 WhatsApp 动作的错误文案：账号未连接时使用扫码语境，其余沿用渠道错误映射。 */
export function personalWhatsAppError(error: unknown): string {
  return channelErrorCode(error) === 'ACCOUNT_NOT_CONNECTED'
    ? $t('gainosChannels.errors.whatsappNotConnected')
    : channelError(error);
}


// —— CH-25 / P0 WhatsApp Sales Inbox 共享收件箱与线索关联 ——
export type ChatPeerTitleSource =
  | 'confirmed_buyer'
  | 'manual_buyer'
  | 'push_name_unverified'
  | 'masked_identifier'
  | 'short_code';

export interface ChatPeerView {
  title: string;
  titleSource: ChatPeerTitleSource;
  unverified: boolean;
  companyName: null | string;
  pushName: null | string;
  maskedIdentifier: null | string;
  stableShortCode: string;
  recipientBindingHash: string;
}

export type ChatLastMessageOrigin =
  | 'unknown'
  | 'inbound_peer'
  | 'saas_web'
  | 'other_device'
  | 'manual_phone_note';

export interface ChatLastMessageView {
  direction: 'incoming' | 'outgoing' | null;
  origin: ChatLastMessageOrigin | null;
  preview: null | string;
  mediaKind: null | string;
  at: null | string;
}

export interface ChatRelatedProjectView {
  id: string;
  title: string;
  state: string;
  buyerName: null | string;
}

export interface ChatConversationView {
  qualifiedLeadId?: string | null;
  id: string;
  channelAccountId: string;
  originChannelAccountId?: null | string;
  verifiedAccountIds?: string[];
  channelDisplayName: null | string;
  channelExternalIdentifier?: null | string;
  connectionStatus: string;
  peer?: ChatPeerView;
  lastMessage?: ChatLastMessageView;
  unreadCount?: number;
  awaitingSince?: null | string;
  hasDeliveryIssue?: boolean;
  relatedProjects?: ChatRelatedProjectView[];
  status: string;
  resourceVersion?: number;
  version?: number;
  lastMessageAt: null | string;
  updatedAt: string;
}

export type ChatAttachmentMediaCategory = 'image' | 'audio' | 'video' | 'document' | 'unknown';
export type ChatAttachmentAvailabilityStatus =
  | 'available'
  | 'missing'
  | 'download_failed'
  | 'unsupported'
  | 'oversize';

export interface ChatAttachmentView {
  id: string;
  mimeType: null | string;
  mediaCategory?: ChatAttachmentMediaCategory;
  fileSize: null | number;
  filename: null | string;
  availabilityStatus?: ChatAttachmentAvailabilityStatus;
  failureCode?: null | string;
  retryable?: boolean;
}

export interface ChatMissingAttachmentView {
  kind: string;
  declaredMimeType: null | string;
  filename: null | string;
  byteLength: null | number;
  reason: string;
  retryable: boolean;
}

export interface ChatDeliveryItemView {
  itemIndex: number;
  itemKind: string;
  filename: null | string;
  status: 'pending' | 'submitted' | 'failed' | 'result_unknown' | 'not_attempted';
  platformMessageId: null | string;
  errorCode: null | string;
  submittedAt: null | string;
}

export type ChatMessageOrigin = 'unknown' | 'inbound_peer' | 'saas_web' | 'other_device';

export interface ChatMessageView {
  commitmentVersion?: string;
  textVersion?: string;
  id: string;
  direction: 'incoming' | 'outgoing' | 'inbound' | 'outbound' | string;
  origin?: ChatMessageOrigin;
  authorDisplayName?: null | string;
  commandId?: null | string;
  platformMessageId?: null | string;
  status?: string;
  deliveryStatus?: string;
  deliveryItems?: ChatDeliveryItemView[];
  content: null | string;
  contentStatus?: 'available' | 'unavailable';
  contentRetryable?: boolean;
  sentAt?: null | string;
  createdAt: string;
  resourceVersion?: number;
  version?: number;
  attachments: ChatAttachmentView[];
  missingAttachments?: ChatMissingAttachmentView[];
}

export interface ChatManualNoteView {
  id: string;
  actorUserId: string;
  actorDisplayName: string;
  occurredAt: string;
  summary: string;
  reconciledMessageId: null | string;
  createdAt: string;
}

export type ChatReplyMode = 'standard' | 'clarification' | 'evidence_draft' | 'quote';

export interface ChatCommandView {
  id: string;
  conversationId: string;
  status: 'accepted' | 'failed' | 'processing' | 'queued' | 'result_unknown' | 'submitted' | 'action_required' | string;
  errorCode: null | string;
  messageId?: null | string;
  deliveryStatus?: null | string;
  replyMode?: ChatReplyMode | string;
  quoteVersionId?: null | string;
  quoteDispatchId?: null | string;
  deliveryItems?: ChatDeliveryItemView[];
  createdAt: string;
  updatedAt?: string;
  resourceVersion?: number;
}

export interface ChatGuardIssueView {
  sentenceIndex: number;
  sentence: string;
  kind: string;
  code: string;
  message: string;
}

export interface ChatGuardErrorDetail {
  code: string;
  message: string;
  issues: ChatGuardIssueView[];
  recoveryActions: string[];
  quoteVersionId?: string;
  quoteStatus?: string;
}

export interface ChatSubmitMessagePayload {
  content: string;
  attachments?: Array<{ filename: string; mimeType: string; dataBase64: string }>;
  evidenceDraftId?: string;
  quoteVersionId?: string;
  quotedSourceMessageId?: string;
  useQuoteAttachments?: boolean;
}

export interface ChatSubmitMessageResult {
  commandId: string;
  replayed: boolean;
  replyMode?: ChatReplyMode | string;
  quoteDispatchId?: string;
}

export interface ChatAssignPurchasePayload {
  commandId: string;
  messageIds: string[];
  existingSourceIds?: string[];
  target:
    | {
        mode: 'existing';
        projectId: string;
        expectedVersion?: number;
      }
    | {
        mode: 'new';
        title: string;
        products?: string[];
        participants?: string[];
        nextStep?: string;
        buyerId?: string;
      };
}

export interface ChatAssignPurchaseResult {
  projectId: string;
  sourceIds: string[];
  projectVersion: number;
  createdProject: boolean;
}

export type ChatPurchaseSourceMessageResult =
  | {
      verified: true;
      conversationId: string;
      message: ChatMessageView;
      accountContinuity: 'exact' | 'verified_rebind';
    }
  | {
      verified: false;
      reason: 'REBIND_PROOF_MISSING' | 'MESSAGE_NOT_FOUND' | 'ACCOUNT_MISMATCH' | string;
      message: string;
    };

export type ChatConversationFilter = 'all' | 'unread' | 'awaiting' | 'issue';

export interface ChatConversationsQuery {
  limit?: number;
  before?: null | string;
  q?: string;
  filter?: ChatConversationFilter;
}

export interface ChatConversationsPage {
  items: ChatConversationView[];
  conversations: ChatConversationView[];
  nextBefore: null | string;
  nextCursor: null | string;
}

export interface ChatMessagesQuery {
  limit?: number;
  before?: null | string;
}

export interface ChatMessagesPage {
  conversation: ChatConversationView;
  messages: ChatMessageView[];
  manualNotes: ChatManualNoteView[];
  nextBefore: null | string;
  nextCursor: null | string;
}

export type ChatPersonalReminderStatus = 'open' | 'done' | 'cancelled';

export interface ChatPersonalReminderRescheduleEntry {
  fromVersion: number;
  toVersion: number;
  previousDueAt: string;
  previousTimeZone: string;
  newDueAt: string;
  newTimeZone: string;
  reason: null | string;
  changedAt: string;
}

export interface ChatPersonalReminderView {
  id: string;
  conversationId: string;
  messageId: null | string;
  messageExcerpt: null | string;
  projectId: null | string;
  quoteVersionId: null | string;
  dueAt: string;
  timeZone: string;
  originalDueAt: string;
  originalTimeZone: string;
  rescheduleHistory: ChatPersonalReminderRescheduleEntry[];
  note: string;
  status: ChatPersonalReminderStatus;
  completedAt: null | string;
  version: number;
  createdAt?: string;
  updatedAt?: string;
}

export interface CreateChatPersonalReminderPayload {
  commandId: string;
  conversationId: string;
  messageId?: string;
  messageExcerpt?: string;
  projectId?: string;
  quoteVersionId?: string;
  dueAt: string;
  timeZone: string;
  note: string;
}

export interface UpdateChatPersonalReminderPayload {
  version: number;
  dueAt?: string;
  timeZone?: string;
  note?: string;
  status?: ChatPersonalReminderStatus;
  rescheduleReason?: string;
}

export interface ChatBuyerLead {
  id: string;
  source: 'confirmed' | 'manual';
  name: null | string;
  company: null | string;
  hint: null | string;
}

export interface NewChatBuyerLead {
  name: string;
  company?: string;
  email?: string;
  phone?: string;
}

export interface ChatContextLinks {
  buyerLead?: null | ChatBuyerLead;
  conversationId: string;
  leadRef: null | string;
  customerRef: null | string;
  links: Array<{ kind: 'customer' | 'lead'; referenceId: string; updatedAt: string; updatedBy: null | string }>;
  version: number;
  updatedAt: null | string;
}

export function extractChatGuardError(error: unknown): ChatGuardErrorDetail | null {
  const errObj = (error as { response?: { status?: number; data?: { error?: Record<string, unknown> } } })?.response;
  const payload = errObj?.data?.error;
  if (!payload || typeof payload !== 'object') return null;
  const code = typeof payload.code === 'string' ? payload.code : '';
  const message = typeof payload.message === 'string' ? payload.message : '';
  if (!code && !message) return null;
  const rawIssues = Array.isArray(payload.issues) ? payload.issues : [];
  const issues: ChatGuardIssueView[] = rawIssues
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map((item) => ({
      sentenceIndex: typeof item.sentenceIndex === 'number' ? item.sentenceIndex : 0,
      sentence: typeof item.sentence === 'string' ? item.sentence : '',
      kind: typeof item.kind === 'string' ? item.kind : '',
      code: typeof item.code === 'string' ? item.code : '',
      message: typeof item.message === 'string' ? item.message : '',
    }));
  const recoveryActions = Array.isArray(payload.recoveryActions)
    ? payload.recoveryActions.filter((a): a is string => typeof a === 'string')
    : [];
  const hasGuardMetadata =
    errObj?.status === 409 ||
    issues.length > 0 ||
    recoveryActions.length > 0 ||
    code.startsWith('WHATSAPP_') ||
    code === 'CONTENT_EVIDENCE_REQUIRED' ||
    code === 'CHAT_ATTACHMENT_MENTION_MISSING' ||
    code === 'PURCHASE_INACTIVE';
  if (!hasGuardMetadata) return null;
  return {
    code,
    message,
    issues,
    recoveryActions,
    quoteVersionId: typeof payload.quoteVersionId === 'string' ? payload.quoteVersionId : undefined,
    quoteStatus: typeof payload.quoteStatus === 'string' ? payload.quoteStatus : undefined,
  };
}

const chat = '/channels/chat';
const chatSilent = { silentErrorToast: true } as Record<string, unknown>;

export const chatRemindersApi = {
  list: (params: { conversationId?: string; status?: ChatPersonalReminderStatus } = {}) =>
    requestClient.get<ChatPersonalReminderView[]>(`${chat}/reminders`, {
      ...chatSilent,
      params: {
        ...(params.conversationId ? { conversationId: params.conversationId } : {}),
        ...(params.status ? { status: params.status } : {}),
      },
    }),
  create: (payload: CreateChatPersonalReminderPayload) =>
    requestClient.post<ChatPersonalReminderView>(`${chat}/reminders`, payload, chatSilent),
  update: (reminderId: string, payload: UpdateChatPersonalReminderPayload) =>
    requestClient.patch<ChatPersonalReminderView>(`${chat}/reminders/${id(reminderId)}`, payload, chatSilent),
};

export const chatApi = {
  async conversations(input?: ChatConversationsQuery | null | string): Promise<ChatConversationsPage> {
    const query: ChatConversationsQuery =
      typeof input === 'string' || input === null || input === undefined
        ? { before: input ?? undefined }
        : input;
    const raw = await requestClient.get<{
      items?: ChatConversationView[];
      conversations?: ChatConversationView[];
      nextBefore?: null | string;
      nextCursor?: null | string;
    }>(`${chat}/conversations`, {
      ...chatSilent,
      params: {
        limit: query.limit ?? 20,
        ...(query.before ? { before: query.before } : {}),
        ...(query.q?.trim() ? { q: query.q.trim() } : {}),
        ...(query.filter && query.filter !== 'all' ? { filter: query.filter } : {}),
      },
    });
    const list = raw.items ?? raw.conversations ?? [];
    const next = raw.nextBefore ?? raw.nextCursor ?? null;
    return {
      items: list,
      conversations: list,
      nextBefore: next,
      nextCursor: next,
    };
  },
  conversation: (conversationId: string) =>
    requestClient.get<ChatConversationView>(`${chat}/conversations/${id(conversationId)}`, chatSilent),
  markRead: (conversationId: string, payload: { messageId?: string; readAt?: string } = {}) =>
    requestClient.post<{ conversationId: string; lastReadMessageAt: string }>(
      `${chat}/conversations/${id(conversationId)}/read`,
      payload,
      chatSilent,
    ),
  async messages(
    conversationId: string,
    input?: ChatMessagesQuery | null | string,
  ): Promise<ChatMessagesPage> {
    const query: ChatMessagesQuery =
      typeof input === 'string' || input === null || input === undefined
        ? { before: input ?? undefined }
        : input;
    const raw = await requestClient.get<{
      conversation: ChatConversationView;
      messages?: ChatMessageView[];
      manualNotes?: ChatManualNoteView[];
      nextBefore?: null | string;
      nextCursor?: null | string;
    }>(`${chat}/conversations/${id(conversationId)}/messages`, {
      ...chatSilent,
      params: {
        limit: query.limit ?? 30,
        ...(query.before ? { before: query.before } : {}),
      },
    });
    const next = raw.nextBefore ?? raw.nextCursor ?? null;
    return {
      conversation: raw.conversation,
      messages: raw.messages ?? [],
      manualNotes: raw.manualNotes ?? [],
      nextBefore: next,
      nextCursor: next,
    };
  },
  createManualNote: (conversationId: string, payload: { occurredAt: string; summary: string }) =>
    requestClient.post<ChatManualNoteView>(
      `${chat}/conversations/${id(conversationId)}/manual-notes`,
      payload,
      chatSilent,
    ),
  retryAttachment: (conversationId: string, messageId: string, attachmentId?: string) =>
    requestClient.post<{
      retried: boolean;
      attachment?: ChatAttachmentView;
      reason?: string;
      message?: string;
    }>(
      `${chat}/conversations/${id(conversationId)}/messages/${id(messageId)}/attachments/retry`,
      attachmentId ? { attachmentId } : {},
      chatSilent,
    ),
  assignPurchase: (conversationId: string, payload: ChatAssignPurchasePayload) =>
    requestClient.post<ChatAssignPurchaseResult>(
      `${chat}/conversations/${id(conversationId)}/messages/assign-purchase`,
      payload,
      chatSilent,
    ),
  purchaseSourceMessage: (sourceId: string) =>
    requestClient.get<ChatPurchaseSourceMessageResult>(
      `${chat}/purchase-sources/${id(sourceId)}/message`,
      chatSilent,
    ),
  submitMessage: (
    conversationId: string,
    payload: ChatSubmitMessagePayload,
    key: string,
  ) =>
    requestClient.post<ChatSubmitMessageResult>(
      `${chat}/conversations/${id(conversationId)}/messages`,
      {
        content: payload.content,
        ...(payload.evidenceDraftId ? { evidenceDraftId: payload.evidenceDraftId } : {}),
        ...(payload.quoteVersionId ? { quoteVersionId: payload.quoteVersionId } : {}),
        ...(payload.quotedSourceMessageId ? { quotedSourceMessageId: payload.quotedSourceMessageId } : {}),
        ...(payload.useQuoteAttachments !== undefined ? { useQuoteAttachments: payload.useQuoteAttachments } : {}),
        ...(payload.attachments?.length ? { attachments: payload.attachments } : {}),
      },
      idempotent(key),
    ),
  send: (
    conversationId: string,
    content: string,
    key: string,
    attachments: Array<{ filename: string; mimeType: string; dataBase64: string }> = [],
    evidenceDraftId?: string,
  ) =>
    chatApi.submitMessage(
      conversationId,
      { content, attachments, evidenceDraftId },
      key,
    ),
  commandStatus: (commandId: string) =>
    requestClient.get<ChatCommandView>(`${chat}/commands/${id(commandId)}`, chatSilent),
  command: (commandId: string) =>
    requestClient.get<ChatCommandView>(`${chat}/commands/${id(commandId)}`, chatSilent),
  context: (conversationId: string) =>
    requestClient.get<ChatContextLinks>(`${chat}/conversations/${id(conversationId)}/context`, chatSilent),
  buyerLeads: (conversationId: string, search: string) =>
    requestClient.get<{ choices: ChatBuyerLead[]; more: boolean }>(
      `${chat}/conversations/${id(conversationId)}/context/buyer-leads`,
      { ...chatSilent, params: { q: search } },
    ),
  createBuyerLead: (conversationId: string, buyer: NewChatBuyerLead, version: number) =>
    requestClient.post<{ buyerLead: ChatBuyerLead; version: number }>(
      `${chat}/conversations/${id(conversationId)}/context/buyer-leads`,
      { ...buyer, version },
      chatSilent,
    ),
  updateContext: (
    conversationId: string,
    patch: { customerRef?: null | string; leadRef?: null | string },
    version?: number,
  ) =>
    requestClient.put<ChatContextLinks>(
      `${chat}/conversations/${id(conversationId)}/context`,
      { ...patch, ...(version === undefined ? {} : { version }) },
      chatSilent,
    ),
  clearContext: (conversationId: string, version?: number) =>
    requestClient.delete(
      `${chat}/conversations/${id(conversationId)}/context${version === undefined ? '' : '?version=' + encodeURIComponent(String(version))}`,
      chatSilent,
    ),
  attachmentPath: (
    conversationId: string,
    messageId: string,
    attachmentId: string,
    options?: { download?: boolean },
  ) =>
    `/api${chat}/conversations/${id(conversationId)}/messages/${id(messageId)}/attachments/${id(attachmentId)}${options?.download ? '?download=1' : ''}`,
  reminders: chatRemindersApi,
};
