<script lang="ts" setup>
import type {
  ChannelAccount,
  PlatformCapability,
  PlatformPublishForm,
  PublishContentType,
  PublishMediaKind,
  PublishRow,
  TikTokAccountSettings,
} from '#/api/channels';

import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { Alert, Button, Checkbox, Modal, Select, Tag } from 'ant-design-vue';

import {
  channelError,
  channelErrorCode,
  channelErrorText,
  channelsApi,
} from '#/api/channels';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { useChannelRefresh } from '#/composables/use-channel-refresh';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { $t } from '#/locales';
import { preferences } from '@vben/preferences';

import { useReviewedComposer } from '#/api/reviewed-drafts';
import ReviewedDraftPicker from '#/views/outreach/reviewed-draft-picker.vue';
import {
  assessInstagramImage,
  INSTAGRAM_CROP_PRESETS,
  pickRecommendedPreset,
  probeImageFile,
  renderInstagramCompliantCopy,
  type InstagramAssessment,
  type InstagramCropAnchor,
  type InstagramCropPresetKey,
  type RenderedInstagramCopy,
} from './instagram-crop';
import PostEngagementDrawer from './post-engagement-drawer.vue';
import { usePublishHistory } from './use-publish-history';

defineOptions({ name: 'ChannelPublishing' });

const { isAdmin, ensureLoaded } = useWorkspaceAccess();
const { capabilities, maxTargetsOf, providers, publishing, refresh: refreshCapabilities } = useChannelCapabilities();
const history = usePublishHistory();
const {
  actingOn, batch, batchId, detailError, listError, loading, nextCursor, page, rows,
} = history;

type PublishingProvider = 'facebook' | 'instagram' | 'tiktok' | 'x';
type PublishOptions = Record<string, string | boolean>;
type TikTokSettingsMode = 'blocked' | 'fallback' | 'loading' | 'ready';

interface SelectedMedia {
  durationSec?: number;
  file: File;
  height?: number;
  kind: PublishMediaKind;
  url: string;
  width?: number;
}

interface TikTokSettingsState {
  accountId: string;
  data: null | TikTokAccountSettings;
  errorCode?: string;
  errorText: string;
  mode: TikTokSettingsMode;
  options: string[];
}

interface PanelView {
  accountIds: string[];
  capability: PlatformCapability;
  contentType: PublishContentType;
  currentForm: null | PlatformPublishForm;
  customText: boolean;
  forms: PlatformPublishForm[];
  maxText: number;
  media: SelectedMedia[];
  mediaError: string;
  options: PublishOptions;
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

interface PlatformIntent {
  accountIds: string[];
  contentType: PublishContentType;
  formLabel: string;
  media: SelectedMedia[];
  options: PublishOptions;
  provider: PublishingProvider;
  text: string;
  /** 已声明/已验证的上传记录，重试时复用，避免重复上传。 */
  uploads?: Array<{ file: File; id: string; verified: boolean }>;
}
interface Intent {
  evidenceDraftId?: string;
  commonText: string;
  key: string;
  platforms: PlatformIntent[];
}

interface LocalError extends Error {
  local?: boolean;
}

const accounts = shallowRef<ChannelAccount[]>([]);
const selected = ref<string[]>([]);
const text = ref('');
const selectedForms = ref<Partial<Record<PublishingProvider, string>>>({});
const media = shallowRef<Partial<Record<PublishingProvider, SelectedMedia[]>>>({});
const mediaErrors = ref<Partial<Record<PublishingProvider, string>>>({});
const probing = ref<Partial<Record<PublishingProvider, boolean>>>({});
const customText = ref<Partial<Record<PublishingProvider, string>>>({});
const providerOptions = ref<Partial<Record<PublishingProvider, PublishOptions>>>({});
const tiktokState = shallowRef<null | TikTokSettingsState>(null);
const actionError = ref('');
const notice = ref('');
const ready = ref(false);
const busy = ref(false);
const confirming = ref(false);
const engagementOpen = ref(false);
const engagementTask = shallowRef<null | PublishRow>(null);
const engagementRefreshSignal = ref(0);
const historyScroller = ref<HTMLElement>();
const intent = shallowRef<Intent | null>(null);
let accountRequest = 0;
let tiktokRequest = 0;

/** S-129：Instagram 合规裁剪副本预览确认状态（绝不静默裁剪，必须由用户确认）。 */
interface IgCropSession {
  originalFile: File;
  originalUrl: string;
  img: HTMLImageElement;
  assessment: InstagramAssessment;
  preset: InstagramCropPresetKey;
  anchor: InstagramCropAnchor;
  rendered: RenderedInstagramCopy | null;
  rendering: boolean;
  error: string;
}
const igCropSession = ref<IgCropSession | null>(null);
let igCropRenderSeq = 0;

const publishingProviders: readonly PublishingProvider[] = ['facebook', 'instagram', 'tiktok', 'x'];
const privacyLevels = [
  'FOLLOWER_OF_CREATOR',
  'MUTUAL_FOLLOW_FRIENDS',
  'PUBLIC_TO_EVERYONE',
  'SELF_ONLY',
] as const;
const fallbackPrivacyLevels: readonly string[] = ['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'SELF_ONLY'];
const fallbackImageMimes = ['image/jpeg', 'image/png', 'image/webp'];
const fallbackVideoMimes = ['video/mp4'];
const probeTokens: Partial<Record<PublishingProvider, number>> = {};
const defaultTikTokOptions: PublishOptions = {
  brandContent: false,
  brandOrganic: false,
  disableComment: false,
  disableDuet: false,
  disableStitch: false,
  isAiGenerated: false,
  privacyLevel: '',
};
const defaultInstagramOptions: PublishOptions = { isAiGenerated: false };
const defaultMaxText = 63_206;
const defaultMaxImageBytes = 10_000_000;
const defaultMaxVideoBytes = 100_000_000;
const defaultMinVideoSeconds = 3;
const defaultMaxVideoSeconds = 120;
const selectionLimit = 20;
const settingsPath = '/settings/channels';

// 与后端 publish-batch-policy 的链接检测保持一致（不含 lookbehind，避免旧浏览器解析失败）。
const urlLike = /(?:https?:\/\/|www\.|(?:^|[^a-z\d.@-])(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:[a-z]{2,63}|xn--[a-z\d-]{2,59})\b)/iu;
const urlGlobal = /(?:https?:\/\/[^\s<>()[\]"']+|www\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)+(?:\/[^\s<>()[\]"']*)?|(?:^|[^a-z\d.@-])((?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:[a-z]{2,63}|xn--[a-z\d-]{2,59})(?:\/[^\s<>()[\]"']*)?)\b)/giu;

function extractPublishLinks(value: string): string[] {
  const results: string[] = [];
  for (const m of value.matchAll(urlGlobal)) {
    const raw = (m[1] ?? m[0] ?? '').trim().replace(/[),.;!?。，；！？]+$/u, '');
    if (raw) results.push(raw);
  }
  return results;
}

function normalizeHost(raw: string): string | null {
  const trimmed = raw.trim().replace(/[),.;!?。，；！？]+$/u, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(/^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    const host = parsed.hostname.toLowerCase().replace(/^www\./u, '').replace(/\.+$/u, '');
    return host && host.includes('.') ? host : null;
  } catch {
    return null;
  }
}

/** S-126：校验 X 正文链接（经渠道验证支持时允许最多 1 个已登记企业官网链接）。 */
function validateXLinksClient(capability: PlatformCapability, publishText: string): string {
  const links = extractPublishLinks(publishText);
  if (links.length === 0) return '';
  const maxOfficial = capability.limits?.maxOfficialWebsiteLinks ?? 0;
  if (maxOfficial < 1) return $t('gainosChannels.publishing.linksNotSupported');
  if (links.length > maxOfficial) return $t('gainosChannels.publishing.xLinkLimitExceeded');
  const allowedHosts = (capability.limits?.allowedOfficialWebsiteHosts ?? [])
    .map(normalizeHost)
    .filter((h): h is string => Boolean(h));
  if (allowedHosts.length === 0) return $t('gainosChannels.publishing.xOfficialWebsiteRequired');
  const linkHost = normalizeHost(links[0]!);
  const ok = Boolean(linkHost && allowedHosts.some((official) => linkHost === official || linkHost.endsWith('.' + official)));
  if (!ok) {
    return $t('gainosChannels.publishing.xOfficialWebsiteOnly', { hosts: allowedHosts.join(', ') });
  }
  return '';
}

function localError(message: string): LocalError {
  const error: LocalError = new Error(message);
  error.local = true;
  return error;
}

function localMessage(error: unknown): string {
  const value = error as LocalError | undefined;
  return value?.local === true && error instanceof Error ? error.message : '';
}

function platformLabel(provider: string | undefined) {
  switch (provider) {
    case 'facebook':
      return $t('gainosChannels.platform.facebook');
    case 'instagram':
      return $t('gainosChannels.platform.instagram');
    case 'x':
      return $t('gainosChannels.platform.x');
    case 'tiktok':
      return $t('gainosChannels.platform.tiktok');
    default:
      return $t('gainosChannels.platform.unknown');
  }
}

function publishingProvider(provider: string): provider is PublishingProvider {
  return (publishingProviders as readonly string[]).includes(provider);
}

function byteLabel(bytes: number) {
  return bytes >= 1_000_000 ? `${Number((bytes / 1_000_000).toFixed(1))} MB` : `${Math.ceil(bytes / 1_000)} KB`;
}

function mimeLabel(mime: string) {
  switch (mime) {
    case 'image/jpeg':
      return 'JPEG';
    case 'image/png':
      return 'PNG';
    case 'image/webp':
      return 'WebP';
    case 'video/mp4':
      return 'MP4';
    default:
      return mime;
  }
}

function formatSeconds(seconds: number) {
  const rounded = Number(seconds.toFixed(1));
  if (preferences.app.locale.startsWith('zh')) {
    return seconds >= 60 && Number.isInteger(seconds)
      ? `${Number((seconds / 60).toFixed(1))} 分钟`
      : `${rounded} 秒`;
  }
  return seconds >= 60 && Number.isInteger(seconds)
    ? `${Number((seconds / 60).toFixed(1))} min`
    : `${rounded} s`;
}

function accountById(id: string) {
  return accounts.value.find((account) => account.id === id);
}

