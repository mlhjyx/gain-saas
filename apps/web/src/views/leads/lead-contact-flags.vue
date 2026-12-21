<script lang="ts" setup>
import { computed } from 'vue';
import { buyerGap, buyerState } from './buyer-verification';
import type { Lead } from '#/api/gainos';
import { $t } from '#/locales';
const props = defineProps<{ lead: Lead }>();
const verification = computed(() => buyerState(props.lead));
const gap = computed(() => buyerGap(verification.value, props.lead.fitReasons));
function label(value?: boolean | null) {
  return $t(value == null ? 'gainos.leads.contactUnknown' : value ? 'gainos.leads.contactRecorded' : 'gainos.leads.contactAbsent');
}
</script>
<template>
  <span class="block text-xs text-[var(--gs-fg-muted)]" data-gs="lead-contact-flags">
    <strong v-if="verification !== 'historical'" class="block" data-gs="buyer-verification">
      <span v-if="gap" data-gs="buyer-gap">
        {{ $t('gainos.leads.buyerVerification.pendingShort') }} · {{ $t(`gainos.leads.buyerVerification.gaps.${gap}.label`) }}
      </span>
      <template v-else>{{ $t(`gainos.leads.buyerVerification.${verification}`) }}</template>
    </strong>
    {{ $t('gainos.leads.writtenFlag', { status: label(lead.hasCompanyWrittenChannel) }) }} ·
    {{ $t('gainos.leads.namedFlag', { status: label(lead.hasNamedContactEmail) }) }}
    <span v-if="lead.channelSummary?.published_number_summary && (lead.channelSummary.published_number_summary.hotline_count || lead.channelSummary.published_number_summary.unverified_count)" class="block" data-gs="lead-published-counts">
      {{ $t('gainosContactOverview.published.summary', { hotlines: lead.channelSummary.published_number_summary.hotline_count, unverified: lead.channelSummary.published_number_summary.unverified_count }) }}
    </span>
  </span>
</template>
