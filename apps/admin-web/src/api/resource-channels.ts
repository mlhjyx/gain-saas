import { ApiError } from './desk';
import { resourceError } from './resources';

export const channelModes = { api: '接口', crawl: '网页抓取', import: '导入' };
export const channelCategories: Record<string, string> = {
  trade_fair: '展会', customs: '海关', association: '协会', directory: '名录', tender: '招标', other: '其他',
};
export const channelStatuses = { ENABLED: '已启用', DISABLED: '已停用', AUTO_DISABLED: '已自动停用' };
export const reviewStatuses = { PENDING: '待复核', APPROVED: '已通过', REJECTED: '已拒绝' };

export type ChannelMode = keyof typeof channelModes;
export type ChannelStatus = keyof typeof channelStatuses;
export type RobotsPolicy = 'A' | 'B' | 'C';
export type ReviewStatus = keyof typeof reviewStatuses;
export type ReviewVerdict = Exclude<ReviewStatus, 'PENDING'>;

export interface Channel {
  id: string;
  name: string;
  mode: ChannelMode;
  category: string;
  status: ChannelStatus;
  failureStreak: number;
  lastRunAt: string | null;
  updatedAt: string;
  manifestSha256: string | null;
}

export interface ChannelDetail extends Channel {
  license: string | null;
  tosUrl: string | null;
  owner: string | null;
  robotsPolicy: RobotsPolicy | null;
  probeRequired: boolean | null;
  config?: Record<string, unknown>;
  configHidden?: boolean;
  manifest?: Record<string, unknown> | null;
  manifestHidden?: boolean;
  dailyRequests: number | null;
}

export interface ChannelProbe {
  probeId: string;
  status: 'SUCCEEDED' | 'FAILED';
  recordsFound: number;
  pagesFetched: number;
  durationMs: number;
  errorCode: string | null;
}

export interface ChannelRecord {
  id: string;
  name: string;
  country: string | null;
  industry: string | null;
  sourceUrl: string | null;
  lastSeenAt: string;
  contentHash: string | null;
  reviewStatus: ReviewStatus;
}

export interface ChannelRecordList {
  channelId: string;
  counts: Record<ReviewStatus, number>;
  records: ChannelRecord[];
}

export interface ChannelReviewResult {
  channelId: string;
  reviewed: number;
  verdict: ReviewVerdict;
  autoDisabled: boolean;
}

export const channelPath = (id: string) => `/channels/${encodeURIComponent(id)}`;
export const channelVersion = (hash: unknown): hash is string => typeof hash === 'string' && /^[0-9a-f]{64}$/u.test(hash);

export function channelError(reason: unknown): string {
  if (reason instanceof ApiError) {
    const messages: Record<string, string> = {
      CHANNEL_GOVERNANCE_INCOMPLETE: '请核对渠道许可、服务条款、抓取规则及来源审核状态。',
      CHANNEL_ROBOTS_NOT_ALLOWED: '网页抓取渠道须确认允许抓取，才能启用。',
      CHANNEL_PROBE_REQUIRED: '当前配置须通过验证，才能启用。',
      CHANNEL_TEST_EGRESS_UNAVAILABLE: '未配置可用的抓取通道，本次没有执行试跑。',
      CHANNEL_TEST_UNSUPPORTED_MODE: '当前渠道类型不支持在这里试跑。',
      CHANNEL_MANIFEST_REQUIRED: '请先保存渠道清单，再试跑。',
    };
    const message = reason.code ? messages[reason.code] : undefined;
    if (message) return message;
  }
  return resourceError(reason);
}

export function channelWriteUncertain(reason: unknown): boolean {
  if (!(reason instanceof ApiError)) return true;
  if (reason.code === 'CHANNEL_TEST_EGRESS_UNAVAILABLE' || reason.code === 'RESOURCE_AUDIT_UNAVAILABLE') return false;
  return reason.status >= 500 || reason.status === 408;
}

export function visibleSource(value: string | null): string {
  if (!value) return '—';
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.host + url.pathname : '—';
  } catch {
    return '—';
  }
}