function capabilityOf(provider: PublishingProvider) {
  return providers.value.find(({ provider: current }) => current === provider);
}

const available = computed(() => new Set(providers.value
  .filter((capability) => publishingProvider(capability.provider) && enabledForms(capability).length > 0)
  .map(({ provider }) => provider)));
const connected = computed(() => accounts.value.filter((account) => available.value.has(account.provider)
  && account.connectionStatus === 'connected' && account.healthStatus !== 'unavailable' && !account.unbindPending));
const selectedAccounts = computed(() => connected.value.filter(({ id }) => selected.value.includes(id)));
const content = computed(() => text.value.normalize('NFC').trim());
const commonCount = computed(() => [...content.value].length);

function hasCustomText(provider: PublishingProvider) {
  return Object.prototype.hasOwnProperty.call(customText.value, provider);
}

function textSizeOf(provider: PublishingProvider, value: string) {
  // TikTok 按 UTF-16 码元计数（表情可能占两个）；其它平台与后端一致按 Unicode 码点计数。
  return provider === 'tiktok' ? value.length : [...value].length;
}

function defaultOptions(provider: PublishingProvider): PublishOptions {
  if (provider === 'tiktok') return { ...defaultTikTokOptions };
  if (provider === 'instagram') return { ...defaultInstagramOptions };
  return {};
}

function optionsFor(provider: PublishingProvider): PublishOptions {
  return { ...defaultOptions(provider), ...(providerOptions.value[provider] ?? {}) };
}

function setOption(provider: PublishingProvider, key: string, value: boolean | string) {
  providerOptions.value = {
    ...providerOptions.value,
    [provider]: { ...optionsFor(provider), [key]: value },
  };
}

function toggleOption(provider: PublishingProvider, key: string, checked: boolean) {
  setOption(provider, key, checked === true);
}

/** 旧能力没有 forms 时按 contentTypes 合成形态，保持与已部署服务端兼容。 */
function legacyForms(capability: PlatformCapability): PlatformPublishForm[] {
  const limits = capability.limits ?? {};
  const contentTypes = Array.isArray(capability.contentTypes) ? capability.contentTypes : [];
  const maxText = limits.maxTextCodePoints ?? defaultMaxText;
  const forms: PlatformPublishForm[] = [];
  for (const contentType of ['text', 'photos', 'video'] as PublishContentType[]) {
    if (!contentTypes.includes(contentType)) continue;
    const media = contentType !== 'text';
    forms.push({
      contentType,
      enabled: true,
      form: `${capability.provider}_${contentType}`,
      maxMedia: media ? (contentType === 'photos' ? limits.maxImages ?? 1 : 1) : 0,
      maxMediaBytes: contentType === 'video'
        ? limits.maxVideoBytes ?? defaultMaxVideoBytes
        : limits.maxImageBytes ?? defaultMaxImageBytes,
      maxTextCodePoints: maxText,
      maxVideoDurationSec: contentType === 'video' ? limits.maxVideoDurationSec ?? defaultMaxVideoSeconds : undefined,
      mediaMimeTypes: contentType === 'video'
        ? limits.videoMimeTypes ?? fallbackVideoMimes
        : contentType === 'photos' ? limits.imageMimeTypes ?? fallbackImageMimes : [],
      mediaRequired: media,
      minVideoDurationSec: contentType === 'video' ? limits.minVideoDurationSec ?? defaultMinVideoSeconds : undefined,
      textRequired: contentType === 'text',
    });
  }
  return forms;
}

/** 服务端返回 forms[] 时以它为准；缺省时兼容旧 contentTypes。 */
function allForms(capability: PlatformCapability): PlatformPublishForm[] {
  if (Array.isArray(capability.forms)) return capability.forms;
  return legacyForms(capability);
}

function enabledForms(capability: PlatformCapability): PlatformPublishForm[] {
  return allForms(capability).filter((form): form is PlatformPublishForm => Boolean(form)
    && form.enabled !== false && (form.contentType === 'text' || form.contentType === 'photos' || form.contentType === 'video'));
}

function isExplicitForm(capability: PlatformCapability) {
  return Array.isArray(capability.forms);
}

function defaultFormOf(provider: PublishingProvider, forms: PlatformPublishForm[]) {
  const preferred: Record<PublishingProvider, PublishContentType> = {
    facebook: 'text',
    instagram: 'photos',
    tiktok: 'photos',
    x: 'text',
  };
  return forms.find((form) => form.contentType === preferred[provider]) ?? forms[0];
}

function currentFormOf(provider: PublishingProvider, forms: PlatformPublishForm[]): null | PlatformPublishForm {
  const formKey = selectedForms.value[provider];
  const chosen = formKey ? forms.find(({ form }) => form === formKey) : undefined;
  return chosen ?? defaultFormOf(provider, forms) ?? null;
}

function formLabel(provider: PublishingProvider, form: PlatformPublishForm | null) {
  if (!form) return '';
  if (form.contentType === 'text') return $t('gainosChannels.publishing.formText');
  if (form.contentType === 'video') {
    return /reel/i.test(form.form)
      ? $t('gainosChannels.publishing.formReel')
      : $t('gainosChannels.publishing.formVideo');
  }
  return provider === 'tiktok'
    ? $t('gainosChannels.publishing.formSingleImage')
    : $t('gainosChannels.publishing.formImage');
}

function contentTypeLabel(contentType: PublishContentType | undefined) {
  switch (contentType) {
    case 'photos':
      return $t('gainosChannels.history.contentTypePhotos');
    case 'video':
      return $t('gainosChannels.history.contentTypeVideo');
    default:
      return $t('gainosChannels.history.contentTypeText');
  }
}

function allowedMimes(form: PlatformPublishForm, kind: PublishMediaKind) {
  const declared = Array.isArray(form.mediaMimeTypes)
    ? form.mediaMimeTypes.filter((mime) => typeof mime === 'string')
    : [];
  const filtered = declared.filter((mime) => kind === 'image' ? mime.startsWith('image/') : mime.startsWith('video/'));
  if (filtered.length) return filtered;
  return kind === 'image' ? fallbackImageMimes : fallbackVideoMimes;
}

function maxBytesOf(form: PlatformPublishForm, kind: PublishMediaKind, capability: PlatformCapability) {
  const limit = kind === 'video'
    ? form.maxVideoBytes ?? capability.limits?.maxVideoBytes ?? defaultMaxVideoBytes
    : capability.limits?.maxImageBytes ?? defaultMaxImageBytes;
  const formLimit = form.maxMediaBytes;
  return Number.isSafeInteger(formLimit) && formLimit > 0 ? Math.min(formLimit, limit) : limit;
}

function videoDurationBase(form: PlatformPublishForm, capability: PlatformCapability) {
  const min = form.minVideoDurationSec ?? capability.limits?.minVideoDurationSec ?? defaultMinVideoSeconds;
  const max = form.maxVideoDurationSec ?? capability.limits?.maxVideoDurationSec ?? defaultMaxVideoSeconds;
  return { max: Math.max(min, max), min };
}

/** 账号时长上限与平台上限取较小值；读取设置失败时按平台上限预检。 */
function effectiveVideoMaxSeconds(
  provider: PublishingProvider,
  form: PlatformPublishForm,
  capability: PlatformCapability,
) {
  const base = videoDurationBase(form, capability).max;
  const accountMax = provider === 'tiktok' && tiktokState.value?.mode === 'ready'
    ? tiktokState.value.data?.maxVideoPostDurationSec
    : undefined;
  return typeof accountMax === 'number' && Number.isFinite(accountMax) && accountMax > 0
    ? Math.min(base, accountMax)
    : base;
}

function tiktokPrivacyLabel(value: string) {
  switch (value) {
    case 'PUBLIC_TO_EVERYONE':
      return $t('gainosChannels.publishing.privacyPublic');
    case 'MUTUAL_FOLLOW_FRIENDS':
      return $t('gainosChannels.publishing.privacyFriends');
    case 'FOLLOWER_OF_CREATOR':
      return $t('gainosChannels.publishing.privacyFollowers');
    case 'SELF_ONLY':
      return $t('gainosChannels.publishing.privacySelf');
    default:
      return value;
  }
}

function sanitizeTikTokSettings(raw: TikTokAccountSettings): TikTokAccountSettings {
  const privacy = Array.isArray(raw?.privacyLevelOptions)
    ? raw.privacyLevelOptions.filter((value): value is string =>
      typeof value === 'string' && (privacyLevels as readonly string[]).includes(value))
    : [];
  const disclosure = Array.isArray(raw?.commercialDisclosureOptions)
    ? raw.commercialDisclosureOptions.filter((value): value is string => typeof value === 'string')
    : null;
  return {
    commercialDisclosureOptions: disclosure,
    disableComment: raw?.disableComment === true,
    disableDuet: raw?.disableDuet === true,
    disableStitch: raw?.disableStitch === true,
    isAigcField: raw?.isAigcField === true,
    maxVideoPostDurationSec: Number.isSafeInteger(raw?.maxVideoPostDurationSec)
      ? Number(raw.maxVideoPostDurationSec)
      : defaultMaxVideoSeconds,
    privacyLevelOptions: privacy.slice(0, 4),
    provider: 'tiktok',
    refreshedAt: typeof raw?.refreshedAt === 'string' ? raw.refreshedAt : '',
  };
}

function channelHttpStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } })?.response?.status;
  return typeof status === 'number' ? status : undefined;
}

