<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { preferences } from '@vben/preferences';
import { Alert, Button, Input, Modal, Select, Skeleton, Space } from 'ant-design-vue';

import {
  classifyCommitmentError,
  createCommitmentReminder,
  extractCommitmentCandidate,
  isTerminalCommitmentError,
  isValidCandidatePayload,
  newCommitmentRequestId,
  resolveCommitmentDeadline,
  type CommitmentCandidate,
} from '#/api/communication-commitment';
import { feedback } from '#/feedback';
import { $t } from '#/locales';

import {
  COMMON_TIME_ZONES,
  defaultTimeZone,
  formatDateTimeInTz,
  toLocalDateTimeInputValue,
} from './inbox-helpers';

defineOptions({ name: 'InboxCommitment' });

const props = defineProps<{
  conversationId: string;
  messageId: string;
  source: string;
  version: string;
}>();

const emit = defineEmits<{
  close: [];
  created: [];
}>();

interface ActiveCandidate extends CommitmentCandidate {
  requestId: string;
  conversationId: string;
  messageId: string;
  version: string;
  source: string;
}

type Phase = 'candidate' | 'closed' | 'extract_error' | 'loading' | 'none';
type CloseReason = 'expired' | 'revoked' | 'source_changed';
type TransientError = 'failed' | 'quota' | 'timeout';

const open = ref(true);
const phase = ref<Phase>('loading');
const closedReason = ref<CloseReason | null>(null);
const extractErrorKind = ref<TransientError | null>(null);
const submitErrorKind = ref<TransientError | null>(null);
const validationError = ref('');
const candidate = ref<ActiveCandidate | null>(null);

// Never guess or prefill date/time; user must enter or confirm date + local time.
const dueLocal = ref('');
const browserTimeZone = defaultTimeZone();
const timeZone = ref(browserTimeZone);
const note = ref('');
const submitting = ref(false);

let epoch = 0;
let extractingLock = false;
let submittingLock = false;
let createdDone = false;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;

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

const deadline = computed(() => {
  const resolved = resolveCommitmentDeadline(dueLocal.value, timeZone.value);
  if (!resolved.ok) return resolved;
  if (
    timeZone.value === defaultTimeZone() &&
    toLocalDateTimeInputValue(resolved.date) !== dueLocal.value.trim()
  ) {
    return { ok: false as const, reason: 'dst_gap' as const };
  }
  return resolved;
});

const dueStatusMessage = computed(() => {
  if (deadline.value.ok) {
    return $t('communicationCommitment.duePreview', {
      local: formatDateTimeInTz(deadline.value.iso, timeZone.value),
      zone: timeZone.value,
      utc: deadline.value.iso,
    });
  }
  switch (deadline.value.reason) {
    case 'dst_gap':
      return $t('communicationCommitment.dstGapError');
    case 'invalid_zone':
      return $t('communicationCommitment.invalidZoneError');
    case 'invalid':
      return $t('communicationCommitment.invalidDueError');
    default:
      return $t('communicationCommitment.dueEmptyHint');
  }
});

const closedMessage = computed(() => {
  if (closedReason.value === 'expired') return $t('communicationCommitment.closedExpired');
  if (closedReason.value === 'revoked') return $t('communicationCommitment.closedRevoked');
  return $t('communicationCommitment.closedSourceChanged');
});

const extractErrorMessage = computed(() => {
  if (extractErrorKind.value === 'quota') return $t('communicationCommitment.errorQuota');
  if (extractErrorKind.value === 'timeout') return $t('communicationCommitment.errorTimeout');
  return $t('communicationCommitment.errorExtractFailed');
});

const submitErrorMessage = computed(() => {
  if (!submitErrorKind.value) return '';
  if (submitErrorKind.value === 'quota') return $t('communicationCommitment.errorQuota');
  if (submitErrorKind.value === 'timeout') return $t('communicationCommitment.errorTimeout');
  return $t('communicationCommitment.errorSubmitFailed');
});

const inlineErrorMessage = computed(() => validationError.value || submitErrorMessage.value);

