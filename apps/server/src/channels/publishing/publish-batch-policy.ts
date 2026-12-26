import { createHash } from 'node:crypto';
import { FACEBOOK_IMAGE_BYTES } from '../assets/publish-asset-media.js';
import { channelWorkspaceId } from '../persistence/channel.repository.js';
import { publishBatchError, platformConstraint } from './publish-batch-errors.js';
import {
  assertFacebookMedia, assertInstagramMedia, assertLinkedInMedia, assertTikTokMedia, assertXMedia,
  extractTextLinks, INSTAGRAM_IMAGE_MIMES, MAX_CONTRACT_VIDEO_BYTES, MAX_FACEBOOK_TEXT_CODE_POINTS,
  LINKEDIN_IMAGE_MIMES, MAX_LINKEDIN_IMAGE_BYTES, MAX_LINKEDIN_IMAGES, MAX_LINKEDIN_TEXT_CODE_POINTS,
  MAX_INSTAGRAM_CAPTION_CODE_POINTS, MAX_SOCIAL_IMAGE_BYTES, MAX_TIKTOK_CAPTION_CODE_POINTS,
  MAX_TIKTOK_IMAGE_BYTES, MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS,
  MAX_VIDEO_DURATION_MS, MAX_X_IMAGE_BYTES, MAX_X_TEXT_CODE_POINTS, MIN_VIDEO_DURATION_MS,
  normalizeInstagramCaption, normalizeTikTokCaption, normalizeTikTokPhotoTitle, normalizeXText, PlatformContractError,
  TIKTOK_IMAGE_MIMES, validateXOfficialWebsiteLink, VIDEO_MIMES, X_IMAGE_MIMES, xTextHasLink,
  type ContractMedia,
} from './publish-platform-contracts.js';

export {
  MAX_FACEBOOK_TEXT_CODE_POINTS, MAX_INSTAGRAM_CAPTION_CODE_POINTS, MAX_TIKTOK_CAPTION_CODE_POINTS,
  MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS, MAX_X_TEXT_CODE_POINTS,
} from './publish-platform-contracts.js';

export const PUBLISH_BATCH_POLICY = Symbol('PUBLISH_BATCH_POLICY');
export const MAX_BATCH_TARGETS = 20;
export const FACEBOOK_MULTI_PAGE_TARGET_LIMIT = MAX_BATCH_TARGETS;

/** Facebook 默认开放多 Page 同发（上限与单批总目标一致）；其余平台当前仍为单目标。 */
export function providerTargetLimit(provider: string, _facebookMultiPage = true): number {
  return provider === 'facebook' ? FACEBOOK_MULTI_PAGE_TARGET_LIMIT : 1;
}

export const TIKTOK_PRIVACY_LEVELS = Object.freeze([
  'PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY',
] as const);
export type TikTokPrivacyLevel = typeof TIKTOK_PRIVACY_LEVELS[number];

export const X_REPLY_SETTINGS = Object.freeze([
  'everyone', 'following', 'mentionedUsers', 'subscribers', 'verified',
] as const);
export type XReplySetting = typeof X_REPLY_SETTINGS[number];

export type BatchContentType = 'text' | 'photos' | 'video';
type OptionValue = string | number | boolean | null | readonly string[];
export type PlatformOptions = Readonly<Record<string, OptionValue>>;

/** 素材冻结元数据；durationMs/width/height/videoCodec/audioCodec 只在可得时存在。 */
export interface PublishTargetMedia {
  kind: 'image' | 'video';
  mimeType: string;
  byteLength: number;
  durationMs?: number | null;
  width?: number | null;
  height?: number | null;
  videoCodec?: string | null;
  audioCodec?: string | null;
}

export interface PublishTargetInput {
  text: string;
  contentType: BatchContentType;
  assets: readonly PublishTargetMedia[];
  options: PlatformOptions;
  linksReleased: boolean;
  /** S-126：当前工作空间已登记的企业官网域名列表，用于在 X 开启链接验证后校验唯一官网链接。 */
  allowedOfficialWebsiteHosts?: readonly string[];
}

export interface PreparedPublishTarget {
  text: string;
  options: PlatformOptions;
}

export interface PublishPlatformDefinition {
  provider: string;
  executionAdapter: string;
  constraintVersion: string;
  normalizeOptions(value: unknown): PlatformOptions;
  /** 执行期的只读复核（不检查 Feature Flag，已提交任务继续对账）。 */
  validate(input: PublishTargetInput): PreparedPublishTarget;
  /** 受理期合同：先检查形态开关，再做与 validate 相同的校验。 */
  prepare(input: PublishTargetInput): PreparedPublishTarget;
}

export interface PublishBatchPolicy {
  maximumTargets: number;
  linkEnabledProviders: readonly string[];
  platforms: readonly PublishPlatformDefinition[];
}

export interface NormalizedPublishBatch {
  targetAccountIds: readonly string[];
  content: Readonly<{ text: string; assetIds: readonly string[] }>;
  platformAssetIds?: Readonly<Record<string, readonly string[]>>;
  platformOptions: Readonly<Record<string, PlatformOptions>>;
}

// ---------------------------------------------------------------------------
// 发布形态（form）：单源能力描述、环境开关与推断。
// ---------------------------------------------------------------------------

