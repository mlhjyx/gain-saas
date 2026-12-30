<script setup lang="ts">
import { useQueryClient } from '@tanstack/vue-query';
import { useEventListener } from '@vueuse/core';
import { Sparkles } from '@lucide/vue';
import { computed, ref, shallowReactive, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { adminCustomersApi } from '@/api/domains/customers-admin';
import { ApiError, publicRequestId } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { toast, UiButton, UiDialog } from '@/components/ui';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { routeBuilders } from '@/router/navigation';
import { useBgTasksStore } from '@/stores/bgTasks';
import { useSessionStore } from '@/stores/session';
import { createUuidV4, isUnknownOutcomeError, uuidValidator } from '@/utils/id';

const props = defineProps<{
  companyId: string;
  companyName: string;
  leadId: string;
  disabled: boolean;
  suppressed: boolean;
  drawer?: boolean;
  secondary?: boolean;
}>();
const { t, locale } = useI18n();
const session = useSessionStore();
const tasks = useBgTasksStore();
const client = useQueryClient();
const generation = session.sessionGeneration;
const confirmOpen = ref(false);
const reviewOpen = ref(false);
const storageError = ref(false);
const checking = ref(false);
const scope = computed(() => [session.workspaceId, session.snapshot?.userId, props.companyId].join(':'));
const markerKey = computed(() => 'gainos:contact-discovery:pending:' + scope.value);
const task = computed(() => tasks.tasks.find(item => item.id === 'discover-' + props.companyId));
const active = computed(() => task.value?.status === 'running');
interface Attempt { id: string; startedAt?: number; requestId?: string }
const markers = session.sessionResource('contact-discovery-markers', () => shallowReactive(new Map<string, Attempt>()));
const pending = computed(() => markers.get(markerKey.value));
const startedAt = computed(() => pending.value?.startedAt
  ? new Date(pending.value.startedAt).toLocaleString(locale.value) : '');
const guard = useEntityGuard(() => JSON.stringify([scope.value, props.leadId]));
const canStart = computed(() => session.isAdmin && generation === session.sessionGeneration && !!session.workspaceId &&
  !!session.snapshot?.userId && !!props.companyId && !props.suppressed && !props.disabled &&
  !active.value && !pending.value && !storageError.value);

// Preserve older, ID-only markers. Keep only the references and time needed
// to reconcile a charge, never a customer name, address or error body.
const attemptUuid = uuidValidator(field => new Error(field));
function storedAttempt(key: string): Attempt | undefined {
  const raw = localStorage.getItem(key);
  if (!raw) return;
  const record = raw.startsWith('{') ? JSON.parse(raw) : { id: raw };
  return {
    id: attemptUuid(record.id, 'attemptId'),
    startedAt: Number.isSafeInteger(record.startedAt) ? record.startedAt : undefined,
    requestId: publicRequestId(record.requestId),
  };
}

function readMarker() {
  const key = markerKey.value;
  try {
    const attempt = storedAttempt(key);
    if (attempt) markers.set(key, attempt);
    else markers.delete(key);
    storageError.value = false;
  } catch {
    storageError.value = true;
  }
}
watch([scope, () => props.leadId], () => {
  confirmOpen.value = false;
  reviewOpen.value = false;
  checking.value = false;
  readMarker();
}, { immediate: true, flush: 'sync' });
useEventListener(window, 'storage', (event) => {
  if (!event.key || event.key === markerKey.value) readMarker();
});

function release(key: string, id: string) {
  try {
    if (storedAttempt(key)?.id === id) localStorage.removeItem(key);
    if (markers.get(key)?.id === id) markers.delete(key);
  } catch {
    if (markerKey.value === key) storageError.value = true;
  }
}

// Only these conflicts are explicit refusals before discovery starts.
// A different 409 may refer to a task which already consumed credits.
const preflightConflicts = new Set([
  'SUPPRESSED', 'NO_PROVIDER', 'CONTACT_DISCOVERY_SCOPE_MISMATCH', 'SYNTHETIC_PROVENANCE_QUARANTINED',
]);
function rejectedBeforeExecution(err: unknown): err is ApiError {
  if (!(err instanceof ApiError) || err.isAborted || isUnknownOutcomeError(err) ||
      err.status < 400 || err.status >= 500 || err.status === 401) return false;
  const code = err.engineCode ?? err.code;
  if (!code || /UNKNOWN|UNCERTAIN|UNCONFIRMED|PENDING|IN_PROGRESS|^HTTP_/.test(code)) return false;
  if (err.status === 409) return preflightConflicts.has(code);
  return [400, 403, 404, 422].includes(err.status);
}

function rememberRequest(key: string, id: string, requestId: string) {
  try {
    const attempt = storedAttempt(key);
    if (attempt?.id !== id) return;
    const updated = { ...attempt, requestId };
    localStorage.setItem(key, JSON.stringify(updated));
    if (generation === session.sessionGeneration) markers.set(key, updated);
  } catch {
    if (markerKey.value === key) storageError.value = true;
  }
}

async function review() {
  if (!session.isAdmin || checking.value || active.value) return;
  const companyId = props.companyId;
  const current = guard('review');
  checking.value = true;
  try {
    await client.refetchQueries({ queryKey: queryKeys.customers.canonicalDetail(companyId), exact: true }, { throwOnError: true });
    if (current()) {
      // A company snapshot cannot prove that a particular paid request finished.
      toast.info(t('workbench.customers.discovery.reviewed'));
    }
  } catch {
    if (current()) toast.error(t('workbench.common.loadFailedHint'));
  } finally {
    if (current()) checking.value = false;
  }
}

async function start() {
  if (!confirmOpen.value) return;
  confirmOpen.value = false;
  const current = guard('discover');
  const key = markerKey.value;
  const run = async () => {
    if (!current()) return;
    readMarker();
    if (!canStart.value) return;
    const { companyId, leadId, companyName } = props;
    const attemptId = createUuidV4();
    try {
      const attempt = { id: attemptId, startedAt: Date.now() };
      localStorage.setItem(key, JSON.stringify(attempt));
      if (storedAttempt(key)?.id !== attemptId) {
        readMarker();
        return;
      }
      markers.set(key, attempt);
    } catch {
      storageError.value = true;
      return;
    }
    const taskId = 'discover-' + companyId;
    const controller = new AbortController();
    tasks.registerTask({
      id: taskId, kind: 'long-request', progress: null,
      title: t('workbench.detail.discoverTaskTitle', { company: companyName }),
      stageLabel: t('workbench.detail.discoverTaskStage'),
      resultRoute: routeBuilders.customerCompany(companyId, leadId),
    }, controller);
    try {
      const res = await adminCustomersApi.discoverContacts(
        companyId, { ...(leadId && { leadId }), attemptId }, controller.signal,
      );
      if (controller.signal.aborted) return;
      if (!Array.isArray(res?.contacts)) {
        throw new ApiError({ status: 0, code: 'RESULT_UNKNOWN', message: t('common.pendingWrite') });
      }
      release(key, attemptId);
      if (generation !== session.sessionGeneration) return;
      const message = res.writeDelta
        ? t('workbench.customers.discovery.updated', { count: res.writeDelta.created, total: res.writeDelta.visible })
        : t('workbench.detail.discoverSuccess', { count: res.contacts.length });
      tasks.updateTask(taskId, { status: 'succeeded', progress: 100, stageLabel: message });
      if (current()) toast.success(message);
      void client.invalidateQueries({ queryKey: queryKeys.customers.canonicalDetail(companyId) });
    } catch (err) {
      const rejected = !controller.signal.aborted && rejectedBeforeExecution(err);
      if (rejected) release(key, attemptId);
      else if (err instanceof ApiError && err.requestId) rememberRequest(key, attemptId, err.requestId);
      if (generation !== session.sessionGeneration) return;
      const message = rejected ? [err.message, err.userCopy?.next].filter(Boolean).join(' ')
        : t('workbench.customers.discovery.unknown');
      tasks.updateTask(taskId, {
        status: controller.signal.aborted ? 'aborted' : 'failed', errorMessage: message, stageLabel: message,
      });
      if (current()) toast.error(message);
    }
  };
  // Where available, serialize the check-and-reserve step across tabs.
  if (navigator.locks) await navigator.locks.request(key, { ifAvailable: true }, lock => lock ? run() : readMarker());
  else await run();
}
</script>

<template>
  <div v-if="(pending && !active) || storageError" class="max-w-xs space-y-1 text-xs text-ink-secondary" role="status">
    <p>{{ t(storageError ? 'workbench.customers.discovery.storageError' : 'workbench.customers.discovery.unknown') }}</p>
    <UiButton v-if="pending" variant="outline" size="xs" @click="reviewOpen = true">
      {{ t('workbench.customers.discovery.reviewTitle') }}
    </UiButton>
    <UiButton v-if="storageError && !pending" variant="outline" size="xs" @click="readMarker">
      {{ t('workbench.customers.discovery.checkStorage') }}
    </UiButton>
  </div>
  <p v-else-if="suppressed && !active" class="max-w-xs text-xs text-cinnabar-ink">
    {{ t('workbench.customers.discovery.suppressed') }}
  </p>
  <UiButton
    v-else :variant="secondary ? 'outline' : 'primary'" :size="drawer ? (secondary ? 'xs' : 'sm') : 'md'" :disabled="!canStart"
    :data-gs="drawer ? 'drawer-admin-discover-contacts' : 'detail-discover-contacts'"
    @click="confirmOpen = true"
  >
    <Sparkles class="size-3.5" />
    {{ t(active ? 'workbench.detail.discoverRunning' : 'workbench.detail.discoverContactsBtn') }}
  </UiButton>
  <p v-if="!pending && !storageError && task?.status === 'failed'" class="max-w-xs text-xs text-cinnabar-ink" role="status">
    {{ task.errorMessage }}
  </p>
  <UiDialog v-if="pending && !active" v-model:open="reviewOpen" :title="t('workbench.customers.discovery.reviewTitle')" :description="companyName">
    <div class="space-y-3 text-sm">
      <p>{{ t('workbench.customers.discovery.reviewHelp') }}</p>
      <p v-if="startedAt">{{ t('workbench.customers.discovery.startedAt', { time: startedAt }) }}</p>
      <p>{{ t('workbench.customers.discovery.attemptId') }} <code class="select-all break-all">{{ pending.id }}</code></p>
      <p v-if="pending.requestId">{{ t('workbench.customers.discovery.requestId') }} <code class="select-all break-all">{{ pending.requestId }}</code></p>
    </div>
    <template #footer>
      <UiButton variant="outline" :disabled="checking" @click="review">{{ t('workbench.customers.discovery.review') }}</UiButton>
    </template>
  </UiDialog>
  <UiDialog v-model:open="confirmOpen" :title="t('workbench.detail.discoverContactsBtn')" :description="companyName">
    <p>{{ t('workbench.customers.discovery.confirm') }}</p>
    <template #footer>
      <UiButton variant="ghost" @click="confirmOpen = false">{{ t('workbench.customers.cancel') }}</UiButton>
      <UiButton variant="primary" :disabled="!canStart" @click="start">{{ t('workbench.customers.discovery.submit') }}</UiButton>
    </template>
  </UiDialog>
</template>