function clearExpiryTimer() {
  if (expiryTimer !== undefined) {
    clearTimeout(expiryTimer);
    expiryTimer = undefined;
  }
}

function closeCandidate(reason: CloseReason) {
  epoch++;
  clearExpiryTimer();
  candidate.value = null;
  validationError.value = '';
  submitErrorKind.value = null;
  extractErrorKind.value = null;
  closedReason.value = reason;
  phase.value = 'closed';
}

function armExpiryTimer(expiresAt: string) {
  clearExpiryTimer();
  const remaining = Date.parse(expiresAt) - Date.now();
  if (!Number.isFinite(remaining) || remaining <= 0) {
    closeCandidate('expired');
    return;
  }
  const delay = Math.min(remaining, 2_147_483_647);
  expiryTimer = setTimeout(() => {
    if (candidate.value && Date.parse(candidate.value.expiresAt) <= Date.now()) {
      closeCandidate('expired');
    }
  }, delay);
}

function matchesProps(target: {
  conversationId: string;
  messageId: string;
  version: string;
  source: string;
}): boolean {
  return (
    props.conversationId === target.conversationId &&
    props.messageId === target.messageId &&
    props.version === target.version &&
    props.source === target.source
  );
}

async function extract() {
  if (extractingLock || submittingLock || createdDone) return;
  extractingLock = true;
  clearExpiryTimer();
  const currentEpoch = ++epoch;
  const snapshot = {
    conversationId: props.conversationId,
    messageId: props.messageId,
    version: props.version,
    source: props.source,
  };
  const requestId = newCommitmentRequestId();
  const startedAt = new Date().toISOString();

  phase.value = 'loading';
  closedReason.value = null;
  extractErrorKind.value = null;
  submitErrorKind.value = null;
  validationError.value = '';
  candidate.value = null;
  dueLocal.value = '';
  timeZone.value = defaultTimeZone();
  note.value = '';

  try {
    const result = await extractCommitmentCandidate(snapshot.conversationId, {
      requestId,
      startedAt,
      messageId: snapshot.messageId,
      version: snapshot.version,
    });
    if (currentEpoch !== epoch) return;
    if (!matchesProps(snapshot)) {
      closeCandidate('source_changed');
      return;
    }
    if (result && typeof result === 'object' && result.kind === 'none') {
      phase.value = 'none';
      return;
    }
    if (!isValidCandidatePayload(result)) {
      extractErrorKind.value = 'failed';
      phase.value = 'extract_error';
      return;
    }
    if (Date.parse(result.expiresAt) <= Date.now()) {
      closeCandidate('expired');
      return;
    }
    candidate.value = {
      ...result,
      requestId,
      ...snapshot,
    };
    note.value = result.note.trim();
    dueLocal.value = '';
    timeZone.value = defaultTimeZone();
    phase.value = 'candidate';
    armExpiryTimer(result.expiresAt);
  } catch (err) {
    if (currentEpoch !== epoch) return;
    const kind = classifyCommitmentError(err);
    if (isTerminalCommitmentError(kind)) {
      closeCandidate(kind);
    } else {
      extractErrorKind.value = kind;
      phase.value = 'extract_error';
    }
  } finally {
    extractingLock = false;
  }
}

