<script lang="ts" setup>
import type { ChannelSuppressionStatus } from '@gain-saas/shared';

import { computed } from 'vue';

import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { $t } from '#/locales';
import {
  suppressionActorLabel,
  suppressionReasonLabel,
  suppressionTimeLabel,
  suppressionTooltipText,
} from '#/utils/suppression';

defineOptions({ name: 'ChannelSuppressionBadge' });

const props = withDefaults(
  defineProps<{
    compact?: boolean;
    status?: ChannelSuppressionStatus | null;
  }>(),
  {
    compact: false,
    status: null,
  },
);

const active = computed(() => Boolean(props.status?.suppressed));
const reasonLabel = computed(() => suppressionReasonLabel(props.status?.reason));
const actorText = computed(() =>
  props.status ? suppressionActorLabel(props.status.actorId, props.status.scope) : '',
);
const timeText = computed(() => suppressionTimeLabel(props.status?.suppressedAt));
const revocableText = computed(() =>
  props.status?.revocable
    ? $t('gainos.suppression.revocable')
    : $t('gainos.suppression.nonRevocable'),
);
const tooltip = computed(() => (props.status ? suppressionTooltipText(props.status) : ''));
</script>

<template>
  <span
    v-if="active && status"
    :class="compact ? 'inline-flex flex-wrap items-center gap-1.5' : 'grid gap-1'"
    :title="tooltip"
    data-gs="channel-suppression-badge"
  >
    <span class="inline-flex flex-wrap items-center gap-1.5">
      <GsTag data-gs="channel-suppression-reason" tone="danger">
        {{ reasonLabel }}
      </GsTag>
      <span
        v-if="!compact"
        class="text-xs font-medium text-[var(--gs-fg-muted)]"
        data-gs="channel-suppression-revocable"
      >
        {{ revocableText }}
      </span>
    </span>
    <span
      v-if="!compact"
      class="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[var(--gs-fg-muted)]"
      data-gs="channel-suppression-meta"
    >
      <span>{{ $t('gainos.suppression.metaActor') }}：{{ actorText }}</span>
      <span v-if="timeText" class="tabular-nums">{{ timeText }}</span>
    </span>
  </span>
</template>