export type PublishForm =
  | 'facebook_text'
  | 'facebook_images'
  | 'facebook_video'
  | 'x_text'
  | 'x_images'
  | 'x_video'
  | 'tiktok_images'
  | 'tiktok_video'
  | 'instagram_image'
  | 'instagram_reel'
  | 'linkedin_text'
  | 'linkedin_images'
  | 'linkedin_video';

export interface PublishFormCapability {
  form: PublishForm;
  contentType: BatchContentType;
  textRequired: boolean;
  mediaRequired: boolean;
  maxMedia: number;
  maxMediaBytes: number;
  maxTextCodePoints: number;
  mediaMimeTypes: readonly string[];
  minVideoDurationSec?: number;
  maxVideoDurationSec?: number;
  maxVideoBytes?: number;
}

export const PUBLISH_FORM_FLAG_ENV = 'CHANNEL_PUBLISH_FORMS';
/** S-126：X 渠道实测验证支持外链后的发布开关（默认 false，未验证前维持禁止链接）。 */
export const X_OFFICIAL_LINK_FLAG_ENV = 'CHANNEL_X_OFFICIAL_LINK_VERIFIED';

export function xOfficialLinkVerified(): boolean {
  return process.env[X_OFFICIAL_LINK_FLAG_ENV]?.trim().toLowerCase() === 'true';
}

/** 已验收并默认开放的旧形态；新形态默认关闭，需显式加入环境变量。 */
export const LEGACY_PUBLISH_FORMS: readonly PublishForm[] = Object.freeze([
  'facebook_text', 'facebook_images', 'x_text', 'tiktok_images',
]);

export const PUBLISH_FORM_CONTENT_TYPES: Readonly<Record<PublishForm, BatchContentType>> = Object.freeze({
  facebook_text: 'text',
  facebook_images: 'photos',
  facebook_video: 'video',
  x_text: 'text',
  x_images: 'photos',
  x_video: 'video',
  tiktok_images: 'photos',
  tiktok_video: 'video',
  instagram_image: 'photos',
  instagram_reel: 'video',
  linkedin_text: 'text',
  linkedin_images: 'photos',
  linkedin_video: 'video',
});

const videoDuration = Object.freeze({
  minVideoDurationSec: MIN_VIDEO_DURATION_MS / 1_000,
  maxVideoDurationSec: MAX_VIDEO_DURATION_MS / 1_000,
  maxVideoBytes: MAX_CONTRACT_VIDEO_BYTES,
});

const formCapabilities: Readonly<Record<PublishForm, PublishFormCapability>> = Object.freeze({
  linkedin_text: Object.freeze({
    form: 'linkedin_text', contentType: 'text', textRequired: true, mediaRequired: false,
    maxMedia: 0, maxMediaBytes: 0, maxTextCodePoints: MAX_LINKEDIN_TEXT_CODE_POINTS, mediaMimeTypes: [],
  }),
  linkedin_images: Object.freeze({
    form: 'linkedin_images', contentType: 'photos', textRequired: true, mediaRequired: true,
    maxMedia: MAX_LINKEDIN_IMAGES, maxMediaBytes: MAX_LINKEDIN_IMAGE_BYTES,
    maxTextCodePoints: MAX_LINKEDIN_TEXT_CODE_POINTS, mediaMimeTypes: LINKEDIN_IMAGE_MIMES,
  }),
  linkedin_video: Object.freeze({
    form: 'linkedin_video', contentType: 'video', textRequired: true, mediaRequired: true,
    maxMedia: 1, maxMediaBytes: MAX_CONTRACT_VIDEO_BYTES, maxTextCodePoints: MAX_LINKEDIN_TEXT_CODE_POINTS,
    mediaMimeTypes: VIDEO_MIMES, ...videoDuration,
  }),
  facebook_text: Object.freeze({
    form: 'facebook_text', contentType: 'text', textRequired: true, mediaRequired: false,
    maxMedia: 0, maxMediaBytes: 0, maxTextCodePoints: MAX_FACEBOOK_TEXT_CODE_POINTS, mediaMimeTypes: [],
  }),
  facebook_images: Object.freeze({
    form: 'facebook_images', contentType: 'photos', textRequired: false, mediaRequired: true,
    maxMedia: 1, maxMediaBytes: FACEBOOK_IMAGE_BYTES, maxTextCodePoints: MAX_FACEBOOK_TEXT_CODE_POINTS,
    mediaMimeTypes: X_IMAGE_MIMES,
  }),
  facebook_video: Object.freeze({
    form: 'facebook_video', contentType: 'video', textRequired: false, mediaRequired: true,
    maxMedia: 1, maxMediaBytes: MAX_CONTRACT_VIDEO_BYTES, maxTextCodePoints: MAX_FACEBOOK_TEXT_CODE_POINTS,
    mediaMimeTypes: VIDEO_MIMES, ...videoDuration,
  }),
  x_text: Object.freeze({
    form: 'x_text', contentType: 'text', textRequired: true, mediaRequired: false,
    maxMedia: 0, maxMediaBytes: 0, maxTextCodePoints: MAX_X_TEXT_CODE_POINTS, mediaMimeTypes: [],
  }),
  x_images: Object.freeze({
    form: 'x_images', contentType: 'photos', textRequired: false, mediaRequired: true,
    maxMedia: 4, maxMediaBytes: MAX_X_IMAGE_BYTES, maxTextCodePoints: MAX_X_TEXT_CODE_POINTS,
    mediaMimeTypes: X_IMAGE_MIMES,
  }),
  x_video: Object.freeze({
    form: 'x_video', contentType: 'video', textRequired: false, mediaRequired: true,
    maxMedia: 1, maxMediaBytes: MAX_CONTRACT_VIDEO_BYTES, maxTextCodePoints: MAX_X_TEXT_CODE_POINTS,
    mediaMimeTypes: VIDEO_MIMES, ...videoDuration,
  }),
  tiktok_images: Object.freeze({
    form: 'tiktok_images', contentType: 'photos', textRequired: false, mediaRequired: true,
    maxMedia: 1, maxMediaBytes: MAX_TIKTOK_IMAGE_BYTES, maxTextCodePoints: MAX_TIKTOK_PHOTO_TITLE_CODE_UNITS,
    mediaMimeTypes: TIKTOK_IMAGE_MIMES,
  }),
  tiktok_video: Object.freeze({
    form: 'tiktok_video', contentType: 'video', textRequired: false, mediaRequired: true,
    maxMedia: 1, maxMediaBytes: MAX_CONTRACT_VIDEO_BYTES, maxTextCodePoints: MAX_TIKTOK_CAPTION_CODE_POINTS,
    mediaMimeTypes: VIDEO_MIMES, ...videoDuration,
  }),
  instagram_image: Object.freeze({
    form: 'instagram_image', contentType: 'photos', textRequired: false, mediaRequired: true,
    maxMedia: 1, maxMediaBytes: MAX_SOCIAL_IMAGE_BYTES, maxTextCodePoints: MAX_INSTAGRAM_CAPTION_CODE_POINTS,
    mediaMimeTypes: INSTAGRAM_IMAGE_MIMES,
  }),
  instagram_reel: Object.freeze({
    form: 'instagram_reel', contentType: 'video', textRequired: false, mediaRequired: true,
    maxMedia: 1, maxMediaBytes: MAX_CONTRACT_VIDEO_BYTES, maxTextCodePoints: MAX_INSTAGRAM_CAPTION_CODE_POINTS,
    mediaMimeTypes: VIDEO_MIMES, ...videoDuration,
  }),
});

