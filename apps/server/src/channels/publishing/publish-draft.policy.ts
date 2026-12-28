import { createHash } from 'node:crypto';
import {
  CHANNEL_PLATFORM_PROVIDERS,
  channelWorkspaceId,
  isChannelPlatformProvider,
  type ChannelPlatformProvider,
} from '../persistence/channel.repository.js';
import { publishBatchError } from './publish-batch-errors.js';
import { isPublishForm, MAX_BATCH_TARGETS } from './publish-batch-policy.js';

export type DraftAssetScope = 'crop_source' | 'override' | 'shared';

export interface DraftAccountSnapshot {
  displayName: string;
  provider: ChannelPlatformProvider;
}

export interface NormalizedDraftAsset {
  assetId: string;
  fileName?: string;
  igCropped: boolean;
  position: number;
  provider: '' | ChannelPlatformProvider;
  scope: DraftAssetScope;
}

export interface NormalizedDraftEditorState {
  customText: Partial<Record<ChannelPlatformProvider, string>>;
  evidenceDraftId?: string;
  mediaOverrideProviders: ChannelPlatformProvider[];
  pinnedForms: Partial<Record<ChannelPlatformProvider, boolean>>;
  providerOptions: Partial<Record<ChannelPlatformProvider, Record<string, unknown>>>;
  selectedForms: Partial<Record<ChannelPlatformProvider, string>>;
  targetAccountIds: string[];
  targetAccountSnapshots: Record<string, DraftAccountSnapshot>;
}

export interface NormalizedPublishDraft {
  assets: readonly NormalizedDraftAsset[];
  commonText: string;
  editorState: NormalizedDraftEditorState;
  providers: readonly ChannelPlatformProvider[];
}

const MAX_DRAFT_TEXT_CODE_POINTS = 100_000;
const MAX_DRAFT_ASSETS = 60;
const MAX_FILE_NAME_LENGTH = 255;
const MAX_SPONSOR_ID_LENGTH = 64;
const MAX_COUNTRIES_IN_DRAFT = 50;
const ALLOWED_SCOPES = new Set<DraftAssetScope>(['shared', 'override', 'crop_source']);
const ALLOWED_OPTION_KEYS: Readonly<Record<ChannelPlatformProvider, ReadonlySet<string>>> = Object.freeze({
  facebook: new Set(['targetCountries', 'feedTargetCountries', 'sponsorId']),
  linkedin: new Set<string>(),
  instagram: new Set(['isAiGenerated', 'shareToFeed']),
  tiktok: new Set([
    'privacyLevel', 'disableComment', 'disableDuet', 'disableStitch',
    'isAiGenerated', 'brandContent', 'brandOrganic',
  ]),
  x: new Set(['replySettings', 'isAiGenerated', 'paidPartnership']),
});

function draftError(status: number, code: string, message: string) {
  return publishBatchError(status, code, message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function normalizeText(value: unknown, field: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string' || /\x00|\p{Surrogate}/u.test(value)) {
    throw draftError(422, 'DRAFT_VALIDATION_FAILED', `${field}格式无效`);
  }
  const normalized = value.normalize('NFC');
  let count = 0;
  for (const _char of normalized) {
    if (++count > MAX_DRAFT_TEXT_CODE_POINTS) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', `${field}超出草稿最大长度限制`);
    }
  }
  return normalized;
}

function normalizeAccountIds(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_BATCH_TARGETS) {
    throw draftError(422, 'DRAFT_VALIDATION_FAILED', `目标账号最多选择 ${MAX_BATCH_TARGETS} 个`);
  }
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const id = typeof item === 'string' ? channelWorkspaceId(item) : null;
    if (!id) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '目标账号编号无效');
    if (!seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

function normalizeSnapshots(raw: unknown, allowedIds: ReadonlySet<string>): Record<string, DraftAccountSnapshot> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '账号快照格式无效');
  const result: Record<string, DraftAccountSnapshot> = {};
  for (const [key, value] of Object.entries(raw)) {
    const id = channelWorkspaceId(key);
    if (!id || !allowedIds.has(id) || !isRecord(value)) continue;
    if (!isChannelPlatformProvider(value.provider)) continue;
    const displayName = typeof value.displayName === 'string'
      ? value.displayName.normalize('NFC').trim().slice(0, 160)
      : '';
    if (displayName) {
      result[id] = { displayName, provider: value.provider };
    }
  }
  return result;
}