async function loadTikTokSettings(accountId: string, force = false) {
  if (!isAdmin.value) return;
  const current = tiktokState.value;
  if (!force && current?.accountId === accountId && current.mode !== 'blocked') return;
  const request = ++tiktokRequest;
  tiktokState.value = { accountId, data: null, errorText: '', mode: 'loading', options: [] };
  try {
    const data = await channelsApi.tiktokSettings(accountId);
    if (request !== tiktokRequest) return;
    const sanitized = sanitizeTikTokSettings(data);
    if (!sanitized.privacyLevelOptions.length) {
      throw localError($t('gainosChannels.publishing.tiktokSettingsUnavailable'));
    }
    tiktokState.value = {
      accountId,
      data: sanitized,
      errorText: '',
      mode: 'ready',
      options: sanitized.privacyLevelOptions,
    };
  } catch (error) {
    if (request !== tiktokRequest) return;
    const code = channelErrorCode(error);
    const status = channelHttpStatus(error);
    // 接口不存在/路由未部署时降级为手动选择：不默认任何可见范围，必须显式选择。
    const fallback = code === 'CHANNEL_RESOURCE_NOT_FOUND'
      || code === 'CHANNEL_TIKTOK_SETTINGS_UNSUPPORTED'
      || (code === undefined && (status === 404 || status === 405));
    if (fallback) {
      tiktokState.value = {
        accountId,
        data: null,
        errorCode: code,
        errorText: $t('gainosChannels.publishing.tiktokSettingsFallback'),
        mode: 'fallback',
        options: [...fallbackPrivacyLevels],
      };
      return;
    }
    let errorText = $t('gainosChannels.publishing.tiktokSettingsUnavailable');
    if (code === 'TIKTOK_RECONNECT_REQUIRED') errorText = $t('gainosChannels.publishing.tiktokReconnectRequired');
    else if (code === 'ACCOUNT_NOT_CONNECTED') errorText = $t('gainosChannels.publishing.tiktokAccountRequired');
    tiktokState.value = {
      accountId,
      data: null,
      errorCode: code,
      errorText,
      mode: 'blocked',
      options: [],
    };
  }
}

const tiktokVideoAccount = computed(() => {
  if (!isAdmin.value) return null;
  const capability = capabilityOf('tiktok');
  if (!capability) return null;
  const forms = enabledForms(capability);
  const form = currentFormOf('tiktok', forms);
  if (!form || form.contentType !== 'video') return null;
  return selectedAccounts.value.find((account) => account.provider === 'tiktok') ?? null;
});

watch(tiktokVideoAccount, (account) => {
  if (!account) {
    tiktokState.value = null;
    tiktokRequest += 1;
    return;
  }
  if (tiktokState.value?.accountId !== account.id) void loadTikTokSettings(account.id);
}, { immediate: true });

function refreshTikTokSettings() {
  const accountId = tiktokVideoAccount.value?.id ?? tiktokState.value?.accountId;
  if (accountId) void loadTikTokSettings(accountId, true);
}

function buildOptions(
  capability: PlatformCapability,
  provider: PublishingProvider,
  form: PlatformPublishForm,
  publishText: string,
  custom: boolean,
): PublishOptions {
  const options: PublishOptions = {};
  if (isExplicitForm(capability)) options.form = form.form;
  if (custom) {
    if (provider === 'tiktok' || provider === 'instagram') options.caption = publishText;
    else options.text = publishText;
  }
  if (provider === 'tiktok' && form.contentType === 'video') {
    const values = optionsFor('tiktok');
    const settings = tiktokState.value?.mode === 'ready' ? tiktokState.value.data : null;
    const privacyLevel = typeof values.privacyLevel === 'string' ? values.privacyLevel : '';
    if (privacyLevel) options.privacyLevel = privacyLevel;
    options.disableComment = settings?.disableComment === true || values.disableComment === true;
    options.disableDuet = settings?.disableDuet === true || values.disableDuet === true;
    options.disableStitch = settings?.disableStitch === true || values.disableStitch === true;
    options.brandContent = values.brandContent === true;
    options.brandOrganic = values.brandOrganic === true;
    if (settings?.isAigcField !== false) options.isAiGenerated = values.isAiGenerated === true;
  }
  if (provider === 'instagram') {
    const values = optionsFor('instagram');
    options.isAiGenerated = values.isAiGenerated === true;
    if (form.contentType === 'video') options.shareToFeed = true;
  }
  return options;
}

function firstMediaProblem(
  capability: PlatformCapability,
  form: PlatformPublishForm,
  list: SelectedMedia[],
  videoMax: number,
): string {
  const prefix = 'gainosChannels.publishing.';
  const maxMedia = Math.max(0, Number.isSafeInteger(form.maxMedia) ? form.maxMedia : 0);
  if (list.length > maxMedia) {
    return $t(prefix + 'mediaLimitExceeded', {
      max: maxMedia.toLocaleString(preferences.app.locale),
    });
  }
  const expectsVideo = form.contentType === 'video';
  if (!list.length) {
    if (form.mediaRequired || expectsVideo || form.contentType === 'photos') {
      return $t(prefix + (expectsVideo ? 'videoRequired' : 'imageRequired'));
    }
    return '';
  }
  for (const item of list) {
    const expectedKind: PublishMediaKind = expectsVideo ? 'video' : 'image';
    if (item.kind !== expectedKind) return $t(prefix + 'mediaTypeUnsupported');
    if (!allowedMimes(form, item.kind).includes(item.file.type)) {
      return $t(prefix + 'mediaTypeUnsupported');
    }
    if (item.file.size < 1 || item.file.size > maxBytesOf(form, item.kind, capability)) {
      return $t(prefix + 'mediaSizeUnsupported', {
        max: byteLabel(maxBytesOf(form, item.kind, capability)),
      });
    }
    if (item.kind === 'video') {
      const { min } = videoDurationBase(form, capability);
      const duration = item.durationSec;
      if (typeof duration !== 'number' || !Number.isFinite(duration)) {
        return $t(prefix + 'videoProbeFailed');
      }
      if (duration < min || duration > videoMax) {
        return $t(prefix + 'videoDurationOutOfRange', {
          max: formatSeconds(videoMax),
          min: formatSeconds(min),
        });
      }
    }
  }
  return '';
}

function panelViews(): PanelView[] {
  const result: PanelView[] = [];
  for (const capability of providers.value) {
    if (!publishingProvider(capability.provider)) continue;
    const provider = capability.provider;
    const accountIds = selectedAccounts.value
      .filter((account) => account.provider === provider)
      .map(({ id }) => id)
      .sort();
    if (!accountIds.length) continue;
    const forms = enabledForms(capability);
    const draftForm = currentFormOf(provider, forms);
    const custom = hasCustomText(provider);
    const publishText = custom
      ? (customText.value[provider] ?? '').normalize('NFC').trim()
      : content.value;
    const textSize = textSizeOf(provider, publishText);
    const formMaxText = draftForm?.maxTextCodePoints ?? capability.limits?.maxTextCodePoints ?? defaultMaxText;
    const maxText = Number.isSafeInteger(formMaxText) && formMaxText > 0 ? formMaxText : defaultMaxText;
    const mediaList = media.value[provider] ?? [];

    if (!draftForm) {
      result.push({
        accountIds,
        capability,
        contentType: 'text',
        currentForm: null,
        customText: custom,
        forms,
        maxText,
        media: [],
        mediaError: mediaErrors.value[provider] ?? '',
        options: {},
        privacyChoices: [],
        probing: probing.value[provider] === true,
        problem: $t('gainosChannels.publishing.unsupportedSelection'),
        provider,
        requirement: '',
        settings: null,
        text: publishText,
        textSize,
        videoMaxSeconds: null,
      });
      continue;
    }

    const videoMax = draftForm.contentType === 'video'
      ? effectiveVideoMaxSeconds(provider, draftForm, capability)
      : null;
    const options = buildOptions(capability, provider, draftForm, publishText, custom);
    const settings = provider === 'tiktok' && draftForm.contentType === 'video' ? tiktokState.value : null;
    const privacyChoices = (settings?.options ?? []).map((value) => ({
      label: tiktokPrivacyLabel(value),
      value,
    }));
    let problem = '';
    let requirement = '';
    const prefix = 'gainosChannels.publishing.';
    if (textSize > maxText) {
      problem = $t(prefix + 'platformTextTooLong', {
        max: maxText.toLocaleString(preferences.app.locale),
      });
    } else if ((draftForm.textRequired || draftForm.contentType === 'text') && !publishText) {
      requirement = $t(prefix + 'textRequired');
    } else if (provider === 'x') {
      const xLinkProblem = validateXLinksClient(capability, publishText);
      if (xLinkProblem) problem = xLinkProblem;
    } else if (provider === 'facebook' && urlLike.test(publishText)) {
      problem = $t(prefix + 'linksNotSupported');
    }
    if (!problem) {
      const mediaProblem = firstMediaProblem(capability, draftForm, mediaList, videoMax ?? defaultMaxVideoSeconds);
      if (mediaProblem) {
        // 缺少素材属于待补全；已有素材但不合格按错误提示并阻止提交。
        if (mediaList.length) problem = mediaProblem;
        else requirement = mediaProblem;
      }
    }
    if (!problem && provider === 'tiktok' && draftForm.contentType === 'video') {
      const privacyLevel = typeof options.privacyLevel === 'string' ? options.privacyLevel : '';
      if (!settings || settings.mode === 'loading') {
        requirement = $t(prefix + 'tiktokSettingsLoading');
      } else if (settings.mode === 'blocked') {
        problem = settings.errorText;
      } else if (!privacyLevel) {
        requirement = $t(prefix + 'privacyRequired');
      } else if (!settings.options.includes(privacyLevel)) {
        problem = $t(prefix + 'tiktokSettingsStale');
      } else if (options.brandContent === true && privacyLevel === 'SELF_ONLY') {
        problem = $t(prefix + 'brandConflict');
      }
    }

    result.push({
      accountIds,
      capability,
      contentType: draftForm.contentType,
      currentForm: draftForm,
      customText: custom,
      forms,
      maxText,
      media: mediaList,
      mediaError: mediaErrors.value[provider] ?? '',
      options,
      privacyChoices,
      probing: probing.value[provider] === true,
      problem,
      provider,
      requirement,
      settings,
      text: publishText,
      textSize,
      videoMaxSeconds: videoMax,
    });
  }
  return result;
}

const panels = computed(() => panelViews());
const reviewed = useReviewedComposer('social', text, () => JSON.stringify(selected.value));
watch(customText, () => reviewed.invalidate(), { deep: true, flush: 'sync' });
watch([reviewed.identity, reviewed.evidenceDraftId, () => JSON.stringify(selected.value)], () => {
  intent.value = null;
  confirming.value = false;
}, { flush: 'sync' });
const canReview = computed(() => !reviewed.edited.value && isAdmin.value && publishing.value && selectedAccounts.value.length > 0
  && selectedAccounts.value.length <= selectionLimit && panels.value.length > 0
  && panels.value.every((panel) => !panel.problem && !panel.requirement
    && !panel.probing && panel.currentForm !== null) && !busy.value);