export const PUBLISH_FORMS: readonly PublishForm[] = Object.freeze(Object.keys(formCapabilities) as PublishForm[]);

const providerFormList: Readonly<Record<string, readonly PublishForm[]>> = Object.freeze({
  facebook: Object.freeze<readonly PublishForm[]>(['facebook_text', 'facebook_images', 'facebook_video']),
  x: Object.freeze<readonly PublishForm[]>(['x_text', 'x_images', 'x_video']),
  tiktok: Object.freeze<readonly PublishForm[]>(['tiktok_images', 'tiktok_video']),
  linkedin: Object.freeze<readonly PublishForm[]>(['linkedin_text', 'linkedin_images', 'linkedin_video']),
  instagram: Object.freeze<readonly PublishForm[]>(['instagram_image', 'instagram_reel']),
});

/** 该平台当前可选的形态描述（不含 enabled，由能力接口按 publishFormEnabled 填充）。 */
export function publishFormsForProvider(provider: string): readonly PublishFormCapability[] {
  const forms = providerFormList[provider] ?? [];
  return Object.freeze(forms.map((form) => formCapabilities[form]));
}

export function publishFormCapability(form: PublishForm): PublishFormCapability {
  return formCapabilities[form];
}

export function isPublishForm(value: unknown): value is PublishForm {
  return typeof value === 'string' && Object.hasOwn(formCapabilities, value);
}

/**
 * 形态开关。默认只开放旧形态；`CHANNEL_PUBLISH_FORMS` 为逗号分隔的 form 列表，
 * 未配置或为空时回落到旧形态，未知值忽略。
 */
export function publishFormEnabled(form: PublishForm | string): boolean {
  const configured = process.env[PUBLISH_FORM_FLAG_ENV];
  const enabled = configured === undefined || configured.trim() === ''
    ? new Set<string>(LEGACY_PUBLISH_FORMS)
    : new Set(configured.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean));
  return enabled.has(form);
}

export interface InferPublishFormInput {
  provider: string;
  contentType: BatchContentType;
  assets?: readonly PublishTargetMedia[];
}

/** 根据平台 + 内容形态推断发布 form；平台不支持该内容形态时返回 undefined。 */
export function inferPublishForm(input: InferPublishFormInput): PublishForm | undefined {
  const assets = input.assets;
  if (assets && assets.length) {
    if (input.contentType === 'text') return undefined;
    if (input.contentType === 'photos' && !assets.every((asset) => asset.kind === 'image')) return undefined;
    if (input.contentType === 'video' && (assets.length !== 1 || assets[0]?.kind !== 'video')) return undefined;
  }
  const forms = providerFormList[input.provider];
  if (!forms) return undefined;
  return forms.find((form) => PUBLISH_FORM_CONTENT_TYPES[form] === input.contentType);
}

// ---------------------------------------------------------------------------
// 通用校验工具。
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function publicIds(value: unknown, minimum: number, maximum: number, error: () => Error): readonly string[] {
  if (!Array.isArray(value) || value.length < minimum || value.length > maximum) throw error();
  const ids: string[] = [];
  for (const raw of value) {
    const id = typeof raw === 'string' ? channelWorkspaceId(raw) : null;
    if (!id) throw error();
    ids.push(id);
  }
  if (new Set(ids).size !== ids.length) throw error();
  return ids;
}

