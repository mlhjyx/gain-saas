import { canShowContactPhoto, hasDisplayableAvatar } from '@/domains/customers/contact-avatar';
import { isLiveSupplierPortal } from '../../../../../packages/shared/src/qualified-delivery';
import dayjs from 'dayjs';
import { useI18n } from 'vue-i18n';
import type {
  CanonicalCompanyDetail, CanonicalContact, CanonicalContactPoint, CompanyChannelItem, LeadPackageData,
} from '@/api/domains/customers';
import { formatCompanyScale, humanizeChannelType, humanizeContactPointStatus } from '@/utils/humanize-labels';
import { isSuppressed } from './compliance-gates';
import { sanctionsHeld } from '@/domains/customers/lead-eligibility';

interface ProfilePoint extends CanonicalContactPoint {
  sourceType?: string | null;
  sourceUrl?: string | null;
  emailType?: string | null;
  phoneType?: string | null;
  confidence?: number | null;
}

export interface ProfileContact extends CanonicalContact {
  companySuppressed?: boolean;
  buyingRole?: string | null;
  affiliationStatus?: string | null;
  identityConfidence?: number | null;
  primarySourceUrl?: string | null;
  lastSeenAt?: string | null;
  titleLastSeenAt?: string | null;
  contactPoints?: ProfilePoint[];
}

export function profileAvatar(contact: ProfileContact) {
  if (contact.companySuppressed || !canShowContactPhoto(contact) || isSuppressed(contact.suppression)) return;
  return { contactId: contact.id, fullName: contact.fullName, avatarUrl: contact.avatarUrl ?? null };
}

export function profileContacts(detail: CanonicalCompanyDetail | undefined): ProfileContact[] {
  const contacts = (detail?.company.contacts ?? []).filter(c => !c.companyId || c.companyId === detail?.company.id);
  const annotated = detail?.company.status?.toUpperCase() === 'SUPPRESSED'
    ? contacts.map(contact => ({ ...contact, companySuppressed: true })) : contacts;
  return [...annotated].sort((a, b) =>
    Number(a.affiliationStatus === 'FORMER_SUSPECTED') - Number(b.affiliationStatus === 'FORMER_SUSPECTED') ||
    Number(hasDisplayableAvatar(profileAvatar(b))) - Number(hasDisplayableAvatar(profileAvatar(a))));
}

// Only show bound, live procurement links. A canonical detail may predate
// the current lead package, so prefer the latter when a lead is open.
export function displayCompanyChannels(channels: CompanyChannelItem[], live?: CompanyChannelItem[]) {
  const portals = (live ?? channels).filter(isLiveSupplierPortal);
  return [...channels.filter(item => item.channel !== 'supplier_portal'), ...portals];
}

// A colleague's customer can still expose company-wide channels explicitly allowed
// by the package. These are display-only and must never enter outreachTargets.
export function publicCompanyChannels(pkg?: LeadPackageData): CompanyChannelItem[] {
  const access = pkg?.memberContactAccess;
  if (!pkg || access?.channelsRestrictedByAssignment !== false ||
      ['suppressed', 'sanctions_hold'].includes(pkg.status?.toLowerCase()) || sanctionsHeld(pkg.sanctions?.status)) return [];
  return (pkg.company_channels ?? []).filter(item => {
    const mode = optionalText(item.outreach_mode ?? item.outreachMode).toUpperCase();
    return item.channel !== 'supplier_portal' && !!optionalText(item.value) && !!optionalText(item.channel) &&
      !isSuppressed(item.suppression) && !['BLOCKED', 'INVALID', 'SUPPRESSED'].includes(optionalText(item.status).toUpperCase()) &&
      optionalText(item.email_type ?? item.emailType).toLowerCase() !== 'personal' &&
      mode !== 'BLOCKED' && item.review !== 'PENDING';
  });
}

interface CompanyFacts {
  industry?: string | null;
  region?: string | null;
  employeeCount?: number | null;
  revenueUsd?: number | null;
  summary?: string | null;
}

export function optionalText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

export function companySnapshot(
  detail: (CanonicalCompanyDetail & { company_profile?: CompanyFacts }) | undefined,
  lead: LeadPackageData | undefined,
  locale: string,
) {
  const company = detail?.company as (CanonicalCompanyDetail['company'] & CompanyFacts) | undefined;
  const fields = [company, lead?.company as (LeadPackageData['company'] & CompanyFacts) | undefined,
    detail?.company_profile, lead?.company_profile];
  const text = (key: keyof CompanyFacts) => fields.map(row => optionalText(row?.[key])).find(Boolean);
  const metric = (key: keyof CompanyFacts, alias: string) =>
    [...fields.map(row => row?.[key]), lead?.company_profile?.[alias]]
      .find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0);
  return {
    description: [text('industry'), text('region') || optionalText(lead?.company.city)].filter(Boolean).join(' · '),
    summary: text('summary'),
    scale: formatCompanyScale(metric('employeeCount', 'employee_count'), metric('revenueUsd', 'revenue_usd'), locale),
  };
}

