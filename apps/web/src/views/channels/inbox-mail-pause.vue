<script setup lang="ts">
import { computed, onBeforeUnmount, onDeactivated, ref, watch } from 'vue';
import { preferences } from '@vben/preferences';
import { Alert, Button, Input, Radio, Select, Skeleton, Space, Tag } from 'ant-design-vue';

import {
  classifyMailPauseError,
  MAIL_PAUSE_REASON_MAX,
  newMailPauseRequestId,
  previewMailPauseTargets,
  resolveMailPauseNextAt,
  submitMailPause,
  type MailPauseErrorKind,
  type MailPauseReceipt,
  type MailPauseSubmitRequest,
  type MailPauseTarget,
} from '#/api/purchase-pause';
import { $t } from '#/locales';

import {
  COMMON_TIME_ZONES,
  defaultTimeZone,
  formatDateTimeInTz,
  toLocalDateTimeInputValue,
} from './inbox-helpers';

defineOptions({ name: 'InboxMailPause' });

const props = defineProps<{
  conversationId: string;
}>();

interface UncertainAttempt {
  conversationId: string;
  payload: MailPauseSubmitRequest;
}

const workspaceOpen = ref(false);
const loadingPreview = ref(false);
const previewErrorKind = ref<'failed' | 'forbidden' | 'not_found' | null>(null);
const targets = ref<MailPauseTarget[]>([]);
const selectedJobId = ref<string | null>(null);

const reason = ref('');
const nextLocal = ref('');
const browserTimeZone = defaultTimeZone();
const timeZone = ref(browserTimeZone);

const validationError = ref('');
const submitting = ref(false);
const submitErrorKind = ref<Exclude<MailPauseErrorKind, 'unknown'> | null>(null);
const uncertainAttempt = ref<UncertainAttempt | null>(null);
const pausedReceipts = ref<Record<string, MailPauseReceipt>>({});
const lastReceipt = ref<MailPauseReceipt | null>(null);

let epoch = 0;
let previewLock = false;
let submitLock = false;

const timeZoneOptions = computed(() => {
  const isEn = preferences.app.locale === 'en-US';
  const items = COMMON_TIME_ZONES.map((z) => ({
    value: z.value,
    label: isEn ? z.value : z.label,
  }));
  if (browserTimeZone && !items.some((z) => z.value === browserTimeZone)) {
    items.unshift({ value: browserTimeZone, label: browserTimeZone });
  }
  return items;
});

const selectedTarget = computed(
  () => targets.value.find((item) => item.jobId === selectedJobId.value) ?? null,
);

const selectedTargetReceipt = computed(() =>
  selectedJobId.value ? (pausedReceipts.value[selectedJobId.value] ?? null) : null,
);

const isLockedByUnknown = computed(() => uncertainAttempt.value !== null);
const selectionDisabled = computed(() => submitting.value || isLockedByUnknown.value);
const formDisabled = computed(
  () =>
    !selectedTarget.value ||
    submitting.value ||
    isLockedByUnknown.value ||
    Boolean(selectedTargetReceipt.value),
);

function resolveCurrentNextAt(nowMs = Date.now()) {
  const resolved = resolveMailPauseNextAt(nextLocal.value, timeZone.value, nowMs);
  if (!resolved.ok) return resolved;
  if (
    timeZone.value === defaultTimeZone() &&
    toLocalDateTimeInputValue(resolved.date) !== nextLocal.value.trim()
  ) {
    return { ok: false as const, reason: 'dst_gap' as const };
  }
  return resolved;
}

const nextAtResolution = computed(() => resolveCurrentNextAt());

