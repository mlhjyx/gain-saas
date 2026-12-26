import type {
  ChannelProvider,
  PlatformCapability,
  PlatformPublishForm,
  PublishContentType,
  PublishMediaKind,
  PublishOptionsMap,
  TikTokAccountSettings,
} from '#/api/channels';

import { preferences } from '@vben/preferences';

import { $t } from '#/locales';

export const publishPlatforms = ['facebook', 'instagram', 'tiktok', 'x', 'linkedin'] as const satisfies readonly ChannelProvider[];
export type PublishingProvider = typeof publishPlatforms[number];

export function publishProviderFilter(value: unknown): string {
  return publishPlatforms.find((provider) => provider === value) ?? '';
}

export type TikTokSettingsMode = 'blocked' | 'fallback' | 'loading' | 'ready';

export interface SelectedMedia {
  /** 已落库并通过校验的素材编号（草稿导入或已上传完成后存在，发布与再次保存直接复用，零重复上传）。 */
  assetId?: string;
  /** 服务端素材是否仍可用（仅草稿导入素材可能出现 false，引导用户移除或重新上传）。 */
  available?: boolean;
  byteLength: number;
  durationSec?: number;
  /** 本地新选文件（source === 'local' 时存在）。 */
  file?: File;
  fileName: string;
  height?: number;
  /** 是否为 Instagram 合规裁剪副本（用于预览标识）。 */
  igCropped?: boolean;
  kind: PublishMediaKind;
  mimeType: string;
  source: 'local' | 'stored';
  url: string;
  width?: number;
}

export function createLocalMedia(
  file: File,
  kind: PublishMediaKind,
  extra?: Partial<Pick<SelectedMedia, 'durationSec' | 'height' | 'igCropped' | 'url' | 'width'>>,
): SelectedMedia {
  return {
    available: true,
    byteLength: file.size,
    durationSec: extra?.durationSec,
    file,
    fileName: file.name,
    height: extra?.height,
    igCropped: extra?.igCropped,
    kind,
    mimeType: file.type,
    source: 'local',
    url: extra?.url ?? URL.createObjectURL(file),
    width: extra?.width,
  };
}

export function mediaIdentityKey(item: SelectedMedia): string {
  if (item.source === 'stored' && item.assetId) return `stored:${item.assetId}`;
  return item.url;
}

export function revokeMediaUrl(item: { url?: string } | null | undefined): void {
  if (item?.url && item.url.startsWith('blob:')) {
    URL.revokeObjectURL(item.url);
  }
}

export function cloneSelectedMedia(item: SelectedMedia): SelectedMedia {
  if (item.source === 'local' && item.file) {
    return { ...item, url: URL.createObjectURL(item.file) };
  }
  return { ...item };
}

export interface TikTokSettingsState {
  accountId: string;
  data: null | TikTokAccountSettings;
  errorCode?: string;
  errorText: string;
  mode: TikTokSettingsMode;
  options: string[];
}

export interface PanelView {
  accountIds: string[];
  capability: PlatformCapability;
  contentType: PublishContentType;
  currentForm: null | PlatformPublishForm;
  customMedia: boolean;
  customText: boolean;
  forms: PlatformPublishForm[];
  maxText: number;
  media: SelectedMedia[];
  mediaError: string;
  options: PublishOptionsMap;
  privacyChoices: Array<{ disabled?: boolean; label: string; value: string }>;
  probing: boolean;
  problem: string;
  provider: PublishingProvider;
  requirement: string;
  settings: null | TikTokSettingsState;
  text: string;
  textSize: number;
  videoMaxSeconds: null | number;
}

export interface CountryOption {
  code: string;
  en: string;
  zh: string;
}

