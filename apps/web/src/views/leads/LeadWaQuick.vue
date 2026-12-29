<script setup lang="ts">
import { computed, inject } from 'vue';
import { formatDateTime } from '@gain-saas/shared';
import { leadWhatsAppStatusLabel } from '#/api/lead-whatsapp';
import { $t } from '#/locales';
import { waListKey } from './lead-wa-list';
import LeadWhatsAppChat from './LeadWhatsAppChat.vue';
const props = defineProps<{ id: string }>();
const list = inject(waListKey, null);
const last = computed(() => list?.latest.value.get(props.id));
</script>

<template>
  <div v-if="last" class="col-start-2 my-1 flex flex-wrap items-center gap-2 text-xs" data-gs="lead-wa-quick" @click.stop>
    <LeadWhatsAppChat :lead-id="id" compact @changed="list?.reload()" />
    <span>{{ last.status === 'none' ? $t('leadWhatsApp.none') : leadWhatsAppStatusLabel(last.status) }}</span>
    <time v-if="last.at" class="text-[var(--gs-fg-muted)]" :datetime="last.at">{{ formatDateTime(last.at) }}</time>
  </div>
</template>