const urlLike = /(?:https?:\/\/|www\.|(?<![a-z\d.@-])(?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:[a-z]{2,63}|xn--[a-z\d]{2,59})\b)/iu;

export function normalizePublishText(value: unknown): string {
  if (typeof value !== 'string' || /\x00|\p{Surrogate}/u.test(value)) {
    throw platformConstraint('请提供有效的分发正文');
  }
  return value.normalize('NFC').trim();
}

export function validatePublishText(text: string, contentType: BatchContentType, maximum: number): void {
  let codePoints = 0;
  for (const _character of text) {
    if (++codePoints > maximum) throw platformConstraint('正文超过当前平台码点限制');
  }
  if (contentType === 'text' && codePoints === 0) throw platformConstraint('纯文本分发需要正文');
}

function toContractMedia(asset: PublishTargetMedia): ContractMedia {
  return {
    kind: asset.kind, mimeType: asset.mimeType, byteLength: asset.byteLength,
    width: asset.width, height: asset.height, durationMs: asset.durationMs,
    videoCodec: asset.videoCodec, audioCodec: asset.audioCodec,
  };
}

function contractMediaList(assets: readonly PublishTargetMedia[]): ContractMedia[] {
  return assets.map(toContractMedia);
}

function publishFormError(code: string, message: string) {
  return publishBatchError(422, code, message);
}

function formMismatch(provider: string) {
  return publishFormError('PUBLISH_FORM_MEDIA_MISMATCH', provider + ' 发布形态与素材不一致');
}

function mediaRequired(message: string) {
  return publishFormError('PUBLISH_MEDIA_REQUIRED', message);
}

function contentTypeUnsupported(provider: string): Error {
  if (provider === 'facebook') {
    return publishBatchError(422, 'CONTENT_TYPE_UNSUPPORTED', 'Facebook 当前仅开放纯文本和单张静态图');
  }
  if (provider === 'tiktok') {
    return publishBatchError(422, 'CONTENT_TYPE_UNSUPPORTED', 'TikTok 当前仅开放单图或单条 MP4 视频');
  }
  if (provider === 'instagram') {
    return publishBatchError(422, 'PUBLISH_MEDIA_REQUIRED', 'Instagram 必须提供图片或视频素材');
  }
  return publishBatchError(422, 'CONTENT_TYPE_UNSUPPORTED', '当前平台不支持该内容形态');
}

/** 解析/校验显式 form，并确认与实际素材推断出的形态一致。 */
function resolveForm(input: PublishTargetInput, provider: string): PublishForm {
  const inferred = inferPublishForm({ provider, contentType: input.contentType, assets: input.assets });
  const requested = input.options.form;
  if (requested !== undefined) {
    if (!isPublishForm(requested)) throw platformConstraint('分发形态无效');
    if (inferred === undefined || requested !== inferred) throw formMismatch(provider);
    return requested;
  }
  if (inferred === undefined) throw contentTypeUnsupported(provider);
  return inferred;
}

function assertFormKind(form: PublishForm, kind: BatchContentType | 'text' | 'photos' | 'video', provider: string): void {
  if (PUBLISH_FORM_CONTENT_TYPES[form] !== kind) throw formMismatch(provider);
}

function rejectFormIfDisabled(form: PublishForm): void {
  if (!publishFormEnabled(form)) {
    throw publishFormError('PUBLISH_FORM_NOT_RELEASED', '该发布形态暂未开放');
  }
}

function platformPrepare(
  provider: string,
  input: PublishTargetInput,
  validate: (form: PublishForm) => PreparedPublishTarget,
  prepare: boolean,
): PreparedPublishTarget {
  const form = resolveForm(input, provider);
  if (prepare) rejectFormIfDisabled(form);
  try {
    return validate(form);
  } catch (error) {
    if (error instanceof PlatformContractError) {
      throw publishBatchError(422, error.code, error.message);
    }
    throw error;
  }
}

function platformOptions(provider: string, value: unknown, keys: readonly string[]): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isRecord(value)) throw platformConstraint(provider + ' 分发参数无效');
  for (const key of Object.keys(value)) {
    if (!keys.includes(key)) throw platformConstraint(provider + ' 分发参数无效');
  }
  const form = value.form;
  if (form !== undefined) {
    // Callers pass a human-facing label (Facebook/X/TikTok/Instagram) to
    // platformOptions; the form registry is keyed by lower-case provider.
    const formProvider = provider.toLowerCase();
    if (!isPublishForm(form) || !(providerFormList[formProvider] ?? []).includes(form)) {
      throw platformConstraint(provider + ' 分发形态无效');
    }
  }
  return value;
}

// ---------------------------------------------------------------------------
// 平台定义。
// ---------------------------------------------------------------------------

const FACEBOOK_COUNTRY_RE = /^[A-Z]{2}$/;
const FACEBOOK_SPONSOR_ID_RE = /^[0-9]{1,32}$/;
const MAX_FACEBOOK_TARGET_COUNTRIES = 25;

function normalizeCountryList(raw: unknown, label: string): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw platformConstraint(`${label} 必须是国家代码列表`);
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') throw platformConstraint(`${label} 包含无效的国家代码`);
    const code = item.trim().toUpperCase();
    if (!FACEBOOK_COUNTRY_RE.test(code)) throw platformConstraint(`${label} 需使用两位 ISO 国家代码`);
    if (!seen.has(code)) {
      seen.add(code);
      unique.push(code);
    }
  }
  if (unique.length > MAX_FACEBOOK_TARGET_COUNTRIES) {
    throw platformConstraint(`${label} 最多选择 ${MAX_FACEBOOK_TARGET_COUNTRIES} 个国家`);
  }
  if (!unique.length) return undefined;
  unique.sort();
  return unique;
}