function targetDisabled(account: ChannelAccount) {
  if (busy.value) return true;
  if (selected.value.includes(account.id)) return false;
  if (selected.value.length >= selectionLimit) return true;
  const providerCount = selectedAccounts.value.filter(({ provider }) => provider === account.provider).length;
  return providerCount >= maxTargetsOf(account.provider);
}

function pruneTargets() {
  const visible = new Map(connected.value.map(({ id, provider }) => [id, provider]));
  let next = selected.value.filter((id) => visible.has(id));
  const byProvider = new Map<string, number>();
  next = next.filter((id) => {
    const provider = visible.get(id) ?? '';
    const count = byProvider.get(provider) ?? 0;
    if (count >= maxTargetsOf(provider)) return false;
    byProvider.set(provider, count + 1);
    return true;
  });
  if (!next.length && !selected.value.length && connected.value.length === 1) next = [connected.value[0]!.id];
  if (next.length !== selected.value.length || next.some((id, index) => id !== selected.value[index])) {
    selected.value = next;
  }
}

watch(connected, pruneTargets);
watch(providers, pruneTargets);
watch(page, () => historyScroller.value?.scrollTo({ top: 0 }));

async function refreshAccounts() {
  const request = ++accountRequest;
  try {
    const next = await channelsApi.accounts();
    if (request !== accountRequest) return;
    const current = new Map(accounts.value.map((account) => [account.id, account]));
    accounts.value = next.map((account) => {
      const previous = current.get(account.id);
      return previous && previous.resourceVersion > account.resourceVersion ? previous : account;
    });
  } catch (error) {
    if (request === accountRequest && !ready.value) actionError.value = channelError(error);
  }
}

async function refresh() {
  await Promise.all([refreshCapabilities(true), refreshAccounts(), history.load(), history.loadBatch()]);
  ready.value = true;
}

useChannelRefresh(refresh, (event) => {
  if (event.resourceType === 'channel_account') {
    const known = accounts.value.find(({ id }) => id === event.resourceId);
    if (!known || known.resourceVersion < event.version) void refreshAccounts();
  } else {
    void history.change(event);
    if (event.resourceType === 'publish_task' && engagementOpen.value && engagementTask.value?.taskId === event.resourceId) {
      engagementRefreshSignal.value += 1;
    }
  }
});

function setMedia(provider: PublishingProvider, next: SelectedMedia[]) {
  media.value = { ...media.value, [provider]: next };
}

function setMediaError(provider: PublishingProvider, message: string) {
  mediaErrors.value = { ...mediaErrors.value, [provider]: message };
}

function clearMediaError(provider: PublishingProvider) {
  if (mediaErrors.value[provider]) setMediaError(provider, '');
}

function clearMedia(provider: PublishingProvider) {
  probeTokens[provider] = (probeTokens[provider] ?? 0) + 1;
  for (const item of media.value[provider] ?? []) URL.revokeObjectURL(item.url);
  const next = { ...media.value };
  delete next[provider];
  media.value = next;
  probing.value = { ...probing.value, [provider]: false };
}

function clearAllMedia() {
  for (const provider of Object.keys(media.value) as PublishingProvider[]) clearMedia(provider);
  mediaErrors.value = {};
  probing.value = {};
}

function selectForm(provider: PublishingProvider, formKey: string) {
  if (busy.value) return;
  if ((selectedForms.value[provider] ?? '') === formKey) return;
  selectedForms.value = { ...selectedForms.value, [provider]: formKey };
  clearMedia(provider);
  clearMediaError(provider);
  if (provider === 'tiktok') {
    tiktokState.value = null;
    tiktokRequest += 1;
  }
}

function toggleCustomText(provider: PublishingProvider, checked: boolean) {
  const next = { ...customText.value };
  if (checked === true) next[provider] = content.value;
  else delete next[provider];
  customText.value = next;
}

function inputCustomText(provider: PublishingProvider, event: Event) {
  const value = (event.target as HTMLTextAreaElement | null)?.value ?? '';
  customText.value = { ...customText.value, [provider]: value };
}

function acceptFor(panel: PanelView) {
  const form = panel.currentForm;
  if (!form) return '';
  if (form.contentType === 'video') return allowedMimes(form, 'video').join(',');
  // S-129：Instagram 图片入口允许选取常见图片格式并在客户端给出合规裁剪副本预览确认。
  if (panel.provider === 'instagram') return 'image/jpeg,image/png,image/webp';
  return allowedMimes(form, 'image').join(',');
}

function allowsImages(panel: PanelView) {
  const form = panel.currentForm;
  return form?.contentType !== 'video' && (form?.maxMedia ?? 0) > 0;
}

function multipleMedia(panel: PanelView) {
  const form = panel.currentForm;
  if (!form) return false;
  if (form.contentType === 'photos') return form.maxMedia > 1;
  return form.contentType === 'text' && (form.maxMedia ?? 0) > 1;
}

function isVideoForm(panel: PanelView) {
  return panel.currentForm?.contentType === 'video';
}

function chooseMedia(panel: PanelView, event: Event) {
  const form = panel.currentForm;
  const input = event.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = '';
  if (!form || !files.length || busy.value) return;
  if (form.contentType === 'video') {
    void chooseVideo(panel, form, files[0]!);
    return;
  }
  chooseImages(panel, form, files);
}

function imageFileError(capability: PlatformCapability, form: PlatformPublishForm, file: File) {
  const prefix = 'gainosChannels.publishing.';
  if (file.size < 1) return $t(prefix + 'mediaEmpty');
  if (!allowedMimes(form, 'image').includes(file.type)) {
    return $t(prefix + 'mediaTypeUnsupportedMimes', {
      formats: allowedMimes(form, 'image').map(mimeLabel).join(', '),
    });
  }
  if (file.size > maxBytesOf(form, 'image', capability)) {
    return $t(prefix + 'mediaSizeUnsupported', {
      max: byteLabel(maxBytesOf(form, 'image', capability)),
    });
  }
  return '';
}

function chooseImages(panel: PanelView, form: PlatformPublishForm, files: File[]) {
  const capability = panel.capability;
  const provider = panel.provider;
  const current = media.value[provider] ?? [];
  const maxMedia = Math.max(0, Number.isSafeInteger(form.maxMedia) ? form.maxMedia : 0);
  if (!maxMedia) {
    setMediaError(provider, $t('gainosChannels.publishing.mediaNotAllowed'));
    return;
  }
  const remaining = maxMedia - current.length;
  if (remaining <= 0) {
    setMediaError(provider, $t('gainosChannels.publishing.imageLimitExceeded', {
      count: files.length,
      max: maxMedia,
    }));
    return;
  }
  if (provider === 'instagram' && files[0]) {
    void inspectInstagramImage(files[0]);
    return;
  }
  const accepted: SelectedMedia[] = [];
  let error = '';
  let rejected = 0;
  for (const file of files) {
    if (accepted.length >= remaining) {
      rejected += 1;
      continue;
    }
    const problem = imageFileError(capability, form, file);
    if (problem) {
      error = problem;
      continue;
    }
    accepted.push({ file, kind: 'image', url: URL.createObjectURL(file) });
  }
  if (accepted.length) {
    setMedia(provider, [...current, ...accepted]);
    clearMediaError(provider);
  }
  if (rejected) {
    error = $t('gainosChannels.publishing.imageLimitExceeded', { count: rejected, max: maxMedia });
  }
  if (error) setMediaError(provider, error);
}

function disposeIgCropSession() {
  const current = igCropSession.value;
  if (!current) return;
  URL.revokeObjectURL(current.originalUrl);
  if (current.rendered) URL.revokeObjectURL(current.rendered.previewUrl);
  igCropSession.value = null;
}

async function regenerateIgCropPreview(preset: InstagramCropPresetKey, anchor: InstagramCropAnchor) {
  const session = igCropSession.value;
  if (!session) return;
  const seq = ++igCropRenderSeq;
  session.preset = preset;
  session.anchor = anchor;
  session.rendering = true;
  session.error = '';
  try {
    const next = await renderInstagramCompliantCopy(session.img, preset, anchor, session.originalFile.name);
    if (seq !== igCropRenderSeq || igCropSession.value !== session) {
      URL.revokeObjectURL(next.previewUrl);
      return;
    }
    if (session.rendered) URL.revokeObjectURL(session.rendered.previewUrl);
    session.rendered = next;
  } catch {
    if (seq === igCropRenderSeq && igCropSession.value === session) {
      session.error = $t('gainosChannels.publishing.igCropFailed');
    }
  } finally {
    if (seq === igCropRenderSeq && igCropSession.value === session) {
      session.rendering = false;
    }
  }
}

async function inspectInstagramImage(file: File) {
  if (file.size < 1) {
    setMediaError('instagram', $t('gainosChannels.publishing.mediaEmpty'));
    return;
  }
  clearMediaError('instagram');
  probing.value = { ...probing.value, instagram: true };
  try {
    const probed = await probeImageFile(file);
    const assessment = assessInstagramImage(file.type, file.size, probed.width, probed.height);
    if (assessment.compliant) {
      setMedia('instagram', [{
        file,
        kind: 'image',
        url: probed.objectUrl,
        width: probed.width,
        height: probed.height,
      }]);
      return;
    }
    // S-129：素材不合规时生成合规副本预览，由用户调整比例/位置并确认后才使用。
    disposeIgCropSession();
    const initialPreset = pickRecommendedPreset(probed.width, probed.height);
    igCropSession.value = {
      originalFile: file,
      originalUrl: probed.objectUrl,
      img: probed.img,
      assessment,
      preset: initialPreset,
      anchor: 'center',
      rendered: null,
      rendering: true,
      error: '',
    };
    await regenerateIgCropPreview(initialPreset, 'center');
  } catch {
    setMediaError('instagram', $t('gainosChannels.publishing.igCropLoadFailed'));
  } finally {
    probing.value = { ...probing.value, instagram: false };
  }
}

function confirmIgCropCopy() {
  const session = igCropSession.value;
  if (!session?.rendered) return;
  const copy = session.rendered;
  // Transfer ownership of copy.previewUrl to selected media list
  session.rendered = null;
  disposeIgCropSession();
  setMedia('instagram', [{
    file: copy.file,
    kind: 'image',
    url: copy.previewUrl,
    width: copy.width,
    height: copy.height,
  }]);
  clearMediaError('instagram');
}

onUnmounted(() => {
  disposeIgCropSession();
});