/** 外贸高频目标国家/地区（ISO-3166-1 alpha-2），供 Facebook Page 受众筛选使用。 */
export const FACEBOOK_COUNTRY_OPTIONS: readonly CountryOption[] = [
  { code: 'US', zh: '美国', en: 'United States' },
  { code: 'CA', zh: '加拿大', en: 'Canada' },
  { code: 'MX', zh: '墨西哥', en: 'Mexico' },
  { code: 'GB', zh: '英国', en: 'United Kingdom' },
  { code: 'DE', zh: '德国', en: 'Germany' },
  { code: 'FR', zh: '法国', en: 'France' },
  { code: 'IT', zh: '意大利', en: 'Italy' },
  { code: 'ES', zh: '西班牙', en: 'Spain' },
  { code: 'NL', zh: '荷兰', en: 'Netherlands' },
  { code: 'PL', zh: '波兰', en: 'Poland' },
  { code: 'SE', zh: '瑞典', en: 'Sweden' },
  { code: 'CH', zh: '瑞士', en: 'Switzerland' },
  { code: 'AU', zh: '澳大利亚', en: 'Australia' },
  { code: 'NZ', zh: '新西兰', en: 'New Zealand' },
  { code: 'JP', zh: '日本', en: 'Japan' },
  { code: 'KR', zh: '韩国', en: 'South Korea' },
  { code: 'SG', zh: '新加坡', en: 'Singapore' },
  { code: 'MY', zh: '马来西亚', en: 'Malaysia' },
  { code: 'TH', zh: '泰国', en: 'Thailand' },
  { code: 'VN', zh: '越南', en: 'Vietnam' },
  { code: 'ID', zh: '印度尼西亚', en: 'Indonesia' },
  { code: 'PH', zh: '菲律宾', en: 'Philippines' },
  { code: 'IN', zh: '印度', en: 'India' },
  { code: 'AE', zh: '阿联酋', en: 'United Arab Emirates' },
  { code: 'SA', zh: '沙特阿拉伯', en: 'Saudi Arabia' },
  { code: 'TR', zh: '土耳其', en: 'Turkey' },
  { code: 'BR', zh: '巴西', en: 'Brazil' },
  { code: 'CL', zh: '智利', en: 'Chile' },
  { code: 'CO', zh: '哥伦比亚', en: 'Colombia' },
  { code: 'ZA', zh: '南非', en: 'South Africa' },
  { code: 'HK', zh: '中国香港', en: 'Hong Kong' },
  { code: 'TW', zh: '中国台湾', en: 'Taiwan' },
] as const;

export function countrySelectOptions() {
  const isZh = preferences.app.locale.startsWith('zh');
  return FACEBOOK_COUNTRY_OPTIONS.map((item) => ({
    label: isZh ? `${item.zh} (${item.code})` : `${item.en} (${item.code})`,
    value: item.code,
  }));
}

export function platformLabel(provider: string | undefined): string {
  switch (provider) {
    case 'facebook': {
      return $t('gainosChannels.platform.facebook');
    }
    case 'instagram': {
      return $t('gainosChannels.platform.instagram');
    }
    case 'linkedin': {
      return $t('gainosChannels.platform.linkedin');
    }
    case 'tiktok': {
      return $t('gainosChannels.platform.tiktok');
    }
    case 'x': {
      return $t('gainosChannels.platform.x');
    }
    default: {
      return $t('gainosChannels.platform.unknown');
    }
  }
}

export function tiktokPrivacyLabel(value: string): string {
  switch (value) {
    case 'FOLLOWER_OF_CREATOR': {
      return $t('gainosChannels.publishing.privacyFollowers');
    }
    case 'MUTUAL_FOLLOW_FRIENDS': {
      return $t('gainosChannels.publishing.privacyFriends');
    }
    case 'PUBLIC_TO_EVERYONE': {
      return $t('gainosChannels.publishing.privacyPublic');
    }
    case 'SELF_ONLY': {
      return $t('gainosChannels.publishing.privacySelf');
    }
    default: {
      return value;
    }
  }
}

export function xReplySettingsLabel(value: string): string {
  switch (value) {
    case 'everyone': {
      return $t('gainosChannels.publishing.xReplyEveryone');
    }
    case 'following': {
      return $t('gainosChannels.publishing.xReplyFollowing');
    }
    case 'mentionedUsers': {
      return $t('gainosChannels.publishing.xReplyMentioned');
    }
    case 'subscribers': {
      return $t('gainosChannels.publishing.xReplySubscribers');
    }
    case 'verified': {
      return $t('gainosChannels.publishing.xReplyVerified');
    }
    default: {
      return value;
    }
  }
}

