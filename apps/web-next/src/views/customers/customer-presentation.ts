import dayjs from 'dayjs';
import { useI18n } from 'vue-i18n';
import type {
  CanonicalCompanyDetail, CanonicalContact, CanonicalContactPoint, LeadPackageData,
} from '@/api/domains/customers';
import { formatCompanyScale, humanizeChannelType, humanizeContactPointStatus } from '@/utils/humanize-labels';
import { isSuppressed } from './compliance-gates';

interface ProfilePoint extends CanonicalContactPoint {
  sourceType?: string | null;
  sourceUrl?: string | null;
  emailType?: string | null;
  phoneType?: string | null;
  confidence?: number | null;
}

export interface ProfileContact extends CanonicalContact {
  avatarUrl?: string | null;
  buyingRole?: string | null;
  affiliationStatus?: string | null;
  identityConfidence?: number | null;
  primarySourceUrl?: string | null;
  lastSeenAt?: string | null;
  titleLastSeenAt?: string | null;
  contactPoints?: ProfilePoint[];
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

export function pointDisplay(contact: ProfileContact, point: ProfilePoint, locale: string) {
  const status = isSuppressed(contact.suppression) || isSuppressed(point.suppression)
    ? 'BLOCKED' : optionalText(point.status).toUpperCase() || 'UNVERIFIED';
  const canCopy = status !== 'BLOCKED' && status !== 'INVALID';
  const risky = status === 'RISKY' || status === 'CATCH_ALL_RISKY';
  return {
    status,
    canCopy,
    canVerify: point.type.toLowerCase() === 'email' && (status === 'UNVERIFIED' || risky),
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