function normalizeFacebookSponsorId(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') throw platformConstraint('Facebook 品牌合作赞助方编号无效');
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (!FACEBOOK_SPONSOR_ID_RE.test(trimmed)) {
    throw publishFormError('PUBLISH_SETTINGS_CONFLICT', 'Facebook 品牌合作赞助方编号必须是纯数字 Page ID');
  }
  return trimmed;
}

const facebookOptionKeys = Object.freeze([
  'form', 'text', 'targetCountries', 'feedTargetCountries', 'sponsorId',
] as const);

function buildFacebookOptions(source: PlatformOptions): PlatformOptions {
  const result: Record<string, OptionValue> = {};
  if (typeof source.form === 'string') result.form = source.form;
  const targetCountries = normalizeCountryList(source.targetCountries, 'Facebook 限定受众国家');
  if (targetCountries) result.targetCountries = targetCountries;
  const feedTargetCountries = normalizeCountryList(source.feedTargetCountries, 'Facebook 优先推送国家');
  if (feedTargetCountries) result.feedTargetCountries = feedTargetCountries;
  const sponsorId = normalizeFacebookSponsorId(source.sponsorId);
  if (sponsorId) result.sponsorId = sponsorId;
  return result;
}

export const facebookPublishDefinition: PublishPlatformDefinition = Object.freeze({
  provider: 'facebook',
  executionAdapter: 'upload_post',
  constraintVersion: 'facebook-publish-v1',
  normalizeOptions(value: unknown): PlatformOptions {
    const source = platformOptions('Facebook', value, facebookOptionKeys);
    const normalized: Record<string, OptionValue> = {};
    if (typeof source.form === 'string') normalized.form = source.form;
    if (typeof source.text === 'string') normalized.text = normalizePublishText(source.text);
    const targetCountries = normalizeCountryList(source.targetCountries, 'Facebook 限定受众国家');
    if (targetCountries) normalized.targetCountries = targetCountries;
    const feedTargetCountries = normalizeCountryList(source.feedTargetCountries, 'Facebook 优先推送国家');
    if (feedTargetCountries) normalized.feedTargetCountries = feedTargetCountries;
    const sponsorId = normalizeFacebookSponsorId(source.sponsorId);
    if (sponsorId) normalized.sponsorId = sponsorId;
    return normalized;
  },
  validate(input: PublishTargetInput): PreparedPublishTarget {
    return platformPrepare('facebook', input, (form) => {
      const text = typeof input.options.text === 'string' ? input.options.text : input.text;
      validatePublishText(text, input.contentType, MAX_FACEBOOK_TEXT_CODE_POINTS);
      const kind = assertFacebookMedia(contractMediaList(input.assets), FACEBOOK_IMAGE_BYTES);
      assertFormKind(form, kind, 'Facebook');
      if (!input.linksReleased && urlLike.test(text)) {
        throw publishBatchError(422, 'PUBLISH_LINKS_NOT_RELEASED', 'Facebook 带链接分发暂未开放');
      }
      const options = buildFacebookOptions(input.options);
      return { text, options };
    }, false);
  },
  prepare(input: PublishTargetInput): PreparedPublishTarget {
    return platformPrepare('facebook', input, (form) => {
      const text = typeof input.options.text === 'string' ? input.options.text : input.text;
      validatePublishText(text, input.contentType, MAX_FACEBOOK_TEXT_CODE_POINTS);
      const kind = assertFacebookMedia(contractMediaList(input.assets), FACEBOOK_IMAGE_BYTES);
      assertFormKind(form, kind, 'Facebook');
      if (!input.linksReleased && urlLike.test(text)) {
        throw publishBatchError(422, 'PUBLISH_LINKS_NOT_RELEASED', 'Facebook 带链接分发暂未开放');
      }
      const options = buildFacebookOptions(input.options);
      return { text, options };
    }, true);
  },
});

const xOptionKeys = Object.freeze([
  'form', 'text', 'replySettings', 'isAiGenerated', 'paidPartnership',
] as const);

export const xPublishDefinition: PublishPlatformDefinition = Object.freeze({
  provider: 'x',
  executionAdapter: 'upload_post',
  constraintVersion: 'x-publish-v1',
  normalizeOptions(value: unknown): PlatformOptions {
    const source = platformOptions('X', value, xOptionKeys);
    if (source.replySettings !== undefined
      && (typeof source.replySettings !== 'string'
        || !(X_REPLY_SETTINGS as readonly string[]).includes(source.replySettings))) {
      throw platformConstraint('X 回复范围参数无效');
    }
    for (const key of ['isAiGenerated', 'paidPartnership'] as const) {
      if (source[key] !== undefined && typeof source[key] !== 'boolean') {
        throw platformConstraint('X 分发参数无效');
      }
    }
    const normalized: Record<string, OptionValue> = {};
    if (typeof source.form === 'string') normalized.form = source.form;
    if (typeof source.text === 'string') normalized.text = normalizePublishText(source.text);
    if (typeof source.replySettings === 'string' && source.replySettings !== 'everyone') {
      normalized.replySettings = source.replySettings;
    }
    if (typeof source.isAiGenerated === 'boolean' && source.isAiGenerated) {
      normalized.isAiGenerated = true;
    }
    if (typeof source.paidPartnership === 'boolean' && source.paidPartnership) {
      normalized.paidPartnership = true;
    }
    return normalized;
  },
  validate(input: PublishTargetInput): PreparedPublishTarget {
    return platformPrepare('x', input, (form) => prepareXTarget(form, input, false), false);
  },
  prepare(input: PublishTargetInput): PreparedPublishTarget {
    return platformPrepare('x', input, (form) => prepareXTarget(form, input, true), true);
  },
});

