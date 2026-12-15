import type { CompanyChannelItem, LeadPackage } from '#/api/gainos';

import { evaluateT0Channels, isSafeLinkedinUrl, normalizePhoneDigits } from '@gain-saas/shared';

const websiteContactKinds = new Set(['contact_form', 'contact_page', 'impressum_page', 'supplier_page']);
const hosts = new Map([
  ['facebook', ['facebook.com', 'fb.com']],
  ['instagram', ['instagram.com']],
  ['whatsapp', ['whatsapp.com', 'wa.me']],
  ['x', ['x.com', 'twitter.com']],
  ['youtube', ['youtube.com', 'youtu.be']],
]);

export function hasPublicContactAccess(pkg: LeadPackage): boolean {
  return pkg.status !== 'SUPPRESSED' &&
    !['potential_match', 'confirmed_true_hit'].includes(pkg.sanctions?.status ?? '');
}

export function canUseContactPoint(status?: string): boolean {
  return !['BLOCKED', 'INVALID', 'RISKY'].includes(status?.toUpperCase() ?? '');
}

/** S-155：风险地址（RISKY）允许查证和保存草稿（实际发送前仍走完整投递性核验），BLOCKED 与 INVALID 仍禁止。 */
export function canVerifyOrDraftContactPoint(status?: string): boolean {
  return !['BLOCKED', 'INVALID'].includes(status?.toUpperCase() ?? '');
}

export function isRiskyContactPoint(status?: string): boolean {
  return (status?.toUpperCase() ?? '') === 'RISKY';
}

export function safePublicUrl(value?: string | null): string {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value.trim())) return '';
  try {
    const parsed = new URL(value.trim());
    return parsed.hostname && !parsed.username && !parsed.password
      ? parsed.href
      : '';
  } catch {
    return '';
  }
}

export function publicSocialUrl(platform: string, value: string): string {
  const url = safePublicUrl(value);
  if (!url) return '';
  if (platform === 'linkedin' && !isSafeLinkedinUrl(url)) return '';
  const allowedHosts = hosts.get(platform);
  const hostname = new URL(url).hostname;
  if (allowedHosts && !allowedHosts.some((host) => hostname === host || hostname.endsWith(`.${host}`))) return '';
  return url;
}

export function contactEmailHref(lead: LeadPackage, value: string): string {
  if (!hasPublicContactAccess(lead)) return '';
  const email = value.trim();
  if (lead.company_channels?.some(ch => ch.channel === 'email' && ch.value.trim().toLowerCase() === email.toLowerCase() &&
    (ch.status !== 'VALID' || ch.review || ch.suppression?.suppressed))) return '';
  const allowed = evaluateT0Channels({
    companyName: lead.company.name,
    countryCode: lead.company.country,
    email,
  }).channels.mailto.allowed;
  if (!allowed) return '';
  return 'mailto:' + encodeURIComponent(email).replace('%40', '@');
}

export function canDialCompanyPhone(row: CompanyChannelItem): boolean {
  return row.channel === 'phone' && Boolean(contactPhoneHref(row.value)) &&
    row.review !== 'PENDING' && row.outreach_mode !== 'BLOCKED' &&
    canVerifyOrDraftContactPoint(row.status) && !row.suppression?.suppressed;
}

export function contactPhoneHref(value: string): string {
  const phone = value.trim();
  if (!/^\+?[0-9 ().-]+$/.test(phone)) return '';
  const digits = normalizePhoneDigits(phone);
  return digits ? 'tel:' + (phone.startsWith('+') ? '+' : '') + digits : '';
}

export function focusContactChannel(id: string): void {
  const card = document.getElementById(id);
  card?.scrollIntoView({ block: 'nearest' });
  card?.focus({ preventScroll: true });
}

export function companyContactPaths(pkg: LeadPackage) {
  if (!hasPublicContactAccess(pkg)) return [];
  const paths = new Map<string, { sourceUrl?: string; status?: string; url: string }>();
  // 仅合并路径尾斜杠，保留查询、锚点及实际跳转原址。公司核验结论优先于旧的联系点。
  function keyOf(url: string) {
    const parsed = new URL(url);
    return parsed.origin + parsed.pathname.replace(/\/+$/u, '') + parsed.search + parsed.hash;
  }
  const restricted = new Set<string>();
  for (const item of pkg.company_channels ?? []) {
    if (item.channel !== 'form_url') continue;
    const url = safePublicUrl(item.value);
    if (!url) continue;
    const key = keyOf(url);
    if (item.status !== 'VALID' || item.review || item.suppression?.suppressed) {
      restricted.add(key);
      paths.delete(key);
    } else if (!restricted.has(key) && !paths.has(key)) {
      paths.set(key, { sourceUrl: safePublicUrl(item.source_url), status: item.status, url });
    }
  }
  for (const item of pkg.contact_points ?? []) {
    if (item.kind === 'contact_form' && item.status !== 'VALID') continue;
    if (!websiteContactKinds.has(item.kind) || ['BLOCKED', 'INVALID'].includes(item.status)) continue;
    const url = safePublicUrl(item.url);
    if (!url) continue;
    const key = keyOf(url);
    if (!restricted.has(key) && !paths.has(key)) paths.set(key, { status: item.status, url });
  }
  return [...paths.values()];
}

