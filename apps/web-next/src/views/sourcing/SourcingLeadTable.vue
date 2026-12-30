<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { Check, Eye } from '@lucide/vue';
import { canAcceptLead, isCustomerStatus } from '@/api/domains/sourcing';
import type { LeadListItem } from '@/api/domains/customers';
import type { useLeadWhatsAppProgress } from '@/components/chat/lead-wa-status';
import { UiBadge, UiButton } from '@/components/ui';
import { CompanyDualBadge, CountryFlagSvg } from '@/components/visual';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import { formatCountryLabel } from '@/utils/country';
import { useCustomerPreviews } from '../customers/customer-previews';
import LeadContactActions from '../customers/LeadContactActions.vue';
import { restriction } from './lead-visibility';
import { normalizeScore, revisionLabel } from './presentation';

const props = defineProps<{
  leads: LeadListItem[]; activeId: string; acceptingId: string | null;
  canAccept: (lead: LeadListItem) => boolean; progress: ReturnType<typeof useLeadWhatsAppProgress>;
}>();
const emit = defineEmits<{ inspect: [lead: LeadListItem]; customer: [lead: LeadListItem]; accept: [lead: LeadListItem] }>();
const { t, locale } = useI18n();
const previews = useCustomerPreviews();
function verifiedCompany(lead: LeadListItem) {
  const ids = [lead.canonicalCompanyId, lead.canonical_company_id, lead.company?.canonicalCompanyId, lead.company?.canonical_company_id]
    .filter((id): id is string => id != null);
  return new Set(ids).size === 1 ? ids[0] : undefined;
}
function people(lead: LeadListItem) {
  const n = lead.channelSummary?.decisionMakerCount;
  return typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? t('sourcing.suite.count', { n }) : '';
}

function leadStatusBadge(lead: LeadListItem): {
  label: string;
  tone: 'success' | 'warning' | 'danger' | 'neutral' | 'info';
} {
  switch (restriction(lead)) {
    case 'sanctions': return { label: t('sourcing.leads.statusSanctionsHold'), tone: 'danger' };
    case 'suppressed': return { label: t('sourcing.leads.statusSuppressed'), tone: 'danger' };
    case 'pending': return { label: t('sourcing.leads.statusPending'), tone: 'warning' };
    case 'excluded': return { label: t('sourcing.leads.statusRejected'), tone: 'neutral' };
  }
  if (isCustomerStatus(lead.status)) return { label: t('sourcing.leads.statusAccepted'), tone: 'success' };
  if (lead.queue === 'recommended' && lead.fitVerdict === 'match' && canAcceptLead(lead)) {
    return { label: t('sourcing.leads.statusRecommended'), tone: 'success' };
  }
  return { label: t('sourcing.leads.statusNeedsReview'), tone: 'info' };
}

// Cache the displayed summaries between drawer and button updates. Keep
// acceptance and customer navigation bound to the original, current lead.
const leadRows = computed(() => props.leads.map(lead => ({
  lead,
  companyId: verifiedCompany(lead),
  confirmed: !restriction(lead) && CONFIRMED_STATUSES.includes(lead.status?.toUpperCase() ?? ''),
  country: formatCountryLabel(lead.company?.country, locale.value, false),
  score: normalizeScore(lead.totalScore),
  badge: leadStatusBadge(lead),
  revision: revisionLabel(lead, t),
})));

</script>