const nextAtStatusMessage = computed(() => {
  if (nextAtResolution.value.ok) {
    return $t('mailPause.nextAtPreview', {
      local: formatDateTimeInTz(nextAtResolution.value.iso, timeZone.value),
      zone: timeZone.value,
      utc: nextAtResolution.value.iso,
    });
  }
  switch (nextAtResolution.value.reason) {
    case 'past':
      return $t('mailPause.nextAtPastError');
    case 'dst_gap':
      return $t('mailPause.dstGapError');
    case 'invalid_zone':
      return $t('mailPause.invalidZoneError');
    case 'invalid':
      return $t('mailPause.invalidNextAtError');
    default:
      return $t('mailPause.nextAtEmptyHint');
  }
});

const previewErrorMessage = computed(() => {
  if (previewErrorKind.value === 'forbidden') return $t('mailPause.previewErrorForbidden');
  if (previewErrorKind.value === 'not_found') return $t('mailPause.previewErrorNotFound');
  return $t('mailPause.previewErrorFailed');
});

const submitErrorMessage = computed(() => {
  switch (submitErrorKind.value) {
    case 'conflict':
      return $t('mailPause.errorConflict');
    case 'forbidden':
      return $t('mailPause.errorForbidden');
    case 'not_found':
      return $t('mailPause.errorNotFound');
    case 'validation':
      return $t('mailPause.errorValidation');
    default:
      return '';
  }
});

function resetAllState() {
  epoch++;
  previewLock = false;
  submitLock = false;
  workspaceOpen.value = false;
  loadingPreview.value = false;
  previewErrorKind.value = null;
  targets.value = [];
  selectedJobId.value = null;
  reason.value = '';
  nextLocal.value = '';
  timeZone.value = defaultTimeZone();
  validationError.value = '';
  submitting.value = false;
  submitErrorKind.value = null;
  uncertainAttempt.value = null;
  pausedReceipts.value = {};
  lastReceipt.value = null;
}

async function loadPreview() {
  if (previewLock || submitLock || submitting.value) return;
  const convId = props.conversationId.trim();
  if (!convId) return;

  previewLock = true;
  const reqEpoch = ++epoch;
  workspaceOpen.value = true;
  loadingPreview.value = true;
  previewErrorKind.value = null;
  targets.value = [];
  selectedJobId.value = null;
  reason.value = '';
  nextLocal.value = '';
  timeZone.value = defaultTimeZone();
  validationError.value = '';
  submitErrorKind.value = null;
  uncertainAttempt.value = null;
  pausedReceipts.value = {};
  lastReceipt.value = null;

  try {
    const result = await previewMailPauseTargets(convId);
    if (reqEpoch !== epoch || props.conversationId !== convId) return;
    targets.value = result.targets;
  } catch (err) {
    if (reqEpoch !== epoch || props.conversationId !== convId) return;
    const kind = classifyMailPauseError(err);
    previewErrorKind.value =
      kind === 'forbidden' ? 'forbidden' : kind === 'not_found' ? 'not_found' : 'failed';
    targets.value = [];
  } finally {
    if (reqEpoch === epoch) {
      loadingPreview.value = false;
      previewLock = false;
    }
  }
}

function selectTarget(jobId: string) {
  if (selectionDisabled.value) return;
  if (pausedReceipts.value[jobId]) return;
  if (!targets.value.some((item) => item.jobId === jobId)) return;
  if (selectedJobId.value === jobId) return;

  selectedJobId.value = jobId;
  reason.value = '';
  nextLocal.value = '';
  timeZone.value = defaultTimeZone();
  validationError.value = '';
  submitErrorKind.value = null;
  lastReceipt.value = null;
}