function prepareXTarget(form: PublishForm, input: PublishTargetInput, enforceOfficialHost: boolean): PreparedPublishTarget {
  const text = normalizeXText(typeof input.options.text === 'string' ? input.options.text : input.text);
  const kind = assertXMedia(contractMediaList(input.assets));
  assertFormKind(form, kind, 'X');
  if (kind === 'text' && !text) throw platformConstraint('X 纯文本分发需要正文');
  if (xTextHasLink(text)) {
    // S-126：经渠道验证支持时，X 允许携带最多 1 个当前空间已登记的企业官网链接。
    if (!input.linksReleased) {
      throw publishBatchError(422, 'X_LINKS_NOT_SUPPORTED', 'X 分发当前不支持包含链接，需经渠道验证开启');
    }
    if (enforceOfficialHost) {
      try {
        validateXOfficialWebsiteLink(text, input.allowedOfficialWebsiteHosts ?? []);
      } catch (error) {
        if (error instanceof PlatformContractError) {
          throw publishBatchError(422, error.code, error.message);
        }
        throw error;
      }
    } else if (extractTextLinks(text).length > 1) {
      throw publishBatchError(422, 'X_LINK_LIMIT_EXCEEDED', 'X 正文最多允许包含 1 个企业官网链接');
    }
  }
  const replySettings = input.options.replySettings;
  if (replySettings !== undefined
    && (typeof replySettings !== 'string' || !(X_REPLY_SETTINGS as readonly string[]).includes(replySettings))) {
    throw platformConstraint('X 回复范围参数无效');
  }
  const isAiGenerated = input.options.isAiGenerated === true;
  if (isAiGenerated && form === 'x_text') {
    throw publishFormError('PUBLISH_SETTINGS_CONFLICT', 'X 纯文本帖不支持 AI 标识，仅图片或视频帖可用');
  }
  const paidPartnership = input.options.paidPartnership === true;
  const options: Record<string, OptionValue> = { form };
  if (typeof replySettings === 'string' && replySettings !== 'everyone') options.replySettings = replySettings;
  if (isAiGenerated) options.isAiGenerated = true;
  if (paidPartnership) options.paidPartnership = true;
  return { text, options };
}

const tiktokOptionKeys = Object.freeze([
  'form', 'caption', 'privacyLevel', 'disableComment', 'disableDuet', 'disableStitch', 'isAiGenerated',
  'brandContent', 'brandOrganic',
] as const);

function tiktokOptions(value: unknown): PlatformOptions {
  const source = platformOptions('TikTok', value, tiktokOptionKeys);
  if (source.caption !== undefined && typeof source.caption !== 'string') {
    throw platformConstraint('TikTok 说明无效');
  }
  if (source.privacyLevel !== undefined
    && (typeof source.privacyLevel !== 'string'
      || !(TIKTOK_PRIVACY_LEVELS as readonly string[]).includes(source.privacyLevel))) {
    throw platformConstraint('TikTok 隐私选项无效');
  }
  for (const key of ['disableComment', 'disableDuet', 'disableStitch', 'isAiGenerated',
    'brandContent', 'brandOrganic'] as const) {
    if (source[key] !== undefined && typeof source[key] !== 'boolean') throw platformConstraint('TikTok 分发参数无效');
  }
  const normalized: Record<string, OptionValue> = {};
  if (typeof source.form === 'string') normalized.form = source.form;
  if (typeof source.caption === 'string') normalized.caption = normalizePublishText(source.caption);
  if (typeof source.privacyLevel === 'string') normalized.privacyLevel = source.privacyLevel;
  for (const key of ['disableComment', 'disableDuet', 'disableStitch', 'isAiGenerated',
    'brandContent', 'brandOrganic'] as const) {
    if (typeof source[key] === 'boolean') normalized[key] = source[key];
  }
  return normalized;
}

export const tiktokPublishDefinition: PublishPlatformDefinition = Object.freeze({
  provider: 'tiktok',
  executionAdapter: 'upload_post',
  constraintVersion: 'tiktok-publish-v1',
  normalizeOptions: tiktokOptions,
  validate(input: PublishTargetInput): PreparedPublishTarget {
    return platformPrepare('tiktok', input, (form) => prepareTikTokTarget(form, input), false);
  },
  prepare(input: PublishTargetInput): PreparedPublishTarget {
    return platformPrepare('tiktok', input, (form) => prepareTikTokTarget(form, input), true);
  },
});

