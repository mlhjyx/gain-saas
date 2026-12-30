import type { SocialCustomText, SocialDraftAssetView, SocialProvider, SocialPublishDraft } from '@/api/domains/social';
import type { ComposeAssetItem, CropSource, MediaOverrides } from './post-options';

export function sameCustomText(left: SocialCustomText = {}, right: SocialCustomText = {}) {
  return Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([key, text]) => typeof text === 'string' &&
      text.normalize('NFC') === right[key as SocialProvider]?.normalize('NFC'));
}

export function draftExcerpt(draft: SocialPublishDraft) {
  return draft.commonText.trim() || Object.values(draft.editorState.customText ?? {})
    .find(value => typeof value === 'string' && value.trim()) || '';
}

// The previous composer confirmed one Instagram override. An explicit crop_source
// is archival only. Never infer a finished crop from its source or its filename.
export function validCropLayout(draft: SocialPublishDraft) {
  const sources = draft.assets.filter(asset => asset.scope === 'crop_source');
  const finished = draft.assets.filter(asset => asset.igCropped);
  if (!sources.length && !finished.length) return true;
  const image = finished[0];
  if (finished.length !== 1 || !image || image.kind !== 'image' || image.scope === 'crop_source') return false;
  if (sources.some(source => source.provider !== 'instagram' || source.kind === 'video' ||
      draft.assets.some(asset => asset.scope !== 'crop_source' && asset.assetId === source.assetId))) return false;
  const overrides = draft.assets.filter(asset => asset.provider === 'instagram' && asset.scope === 'override');
  if (image.scope === 'override') return image.provider === 'instagram' && overrides.length === 1;
  const providers = draft.editorState.mediaOverrideProviders;
  return image.scope === 'shared' && !image.provider && !overrides.length &&
    !(Array.isArray(providers) && providers.includes('instagram')) &&
    draft.assets.filter(asset => asset.scope === 'shared').length === 1;
}

export type SavedSlot = Pick<SocialDraftAssetView, 'assetId' | 'position' | 'scope' | 'provider' | 'igCropped'> & {
  fileName?: string;
};

export function draftSlots(shared: ComposeAssetItem[], overrides: MediaOverrides, original: SocialPublishDraft | null,
  sources: readonly CropSource[]): SavedSlot[] {
  const retained = original?.assets ?? [];
  function slots(items: ComposeAssetItem[], provider: SocialProvider | ''): SavedSlot[] {
    const scope = provider ? 'override' : 'shared';
    const old = retained.filter(slot => slot.scope === scope && slot.provider === provider)
      .sort((a, b) => a.position - b.position);
    const unchanged = items.length === old.length && items.every((item, i) => item.assetId === old[i]?.assetId);
    return items.map((item, i) => {
      const prior = unchanged ? old[i] : undefined;
      const fileName = prior ? prior.fileName : item.fileName;
      return {
        scope, provider, position: prior?.position ?? i, assetId: item.assetId, igCropped: item.igCropped === true,
        ...(fileName ? { fileName } : {}),
      };
    });
  }
  return [
    ...slots(shared, ''),
    ...Object.entries(overrides).flatMap(([provider, items]) => slots(items, provider as SocialProvider)),
    ...sources.map(({ assetId, position, fileName }): SavedSlot => {
      const prior = retained.find(asset => asset.scope === 'crop_source' && asset.assetId === assetId);
      const name = prior ? prior.fileName : fileName;
      return { scope: 'crop_source', provider: 'instagram', assetId, position, igCropped: false,
        ...(name ? { fileName: name } : {}) };
    }),
  ];
}

export function sameMediaSlots(slots: readonly Omit<SavedSlot, 'fileName'>[], saved: SocialDraftAssetView[]) {
  return slots.length === saved.length && slots.every(slot => saved.some(asset =>
    asset.assetId === slot.assetId && asset.position === slot.position && asset.provider === slot.provider &&
    asset.scope === slot.scope && asset.igCropped === slot.igCropped));
}