async function confirmCreate() {
  if (submittingLock || submitting.value || createdDone || phase.value !== 'candidate') return;
  const current = candidate.value;
  if (!current) return;

  if (!matchesProps(current)) {
    closeCandidate('source_changed');
    return;
  }
  if (Date.parse(current.expiresAt) <= Date.now()) {
    closeCandidate('expired');
    return;
  }

  const resolved = deadline.value;
  if (!resolved.ok) {
    if (resolved.reason === 'dst_gap') {
      validationError.value = $t('communicationCommitment.dstGapError');
    } else if (resolved.reason === 'invalid_zone') {
      validationError.value = $t('communicationCommitment.invalidZoneError');
    } else {
      validationError.value = $t('communicationCommitment.invalidDueError');
    }
    return;
  }

  const trimmedNote = note.value.trim();
  if (trimmedNote.length === 0) {
    validationError.value = $t('communicationCommitment.noteRequiredError');
    return;
  }
  if (Array.from(trimmedNote).length > 400) {
    validationError.value = $t('communicationCommitment.noteTooLongError');
    return;
  }

  submittingLock = true;
  submitting.value = true;
  validationError.value = '';
  submitErrorKind.value = null;
  const reqEpoch = epoch;

  try {
    const created = await createCommitmentReminder(current.conversationId, {
      requestId: current.requestId,
      messageId: current.messageId,
      version: current.version,
      proof: current.proof,
      expiresAt: current.expiresAt,
      confirmed: true,
      dueAt: resolved.iso,
      timeZone: timeZone.value,
      note: trimmedNote,
    });
    if (reqEpoch !== epoch) return;
    if (!created || typeof created.id !== 'string' || !created.id.trim()) {
      submitErrorKind.value = 'failed';
      return;
    }
    createdDone = true;
    clearExpiryTimer();
    feedback.message.success($t('communicationCommitment.createdSuccess'));
    open.value = false;
    emit('created');
    emit('close');
  } catch (err) {
    if (reqEpoch !== epoch) return;
    const kind = classifyCommitmentError(err);
    if (isTerminalCommitmentError(kind)) {
      closeCandidate(kind);
    } else {
      submitErrorKind.value = kind;
    }
  } finally {
    submittingLock = false;
    submitting.value = false;
  }
}

function handleClose() {
  if (submittingLock || submitting.value) return;
  epoch++;
  clearExpiryTimer();
  open.value = false;
  emit('close');
}

watch(
  [() => props.conversationId, () => props.messageId, () => props.version, () => props.source],
  ([conv, msg, ver, src], [prevConv, prevMsg, prevVer, prevSrc]) => {
    if (conv !== prevConv || msg !== prevMsg || ver !== prevVer || src !== prevSrc) {
      closeCandidate('source_changed');
    }
  },
  { flush: 'sync' },
);

watch([dueLocal, timeZone, note], () => {
  if (validationError.value) validationError.value = '';
  if (submitErrorKind.value) submitErrorKind.value = null;
});

onMounted(() => {
  void extract();
});

onBeforeUnmount(() => {
  epoch++;
  clearExpiryTimer();
});
</script>

