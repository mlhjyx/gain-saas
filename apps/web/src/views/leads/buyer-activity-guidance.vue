<script lang="ts" setup>
import type { LeadPackage } from '#/api/gainos';

import { computed } from 'vue';

import { formatDateTime } from '@gain-saas/shared';

import { $t } from '#/locales';

import { safePublicUrl } from './public-contact-paths';

const props = defineProps<{ fit: LeadPackage['fit']; historical: boolean }>();

// Only use translated evidence fields from the current package. A role alone
// cannot establish what the company does with the product.
const roles = new Set([
  'distributor', 'retail_private_label', 'brand_sourcing', 'ecommerce_seller',
  'oem_integrator', 'end_user_factory', 'converter_processor', 'project_contractor',
  'aftermarket_service', 'institution_public', 'commercial_bulk', 'trading_agent',
]);
// Mirror roleAllowsActivity in Backend discovery/buyer-verification.ts.
const rolesByActivity = new Map([
  ['sale', new Set(['distributor', 'retail_private_label', 'ecommerce_seller', 'aftermarket_service'])],
  ['sourcing', roles],
  ['integration', new Set(['oem_integrator', 'converter_processor', 'project_contractor'])],
  ['use', new Set(['end_user_factory', 'commercial_bulk', 'institution_public', 'aftermarket_service', 'converter_processor'])],
  ['contract', new Set(['project_contractor', 'institution_public'])],
]);
const source = computed(() => {
  const fit = props.fit;
  if (fit?.verdict !== 'match' || fit.buyerVerification?.status !== 'verified' || !fit.buyerSource) return;
  const { primaryRole, activity, observedAt } = fit.buyerSource;
  const allowedRoles = activity === undefined ? roles : rolesByActivity.get(activity);
  if (!primaryRole || !allowedRoles?.has(primaryRole)) return;
  const url = safePublicUrl(fit.buyerSource.url);
  if (!url.startsWith('https://') || typeof observedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(observedAt)) return;
  const time = Date.parse(observedAt);
  if (!Number.isFinite(time) || time > Date.now()) return;
  return { primaryRole, activity, observedAt, url };
});
</script>

<template>
  <template v-if="source">
    <div v-if="source.activity && !historical" class="mt-2 text-sm leading-relaxed" data-gs="buyer-activity">
      <strong class="block">{{ $t(`gainos.leads.buyerVerification.activities.${source.activity}.label`) }}</strong>
      <span data-gs="buyer-activity-next">{{ $t(`gainos.leads.buyerVerification.activities.${source.activity}.next`) }}</span>
    </div>
    <p class="text-xs text-[var(--gs-fg-muted)]" data-gs="buyer-source">
      {{ $t(`gainos.leads.buyerVerification.roles.${source.primaryRole}`) }} ·
      <a :href="source.url" target="_blank" rel="noopener noreferrer">{{ $t('gainos.leads.buyerVerification.viewSource') }}</a>
      · {{ formatDateTime(source.observedAt) }}
    </p>
  </template>
</template>
