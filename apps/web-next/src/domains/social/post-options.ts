import type { SocialProvider, SocialPublishDraft, SocialPlatformCapability } from '@/api/domains/social';

export const replyScopes = ['everyone', 'following', 'mentionedUsers', 'subscribers', 'verified'] as const;

export interface DistributionSettings {
  targetCountries: string;
  feedTargetCountries: string;
  sponsorId: string;
  replySettings: string;
  isAiGenerated: boolean;
  paidPartnership: boolean;
}

export function readSettings(draft: SocialPublishDraft | null): DistributionSettings {
  const options = draft?.editorState.providerOptions as Record<string, Record<string, unknown>> | undefined;
  const fb = options?.facebook;
  const x = options?.x;
  return {
    targetCountries: (fb?.targetCountries as string[] | undefined)?.join(', ') ?? '',
    feedTargetCountries: (fb?.feedTargetCountries as string[] | undefined)?.join(', ') ?? '',
    sponsorId: String(fb?.sponsorId ?? ''),
    replySettings: String(x?.replySettings ?? 'everyone'),
    isAiGenerated: x?.isAiGenerated === true,
    paidPartnership: x?.paidPartnership === true,
  };
}

// 4020 expects two-letter codes, normalized independently for targeting and feed targeting.
export function countryCodes(value: string) {
  if (!value.trim()) return [];
  return [...new Set(value.trim().split(/[\s,，;；]+/).map(code => code.toUpperCase()))].sort();
}

export function distributionProblem(settings: DistributionSettings, providers: SocialProvider[], textOnly: boolean) {
  if (providers.includes('facebook')) {
    for (const input of [settings.targetCountries, settings.feedTargetCountries]) {
      const codes = countryCodes(input);
      if (codes.length > 25 || codes.some(code => !/^[A-Z]{2}$/.test(code))) return 'social.delivery.invalidCountries';
    }
    const sponsor = settings.sponsorId.trim();
    if (sponsor && !/^[0-9]{1,32}$/.test(sponsor)) return 'social.delivery.invalidSponsor';
  }
  if (providers.includes('x')) {
    if (!replyScopes.some(scope => scope === settings.replySettings)) return 'social.delivery.invalidReply';
    if (textOnly && settings.isAiGenerated) return 'social.delivery.textAi';
  }
  return '';
}

export interface ComposeAssetItem {
  assetId: string;
  kind: 'image' | 'video';
  mimeType: string;
  fileName: string;
  byteLength: number;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  previewUrl: string | null;
  isLocalObjectUrl: boolean;
  localFile?: File;
  unavailable?: boolean;
  igCropped?: boolean;
}

export type MediaOverrides = Partial<Record<SocialProvider, ComposeAssetItem[]>>;
export type CropSource = ComposeAssetItem & { position: number };
export type MediaIntent = { provider: SocialProvider; kind: 'video' | 'crop' };
export type MediaSelection = { file: File; original?: File; existing?: CropSource };
export type PublishForm = SocialPlatformCapability['forms'][number];
export interface PlatformMedia {
  provider: SocialProvider;
  assets: ComposeAssetItem[];
  custom: boolean;
  limit: number;
  allowsText: boolean;
  textOnly: boolean;
  supported: boolean;
  text: string;
  customText: boolean;
  cropLocked: boolean;
  allowVideo: boolean;
  allowCrop: boolean;
}

export function instagramDimensionsValid(asset: ComposeAssetItem) {
  const { width, height } = asset;
  if (!width || !height || width < 320 || width > 1440 || height < 1) return false;
  const aspect = width / height;
  return aspect >= 2 / 3 - 0.001 && aspect <= 1.91 + 0.001;
}
