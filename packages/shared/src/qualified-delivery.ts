/** Optional company-only fields on LeadQualified v2 and LeadQualifiedContactsRefreshed v1. */
export type QualifiedChannel = {
  channel: 'email' | 'form' | 'phone' | 'whatsapp';
  value: string;
  status: 'UNVERIFIED' | 'VALID' | 'RISKY';
  source_url: string | null;
}
export type QualifiedSocial = {
  platform: 'linkedin' | 'facebook' | 'instagram' | 'x' | 'youtube' | 'whatsapp';
  url: string;
  source: 'contact_point' | 'structured_org';
}
export interface QualifiedDelivery {
  company_channels?: QualifiedChannel[];
  social_profiles?: QualifiedSocial[];
}

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const https = (v: unknown): v is string => {
  if (typeof v !== 'string' || !v.startsWith('https://') || v.length > 2048) return false;
  try { const u = new URL(v); return !u.username && !u.password && !u.search && !u.hash && !u.port; } catch { return false; }
};
function channel(v: unknown): boolean {
  if (!object(v) || Object.keys(v).length !== 4 || typeof v.value !== 'string' ||
      typeof v.status !== 'string' || !['VALID','RISKY','UNVERIFIED'].includes(v.status) || !(v.source_url === null || https(v.source_url))) return false;
  switch (v.channel) {
    case 'email': return /^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(v.value);
    case 'phone': return /^\+[1-9]\d{6,14}$/u.test(v.value);
    case 'form': return https(v.value);
    case 'whatsapp': return /^https:\/\/wa\.me\/[1-9]\d{6,14}$/u.test(v.value);
    default: return false;
  }
}
function social(v: unknown): boolean {
  if (!object(v) || Object.keys(v).length !== 3 || !https(v.url) ||
      (v.source !== 'structured_org' && v.source !== 'contact_point')) return false;
  const url = new URL(v.url);
  const host = url.hostname.replace(/^www\./u, '');
  switch (v.platform) {
    case 'linkedin': return /^(?:[a-z]{2}\.)?linkedin\.com$/u.test(host) && /^\/company\/[\w%-]+\/?$/iu.test(url.pathname);
    case 'whatsapp': return /^https:\/\/wa\.me\/[1-9]\d{6,14}$/u.test(v.url);
    case 'facebook': return ['facebook.com', 'fb.com'].includes(host) && /^\/[\w.-]+\/?$/u.test(url.pathname);
    case 'instagram': return host === 'instagram.com' && /^\/[\w.]+\/?$/u.test(url.pathname);
    case 'x': return ['twitter.com', 'x.com'].includes(host) && /^\/\w{1,15}\/?$/u.test(url.pathname);
    case 'youtube': return host === 'youtube.com' && /^\/(?:@[\w.-]+|(?:channel|c|user)\/[\w.-]+)\/?$/iu.test(url.pathname);
    default: return false;
  }
}
export function validQualifiedDelivery(v: Record<string, unknown>): v is Record<string, unknown> & QualifiedDelivery {
  return (v.company_channels === undefined || (Array.isArray(v.company_channels) && v.company_channels.every(channel))) &&
    (v.social_profiles === undefined || (Array.isArray(v.social_profiles) && v.social_profiles.every(social)));
}