function prepareTikTokTarget(form: PublishForm, input: PublishTargetInput): PreparedPublishTarget {
  const rawText = typeof input.options.caption === 'string'
    ? input.options.caption
    : input.text;
  const caption = form === 'tiktok_images'
    ? normalizeTikTokPhotoTitle(rawText)
    : normalizeTikTokCaption(rawText);
  const kind = assertTikTokMedia(contractMediaList(input.assets));
  assertFormKind(form, kind, 'TikTok');
  const booleans = {
    disableComment: input.options.disableComment === true,
    disableDuet: input.options.disableDuet === true,
    disableStitch: input.options.disableStitch === true,
    isAiGenerated: input.options.isAiGenerated === true,
    brandContent: input.options.brandContent === true,
    brandOrganic: input.options.brandOrganic === true,
  };
  if (input.options.privacyLevel !== undefined
    && (typeof input.options.privacyLevel !== 'string'
      || !(TIKTOK_PRIVACY_LEVELS as readonly string[]).includes(input.options.privacyLevel))) {
    throw platformConstraint('TikTok 隐私选项无效');
  }
  // R5 (D1)：图片帖与视频帖均要求显式选择可见范围；仅兼容未带 form 的历史旧任务回放。
  if (input.options.privacyLevel === undefined) {
    throw publishFormError('PUBLISH_SETTINGS_REQUIRED', 'TikTok 发布需要先选择可见范围');
  }
  const privacyLevel = input.options.privacyLevel as TikTokPrivacyLevel;
  if (booleans.brandContent && privacyLevel === 'SELF_ONLY') {
    throw publishFormError('PUBLISH_SETTINGS_CONFLICT', '第三方品牌披露不能使用仅自己可见');
  }
  if (form === 'tiktok_video') {
    return { text: caption, options: { form, privacyLevel, ...booleans } };
  }
  // R5 (D2/D3)：图片帖支持商业披露，不发送视频专用的合拍与拼接开关。
  return {
    text: caption,
    options: {
      form,
      privacyLevel,
      disableComment: booleans.disableComment,
      isAiGenerated: booleans.isAiGenerated,
      brandContent: booleans.brandContent,
      brandOrganic: booleans.brandOrganic,
    },
  };
}

const instagramOptionKeys = Object.freeze(['form', 'caption', 'isAiGenerated', 'shareToFeed'] as const);

function instagramOptions(value: unknown): PlatformOptions {
  const source = platformOptions('Instagram', value, instagramOptionKeys);
  if (source.caption !== undefined && typeof source.caption !== 'string') {
    throw platformConstraint('Instagram 说明无效');
  }
  for (const key of ['isAiGenerated', 'shareToFeed'] as const) {
    if (source[key] !== undefined && typeof source[key] !== 'boolean') {
      throw platformConstraint('Instagram 分发参数无效');
    }
  }
  const normalized: Record<string, OptionValue> = {};
  if (typeof source.form === 'string') normalized.form = source.form;
  if (typeof source.caption === 'string') normalized.caption = normalizePublishText(source.caption);
  if (typeof source.isAiGenerated === 'boolean') normalized.isAiGenerated = source.isAiGenerated;
  if (typeof source.shareToFeed === 'boolean') normalized.shareToFeed = source.shareToFeed;
  return normalized;
}

export const instagramPublishDefinition: PublishPlatformDefinition = Object.freeze({
  provider: 'instagram',
  executionAdapter: 'upload_post',
  constraintVersion: 'instagram-publish-v1',
  normalizeOptions: instagramOptions,
  validate(input: PublishTargetInput): PreparedPublishTarget {
    return platformPrepare('instagram', input, (form) => prepareInstagramTarget(form, input), false);
  },
  prepare(input: PublishTargetInput): PreparedPublishTarget {
    return platformPrepare('instagram', input, (form) => prepareInstagramTarget(form, input), true);
  },
});

function prepareInstagramTarget(form: PublishForm, input: PublishTargetInput): PreparedPublishTarget {
  const caption = normalizeInstagramCaption(typeof input.options.caption === 'string'
    ? input.options.caption
    : input.text);
  const kind = assertInstagramMedia(contractMediaList(input.assets));
  assertFormKind(form, kind, 'Instagram');
  const isAiGenerated = input.options.isAiGenerated === true;
  if (form === 'instagram_reel') {
    return {
      text: caption,
      options: { form, isAiGenerated, shareToFeed: input.options.shareToFeed !== false },
    };
  }
  return { text: caption, options: { form, isAiGenerated } };
}

function prepareLinkedIn(input: PublishTargetInput, checkRelease: boolean): PreparedPublishTarget {
  return platformPrepare('linkedin', input, (form) => {
    const text = normalizePublishText(input.options.text ?? input.text);
    if (!text) throw platformConstraint('LinkedIn 发布需要正文');
    validatePublishText(text, input.contentType, MAX_LINKEDIN_TEXT_CODE_POINTS);
    assertFormKind(form, assertLinkedInMedia(contractMediaList(input.assets)), 'LinkedIn');
    if (!input.linksReleased && urlLike.test(text)) {
      throw publishBatchError(422, 'PUBLISH_LINKS_NOT_RELEASED', 'LinkedIn 带链接分发暂未开放');
    }
    return { text, options: { form } };
  }, checkRelease);
}

export const linkedinPublishDefinition: PublishPlatformDefinition = Object.freeze({
  provider: 'linkedin',
  executionAdapter: 'upload_post',
  constraintVersion: 'linkedin-publish-v1',
  normalizeOptions(value: unknown): PlatformOptions {
    const source = platformOptions('LinkedIn', value, ['form', 'text']);
    return {
      ...(typeof source.form === 'string' ? { form: source.form } : {}),
      ...(source.text !== undefined ? { text: normalizePublishText(source.text) } : {}),
    };
  },
  validate: (input: PublishTargetInput) => prepareLinkedIn(input, false),
  prepare: (input: PublishTargetInput) => prepareLinkedIn(input, true),
});