async function chooseVideo(panel: PanelView, form: PlatformPublishForm, file: File) {
  const capability = panel.capability;
  const provider = panel.provider;
  const prefix = 'gainosChannels.publishing.';
  if (file.size < 1) {
    setMediaError(provider, $t(prefix + 'mediaEmpty'));
    return;
  }
  if (!allowedMimes(form, 'video').includes(file.type)) {
    setMediaError(provider, $t(prefix + 'mediaTypeUnsupportedMimes', {
      formats: allowedMimes(form, 'video').map(mimeLabel).join(', '),
    }));
    return;
  }
  if (file.size > maxBytesOf(form, 'video', capability)) {
    setMediaError(provider, $t(prefix + 'mediaSizeUnsupported', {
      max: byteLabel(maxBytesOf(form, 'video', capability)),
    }));
    return;
  }
  clearMedia(provider);
  clearMediaError(provider);
  const item: SelectedMedia = { file, kind: 'video', url: URL.createObjectURL(file) };
  const token = (probeTokens[provider] ?? 0) + 1;
  probeTokens[provider] = token;
  setMedia(provider, [item]);
  probing.value = { ...probing.value, [provider]: true };
  try {
    const info = await probeVideo(file);
    if (probeTokens[provider] !== token) return;
    const { min } = videoDurationBase(form, capability);
    const max = effectiveVideoMaxSeconds(provider, form, capability);
    if (info.durationSec < min || info.durationSec > max) {
      clearMedia(provider);
      setMediaError(provider, $t(prefix + 'videoDurationOutOfRange', {
        max: formatSeconds(max),
        min: formatSeconds(min),
      }));
      return;
    }
    setMedia(provider, [{ ...item, ...info }]);
  } catch {
    if (probeTokens[provider] !== token) return;
    clearMedia(provider);
    setMediaError(provider, $t(prefix + 'videoProbeFailed'));
  } finally {
    if (probeTokens[provider] === token) probing.value = { ...probing.value, [provider]: false };
  }
}

async function probeVideo(file: File): Promise<{ durationSec: number; height?: number; width?: number }> {
  const url = URL.createObjectURL(file);
  const element = document.createElement('video');
  element.muted = true;
  element.playsInline = true;
  element.preload = 'metadata';
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('timeout')), 15_000);
      element.onloadedmetadata = () => {
        window.clearTimeout(timer);
        resolve();
      };
      element.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('invalid'));
      };
      element.src = url;
    });
    const { duration } = element;
    if (!Number.isFinite(duration) || duration <= 0) throw new Error('invalid');
    return {
      durationSec: duration,
      height: element.videoHeight || undefined,
      width: element.videoWidth || undefined,
    };
  } finally {
    element.removeAttribute('src');
    element.load();
    URL.revokeObjectURL(url);
  }
}

function removeMedia(provider: PublishingProvider, index: number) {
  const list = [...(media.value[provider] ?? [])];
  const [removed] = list.splice(index, 1);
  if (removed) URL.revokeObjectURL(removed.url);
  setMedia(provider, list);
  clearMediaError(provider);
}

function moveMedia(provider: PublishingProvider, index: number, delta: -1 | 1) {
  const list = [...(media.value[provider] ?? [])];
  const target = index + delta;
  if (target < 0 || target >= list.length) return;
  [list[index], list[target]] = [list[target]!, list[index]!];
  setMedia(provider, list);
}

function mediaHint(panel: PanelView) {
  const form = panel.currentForm;
  if (!form) return '';
  if (form.contentType === 'video') {
    const { min } = videoDurationBase(form, panel.capability);
    const max = panel.videoMaxSeconds ?? effectiveVideoMaxSeconds(panel.provider, form, panel.capability);
    return $t('gainosChannels.publishing.videoLimitHint', {
      format: allowedMimes(form, 'video').map(mimeLabel).join(', '),
      max: byteLabel(maxBytesOf(form, 'video', panel.capability)),
      maxSeconds: formatSeconds(max),
      minSeconds: formatSeconds(min),
    });
  }
  const maxMedia = Math.max(0, Number.isSafeInteger(form.maxMedia) ? form.maxMedia : 0);
  if (!maxMedia) return '';
  return $t('gainosChannels.publishing.imageLimitHint', {
    formats: allowedMimes(form, 'image').map(mimeLabel).join(', '),
    max: maxMedia,
    maxSize: byteLabel(maxBytesOf(form, 'image', panel.capability)),
  });
}

function sameIntent(previous: Intent, platforms: PlatformIntent[]) {
  return previous.evidenceDraftId === reviewed.evidenceDraftId.value && previous.commonText === content.value && previous.platforms.length === platforms.length
    && platforms.every((platform, index) => {
      const before = previous.platforms[index]!;
      return before.provider === platform.provider && before.text === platform.text
        && before.contentType === platform.contentType
        && before.accountIds.join() === platform.accountIds.join()
        && JSON.stringify(before.options) === JSON.stringify(platform.options)
        && before.media.length === platform.media.length
        && before.media.every((item, mediaIndex) => item.file === platform.media[mediaIndex]?.file);
    });
}

function currentPlatforms(): PlatformIntent[] {
  return panels.value.map((panel) => ({
    accountIds: [...panel.accountIds],
    contentType: panel.contentType,
    formLabel: formLabel(panel.provider, panel.currentForm),
    media: [...panel.media],
    options: panel.options,
    provider: panel.provider,
    text: panel.text,
  }));
}

function review() {
  if (!canReview.value) return;
  const platforms = currentPlatforms();
  const previous = intent.value;
  if (!previous || !sameIntent(previous, platforms)) {
    intent.value = { evidenceDraftId: reviewed.evidenceDraftId.value, commonText: content.value, key: crypto.randomUUID(), platforms };
  }
  actionError.value = '';
  notice.value = '';
  confirming.value = true;
}

function privacyLabel(value: string | boolean | undefined) {
  return typeof value === 'string' ? tiktokPrivacyLabel(value) : '';
}

function changePrivacy(value: unknown) {
  setOption('tiktok', 'privacyLevel', typeof value === 'string' ? value : '');
}

async function sha256Hex(file: File) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return [...digest].map((part) => part.toString(16).padStart(2, '0')).join('');
}

function resetAfterPublish() {
  text.value = '';
  clearAllMedia();
  customText.value = {};
  selectedForms.value = {};
  providerOptions.value = {};
  intent.value = null;
}

async function uploadPlatformAssets(platform: PlatformIntent) {
  const uploads = platform.uploads ?? [];
  platform.uploads = uploads;
  const assetIds: string[] = [];
  for (const item of platform.media) {
    let upload = uploads.find((record) => record.file === item.file);
    if (!upload) {
      const sha = await sha256Hex(item.file);
      const metadata = item.kind === 'video'
        ? {
          ...(item.durationSec === undefined ? {} : { durationMs: Math.round(item.durationSec * 1000) }),
          ...(item.height === undefined ? {} : { height: item.height }),
          ...(item.width === undefined ? {} : { width: item.width }),
        }
        : {};
      const asset = await channelsApi.declareAsset(item.file, sha, item.kind, metadata);
      upload = { file: item.file, id: asset.id, verified: false };
      platform.uploads.push(upload);
    }
    if (!upload.verified) {
      const uploaded = await channelsApi.uploadAsset(upload.id, item.file);
      if (uploaded.status !== 'verified') throw localError($t('gainosChannels.errors.asset'));
      upload.verified = true;
    }
    assetIds.push(upload.id);
  }
  return assetIds;
}

async function confirm() {
  const value = intent.value;
  if (!value || busy.value) return;
  if (!canReview.value || !sameIntent(value, currentPlatforms())) {
    confirming.value = false;
    actionError.value = $t('gainosChannels.publishing.reviewInvalid');
    return;
  }
  busy.value = true;
  actionError.value = '';
  try {
    const platformAssetIds: Record<string, string[]> = {};
    const platformOptions: Record<string, PublishOptions> = {};
    for (const platform of value.platforms) {
      platformAssetIds[platform.provider] = await uploadPlatformAssets(platform);
      platformOptions[platform.provider] = platform.options;
    }
    const accountIds = value.platforms.flatMap((platform) => platform.accountIds);
    if (intent.value !== value || !sameIntent(value, currentPlatforms())) {
      throw localError($t('gainosChannels.publishing.reviewInvalid'));
    }
    const receipt = await channelsApi.publish(accountIds, value.commonText, platformAssetIds, platformOptions, value.key, value.evidenceDraftId);
    confirming.value = false;
    resetAfterPublish();
    notice.value = $t('gainosChannels.publishing.accepted');
    await history.showBatch(receipt.batchId);
    await history.load();
  } catch (error) {
    actionError.value = localMessage(error) || channelError(error);
  } finally {
    busy.value = false;
  }
}

function stateLabel(status: string) {
  return $t('gainosChannels.state.' + status);
}

function stateColor(status: string): string | undefined {
  if (status === 'succeeded') return 'success';
  if (status === 'failed') return 'error';
  if (status === 'action_required' || status === 'result_unknown') return 'warning';
  if (status === 'running' || status === 'preparing' || status === 'uploading' || status === 'submitting') return 'processing';
}

