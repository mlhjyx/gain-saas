import type { CompanyChannelItem, LeadPackage } from '#/api/gainos';

import type { ChannelSuppressionStatus } from '@gain-saas/shared';

import {
  companyContactKey,
  companyPhoneNumber,
  evaluateT0Channels,
  filterLiveCompanyContacts,
  isSafeLinkedinUrl,
  whatsappContactKey,
  whatsappRestrictionKey,
} from '@gain-saas/shared';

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
  const key = companyContactKey('email', email);
  if (!key) return '';
  const sameEmail = (ch: CompanyChannelItem) => companyContactKey(ch.channel, ch.value) === key;
  if (lead.company_channels?.some(sameEmail)) {
    const rows = liveContacts(lead).company_channels.filter(sameEmail);
    if (!rows.length || rows.some(ch => ch.status !== 'VALID' || ch.suppression?.suppressed)) return '';
  }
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
    row.review !== 'PENDING' && row.outreach_mode !== 'BLOCKED' && row.outreach_mode !== 'PROFILE_VIEW_ONLY' &&
    canVerifyOrDraftContactPoint(row.status) && !row.suppression?.suppressed;
}

export function contactPhoneHref(value: string): string {
  const dial = companyPhoneNumber(value);
  return /^\+?\d{7,15}$/u.test(dial) ? 'tel:' + dial : '';
}

export function focusContactChannel(id: string): void {
  const card = document.getElementById(id);
  card?.scrollIntoView({ block: 'nearest' });
  card?.focus({ preventScroll: true });
}

export function companyContactPaths(pkg: LeadPackage) {
  if (!hasPublicContactAccess(pkg)) return [];
  const paths = new Map<string, { isForm: boolean; sourceUrl?: string; status?: string; url: string }>();
  // 仅合并路径尾斜杠，保留查询、锚点及实际跳转原址。公司核验结论优先于旧的联系点。
  const restricted = new Set<string>();
  const live = liveContacts(pkg);
  for (const item of live.company_channels) {
    if (item.channel !== 'form_url') continue;
    const url = safePublicUrl(item.value);
    if (!url) continue;
    const key = companyContactKey('form', url);
    if (!key) continue;
    if (item.status !== 'VALID' || item.review || item.suppression?.suppressed) {
      restricted.add(key);
      paths.delete(key);
    } else if (!restricted.has(key) && !paths.has(key)) {
      paths.set(key, { isForm: true, sourceUrl: safePublicUrl(item.source_url), status: item.status, url });
    }
  }
  for (const item of live.contact_points) {
    if (item.kind === 'contact_form' && item.status !== 'VALID') continue;
    if (!websiteContactKinds.has(item.kind) || ['BLOCKED', 'INVALID'].includes(item.status)) continue;
    const url = safePublicUrl(item.url);
    if (!url) continue;
    const key = companyContactKey('form', url);
    if (!key) continue;
    const isForm = item.kind === 'contact_form';
    if (!restricted.has(key) && (!paths.has(key) || (isForm && !paths.get(key)?.isForm))) {
      paths.set(key, { isForm, status: item.status, url });
    }
  }
  return [...paths.values()];
}

function liveContacts(pkg: LeadPackage) {
  return filterLiveCompanyContacts(pkg.company_channels ?? [], pkg.contact_points ?? [], pkg.social_profiles ?? []);
}