function normalizeSelectedForms(raw: unknown): Partial<Record<ChannelPlatformProvider, string>> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '发布形态参数无效');
  const result: Partial<Record<ChannelPlatformProvider, string>> = {};
  for (const [provider, form] of Object.entries(raw)) {
    if (!isChannelPlatformProvider(provider)) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '发布形态包含不支持的平台');
    }
    if (form === undefined || form === null || form === '') continue;
    if (!isPublishForm(form) || !form.startsWith(`${provider}_`)) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '发布形态与平台不匹配');
    }
    result[provider] = form;
  }
  return result;
}

function normalizePinnedForms(raw: unknown): Partial<Record<ChannelPlatformProvider, boolean>> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '形态固定标记无效');
  const result: Partial<Record<ChannelPlatformProvider, boolean>> = {};
  for (const [provider, value] of Object.entries(raw)) {
    if (!isChannelPlatformProvider(provider)) continue;
    if (value === true) result[provider] = true;
  }
  return result;
}

function normalizeCustomText(raw: unknown): Partial<Record<ChannelPlatformProvider, string>> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '分平台正文格式无效');
  const result: Partial<Record<ChannelPlatformProvider, string>> = {};
  for (const [provider, value] of Object.entries(raw)) {
    if (!isChannelPlatformProvider(provider)) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '分平台正文包含不支持的平台');
    }
    if (value === undefined || value === null) continue;
    result[provider] = normalizeText(value, `${provider} 独立正文`);
  }
  return result;
}

function normalizeOverrideProviders(raw: unknown): ChannelPlatformProvider[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '素材覆盖平台列表无效');
  const result: ChannelPlatformProvider[] = [];
  const seen = new Set<ChannelPlatformProvider>();
  for (const item of raw) {
    if (!isChannelPlatformProvider(item)) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '素材覆盖列表包含不支持的平台');
    }
    if (!seen.has(item)) {
      seen.add(item);
      result.push(item);
    }
  }
  return result;
}

function normalizeProviderOptionMap(
  provider: ChannelPlatformProvider,
  raw: unknown,
): Record<string, unknown> {
  if (!isRecord(raw)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', `${provider} 平台设置格式无效`);
  const allowed = ALLOWED_OPTION_KEYS[provider];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.has(key)) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', `${provider} 包含不支持的设置项`);
    }
    if (value === undefined || value === null) continue;
    if (key === 'targetCountries' || key === 'feedTargetCountries') {
      if (!Array.isArray(value) || value.length > MAX_COUNTRIES_IN_DRAFT) {
        throw draftError(422, 'DRAFT_VALIDATION_FAILED', '国家代码列表无效');
      }
      const list: string[] = [];
      const seen = new Set<string>();
      for (const code of value) {
        if (typeof code !== 'string') throw draftError(422, 'DRAFT_VALIDATION_FAILED', '国家代码无效');
        const upper = code.trim().toUpperCase();
        if (!/^[A-Z]{2}$/.test(upper)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '国家代码需为两位 ISO 字母');
        if (!seen.has(upper)) {
          seen.add(upper);
          list.push(upper);
        }
      }
      if (list.length) out[key] = list;
      continue;
    }
    if (key === 'sponsorId' || key === 'privacyLevel' || key === 'replySettings') {
      if (typeof value !== 'string' || /\x00|\p{Surrogate}/u.test(value)) {
        throw draftError(422, 'DRAFT_VALIDATION_FAILED', `${provider} 文本设置无效`);
      }
      const trimmed = value.trim();
      if (trimmed.length > MAX_SPONSOR_ID_LENGTH) {
        throw draftError(422, 'DRAFT_VALIDATION_FAILED', `${provider} 文本设置过长`);
      }
      if (trimmed) out[key] = trimmed;
      continue;
    }
    if (typeof value !== 'boolean') {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', `${provider} 开关设置无效`);
    }
    out[key] = value;
  }
  return out;
}

function normalizeProviderOptions(raw: unknown): Partial<Record<ChannelPlatformProvider, Record<string, unknown>>> {
  if (raw === undefined || raw === null) return {};
  if (!isRecord(raw)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '分平台设置格式无效');
  const result: Partial<Record<ChannelPlatformProvider, Record<string, unknown>>> = {};
  for (const [provider, value] of Object.entries(raw)) {
    if (!isChannelPlatformProvider(provider)) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '分平台设置包含不支持的平台');
    }
    if (value === undefined || value === null) continue;
    const normalized = normalizeProviderOptionMap(provider, value);
    if (Object.keys(normalized).length > 0) result[provider] = normalized;
  }
  return result;
}