<template>
  <Modal
    :open="open"
    :title="$t('communicationCommitment.title')"
    :closable="!submitting"
    :mask-closable="!submitting"
    :keyboard="!submitting"
    data-gs="inbox-commitment-modal"
    @cancel="handleClose"
  >
    <div class="grid gap-3 pt-1">
      <Alert
        type="info"
        show-icon
        data-gs="commitment-isolated-notice"
        :message="$t('communicationCommitment.isolatedNotice')"
      />

      <section class="grid gap-1 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-3 py-2">
        <span class="text-xs font-medium text-[var(--gs-fg-muted)]">
          {{ $t('communicationCommitment.originalMessage') }}
        </span>
        <div
          class="whitespace-pre-wrap break-words text-sm text-[var(--gs-fg)]"
          dir="auto"
          data-gs="commitment-source"
        >
          {{ source }}
        </div>
      </section>

      <div v-if="phase === 'loading'" class="grid gap-2" role="status" aria-live="polite">
        <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
          {{ $t('communicationCommitment.loading') }}
        </p>
        <Skeleton active :paragraph="{ rows: 3 }" />
      </div>

      <Alert
        v-else-if="phase === 'none'"
        type="info"
        show-icon
        data-gs="commitment-none"
        :message="$t('communicationCommitment.noneTitle')"
        :description="$t('communicationCommitment.noneHint')"
      />

      <Alert
        v-else-if="phase === 'closed'"
        type="warning"
        show-icon
        data-gs="commitment-closed"
        :message="closedMessage"
      />

      <Alert
        v-else-if="phase === 'extract_error'"
        type="error"
        show-icon
        data-gs="commitment-extract-error"
        :message="extractErrorMessage"
      />

      <div v-else-if="phase === 'candidate' && candidate" class="grid gap-3">
        <section class="grid gap-1 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface)] px-3 py-2">
          <span class="text-xs font-medium text-[var(--gs-fg-muted)]">
            {{ $t('communicationCommitment.evidenceLabel') }}
          </span>
          <blockquote
            class="m-0 whitespace-pre-wrap break-words border-l-2 border-[var(--gs-border)] pl-2.5 text-sm text-[var(--gs-fg)]"
            dir="auto"
            data-gs="commitment-quote"
          >
            {{ candidate.quote }}
          </blockquote>
        </section>

        <section class="grid gap-1 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-3 py-2">
          <span class="text-xs font-medium text-[var(--gs-fg-muted)]">
            {{ $t('communicationCommitment.dateHintLabel') }}
          </span>
          <div class="text-sm font-medium text-[var(--gs-fg)]" dir="auto" data-gs="commitment-date-hint">
            {{ candidate.dateHint || $t('communicationCommitment.dateHintMissing') }}
          </div>
          <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
            {{ $t('communicationCommitment.dateNoGuessHint') }}
          </p>
        </section>

        <div class="grid gap-1 text-sm">
          <label for="commitment-due-local" class="font-medium">
            {{ $t('communicationCommitment.dueLabel') }}
          </label>
          <Input
            id="commitment-due-local"
            v-model:value="dueLocal"
            type="datetime-local"
            data-gs="commitment-due-local"
            aria-describedby="commitment-due-status"
            :aria-label="$t('communicationCommitment.dueLabel')"
            :disabled="submitting"
          />
        </div>

        <div class="grid gap-1 text-sm">
          <label for="commitment-timezone" class="font-medium">
            {{ $t('communicationCommitment.timeZoneLabel') }}
          </label>
          <Select
            id="commitment-timezone"
            v-model:value="timeZone"
            show-search
            data-gs="commitment-timezone"
            :aria-label="$t('communicationCommitment.timeZoneLabel')"
            :options="timeZoneOptions"
            :disabled="submitting"
          />
          <Alert
            v-if="!deadline.ok && deadline.reason !== 'empty'"
            id="commitment-due-status"
            type="error"
            show-icon
            aria-live="polite"
            data-gs="commitment-due-status"
            :message="dueStatusMessage"
          />
          <span
            v-else
            id="commitment-due-status"
            class="text-xs text-[var(--gs-fg-muted)]"
            aria-live="polite"
            data-gs="commitment-due-status"
          >
            {{ dueStatusMessage }}
          </span>
        </div>

        <div class="grid gap-1 text-sm">
          <label for="commitment-note" class="font-medium">
            {{ $t('communicationCommitment.noteLabel') }}
          </label>
          <Input.TextArea
            id="commitment-note"
            v-model:value="note"
            :rows="3"
            :maxlength="400"
            show-count
            data-gs="commitment-note"
            :aria-label="$t('communicationCommitment.noteLabel')"
            :placeholder="$t('communicationCommitment.notePlaceholder')"
            :disabled="submitting"
          />
        </div>

        <Alert
          v-if="inlineErrorMessage"
          type="error"
          show-icon
          data-gs="commitment-submit-error"
          :message="inlineErrorMessage"
        />
      </div>
    </div>

    <template #footer>
      <Space>
        <Button
          data-gs="commitment-cancel"
          :disabled="submitting"
          @click="handleClose"
        >
          {{ phase === 'candidate' ? $t('communicationCommitment.cancelButton') : $t('communicationCommitment.closeButton') }}
        </Button>
        <Button
          v-if="phase === 'extract_error'"
          type="primary"
          data-gs="commitment-retry"
          @click="extract"
        >
          {{ $t('communicationCommitment.retryExtract') }}
        </Button>
        <Button
          v-if="phase === 'candidate'"
          type="primary"
          data-gs="commitment-confirm"
          :loading="submitting"
          :disabled="submitting"
          @click="confirmCreate"
        >
          {{ $t('communicationCommitment.confirmButton') }}
        </Button>
      </Space>
    </template>
  </Modal>
</template>