function formatDate(value: string) {
  return new Intl.DateTimeFormat(preferences.app.locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
}

function accountLabel(id: string) {
  return accountById(id)?.displayName ?? $t('gainosChannels.targetUnknown');
}

function errorReason(code: null | string | undefined) {
  return code ? channelErrorText(code) : '';
}

function openEngagement(task: PublishRow) {
  engagementTask.value = task;
  engagementOpen.value = true;
}

function formatCompactCount(value: null | number | undefined): string {
  if (value === null || value === undefined) return '—';
  return value.toLocaleString(preferences.app.locale);
}

function handleEngagementUpdated() {
  void history.load();
  if (batchId.value) void history.loadBatch();
}

onMounted(() => {
  void ensureLoaded();
  void refresh();
});
onUnmounted(() => {
  clearAllMedia();
  tiktokRequest += 1;
});
</script>

<template>
  <main class="channel-page mx-auto grid w-full max-w-[1280px] gap-5 px-4 py-5 pb-12 sm:px-6">
    <header class="flex flex-wrap items-center justify-between gap-3">
      <h1 class="channel-title m-0 text-2xl font-medium">{{ $t('gainosChannels.publishing.title') }}</h1>
      <RouterLink v-if="isAdmin && publishing" :to="settingsPath" class="channel-link">
        {{ $t('gainosChannels.settings.title') }}
      </RouterLink>
    </header>
    <div class="grid min-w-0 gap-5">
      <section v-if="isAdmin" class="channel-panel grid min-w-0 gap-4 rounded-xl border p-4 sm:p-5" :aria-label="$t('gainosChannels.publishing.compose')">
        <h2 class="m-0 text-base font-semibold">{{ $t('gainosChannels.publishing.compose') }}</h2>
        <Alert v-if="notice" :message="notice" type="success" show-icon />
        <Alert v-if="actionError && !confirming" :message="actionError" type="error" show-icon />
        <p v-if="!ready" role="status" class="m-0 channel-muted">{{ $t('gainosChannels.loading') }}</p>
        <Alert v-else-if="!capabilities" :message="$t('gainosChannels.errors.unavailable')" type="warning" show-icon />
        <Alert v-else-if="!publishing" :message="$t('gainosChannels.publishing.unavailable')" type="info" show-icon />
        <div v-else-if="!connected.length" class="grid justify-items-start gap-3 py-3">
          <p class="m-0 channel-muted">{{ $t('gainosChannels.publishing.noAccounts') }}</p>
          <RouterLink v-if="isAdmin" :to="settingsPath" class="channel-link">{{ $t('gainosChannels.settings.open') }}</RouterLink>
        </div>
        <form v-else class="grid gap-4" @submit.prevent="review">
          <fieldset class="m-0 grid min-w-0 gap-2 border-0 p-0 sm:grid-cols-2 lg:grid-cols-3">
            <legend class="mb-2 text-sm font-medium">
              {{ $t('gainosChannels.publishing.chooseTargets', { max: selectionLimit }) }}
            </legend>
            <label v-for="account in connected" :key="account.id"
              class="channel-target flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2">
              <input v-model="selected" :value="account.id" type="checkbox" :disabled="targetDisabled(account)" />
              <span class="min-w-0 break-words">
                <span class="font-medium">{{ account.displayName }}</span>
                <span class="channel-muted"> · {{ platformLabel(account.provider) }}</span>
              </span>
            </label>
          </fieldset>

          <ReviewedDraftPicker purpose="social" :options="reviewed.options.value" :active="reviewed.active.value"
            :edited="reviewed.edited.value" :disabled="busy || !selectedAccounts.length || panels.some(panel => panel.customText)"
            @choose="reviewed.choose" @clear="reviewed.clear" />
          <p v-if="reviewed.options.value.length && panels.some(panel => panel.customText)" class="channel-muted">
            请先关闭平台单独文案，再填入已复核的共同正文。
          </p>
          <div class="grid min-w-0 gap-1.5">
            <label for="channel-publish-text" class="text-sm font-medium">{{ $t('gainosChannels.publishing.sharedText') }}</label>
            <textarea id="channel-publish-text" v-model="text" :disabled="busy" rows="5" class="channel-field"
              aria-describedby="channel-publish-count"></textarea>
            <div id="channel-publish-count" class="flex justify-between gap-3 text-xs channel-muted">
              <span>{{ $t('gainosChannels.publishing.sharedTextHint') }}</span>
              <span class="shrink-0">{{ $t('gainosChannels.publishing.charCount', { count: commonCount.toLocaleString(preferences.app.locale) }) }}</span>
            </div>
          </div>

          <div v-if="panels.length" class="grid min-w-0 items-start gap-3 lg:grid-cols-2">
            <section v-for="panel in panels" :key="panel.provider" :aria-label="platformLabel(panel.provider)"
              class="channel-platform grid min-w-0 gap-3 rounded-lg border p-4">
              <header class="flex flex-wrap items-center justify-between gap-2">
                <h3 class="m-0 text-sm font-semibold">{{ platformLabel(panel.provider) }}</h3>
                <span class="text-xs channel-muted">
                  {{ panel.textSize.toLocaleString(preferences.app.locale) }} / {{ panel.maxText.toLocaleString(preferences.app.locale) }}
                </span>
              </header>

              <fieldset v-if="panel.forms.length" class="m-0 grid min-w-0 gap-2 border-0 p-0">
                <legend class="mb-1 text-xs font-medium channel-muted">{{ $t('gainosChannels.publishing.chooseForm') }}</legend>
                <div class="flex flex-wrap gap-2">
                  <label v-for="form in panel.forms" :key="form.form"
                    class="channel-form inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-sm">
                    <input type="radio" :name="'channel-form-' + panel.provider" :value="form.form"
                      :checked="panel.currentForm?.form === form.form" :disabled="busy"
                      @change="selectForm(panel.provider, form.form)" />
                    <span>{{ formLabel(panel.provider, form) }}</span>
                  </label>
                </div>
              </fieldset>

              <div class="grid gap-2">
                <Checkbox :checked="panel.customText" :disabled="busy || !!reviewed.active.value || reviewed.edited.value"
                  @change="toggleCustomText(panel.provider, $event.target?.checked === true)">
                  {{ $t('gainosChannels.publishing.customText', { platform: platformLabel(panel.provider) }) }}
                </Checkbox>
                <textarea v-if="panel.customText" :value="customText[panel.provider] ?? ''" rows="3" class="channel-field"
                  :disabled="busy" :aria-label="$t('gainosChannels.publishing.customText', { platform: platformLabel(panel.provider) })"
                  @input="inputCustomText(panel.provider, $event)"></textarea>
              </div>

              <div v-if="panel.currentForm && panel.currentForm.maxMedia > 0" class="grid min-w-0 gap-1.5">
                <label :for="'channel-publish-media-' + panel.provider" class="text-sm font-medium">
                  {{ isVideoForm(panel)
                    ? $t('gainosChannels.publishing.chooseVideo')
                    : $t('gainosChannels.publishing.chooseImages') }}
                </label>
                <input :id="'channel-publish-media-' + panel.provider" type="file" :accept="acceptFor(panel)"
                  :multiple="multipleMedia(panel)"
                  class="channel-field min-w-0" :disabled="busy || panel.probing"
                  @change="chooseMedia(panel, $event)" />
                <p class="m-0 text-xs channel-muted">{{ mediaHint(panel) }}</p>
                <p v-if="panel.probing" class="m-0 text-xs channel-muted" role="status">
                  {{ $t('gainosChannels.publishing.videoProbing') }}
                </p>
                <p v-if="panel.mediaError" class="m-0 text-xs text-[var(--gs-danger-fg)]" role="alert">{{ panel.mediaError }}</p>
                <ol v-if="panel.media.length" class="m-0 grid list-none gap-2 p-0">
                  <li v-for="(item, index) in panel.media" :key="item.url"
                    class="flex min-w-0 flex-wrap items-center gap-2 rounded-md border px-2 py-2">
                    <span class="shrink-0 text-xs channel-muted">{{ index + 1 }}</span>
                    <img v-if="item.kind === 'image'" :src="item.url"
                      :alt="$t('gainosChannels.publishing.mediaPreview')" class="size-12 shrink-0 rounded-md object-cover" />
                    <video v-else :src="item.url + '#t=0.1'" muted playsinline preload="metadata"
                      :aria-label="$t('gainosChannels.publishing.mediaPreview')"
                      class="h-12 w-20 shrink-0 rounded-md bg-black object-contain"></video>
                    <span class="min-w-0 flex-1 break-all text-xs">
                      {{ item.file.name }}
                      <span class="channel-muted">
                        · {{ byteLabel(item.file.size) }}
                        <template v-if="item.durationSec !== undefined"> · {{ formatSeconds(item.durationSec) }}</template>
                      </span>
                    </span>
                    <div class="flex shrink-0 items-center gap-1">
                      <Button v-if="index > 0" type="link" size="small" :disabled="busy"
                        :aria-label="$t('gainosChannels.publishing.moveUp')"
                        @click="moveMedia(panel.provider, index, -1)">{{ $t('gainosChannels.publishing.moveUp') }}</Button>
                      <Button v-if="index < panel.media.length - 1" type="link" size="small" :disabled="busy"
                        :aria-label="$t('gainosChannels.publishing.moveDown')"
                        @click="moveMedia(panel.provider, index, 1)">{{ $t('gainosChannels.publishing.moveDown') }}</Button>
                      <Button type="link" size="small" danger :disabled="busy"
                        @click="removeMedia(panel.provider, index)">{{ $t('gainosChannels.remove') }}</Button>
                    </div>
                  </li>
                </ol>
              </div>

              <div v-if="panel.provider === 'x' && (panel.capability.limits?.maxOfficialWebsiteLinks ?? 0) >= 1" class="grid gap-1" data-gs="x-official-link-hint">
                <p class="m-0 text-xs channel-muted">
                  {{
                    panel.capability.limits?.allowedOfficialWebsiteHosts?.length
                      ? $t('gainosChannels.publishing.xOfficialLinkHintWithHosts', {
                          hosts: panel.capability.limits.allowedOfficialWebsiteHosts.join(', '),
                        })
                      : $t('gainosChannels.publishing.xOfficialLinkHint')
                  }}
                </p>
              </div>

              <div v-if="panel.provider === 'instagram' && panel.currentForm" class="grid gap-2">
                <p v-if="allowsImages(panel)" class="m-0 text-xs channel-muted">
                  {{ $t('gainosChannels.publishing.instagramImageHint') }}
                </p>
                <p v-else class="m-0 text-xs channel-muted">{{ $t('gainosChannels.publishing.shareToFeedFixed') }}</p>
                <Checkbox :checked="panel.options.isAiGenerated === true" :disabled="busy"
                  @change="toggleOption('instagram', 'isAiGenerated', $event.target?.checked === true)">
                  {{ $t('gainosChannels.publishing.aiGenerated') }}
                </Checkbox>
              </div>

              <div v-if="panel.provider === 'tiktok' && panel.currentForm?.contentType === 'video'" class="grid gap-3">
                <header class="flex flex-wrap items-center justify-between gap-2">
                  <h4 class="m-0 text-sm font-medium">{{ $t('gainosChannels.publishing.tiktokSettings') }}</h4>
                  <Button size="small" :loading="panel.settings?.mode === 'loading'" :disabled="busy"
                    @click="refreshTikTokSettings">{{ $t('gainosChannels.publishing.tiktokSettingsRefresh') }}</Button>
                </header>
                <p v-if="panel.settings?.mode === 'loading'" class="m-0 text-xs channel-muted" role="status">
                  {{ $t('gainosChannels.publishing.tiktokSettingsLoading') }}
                </p>
                <Alert v-else-if="panel.settings?.mode === 'blocked'" :message="panel.settings.errorText"
                  type="warning" show-icon />
                <RouterLink v-if="panel.settings?.mode === 'blocked' && isAdmin" :to="settingsPath" class="channel-link text-xs">
                  {{ $t('gainosChannels.settings.open') }}
                </RouterLink>
                <template v-else>
                  <Alert v-if="panel.settings?.mode === 'fallback'" :message="panel.settings.errorText"
                    type="warning" show-icon />
                  <div class="grid gap-1.5">
                    <label :for="'channel-tiktok-visibility-' + panel.provider" class="text-sm font-medium">
                      {{ $t('gainosChannels.publishing.visibility') }}
                    </label>
                    <Select :id="'channel-tiktok-visibility-' + panel.provider"
                      :value="typeof panel.options.privacyLevel === 'string' ? panel.options.privacyLevel : undefined"
                      :options="panel.privacyChoices" :disabled="busy" allow-clear
                      :placeholder="$t('gainosChannels.publishing.privacyRequired')"
                      @change="changePrivacy" />
                  </div>
                  <div class="grid grid-cols-2 gap-x-3 gap-y-2">
                    <Checkbox :checked="panel.options.disableComment === true"
                      :disabled="busy || panel.settings?.data?.disableComment === true"
                      @change="toggleOption('tiktok', 'disableComment', $event.target?.checked === true)">
                      {{ panel.settings?.data?.disableComment === true
                        ? $t('gainosChannels.publishing.disableCommentsClosed')
                        : $t('gainosChannels.publishing.disableComments') }}
                    </Checkbox>
                    <Checkbox :checked="panel.options.disableDuet === true"
                      :disabled="busy || panel.settings?.data?.disableDuet === true"
                      @change="toggleOption('tiktok', 'disableDuet', $event.target?.checked === true)">
                      {{ panel.settings?.data?.disableDuet === true
                        ? $t('gainosChannels.publishing.disableDuetClosed')
                        : $t('gainosChannels.publishing.disableDuet') }}
                    </Checkbox>
                    <Checkbox :checked="panel.options.disableStitch === true"
                      :disabled="busy || panel.settings?.data?.disableStitch === true"
                      @change="toggleOption('tiktok', 'disableStitch', $event.target?.checked === true)">
                      {{ panel.settings?.data?.disableStitch === true
                        ? $t('gainosChannels.publishing.disableStitchClosed')
                        : $t('gainosChannels.publishing.disableStitch') }}
                    </Checkbox>
                    <Checkbox :checked="panel.options.isAiGenerated === true"
                      :disabled="busy || panel.settings?.data?.isAigcField === false"
                      @change="toggleOption('tiktok', 'isAiGenerated', $event.target?.checked === true)">
                      {{ $t('gainosChannels.publishing.aiGenerated') }}
                    </Checkbox>
                  </div>
                  <fieldset class="m-0 grid gap-2 border-0 p-0">
                    <legend class="mb-1 text-xs font-medium channel-muted">{{ $t('gainosChannels.publishing.brandDisclosure') }}</legend>
                    <Checkbox :checked="panel.options.brandOrganic === true" :disabled="busy"
                      @change="toggleOption('tiktok', 'brandOrganic', $event.target?.checked === true)">
                      {{ $t('gainosChannels.publishing.brandOrganic') }}
                    </Checkbox>
                    <Checkbox :checked="panel.options.brandContent === true" :disabled="busy"
                      @change="toggleOption('tiktok', 'brandContent', $event.target?.checked === true)">
                      {{ $t('gainosChannels.publishing.brandContent') }}
                    </Checkbox>
                  </fieldset>
                  <p v-if="panel.videoMaxSeconds !== null" class="m-0 text-xs channel-muted">
                    {{ $t('gainosChannels.publishing.videoMaxDuration', { seconds: formatSeconds(panel.videoMaxSeconds ?? 0) }) }}
                  </p>
                </template>
              </div>

              <p v-if="panel.problem" class="m-0 text-xs text-[var(--gs-danger-fg)]" role="alert">{{ panel.problem }}</p>
              <p v-else-if="panel.requirement" class="m-0 text-xs channel-muted">{{ panel.requirement }}</p>
            </section>
          </div>
          <div><Button type="primary" html-type="submit" :disabled="!canReview">{{ $t('gainosChannels.publishing.review') }}</Button></div>
        </form>
      </section>

      <section class="channel-panel grid min-w-0 content-start gap-3 rounded-xl border p-4 sm:p-5" :aria-label="$t('gainosChannels.history.title')">
        <header class="flex items-center justify-between gap-2">
          <h2 class="m-0 text-base font-semibold">{{ $t('gainosChannels.history.title') }}</h2>
          <Button size="small" :loading="loading" @click="history.load">{{ $t('gainosChannels.refresh') }}</Button>
        </header>
        <Alert v-if="listError" :message="listError" type="error" show-icon />
        <p v-if="!rows.length && !listError" class="m-0 py-3 channel-muted" role="status">
          {{ $t(loading ? 'gainosChannels.loading' : 'gainosChannels.history.empty') }}
        </p>
        <div v-if="rows.length" ref="historyScroller" tabindex="0" class="channel-history-scroll"
          :aria-label="$t('gainosChannels.history.title')">
        <ul class="m-0 grid min-w-0 list-none p-0">
          <li v-for="row in rows" :key="row.taskId" class="channel-history flex min-w-0 items-start justify-between gap-2 py-3"
              :data-task-id="row.taskId" :data-version="row.resourceVersion">
            <div class="min-w-0">
              <button type="button" class="channel-link block max-w-full truncate text-left font-medium" @click="history.showBatch(row.batchId)">
                {{ row.text || contentTypeLabel(row.contentType) }}
              </button>
              <div class="mt-1 break-words text-xs channel-muted">
                {{ accountLabel(row.channelAccountId) }} · {{ platformLabel(row.provider) }}
                · {{ contentTypeLabel(row.contentType) }} · {{ formatDate(row.createdAt) }}
              </div>
              <div
                v-if="row.status === 'succeeded' && row.metricsSummary"
                class="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs tabular-nums channel-muted"
              >
                <template v-if="row.metricsSummary.asOf">
                  <span>{{ $t('gainosChannels.engagement.summaryViews', { n: formatCompactCount(row.metricsSummary.viewsCount) }) }}</span>
                  <span>{{ $t('gainosChannels.engagement.summaryLikes', { n: formatCompactCount(row.metricsSummary.likesCount) }) }}</span>
                  <span>{{ $t('gainosChannels.engagement.summaryComments', { n: formatCompactCount(row.metricsSummary.commentsCount) }) }}</span>
                  <span>{{ $t('gainosChannels.engagement.summaryShares', { n: formatCompactCount(row.metricsSummary.sharesCount) }) }}</span>
                  <Tag v-if="row.metricsSummary.fromSnapshot" class="m-0 text-[11px]">{{ $t('gainosChannels.engagement.snapshotTag') }}</Tag>
                </template>
                <span v-else>{{ $t('gainosChannels.engagement.pendingSync') }}</span>
              </div>
              <p v-if="row.errorCode" class="mt-1 mb-0 break-words text-xs text-[var(--gs-danger-fg)]">
                {{ $t('gainosChannels.history.errorReason', { reason: errorReason(row.errorCode) }) }}
              </p>
              <p v-else-if="row.warning" class="mt-1 mb-0 break-words text-xs channel-muted">
                {{ $t('gainosChannels.history.warning', { warning: row.warning }) }}
              </p>
            </div>
            <div class="flex shrink-0 items-center gap-2">
              <Button
                v-if="row.status === 'succeeded'"
                size="small"
                @click="openEngagement(row)"
              >
                {{ $t('gainosChannels.engagement.openButton') }}
              </Button>
              <Tag class="m-0 shrink-0" :color="stateColor(row.status)">{{ stateLabel(row.status) }}</Tag>
            </div>
          </li>
        </ul>
        </div>
        <nav v-if="page > 1 || nextCursor" class="flex justify-end gap-2" :aria-label="$t('gainosChannels.history.pages')">
          <Button size="small" :disabled="page < 2 || loading" @click="history.move(-1)">{{ $t('gainosChannels.history.previous') }}</Button>
          <Button size="small" :disabled="!nextCursor || loading" @click="history.move(1)">{{ $t('gainosChannels.history.next') }}</Button>
        </nav>
      </section>
    </div>
    <Modal v-if="isAdmin" v-model:open="confirming" :title="$t('gainosChannels.publishing.confirmTitleMixed', { count: intent?.platforms.reduce((count, platform) => count + platform.accountIds.length, 0) ?? 0 })"
      :ok-text="$t('gainosChannels.publishing.publish')"
      :cancel-text="$t('gainosChannels.cancel')" :confirm-loading="busy" :mask-closable="!busy" :closable="!busy"
      :keyboard="!busy" :cancel-button-props="{ disabled: busy }" @ok="confirm">
      <div v-if="intent" class="grid min-w-0 gap-3">
        <Alert v-if="actionError" :message="actionError" type="error" show-icon />
        <section v-for="platform in intent.platforms" :key="platform.provider"
          class="channel-platform grid min-w-0 gap-2 rounded-lg border p-3">
          <h3 class="m-0 break-words text-sm font-semibold">
            {{ platformLabel(platform.provider) }} · {{ platform.accountIds.map(accountLabel).join('、') }}
          </h3>
          <div class="flex flex-wrap items-center gap-1 text-xs">
            <Tag>{{ $t('gainosChannels.publishing.formLabel') }} · {{ platform.formLabel }}</Tag>
          </div>
          <p v-if="platform.text" class="m-0 max-h-40 overflow-y-auto whitespace-pre-wrap break-words text-sm">{{ platform.text }}</p>
          <p v-else class="m-0 text-sm channel-muted">{{ $t('gainosChannels.publishing.noText') }}</p>
          <template v-if="platform.media.length">
            <ol class="m-0 grid list-none gap-1.5 p-0">
              <li v-for="(item, index) in platform.media" :key="item.url" class="flex min-w-0 items-center gap-2">
                <span class="shrink-0 text-xs channel-muted">{{ index + 1 }}</span>
                <img v-if="item.kind === 'image'" :src="item.url" :alt="$t('gainosChannels.publishing.mediaPreview')"
                  class="size-10 shrink-0 rounded-md object-cover" />
                <video v-else :src="item.url + '#t=0.1'" muted playsinline preload="metadata"
                  :aria-label="$t('gainosChannels.publishing.mediaPreview')"
                  class="h-10 w-16 shrink-0 rounded-md bg-black object-contain"></video>
                <span class="min-w-0 break-all text-xs">{{ item.file.name }}
                  <span v-if="item.durationSec !== undefined" class="channel-muted"> · {{ formatSeconds(item.durationSec) }}</span>
                </span>
              </li>
            </ol>
          </template>
          <div class="flex flex-wrap gap-1 text-xs">
            <template v-if="platform.provider === 'tiktok'">
              <Tag v-if="platform.options.privacyLevel">{{ $t('gainosChannels.publishing.visibility') }} · {{ privacyLabel(platform.options.privacyLevel) }}</Tag>
              <Tag v-if="platform.options.disableComment">{{ $t('gainosChannels.publishing.disableComments') }}</Tag>
              <Tag v-if="platform.options.disableDuet">{{ $t('gainosChannels.publishing.disableDuet') }}</Tag>
              <Tag v-if="platform.options.disableStitch">{{ $t('gainosChannels.publishing.disableStitch') }}</Tag>
              <Tag v-if="platform.options.isAiGenerated">{{ $t('gainosChannels.publishing.aiGenerated') }}</Tag>
              <Tag v-if="platform.options.brandOrganic">{{ $t('gainosChannels.publishing.brandOrganic') }}</Tag>
              <Tag v-if="platform.options.brandContent">{{ $t('gainosChannels.publishing.brandContent') }}</Tag>
            </template>
            <template v-else-if="platform.provider === 'instagram'">
              <Tag v-if="platform.options.shareToFeed">{{ $t('gainosChannels.publishing.shareToFeed') }}</Tag>
              <Tag v-if="platform.options.isAiGenerated">{{ $t('gainosChannels.publishing.aiGenerated') }}</Tag>
            </template>
          </div>
        </section>
      </div>
    </Modal>
    <Modal :open="!!batchId" :title="$t('gainosChannels.history.details')" :footer="null" @cancel="history.showBatch(null)">
      <Alert v-if="detailError" class="mb-3" :message="detailError" type="warning" show-icon />
      <p v-if="!batch && !detailError" role="status" class="channel-muted">{{ $t('gainosChannels.loading') }}</p>
      <div v-if="batch" :data-batch-version="batch.resourceVersion" class="grid min-w-0 gap-3">
        <div class="flex flex-wrap items-center gap-2">
          <Tag :color="stateColor(batch.status)">{{ stateLabel(batch.status) }}</Tag>
          <span v-if="batch.summary.result_unknown" class="text-sm channel-muted">
            {{ $t('gainosChannels.history.unknownCount', { count: batch.summary.result_unknown }) }}
          </span>
        </div>
        <ul class="m-0 grid list-none p-0">
          <li v-for="task in batch.tasks" :key="task.taskId" class="channel-history flex flex-wrap items-center gap-2 py-3"
            :data-task-id="task.taskId" :data-version="task.resourceVersion">
            <span class="min-w-0 flex-1 break-words">
              {{ accountLabel(task.channelAccountId) }} · {{ platformLabel(task.provider) }}
              · {{ contentTypeLabel(task.contentType) }}
              <span v-if="task.errorCode" class="block text-xs text-[var(--gs-danger-fg)]">
                {{ $t('gainosChannels.history.errorReason', { reason: errorReason(task.errorCode) }) }}
              </span>
              <span v-else-if="task.warning" class="block text-xs channel-muted">
                {{ $t('gainosChannels.history.warning', { warning: task.warning }) }}
              </span>
            </span>
            <Tag :color="stateColor(task.status)">{{ stateLabel(task.status) }}</Tag>
            <Button v-if="isAdmin && task.status === 'result_unknown'" size="small" :loading="actingOn === task.taskId"
              :disabled="!!actingOn" @click="history.reconcile(task.taskId)">
              {{ $t('gainosChannels.history.checkResult') }}
            </Button>
            <Button v-if="task.status === 'succeeded'" size="small" @click="openEngagement(task)">
              {{ $t('gainosChannels.engagement.openButton') }}
            </Button>
            <a v-if="task.resultUrl" class="channel-link" :href="task.resultUrl" target="_blank" rel="noopener noreferrer">
              {{ $t('gainosChannels.history.viewPost') }}
            </a>
          </li>
        </ul>
      </div>
    </Modal>
    <Modal
      :open="Boolean(igCropSession)"
      :title="$t('gainosChannels.publishing.igCropTitle')"
      :ok-text="$t('gainosChannels.publishing.igCropConfirm')"
      :cancel-text="$t('gainosChannels.cancel')"
      :ok-button-props="{ disabled: !igCropSession?.rendered || igCropSession?.rendering, 'data-gs': 'ig-crop-confirm' } as Record<string, unknown>"
      width="640px"
      @ok="confirmIgCropCopy"
      @cancel="disposeIgCropSession"
    >
      <div v-if="igCropSession" class="grid gap-3" data-gs="ig-crop-preview-modal">
        <Alert
          type="info"
          show-icon
          :message="$t('gainosChannels.publishing.igCropExplain', {
            width: igCropSession.assessment.width,
            height: igCropSession.assessment.height,
          })"
        />
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium channel-muted">{{ $t('gainosChannels.publishing.igCropRatioLabel') }}</span>
          <Button
            v-for="preset in INSTAGRAM_CROP_PRESETS"
            :key="preset.key"
            size="small"
            :type="igCropSession.preset === preset.key ? 'primary' : 'default'"
            :data-gs="'ig-crop-preset-' + preset.key"
            @click="regenerateIgCropPreview(preset.key, igCropSession.anchor)"
          >
            {{ preset.ratioLabel }}
          </Button>
        </div>
        <div class="flex flex-wrap items-center gap-2">
          <span class="text-xs font-medium channel-muted">{{ $t('gainosChannels.publishing.igCropAnchorLabel') }}</span>
          <Button
            v-for="anchor in (['top', 'center', 'bottom'] as const)"
            :key="anchor"
            size="small"
            :type="igCropSession.anchor === anchor ? 'primary' : 'default'"
            :data-gs="'ig-crop-anchor-' + anchor"
            @click="regenerateIgCropPreview(igCropSession.preset, anchor)"
          >
            {{ $t('gainosChannels.publishing.igCropAnchor.' + anchor) }}
          </Button>
        </div>
        <Alert v-if="igCropSession.error" type="error" show-icon :message="igCropSession.error" />
        <div class="grid grid-cols-2 gap-3">
          <div class="grid gap-1.5 rounded-lg border border-[var(--gs-border)] p-2">
            <span class="text-xs font-medium channel-muted">
              {{ $t('gainosChannels.publishing.igCropOriginal') }}
              · {{ igCropSession.assessment.width }}×{{ igCropSession.assessment.height }}
              · {{ byteLabel(igCropSession.originalFile.size) }}
            </span>
            <img :src="igCropSession.originalUrl" :alt="$t('gainosChannels.publishing.igCropOriginal')"
              class="max-h-56 w-full rounded object-contain bg-black/5" />
          </div>
          <div class="grid gap-1.5 rounded-lg border border-[var(--gs-border)] p-2">
            <span class="text-xs font-medium text-[var(--gs-fg)]" data-gs="ig-crop-output-meta">
              {{ $t('gainosChannels.publishing.igCropCompliantCopy') }}
              <template v-if="igCropSession.rendered">
                · {{ igCropSession.rendered.width }}×{{ igCropSession.rendered.height }}
                · {{ byteLabel(igCropSession.rendered.sizeBytes) }}
              </template>
            </span>
            <img v-if="igCropSession.rendered" :src="igCropSession.rendered.previewUrl"
              :alt="$t('gainosChannels.publishing.igCropCompliantCopy')"
              data-gs="ig-crop-preview-img"
              class="max-h-56 w-full rounded object-contain bg-black/5" />
            <p v-else class="m-0 py-10 text-center text-xs channel-muted">{{ $t('gainosChannels.loading') }}</p>
          </div>
        </div>
      </div>
    </Modal>
    <PostEngagementDrawer
      v-model:open="engagementOpen"
      :task="engagementTask"
      :account-name="engagementTask ? accountLabel(engagementTask.channelAccountId) : ''"
      :is-admin="isAdmin"
      :refresh-signal="engagementRefreshSignal"
      @updated="handleEngagementUpdated"
    />
  </main>