function normalizeAssets(raw: unknown): NormalizedDraftAsset[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '草稿素材列表格式无效');
  if (raw.length > MAX_DRAFT_ASSETS) {
    throw draftError(422, 'DRAFT_VALIDATION_FAILED', `单条草稿最多关联 ${MAX_DRAFT_ASSETS} 个素材`);
  }
  const out: NormalizedDraftAsset[] = [];
  const slotSeen = new Set<string>();
  for (const entry of raw) {
    if (!isRecord(entry)) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '草稿素材条目无效');
    const scope = entry.scope;
    if (typeof scope !== 'string' || !ALLOWED_SCOPES.has(scope as DraftAssetScope)) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '草稿素材作用域无效');
    }
    let provider: '' | ChannelPlatformProvider = '';
    if (scope === 'shared') {
      if (entry.provider !== undefined && entry.provider !== null && entry.provider !== '') {
        throw draftError(422, 'DRAFT_VALIDATION_FAILED', '共用素材不能指定平台');
      }
    } else {
      if (!isChannelPlatformProvider(entry.provider)) {
        throw draftError(422, 'DRAFT_VALIDATION_FAILED', '分平台素材缺少有效平台标识');
      }
      provider = entry.provider;
    }
    const position = entry.position;
    if (typeof position !== 'number' || !Number.isSafeInteger(position) || position < 0 || position >= 100) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '草稿素材排序位置无效');
    }
    const assetId = typeof entry.assetId === 'string' ? channelWorkspaceId(entry.assetId) : null;
    if (!assetId) throw draftError(422, 'DRAFT_VALIDATION_FAILED', '草稿素材编号无效');
    const slotKey = `${scope}:${provider}:${position}`;
    if (slotSeen.has(slotKey)) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '草稿素材位置重复');
    }
    slotSeen.add(slotKey);

    let fileName: string | undefined;
    if (typeof entry.fileName === 'string') {
      const cleaned = entry.fileName.replace(/[\x00-\x1f\x7f]/g, '').trim()
        .slice(0, MAX_FILE_NAME_LENGTH).replace(/\p{Surrogate}/gu, '');
      if (cleaned) fileName = cleaned;
    }
    out.push({
      assetId,
      ...(fileName ? { fileName } : {}),
      igCropped: entry.igCropped === true,
      position,
      provider,
      scope: scope as DraftAssetScope,
    });
  }
  out.sort((a, b) =>
    a.scope.localeCompare(b.scope)
    || a.provider.localeCompare(b.provider)
    || a.position - b.position,
  );
  return out;
}

function hasSubstantialContent(commonText: string, state: NormalizedDraftEditorState, assets: readonly NormalizedDraftAsset[]): boolean {
  if (commonText.trim().length > 0) return true;
  if (assets.length > 0) return true;
  if (state.targetAccountIds.length > 0) return true;
  if (Object.values(state.customText).some((t) => typeof t === 'string' && t.trim().length > 0)) return true;
  if (Object.keys(state.selectedForms).length > 0) return true;
  if (Object.keys(state.providerOptions).length > 0) return true;
  if (state.mediaOverrideProviders.length > 0) return true;
  if (state.evidenceDraftId) return true;
  return false;
}

export function deriveDraftProviders(
  state: NormalizedDraftEditorState,
  assets: readonly NormalizedDraftAsset[],
  accountProviderMap?: ReadonlyMap<string, ChannelPlatformProvider>,
): ChannelPlatformProvider[] {
  const found = new Set<ChannelPlatformProvider>();
  for (const id of state.targetAccountIds) {
    const p = accountProviderMap?.get(id) ?? state.targetAccountSnapshots[id]?.provider;
    if (p) found.add(p);
  }
  for (const p of Object.keys(state.selectedForms)) {
    if (isChannelPlatformProvider(p)) found.add(p);
  }
  for (const p of Object.keys(state.customText)) {
    if (isChannelPlatformProvider(p)) found.add(p);
  }
  for (const p of state.mediaOverrideProviders) {
    found.add(p);
  }
  for (const asset of assets) {
    if (asset.provider && isChannelPlatformProvider(asset.provider)) found.add(asset.provider);
  }
  for (const p of Object.keys(state.providerOptions)) {
    if (isChannelPlatformProvider(p)) found.add(p);
  }
  return CHANNEL_PLATFORM_PROVIDERS.filter((p) => found.has(p));
}

