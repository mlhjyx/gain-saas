<script lang="ts" setup>
import type {
  ChannelSuppressionStatus,
  WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';

import type { WorkspaceChannelCheckResult } from '#/api/gainos';

import { computed, onBeforeUnmount, ref, watch } from 'vue';

import { Button } from 'ant-design-vue';

import { gainosApi } from '#/api/gainos';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { newAttemptId } from '#/utils/attempt-id';
import {
  resolveSuppressibleChannelValue,
  suppressionReasonLabel,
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

const { context, isAdmin, workspaceId } = useWorkspaceAccess();
const busy = ref(false);

const canonicalValue = computed(() =>
  resolveSuppressibleChannelValue(props.channelType, props.value),
);
const isSuppressed = computed(() => Boolean(props.status?.suppressed));
const manageEmail = computed(() => props.channelType === 'email' && !props.status?.revocable);
const actor = computed(() => context.value?.user.id);
let revision = 0;
watch(
  [canonicalValue, () => props.channelType, workspaceId, actor, isAdmin, () => props.disabled],
  () => { revision++; },
  { flush: 'sync' },
);
onBeforeUnmount(() => { revision++; });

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

function publicStatus(hit: WorkspaceChannelCheckResult): ChannelSuppressionStatus {
  // Never propagate management identifiers to contact cards or shared lead state.
  const { suppressed, reason, actorId, suppressedAt, revocable, scope } = hit;
  return { suppressed, reason, actorId, suppressedAt, revocable, scope };
}

function remainingReasons(hit: WorkspaceChannelCheckResult): string {
  const labels = hit.reasons.map((raw) => {
    const reason = raw.replace(/^(tenant|global):/, '');
    switch (reason) {
      case 'company_suppressed': return $t('gainos.suppression.reason.company_suppressed');
      case 'domain_suppressed': return $t('gainos.suppression.reason.domain_suppressed');
      case 'contact_changed': return $t('gainos.suppression.reason.contact_changed');
      default: return suppressionReasonLabel(reason);
    }
  });
  return [...new Set(labels)].join(' · ');
}

async function readChannel(type: WorkspaceSuppressionChannelType, value: string, workspace: string) {
  const subtle = crypto.subtle;
  const checkId = type === 'email' && !subtle ? newAttemptId() : undefined;
  const { results, emailCheck } = await gainosApi.checkWorkspaceChannels([{ type, value }], workspace, checkId);
  const hit = results?.[0];
  if (!Array.isArray(results) || results.length !== 1 || hit?.type !== type ||
      typeof hit.suppressed !== 'boolean' || typeof hit.revocable !== 'boolean' ||
      !Array.isArray(hit.reasons) || !hit.reasons.every(reason => typeof reason === 'string' && reason.length) ||
      hit.suppressed !== (hit.reasons.length > 0) ||
      (hit.suppressed ? !hit.reason || !hit.scope : hit.reason !== null || hit.scope !== null || hit.revocable)) {
    throw new Error('DNC_INVALID_RESULT');
  }
  if (type === 'email') {
    if (subtle) {
      const digest = await subtle.digest('SHA-256', new TextEncoder().encode(value));
      const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      if (hit.valueHash !== hash) throw new Error('DNC_ADDRESS_MISMATCH');
    } else if (!checkId || emailCheck?.verified !== true || emailCheck.requestId !== checkId ||
        emailCheck.workspaceId !== workspace || typeof hit.valueHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(hit.valueHash) || emailCheck.valueHash !== hit.valueHash) {
      throw new Error('DNC_UNVERIFIED_ADDRESS');
    }
    const { targetSignalId, exactWorkspaceReasons: exact } = hit;
    if (!Array.isArray(exact) ||
        !exact.every(reason => hit.reasons.includes('tenant:' + reason)) ||
        typeof hit.hasUnprovenWorkspaceParent !== 'boolean' ||
        (!hit.suppressed && hit.hasUnprovenWorkspaceParent) ||
        (targetSignalId === null
          ? hit.revocable || exact.includes('recipient_request')
          : typeof targetSignalId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(targetSignalId) ||
            hit.scope !== 'workspace' || !hit.reasons.includes('tenant:recipient_request'))) {
      throw new Error('DNC_UNVERIFIED_PREFERENCE');
    }
  }
  return hit;
}

async function manageChannel(): Promise<void> {
  const value = canonicalValue.value;
  const type = props.channelType;
  const workspace = workspaceId.value;
  if (!value || !workspace || !actor.value || !isAdmin.value || busy.value || props.disabled) return;
  const start = revision;
  const current = () => start === revision;
  const suppressed = isSuppressed.value;
  const display = props.value.trim();
  busy.value = true;
  let submitted = false;
  try {
    // A non-revocable address can still have an independently withdrawable preference.
    const before = type === 'email' && suppressed ? await readChannel(type, value, workspace) : null;
    if (!current()) return;
    const target = before?.targetSignalId;
    if (before && !target && (!before.suppressed || props.status?.revocable)) {
      emit('updated', publicStatus(before));
      feedback.message.warning($t('gainos.suppression.changed'));
      return;
    }
    const withdraw = type === 'email' ? Boolean(target) : suppressed && props.status?.revocable;
    const ok = await confirmAction(withdraw ? {
      title: $t('gainos.suppression.confirmRevokeTitle'),
      content: $t('gainos.suppression.confirmRevokeContent', { value: display }),
      okText: $t('gainos.suppression.revokeAction'),
    } : {
      title: $t('gainos.suppression.confirmSuppressTitle'),
      content: $t('gainos.suppression.confirmSuppressContent', { value: display }),
      okText: $t('gainos.suppression.markDoNotContact'),
      danger: true,
    });
    if (!ok || !current()) return;
    if (type === 'email') {
      const confirmed = await readChannel(type, value, workspace);
      if (!current()) return;
      if (confirmed.targetSignalId !== (target ?? null)) {
        emit('updated', publicStatus(confirmed));
        feedback.message.warning($t('gainos.suppression.changed'));
        return;
      }
    }
    submitted = true;
    if (withdraw) {
      const receipt = await gainosApi.revokeWorkspaceSuppression(type === 'email'
        ? { type, value, targetSignalId: target!, revokeCommandId: newAttemptId() }
        : { type, value });
      if (!current()) return;
      if (!receipt?.revoked || receipt.suppression?.type !== type ||
          resolveSuppressibleChannelValue(type, receipt.suppression.value) !== value) {
        throw new Error('DNC_UNVERIFIED_WITHDRAWAL');
      }
      const hit = await readChannel(type, value, workspace);
      if (!current()) return;
      if (target && hit.targetSignalId === target) throw new Error('DNC_WITHDRAWAL_UNCONFIRMED');
      emit('updated', publicStatus(hit));
      if (hit.suppressed) {
        feedback.message.warning($t('gainos.suppression.stillSuppressed', {
          reason: remainingReasons(hit),
        }));
      } else {
        feedback.message.success($t('gainos.suppression.revokeSuccess'));
      }
    } else {
      const { suppression } = await gainosApi.suppressWorkspaceChannel(type === 'email'
        ? { type, value, reason: 'recipient_request', sourceEventId: newAttemptId() }
        : { type, value, reason: 'recipient_request' });
      if (!current()) return;
      const hit = await readChannel(type, value, workspace);
      if (!current()) return;
      if (suppression?.sourcePreferenceWithdrawn) {
        // A replay can arrive after a later preference or an independent legal restriction.
        emit('updated', publicStatus(hit));
        feedback.message.warning($t('gainos.suppression.alreadyWithdrawn'));
        return;
      }
      if (!suppression?.active || !hit.suppressed || suppression.type !== type ||
          resolveSuppressibleChannelValue(type, suppression.value) !== value ||
          (type === 'email' && (!hit.targetSignalId || hit.targetSignalId !== suppression.targetSignalId))) {
        throw new Error('DNC_REGISTRATION_UNCONFIRMED');
      }
      emit('updated', publicStatus(hit));
      feedback.message.success($t('gainos.suppression.suppressSuccess'));
    }
  } catch {
    if (!current()) return;
    if (submitted && !suppressed) {
      // A missing receipt may follow a committed refusal. Block selection pending a verified refresh.
      emit('updated', { suppressed: true, reason: 'recipient_review', actorId: null, suppressedAt: null, revocable: false, scope: null });
    }
    feedback.message.warning($t(submitted ? 'gainos.suppression.unconfirmed' : 'gainos.suppression.checkFailed'));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <Button
    v-if="isAdmin && canonicalValue && !isSuppressed"
    :disabled="disabled || busy"
    :loading="busy"
    :size="size"
    danger
    data-gs="suppress-channel-btn"
    type="text"
    @click="manageChannel"
  >
    {{ $t('gainos.suppression.markDoNotContact') }}
  </Button>
  <Button
    v-else-if="isAdmin && canonicalValue && (status?.revocable || manageEmail)"
    :disabled="disabled || busy"
    :loading="busy"
    :size="size"
    data-gs="revoke-suppression-btn"
    type="link"
    @click="manageChannel"
  >
    {{ $t(manageEmail ? 'gainos.suppression.manageEmail' : 'gainos.suppression.revokeAction') }}
  </Button>
</template>