</template>

<style scoped>
.channel-page, .channel-title { color: var(--gs-fg); }
.channel-panel { border-color: var(--gs-border); background: var(--gs-surface); box-shadow: var(--gs-shadow-xs); }
.channel-field { width: 100%; border: 1px solid var(--gs-border); border-radius: 8px; padding: 8px 10px; background: var(--gs-surface); color: var(--gs-fg); }
.channel-field:focus-visible, .channel-link:focus-visible { outline: 2px solid var(--gs-accent); outline-offset: 3px; }
.channel-link { color: var(--gs-accent); text-decoration: underline; text-underline-offset: 2px; }
.channel-muted { color: var(--gs-fg-2); }
.channel-target { border-color: var(--gs-border); }
.channel-target:focus-within { outline: 2px solid var(--gs-accent); outline-offset: 3px; }
.channel-form { border-color: var(--gs-border); }
.channel-form:focus-within { outline: 2px solid var(--gs-accent); outline-offset: 2px; }
.channel-history { border-top: 1px solid var(--gs-border); }
.channel-platform { border-color: var(--gs-border); }
.channel-history-scroll { height: min(18rem, 50vh); overflow-y: auto; scrollbar-gutter: stable; padding-right: 0.5rem; }
.channel-history-scroll:focus-visible { outline: 2px solid var(--gs-accent); outline-offset: 2px; }
.channel-field::file-selector-button { margin-right: 8px; border: 0; border-radius: 4px; background: var(--gs-surface-2); color: var(--gs-fg); padding: 4px 8px; }
</style>
