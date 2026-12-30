import type { SocialPlatformCapability, SocialPublishTaskItem } from '@/api/domains/social';

export const DEFAULT_MAX_VIDEO_BYTES = 100_000_000;
export const LINKEDIN = {
  maxText: 3_000, maxImages: 4, maxImageBytes: 5_000_000, requiresDestination: true,
} as const;
export function linkedInMediaAllowed(assets: readonly { kind: string; mimeType: string; byteLength: number }[]) {
  if (assets.length === 1 && assets[0]?.kind === 'video') return assets[0].mimeType === 'video/mp4';
  return assets.length <= LINKEDIN.maxImages && assets.every(asset => asset.kind === 'image' &&
    ['image/jpeg', 'image/png'].includes(asset.mimeType) && asset.byteLength > 0 && asset.byteLength <= LINKEDIN.maxImageBytes);
}

export function linkedInTextAllowed(text: string) {
  return Array.from(text).length <= LINKEDIN.maxText;
}

const privacyLevels = new Set(['PUBLIC_TO_EVERYONE', 'MUTUAL_FOLLOW_FRIENDS', 'FOLLOWER_OF_CREATOR', 'SELF_ONLY']);
export function tikTokVisibility(loading: boolean, error: boolean, raw: unknown) {
  const options: string[] = Array.isArray(raw) ? raw.filter(v => privacyLevels.has(v)) : [];
  const state = loading ? 'loading' : error || !options.length ? 'blocked' : 'ready';
  return { state, options: state === 'ready' ? options : [] };
}

const urlGlobal = /(?:https?:\/\/[^\s<>()[\]"']+|www\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?(?:\.[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?)+(?:\/[^\s<>()[\]"']*)?|(?:^|[^a-z\d.@-])((?:[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?\.)+(?:[a-z]{2,63}|xn--[a-z\d-]{2,59})(?:\/[^\s<>()[\]"']*)?)\b)/giu;

export function extractPublishLinks(value: string): string[] {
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

export function validateXLinksClient(capability: SocialPlatformCapability | undefined, text: string) {
  const links = extractPublishLinks(text);
  if (!links.length) return true;
  const limits = capability?.limits;
  if (!limits || !limits.maxOfficialWebsiteLinks || links.length > limits.maxOfficialWebsiteLinks) return false;
  const allowed = (limits.allowedOfficialWebsiteHosts ?? []).map(normalizeHost).filter(Boolean);
  return links.every(link => {
    const host = normalizeHost(link);
    return !!host && allowed.some(site => host === site || host.endsWith('.' + site));
  });
}

export function isRemoteDeletable(task: SocialPublishTaskItem, canManage: boolean) {
  return canManage && (task.provider === 'facebook' || task.provider === 'x') &&
    task.status === 'succeeded' && !task.deletedAt && !task.manualDeleted &&
    !['deleted', 'deleted_missing', 'manual_deleted', 'deleting'].includes(String(task.deleteState)) &&
    task.deleteErrorCode !== 'DELETE_IDENTITY_CHANGED';
}

export function canUndoManualDelete(task: SocialPublishTaskItem, canManage: boolean, deleted: boolean) {
  return canManage && deleted && task.deleteState === 'manual_deleted';
}