export function normalizePublishDraftInput(body: unknown): NormalizedPublishDraft {
  if (!isRecord(body)) {
    throw draftError(422, 'DRAFT_VALIDATION_FAILED', '请提供有效的草稿内容');
  }
  const commonText = normalizeText(body.commonText, '共用正文');
  if (body.editorState !== undefined && !isRecord(body.editorState)) {
    throw draftError(422, 'DRAFT_VALIDATION_FAILED', '草稿编辑设置格式无效');
  }
  const rawState = body.editorState ?? {};
  const targetAccountIds = normalizeAccountIds(rawState.targetAccountIds);
  const allowedIdSet = new Set(targetAccountIds);
  const targetAccountSnapshots = normalizeSnapshots(rawState.targetAccountSnapshots, allowedIdSet);
  const selectedForms = normalizeSelectedForms(rawState.selectedForms);
  const pinnedForms = normalizePinnedForms(rawState.pinnedForms);
  const customText = normalizeCustomText(rawState.customText);
  const mediaOverrideProviders = normalizeOverrideProviders(rawState.mediaOverrideProviders);
  const providerOptions = normalizeProviderOptions(rawState.providerOptions);
  const rawEvidenceId = rawState.evidenceDraftId;
  let evidenceDraftId: string | undefined;
  if (rawEvidenceId !== undefined && rawEvidenceId !== null && rawEvidenceId !== '') {
    if (typeof rawEvidenceId !== 'string' || /\x00|\p{Surrogate}/u.test(rawEvidenceId) || rawEvidenceId.trim().length > 128) {
      throw draftError(422, 'DRAFT_VALIDATION_FAILED', '复核文稿引用无效');
    }
    evidenceDraftId = rawEvidenceId.trim();
  }

  const assets = normalizeAssets(body.assets);
  const overrideProviderSet = new Set(mediaOverrideProviders);
  for (const asset of assets) {
    if (asset.scope === 'override' && asset.provider) {
      overrideProviderSet.add(asset.provider);
    }
  }

  const editorState: NormalizedDraftEditorState = {
    customText,
    ...(evidenceDraftId ? { evidenceDraftId } : {}),
    mediaOverrideProviders: CHANNEL_PLATFORM_PROVIDERS.filter((p) => overrideProviderSet.has(p)),
    pinnedForms,
    providerOptions,
    selectedForms,
    targetAccountIds,
    targetAccountSnapshots,
  };

  if (!hasSubstantialContent(commonText, editorState, assets)) {
    throw draftError(422, 'DRAFT_EMPTY', '草稿内容为空，请至少填写正文、添加素材或选择目标账号后再保存');
  }

  return {
    assets,
    commonText,
    editorState,
    providers: deriveDraftProviders(editorState, assets),
  };
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

export function publishDraftRequestHash(input: NormalizedPublishDraft): string {
  return createHash('sha256').update(JSON.stringify(canonical(input))).digest('hex');
}

const VALID_SINGLE_BYTE_RANGE = /^bytes=(\d+)-(\d*)$/;

/** 仅允许单段标准字节区间（如 bytes=0-1048575 或 bytes=0-），拒绝非法或多段 Range。 */
export function parseSingleByteRange(rawHeader: string | undefined): {
  valid: boolean;
  normalized?: string;
  start?: number;
  end?: number;
} {
  if (!rawHeader) return { valid: true };
  const trimmed = rawHeader.trim();
  const match = VALID_SINGLE_BYTE_RANGE.exec(trimmed);
  if (!match) return { valid: false };
  const start = Number(match[1]);
  const end = match[2] === '' ? undefined : Number(match[2]);
  if (!Number.isSafeInteger(start) || start < 0) return { valid: false };
  if (end !== undefined && (!Number.isSafeInteger(end) || end < start)) return { valid: false };
  return {
    valid: true,
    normalized: end === undefined ? `bytes=${start}-` : `bytes=${start}-${end}`,
    start,
    end,
  };
}
