import type { OnboardingCompanyInput, OnboardingPreview } from '@/api/domains/catalog';
import { countryFlag } from '@/utils/country';

export function previewCompanyInput(
  preview: OnboardingPreview,
  form: { name: string; website: string },
): OnboardingCompanyInput {
  const targetMarkets = preview.markets.flatMap(({ code }) =>
    typeof code === 'string' && countryFlag(code) ? [code.trim().toUpperCase()] : [],
  );
  return {
    name: preview.name || form.name.trim() || undefined,
    website: preview.website || form.website.trim() || undefined,
    industry: preview.industry?.suggested?.label || preview.industry?.raw || undefined,
    industryCode: preview.industry?.suggested?.code || undefined,
    products: preview.products.map(({ name }) => name).filter(Boolean),
    targetMarkets: [...new Set(targetMarkets)],
  };
}

export function isCompanyConfirmed(status: string | undefined) {
  return status === 'ACTIVE';
}

export function canConfirmCompany(status: string | undefined) {
  return status === 'REVIEW';
}
