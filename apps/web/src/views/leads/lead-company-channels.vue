<script lang="ts">
import type {
  ChannelSuppressionStatus,
  WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';

export interface CompanyChannelGroup {
  entries: Array<{
    copyable: boolean;
    href: string;
    sourceLabel?: string;
    sourceUrl?: string;
    suppressType?: WorkspaceSuppressionChannelType;
    suppression?: ChannelSuppressionStatus | null;
    value: string;
  }>;
  id: string;
  kind: string;
  label: string;
}
</script>

<script lang="ts" setup>
import ChannelSuppressionAction from '#/components/gainos/channel-suppression-action.vue';
import ChannelSuppressionBadge from '#/components/gainos/channel-suppression-badge.vue';
import { $t } from '#/locales';

import ContactChannelCard from './contact-channel-card.vue';
import ContactChannelValue from './contact-channel-value.vue';

defineProps<{
  canManageSuppression?: boolean;
  groups: CompanyChannelGroup[];
  legalNote?: string;
  restricted: boolean;
}>();

const emit = defineEmits<{
  'suppression-updated': [
    payload: {
      channelType: WorkspaceSuppressionChannelType;
      status: ChannelSuppressionStatus;
      value: string;
    },
  ];
}>();
</script>

<template>
  <section class="grid min-w-0 gap-3" data-gs="people-public-channels">
    <h2 class="m-0 text-lg font-semibold">{{ $t('gainosContactOverview.publicChannels') }}</h2>
    <div v-if="groups.length" class="grid grid-cols-[repeat(auto-fit,minmax(min(250px,100%),1fr))] gap-3">
      <ContactChannelCard
        v-for="group in groups"
        :id="group.id"
        :key="group.id"
        :kind="group.kind"
        :label="group.label"
      >
        <ContactChannelValue
          v-for="(entry, index) in group.entries"
          :key="`${entry.value}-${index}`"
          :copyable="entry.copyable"
          :href="entry.suppression?.suppressed ? '' : entry.href"
          :source-label="entry.sourceLabel"
          :source-url="entry.sourceUrl"
          :value="entry.value"
        >
          <template v-if="entry.suppression?.suppressed" #status>
            <ChannelSuppressionBadge :status="entry.suppression" />
          </template>
          <template v-if="canManageSuppression && entry.suppressType" #actions>
            <ChannelSuppressionAction
              :channel-type="entry.suppressType"
              :status="entry.suppression"
              :value="entry.value"
              @updated="(status) => emit('suppression-updated', { channelType: entry.suppressType!, value: entry.value, status })"
            />
          </template>
        </ContactChannelValue>
      </ContactChannelCard>
    </div>
    <p v-else class="m-0 text-sm text-[var(--gs-fg-muted)]">
      {{ $t(restricted ? 'gainosContactOverview.restricted' : 'gainosB4.leadsDetail.publicChannelsEmpty') }}
    </p>
    <p v-if="legalNote && !restricted" class="m-0 text-xs text-[var(--gs-fg-muted)]">
      {{ legalNote }}
    </p>
  </section>
</template>