export function companyPublicProfiles(pkg: LeadPackage) {
  if (!hasPublicContactAccess(pkg)) return [];
  const source = [...(pkg.social_profiles ?? [])];
  for (const point of pkg.contact_points ?? []) {
    if (point.kind === 'linkedin_company_page' && !['BLOCKED', 'INVALID'].includes(point.status)) {
      source.push({ platform: 'linkedin', url: point.url });
    }
  }
  const profiles = new Map<
    string,
    {
      platform: string;
      source?: string;
      suppression?: import('@gain-saas/shared').ChannelSuppressionStatus | null;
      url: string;
    }
  >();
  for (const item of source) {
    const name = item.platform.trim().toLowerCase();
    const platform = name === 'twitter' ? 'x' : name;
    const url = publicSocialUrl(platform, item.url);
    if (!platform || !url) continue;
    const key = `${platform}:${url}`;
    const existing = profiles.get(key);
    if (!existing || item.source || item.suppression?.suppressed) {
      profiles.set(key, {
        platform,
        source: item.source ?? existing?.source,
        suppression: item.suppression ?? existing?.suppression,
        url,
      });
    }
  }
  return [...profiles.values()];
}

/** A recorded way to write to the company. General contact pages and phone numbers do not qualify. */
export function hasCompanyWrittenContact(pkg: LeadPackage): boolean {
  if (!hasPublicContactAccess(pkg)) return false;
  const hasCompanyChannel = pkg.company_channels?.some((item) => {
    if (item.review || item.status !== 'VALID' || item.suppression?.suppressed) return false;
    if (item.channel === 'email') return Boolean(contactEmailHref(pkg, item.value));
    return item.channel === 'form_url' && Boolean(safePublicUrl(item.value));
  });
  const hasExplicitForm = pkg.contact_points?.some((item) =>
    item.kind === 'contact_form' && item.status === 'VALID' && Boolean(safePublicUrl(item.url)),
  );
  return Boolean(hasCompanyChannel || hasExplicitForm || companyPublicProfiles(pkg).some((profile) => {
    if (profile.platform !== 'whatsapp') return false;
    const url = new URL(profile.url);
    if (url.hostname === 'wa.me') return /^\/(?:\d{7,15}|message\/[a-z0-9]+)\/?$/i.test(url.pathname);
    return /^\/send\/?$/.test(url.pathname) && /^\+?\d{7,15}$/.test(url.searchParams.get('phone') ?? '');
  }));
}

/** Prefer the applied delivery revision for accepted leads. A missing field identifies a legacy event. */
export function deliveredCompanyPackage(pkg: LeadPackage): LeadPackage {
  const delivery = pkg.qualifiedDelivery;
  if (!delivery) return pkg;
  const liveProfileSuppressions = new Map<string, import('@gain-saas/shared').ChannelSuppressionStatus>();
  for (const profile of pkg.social_profiles ?? []) {
    if (profile.suppression?.suppressed) {
      liveProfileSuppressions.set(`${profile.platform.toLowerCase()}\n${profile.url.trim().toLowerCase()}`, profile.suppression);
    }
  }
  const channels = delivery.company_channels;
  const profiles = delivery.social_profiles;
  // A historical delivery must never resurrect an invalidated address or override live review status.
  const mergedCompanyChannels = (pkg.company_channels ?? []).filter(ch =>
    ch.imageReviewId || !channels || channels.some(snapshot =>
      (snapshot.channel === 'form' ? 'form_url' : snapshot.channel) === ch.channel &&
      snapshot.value.trim().toLowerCase() === ch.value.trim().toLowerCase()));
  const mergedProfiles = [
    ...(profiles ?? pkg.social_profiles ?? []).map((p) => {
      const liveSup = liveProfileSuppressions.get(`${p.platform.toLowerCase()}\n${p.url.trim().toLowerCase()}`);
      return liveSup ? { ...p, suppression: liveSup } : p;
    }),
    ...(channels ?? [])
      .filter((c) => c.channel === 'whatsapp')
      .map((c) => {
        const liveSup = liveProfileSuppressions.get(`whatsapp\n${c.value.trim().toLowerCase()}`);
        return { platform: 'whatsapp', url: c.value, ...(liveSup ? { suppression: liveSup } : {}) };
      }),
  ];
  return {
    ...pkg,
    company_channels: mergedCompanyChannels,
    social_profiles: mergedProfiles,
    contact_points: pkg.contact_points?.filter(p => !(channels && p.kind === 'contact_form') &&
      !(profiles && ['linkedin_company_page','x_company_account'].includes(p.kind))),
  };
}