export const p0PublishBatchPolicy: PublishBatchPolicy = Object.freeze({
  maximumTargets: MAX_BATCH_TARGETS,
  linkEnabledProviders: Object.freeze([]),
  platforms: Object.freeze([
    facebookPublishDefinition, xPublishDefinition, tiktokPublishDefinition, instagramPublishDefinition, linkedinPublishDefinition,
  ]),
});

export function normalizePublishBatch(body: unknown, policy: PublishBatchPolicy): NormalizedPublishBatch {
  if (!isRecord(body) || !isRecord(body.content)) throw platformConstraint('请提供分发正文、素材和目标');
  const targetAccountIds = publicIds(body.targetAccountIds, 1, MAX_BATCH_TARGETS, () =>
    platformConstraint('请提供 1–20 个不重复的渠道账号'));
  const assetIds = publicIds(body.content.assetIds, 0, 35, () =>
    publishBatchError(422, 'ASSET_VALIDATION_FAILED', '分发素材无效或不可用'));
  const sourceAssets = body.platformAssetIds;
  const byPlatform: [string, readonly string[]][] = [];
  if (sourceAssets !== undefined) {
    if (!isRecord(sourceAssets) || assetIds.length) throw publishBatchError(422, 'ASSET_VALIDATION_FAILED', '分发素材无效或不可用');
    for (const [provider, value] of Object.entries(sourceAssets)) {
      if (!policy.platforms.some((platform) => platform.provider === provider)) {
        throw publishBatchError(422, 'ASSET_VALIDATION_FAILED', '分发素材无效或不可用');
      }
      byPlatform.push([provider, publicIds(value, 0, 35, () =>
        publishBatchError(422, 'ASSET_VALIDATION_FAILED', '分发素材无效或不可用'))]);
    }
    if (new Set(byPlatform.flatMap(([, ids]) => ids)).size > 35) {
      throw publishBatchError(422, 'ASSET_VALIDATION_FAILED', '分发素材无效或不可用');
    }
  }
  const sourceOptions = body.platformOptions === undefined ? {} : body.platformOptions;
  if (!isRecord(sourceOptions)) throw platformConstraint('分发平台参数无效');

  const normalized: [string, PlatformOptions][] = [];
  for (const [provider, value] of Object.entries(sourceOptions)) {
    const definition = policy.platforms.find((platform) => platform.provider === provider);
    if (!definition) throw platformConstraint('分发平台参数无效');
    const options = definition.normalizeOptions(value);
    if (Object.keys(options).length) normalized.push([provider, options]);
  }
  return {
    targetAccountIds,
    content: { text: normalizePublishText(body.content.text), assetIds },
    ...(sourceAssets === undefined ? {} : { platformAssetIds: Object.fromEntries(byPlatform) }),
    platformOptions: Object.fromEntries(normalized),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

export function publishBatchRequestHash(intent: NormalizedPublishBatch): string {
  return createHash('sha256').update(JSON.stringify(canonical(intent))).digest('hex');
}

/**
 * 兼容旧版（0435bd03 及之前）不含 `form` 的 TikTok 幂等摘要：
 * 旧版会在 `tiktokOptions()` 中自动补全 `privacyLevel: 'PUBLIC_TO_EVERYONE'` 与 4 个布尔默认值。
 * 仅用于重放已受理的旧幂等键比对，绝不改变新批次的必填校验与落库逻辑。
 */
export function publishBatchLegacyRequestHashes(
  body: unknown,
  intent: NormalizedPublishBatch,
): readonly string[] {
  if (!isRecord(body) || !isRecord(body.platformOptions) || !Object.hasOwn(body.platformOptions, 'tiktok')) {
    return [];
  }
  const rawTikTok = body.platformOptions.tiktok;
  if (!isRecord(rawTikTok) || typeof rawTikTok.form === 'string') return [];
  const currentTikTok = intent.platformOptions.tiktok ?? {};
  const legacyTikTok: Record<string, OptionValue> = {
    ...currentTikTok,
    privacyLevel: typeof currentTikTok.privacyLevel === 'string'
      ? currentTikTok.privacyLevel
      : 'PUBLIC_TO_EVERYONE',
    disableComment: currentTikTok.disableComment === true,
    disableDuet: currentTikTok.disableDuet === true,
    disableStitch: currentTikTok.disableStitch === true,
    isAiGenerated: currentTikTok.isAiGenerated === true,
  };
  const legacyIntent: NormalizedPublishBatch = {
    ...intent,
    platformOptions: { ...intent.platformOptions, tiktok: legacyTikTok },
  };
  const legacyHash = publishBatchRequestHash(legacyIntent);
  const currentHash = publishBatchRequestHash(intent);
  return legacyHash === currentHash ? [] : [legacyHash];
}

export function publishContentType(assets: readonly PublishTargetMedia[]): BatchContentType {
  if (!assets.length) return 'text';
  if (assets.every((asset) => asset.kind === 'image')) return 'photos';
  if (assets.length === 1 && assets[0]?.kind === 'video') return 'video';
  throw publishFormError('PUBLISH_FORM_MEDIA_MISMATCH', '同一平台只能发布图片或单条视频，不能混投');
}
