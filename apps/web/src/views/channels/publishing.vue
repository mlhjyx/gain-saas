<script lang="ts" setup>
import type {
  ChannelAccount,
  ChannelProvider,
  DraftAccountSnapshot,
  PlatformCapability,
  PlatformPublishForm,
  PublishContentType,
  PublishDraft,
  PublishDraftAsset,
  PublishDraftEditorState,
  PublishMediaKind,
  PublishOptionsMap,
  PublishOptionValue,
  SavePublishDraftAssetInput,
  SavePublishDraftInput,
  TikTokAccountSettings,
} from '#/api/channels';
import type { GainosUserInfo } from '#/api/core/user';
import type { PanelView, PublishingProvider, SelectedMedia, TikTokSettingsState } from './publish-shared';

import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue';
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router';
import { Alert, Button, Modal, Skeleton } from 'ant-design-vue';

import { IconifyIcon } from '@vben/icons';
import { preferences } from '@vben/preferences';
import { useUserStore } from '@vben/stores';

import {
  channelError,
  channelErrorCode,
  channelsApi,
  isAbortError,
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
import { newAttemptId } from '#/utils/attempt-id';
import { useSocialPublishQueueStore } from '#/stores/social-publish-queue';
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
  cloneSelectedMedia,
  consumePublishPrefill,
  createLocalMedia,
  mediaIdentityKey,
  platformLabel,
  publishPlatforms as publishingProviders,
  revokeMediaUrl,
  summarizePlatformOptions,
  tiktokPrivacyLabel,
} from './publish-shared';

defineOptions({ name: 'ChannelPublishing' });

const route = useRoute();
const router = useRouter();
const userStore = useUserStore();
const { ensureLoaded, isAdmin } = useWorkspaceAccess();
const { capabilities, draftsAvailable, maxTargetsOf, providers, publishing, refresh: refreshCapabilities } = useChannelCapabilities();
const socialPublishQueue = useSocialPublishQueueStore();

interface PlatformIntent {
  accountIds: string[];
  accountVersions: (number | undefined)[];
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
  fromShared: boolean;
  img: HTMLImageElement;
  originalFile: File;
  originalUrl: string;
  preset: InstagramCropPresetKey;
  rendered: null | RenderedInstagramCopy;
  rendering: boolean;
  sourceMediaKey: string;
}

const accounts = shallowRef<ChannelAccount[]>([]);
const selected = ref<string[]>([]);
const manualSelection = ref(false);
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
  mediaKey: string;
  status: 'checking' | 'compliant' | 'error' | 'needs_crop';
}

const igCropSession = ref<IgCropSession | null>(null);
const igCompliance = shallowRef<null | IgComplianceState>(null);

// —— 草稿箱状态（支持发送导入、原位编辑、乐观锁冲突处理与零重复上传素材复用） ——
const activeDraft = shallowRef<null | PublishDraft>(null);
const draftMode = ref<'edit' | 'none' | 'send'>('none');
const draftDegradedNotices = ref<string[]>([]);
const savingDraft = ref(false);
const loadingDraft = ref(false);
const draftConflictOpen = ref(false);
const lastSavedSignature = ref('');
let draftUploadCache = new WeakMap<File, { id: string; verified: boolean }>();
let conflictDraftId: string | undefined;

let accountReads = new AbortController();
let pendingAccounts: Promise<void> | undefined;
let pendingRefresh: Promise<void> | undefined;
let tiktokRequest: AbortController | undefined;
let sharedProbeToken = 0;
let igCropRenderSeq = 0;
let igProbeSeq = 0;
let draftLoadSeq = 0;
let draftLoadAbort: AbortController | null = null;
let draftLoadFromRoute = false;
let composerGeneration = 0;
const draftEditRevision = ref(0);
let applyingAccountRefresh = false;
const pendingCreateIdempotency = shallowRef<null | {
  key: string;
  payload: SavePublishDraftInput;
  revision: number;
  confirmed?: boolean;
}>(null);
const hasUnresolvedCreate = computed(() => {
  const pending = pendingCreateIdempotency.value;
  return Boolean(pending && !pending.confirmed && pending.revision === draftEditRevision.value);
});
let autoSelectSingle = true;
const probeTokens: Partial<Record<PublishingProvider, number>> = {};

/** 保存或导入草稿期间统一锁定编辑器，防止迟到响应覆盖新输入或误标已保存（B1/B2）。 */
const editorLocked = computed(() =>
  socialPublishQueue.sessionInvalidated || socialPublishQueue.sessionChecking
  || busy.value || savingDraft.value || loadingDraft.value,
);

const privacyLevels = [
  'FOLLOWER_OF_CREATOR',
  'MUTUAL_FOLLOW_FRIENDS',
  'PUBLIC_TO_EVERYONE',
  'SELF_ONLY',
] as const;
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

const currentUserId = computed(() => {
  const info = userStore.userInfo as GainosUserInfo | null;
  return info?.userId ?? null;
});

const dateFormatter = computed(
  () => new Intl.DateTimeFormat(preferences.app.locale, { dateStyle: 'medium', timeStyle: 'short' }),
);

function formatDraftTime(value: string): string {
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return dateFormatter.value.format(parsed);
}

const canOverwriteDraft = computed(() =>
  Boolean(activeDraft.value && (isAdmin.value || activeDraft.value.createdBy === currentUserId.value)),
);

function hasNonDefaultOptions(): boolean {
  for (const provider of Object.keys(providerOptions.value) as PublishingProvider[]) {
    const current = providerOptions.value[provider];
    if (!current) continue;
    const defaults = defaultOptions(provider);
    if (JSON.stringify(current) !== JSON.stringify(defaults)) return true;
  }
  return false;
}

function computeEditorSignature(): string {
  const sortedOverrides = Object.keys(mediaOverrides.value)
    .sort()
    .map((p) => [
      p,
      (mediaOverrides.value[p as PublishingProvider] ?? []).map((m) => [mediaIdentityKey(m), m.igCropped === true]),
    ]);
  return JSON.stringify({
    commonText: text.value.normalize('NFC'),
    customText: customText.value,
    evidenceDraftId: reviewed.evidenceDraftId.value ?? '',
    mediaOverrides: sortedOverrides,
    pinnedForms: pinnedForms.value,
    providerOptions: providerOptions.value,
    selected: [...selected.value].sort(),
    selectedForms: selectedForms.value,
    sharedMedia: sharedMedia.value.map((m) => [mediaIdentityKey(m), m.igCropped === true]),
  });
}

const hasDraftableContent = computed(() =>
  content.value.length > 0
  || sharedMedia.value.length > 0
  || Object.keys(mediaOverrides.value).length > 0
  || selected.value.length > 0
  || Object.values(customText.value).some((v) => typeof v === 'string' && v.trim().length > 0)
  || Object.keys(selectedForms.value).length > 0
  || hasNonDefaultOptions()
  || Boolean(reviewed.evidenceDraftId.value),
);

const canSaveDraft = computed(() =>
  draftsAvailable.value
  && publishing.value
  && !editorLocked.value
  && !sharedProbing.value
  && !Object.values(probing.value).some(Boolean)
  && (hasDraftableContent.value || hasUnresolvedCreate.value),
);

const isDirty = computed(() => {
  if (hasUnresolvedCreate.value) return true;
  if (sharedProbing.value || panels.value.some((panel) =>
    panel.contentType === 'video' && probing.value[panel.provider])) return true;
  if (activeDraft.value && lastSavedSignature.value) {
    return computeEditorSignature() !== lastSavedSignature.value;
  }
  return content.value.length > 0
    || (manualSelection.value && selected.value.length > 0)
    || sharedMedia.value.length > 0
    || Object.keys(mediaOverrides.value).length > 0
    || Object.keys(customText.value).length > 0
    || Object.keys(pinnedForms.value).length > 0
    || hasNonDefaultOptions();
});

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
  if (provider === 'x') return { ...defaultXOptions };
  return {};
}

function optionsFor(provider: PublishingProvider): PublishOptionsMap {
  const values = { ...defaultOptions(provider), ...providerOptions.value[provider] };
  if (provider === 'tiktok') {
    // 草稿或上一账号的选择不能替代当前账号返回的可见范围。
    const settings = tiktokState.value;
    if (settings?.mode !== 'ready' || settings.accountId !== tiktokSelectedAccount.value?.id
      || typeof values.privacyLevel !== 'string' || !settings.options.includes(values.privacyLevel)) {
      values.privacyLevel = '';
    }
  }
  return values;
}

function setOption(provider: PublishingProvider, key: string, value: PublishOptionValue) {
  providerOptions.value = {
    ...providerOptions.value,
    [provider]: { ...defaultOptions(provider), ...providerOptions.value[provider], [key]: value },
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
    linkedin: 'text',
    tiktok: 'photos',
    x: 'text',
  };
  return forms.find((form) => form.contentType === preferred[provider]) ?? forms[0];
}

