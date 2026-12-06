<script lang="ts" setup>
import type {
  ChannelSuppressionStatus,
  WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';

import { computed, ref } from 'vue';

import { Button } from 'ant-design-vue';

import { failureText, gainosApi } from '#/api/gainos';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import {
  NOT_SUPPRESSED_STATUS,
  resolveSuppressibleChannelValue,
} from '#/utils/suppression';

defineOptions({ name: 'ChannelSuppressionAction' });

const props = withDefaults(
  defineProps<{
    channelType: WorkspaceSuppressionChannelType;
    disabled?: boolean;
    size?: 'middle' | 'small';
    status?: ChannelSuppressionStatus | null;
    value: string;
  }>(),
  {
    disabled: false,
    size: 'small',
    status: null,
  },
);

const emit = defineEmits<{
  updated: [status: ChannelSuppressionStatus];
}>();

const busy = ref(false);

const canonicalValue = computed(() =>
  resolveSuppressibleChannelValue(props.channelType, props.value),
);
const isSuppressed = computed(() => Boolean(props.status?.suppressed));
const canRevoke = computed(() => isSuppressed.value && Boolean(props.status?.revocable));
const channelDisplay = computed(() => props.value.trim());

async function confirmAction(options: {
  content: string;
  danger?: boolean;
  okText: string;
  title: string;
}): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    feedback.confirm({
      title: options.title,
      content: options.content,
      okText: options.okText,
      cancelText: $t('gainos.common.cancel'),
      okType: options.danger ? 'danger' : 'primary',
      onOk: () => resolve(true),
      onCancel: () => resolve(false),
    });
  });
}

async function suppressChannel(): Promise<void> {
  const target = canonicalValue.value;
  if (!target || busy.value || props.disabled) return;
  const ok = await confirmAction({
    title: $t('gainos.suppression.confirmSuppressTitle'),
    content: $t('gainos.suppression.confirmSuppressContent', { value: channelDisplay.value }),
    okText: $t('gainos.suppression.markDoNotContact'),
    danger: true,
  });
  if (!ok) return;
  busy.value = true;
  try {
    const res = await gainosApi.suppressWorkspaceChannel({
      type: props.channelType,
      value: target,
      reason: 'recipient_request',
    });
    const record = res?.suppression;
    const nextStatus: ChannelSuppressionStatus = record
      ? {
          suppressed: record.active !== false,
          reason: record.reason ?? 'recipient_request',
          actorId: record.actorId ?? null,
          suppressedAt: record.suppressedAt ?? record.updatedAt ?? new Date().toISOString(),
          revocable: record.revocable !== false,
          scope: 'workspace',
        }
      : {
          suppressed: true,
          reason: 'recipient_request',
          actorId: null,
          suppressedAt: new Date().toISOString(),
          revocable: true,
          scope: 'workspace',
        };
    feedback.message.success($t('gainos.suppression.suppressSuccess'));
    emit('updated', nextStatus);
  } catch (err) {
    feedback.message.error(failureText(err).title);
  } finally {
    busy.value = false;
  }
}

async function revokeChannel(): Promise<void> {
  const target = canonicalValue.value;
  if (!target || busy.value || props.disabled || !canRevoke.value) return;
  const ok = await confirmAction({
    title: $t('gainos.suppression.confirmRevokeTitle'),
    content: $t('gainos.suppression.confirmRevokeContent', { value: channelDisplay.value }),
    okText: $t('gainos.suppression.revokeAction'),
  });
  if (!ok) return;
  busy.value = true;
  try {
    await gainosApi.revokeWorkspaceSuppression({
      type: props.channelType,
      value: target,
    });
    feedback.message.success($t('gainos.suppression.revokeSuccess'));
    emit('updated', { ...NOT_SUPPRESSED_STATUS });
  } catch (err) {
    feedback.message.error(failureText(err).title);
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Button
    v-if="canonicalValue && !isSuppressed"
    :disabled="disabled || busy"
    :loading="busy"
    :size="size"
    danger
    data-gs="suppress-channel-btn"
    type="text"
    @click="suppressChannel"
  >
    {{ $t('gainos.suppression.markDoNotContact') }}
  </Button>
  <Button
    v-else-if="canonicalValue && canRevoke"
    :disabled="disabled || busy"
    :loading="busy"
    :size="size"
    data-gs="revoke-suppression-btn"
    type="link"
    @click="revokeChannel"
  >
    {{ $t('gainos.suppression.revokeAction') }}
  </Button>
</template>