async function dispatchPause(
  convId: string,
  payload: MailPauseSubmitRequest,
  isUnknownRetry: boolean,
) {
  submitLock = true;
  submitting.value = true;
  validationError.value = '';
  submitErrorKind.value = null;
  const reqEpoch = ++epoch;

  try {
    const receipt = await submitMailPause(convId, payload, { requireFuture: !isUnknownRetry });
    if (reqEpoch !== epoch || props.conversationId !== convId) return;
    uncertainAttempt.value = null;
    pausedReceipts.value = { ...pausedReceipts.value, [receipt.jobId]: receipt };
    lastReceipt.value = receipt;
  } catch (err) {
    if (reqEpoch !== epoch || props.conversationId !== convId) return;
    const kind = classifyMailPauseError(err);
    if (kind === 'unknown') {
      uncertainAttempt.value = {
        conversationId: convId,
        payload: { ...payload },
      };
    } else {
      uncertainAttempt.value = null;
      submitErrorKind.value = kind;
      if (kind === 'forbidden') {
        targets.value = [];
        selectedJobId.value = null;
      } else if (kind === 'not_found') {
        selectedJobId.value = null;
      }
    }
  } finally {
    if (reqEpoch === epoch) {
      submitLock = false;
      submitting.value = false;
    }
  }
}

async function confirmPause() {
  if (submitLock || submitting.value || isLockedByUnknown.value) return;
  const target = selectedTarget.value;
  if (!target) {
    validationError.value = $t('mailPause.selectRequiredError');
    return;
  }
  if (pausedReceipts.value[target.jobId]) return;

  const trimmedReason = reason.value.trim();
  if (trimmedReason.length === 0) {
    validationError.value = $t('mailPause.reasonRequiredError');
    return;
  }
  if (trimmedReason.length > MAIL_PAUSE_REASON_MAX) {
    validationError.value = $t('mailPause.reasonTooLongError');
    return;
  }

  const resolved = resolveCurrentNextAt(Date.now());
  if (!resolved.ok) {
    if (resolved.reason === 'past') {
      validationError.value = $t('mailPause.nextAtPastError');
    } else if (resolved.reason === 'dst_gap') {
      validationError.value = $t('mailPause.dstGapError');
    } else if (resolved.reason === 'invalid_zone') {
      validationError.value = $t('mailPause.invalidZoneError');
    } else {
      validationError.value = $t('mailPause.invalidNextAtError');
    }
    return;
  }

  const payload: MailPauseSubmitRequest = {
    requestId: newMailPauseRequestId(),
    jobId: target.jobId,
    version: target.version,
    confirmed: true,
    reason: trimmedReason,
    nextAt: resolved.iso,
    timeZone: timeZone.value,
  };

  await dispatchPause(props.conversationId, payload, false);
}

async function retryUnknown() {
  if (submitLock || submitting.value) return;
  const pending = uncertainAttempt.value;
  if (!pending) return;
  if (pending.conversationId !== props.conversationId) {
    uncertainAttempt.value = null;
    return;
  }
  const boundTarget = targets.value.find(
    (item) => item.jobId === pending.payload.jobId && item.version === pending.payload.version,
  );
  if (!boundTarget) {
    uncertainAttempt.value = null;
    return;
  }
  await dispatchPause(pending.conversationId, pending.payload, true);
}

watch(
  () => props.conversationId,
  (next, prev) => {
    if (next !== prev) resetAllState();
  },
  { flush: 'sync' },
);

watch([reason, nextLocal, timeZone], () => {
  if (isLockedByUnknown.value) return;
  if (validationError.value) validationError.value = '';
  if (submitErrorKind.value) submitErrorKind.value = null;
});

onDeactivated(resetAllState);

onBeforeUnmount(() => {
  epoch++;
});
</script>