export function companyPublicProfiles(pkg: LeadPackage) {
  if (!hasPublicContactAccess(pkg)) return [];
  const live = liveContacts(pkg);
  // Project current company channels for display only. Do not append numbers to social snapshots.
  const source = [...live.social_profiles];
  for (const item of live.company_channels) {
    if (item.channel === 'whatsapp') source.push({ platform: 'whatsapp', url: item.value, suppression: item.suppression });
  }
  for (const point of live.contact_points) {
    if (point.kind === 'linkedin_company_page' && !['BLOCKED', 'INVALID'].includes(point.status)) {
      source.push({ platform: 'linkedin', url: point.url });
    }
  }
  const profiles = new Map<
    string,
    {
      platform: string;
      source?: string;
      suppression?: ChannelSuppressionStatus | null;
      url: string;
    }
  >();
  for (const item of source) {
    const name = item.platform.trim().toLowerCase();
    const platform = name === 'twitter' ? 'x' : name;
    // A suppressed bare number or legacy alias is display text for revocation only.
    const disabledKey = platform === 'whatsapp' && item.suppression?.suppressed
      ? whatsappRestrictionKey(item.url) : null;
    const url = disabledKey ? item.url : publicSocialUrl(platform, item.url);
    if (!platform || !url) continue;
    const target = platform === 'whatsapp' ? (disabledKey ?? whatsappContactKey(url)) : url;
    if (!target) continue;
    const key = `${platform}:${target}`;
    const existing = profiles.get(key);
    if (existing?.suppression?.suppressed && (!item.suppression?.suppressed || existing.suppression.revocable)) continue;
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
  const live = liveContacts(pkg);
  const hasEmail = live.company_channels.some(item => item.channel === 'email' && !item.review &&
    item.status === 'VALID' && !item.suppression?.suppressed && Boolean(contactEmailHref(pkg, item.value)));
  return hasEmail || companyContactPaths(pkg).some(path => path.isForm) ||
    companyPublicProfiles(pkg).some(profile => profile.platform === 'whatsapp' && !profile.suppression?.suppressed);
}

export type DeliveredCompanyPackage = LeadPackage & { unavailableWhatsApp: ReadonlySet<string> };

/** Prefer the applied delivery revision for accepted leads. A missing field identifies a legacy event. */
export function deliveredCompanyPackage(pkg: LeadPackage): DeliveredCompanyPackage {
  const live = liveContacts(pkg);
  const delivery = pkg.qualifiedDelivery;
  if (!delivery) return { ...pkg, ...live };
  const channels = delivery.company_channels;
  const profiles = delivery.social_profiles;
  const deliveredKeys = new Map(channels?.map(row => [companyContactKey(row.channel, row.value), row.status]));
  deliveredKeys.delete('');
  const deliveredProfiles = new Set(profiles?.map(row => companyContactKey(row.platform, row.url)).filter(Boolean));
  return {
    ...pkg,
    unavailableWhatsApp: live.unavailableWhatsApp,
    company_channels: live.company_channels.filter(ch => {
      // Suppression management stays visible even when the BFF prunes the delivery snapshot.
      if (ch.suppression?.suppressed) return true;
      if (ch.channel === 'whatsapp') {
        const key = whatsappContactKey(ch.value);
        if (!key) return false;
        if (!key.startsWith('+')) return true;
        return !channels || deliveredKeys.get(companyContactKey(ch.channel, ch.value)) === 'VALID';
      }
      return !channels || deliveredKeys.has(companyContactKey(ch.channel, ch.value));
    }),
    social_profiles: live.social_profiles.filter(profile => {
      if (profile.platform.trim().toLowerCase() === 'whatsapp') {
        const key = whatsappContactKey(profile.url);
        if (profile.suppression?.suppressed) {
          return !live.company_channels.some(ch => ch.channel === 'whatsapp' && ch.suppression?.suppressed &&
            (ch.suppression.revocable || !profile.suppression?.revocable) && key && whatsappContactKey(ch.value) === key);
        }
        return key && !key.startsWith('+');
      }
      return !profiles || deliveredProfiles.has(companyContactKey(profile.platform, profile.url));
    }),
    contact_points: live.contact_points.filter(p => {
      if (channels && p.kind === 'contact_form') return deliveredKeys.get(companyContactKey(p.kind, p.url)) === 'VALID';
      return !(profiles && ['linkedin_company_page', 'x_company_account'].includes(p.kind));
    }),
  };
}
