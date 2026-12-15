<script lang="ts" setup>
import type {
  ChannelAccount,
  PlatformCapability,
  PlatformPublishForm,
  PublishContentType,
  PublishMediaKind,
  PublishOptionsMap,
  PublishOptionValue,
  TikTokAccountSettings,
} from '#/api/channels';
import type { PanelView, PublishingProvider, SelectedMedia, TikTokSettingsState } from './publish-shared';

import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { Alert, Button, Modal } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { preferences } from '@vben/preferences';

import {
  channelError,
  channelErrorCode,
  channelsApi,
} from '#/api/channels';
import { useReviewedComposer } from '#/api/reviewed-drafts';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import GsPage from '#/components/gainos/ui/gs-page.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { useChannelCapabilities } from '#/composables/use-channel-capabilities';
import { useChannelRefresh } from '#/composables/use-channel-refresh';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import ReviewedDraftPicker from '#/views/outreach/reviewed-draft-picker.vue';
import ChannelPlatformIcon from '#/views/settings/channel-platform-icon.vue';

import ChannelAccountPicker from './channel-account-picker.vue';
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
import PlatformPostPreview from './platform-post-preview.vue';
import PlatformSettingsPanel from './platform-settings-panel.vue';
import {
  consumePublishPrefill,
  platformLabel,
  summarizePlatformOptions,
  tiktokPrivacyLabel,
} from './publish-shared';

defineOptions({ name: 'ChannelPublishing' });

const route = useRoute();
const router = useRouter();
const { ensureLoaded, isAdmin } = useWorkspaceAccess();
const { capabilities, maxTargetsOf, providers, publishing, refresh: refreshCapabilities } = useChannelCapabilities();

interface PlatformIntent {
  accountIds: string[];
  contentType: PublishContentType;
  formLabel: string;
  media: SelectedMedia[];
  options: PublishOptionsMap;
  provider: PublishingProvider;
  text: string;
}

interface Intent {
  commonText: string;
  evidenceDraftId?: string;
  key: string;
  platforms: PlatformIntent[];
  /** 按文件对象去重的上传缓存，共用素材只上传一次并在重试时复用。 */
  uploads: Map<File, { id: string; verified: boolean }>;
}

interface LocalError extends Error {
  local?: boolean;
}

interface IgCropSession {
  anchor: InstagramCropAnchor;
  assessment: InstagramAssessment;
  error: string;
  img: HTMLImageElement;
  originalFile: File;
  originalUrl: string;
  preset: InstagramCropPresetKey;
  rendered: null | RenderedInstagramCopy;
  rendering: boolean;
}

const accounts = shallowRef<ChannelAccount[]>([]);
const selected = ref<string[]>([]);
const text = ref('');
const activeProvider = ref<null | PublishingProvider>(null);
const selectedForms = ref<Partial<Record<PublishingProvider, string>>>({});
const pinnedForms = ref<Partial<Record<PublishingProvider, boolean>>>({});
const sharedMedia = shallowRef<SelectedMedia[]>([]);
const sharedMediaError = ref('');
const sharedProbing = ref(false);
const mediaOverrides = shallowRef<Partial<Record<PublishingProvider, SelectedMedia[]>>>({});
const mediaErrors = ref<Partial<Record<PublishingProvider, string>>>({});
const probing = ref<Partial<Record<PublishingProvider, boolean>>>({});
const customText = ref<Partial<Record<PublishingProvider, string>>>({});
const providerOptions = ref<Partial<Record<PublishingProvider, PublishOptionsMap>>>({});
const tiktokState = shallowRef<null | TikTokSettingsState>(null);
const actionError = ref('');
const notice = ref('');
const ready = ref(false);
const busy = ref(false);
const confirming = ref(false);
const draggingShared = ref(false);
const sharedImageInputRef = ref<HTMLInputElement | null>(null);
const sharedVideoInputRef = ref<HTMLInputElement | null>(null);
const intent = shallowRef<Intent | null>(null);
interface IgComplianceState {
  error?: string;
  file: File;
  status: 'checking' | 'compliant' | 'error' | 'needs_crop';
}

const igCropSession = ref<IgCropSession | null>(null);
const igCompliance = shallowRef<null | IgComplianceState>(null);

let accountRequest = 0;
let tiktokRequest = 0;
let sharedProbeToken = 0;
let igCropRenderSeq = 0;
let igProbeSeq = 0;
let justPublished = false;
const probeTokens: Partial<Record<PublishingProvider, number>> = {};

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
const defaultTikTokOptions: PublishOptionsMap = {
  brandContent: false,
  brandOrganic: false,
  disableComment: false,
  disableDuet: false,
  disableStitch: false,
  isAiGenerated: false,
  privacyLevel: '',
};
const defaultInstagramOptions: PublishOptionsMap = { isAiGenerated: false, shareToFeed: true };
const defaultFacebookOptions: PublishOptionsMap = {
  feedTargetCountries: [],
  sponsorId: '',
  targetCountries: [],
};
const defaultXOptions: PublishOptionsMap = {
  isAiGenerated: false,
  paidPartnership: false,
  replySettings: 'everyone',
};
const defaultMaxText = 63_206;
const defaultMaxImageBytes = 10_000_000;
const defaultMaxVideoBytes = 100_000_000;
const defaultMinVideoSeconds = 3;
const defaultMaxVideoSeconds = 120;
const selectionLimit = 20;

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