<template>
  <section
    class="grid gap-2.5 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface)] px-3 py-2.5 text-sm"
    data-gs="mail-pause-panel"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-2">
        <span class="font-medium text-[var(--gs-fg)]">{{ $t('mailPause.title') }}</span>
        <Tag color="blue">{{ $t('mailPause.simulationTag') }}</Tag>
      </div>
      <Button
        size="small"
        data-gs="mail-pause-preview-btn"
        :loading="loadingPreview"
        :disabled="submitting"
        @click="loadPreview"
      >
        {{ workspaceOpen ? $t('mailPause.refreshPreviewButton') : $t('mailPause.previewButton') }}
      </Button>
    </div>

    <div v-if="workspaceOpen" class="grid gap-3 pt-1" data-gs="mail-pause-workspace">
      <Alert
        type="info"
        show-icon
        data-gs="mail-pause-isolated-notice"
        :message="$t('mailPause.isolatedNoticeTitle')"
        :description="$t('mailPause.isolatedNoticeBody')"
      />

      <div
        v-if="loadingPreview"
        class="grid gap-2"
        role="status"
        aria-live="polite"
        data-gs="mail-pause-loading"
      >
        <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
          {{ $t('mailPause.loadingPreview') }}
        </p>
        <Skeleton active :paragraph="{ rows: 2 }" />
      </div>

      <Alert
        v-else-if="previewErrorKind"
        type="error"
        show-icon
        data-gs="mail-pause-preview-error"
        :message="previewErrorMessage"
      />

      <template v-else-if="targets.length === 0">
        <Alert
          v-if="submitErrorKind"
          type="error"
          show-icon
          data-gs="mail-pause-submit-error"
          :message="submitErrorMessage"
        />
        <Alert
          v-else
          type="info"
          show-icon
          data-gs="mail-pause-empty"
          :message="$t('mailPause.emptyTitle')"
          :description="$t('mailPause.emptyHint')"
        />
      </template>

      <template v-else>
        <div class="text-xs font-medium text-[var(--gs-fg-muted)]">
          {{ $t('mailPause.targetsHeading', { count: targets.length }) }}
        </div>

        <div class="grid gap-2" data-gs="mail-pause-targets">
          <div
            v-for="target in targets"
            :key="target.jobId"
            class="grid gap-1 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-3 py-2"
            data-gs="mail-pause-target"
            :data-job-id="target.jobId"
            @click="selectTarget(target.jobId)"
          >
            <div class="flex flex-wrap items-center justify-between gap-2">
              <div class="flex min-w-0 items-center gap-2">
                <Radio
                  :checked="selectedJobId === target.jobId"
                  :disabled="selectionDisabled || Boolean(pausedReceipts[target.jobId])"
                  data-gs="mail-pause-target-radio"
                  :data-job-id="target.jobId"
                  @click.stop
                  @change="selectTarget(target.jobId)"
                />
                <span class="break-words font-medium text-[var(--gs-fg)]" dir="auto">
                  {{ target.subject }}
                </span>
              </div>
              <Space :size="4" wrap>
                <Tag>{{ $t('mailPause.revisionLabel', { revision: target.revision }) }}</Tag>
                <Tag
                  v-if="pausedReceipts[target.jobId]"
                  color="success"
                  data-gs="mail-pause-target-paused"
                  :data-job-id="target.jobId"
                >
                  {{ $t('mailPause.targetPausedTag') }}
                </Tag>
              </Space>
            </div>

            <div class="flex flex-wrap gap-x-3 gap-y-1 text-xs text-[var(--gs-fg-muted)]">
              <span dir="auto">{{ $t('mailPause.contactLabel', { contact: target.contactLabel }) }}</span>
              <span dir="auto">{{ $t('mailPause.projectLabel', { project: target.projectLabel }) }}</span>
            </div>

            <div
              class="text-xs text-[var(--gs-fg-muted)]"
              data-gs="mail-pause-target-other-pending"
            >
              {{
                target.otherPending > 0
                  ? $t('mailPause.otherPendingNotice', { count: target.otherPending })
                  : $t('mailPause.otherPendingNone')
              }}
            </div>
          </div>
        </div>

        <Alert
          v-if="!selectedTarget"
          type="info"
          show-icon
          data-gs="mail-pause-select-hint"
          :message="$t('mailPause.selectHint')"
        />
        <div
          v-else
          class="rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-2.5 py-1.5 text-xs font-medium text-[var(--gs-fg)]"
          data-gs="mail-pause-selected-summary"
        >
          {{
            $t('mailPause.selectedSummary', {
              subject: selectedTarget.subject,
              contact: selectedTarget.contactLabel,
              project: selectedTarget.projectLabel,
            })
          }}
        </div>

        <div class="grid gap-2.5" data-gs="mail-pause-form">
          <div class="grid gap-1">
            <label for="mail-pause-reason-input" class="text-xs font-medium text-[var(--gs-fg)]">
              {{ $t('mailPause.reasonLabel') }}
            </label>
            <Input.TextArea
              id="mail-pause-reason-input"
              v-model:value="reason"
              :rows="2"
              :maxlength="MAIL_PAUSE_REASON_MAX"
              show-count
              data-gs="mail-pause-reason"
              :aria-label="$t('mailPause.reasonLabel')"
              :placeholder="$t('mailPause.reasonPlaceholder')"
              :disabled="formDisabled"
            />
          </div>

          <div class="grid gap-1">
            <label for="mail-pause-next-local-input" class="text-xs font-medium text-[var(--gs-fg)]">
              {{ $t('mailPause.nextAtLabel') }}
            </label>
            <Input
              id="mail-pause-next-local-input"
              v-model:value="nextLocal"
              type="datetime-local"
              data-gs="mail-pause-next-local"
              aria-describedby="mail-pause-next-status"
              :aria-label="$t('mailPause.nextAtLabel')"
              :disabled="formDisabled"
            />
          </div>

          <div class="grid gap-1">
            <label for="mail-pause-timezone-select" class="text-xs font-medium text-[var(--gs-fg)]">
              {{ $t('mailPause.timeZoneLabel') }}
            </label>
            <Select
              id="mail-pause-timezone-select"
              v-model:value="timeZone"
              show-search
              data-gs="mail-pause-timezone"
              :aria-label="$t('mailPause.timeZoneLabel')"
              :options="timeZoneOptions"
              :disabled="formDisabled"
            />
            <Alert
              v-if="!nextAtResolution.ok && nextAtResolution.reason !== 'empty'"
              id="mail-pause-next-status"
              type="error"
              show-icon
              aria-live="polite"
              data-gs="mail-pause-next-status"
              :message="nextAtStatusMessage"
            />
            <span
              v-else
              id="mail-pause-next-status"
              class="text-xs text-[var(--gs-fg-muted)]"
              aria-live="polite"
              data-gs="mail-pause-next-status"
            >
              {{ nextAtStatusMessage }}
            </span>
          </div>

          <Alert
            v-if="validationError"
            type="error"
            show-icon
            data-gs="mail-pause-validation-error"
            :message="validationError"
          />

          <Alert
            v-if="submitErrorKind"
            type="error"
            show-icon
            data-gs="mail-pause-submit-error"
            :message="submitErrorMessage"
          />

          <Alert
            v-if="uncertainAttempt"
            type="warning"
            show-icon
            data-gs="mail-pause-unknown"
            :message="$t('mailPause.unknownTitle')"
            :description="
              $t('mailPause.unknownDescription', {
                requestId: uncertainAttempt.payload.requestId,
              })
            "
          />

          <Alert
            v-if="lastReceipt"
            type="success"
            show-icon
            data-gs="mail-pause-success"
            :message="$t('mailPause.successTitle')"
            :description="
              $t('mailPause.successDescription', {
                receiptId: lastReceipt.receiptId,
                confirmedAt: formatDateTimeInTz(lastReceipt.confirmedAt, timeZone),
                confirmedUtc: lastReceipt.confirmedAt,
              })
            "
          />

          <Space wrap>
            <Button
              v-if="uncertainAttempt"
              type="primary"
              data-gs="mail-pause-retry-unknown-btn"
              :loading="submitting"
              :disabled="submitting"
              @click="retryUnknown"
            >
              {{ $t('mailPause.retryUnknownButton') }}
            </Button>
            <Button
              type="primary"
              data-gs="mail-pause-submit-btn"
              :loading="submitting && !uncertainAttempt"
              :disabled="formDisabled"
              @click="confirmPause"
            >
              {{ $t('mailPause.submitButton') }}
            </Button>
          </Space>
        </div>
      </template>
    </div>
  </section>
</template>
