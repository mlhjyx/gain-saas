import type { SocialChannelAccount, SocialPlatformCapability, SocialProvider } from '@/api/domains/social';

export const socialProviders: readonly SocialProvider[] = ['facebook', 'instagram', 'tiktok', 'x', 'linkedin'];

export function canSelectAccount(account: SocialChannelAccount, capability?: SocialPlatformCapability) {
  return socialProviders.some(provider => provider === account.provider) &&
    account.connectionStatus?.trim().toLowerCase() === 'connected' && !account.unbindPending &&
    !account.profileMissing && account.riskStatus?.trim().toLowerCase() !== 'disabled' &&
    account.healthStatus?.trim().toLowerCase() !== 'unavailable' &&
    capability?.provider === account.provider && capability.limits.maxTargets > 0 &&
    capability.forms.some(form => form.enabled && capability.contentTypes.includes(form.contentType));
}

// A reconnected destination can retain its account id. Never transfer the previous audience
// across generations or guess a target from its name or the draft's display snapshot.
export function tikTokIdentity(ids: readonly string[], accounts: ReadonlyMap<string, SocialChannelAccount>) {
  let target: SocialChannelAccount | undefined;
  for (const id of ids) {
    const account = accounts.get(id);
    if (!account) return '';
    if (account.provider !== 'tiktok') continue;
    if (target) return '';
    target = account;
  }
  return target ? JSON.stringify([target.id, target.generation, target.externalIdentifier]) : '';
}

const privacyFields = ['privacyLevel', 'disableComment', 'disableDuet', 'disableStitch'] as const;

// Keep copy disclosures (brand and AI) when changing the audience.
export function tikTokPrivacy(options: Record<string, unknown>) {
  const fields = options.tiktok;
  const source = fields && typeof fields === 'object' ? fields as Record<string, unknown> : {};
  return privacyFields.map(key => source[key]);
}

export function withoutTikTokPrivacy(options: Record<string, unknown>) {
  const fields = options.tiktok;
  if (!fields || typeof fields !== 'object') return options;
  const tiktok: Record<string, unknown> = { ...fields };
  for (const key of privacyFields) delete tiktok[key];
  return { ...options, tiktok };
}
