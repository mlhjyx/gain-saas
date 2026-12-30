<script setup lang="ts">
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';

const { t } = useI18n();
const props = defineProps<{ used: number; limit: number | null }>();
// Keep very large quotas legible in a compact row.
const segments = computed(() => Math.min(40, props.limit ?? 0));
</script>

<template>
  <div class="flex flex-wrap items-center gap-3 text-sm font-medium">
    <span class="gs-tabular">
      {{ limit === null ? t('common.seatUsageUnknown', { used }) : t('common.seatUsage', { used, limit }) }}
    </span>
    <div
      v-if="limit !== null && limit > 0"
      class="gs-seat-meter min-w-40 max-w-64 flex-1"
      role="meter"
      :aria-label="t('common.seatUsage', { used, limit })"
      :aria-valuemin="0"
      :aria-valuenow="Math.min(used, limit)"
      :aria-valuemax="limit"
    >
      <span v-for="n in segments" :key="n" :data-used="n <= Math.round(used * segments / limit)" />
    </div>
  </div>
</template>