export function confidencePercent(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) return '';
  return Math.round(value <= 1 ? value * 100 : value) + '%';
}

export function profileDate(raw: unknown) {
  const text = optionalText(raw);
  return text && dayjs(text).isValid() ? dayjs(text).format('YYYY-MM-DD') : '';
}

// Address verification and permission to use this person for this buyer are
// independent. The engine can preserve a VALID email on a former employee.
export function pointActions(contact: ProfileContact, point: ProfilePoint) {
  const mode = point.outreachMode;
  const verification = optionalText(point.verificationState).toUpperCase();
  const rawStatus = optionalText(point.status).toUpperCase() || 'UNVERIFIED';
  const imageState = verification && verification !== 'UNKNOWN' ? verification : rawStatus;
  const pendingReview = point.review === 'PENDING' ||
    ((point.pageLocation === 'image_ocr' || point.sourceType === 'image_ocr') && imageState !== 'VALID');
  const prohibited = contact.companySuppressed || pendingReview || isSuppressed(contact.suppression) || isSuppressed(point.suppression) ||
    contact.affiliationStatus === 'FORMER_SUSPECTED' || mode === 'BLOCKED' ||
    rawStatus === 'BLOCKED' || verification === 'BLOCKED';
  const invalid = rawStatus === 'INVALID' || verification === 'INVALID';
  const verified = rawStatus === 'VALID' || verification === 'VALID';
  const status = prohibited ? 'BLOCKED' : invalid ? 'INVALID' : verified ? 'VALID' : rawStatus;
  const actionable = !prohibited && !invalid && (mode === 'MANUAL_DIRECT' || mode === 'AUTO_EMAIL_ELIGIBLE');
  const copyValue = actionable ? optionalText(point.copyValue) : '';
  const email = point.type.toLowerCase() === 'email';
  const canTarget = !!copyValue && verified && (!email || mode === 'AUTO_EMAIL_ELIGIBLE');
  // Pattern guesses are PROFILE_VIEW_ONLY until the server verifies them.
  // Eligibility to check the address never grants copy or outreach permission.
  const canVerify = !!point.id && point.type === 'email' && !prohibited && !invalid &&
    ['UNVERIFIED', 'RISKY', 'CATCH_ALL_RISKY'].includes(status);
  return { status, copyValue, viewOnly: !copyValue && !prohibited && !invalid, canCopy: !!copyValue,
    canTarget, canCompose: canTarget && email, canVerify, pendingReview };
}

export function pointDisplay(contact: ProfileContact, point: ProfilePoint, locale: string) {
  const actions = pointActions(contact, point);
  const { status, canCopy } = actions;
  const risky = status === 'RISKY' || status === 'CATCH_ALL_RISKY';
  return {
    ...actions,
    label: humanizeContactPointStatus(status, locale),
    dot: !canCopy ? 'gs-dot-cinnabar' : status === 'VALID' ? 'gs-dot-pine' : risky ? 'gs-dot-brass' : 'gs-dot-neutral',
  };
}

export function useCustomerLabels() {
  const { t, locale } = useI18n();
  function deniedLabel(item: { channel: string; reason: string | null }, optedOut: boolean) {
    const channel = humanizeChannelType(item.channel === 'mailto' ? 'email' : item.channel, locale.value);
    const reason = item.reason?.toUpperCase();
    if (optedOut || reason === 'OPT_OUT') return channel + ' · ' + t('workbench.compliance.optedOut');
    if (reason === 'DNC' || reason === 'DO_NOT_CONTACT') return channel + ' · ' + t('workbench.compliance.doNotContact');
    return channel + ' · ' + t('workbench.compliance.stateBlock');
  }
  function formatEvidenceFieldLabel(raw: string | null | undefined) {
    const field = optionalText(raw).replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/[-\s.]+/g, '_');
    const key = Object.hasOwn(evidenceFields, field) ? evidenceFields[field] : undefined;
    return key ? t('workbench.detail.evidenceFieldLabels.' + key) : t('workbench.detail.evidenceBadge');
  }
  return { formatEvidenceFieldLabel, deniedLabel };
}

const evidenceFields: Record<string, string> = {
  domain: 'domain',
  country: 'country',
  channel: 'channel',
  profile: 'profile',
  sanctions: 'sanctions',
  address: 'address',
  product_catalog_match: 'productCatalogMatch',
  procurement_page_verified: 'procurementPageVerified',
  iso_9001_certificate: 'iso9001Certificate',
  official_domain_verified: 'officialDomainVerified',
  trade_show_exhibitor: 'tradeShowExhibitor',
  customs_shipment_record: 'customsShipmentRecord',
  company_website_product: 'companyWebsiteProduct',
  certification_verified: 'certificationVerified',
  website: 'website',
  catalog_page: 'catalogPage',
  contact_page: 'contactPage',
  company_profile: 'companyProfile',
  trade_signal: 'tradeSignal',
  full_name: 'name',
  name: 'name',
  title: 'title',
  job_title: 'title',
  department: 'department',
  email: 'email',
  phone: 'phone',
  linkedin: 'linkedin',
  contact: 'contact',
  contact_point: 'contact',
};