export interface OptionSummaryChip {
  key: string;
  label: string;
}

/**
 * 将某平台当前已启用的非默认设置整理为可读标签列表。
 * 用于折叠摘要条、发前预览、确认弹窗与发布记录详情抽屉，保持全站口径一致。
 */
export function summarizePlatformOptions(
  provider: string,
  options: null | Record<string, unknown> | undefined,
  includeRequiredPrivacy = true,
): OptionSummaryChip[] {
  if (!options) return [];
  const chips: OptionSummaryChip[] = [];

  if (provider === 'tiktok') {
    if (includeRequiredPrivacy && typeof options.privacyLevel === 'string' && options.privacyLevel) {
      chips.push({ key: 'privacy', label: tiktokPrivacyLabel(options.privacyLevel) });
    }
    if (options.disableComment === true) {
      chips.push({ key: 'disableComment', label: $t('gainosChannels.publishing.disableComments') });
    }
    if (options.disableDuet === true) {
      chips.push({ key: 'disableDuet', label: $t('gainosChannels.publishing.disableDuet') });
    }
    if (options.disableStitch === true) {
      chips.push({ key: 'disableStitch', label: $t('gainosChannels.publishing.disableStitch') });
    }
    if (options.isAiGenerated === true) {
      chips.push({ key: 'ai', label: $t('gainosChannels.publishing.aiGenerated') });
    }
    if (options.brandOrganic === true) {
      chips.push({ key: 'brandOrganic', label: $t('gainosChannels.publishing.brandOrganic') });
    }
    if (options.brandContent === true) {
      chips.push({ key: 'brandContent', label: $t('gainosChannels.publishing.brandContent') });
    }
  } else if (provider === 'instagram') {
    if (options.isAiGenerated === true) {
      chips.push({ key: 'ai', label: $t('gainosChannels.publishing.aiGenerated') });
    }
    if (options.shareToFeed === false) {
      chips.push({ key: 'shareToFeed', label: `${$t('gainosChannels.publishing.shareToFeed')}: OFF` });
    }
  } else if (provider === 'facebook') {
    if (Array.isArray(options.targetCountries) && options.targetCountries.length > 0) {
      chips.push({
        key: 'targetCountries',
        label: `${$t('gainosChannels.publishing.fbTargetCountries')}: ${options.targetCountries.join(', ')}`,
      });
    }
    if (Array.isArray(options.feedTargetCountries) && options.feedTargetCountries.length > 0) {
      chips.push({
        key: 'feedTargetCountries',
        label: `${$t('gainosChannels.publishing.fbFeedTargetCountries')}: ${options.feedTargetCountries.join(', ')}`,
      });
    }
    if (typeof options.sponsorId === 'string' && options.sponsorId.trim()) {
      chips.push({
        key: 'sponsorId',
        label: `${$t('gainosChannels.publishing.fbSponsorId')}: ${options.sponsorId.trim()}`,
      });
    }
  } else if (provider === 'x') {
    if (typeof options.replySettings === 'string' && options.replySettings && options.replySettings !== 'everyone') {
      chips.push({ key: 'replySettings', label: xReplySettingsLabel(options.replySettings) });
    }
    if (options.isAiGenerated === true) {
      chips.push({ key: 'ai', label: $t('gainosChannels.publishing.aiGenerated') });
    }
    if (options.paidPartnership === true) {
      chips.push({ key: 'paidPartnership', label: $t('gainosChannels.publishing.xPaidPartnership') });
    }
  }

  return chips;
}

/** 内存态一次性回填：从「发布记录」点击「带内容去编辑」时传递正文，不把正文塞进 URL。 */
interface PublishPrefillPayload {
  provider?: string;
  text: string;
}

let pendingPrefill: null | PublishPrefillPayload = null;

export function setPublishPrefill(payload: PublishPrefillPayload): void {
  pendingPrefill = { ...payload };
}

export function consumePublishPrefill(): null | PublishPrefillPayload {
  const current = pendingPrefill;
  pendingPrefill = null;
  return current;
}
