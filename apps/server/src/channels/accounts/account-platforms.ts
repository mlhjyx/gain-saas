import { accountError } from './channel-account-errors.js';

export type ChannelProvider = 'facebook' | 'x' | 'tiktok' | 'instagram';

export interface AccountPlatform {
  readonly provider: ChannelProvider;
  readonly executionAdapter: 'upload_post';
  readonly capabilityVersion: string;
  /** Facebook 需要先选择 Page 作为目标；X 的账号本身就是发布目标。 */
  readonly requiresDestination: boolean;
  readonly label: string;
}

export const accountPlatforms: Readonly<Record<ChannelProvider, AccountPlatform>> = Object.freeze({
  facebook: Object.freeze({
    provider: 'facebook',
    executionAdapter: 'upload_post',
    capabilityVersion: 'facebook-publish-v1',
    requiresDestination: true,
    label: 'Facebook',
  }),
  x: Object.freeze({
    provider: 'x',
    executionAdapter: 'upload_post',
    capabilityVersion: 'x-publish-v1',
    requiresDestination: false,
    label: 'X',
  }),
  tiktok: Object.freeze({
    provider: 'tiktok',
    executionAdapter: 'upload_post',
    capabilityVersion: 'tiktok-publish-v1',
    requiresDestination: false,
    label: 'TikTok',
  }),
  /** Instagram 专业账号授权后账号本身就是发布目标，不经过 Page 候选选择。 */
  instagram: Object.freeze({
    provider: 'instagram',
    executionAdapter: 'upload_post',
    capabilityVersion: 'instagram-publish-v1',
    requiresDestination: false,
    label: 'Instagram',
  }),
});

export function accountPlatform(provider: unknown): AccountPlatform {
  if (provider === 'facebook' || provider === 'x' || provider === 'tiktok' || provider === 'instagram') {
    return accountPlatforms[provider];
  }
  throw accountError(422, 'CHANNEL_PLATFORM_UNSUPPORTED', '当前仅开放 Facebook、X、TikTok 与 Instagram 授权');
}
