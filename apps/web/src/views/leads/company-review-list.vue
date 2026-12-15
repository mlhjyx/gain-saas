<script setup lang="ts">
import type { LeadPackage } from '#/api/gainos';
import { computed } from 'vue';
import { $t } from '#/locales';
import ContactReview from './contact-review.vue';
import { hasPublicContactAccess, safePublicUrl } from './public-contact-paths';

const props = defineProps<{ lead: LeadPackage; admin?: boolean }>();
defineEmits<{ refresh: [] }>();
const rows = computed(() => hasPublicContactAccess(props.lead) ? (props.lead.company_channels ?? []).filter(row =>
  ['email', 'phone', 'form_url'].includes(row.channel) && !row.suppression?.suppressed &&
  !['INVALID', 'BLOCKED'].includes(row.status) && (row.imageReviewId || row.status !== 'VALID')) : []);
</script>

<template>
  <section v-if="rows.length" class="grid gap-3 rounded-lg border border-[var(--gs-divider)] p-4" data-gs="company-review">
    <h3 class="m-0 text-base font-semibold">{{ $t('gainosContactOverview.review.title') }}</h3>
    <div v-for="row in rows" :key="row.imageReviewId ?? row.value" class="flex flex-wrap items-center justify-between gap-2">
      <div class="grid min-w-0 gap-1">
        <span class="break-all">{{ row.value }}</span>
        <a v-if="safePublicUrl(row.source_url)" class="text-xs" :href="safePublicUrl(row.source_url)" rel="noopener noreferrer" target="_blank">
          {{ $t('gainosContactOverview.published.source') }}
        </a>
      </div>
      <ContactReview :lead-id="lead.lead_id" :target-id="row.imageReviewId" kind="company" :value="row.value"
        :status="row.status" :pending="row.review === 'PENDING'"
        :allowed="admin === true || lead.memberContactAccess?.mayReviewImageContacts === true" @refresh="$emit('refresh')" />
    </div>
  </section>
</template>