function normalizeHost(raw: string): null | string {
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

function xOfficialLinkHintFor(capability: PlatformCapability): string {
  if ((capability.limits?.maxOfficialWebsiteLinks ?? 0) < 1) return '';
  const hosts = capability.limits?.allowedOfficialWebsiteHosts ?? [];
  if (hosts.length > 0) {
    return $t('gainosChannels.publishing.xOfficialLinkHintWithHosts', { hosts: hosts.join(', ') });
  }
  return $t('gainosChannels.publishing.xOfficialLinkHint');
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

function publishingProvider(provider: string): provider is PublishingProvider {
  return (publishingProviders as readonly string[]).includes(provider);
}

function byteLabel(bytes: number) {
  return bytes >= 1_000_000 ? `${Number((bytes / 1_000_000).toFixed(1))} MB` : `${Math.ceil(bytes / 1_000)} KB`;
}

function mimeLabel(mime: string) {
  switch (mime) {
    case 'image/jpeg': {
      return 'JPEG';
    }
    case 'image/png': {
      return 'PNG';
    }
    case 'image/webp': {
      return 'WebP';
    }
    case 'video/mp4': {
      return 'MP4';
    }
    default: {
      return mime;
    }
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

function hasNonDefaultOptions(): boolean {
  for (const provider of Object.keys(providerOptions.value) as PublishingProvider[]) {
    const current = providerOptions.value[provider];
    if (!current) continue;
    const defaults = defaultOptions(provider);
    if (JSON.stringify(current) !== JSON.stringify(defaults)) return true;
  }
  return false;
}

const isDirty = computed(() =>
  content.value.length > 0
  || sharedMedia.value.length > 0
  || Object.keys(mediaOverrides.value).length > 0
  || Object.keys(customText.value).length > 0
  || Object.keys(pinnedForms.value).length > 0
  || hasNonDefaultOptions(),
);

function hasCustomText(provider: PublishingProvider) {
  return Object.prototype.hasOwnProperty.call(customText.value, provider);
}

function hasCustomMedia(provider: PublishingProvider) {
  return Object.prototype.hasOwnProperty.call(mediaOverrides.value, provider);
}

function textSizeOf(provider: PublishingProvider, value: string) {
  return provider === 'tiktok' ? value.length : [...value].length;
}

function defaultOptions(provider: PublishingProvider): PublishOptionsMap {
  if (provider === 'tiktok') return { ...defaultTikTokOptions };
  if (provider === 'instagram') return { ...defaultInstagramOptions };
  if (provider === 'facebook') return { ...defaultFacebookOptions };
  return { ...defaultXOptions };
}

function optionsFor(provider: PublishingProvider): PublishOptionsMap {
  return { ...defaultOptions(provider), ...(providerOptions.value[provider] ?? {}) };
}

function setOption(provider: PublishingProvider, key: string, value: PublishOptionValue) {
  providerOptions.value = {
    ...providerOptions.value,
    [provider]: { ...optionsFor(provider), [key]: value },
  };
}

function legacyForms(capability: PlatformCapability): PlatformPublishForm[] {
  const limits = capability.limits ?? {};
  const contentTypes = Array.isArray(capability.contentTypes) ? capability.contentTypes : [];
  const maxText = limits.maxTextCodePoints ?? defaultMaxText;
  const forms: PlatformPublishForm[] = [];
  for (const contentType of ['text', 'photos', 'video'] as PublishContentType[]) {
    if (!contentTypes.includes(contentType)) continue;
    const hasMedia = contentType !== 'text';
    forms.push({
      contentType,
      enabled: true,
      form: `${capability.provider}_${contentType}`,
      maxMedia: hasMedia ? (contentType === 'photos' ? limits.maxImages ?? 1 : 1) : 0,
      maxMediaBytes: contentType === 'video'
        ? limits.maxVideoBytes ?? defaultMaxVideoBytes
        : limits.maxImageBytes ?? defaultMaxImageBytes,
      maxTextCodePoints: maxText,
      maxVideoDurationSec: contentType === 'video' ? limits.maxVideoDurationSec ?? defaultMaxVideoSeconds : undefined,
      mediaMimeTypes: contentType === 'video'
        ? limits.videoMimeTypes ?? fallbackVideoMimes
        : contentType === 'photos' ? limits.imageMimeTypes ?? fallbackImageMimes : [],
      mediaRequired: hasMedia,
      minVideoDurationSec: contentType === 'video' ? limits.minVideoDurationSec ?? defaultMinVideoSeconds : undefined,
      textRequired: contentType === 'text',
    });
  }
  return forms;
}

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
  // 若公共素材已上传图片或视频，优先匹配对应形态，减少手动切换。
  if (sharedMedia.value.length > 0 && !pinnedForms.value[provider]) {
    const sharedKind = sharedMedia.value[0]!.kind;
    const matched = forms.find((f) => f.contentType === (sharedKind === 'video' ? 'video' : 'photos'));
    if (matched) return matched;
  }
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

function formLabel(provider: PublishingProvider, form: null | PlatformPublishForm) {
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

/** R1 + D1：成员与管理员、图片与视频形态均读取 TikTok 账号发布设置。 */
async function loadTikTokSettings(accountId: string, force = false) {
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

const tiktokSelectedAccount = computed(() =>
  selectedAccounts.value.find((account) => account.provider === 'tiktok') ?? null,
);

watch(tiktokSelectedAccount, (account) => {
  if (!account) {
    tiktokState.value = null;
    tiktokRequest += 1;
    return;
  }
  if (tiktokState.value?.accountId !== account.id) void loadTikTokSettings(account.id);
}, { immediate: true });

function refreshTikTokSettings() {
  const accountId = tiktokSelectedAccount.value?.id ?? tiktokState.value?.accountId;
  if (accountId) void loadTikTokSettings(accountId, true);
}

/** 根据形态解析该平台实际生效的素材列表（优先单独覆盖，其次继承兼容的公共素材）。 */
function resolvedMediaFor(provider: PublishingProvider, form: PlatformPublishForm): SelectedMedia[] {
  if (hasCustomMedia(provider)) {
    return mediaOverrides.value[provider] ?? [];
  }
  if (form.contentType === 'text') return [];
  const expectedKind: PublishMediaKind = form.contentType === 'video' ? 'video' : 'image';
  const compatible = sharedMedia.value.filter((item) => item.kind === expectedKind);
  if (!compatible.length) return [];
  const maxMedia = Math.max(0, Number.isSafeInteger(form.maxMedia) ? form.maxMedia : 1);
  return compatible.slice(0, maxMedia);
}

function buildOptions(
  capability: PlatformCapability,
  provider: PublishingProvider,
  form: PlatformPublishForm,
  publishText: string,
  custom: boolean,
): PublishOptionsMap {
  const options: PublishOptionsMap = {};
  if (isExplicitForm(capability)) options.form = form.form;
  if (custom) {
    if (provider === 'tiktok' || provider === 'instagram') options.caption = publishText;
    else options.text = publishText;
  }

  if (provider === 'tiktok') {
    const values = optionsFor('tiktok');
    const settings = tiktokState.value?.mode === 'ready' ? tiktokState.value.data : null;
    const privacyLevel = typeof values.privacyLevel === 'string' ? values.privacyLevel : '';
    if (privacyLevel) options.privacyLevel = privacyLevel;
    options.disableComment = settings?.disableComment === true || values.disableComment === true;
    // D3：仅视频形态传合拍与拼接开关
    if (form.contentType === 'video') {
      options.disableDuet = settings?.disableDuet === true || values.disableDuet === true;
      options.disableStitch = settings?.disableStitch === true || values.disableStitch === true;
    }
    // D2：图片与视频均支持商业内容披露
    options.brandContent = values.brandContent === true;
    options.brandOrganic = values.brandOrganic === true;
    if (settings?.isAigcField !== false) options.isAiGenerated = values.isAiGenerated === true;
  } else if (provider === 'instagram') {
    const values = optionsFor('instagram');
    options.isAiGenerated = values.isAiGenerated === true;
    if (form.contentType === 'video') options.shareToFeed = values.shareToFeed !== false;
  } else if (provider === 'facebook') {
    const values = optionsFor('facebook');
    if (Array.isArray(values.targetCountries) && values.targetCountries.length > 0) {
      options.targetCountries = [...values.targetCountries];
    }
    if (Array.isArray(values.feedTargetCountries) && values.feedTargetCountries.length > 0) {
      options.feedTargetCountries = [...values.feedTargetCountries];
    }
    if (typeof values.sponsorId === 'string' && values.sponsorId.trim()) {
      options.sponsorId = values.sponsorId.trim();
    }
  } else if (provider === 'x') {
    const values = optionsFor('x');
    if (typeof values.replySettings === 'string' && values.replySettings && values.replySettings !== 'everyone') {
      options.replySettings = values.replySettings;
    }
    if (form.contentType !== 'text' && values.isAiGenerated === true) {
      options.isAiGenerated = true;
    }
    if (values.paidPartnership === true) {
      options.paidPartnership = true;
    }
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
    const customMediaFlag = hasCustomMedia(provider);
    const publishText = custom
      ? (customText.value[provider] ?? '').normalize('NFC').trim()
      : content.value;
    const textSize = textSizeOf(provider, publishText);
    const formMaxText = draftForm?.maxTextCodePoints ?? capability.limits?.maxTextCodePoints ?? defaultMaxText;
    const maxText = Number.isSafeInteger(formMaxText) && formMaxText > 0 ? formMaxText : defaultMaxText;

    if (!draftForm) {
      result.push({
        accountIds,
        capability,
        contentType: 'text',
        currentForm: null,
        customMedia: customMediaFlag,
        customText: custom,
        forms,
        maxText,
        media: [],
        mediaError: mediaErrors.value[provider] ?? '',
        options: {},
        privacyChoices: [],
        probing: probing.value[provider] === true || sharedProbing.value,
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

    const mediaList = resolvedMediaFor(provider, draftForm);
    const videoMax = draftForm.contentType === 'video'
      ? effectiveVideoMaxSeconds(provider, draftForm, capability)
      : null;
    const options = buildOptions(capability, provider, draftForm, publishText, custom);
    const settings = provider === 'tiktok' ? tiktokState.value : null;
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

    if (!problem && provider === 'facebook') {
      const sponsor = typeof options.sponsorId === 'string' ? options.sponsorId : '';
      const targets = Array.isArray(options.targetCountries) ? options.targetCountries : [];
      const feedTargets = Array.isArray(options.feedTargetCountries) ? options.feedTargetCountries : [];
      if (sponsor && !/^\d{1,32}$/.test(sponsor)) {
        problem = $t(prefix + 'fbSponsorIdInvalid');
      } else if (targets.length > 25 || feedTargets.length > 25) {
        problem = $t(prefix + 'fbCountriesLimitExceeded');
      }
    }

    if (!problem) {
      const mediaProblem = firstMediaProblem(capability, draftForm, mediaList, videoMax ?? defaultMaxVideoSeconds);
      if (mediaProblem) {
        if (mediaList.length) problem = mediaProblem;
        else requirement = mediaProblem;
      }
    }

    // B4：Instagram 静态图必须经过合规校验或裁剪确认后才允许提交（取消裁剪后继续阻止 IG 提交）
    if (!problem && provider === 'instagram' && draftForm.contentType === 'photos' && mediaList.length > 0) {
      const firstImg = mediaList[0]!;
      if (!firstImg.igCropped) {
        const comp = igCompliance.value;
        if (!comp || comp.file !== firstImg.file || comp.status === 'checking') {
          requirement = $t(prefix + 'igChecking');
        } else if (comp.status === 'needs_crop') {
          problem = $t(prefix + 'igCropRequired');
        } else if (comp.status === 'error') {
          problem = comp.error || $t(prefix + 'igCropLoadFailed');
        }
      }
    }

    // D1 + D2：TikTok 图片与视频均必须显式选择可见范围，且拦截 brandContent + SELF_ONLY
    if (!problem && provider === 'tiktok') {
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
      customMedia: customMediaFlag,
      customText: custom,
      forms,
      maxText,
      media: mediaList,
      mediaError: mediaErrors.value[provider] ?? '',
      options,
      privacyChoices,
      probing: probing.value[provider] === true || sharedProbing.value,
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
const activePanel = computed(() => {
  if (!panels.value.length) return null;
  return panels.value.find((p) => p.provider === activeProvider.value) ?? panels.value[0]!;
});

watch(panels, (list) => {
  if (!list.length) {
    activeProvider.value = null;
    return;
  }
  if (!activeProvider.value || !list.some((p) => p.provider === activeProvider.value)) {
    activeProvider.value = list[0]!.provider;
  }
}, { immediate: true });

const reviewed = useReviewedComposer('social', text, () => JSON.stringify(selected.value));
watch(customText, () => reviewed.invalidate(), { deep: true, flush: 'sync' });
watch([reviewed.identity, reviewed.evidenceDraftId, () => JSON.stringify(selected.value)], () => {
  intent.value = null;
  confirming.value = false;
}, { flush: 'sync' });

// R1：不再以 isAdmin 拦截发帖按钮，成员与管理员均可直接核对并发布。
const canReview = computed(() => !reviewed.edited.value && publishing.value && selectedAccounts.value.length > 0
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

function toggleAccount(accountId: string) {
  if (busy.value) return;
  if (selected.value.includes(accountId)) {
    selected.value = selected.value.filter((id) => id !== accountId);
    return;
  }
  const account = accountById(accountId);
  if (!account || targetDisabled(account)) return;
  selected.value = [...selected.value, accountId];
  if (publishingProvider(account.provider)) {
    activeProvider.value = account.provider;
  }
}

function selectAllAvailable() {
  if (busy.value) return;
  const next: string[] = [];
  const byProvider = new Map<string, number>();
  for (const acc of connected.value) {
    if (next.length >= selectionLimit) break;
    const count = byProvider.get(acc.provider) ?? 0;
    if (count >= maxTargetsOf(acc.provider)) continue;
    next.push(acc.id);
    byProvider.set(acc.provider, count + 1);
  }
  selected.value = next;
}

function clearSelection() {
  if (busy.value) return;
  selected.value = [];
}

function skipPlatform(provider: PublishingProvider) {
  if (busy.value) return;
  const toRemove = new Set(connected.value.filter((a) => a.provider === provider).map((a) => a.id));
  selected.value = selected.value.filter((id) => !toRemove.has(id));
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
  await Promise.all([refreshCapabilities(true), refreshAccounts()]);
  ready.value = true;
}

useChannelRefresh(refresh, (event) => {
  if (event.resourceType === 'channel_account') {
    const known = accounts.value.find(({ id }) => id === event.resourceId);
    if (!known || known.resourceVersion < event.version) void refreshAccounts();
  }
});

// —— 共用素材与分平台素材管理 ——

function setMediaOverride(provider: PublishingProvider, next: SelectedMedia[]) {
  mediaOverrides.value = { ...mediaOverrides.value, [provider]: next };
}

function clearMediaOverride(provider: PublishingProvider) {
  probeTokens[provider] = (probeTokens[provider] ?? 0) + 1;
  for (const item of mediaOverrides.value[provider] ?? []) URL.revokeObjectURL(item.url);
  const next = { ...mediaOverrides.value };
  delete next[provider];
  mediaOverrides.value = next;
  probing.value = { ...probing.value, [provider]: false };
}

function clearSharedMedia() {
  sharedProbeToken += 1;
  for (const item of sharedMedia.value) URL.revokeObjectURL(item.url);
  sharedMedia.value = [];
  sharedMediaError.value = '';
  sharedProbing.value = false;
}

function clearAllMedia() {
  clearSharedMedia();
  for (const provider of Object.keys(mediaOverrides.value) as PublishingProvider[]) {
    clearMediaOverride(provider);
  }
  mediaErrors.value = {};
  probing.value = {};
}

function setMediaError(provider: PublishingProvider, message: string) {
  mediaErrors.value = { ...mediaErrors.value, [provider]: message };
}

function clearMediaError(provider: PublishingProvider) {
  if (mediaErrors.value[provider]) setMediaError(provider, '');
}

function selectForm(provider: PublishingProvider, formKey: string) {
  if (busy.value) return;
  if ((selectedForms.value[provider] ?? '') === formKey) return;
  selectedForms.value = { ...selectedForms.value, [provider]: formKey };
  pinnedForms.value = { ...pinnedForms.value, [provider]: true };
  // 切换形态保留共用素材，只清掉不兼容的该平台单独覆盖与错误
  clearMediaOverride(provider);
  clearMediaError(provider);
}

function toggleCustomText(provider: PublishingProvider, checked: boolean) {
  const next = { ...customText.value };
  if (checked === true) next[provider] = content.value;
  else delete next[provider];
  customText.value = next;
}

function inputCustomText(provider: PublishingProvider, value: string) {
  customText.value = { ...customText.value, [provider]: value };
}

function acceptFor(panel: PanelView) {
  const form = panel.currentForm;
  if (!form) return '';
  if (form.contentType === 'video') return allowedMimes(form, 'video').join(',');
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
  return form.contentType === 'photos' ? form.maxMedia > 1 : form.contentType === 'text' && (form.maxMedia ?? 0) > 1;
}

async function handleSharedFiles(files: File[]) {
  if (!files.length || busy.value) return;
  sharedMediaError.value = '';
  const first = files[0]!;
  if (first.type.startsWith('video/')) {
    if (first.size < 1) {
      sharedMediaError.value = $t('gainosChannels.publishing.mediaEmpty');
      return;
    }
    if (!fallbackVideoMimes.includes(first.type)) {
      sharedMediaError.value = $t('gainosChannels.publishing.mediaTypeUnsupportedMimes', { formats: 'MP4' });
      return;
    }
    clearSharedMedia();
    const item: SelectedMedia = { file: first, kind: 'video', url: URL.createObjectURL(first) };
    const token = ++sharedProbeToken;
    sharedMedia.value = [item];
    sharedProbing.value = true;
    try {
      const info = await probeVideo(first);
      if (token !== sharedProbeToken) return;
      sharedMedia.value = [{ ...item, ...info }];
      // 若用户未手动固定形态，同步让支持视频的已选平台切换到视频形态
      autoAlignFormsForSharedMedia('video');
    } catch {
      if (token !== sharedProbeToken) return;
      clearSharedMedia();
      sharedMediaError.value = $t('gainosChannels.publishing.videoProbeFailed');
    } finally {
      if (token === sharedProbeToken) sharedProbing.value = false;
    }
    return;
  }

  // 图片共用素材（最多 4 张，与之前选过的视频互斥）
  const existing = sharedMedia.value.every((m) => m.kind === 'image') ? [...sharedMedia.value] : [];
  if (sharedMedia.value.some((m) => m.kind === 'video')) clearSharedMedia();
  const maxSharedImages = 4;
  const remaining = maxSharedImages - existing.length;
  if (remaining <= 0) {
    sharedMediaError.value = $t('gainosChannels.publishing.imageLimitExceeded', { count: files.length, max: maxSharedImages });
    return;
  }
  const accepted: SelectedMedia[] = [];
  for (const file of files) {
    if (accepted.length >= remaining) break;
    if (file.size < 1) {
      sharedMediaError.value = $t('gainosChannels.publishing.mediaEmpty');
      continue;
    }
    if (!fallbackImageMimes.includes(file.type)) {
      sharedMediaError.value = $t('gainosChannels.publishing.mediaTypeUnsupportedMimes', { formats: 'JPEG, PNG, WebP' });
      continue;
    }
    if (file.size > defaultMaxImageBytes) {
      sharedMediaError.value = $t('gainosChannels.publishing.mediaSizeUnsupported', { max: byteLabel(defaultMaxImageBytes) });
      continue;
    }
    accepted.push({ file, kind: 'image', url: URL.createObjectURL(file) });
  }
  if (accepted.length) {
    sharedMedia.value = [...existing, ...accepted];
    autoAlignFormsForSharedMedia('image');
  }
}

function autoAlignFormsForSharedMedia(kind: PublishMediaKind) {
  const targetContentType: PublishContentType = kind === 'video' ? 'video' : 'photos';
  const next = { ...selectedForms.value };
  for (const provider of publishingProviders) {
    if (pinnedForms.value[provider]) continue;
    const cap = capabilityOf(provider);
    if (!cap) continue;
    const matched = enabledForms(cap).find((f) => f.contentType === targetContentType);
    if (matched) next[provider] = matched.form;
  }
  selectedForms.value = next;
}

function onSharedFileInput(event: Event) {
  const input = event.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = '';
  void handleSharedFiles(files);
}

function onSharedDrop(event: DragEvent) {
  draggingShared.value = false;
  const files = [...(event.dataTransfer?.files ?? [])];
  void handleSharedFiles(files);
}

function removeSharedMediaAt(index: number) {
  const list = [...sharedMedia.value];
  const [removed] = list.splice(index, 1);
  if (removed) URL.revokeObjectURL(removed.url);
  sharedMedia.value = list;
  sharedMediaError.value = '';
}

function choosePlatformMedia(panel: PanelView, event: Event) {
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
  const maxMedia = Math.max(0, Number.isSafeInteger(form.maxMedia) ? form.maxMedia : 0);
  if (!maxMedia) {
    setMediaError(provider, $t('gainosChannels.publishing.mediaNotAllowed'));
    return;
  }
  if (provider === 'instagram' && files[0]) {
    void inspectInstagramImage(files[0], false);
    return;
  }
  const current = hasCustomMedia(provider) ? [...(mediaOverrides.value[provider] ?? [])] : [];
  const remaining = maxMedia - current.length;
  if (remaining <= 0) {
    setMediaError(provider, $t('gainosChannels.publishing.imageLimitExceeded', { count: files.length, max: maxMedia }));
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
    setMediaOverride(provider, [...current, ...accepted]);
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

/** 取消裁剪弹窗时恢复当前实际生效图片的合规状态，防止单独选图 B 取消后卡在「正在校验」。 */
function cancelIgCropSession() {
  disposeIgCropSession();
  const active = activeInstagramImage.value;
  if (!active) {
    igCompliance.value = null;
    probing.value = { ...probing.value, instagram: false };
    return;
  }
  if (active.igCropped) {
    igCompliance.value = { file: active.file, status: 'compliant' };
    return;
  }
  if (igCompliance.value?.file !== active.file) {
    void inspectInstagramImage(active.file, !hasCustomMedia('instagram'), false);
  }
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

const hasInstagramSelected = computed(() =>
  selectedAccounts.value.some((a) => a.provider === 'instagram'),
);

watch(hasInstagramSelected, (selectedIg) => {
  if (selectedIg) return;
  igProbeSeq += 1;
  igCompliance.value = null;
  probing.value = { ...probing.value, instagram: false };
  disposeIgCropSession();
});

async function inspectInstagramImage(file: File, fromShared: boolean, autoOpenCrop = true) {
  const seq = ++igProbeSeq;
  if (file.size < 1) {
    igCompliance.value = { error: $t('gainosChannels.publishing.mediaEmpty'), file, status: 'error' };
    setMediaError('instagram', $t('gainosChannels.publishing.mediaEmpty'));
    return;
  }
  clearMediaError('instagram');
  igCompliance.value = { file, status: 'checking' };
  probing.value = { ...probing.value, instagram: true };
  try {
    const probed = await probeImageFile(file);
    if (seq !== igProbeSeq || !hasInstagramSelected.value) {
      URL.revokeObjectURL(probed.objectUrl);
      return;
    }
    const assessment = assessInstagramImage(file.type, file.size, probed.width, probed.height);
    if (assessment.compliant) {
      igCompliance.value = { file, status: 'compliant' };
      if (fromShared) {
        URL.revokeObjectURL(probed.objectUrl);
      } else {
        clearMediaOverride('instagram');
        setMediaOverride('instagram', [{
          file,
          height: probed.height,
          kind: 'image',
          url: probed.objectUrl,
          width: probed.width,
        }]);
      }
      return;
    }
    igCompliance.value = { file, status: 'needs_crop' };
    if (!autoOpenCrop) {
      URL.revokeObjectURL(probed.objectUrl);
      return;
    }
    // 不合规时弹出预览确认，只为 Instagram 生成合规裁剪副本，绝不静默改动共用原图
    disposeIgCropSession();
    const initialPreset = pickRecommendedPreset(probed.width, probed.height);
    igCropSession.value = {
      anchor: 'center',
      assessment,
      error: '',
      img: probed.img,
      originalFile: file,
      originalUrl: probed.objectUrl,
      preset: initialPreset,
      rendered: null,
      rendering: true,
    };
    await regenerateIgCropPreview(initialPreset, 'center');
  } catch {
    if (seq !== igProbeSeq) return;
    const msg = $t('gainosChannels.publishing.igCropLoadFailed');
    igCompliance.value = { error: msg, file, status: 'error' };
    setMediaError('instagram', msg);
  } finally {
    if (seq === igProbeSeq) {
      probing.value = { ...probing.value, instagram: false };
    }
  }
}

/** 统一响应 Instagram 当前实际生效图片（含先传图再全选、删首图补位、恢复共享等所有入口）。 */
const activeInstagramImage = computed<null | SelectedMedia>(() => {
  const hasIg = selectedAccounts.value.some((a) => a.provider === 'instagram');
  if (!hasIg) return null;
  const cap = capabilityOf('instagram');
  if (!cap) return null;
  const form = currentFormOf('instagram', enabledForms(cap));
  if (!form || form.contentType !== 'photos') return null;
  const list = resolvedMediaFor('instagram', form);
  return list[0]?.kind === 'image' ? list[0]! : null;
});

watch(activeInstagramImage, (item) => {
  if (!item) {
    igProbeSeq += 1;
    igCompliance.value = null;
    probing.value = { ...probing.value, instagram: false };
    return;
  }
  if (item.igCropped) {
    igCompliance.value = { file: item.file, status: 'compliant' };
    return;
  }
  if (igCompliance.value?.file === item.file && igCompliance.value.status !== 'error') {
    return;
  }
  void inspectInstagramImage(item.file, !hasCustomMedia('instagram'), true);
}, { immediate: true });

function reopenInstagramCrop() {
  const item = activeInstagramImage.value;
  if (!item || item.igCropped) return;
  void inspectInstagramImage(item.file, !hasCustomMedia('instagram'), true);
}

function confirmIgCropCopy() {
  const session = igCropSession.value;
  if (!session?.rendered) return;
  const copy = session.rendered;
  session.rendered = null;
  disposeIgCropSession();
  clearMediaOverride('instagram');
  setMediaOverride('instagram', [{
    file: copy.file,
    height: copy.height,
    igCropped: true,
    kind: 'image',
    url: copy.previewUrl,
    width: copy.width,
  }]);
  igCompliance.value = { file: copy.file, status: 'compliant' };
  clearMediaError('instagram');
}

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
  clearMediaOverride(provider);
  clearMediaError(provider);
  const item: SelectedMedia = { file, kind: 'video', url: URL.createObjectURL(file) };
  const token = (probeTokens[provider] ?? 0) + 1;
  probeTokens[provider] = token;
  setMediaOverride(provider, [item]);
  probing.value = { ...probing.value, [provider]: true };
  try {
    const info = await probeVideo(file);
    if (probeTokens[provider] !== token) return;
    const { min } = videoDurationBase(form, capability);
    const max = effectiveVideoMaxSeconds(provider, form, capability);
    if (info.durationSec < min || info.durationSec > max) {
      clearMediaOverride(provider);
      setMediaError(provider, $t(prefix + 'videoDurationOutOfRange', {
        max: formatSeconds(max),
        min: formatSeconds(min),
      }));
      return;
    }
    setMediaOverride(provider, [{ ...item, ...info }]);
  } catch {
    if (probeTokens[provider] !== token) return;
    clearMediaOverride(provider);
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

function removePlatformMedia(provider: PublishingProvider, index: number) {
  if (!hasCustomMedia(provider)) {
    // 若用户删除的是继承来的公共素材，转成该平台单独覆写（移出此张），不影响其它平台
    const base = activePanel.value?.provider === provider ? activePanel.value.media : [];
    const cloned = base
      .filter((_, idx) => idx !== index)
      .map((item) => ({ ...item, url: URL.createObjectURL(item.file) }));
    setMediaOverride(provider, cloned);
    clearMediaError(provider);
    return;
  }
  const list = [...(mediaOverrides.value[provider] ?? [])];
  const [removed] = list.splice(index, 1);
  if (removed) URL.revokeObjectURL(removed.url);
  setMediaOverride(provider, list);
  clearMediaError(provider);
}

function movePlatformMedia(provider: PublishingProvider, index: number, delta: -1 | 1) {
  if (!hasCustomMedia(provider)) {
    const base = activePanel.value?.provider === provider ? activePanel.value.media : [];
    const cloned = base.map((item) => ({ ...item, url: URL.createObjectURL(item.file) }));
    const target = index + delta;
    if (target < 0 || target >= cloned.length) return;
    [cloned[index], cloned[target]] = [cloned[target]!, cloned[index]!];
    setMediaOverride(provider, cloned);
    return;
  }
  const list = [...(mediaOverrides.value[provider] ?? [])];
  const target = index + delta;
  if (target < 0 || target >= list.length) return;
  [list[index], list[target]] = [list[target]!, list[index]!];
  setMediaOverride(provider, list);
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

// —— 确认与提交（含共用文件去重上传） ——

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
    intent.value = {
      commonText: content.value,
      evidenceDraftId: reviewed.evidenceDraftId.value,
      key: crypto.randomUUID(),
      platforms,
      uploads: new Map(),
    };
  }
  actionError.value = '';
  notice.value = '';
  confirming.value = true;
}

async function sha256Hex(file: File) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', await file.arrayBuffer()));
  return [...digest].map((part) => part.toString(16).padStart(2, '0')).join('');
}

async function uploadMediaOnce(
  uploads: Map<File, { id: string; verified: boolean }>,
  item: SelectedMedia,
): Promise<string> {
  let record = uploads.get(item.file);
  if (!record) {
    const sha = await sha256Hex(item.file);
    const metadata = item.kind === 'video'
      ? {
        ...(item.durationSec === undefined ? {} : { durationMs: Math.round(item.durationSec * 1000) }),
        ...(item.height === undefined ? {} : { height: item.height }),
        ...(item.width === undefined ? {} : { width: item.width }),
      }
      : {};
    const asset = await channelsApi.declareAsset(item.file, sha, item.kind, metadata);
    record = { id: asset.id, verified: false };
    uploads.set(item.file, record);
  }
  if (!record.verified) {
    const uploaded = await channelsApi.uploadAsset(record.id, item.file);
    if (uploaded.status !== 'verified') throw localError($t('gainosChannels.errors.asset'));
    record.verified = true;
  }
  return record.id;
}

function resetAfterPublish() {
  text.value = '';
  clearAllMedia();
  customText.value = {};
  selectedForms.value = {};
  pinnedForms.value = {};
  providerOptions.value = {};
  intent.value = null;
}

async function confirmPublish() {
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
    const platformOptions: Record<string, PublishOptionsMap> = {};
    for (const platform of value.platforms) {
      const ids: string[] = [];
      for (const item of platform.media) {
        ids.push(await uploadMediaOnce(value.uploads, item));
      }
      platformAssetIds[platform.provider] = ids;
      platformOptions[platform.provider] = platform.options;
    }
    const accountIds = value.platforms.flatMap((platform) => platform.accountIds);
    if (intent.value !== value || !sameIntent(value, currentPlatforms())) {
      throw localError($t('gainosChannels.publishing.reviewInvalid'));
    }
    const receipt = await channelsApi.publish(
      accountIds,
      value.commonText,
      platformAssetIds,
      platformOptions,
      value.key,
      value.evidenceDraftId,
    );
    confirming.value = false;
    justPublished = true;
    resetAfterPublish();
    feedback.message.success($t('gainosChannels.publishing.accepted'));
    await router.push({ path: '/publishing/history', query: { batchId: receipt.batchId } });
  } catch (error) {
    actionError.value = localMessage(error) || channelError(error);
  } finally {
    busy.value = false;
  }
}

// —— 防丢稿保护（路由离开 + 浏览器关闭提示） ——

function onBeforeUnload(event: BeforeUnloadEvent) {
  if (!isDirty.value || justPublished) return;
  event.preventDefault();
  event.returnValue = '';
}

onBeforeRouteLeave(() => {
  if (!isDirty.value || justPublished) return true;
  return new Promise<boolean>((resolve) => {
    feedback.confirm({
      cancelText: $t('gainosChannels.publishing.unsavedLeaveCancel'),
      content: $t('gainosChannels.publishing.unsavedLeaveContent'),
      okText: $t('gainosChannels.publishing.unsavedLeaveOk'),
      okType: 'danger',
      title: $t('gainosChannels.publishing.unsavedLeaveTitle'),
      onCancel: () => resolve(false),
      onOk: () => resolve(true),
    });
  });
});

// —— 历史深链兼容：/publishing?batchId=... 自动跳转至 /publishing/history ——

watch(
  () => route.query.batchId,
  (batchId) => {
    if (typeof batchId === 'string' && batchId.trim()) {
      void router.replace({ path: '/publishing/history', query: { ...route.query } });
    }
  },
  { immediate: true },
);

onMounted(() => {
  window.addEventListener('beforeunload', onBeforeUnload);
  const prefill = consumePublishPrefill();
  if (prefill?.text) {
    text.value = prefill.text;
    notice.value = $t('gainosChannels.publishing.prefillLoaded');
  }
  void ensureLoaded();
  void refresh();
});

onUnmounted(() => {
  window.removeEventListener('beforeunload', onBeforeUnload);
  igProbeSeq += 1;
  disposeIgCropSession();
  clearAllMedia();
  tiktokRequest += 1;
});
</script>

<template>
  <main class="pub-page">
    <!-- 紧凑页头：严格移除右上角「管理渠道账号」快捷入口 -->
    <GsPage
      :title="$t('gainosChannels.publishing.title')"
      :subtitle="$t('gainosChannels.publishing.subtitle')"
    />

    <Alert v-if="notice" :message="notice" type="success" show-icon closable @close="notice = ''" />
    <Alert v-if="actionError && !confirming" :message="actionError" type="error" show-icon closable @close="actionError = ''" />

    <GsCard v-if="!ready">
      <p role="status" class="m-0 text-sm text-[var(--gs-fg-muted)]">{{ $t('gainosChannels.loading') }}</p>
    </GsCard>

    <Alert v-else-if="!capabilities" :message="$t('gainosChannels.errors.unavailable')" type="warning" show-icon />

    <GsCard v-else-if="!publishing">
      <GsEmpty
        :title="$t('gainosChannels.publishing.unavailable')"
        :description="$t('gainosChannels.history.subtitle')"
      >
        <template #actions>
          <Button type="primary" @click="router.push('/publishing/history')">
            {{ $t('gainosChannels.history.title') }}
          </Button>
        </template>
      </GsEmpty>
    </GsCard>

    <GsCard v-else-if="!connected.length">
      <GsEmpty
        :title="$t('gainosChannels.publishing.title')"
        :description="isAdmin ? $t('gainosChannels.publishing.noAccountsAdmin') : $t('gainosChannels.publishing.noAccounts')"
      />
    </GsCard>

    <!-- 主工作区：@container 响应式双栏（左编辑与配置，右实时预览与核对清单） -->
    <div v-else class="pub-shell">
      <div class="pub-layout">
        <!-- 左栏：公共内容区 + 分平台配置页签 -->
        <div class="pub-main">
          <!-- 1. 公共内容区：选账号 + 共用正文 + 共用素材 -->
          <GsCard padding="20px">
            <div class="pub-stack">
              <ChannelAccountPicker
                :accounts="connected"
                :selected-ids="selected"
                :max-selection="selectionLimit"
                :disabled="busy"
                :is-disabled-account="targetDisabled"
                @toggle="toggleAccount"
                @select-all="selectAllAvailable"
                @clear="clearSelection"
              />

              <div class="pub-divider" />

              <!-- 已复核文稿复用 -->
              <div class="pub-draft-wrap">
                <ReviewedDraftPicker
                  purpose="social"
                  :options="reviewed.options.value"
                  :active="reviewed.active.value"
                  :edited="reviewed.edited.value"
                  :disabled="busy || !selectedAccounts.length || panels.some((panel) => panel.customText)"
                  @choose="reviewed.choose"
                  @clear="reviewed.clear"
                />
                <p
                  v-if="reviewed.options.value.length && panels.some((panel) => panel.customText)"
                  class="m-0 text-xs text-[var(--gs-fg-muted)]"
                >
                  {{ $t('gainosChannels.publishing.customTextDisablesDraft') }}
                </p>
              </div>

              <!-- 共用正文 -->
              <div class="pub-field">
                <div class="pub-field__head">
                  <label for="channel-publish-text" class="pub-label">
                    {{ $t('gainosChannels.publishing.sharedText') }}
                  </label>
                  <span class="pub-count tabular-nums">
                    {{ $t('gainosChannels.publishing.charCount', { count: commonCount.toLocaleString(preferences.app.locale) }) }}
                  </span>
                </div>
                <textarea
                  id="channel-publish-text"
                  v-model="text"
                  :disabled="busy"
                  rows="5"
                  class="pub-textarea"
                  :placeholder="$t('gainosChannels.publishing.sharedTextHint')"
                  aria-describedby="channel-publish-count"
                ></textarea>
                <p id="channel-publish-count" class="pub-hint">
                  {{ $t('gainosChannels.publishing.sharedTextHint') }}
                </p>
              </div>

              <!-- 共用素材上传（一次上传，兼容平台自动继承） -->
              <div class="pub-field">
                <div class="pub-field__head">
                  <span class="pub-label">{{ $t('gainosChannels.publishing.sharedMedia') }}</span>
                  <div class="flex items-center gap-2">
                    <Button v-if="sharedMedia.length" size="small" type="link" danger :disabled="busy" @click="clearSharedMedia">
                      {{ $t('gainosChannels.publishing.clearSharedMedia') }}
                    </Button>
                    <Button size="small" :disabled="busy || sharedProbing" @click="sharedImageInputRef?.click()">
                      {{ $t('gainosChannels.publishing.uploadSharedImages') }}
                    </Button>
                    <Button size="small" :disabled="busy || sharedProbing" @click="sharedVideoInputRef?.click()">
                      {{ $t('gainosChannels.publishing.uploadSharedVideo') }}
                    </Button>
                    <input
                      ref="sharedImageInputRef"
                      type="file"
                      class="sr-only"
                      accept="image/jpeg,image/png,image/webp"
                      multiple
                      :disabled="busy"
                      @change="onSharedFileInput"
                    />
                    <input
                      ref="sharedVideoInputRef"
                      type="file"
                      class="sr-only"
                      accept="video/mp4"
                      :disabled="busy"
                      @change="onSharedFileInput"
                    />
                  </div>
                </div>

                <div
                  class="pub-dropzone"
                  :class="{ 'is-dragging': draggingShared }"
                  @dragover.prevent="draggingShared = true"
                  @dragleave.prevent="draggingShared = false"
                  @drop.prevent="onSharedDrop"
                >
                  <template v-if="!sharedMedia.length">
                    <IconifyIcon icon="lucide:image-plus" class="size-5 text-[var(--gs-fg-subtle)]" />
                    <span class="text-xs text-[var(--gs-fg-muted)]">{{ $t('gainosChannels.publishing.dropMediaHint') }}</span>
                  </template>
                  <div v-else class="pub-shared-grid">
                    <div v-for="(item, idx) in sharedMedia" :key="`${item.url}-${idx}`" class="pub-shared-item">
                      <video
                        v-if="item.kind === 'video'"
                        :src="item.url"
                        muted
                        playsinline
                        controls
                        class="pub-shared-thumb"
                      />
                      <img v-else :src="item.url" :alt="item.file.name" class="pub-shared-thumb" />
                      <div class="pub-shared-meta">
                        <span class="pub-shared-name" :title="item.file.name">{{ item.file.name }}</span>
                        <Button size="small" type="text" danger :disabled="busy" @click="removeSharedMediaAt(idx)">
                          {{ $t('gainosChannels.remove') }}
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>

                <p class="pub-hint">{{ $t('gainosChannels.publishing.sharedMediaHint') }}</p>
                <Alert v-if="sharedMediaError" :message="sharedMediaError" type="error" show-icon />
                <p v-if="sharedProbing" role="status" class="pub-hint">{{ $t('gainosChannels.publishing.videoProbing') }}</p>
              </div>
            </div>
          </GsCard>

          <!-- 2. 分平台独立配置区（单页签切换，减少同屏噪音） -->
          <GsCard :title="$t('gainosChannels.publishing.platformConfigTitle')" padding="20px">
            <div v-if="!panels.length" class="pub-config-empty">
              <p class="m-0 text-sm text-[var(--gs-fg-muted)]">{{ $t('gainosChannels.publishing.platformConfigEmpty') }}</p>
            </div>

            <div v-else class="pub-config-body">
              <div class="pub-tabs" role="tablist" :aria-label="$t('gainosChannels.publishing.platformConfigTitle')">
                <button
                  v-for="panel in panels"
                  :key="panel.provider"
                  type="button"
                  role="tab"
                  :aria-selected="activePanel?.provider === panel.provider"
                  class="pub-tab"
                  :class="{
                    'is-active': activePanel?.provider === panel.provider,
                    'has-error': Boolean(panel.problem),
                    'has-warn': !panel.problem && Boolean(panel.requirement),
                  }"
                  @click="activeProvider = panel.provider"
                >
                  <ChannelPlatformIcon :provider="panel.provider" size="sm" />
                  <span class="pub-tab__label">{{ platformLabel(panel.provider) }}</span>
                  <span class="pub-tab__count tabular-nums">{{ panel.accountIds.length }}</span>
                  <span
                    class="pub-tab__dot"
                    :class="panel.problem ? 'is-error' : panel.requirement ? 'is-warn' : 'is-ready'"
                    aria-hidden="true"
                  />
                </button>
              </div>

              <PlatformSettingsPanel
                v-if="activePanel"
                :panel="activePanel"
                :busy="busy"
                :raw-custom-text="customText[activePanel.provider] ?? ''"
                :raw-options="optionsFor(activePanel.provider)"
                :has-shared-media="sharedMedia.length > 0"
                :ig-needs-crop="activePanel.provider === 'instagram' && igCompliance?.status === 'needs_crop'"
                :accept-mimes="acceptFor(activePanel)"
                :allows-images="allowsImages(activePanel)"
                :multiple-media="multipleMedia(activePanel)"
                :media-hint="mediaHint(activePanel)"
                :x-official-link-hint="activePanel.provider === 'x' ? xOfficialLinkHintFor(activePanel.capability) : ''"
                :form-label-of="(form) => formLabel(activePanel!.provider, form)"
                @select-form="(formKey) => selectForm(activePanel!.provider, formKey)"
                @toggle-custom-text="(enabled) => toggleCustomText(activePanel!.provider, enabled)"
                @input-custom-text="(val) => inputCustomText(activePanel!.provider, val)"
                @set-option="(k, v) => setOption(activePanel!.provider, k, v)"
                @refresh-tik-tok-settings="refreshTikTokSettings"
                @open-ig-crop="reopenInstagramCrop"
                @choose-media="(e) => choosePlatformMedia(activePanel!, e)"
                @restore-shared-media="clearMediaOverride(activePanel!.provider)"
                @remove-media="(idx) => removePlatformMedia(activePanel!.provider, idx)"
                @move-media="(idx, delta) => movePlatformMedia(activePanel!.provider, idx, delta)"
              />
            </div>
          </GsCard>
        </div>

        <!-- 右栏：实时平台效果预览 + 发前核对清单 + 唯一主提交按钮 -->
        <div class="pub-aside">
          <PlatformPostPreview
            :active-panel="activePanel"
            :panels="panels"
            :total-targets="selectedAccounts.length"
            :can-review="canReview"
            :busy="busy"
            :account-by-id="accountById"
            :form-label-of="formLabel"
            @focus-platform="(provider) => { activeProvider = provider; }"
            @skip-platform="skipPlatform"
            @review="review"
          />
        </div>
      </div>
    </div>

    <!-- 核对并发布确认弹窗 -->
    <Modal
      :open="confirming"
      :title="$t('gainosChannels.publishing.confirmTitleMixed', { count: intent?.platforms.reduce((n, p) => n + p.accountIds.length, 0) ?? 0 })"
      :ok-text="$t('gainosChannels.publishing.publish')"
      :cancel-text="$t('gainosChannels.cancel')"
      :confirm-loading="busy"
      :width="620"
      @cancel="confirming = false"
      @ok="confirmPublish"
    >
      <div v-if="intent" class="grid gap-3">
        <Alert v-if="actionError" :message="actionError" type="error" show-icon />
        <div
          v-for="platform in intent.platforms"
          :key="platform.provider"
          class="grid gap-2 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-3)] p-3"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <ChannelPlatformIcon :provider="platform.provider" size="sm" />
              <span class="text-sm font-semibold text-[var(--gs-fg)]">{{ platformLabel(platform.provider) }}</span>
              <GsTag tone="neutral">{{ platform.formLabel }}</GsTag>
            </div>
            <span class="text-xs text-[var(--gs-fg-muted)]">
              {{ platform.accountIds.map((id) => accountById(id)?.displayName ?? $t('gainosChannels.targetUnknown')).join('、') }}
            </span>
          </div>
          <p class="m-0 line-clamp-3 whitespace-pre-wrap break-words text-xs text-[var(--gs-fg-2)]">
            {{ platform.text || $t('gainosChannels.publishing.noText') }}
          </p>
          <div class="flex flex-wrap items-center gap-1.5">
            <GsTag v-if="platform.media.length" tone="neutral">
              {{ platform.media[0]?.kind === 'video' ? $t('gainosChannels.publishing.formVideo') : $t('gainosChannels.publishing.formImage') }} × {{ platform.media.length }}
            </GsTag>
            <GsTag
              v-for="chip in summarizePlatformOptions(platform.provider, platform.options, true)"
              :key="chip.key"
              tone="info"
            >
              {{ chip.label }}
            </GsTag>
          </div>
        </div>
      </div>
    </Modal>

    <!-- Instagram 合规裁剪预览确认弹窗（S-129） -->
    <Modal
      :open="Boolean(igCropSession)"
      :title="$t('gainosChannels.publishing.igCropTitle')"
      :ok-text="$t('gainosChannels.publishing.igCropConfirm')"
      :cancel-text="$t('gainosChannels.cancel')"
      :ok-button-props="{ disabled: !igCropSession?.rendered || igCropSession?.rendering }"
      :width="640"
      @cancel="cancelIgCropSession"
      @ok="confirmIgCropCopy"
    >
      <div v-if="igCropSession" class="grid gap-3">
        <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
          {{ $t('gainosChannels.publishing.igCropExplain', {
            height: igCropSession.assessment.height,
            width: igCropSession.assessment.width,
          }) }}
        </p>
        <Alert v-if="igCropSession.error" :message="igCropSession.error" type="error" show-icon />
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <span class="font-medium text-[var(--gs-fg)]">{{ $t('gainosChannels.publishing.igCropRatioLabel') }}</span>
          <Button
            v-for="preset in INSTAGRAM_CROP_PRESETS"
            :key="preset.key"
            size="small"
            :type="igCropSession.preset === preset.key ? 'primary' : 'default'"
            :disabled="igCropSession.rendering"
            @click="regenerateIgCropPreview(preset.key, igCropSession.anchor)"
          >
            {{ preset.ratioLabel }}
          </Button>
        </div>
        <div class="flex flex-wrap items-center gap-2 text-xs">
          <span class="font-medium text-[var(--gs-fg)]">{{ $t('gainosChannels.publishing.igCropAnchorLabel') }}</span>
          <Button
            v-for="anchor in (['top', 'center', 'bottom'] as const)"
            :key="anchor"
            size="small"
            :type="igCropSession.anchor === anchor ? 'primary' : 'default'"
            :disabled="igCropSession.rendering"
            @click="regenerateIgCropPreview(igCropSession.preset, anchor)"
          >
            {{ $t(`gainosChannels.publishing.igCropAnchor.${anchor}`) }}
          </Button>
        </div>
        <div class="grid grid-cols-2 gap-3">
          <div class="grid gap-1.5">
            <span class="text-xs font-medium text-[var(--gs-fg-muted)]">{{ $t('gainosChannels.publishing.igCropOriginal') }}</span>
            <img :src="igCropSession.originalUrl" :alt="$t('gainosChannels.publishing.igCropOriginal')" class="max-h-56 w-full rounded-lg border border-[var(--gs-border)] object-contain" />
          </div>
          <div class="grid gap-1.5">
            <span class="text-xs font-medium text-[var(--gs-fg-muted)]">{{ $t('gainosChannels.publishing.igCropCompliantCopy') }}</span>
            <img
              v-if="igCropSession.rendered"
              :src="igCropSession.rendered.previewUrl"
              :alt="$t('gainosChannels.publishing.igCropCompliantCopy')"
              class="max-h-56 w-full rounded-lg border border-[var(--gs-border)] object-contain"
            />
            <div v-else class="grid h-44 place-items-center rounded-lg border border-[var(--gs-border)] text-xs text-[var(--gs-fg-muted)]">
              {{ $t('gainosChannels.loading') }}
            </div>
          </div>
        </div>
      </div>
    </Modal>
  </main>
</template>

<style scoped>
.pub-page {
  margin: 0 auto;
  display: grid;
  gap: 16px;
  width: 100%;
  max-width: var(--gs-page-max);
  padding: 0 var(--gs-page-pad) 48px;
}

.pub-shell {
  container-type: inline-size;
  min-width: 0;
}

.pub-layout {
  display: grid;
  gap: 16px;
  grid-template-columns: minmax(0, 1fr);
  align-items: start;
}

@container (min-width: 960px) {
  .pub-layout {
    grid-template-columns: minmax(0, 1.45fr) minmax(320px, 0.92fr);
  }

  .pub-aside {
    position: sticky;
    top: 16px;
  }
}

.pub-main,
.pub-aside {
  display: grid;
  gap: 16px;
  min-width: 0;
}

.pub-stack {
  display: grid;
  gap: 16px;
  min-width: 0;
}

.pub-divider {
  height: 1px;
  background: var(--gs-divider);
}

.pub-draft-wrap {
  display: grid;
  gap: 6px;
}

.pub-field {
  display: grid;
  gap: 8px;
  min-width: 0;
}

.pub-field__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  flex-wrap: wrap;
}

.pub-label {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}

.pub-count {
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.pub-textarea {
  width: 100%;
  min-height: 118px;
  padding: 12px 14px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
  color: var(--gs-fg);
  font: inherit;
  font-size: 14px;
  line-height: 1.6;
  resize: vertical;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.pub-textarea:focus-visible {
  outline: none;
  border-color: var(--gs-accent);
  box-shadow: var(--gs-shadow-focus);
}

.pub-hint {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--gs-fg-muted);
}

.pub-dropzone {
  display: grid;
  place-items: center;
  gap: 8px;
  min-height: 84px;
  padding: 14px;
  border: 1px dashed var(--gs-border-strong);
  border-radius: 10px;
  background: var(--gs-surface-3);
  transition: border-color 140ms ease, background-color 140ms ease;
}

.pub-dropzone.is-dragging {
  border-color: var(--gs-accent);
  background: var(--gs-accent-soft);
}

.pub-shared-grid {
  width: 100%;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 10px;
}

.pub-shared-item {
  display: grid;
  gap: 6px;
  padding: 6px;
  border: 1px solid var(--gs-border);
  border-radius: 8px;
  background: var(--gs-surface);
}

.pub-shared-thumb {
  width: 100%;
  aspect-ratio: 16 / 10;
  object-fit: cover;
  border-radius: 6px;
  background: var(--gs-surface-2);
}

.pub-shared-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.pub-shared-name {
  font-size: 11px;
  color: var(--gs-fg-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.pub-config-empty {
  padding: 16px 0;
}

.pub-config-body {
  display: grid;
  gap: 16px;
  min-width: 0;
}

.pub-tabs {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  padding-bottom: 12px;
  border-bottom: 1px solid var(--gs-border);
}

.pub-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 7px 12px;
  border: 1px solid var(--gs-border);
  border-radius: 9px;
  background: var(--gs-surface);
  color: var(--gs-fg-muted);
  font: inherit;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 140ms ease, background-color 140ms ease, color 140ms ease, box-shadow 140ms ease;
}

.pub-tab:hover {
  border-color: var(--gs-border-strong);
  color: var(--gs-fg);
}

.pub-tab.is-active {
  border-color: var(--gs-accent);
  background: color-mix(in srgb, var(--gs-accent-soft) 50%, var(--gs-surface));
  color: var(--gs-fg);
  font-weight: 600;
  box-shadow: var(--gs-shadow-xs);
}

.pub-tab:focus-visible {
  outline: 2px solid var(--gs-accent);
  outline-offset: 2px;
}

.pub-tab__count {
  padding: 0 6px;
  border-radius: 9999px;
  font-size: 11px;
  font-weight: 600;
  background: var(--gs-surface-2);
  color: var(--gs-fg-muted);
}

.pub-tab__dot {
  width: 7px;
  height: 7px;
  border-radius: 9999px;
  flex-shrink: 0;
}

.pub-tab__dot.is-ready {
  background: var(--gs-success);
}

.pub-tab__dot.is-warn {
  background: var(--gs-warn);
}

.pub-tab__dot.is-error {
  background: var(--gs-danger);
}
</style>
