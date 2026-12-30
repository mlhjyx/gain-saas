<script setup lang="ts">
import { GainIcon } from '@/components/visual';
import { useI18n } from 'vue-i18n';
import { companyChannels } from '@/domains/customers/customer-navigation';
import CustomerHint from './CustomerHint.vue';
import type { CustomerTableRow } from './customer-directory-model';

defineProps<{ row: CustomerTableRow; admin: boolean; emailOnly?: boolean }>();
const { t } = useI18n();
const icons = { email: 'email', phone: 'phone', form: 'webform', linkedin: 'linkedin' } as const;
</script>

<template>
  <span v-if="emailOnly && admin" class="inline-flex items-center gap-1 text-xs whitespace-nowrap tabular-nums"
    :class="row.named && !row.restricted ? 'text-pine-ink' : 'text-ink-muted'">
    <template v-if="row.named && !row.restricted">
      <GainIcon name="check" :size="14" />
      {{ t('workbench.customers.available') }}
    </template>
    <template v-else>{{ row.people && !row.restricted ? t('workbench.customers.unverified') : '—' }}</template>
  </span>
  <span v-else-if="!emailOnly" class="inline-grid shrink-0 grid-cols-4 gap-0.5 align-middle" data-gs="customer-channel-matrix">
    <span v-for="key in companyChannels" :key="key" class="grid size-6 place-items-center">
      <CustomerHint v-if="!row.restricted && row.channels[key].length"
        :title="t('workbench.customers.channels.' + key) + ' · ' + row.channels[key].length"
        :detail="admin ? row.channels[key].slice(0, 2).join(' · ') : undefined">
        <span tabindex="0" role="img"
          :aria-label="t('workbench.customers.channels.' + key)"
          class="grid size-6 place-items-center rounded-md text-ink-secondary hover:bg-brand-tint hover:text-brand-vivid focus-visible:text-brand-vivid"
          @click.stop>
          <GainIcon :name="icons[key]" :size="16" />
        </span>
      </CustomerHint>
      <span v-else aria-hidden="true" class="size-1.5 rounded-full bg-border-strong/60" />
    </span>
  </span>
</template>
