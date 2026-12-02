<script lang="ts" setup>
import type { Lead } from '#/api/gainos';
import { $t } from '#/locales';
defineProps<{ lead: Lead }>();
function label(value?: boolean | null) {
  return $t(value == null ? 'gainos.leads.contactUnknown' : value ? 'gainos.leads.contactRecorded' : 'gainos.leads.contactAbsent');
}
</script>
<template>
  <span class="block text-xs text-[var(--gs-fg-muted)]" data-gs="lead-contact-flags">
    {{ $t('gainos.leads.writtenFlag', { status: label(lead.hasCompanyWrittenChannel) }) }} ·
    {{ $t('gainos.leads.namedFlag', { status: label(lead.hasNamedContactEmail) }) }}
  </span>
</template>