<template>
  <div class="lead-list overflow-x-auto px-3">
    <table class="w-full border-collapse text-left">
      <thead class="gs-table-head bg-surface">
        <tr>
          <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colCompany') }}</th>
          <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colCountry') }}</th>
          <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colScore') }}</th>
          <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colSignals') }}</th>
          <th class="px-4 py-2.5 font-medium">{{ t('sourcing.leads.colStatus') }}</th>
          <th class="px-4 py-2.5 text-right font-medium">{{ t('sourcing.leads.colActions') }}</th>
        </tr>
      </thead>
      <tbody>
        <tr
          v-for="{ lead, companyId, confirmed, country, score, badge, revision } in leadRows"
          :key="lead.id"
          class="gs-table-row cursor-pointer"
          :class="{ 'gs-row-selected': activeId === lead.id }"
          :aria-current="activeId === lead.id ? 'true' : undefined"
          :data-selected="activeId === lead.id ? 'true' : undefined"
          :data-gs="`sourcing-lead-row-${lead.id}`"
          @click="emit('inspect', lead)"
        >
          <td class="px-4 py-3">
            <div class="flex items-center gap-3">
              <CompanyDualBadge :stable-id="companyId || lead.id" :name="lead.company?.name?.trim() || t('sourcing.leads.unknownCompany')"
                :portrait-url="companyId && !restriction(lead) ? previews.read(companyId)?.people[0]?.avatarUrl : undefined" />
              <div class="min-w-0">
                <p class="max-w-48 truncate text-sm font-semibold text-ink-primary">
                  {{ lead.company?.name?.trim() || t('sourcing.leads.unknownCompany') }}
                </p>
                <p class="max-w-48 truncate text-xs text-ink-muted">
                  {{ lead.company?.domain?.trim() || t('sourcing.leads.noDomain') }}
                </p>
              </div>
            </div>
          </td>

          <td class="px-4 py-3 text-xs font-medium text-ink-secondary">
            <CountryFlagSvg v-if="lead.company?.country" :iso="lead.company.country" class="mr-1" decorative />
            {{ country || t('sourcing.leads.unknownCountry') }}
          </td>

          <td class="px-4 py-3">
            <span
              v-if="score !== null"
              :class="
                score >= 75
                  ? 'gs-triad-mint'
                  : score >= 50
                    ? 'gs-triad-amber'
                    : 'gs-triad-slate'
              "
              class="gs-tabular"
            >
              {{ t('sourcing.leads.scoreLabel', { score }) }}
            </span>
            <span v-else class="gs-triad-slate">
              {{ t('sourcing.leads.scorePending') }}
            </span>
          </td>

          <td class="px-4 py-3">
            <div class="flex flex-wrap items-center gap-1.5">
              <span v-if="people(lead)" class="text-xs text-ink-secondary">{{ people(lead) }}</span>
              <span v-else-if="lead.hasCompanyWrittenChannel" class="gs-triad-slate">
                {{ t('sourcing.leads.signalWritten') }}
              </span>
              <span v-if="lead.hasNamedContactEmail" class="gs-triad-mint">
                {{ t('sourcing.leads.signalNamedContact') }}
              </span>
              <span
                v-if="!people(lead) && !lead.hasCompanyWrittenChannel && !lead.hasNamedContactEmail"
                class="text-xs text-ink-muted"
              >
                {{ t('sourcing.leads.signalBasicOnly') }}
              </span>
            </div>
          </td>

          <td class="px-4 py-3">
            <LeadContactActions v-if="confirmed && companyId" class="w-max min-w-36 whitespace-nowrap [&>[data-gs=lead-write-email]]:ml-auto" compact :lead-id="lead.id" :company-id="companyId"
              :allowed="progress.isLeadAllowed(lead.id)" :latest="progress.getLatestProgress(lead.id)" />
            <span v-else-if="isCustomerStatus(lead.status) && !restriction(lead)" class="text-xs text-ink-muted">{{ t('sourcing.suite.syncing') }}</span>
            <UiBadge v-else :tone="badge.tone" dot>
              {{ badge.label }}
            </UiBadge>
            <p v-if="revision && !confirmed" class="max-w-36 truncate text-xs text-ink-muted"
              :title="revision">{{ revision }}</p>
          </td>

          <td class="px-4 py-3 text-right" @click.stop>
            <div class="inline-flex items-center justify-end gap-1.5">
              <UiButton
                variant="ghost"
                size="xs"
                data-gs="sourcing-lead-inspect-btn"
                @click="emit('inspect', lead)"
              >
                <Eye class="size-3.5" />
                {{ t('sourcing.leads.actionDetail') }}
              </UiButton>

              <!-- 严格走 canAccept(lead) 守卫：已采纳及 pending/excluded/rejected/suppressed/sanctions_hold 绝不显示采纳 -->
              <UiButton
                v-if="canAccept(lead)"
                variant="primary"
                size="xs"
                :loading="acceptingId === lead.id"
                :disabled="!!acceptingId"
                data-gs="sourcing-lead-accept-btn"
                @click="emit('accept', lead)"
              >
                <Check class="size-3.5" />
                {{ t('sourcing.leads.actionAccept') }}
              </UiButton>
              <UiButton v-else-if="isCustomerStatus(lead.status)" size="xs" variant="outline"
                data-gs="sourcing-open-customer" @click="emit('customer', lead)">
                {{ t('sourcing.results.openCustomer') }}
              </UiButton>
            </div>
          </td>
        </tr>
      </tbody>
    </table>
  </div>

</template>

<style scoped>
.lead-list th,
.lead-list td { padding-inline: 0.625rem; }

@container (width < 48rem) {
  .lead-list :is(table, tbody) { display: block; }
  .lead-list thead { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); }
  .lead-list tbody tr {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 0.5rem 0.75rem;
    padding: 1rem 0.5rem;
  }
  .lead-list td { padding: 0; min-width: 0; }
  .lead-list td:first-child { width: 100%; }
  .lead-list td:nth-child(4) { order: 1; }
  .lead-list td:last-child { order: 2; margin-left: auto; }
}
</style>