function currentFormOf(provider: PublishingProvider, forms: PlatformPublishForm[]): null | PlatformPublishForm {
  const formKey = selectedForms.value[provider];
  const chosen = formKey ? forms.find(({ form }) => form === formKey) : undefined;
  // 已存形态被停用时不可悄悄换成纯文字，用户需要重新选择发布形态。
  if (formKey && !chosen) return null;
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

/** R1 + D1：成员与管理员、图片与视频形态均读取 TikTok 账号发布设置。 */
async function loadTikTokSettings(accountId: string, force = false) {
  if (socialPublishQueue.sessionChecking || socialPublishQueue.sessionInvalidated) return;
  const current = tiktokState.value;
  if (!force && current?.accountId === accountId && current.mode !== 'blocked') return;
  tiktokRequest?.abort();
  const request = new AbortController();
  tiktokRequest = request;
  tiktokState.value = { accountId, data: null, errorText: '', mode: 'loading', options: [] };
  try {
    const data = await channelsApi.tiktokSettings(accountId, { signal: request.signal });
    if (request.signal.aborted) return;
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
    if (request.signal.aborted) return;
    const code = channelErrorCode(error);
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

watch(tiktokSelectedAccount, (account, previous) => {
  if (socialPublishQueue.sessionChecking) return;
  if (previous?.id !== account?.id && providerOptions.value.tiktok?.privacyLevel) {
    applyAccountRefresh(() => setOption('tiktok', 'privacyLevel', ''));
  }
  if (!account) {
    tiktokState.value = null;
    tiktokRequest?.abort();
    return;
  }
  const changed = previous?.id === account.id && previous.resourceVersion !== account.resourceVersion;
  if (changed || tiktokState.value?.accountId !== account.id) void loadTikTokSettings(account.id, changed);
}, { immediate: true, flush: 'sync' });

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
    if (item.available === false) return $t(prefix + 'draftAssetUnavailable');
    const expectedKind: PublishMediaKind = expectsVideo ? 'video' : 'image';
    if (item.kind !== expectedKind) return $t(prefix + 'mediaTypeUnsupported');
    if (!allowedMimes(form, item.kind).includes(item.mimeType)) {
      return $t(prefix + 'mediaTypeUnsupported');
    }
    if (item.byteLength < 1 || item.byteLength > maxBytesOf(form, item.kind, capability)) {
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
        problem: $t(forms.length ? 'gainosChannels.publishing.reviewInvalid' : 'gainosChannels.publishing.unsupportedSelection'),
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
    const settings = provider === 'tiktok' && tiktokState.value?.accountId === accountIds[0]
      ? tiktokState.value
      : null;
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
    } else if ((provider === 'facebook' || provider === 'linkedin') && urlLike.test(publishText)) {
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
        const key = mediaIdentityKey(firstImg);
        if (!comp || comp.mediaKey !== key || comp.status === 'checking') {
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
      } else if (settings.mode !== 'ready') {
        problem = settings.errorText || $t(prefix + 'tiktokSettingsUnavailable');
      } else if (!privacyLevel && providerOptions.value.tiktok?.privacyLevel) {
        problem = $t(prefix + 'tiktokSettingsStale');
      } else if (!privacyLevel) {
        requirement = $t(prefix + 'privacyRequired');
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

// 账号可发布性会自动变化。它可以收窄当前可选的目标，但不能把待核实的创建请求变成新稿。
function applyAccountRefresh(update: () => void) {
  const previous = applyingAccountRefresh;
  applyingAccountRefresh = true;
  try {
    update();
  } finally {
    applyingAccountRefresh = previous;
  }
}

watch([
  text, customText, sharedMedia, mediaOverrides, selectedForms, pinnedForms, providerOptions,
  reviewed.evidenceDraftId, () => JSON.stringify([...selected.value].sort()),
], () => {
  if (!applyingAccountRefresh) draftEditRevision.value += 1;
}, { flush: 'sync' });
watch(customText, () => reviewed.invalidate(), { deep: true, flush: 'sync' });
watch([reviewed.identity, reviewed.evidenceDraftId, () => JSON.stringify(selected.value)], () => {
  intent.value = null;
  confirming.value = false;
}, { flush: 'sync' });
watch([reviewed.identity, () => socialPublishQueue.sessionInvalidated], ([identity, invalidated], [priorIdentity]) => {
  // 工作空间或登录身份变化时立即失效旧草稿上下文、正文、素材、上传缓存与异步请求（N2）
  composerGeneration += 1;
  accountReads.abort();
  accountReads = new AbortController();
  pendingAccounts = undefined;
  pendingRefresh = undefined;
  autoSelectSingle = true;
  accounts.value = [];
  accountError.value = '';
  notice.value = '';
  actionError.value = '';
  intent.value = null;
  confirming.value = false;
  ready.value = false;
  draftLoadAbort?.abort();
  draftLoadAbort = null;
  draftLoadSeq += 1;
  loadingDraft.value = false;
  savingDraft.value = false;
  draftConflictOpen.value = false;
  conflictDraftId = undefined;
  activeDraft.value = null;
  draftMode.value = 'none';
  draftDegradedNotices.value = [];
  lastSavedSignature.value = '';
  pendingCreateIdempotency.value = null;
  draftUploadCache = new WeakMap();
  reviewed.clear();
  text.value = '';
  selected.value = [];
  manualSelection.value = false;
  customText.value = {};
  selectedForms.value = {};
  pinnedForms.value = {};
  providerOptions.value = {};
  clearAllMedia();
  igProbeSeq += 1;
  igCompliance.value = null;
  disposeIgCropSession();
  tiktokRequest?.abort();
  tiktokState.value = null;
  if (priorIdentity && priorIdentity !== identity) stripDraftQuery();
  if (invalidated) accountReads.abort();
  else if (identity) void ensureLoaded();
}, { flush: 'sync' });

watch(() => socialPublishQueue.sessionChecking, (checking) => {
  if (checking) {
    // 登录尝试并不意味着身份一定切换。保留当前编辑内容、附件、已上传素材和待核实的创建凭据。
    composerGeneration += 1;
    accountReads.abort();
    pendingAccounts = undefined;
    pendingRefresh = undefined;
    tiktokRequest?.abort();
    draftLoadAbort?.abort();
    draftLoadSeq += 1;
    loadingDraft.value = false;
    savingDraft.value = false;
    confirming.value = false;
    return;
  }
  if (socialPublishQueue.sessionInvalidated || !reviewed.identity.value) return;
  accountReads = new AbortController();
  void ensureLoaded();
  void refresh();
  if (tiktokSelectedAccount.value) void loadTikTokSettings(tiktokSelectedAccount.value.id, true);
  const pendingImage = activeInstagramImage.value;
  if (pendingImage?.source === 'stored' && igCompliance.value?.status === 'checking') {
    void inspectInstagramMedia(pendingImage, !hasCustomMedia('instagram'), false);
  }
}, { flush: 'sync' });

// R1：不再以 isAdmin 拦截发帖按钮，成员与管理员均可直接核对并发布。
const canReview = computed(() => !reviewed.edited.value && publishing.value && selectedAccounts.value.length > 0
  && socialPublishQueue.sessionReady
  && selectedAccounts.value.length === selected.value.length
  && selectedAccounts.value.length <= selectionLimit && panels.value.length > 0
  && panels.value.every((panel) => !panel.problem && !panel.requirement
    && !panel.probing && panel.currentForm !== null) && !editorLocked.value);

function targetDisabled(account: ChannelAccount) {
  if (editorLocked.value) return true;
  if (selected.value.includes(account.id)) return false;
  if (selected.value.length >= selectionLimit) return true;
  const providerCount = selectedAccounts.value.filter(({ provider }) => provider === account.provider).length;
  return providerCount >= maxTargetsOf(account.provider);
}

function toggleAccount(accountId: string) {
  if (editorLocked.value) return;
  if (selected.value.includes(accountId)) {
    manualSelection.value = true;
    selected.value = selected.value.filter((id) => id !== accountId);
    return;
  }
  const account = accountById(accountId);
  if (!account || targetDisabled(account)) return;
  manualSelection.value = true;
  selected.value = [...selected.value, accountId];
  if (publishingProvider(account.provider)) {
    activeProvider.value = account.provider;
  }
}

function selectAllAvailable() {
  if (editorLocked.value) return;
  manualSelection.value = true;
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
  if (editorLocked.value) return;
  selected.value = [];
}

function skipPlatform(provider: PublishingProvider) {
  if (editorLocked.value) return;
  const toRemove = new Set(connected.value.filter((a) => a.provider === provider).map((a) => a.id));
  selected.value = selected.value.filter((id) => !toRemove.has(id));
}

function pruneTargets() {
  if (socialPublishQueue.sessionChecking || socialPublishQueue.sessionInvalidated) return;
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
  if (!next.length && !selected.value.length && !activeDraft.value && autoSelectSingle && connected.value.length === 1) {
    next = [connected.value[0]!.id];
  }
  if (connected.value.length) autoSelectSingle = false;
  if (next.length !== selected.value.length || next.some((id, index) => id !== selected.value[index])) {
    applyAccountRefresh(() => { selected.value = next; });
  }
}

watch(connected, pruneTargets);
watch(providers, pruneTargets);

const accountError = ref('');
const settings = ref<HTMLElement>();

async function focusPlatformSettings(provider: PublishingProvider) {
  activeProvider.value = provider;
  await nextTick();
  const button = settings.value?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
  button?.focus({ preventScroll: true });
  button?.scrollIntoView({ block: 'center' });
}

async function readAccounts(signal: AbortSignal) {
  try {
    const next = await channelsApi.accounts({ signal });
    if (signal.aborted) return;
    accountError.value = '';
    const current = new Map(accounts.value.map((account) => [account.id, account]));
    accounts.value = next.map((account) => {
      const previous = current.get(account.id);
      return previous && previous.resourceVersion > account.resourceVersion ? previous : account;
    });
  } catch (error) {
    if (!signal.aborted) accountError.value = channelError(error);
  }
}

function refreshAccounts() {
  const { signal } = accountReads;
  if (!reviewed.identity.value || socialPublishQueue.sessionChecking || socialPublishQueue.sessionInvalidated || signal.aborted) return Promise.resolve();
  pendingAccounts ??= readAccounts(signal).finally(() => {
    if (!signal.aborted) pendingAccounts = undefined;
  });
  return pendingAccounts;
}

function refresh() {
  const { signal } = accountReads;
  if (!reviewed.identity.value || socialPublishQueue.sessionChecking || socialPublishQueue.sessionInvalidated || signal.aborted) return Promise.resolve();
  pendingRefresh ??= Promise.all([refreshCapabilities(true), refreshAccounts()]).then(() => {
    if (!signal.aborted) {
      pendingRefresh = undefined;
      ready.value = true;
    }
  });
  return pendingRefresh;
}

useChannelRefresh(refresh, async (event) => {
  if (event.resourceType !== 'channel_account') return;
  const { signal } = accountReads;
  // 事件可能晚于正在读取的快照。先核对返回版本，未覆盖的变更共用下一次读取。
  if (pendingAccounts) await pendingAccounts;
  if (signal.aborted) return;
  const known = accountById(event.resourceId);
  if (!known || known.resourceVersion < event.version) void refreshAccounts();
}, { initialLoadFor: reviewed.identity });

// —— 共用素材与分平台素材管理 ——

function setMediaOverride(provider: PublishingProvider, next: SelectedMedia[]) {
  mediaOverrides.value = { ...mediaOverrides.value, [provider]: next };
}

function clearMediaOverride(provider: PublishingProvider) {
  probeTokens[provider] = (probeTokens[provider] ?? 0) + 1;
  for (const item of mediaOverrides.value[provider] ?? []) revokeMediaUrl(item);
  const next = { ...mediaOverrides.value };
  delete next[provider];
  mediaOverrides.value = next;
  probing.value = { ...probing.value, [provider]: false };
}

function clearSharedMedia() {
  sharedProbeToken += 1;
  for (const item of sharedMedia.value) revokeMediaUrl(item);
  sharedMedia.value = [];
  sharedMediaError.value = '';
  sharedProbing.value = false;
}

function clearAllMedia() {
  clearSharedMedia();
  // 未读完的新视频尚未进入覆盖列表，也要使对应探测失效。
  for (const provider of publishingProviders) {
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
  if (editorLocked.value) return;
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

function sharedVideoDurationError(durationSec: number): string {
  const selectedProviders = new Set(selectedAccounts.value.map((account) => account.provider));
  const ranges = providers.value.flatMap((capability) => {
    const provider = capability.provider;
    if (!publishingProvider(provider) || (selectedProviders.size && !selectedProviders.has(provider))) return [];
    if (hasCustomMedia(provider)) return [];
    return enabledForms(capability)
      .filter((form) => form.contentType === 'video'
        && (!pinnedForms.value[provider] || selectedForms.value[provider] === form.form))
      .map((form) => ({
        min: videoDurationBase(form, capability).min,
        max: effectiveVideoMaxSeconds(provider, form, capability),
      }));
  });
  // 保留可用于部分平台的素材，各平台仍在核对时分别校验。没有适用平台时允许先存草稿。
  if (!ranges.length || ranges.some(({ min, max }) => durationSec >= min && durationSec <= max)) return '';
  const { min, max } = ranges[0]!;
  return $t('gainosChannels.publishing.videoDurationOutOfRange', {
    min: formatSeconds(min),
    max: formatSeconds(max),
  });
}

async function handleSharedFiles(files: File[]) {
  if (!files.length || editorLocked.value) return;
  const token = ++sharedProbeToken;
  sharedProbing.value = false;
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
    if (first.size > defaultMaxVideoBytes) {
      sharedMediaError.value = $t('gainosChannels.publishing.mediaSizeUnsupported', { max: byteLabel(defaultMaxVideoBytes) });
      return;
    }
    // 新视频通过探测后才替换可用素材，后一次拖入会使前一次探测失效。
    sharedProbing.value = true;
    try {
      const info = await probeVideo(first);
      if (token !== sharedProbeToken) return;
      const durationError = sharedVideoDurationError(info.durationSec);
      if (durationError) {
        sharedMediaError.value = durationError;
        return;
      }
      const item = createLocalMedia(first, 'video', info);
      sharedMedia.value.forEach(revokeMediaUrl);
      sharedMedia.value = [item];
      // 若用户未手动固定形态，同步让支持视频的已选平台切换到视频形态
      autoAlignFormsForSharedMedia('video');
    } catch {
      if (token !== sharedProbeToken) return;
      sharedMediaError.value = $t('gainosChannels.publishing.videoProbeFailed');
    } finally {
      if (token === sharedProbeToken) sharedProbing.value = false;
    }
    return;
  }

  // 图片共用素材（最多 4 张，与之前选过的视频互斥）
  const existing = sharedMedia.value.every((m) => m.kind === 'image') ? [...sharedMedia.value] : [];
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
    accepted.push(createLocalMedia(file, 'image'));
  }
  if (accepted.length) {
    if (sharedMedia.value.some((m) => m.kind === 'video')) clearSharedMedia();
    sharedMedia.value = [...existing, ...accepted];
    autoAlignFormsForSharedMedia('image');
  }
}

function autoAlignFormsForSharedMedia(kind: PublishMediaKind) {
  const targetContentType: PublishContentType = kind === 'video' ? 'video' : 'photos';
  const next = { ...selectedForms.value };
  for (const provider of publishingProviders) {
    if (!selectedAccounts.value.some((account) => account.provider === provider)) continue;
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
  if (editorLocked.value) return;
  const files = [...(event.dataTransfer?.files ?? [])];
  void handleSharedFiles(files);
}

function removeSharedMediaAt(index: number) {
  if (editorLocked.value) return;
  sharedProbeToken += 1;
  sharedProbing.value = false;
  if (sharedMedia.value[index]?.kind === 'video') {
    clearSharedMedia();
    return;
  }
  const list = [...sharedMedia.value];
  const [removed] = list.splice(index, 1);
  if (removed) revokeMediaUrl(removed);
  sharedMedia.value = list;
  sharedMediaError.value = '';
}

function choosePlatformMedia(panel: PanelView, event: Event) {
  const form = panel.currentForm;
  const input = event.target as HTMLInputElement;
  const files = [...(input.files ?? [])];
  input.value = '';
  if (!form || !files.length || editorLocked.value) return;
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
    accepted.push(createLocalMedia(file, 'image'));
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
  const key = mediaIdentityKey(active);
  if (active.igCropped) {
    igCompliance.value = { mediaKey: key, status: 'compliant' };
    return;
  }
  if (igCompliance.value?.mediaKey !== key) {
    void inspectInstagramMedia(active, !hasCustomMedia('instagram'), false);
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
  if (selectedIg || socialPublishQueue.sessionChecking) return;
  igProbeSeq += 1;
  igCompliance.value = null;
  probing.value = { ...probing.value, instagram: false };
  disposeIgCropSession();
});

async function inspectInstagramImage(
  file: File,
  fromShared: boolean,
  autoOpenCrop = true,
  overrideMediaKey?: string,
  expectedActiveKey?: string,
) {
  const seq = ++igProbeSeq;
  const mediaKey = overrideMediaKey ?? '';
  const isCurrentTarget = () => {
    if (seq !== igProbeSeq || !hasInstagramSelected.value) return false;
    if (!expectedActiveKey) return true;
    const active = activeInstagramImage.value;
    return Boolean(active && mediaIdentityKey(active) === expectedActiveKey);
  };
  if (file.size < 1) {
    if (isCurrentTarget()) {
      igCompliance.value = { error: $t('gainosChannels.publishing.mediaEmpty'), mediaKey, status: 'error' };
      setMediaError('instagram', $t('gainosChannels.publishing.mediaEmpty'));
    }
    return;
  }
  clearMediaError('instagram');
  igCompliance.value = { mediaKey, status: 'checking' };
  probing.value = { ...probing.value, instagram: true };
  try {
    const probed = await probeImageFile(file);
    if (!isCurrentTarget()) {
      URL.revokeObjectURL(probed.objectUrl);
      return;
    }
    const assessment = assessInstagramImage(file.type, file.size, probed.width, probed.height);
    if (assessment.compliant) {
      if (fromShared) {
        igCompliance.value = { mediaKey: mediaKey || probed.objectUrl, status: 'compliant' };
        URL.revokeObjectURL(probed.objectUrl);
      } else {
        clearMediaOverride('instagram');
        const nextItem = createLocalMedia(file, 'image', {
          height: probed.height,
          url: probed.objectUrl,
          width: probed.width,
        });
        setMediaOverride('instagram', [nextItem]);
        igCompliance.value = { mediaKey: mediaIdentityKey(nextItem), status: 'compliant' };
      }
      return;
    }
    igCompliance.value = { mediaKey: mediaKey || probed.objectUrl, status: 'needs_crop' };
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
      fromShared,
      img: probed.img,
      originalFile: file,
      originalUrl: probed.objectUrl,
      preset: initialPreset,
      rendered: null,
      rendering: true,
      sourceMediaKey: expectedActiveKey || mediaKey,
    };
    await regenerateIgCropPreview(initialPreset, 'center');
  } catch {
    if (!isCurrentTarget()) return;
    const msg = $t('gainosChannels.publishing.igCropLoadFailed');
    igCompliance.value = { error: msg, mediaKey, status: 'error' };
    setMediaError('instagram', msg);
  } finally {
    if (seq === igProbeSeq) {
      probing.value = { ...probing.value, instagram: false };
    }
  }
}

/** 支持本地 File 与草稿已存素材的 Instagram 合规检查：已存合规图直接利用服务端尺寸通过，需裁剪时再按需拉取原图。 */
async function inspectInstagramMedia(item: SelectedMedia, fromShared: boolean, autoOpenCrop = true) {
  if (socialPublishQueue.sessionChecking || socialPublishQueue.sessionInvalidated) return;
  const key = mediaIdentityKey(item);
  // B3：任何切换或重新探查前先使前序异步拉取/解析失效
  const seq = ++igProbeSeq;
  if (item.available === false) {
    probing.value = { ...probing.value, instagram: false };
    igCompliance.value = { error: $t('gainosChannels.publishing.draftAssetUnavailable'), mediaKey: key, status: 'error' };
    return;
  }
  if (item.source === 'local' && item.file) {
    await inspectInstagramImage(item.file, fromShared, autoOpenCrop, key, key);
    return;
  }
  if (item.width && item.height) {
    const assessment = assessInstagramImage(item.mimeType, item.byteLength, item.width, item.height);
    if (assessment.compliant) {
      probing.value = { ...probing.value, instagram: false };
      igCompliance.value = { mediaKey: key, status: 'compliant' };
      return;
    }
    if (!autoOpenCrop) {
      probing.value = { ...probing.value, instagram: false };
      igCompliance.value = { mediaKey: key, status: 'needs_crop' };
      return;
    }
  }
  igCompliance.value = { mediaKey: key, status: 'checking' };
  probing.value = { ...probing.value, instagram: true };
  const { signal } = accountReads;
  try {
    const resp = await fetch(item.url, { credentials: 'same-origin', signal });
    if (!resp.ok) throw new Error('fetch failed');
    const blob = await resp.blob();
    const active = activeInstagramImage.value;
    if (signal.aborted || seq !== igProbeSeq || !hasInstagramSelected.value || !active || mediaIdentityKey(active) !== key) {
      return;
    }
    const file = new File([blob], item.fileName, { type: item.mimeType || blob.type || 'image/jpeg' });
    await inspectInstagramImage(file, true, autoOpenCrop, key, key);
  } catch {
    if (signal.aborted || seq !== igProbeSeq) return;
    const msg = $t('gainosChannels.publishing.igCropLoadFailed');
    igCompliance.value = { error: msg, mediaKey: key, status: 'error' };
    setMediaError('instagram', msg);
    probing.value = { ...probing.value, instagram: false };
  }
}

/** 统一响应 Instagram 当前实际生效图片（含先传图再全选、删首图补位、恢复共享、草稿导入等所有入口）。 */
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
  if (socialPublishQueue.sessionChecking) return;
  // B3：无论新图是否已裁剪或命中快速分支，先失效旧探测并清理不匹配的旧裁剪窗
  igProbeSeq += 1;
  probing.value = { ...probing.value, instagram: false };
  const nextKey = item ? mediaIdentityKey(item) : '';
  if (igCropSession.value && (!nextKey || (igCropSession.value.sourceMediaKey && igCropSession.value.sourceMediaKey !== nextKey))) {
    disposeIgCropSession();
  }
  if (!item) {
    igCompliance.value = null;
    return;
  }
  if (item.igCropped) {
    igCompliance.value = { mediaKey: nextKey, status: 'compliant' };
    return;
  }
  if (igCompliance.value?.mediaKey === nextKey && igCompliance.value.status !== 'error') {
    return;
  }
  // 草稿导入的已存素材先静默评估合规状态，不合规时由卡片「打开裁剪预览」显式触发，避免导入即弹窗打断
  const autoOpen = item.source === 'local';
  void inspectInstagramMedia(item, !hasCustomMedia('instagram'), autoOpen);
}, { immediate: true });

function reopenInstagramCrop() {
  if (editorLocked.value) return;
  const item = activeInstagramImage.value;
  if (!item || item.igCropped) return;
  void inspectInstagramMedia(item, !hasCustomMedia('instagram'), true);
}

function confirmIgCropCopy() {
  if (editorLocked.value) return;
  const session = igCropSession.value;
  if (!session?.rendered) return;
  // B3：确认写入前再次校验目标图片身份未失效，防止已移除图片重新进入发布列表
  if (!hasInstagramSelected.value) {
    disposeIgCropSession();
    return;
  }
  if (session.fromShared && session.sourceMediaKey) {
    const active = activeInstagramImage.value;
    if (!active || mediaIdentityKey(active) !== session.sourceMediaKey) {
      disposeIgCropSession();
      return;
    }
  }
  const copy = session.rendered;
  session.rendered = null;
  disposeIgCropSession();
  clearMediaOverride('instagram');
  const nextItem = createLocalMedia(copy.file, 'image', {
    height: copy.height,
    igCropped: true,
    url: copy.previewUrl,
    width: copy.width,
  });
  setMediaOverride('instagram', [nextItem]);
  igCompliance.value = { mediaKey: mediaIdentityKey(nextItem), status: 'compliant' };
  clearMediaError('instagram');
}

async function chooseVideo(panel: PanelView, form: PlatformPublishForm, file: File) {
  if (editorLocked.value) return;
  const capability = panel.capability;
  const provider = panel.provider;
  const token = (probeTokens[provider] ?? 0) + 1;
  probeTokens[provider] = token;
  probing.value = { ...probing.value, [provider]: false };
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
  clearMediaError(provider);
  probing.value = { ...probing.value, [provider]: true };
  try {
    const info = await probeVideo(file);
    if (probeTokens[provider] !== token) return;
    const { min } = videoDurationBase(form, capability);
    const max = effectiveVideoMaxSeconds(provider, form, capability);
    if (info.durationSec < min || info.durationSec > max) {
      setMediaError(provider, $t(prefix + 'videoDurationOutOfRange', {
        max: formatSeconds(max),
        min: formatSeconds(min),
      }));
      return;
    }
    const item = createLocalMedia(file, 'video', info);
    mediaOverrides.value[provider]?.forEach(revokeMediaUrl);
    setMediaOverride(provider, [item]);
  } catch {
    if (probeTokens[provider] !== token) return;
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
  if (editorLocked.value) return;
  probeTokens[provider] = (probeTokens[provider] ?? 0) + 1;
  probing.value = { ...probing.value, [provider]: false };
  if (!hasCustomMedia(provider)) {
    // 若用户删除的是继承来的公共素材，转成该平台单独覆写（移出此张），不影响其它平台
    const base = activePanel.value?.provider === provider ? activePanel.value.media : [];
    const cloned = base
      .filter((_, idx) => idx !== index)
      .map((item) => cloneSelectedMedia(item));
    setMediaOverride(provider, cloned);
    clearMediaError(provider);
    return;
  }
  const list = [...(mediaOverrides.value[provider] ?? [])];
  const [removed] = list.splice(index, 1);
  if (removed) revokeMediaUrl(removed);
  setMediaOverride(provider, list);
  clearMediaError(provider);
}

function movePlatformMedia(provider: PublishingProvider, index: number, delta: -1 | 1) {
  if (!hasCustomMedia(provider)) {
    const base = activePanel.value?.provider === provider ? activePanel.value.media : [];
    const cloned = base.map((item) => cloneSelectedMedia(item));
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
        && before.accountVersions.join() === platform.accountVersions.join()
        && JSON.stringify(before.options) === JSON.stringify(platform.options)
        && before.media.length === platform.media.length
        && before.media.every((item, mediaIndex) => {
          const next = platform.media[mediaIndex];
          return Boolean(next && mediaIdentityKey(item) === mediaIdentityKey(next));
        });
    });
}

function currentPlatforms(): PlatformIntent[] {
  return panels.value.map((panel) => ({
    accountIds: [...panel.accountIds],
    accountVersions: panel.accountIds.map((id) => accountById(id)?.resourceVersion),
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
      key: newAttemptId(),
      platforms,
      uploads: new Map(),
    };
  }
  actionError.value = '';
  notice.value = '';
  confirming.value = true;
}

function resetAfterPublish() {
  composerGeneration += 1;
  text.value = '';
  manualSelection.value = false;
  clearAllMedia();
  customText.value = {};
  selectedForms.value = {};
  pinnedForms.value = {};
  providerOptions.value = {};
  reviewed.clear();
  intent.value = null;
  confirming.value = false;
  draftConflictOpen.value = false;
  conflictDraftId = undefined;
  actionError.value = '';
  notice.value = '';
  igProbeSeq += 1;
  disposeIgCropSession();
  igCompliance.value = null;
  activeDraft.value = null;
  draftMode.value = 'none';
  draftDegradedNotices.value = [];
  lastSavedSignature.value = '';
  pendingCreateIdempotency.value = null;
  draftUploadCache = new WeakMap();
}

/** 冻结发布意图并交由全局后台发布队列执行：立即关闭弹窗释放焦点，不阻断用户继续操作。 */
function confirmPublish() {
  const value = intent.value;
  if (!value || !confirming.value || busy.value) return;
  if (!canReview.value || !sameIntent(value, currentPlatforms())) {
    confirming.value = false;
    actionError.value = $t('gainosChannels.publishing.reviewInvalid');
    return;
  }
  const hadDraft = Boolean(activeDraft.value);
  const previewText = value.commonText || value.platforms.find((p) => p.text)?.text || '';
  for (const { media } of value.platforms) {
    for (const { file } of media) {
      const cached = file && draftUploadCache.get(file);
      if (file && cached) value.uploads.set(file, { ...cached });
    }
  }
  socialPublishQueue.enqueue({
    commonText: value.commonText,
    evidenceDraftId: value.evidenceDraftId,
    idempotencyKey: value.key,
    platforms: value.platforms.map((platform) => ({
      accountIds: [...platform.accountIds],
      media: platform.media.map((item) => ({
        assetId: item.assetId,
        durationSec: item.durationSec,
        file: item.file,
        height: item.height,
        kind: item.kind,
        width: item.width,
      })),
      options: { ...platform.options },
      provider: platform.provider,
    })),
    previewText,
    uploads: value.uploads,
  });
  confirming.value = false;
  actionError.value = '';
  resetAfterPublish();
  feedback.message.success(
    hadDraft ? $t('gainosChannels.publishing.bgStartedKeepDraft') : $t('gainosChannels.publishing.bgStarted'),
  );
}

// —— 草稿箱保存、更新、冲突处理与导入还原 ——

async function ensureUploadedAssetId(item: SelectedMedia, saveGen: number, checked: Set<File>): Promise<string> {
  if (saveGen !== composerGeneration) throw new Error('SESSION_CHANGED');
  if (item.available === false) {
    throw localError($t('gainosChannels.publishing.draftAssetUnavailable'));
  }
  return socialPublishQueue.uploadMediaOnce(draftUploadCache, item, accountReads.signal, checked);
}

function buildDraftEditorState(): PublishDraftEditorState {
  const snapshots: Record<string, DraftAccountSnapshot> = {};
  for (const accId of selected.value) {
    const acc = accountById(accId);
    if (acc) {
      snapshots[accId] = { displayName: acc.displayName, provider: acc.provider };
    } else if (activeDraft.value?.editorState.targetAccountSnapshots[accId]) {
      snapshots[accId] = activeDraft.value.editorState.targetAccountSnapshots[accId]!;
    }
  }
  const cleanOptions: Partial<Record<ChannelProvider, PublishOptionsMap>> = {};
  for (const provider of Object.keys(providerOptions.value) as PublishingProvider[]) {
    const raw = providerOptions.value[provider];
    if (!raw) continue;
    const defaults = defaultOptions(provider);
    if (JSON.stringify(raw) !== JSON.stringify(defaults)) {
      cleanOptions[provider] = { ...raw };
    }
  }
  const cleanCustomText: Partial<Record<ChannelProvider, string>> = {};
  for (const provider of Object.keys(customText.value) as PublishingProvider[]) {
    if (Object.prototype.hasOwnProperty.call(customText.value, provider)) {
      cleanCustomText[provider] = customText.value[provider] ?? '';
    }
  }
  const cleanForms: Partial<Record<ChannelProvider, string>> = {};
  for (const provider of Object.keys(selectedForms.value) as PublishingProvider[]) {
    const formKey = selectedForms.value[provider];
    if (formKey) cleanForms[provider] = formKey;
  }
  const cleanPinned: Partial<Record<ChannelProvider, boolean>> = {};
  for (const provider of Object.keys(pinnedForms.value) as PublishingProvider[]) {
    if (pinnedForms.value[provider]) cleanPinned[provider] = true;
  }
  return {
    customText: cleanCustomText,
    ...(reviewed.evidenceDraftId.value ? { evidenceDraftId: reviewed.evidenceDraftId.value } : {}),
    mediaOverrideProviders: Object.keys(mediaOverrides.value) as ChannelProvider[],
    pinnedForms: cleanPinned,
    providerOptions: cleanOptions,
    selectedForms: cleanForms,
    targetAccountIds: [...selected.value],
    targetAccountSnapshots: snapshots,
  };
}

function upgradeMediaFromSavedDraft(saved: PublishDraft, submittedSlotKeys: Map<string, string>) {
  const bySlot = new Map<string, PublishDraftAsset>();
  for (const asset of saved.assets) {
    bySlot.set(`${asset.scope}:${asset.provider}:${asset.position}`, asset);
  }
  const toStored = (item: SelectedMedia, slotKey: string): SelectedMedia => {
    const slot = bySlot.get(slotKey);
    const prevKey = mediaIdentityKey(item);
    // B1：仅当当前位置上的素材身份与提交快照一致时才原地升级，绝不误覆盖并发修改后的素材
    if (!slot || submittedSlotKeys.get(slotKey) !== prevKey) return item;
    if (item.file) draftUploadCache.delete(item.file);
    const next: SelectedMedia = {
      assetId: slot.assetId,
      available: slot.available,
      byteLength: slot.byteLength ?? item.byteLength,
      durationSec: slot.durationMs === null ? item.durationSec : slot.durationMs / 1000,
      fileName: slot.fileName || item.fileName,
      height: slot.height ?? item.height,
      igCropped: slot.igCropped || item.igCropped,
      kind: slot.kind ?? item.kind,
      mimeType: slot.mimeType || item.mimeType,
      source: 'stored',
      url: slot.previewUrl,
      width: slot.width ?? item.width,
    };
    const nextKey = mediaIdentityKey(next);
    if (igCompliance.value && igCompliance.value.mediaKey === prevKey) {
      igCompliance.value = { ...igCompliance.value, mediaKey: nextKey };
    }
    revokeMediaUrl(item);
    return next;
  };

  sharedMedia.value = sharedMedia.value.map((item, idx) =>
    toStored(item, `shared::${idx}`),
  );
  const nextOverrides: Partial<Record<PublishingProvider, SelectedMedia[]>> = {};
  for (const provider of Object.keys(mediaOverrides.value) as PublishingProvider[]) {
    const list = mediaOverrides.value[provider] ?? [];
    nextOverrides[provider] = list.map((item, idx) =>
      toStored(item, `override:${provider}:${idx}`),
    );
  }
  mediaOverrides.value = nextOverrides;
}

async function executeSaveDraft(mode: 'create' | 'update') {
  if (!canSaveDraft.value) return;
  const saveGen = composerGeneration;
  const { signal } = accountReads;
  const checked = new Set<File>();
  const submittedSignature = computeEditorSignature();
  const submittedRevision = draftEditRevision.value;
  const submittedShared = [...sharedMedia.value];
  const submittedOverrides = Object.entries(mediaOverrides.value).map(([p, list]) => [
    p as PublishingProvider,
    [...(list ?? [])],
  ] as const);
  const submittedSlotKeys = new Map<string, string>();
  submittedShared.forEach((item, idx) => submittedSlotKeys.set(`shared::${idx}`, mediaIdentityKey(item)));
  for (const [provider, list] of submittedOverrides) {
    list.forEach((item, idx) => submittedSlotKeys.set(`override:${provider}:${idx}`, mediaIdentityKey(item)));
  }
  const targetDraftId = mode === 'update' ? activeDraft.value?.draftId : undefined;
  const targetVersion = mode === 'update' ? activeDraft.value?.resourceVersion : undefined;
  const submittedCommonText = text.value;
  const submittedEditorState = buildDraftEditorState();

  savingDraft.value = true;
  actionError.value = '';
  try {
    const draftAssets: SavePublishDraftAssetInput[] = [];
    for (let i = 0; i < submittedShared.length; i += 1) {
      const item = submittedShared[i]!;
      const assetId = await ensureUploadedAssetId(item, saveGen, checked);
      if (saveGen !== composerGeneration) return;
      draftAssets.push({
        assetId,
        fileName: item.fileName,
        igCropped: item.igCropped === true,
        position: i,
        scope: 'shared',
      });
    }
    for (const [provider, list] of submittedOverrides) {
      for (let i = 0; i < list.length; i += 1) {
        const item = list[i]!;
        const assetId = await ensureUploadedAssetId(item, saveGen, checked);
        if (saveGen !== composerGeneration) return;
        draftAssets.push({
          assetId,
          fileName: item.fileName,
          igCropped: item.igCropped === true,
          position: i,
          provider,
          scope: 'override',
        });
      }
    }

    const payload: SavePublishDraftInput = {
      assets: draftAssets,
      commonText: submittedCommonText,
      editorState: submittedEditorState,
    };

    let saved: PublishDraft;
    if (mode === 'update' && targetDraftId && targetVersion !== undefined) {
      saved = await channelsApi.drafts.update(targetDraftId, {
        ...payload,
        expectedResourceVersion: targetVersion,
      }, { signal });
      if (saveGen !== composerGeneration) return;
      const untouchedDuringSave = computeEditorSignature() === submittedSignature;
      upgradeMediaFromSavedDraft(saved, submittedSlotKeys);
      activeDraft.value = saved;
      draftMode.value = 'edit';
      if (untouchedDuringSave) {
        lastSavedSignature.value = computeEditorSignature();
      }
      feedback.message.success($t('gainosChannels.publishing.draftUpdated'));
    } else {
      const wasSendOrEdit = Boolean(activeDraft.value);
      // 冻结首次请求。账号名称、健康状态和目标上限刷新不会替用户改写草稿。
      if (pendingCreateIdempotency.value?.revision !== submittedRevision) {
        pendingCreateIdempotency.value = {
          key: newAttemptId(),
          payload: JSON.parse(JSON.stringify(payload)) as SavePublishDraftInput,
          revision: submittedRevision,
        };
      }
      const pending = pendingCreateIdempotency.value;
      const replaced = draftAssets.some((asset, index) => asset.assetId !== pending.payload.assets[index]?.assetId);
      const request = replaced ? { ...pending.payload, assets: draftAssets } : pending.payload;
      try {
        saved = await channelsApi.drafts.create(request, pending.key, { signal });
      } catch (error) {
        if (saveGen !== composerGeneration) return;
        // 若原单已落库且后来被编辑，旧素材可能已回收。仅用原键和原快照读取已存在的版本。
        if (!replaced || channelErrorCode(error) !== 'IDEMPOTENCY_CONFLICT') throw error;
        saved = await channelsApi.drafts.create(pending.payload, pending.key, { signal });
      }
      if (saveGen !== composerGeneration) return;
      // 创建回执丢失后重试，服务端可能返回已被他人编辑的当前版本。不得将其标为本地编辑的基线。
      if (saved.resourceVersion > 1) {
        pendingCreateIdempotency.value = { ...pending, confirmed: true };
        conflictDraftId = saved.draftId;
        draftConflictOpen.value = true;
        return;
      }
      pendingCreateIdempotency.value = null;
      const untouchedDuringSave = computeEditorSignature() === submittedSignature;
      upgradeMediaFromSavedDraft(saved, submittedSlotKeys);
      activeDraft.value = saved;
      draftMode.value = 'edit';
      if (untouchedDuringSave) {
        lastSavedSignature.value = computeEditorSignature();
      }
      feedback.message.success(
        wasSendOrEdit
          ? $t('gainosChannels.publishing.draftSavedAsNew')
          : $t('gainosChannels.publishing.draftSaved'),
      );
    }
  } catch (error) {
    if (saveGen !== composerGeneration) return;
    const code = channelErrorCode(error);
    if (mode === 'create' && (code === 'DRAFT_VALIDATION_FAILED' || code === 'DRAFT_EMPTY')) {
      pendingCreateIdempotency.value = null;
    }
    if (mode === 'update' && code === 'PUBLISH_DRAFT_VERSION_CONFLICT') {
      conflictDraftId = targetDraftId;
      draftConflictOpen.value = true;
      return;
    }
    actionError.value = (error as LocalError)?.local ? (error as Error).message : channelError(error);
  } finally {
    if (saveGen === composerGeneration) savingDraft.value = false;
  }
}

function handleSaveDraftClick() {
  if (!canSaveDraft.value) return;
  if (draftMode.value === 'edit' && canOverwriteDraft.value && activeDraft.value) {
    void executeSaveDraft('update');
    return;
  }
  // 产品要求第 3 点：发送模式导入草稿后修改再保存，必须弹出二次确认，明确提示将新建草稿且不会覆盖原草稿
  if (draftMode.value === 'send' && activeDraft.value) {
    const generation = composerGeneration;
    feedback.confirm({
      cancelText: $t('gainosChannels.cancel'),
      content: $t('gainosChannels.publishing.draftSendSaveConfirmContent'),
      okText: $t('gainosChannels.publishing.draftSendSaveConfirmOk'),
      title: $t('gainosChannels.publishing.draftSendSaveConfirmTitle'),
      onOk: () => generation === composerGeneration && draftMode.value === 'send'
        ? executeSaveDraft('create')
        : undefined,
    });
    return;
  }
  void executeSaveDraft('create');
}

function handleSaveAsNewDraft() {
  if (!canSaveDraft.value) return;
  if (draftConflictOpen.value && pendingCreateIdempotency.value?.confirmed) pendingCreateIdempotency.value = null;
  draftConflictOpen.value = false;
  void executeSaveDraft('create');
}

function draftAssetToSelectedMedia(asset: PublishDraftAsset): SelectedMedia {
  return {
    assetId: asset.assetId,
    available: asset.available,
    byteLength: asset.byteLength ?? 0,
    durationSec: asset.durationMs === null ? undefined : asset.durationMs / 1000,
    fileName: asset.fileName || `${asset.kind || 'media'}-${asset.position + 1}`,
    height: asset.height ?? undefined,
    igCropped: asset.igCropped === true,
    kind: asset.kind === 'video' ? 'video' : 'image',
    mimeType: asset.mimeType || (asset.kind === 'video' ? 'video/mp4' : 'image/jpeg'),
    source: 'stored',
    url: asset.previewUrl,
    width: asset.width ?? undefined,
  };
}

function applyDraftToComposer(draft: PublishDraft, mode: 'edit' | 'send') {
  composerGeneration += 1;
  draftConflictOpen.value = false;
  conflictDraftId = undefined;
  pendingCreateIdempotency.value = null;
  clearAllMedia();
  draftUploadCache = new WeakMap();
  reviewed.clear();
  intent.value = null;
  confirming.value = false;
  actionError.value = '';
  notice.value = '';
  igCompliance.value = null;
  disposeIgCropSession();

  const state = draft.editorState;
  const warnings: string[] = [];

  // 1. 恢复目标账号（仅保留当前仍已连接且未达平台上限的账号，失效账号列出名称提示）
  const connectedMap = new Map(connected.value.map((acc) => [acc.id, acc]));
  const restoredIds: string[] = [];
  const missingNames: string[] = [];
  const countByProvider = new Map<string, number>();
  for (const id of state.targetAccountIds ?? []) {
    const live = connectedMap.get(id);
    if (!live) {
      const snap = state.targetAccountSnapshots?.[id];
      missingNames.push(snap ? `${snap.displayName} (${platformLabel(snap.provider)})` : $t('gainosChannels.targetUnknown'));
      continue;
    }
    const used = countByProvider.get(live.provider) ?? 0;
    if (used >= maxTargetsOf(live.provider) || restoredIds.length >= selectionLimit) {
      missingNames.push(`${live.displayName} (${platformLabel(live.provider)})`);
      continue;
    }
    restoredIds.push(id);
    countByProvider.set(live.provider, used + 1);
  }
  autoSelectSingle = false;
  selected.value = restoredIds;
  if (missingNames.length) {
    warnings.push($t('gainosChannels.publishing.draftDegradedAccounts', { accounts: missingNames.join('、') }));
  }

  // 2. 恢复正文、分平台正文、形态与平台选项
  text.value = draft.commonText ?? '';
  const nextCustomText: Partial<Record<PublishingProvider, string>> = {};
  for (const [p, val] of Object.entries(state.customText ?? {})) {
    if (publishingProvider(p) && typeof val === 'string') nextCustomText[p] = val;
  }
  customText.value = nextCustomText;

  const nextForms: Partial<Record<PublishingProvider, string>> = {};
  for (const [p, formKey] of Object.entries(state.selectedForms ?? {})) {
    if (publishingProvider(p) && typeof formKey === 'string' && formKey) nextForms[p] = formKey;
  }
  selectedForms.value = nextForms;

  const nextPinned: Partial<Record<PublishingProvider, boolean>> = {};
  for (const [p, flag] of Object.entries(state.pinnedForms ?? {})) {
    if (publishingProvider(p) && flag === true) nextPinned[p] = true;
  }
  pinnedForms.value = nextPinned;

  const nextOptions: Partial<Record<PublishingProvider, PublishOptionsMap>> = {};
  for (const [p, opts] of Object.entries(state.providerOptions ?? {})) {
    if (publishingProvider(p) && opts && typeof opts === 'object') {
      nextOptions[p] = { ...defaultOptions(p), ...opts };
    }
  }
  providerOptions.value = nextOptions;

  // 3. 恢复共用素材与分平台素材覆盖（零重复上传）
  const shared = draft.assets
    .filter((a) => a.scope === 'shared')
    .sort((a, b) => a.position - b.position)
    .map(draftAssetToSelectedMedia);
  sharedMedia.value = shared;

  const nextOverrides: Partial<Record<PublishingProvider, SelectedMedia[]>> = {};
  for (const p of state.mediaOverrideProviders ?? []) {
    if (publishingProvider(p)) nextOverrides[p] = [];
  }
  for (const asset of [...draft.assets].sort((a, b) => a.position - b.position)) {
    if (asset.scope === 'override' && publishingProvider(asset.provider)) {
      const list = nextOverrides[asset.provider] ?? [];
      list.push(draftAssetToSelectedMedia(asset));
      nextOverrides[asset.provider] = list;
    }
  }
  mediaOverrides.value = nextOverrides;

  const unavailableCount = draft.assets.filter((a) => !a.available).length;
  if (unavailableCount > 0) {
    warnings.push($t('gainosChannels.publishing.draftDegradedAssets', { count: unavailableCount }));
  }

  // 4. 复核文稿引用仅在当前用户可用选项中核实匹配时恢复，否则保留正文不静默转移背书
  if (state.evidenceDraftId) {
    const matched = reviewed.options.value.find((opt) => opt.id === state.evidenceDraftId);
    const hasOverrides = restoredIds.some((id) => {
      const account = connectedMap.get(id);
      return account && publishingProvider(account.provider) && hasCustomText(account.provider);
    });
    if (matched && !hasOverrides && matched.text.normalize('NFC').trim() === content.value) {
      reviewed.choose(matched.id);
    } else {
      warnings.push($t('gainosChannels.publishing.draftDegradedEvidence'));
    }
  }

  activeDraft.value = draft;
  draftMode.value = mode;
  draftDegradedNotices.value = warnings;
  lastSavedSignature.value = computeEditorSignature();
}

function stripDraftQuery() {
  if (!route.query.draftId && !route.query.mode) return;
  const nextQuery = { ...route.query };
  delete nextQuery.draftId;
  delete nextQuery.mode;
  void router.replace({ path: route.path, query: nextQuery });
}

async function loadDraftById(draftId: string, mode: 'edit' | 'send', fromRoute = false) {
  if (busy.value || savingDraft.value || socialPublishQueue.sessionChecking || socialPublishQueue.sessionInvalidated) return;
  draftLoadAbort?.abort();
  draftLoadFromRoute = fromRoute;
  const controller = new AbortController();
  draftLoadAbort = controller;
  const seq = ++draftLoadSeq;
  const loadGen = composerGeneration;
  const queryId = route.query.draftId;
  const queryMode = route.query.mode;
  const isCurrent = () => seq === draftLoadSeq && loadGen === composerGeneration
    && (!fromRoute || (queryId === route.query.draftId && queryMode === route.query.mode));
  loadingDraft.value = true;
  actionError.value = '';
  try {
    const draft = await channelsApi.drafts.get(draftId, { signal: controller.signal });
    if (!isCurrent()) return;
    applyDraftToComposer(draft, mode);
    if (fromRoute) stripDraftQuery();
  } catch (error) {
    if (!isCurrent() || isAbortError(error)) return;
    actionError.value = channelError(error);
    if (fromRoute) stripDraftQuery();
  } finally {
    if (seq === draftLoadSeq) loadingDraft.value = false;
  }
}

function handleStartBlankComposer() {
  // B2：允许在草稿加载期间主动取消导入并新建空白内容，仅拦截发布/保存中状态
  if (busy.value || savingDraft.value || socialPublishQueue.sessionChecking || socialPublishQueue.sessionInvalidated) return;
  const generation = composerGeneration;
  const clearAll = () => {
    if (generation !== composerGeneration || busy.value || savingDraft.value) return;
    draftLoadAbort?.abort();
    draftLoadAbort = null;
    draftLoadSeq += 1;
    loadingDraft.value = false;
    stripDraftQuery();
    resetAfterPublish();
    selected.value = connected.value.length === 1 ? [connected.value[0]!.id] : [];
  };
  if (!isDirty.value) {
    clearAll();
    return;
  }
  feedback.confirm({
    cancelText: $t('gainosChannels.cancel'),
    content: $t('gainosChannels.publishing.draftNewBlankConfirmContent'),
    okText: $t('gainosChannels.publishing.draftNewBlankConfirmOk'),
    okType: 'danger',
    title: $t('gainosChannels.publishing.draftNewBlankConfirmTitle'),
    onOk: clearAll,
  });
}

function handleReloadLatestDraft() {
  const id = conflictDraftId ?? activeDraft.value?.draftId;
  draftConflictOpen.value = false;
  if (!id) return;
  void loadDraftById(id, 'edit');
}

// —— 防丢稿保护（路由离开 + 浏览器关闭提示） ——

function onBeforeUnload(event: BeforeUnloadEvent) {
  if (!isDirty.value && !savingDraft.value) return;
  event.preventDefault();
  event.returnValue = '';
}

onBeforeRouteLeave(() => {
  if (socialPublishQueue.sessionChecking) return false;
  if (!isDirty.value && !savingDraft.value) return true;
  const generation = composerGeneration;
  return new Promise<boolean>((resolve) => {
    feedback.confirm({
      cancelText: $t('gainosChannels.publishing.unsavedLeaveCancel'),
      content: $t('gainosChannels.publishing.unsavedLeaveContent'),
      okText: $t('gainosChannels.publishing.unsavedLeaveOk'),
      okType: 'danger',
      title: $t('gainosChannels.publishing.unsavedLeaveTitle'),
      onCancel: () => resolve(false),
      onOk: () => resolve(generation === composerGeneration && !socialPublishQueue.sessionChecking),
    });
  });
});

// —— 响应后台托盘的「恢复编辑」请求（支持同页原地恢复与跨页进入，有未发布内容时先确认覆盖，B2） ——

const canRecover = computed(() => ready.value && !editorLocked.value && !confirming.value
  && !draftConflictOpen.value && !route.query.draftId && publishing.value);

watch(
  [() => socialPublishQueue.pendingRecovery, canRecover],
  ([req, available]) => {
    if (!req || !available) return;
    const generation = composerGeneration;
    const applyRecovery = () => {
      if (!canRecover.value || generation !== composerGeneration) return;
      const consumed = socialPublishQueue.consumeRecovery(req.seq);
      if (!consumed) return;
      intent.value = null;
      reviewed.clear();
      text.value = consumed.text;
      if (consumed.provider && panels.value.some((p) => p.provider === consumed.provider)) {
        activeProvider.value = consumed.provider;
      }
      notice.value = $t('gainosChannels.publishing.bgRecoverHint');
    };
    if (!isDirty.value && !activeDraft.value) {
      applyRecovery();
      return;
    }
    feedback.confirm({
      cancelText: $t('gainosChannels.cancel'),
      content: $t('gainosChannels.publishing.bgRecoverOverwriteContent'),
      okText: $t('gainosChannels.publishing.bgRecoverOverwriteOk'),
      okType: 'danger',
      title: $t('gainosChannels.publishing.bgRecoverOverwriteTitle'),
      onCancel: () => {
        if (generation === composerGeneration) socialPublishQueue.clearRecovery(req.seq);
      },
      onOk: applyRecovery,
    });
  },
  { immediate: true },
);

// —— 草稿导入深链：/publishing?draftId=<uuid>&mode=send|edit ——

const canImportDraft = computed(() => ready.value && !savingDraft.value && !busy.value
  && publishing.value && !accountError.value && !socialPublishQueue.sessionChecking
  && !socialPublishQueue.sessionInvalidated && !draftConflictOpen.value);

watch(
  [canImportDraft, () => route.query.draftId, () => route.query.mode],
  ([isReady, rawDraftId, rawMode]) => {
    const draftId = typeof rawDraftId === 'string' ? rawDraftId.trim() : '';
    if (!draftId) {
      // B2：查询参数被清除或切回普通发布页时，立即中止未完成的草稿导入
      if (loadingDraft.value && draftLoadFromRoute) {
        draftLoadAbort?.abort();
        draftLoadAbort = null;
        draftLoadSeq += 1;
        loadingDraft.value = false;
      }
      return;
    }
    if (!isReady) return;
    const mode: 'edit' | 'send' = rawMode === 'edit' ? 'edit' : 'send';
    const generation = composerGeneration;
    const stillCurrent = () => generation === composerGeneration && canImportDraft.value
      && rawDraftId === route.query.draftId && rawMode === route.query.mode;
    if (!isDirty.value) {
      void loadDraftById(draftId, mode, true);
      return;
    }
    feedback.confirm({
      cancelText: $t('gainosChannels.cancel'),
      content: $t('gainosChannels.publishing.draftImportOverwriteContent'),
      okText: $t('gainosChannels.publishing.draftImportOverwriteOk'),
      okType: 'danger',
      title: $t('gainosChannels.publishing.draftImportOverwriteTitle'),
      onCancel: () => { if (stillCurrent()) stripDraftQuery(); },
      onOk: () => stillCurrent() ? loadDraftById(draftId, mode, true) : undefined,
    });
  },
  { immediate: true },
);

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
  if (!socialPublishQueue.sessionChecking && !socialPublishQueue.sessionInvalidated) void ensureLoaded();
});

onUnmounted(() => {
  composerGeneration += 1;
  window.removeEventListener('beforeunload', onBeforeUnload);
  accountReads.abort();
  draftLoadAbort?.abort();
  draftLoadSeq += 1;
  igProbeSeq += 1;
  disposeIgCropSession();
  clearAllMedia();
  draftUploadCache = new WeakMap();
  tiktokRequest?.abort();
});
</script>

<template>
  <Alert v-if="socialPublishQueue.sessionChecking" :message="$t('gainosChannels.errors.sessionChecking')" type="info" show-icon />
  <main v-else class="pub-page @container grid-cols-1">
    <GsPage :title="$t('gainosChannels.publishing.title')">
      <template #actions>
        <Button v-if="draftsAvailable" :disabled="editorLocked" @click="router.push('/publishing/drafts')">
          {{ $t('gainosChannels.drafts.title') }}
        </Button>
        <Button v-if="publishing" :disabled="editorLocked" @click="router.push('/publishing/history')">
          {{ $t('gainosChannels.history.title') }}
        </Button>
      </template>
    </GsPage>

    <Alert v-if="loadingDraft" :message="$t('gainosChannels.loading')" type="info" show-icon />
    <Alert v-if="notice" :message="notice" type="success" show-icon closable @close="notice = ''" />
    <Alert v-if="actionError && !confirming" :message="actionError" type="error" show-icon closable @close="actionError = ''" />

    <!-- 草稿上下文条（发送模式 / 原位编辑模式） -->
    <div
      v-if="ready && activeDraft && draftMode !== 'none'"
      class="pub-draft-bar"
      :class="draftMode === 'edit' ? 'is-edit' : 'is-send'"
      role="status"
    >
      <div class="pub-draft-bar__left">
        <IconifyIcon
          :icon="draftMode === 'edit' ? 'lucide:file-pen-line' : 'lucide:send'"
          class="size-4 shrink-0"
          aria-hidden="true"
        />
        <div class="pub-draft-bar__copy">
          <span class="pub-draft-bar__title">
            {{ draftMode === 'edit'
              ? $t('gainosChannels.publishing.draftEditBanner', { time: formatDraftTime(activeDraft.updatedAt) })
              : $t('gainosChannels.publishing.draftSendBanner') }}
          </span>
          <span v-if="draftMode === 'edit' && !canOverwriteDraft" class="pub-draft-bar__sub">
            {{ $t('gainosChannels.publishing.draftEditReadOnlyNotice') }}
          </span>
        </div>
      </div>
      <div class="pub-draft-bar__actions">
        <Button size="small" :disabled="busy || savingDraft" @click="handleStartBlankComposer">
          {{ $t('gainosChannels.publishing.newBlankPost') }}
        </Button>
      </div>
    </div>

    <Alert
      v-for="(warn, wIdx) in draftDegradedNotices"
      :key="wIdx"
      :message="warn"
      type="warning"
      show-icon
      closable
      @close="draftDegradedNotices = draftDegradedNotices.filter((_, i) => i !== wIdx)"
    />

    <Alert v-if="socialPublishQueue.sessionInvalidated" :message="$t('gainosChannels.errors.sessionChanged')" type="warning" show-icon />
    <div v-else-if="!ready" class="pub-layout" role="status" :aria-label="$t('gainosChannels.loading')">
      <GsCard><Skeleton :paragraph="{ rows: 7 }" /></GsCard>
      <GsCard><Skeleton :paragraph="{ rows: 4 }" /></GsCard>
    </div>

    <Alert v-else-if="!capabilities || (accountError && !accounts.length)" :message="accountError || $t('gainosChannels.errors.unavailable')" type="error" show-icon>
      <template #action>
        <Button size="small" @click="refresh">{{ $t('gainosChannels.refresh') }}</Button>
      </template>
    </Alert>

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

    <GsCard v-else-if="!connected.length && !draftsAvailable">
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
          <GsCard padding="16px">
            <div class="pub-stack">
              <Alert v-if="accountError" :message="accountError" type="warning" show-icon />
              <Alert
                v-if="!connected.length"
                :message="isAdmin ? $t('gainosChannels.publishing.noAccountsAdmin') : $t('gainosChannels.publishing.noAccounts')"
                type="info"
                show-icon
              />
              <ChannelAccountPicker
                v-else
                :accounts="connected"
                :selected-ids="selected"
                :max-selection="selectionLimit"
                :disabled="editorLocked"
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
                  :disabled="editorLocked || !selectedAccounts.length || panels.some((panel) => panel.customText)"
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
                  <span id="channel-publish-count" class="pub-count tabular-nums">
                    {{ $t('gainosChannels.publishing.charCount', { count: commonCount.toLocaleString(preferences.app.locale) }) }}
                  </span>
                </div>
                <textarea
                  id="channel-publish-text"
                  v-model="text"
                  :disabled="editorLocked"
                  rows="5"
                  class="pub-textarea"
                  :placeholder="$t('gainosChannels.publishing.sharedTextHint')"
                  aria-describedby="channel-publish-count"
                ></textarea>
              </div>

              <!-- 共用素材上传（一次上传，兼容平台自动继承） -->
              <div class="pub-field">
                <div class="pub-field__head">
                  <span class="pub-label">{{ $t('gainosChannels.publishing.sharedMedia') }}</span>
                  <div class="flex flex-wrap items-center gap-2">
                    <Button v-if="sharedMedia.length || sharedProbing" size="small" type="link" danger :disabled="editorLocked" @click="clearSharedMedia">
                      {{ $t('gainosChannels.publishing.clearSharedMedia') }}
                    </Button>
                    <Button size="small" :disabled="editorLocked || sharedProbing" @click="sharedImageInputRef?.click()">
                      {{ $t('gainosChannels.publishing.uploadSharedImages') }}
                    </Button>
                    <Button size="small" :disabled="editorLocked || sharedProbing" @click="sharedVideoInputRef?.click()">
                      {{ $t('gainosChannels.publishing.uploadSharedVideo') }}
                    </Button>
                    <input
                      ref="sharedImageInputRef"
                      type="file"
                      class="sr-only"
                      accept="image/jpeg,image/png,image/webp"
                      multiple
                      :disabled="editorLocked"
                      @change="onSharedFileInput"
                    />
                    <input
                      ref="sharedVideoInputRef"
                      type="file"
                      class="sr-only"
                      accept="video/mp4"
                      :disabled="editorLocked"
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
                      <img v-else :src="item.url" :alt="item.fileName" class="pub-shared-thumb" />
                      <div class="pub-shared-meta">
                        <span class="pub-shared-name" :title="item.fileName">
                          <GsTag v-if="item.available === false" tone="danger" class="mr-1">
                            {{ $t('gainosChannels.drafts.assetUnavailableTag') }}
                          </GsTag>
                          {{ item.fileName }}
                        </span>
                        <Button size="small" type="text" danger :disabled="editorLocked" @click="removeSharedMediaAt(idx)">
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
          <GsCard v-if="panels.length" :title="$t('gainosChannels.publishing.platformConfigTitle')" padding="16px">
            <div class="pub-config-body">
              <div ref="settings" class="pub-tabs" role="group" :aria-label="$t('gainosChannels.publishing.platformConfigTitle')">
                <button
                  v-for="panel in panels"
                  :key="panel.provider"
                  type="button"
                  :aria-pressed="activePanel?.provider === panel.provider"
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
                :busy="editorLocked"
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

        <!-- 右栏：实时平台效果预览 + 发前核对清单 + 主发布按钮与草稿保存按钮 -->
        <div class="pub-aside">
          <PlatformPostPreview
            :active-panel="activePanel"
            :panels="panels"
            :total-targets="selectedAccounts.length"
            :can-review="canReview"
            :busy="editorLocked"
            :drafts-available="draftsAvailable"
            :draft-mode="draftMode"
            :can-overwrite-draft="canOverwriteDraft"
            :can-save-draft="canSaveDraft"
            :saving-draft="savingDraft"
            :account-by-id="accountById"
            :form-label-of="formLabel"
            @focus-platform="focusPlatformSettings"
            @skip-platform="skipPlatform"
            @review="review"
            @save-draft="handleSaveDraftClick"
            @save-draft-as-new="handleSaveAsNewDraft"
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
              <GsTag v-if="platform.provider === 'linkedin'" tone="info">
                {{ $t('gainosChannels.settings.linkedinPageBadge') }}
              </GsTag>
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
          <Alert
            v-if="platform.provider === 'instagram'"
            :message="$t('gainosChannels.publishing.igAiImmutableHint')"
            type="warning"
            show-icon
          />
        </div>
      </div>
    </Modal>

    <!-- 草稿版本冲突处理弹窗（409 PUBLISH_DRAFT_VERSION_CONFLICT） -->
    <Modal
      :open="draftConflictOpen"
      :title="$t('gainosChannels.publishing.draftConflictTitle')"
      :footer="null"
      :width="480"
      @cancel="draftConflictOpen = false"
    >
      <div class="grid gap-4">
        <p class="m-0 text-sm leading-6 text-[var(--gs-fg-2)]">
          {{ $t('gainosChannels.publishing.draftConflictContent') }}
        </p>
        <div class="flex flex-wrap justify-end gap-2">
          <Button @click="draftConflictOpen = false">
            {{ $t('gainosChannels.cancel') }}
          </Button>
          <Button :loading="loadingDraft" @click="handleReloadLatestDraft">
            {{ $t('gainosChannels.publishing.draftConflictLoadLatest') }}
          </Button>
          <Button type="primary" :loading="savingDraft" @click="handleSaveAsNewDraft">
            {{ $t('gainosChannels.publishing.saveAsNewDraft') }}
          </Button>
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
  container-type: inline-size;
  margin: 0 auto;
  display: grid;
  gap: 16px;
  width: 100%;
  max-width: var(--gs-page-max);
  padding: 0 var(--gs-page-pad) 48px;
}

.pub-draft-bar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px 16px;
  padding: 10px 14px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface);
  color: var(--gs-fg);
}

.pub-draft-bar.is-edit {
  border-color: var(--gs-accent-soft-border);
  background: color-mix(in srgb, var(--gs-accent-soft) 38%, var(--gs-surface));
}

.pub-draft-bar.is-send {
  border-color: var(--gs-border-strong);
  background: var(--gs-surface-3);
}

.pub-draft-bar__left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.pub-draft-bar__copy {
  display: grid;
  gap: 2px;
  min-width: 0;
}

.pub-draft-bar__title {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
}

.pub-draft-bar__sub {
  font-size: 12px;
  color: var(--gs-fg-muted);
}

.pub-draft-bar__actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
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
    max-height: calc(100dvh - 112px);
    overflow: auto;
    scrollbar-gutter: stable;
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
  min-height: 40px;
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
@media (prefers-reduced-motion: reduce) {
  .pub-tab, .pub-textarea, .pub-dropzone { transition: none; }
}
</style>
