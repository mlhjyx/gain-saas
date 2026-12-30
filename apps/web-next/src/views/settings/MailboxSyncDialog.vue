<script setup lang="ts">
import { computed, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  configureSentSync, getSyncMailbox, repairSentSync,
  type SentSyncSettings, type SyncMailbox,
} from '@/api/domains/sent-history';
import { toast, UiBadge, UiButton, UiDialog, UiInput } from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { formatDateTime } from '@/utils/format';
import { isUnknownOutcomeError } from '@/utils/id';

const props = defineProps<{ mailboxId: string }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const { t } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const allowed = computed(() => session.isAdmin && session.sessionGeneration === generation);
const box = shallowRef<SyncMailbox>();
const sent = computed(() => box.value?.sentSync);
const enabled = ref(false);
const folder = ref('');
const scope = ref<SentSyncSettings['scope']>('threads');
const consent = ref(false);
const review = ref<'save' | 'repair'>();
const loading = ref(false);
const busy = ref(false);
const issue = ref<'loadFailed' | 'changed' | 'uncertain' | 'rejected'>();
const available = computed(() => box.value?.state === 'ACTIVE' && box.value.hasCredentials && !!box.value.imapHost);
const path = computed(() => folder.value.trim());
const invalid = computed(() => !path.value || folder.value.length > 128 || /[\x00-\x1f\x7f]/u.test(folder.value)
  || path.value.toLowerCase() === 'inbox' || path.value.toLowerCase() === box.value?.imapMailbox.trim().toLowerCase());
const changed = computed(() => enabled.value
  ? path.value !== sent.value?.folder || scope.value !== sent.value?.scope
  : !!sent.value?.folder);
const locked = computed(() => !allowed.value || !box.value || loading.value || busy.value || !!issue.value);
const canSave = computed(() => !locked.value && changed.value && (!enabled.value || (available.value && !invalid.value)));
const canRepair = computed(() => !locked.value && available.value && !!sent.value?.folder
  && !sent.value.repairAt && !changed.value);
const needsConsent = computed(() => review.value === 'save' && enabled.value);
const canConfirm = computed(() => review.value === 'repair' ? canRepair.value
  : review.value === 'save' && canSave.value && (!needsConsent.value || consent.value));

function syncError(error: string) {
  const code = /^IMAP_(?:CRED_|SENT_)?(AUTH|BLOCKED|DNS|NETWORK|TIMEOUT|TLS|UNAVAILABLE|CONFIG|FOLDER_MISMATCH)$/u.exec(error)?.[1];
  return t(`mailHistory.errors.${code ?? 'FAILED'}`);
}

function sameConfig(a: SyncMailbox, b: SyncMailbox) {
  return a.id === b.id && a.address === b.address && a.state === b.state && a.hasCredentials === b.hasCredentials
    && a.credentialsUpdatedAt === b.credentialsUpdatedAt && a.imapHost === b.imapHost && a.imapMailbox === b.imapMailbox
    && a.sentSync.folder === b.sentSync.folder && a.sentSync.scope === b.sentSync.scope;
}

function applyMailbox(next: SyncMailbox, reset = false) {
  const previous = box.value;
  box.value = next;
  review.value = undefined;
  consent.value = false;
  if (reset || !previous || !sameConfig(previous, next)) {
    enabled.value = !!next.sentSync.folder;
    folder.value = next.sentSync.folder ?? '';
    scope.value = next.sentSync.scope;
  }
}

let controller: AbortController;
watch([() => props.mailboxId, allowed], ([id, admin], _, onCleanup) => {
  const request = new AbortController();
  controller = request;
  onCleanup(() => request.abort());
  box.value = undefined;
  busy.value = false;
  loading.value = false;
  issue.value = undefined;
  review.value = undefined;
  consent.value = false;
  if (admin && id) void refresh();
}, { immediate: true, flush: 'sync' });

async function refresh() {
  if (busy.value || loading.value || !allowed.value) return;
  const { signal } = controller;
  loading.value = true;
  try {
    const next = await getSyncMailbox(props.mailboxId, signal);
    if (signal.aborted) return;
    applyMailbox(next);
    issue.value = undefined;
  } catch {
    if (!signal.aborted) issue.value = 'loadFailed';
  } finally {
    if (!signal.aborted) loading.value = false;
  }
}

async function submit() {
  const current = box.value;
  const action = review.value;
  if (!current || !action || !canConfirm.value) return;
  const { signal } = controller;
  const settings: SentSyncSettings = enabled.value
    ? { folder: path.value, scope: scope.value }
    : { folder: null, scope: 'threads' };
  busy.value = true;
  let submitted = false;
  try {
    // The server checks the binding timestamp, but has no revision for folder or scope.
    const latest = await getSyncMailbox(current.id, signal);
    if (signal.aborted || !allowed.value) return;
    if (!sameConfig(current, latest) || current.sentSync.repairAt !== latest.sentSync.repairAt
      || current.sentSync.lastRepairAt !== latest.sentSync.lastRepairAt) {
      applyMailbox(latest);
      issue.value = 'changed';
      return;
    }
    submitted = true;
    const result = action === 'repair' ? await repairSentSync(current) : await configureSentSync(current, settings);
    if (signal.aborted || !allowed.value) return;
    applyMailbox(result, true);
    toast.success(t(action === 'repair' ? 'mailHistory.queued' : 'mailHistory.saved'));
    emit('saved');
  } catch (error) {
    if (signal.aborted) return;
    review.value = undefined;
    consent.value = false;
    issue.value = !submitted ? 'loadFailed' : isUnknownOutcomeError(error) ? 'uncertain' : 'rejected';
  } finally {
    if (!signal.aborted) busy.value = false;
  }
}

function close() {
  if (!busy.value) emit('close');
}
</script>

<template>
  <UiDialog v-if="allowed" :open="true" :title="t('mailHistory.syncTitle')"
    @update:open="open => !open && close()">
    <template #header-actions>
      <UiButton v-if="!review" size="xs" variant="outline" :loading="loading" @click="refresh" data-gs="byo-sync-refresh">
        {{ t('mailHistory.refresh') }}
      </UiButton>
    </template>
    <div class="space-y-4 text-sm leading-relaxed [overflow-wrap:anywhere]" data-gs="byo-sync-dialog">
      <p v-if="box" class="font-medium">{{ box.address }}</p>
      <p v-if="issue" role="alert" class="rounded-sm bg-brass-bg p-3 text-xs text-brass-ink">
        {{ t(`mailHistory.${issue}`) }}
      </p>
      <p v-if="loading && !box" role="status">{{ t('mailHistory.loading') }}</p>
      <template v-if="box && sent">
        <div v-if="review" class="space-y-3" aria-live="polite">
          <h3 class="font-semibold">
            {{ t(review === 'repair' ? 'mailHistory.confirmRepair' : enabled ? 'mailHistory.confirmSave' : 'mailHistory.confirmOff') }}
          </h3>
          <p class="rounded-sm bg-surface-subtle p-3">
            {{ t('mailHistory.sentFolder') }} · <strong>{{ enabled ? path : sent.folder }}</strong>
          </p>
          <p v-if="enabled">{{ t(`mailHistory.${scope}`) }}</p>
          <p class="text-xs text-ink-secondary">
            {{ t(review === 'repair' ? 'mailHistory.repairHint' : enabled ? 'mailHistory.privacyHint' : 'mailHistory.offHint') }}
          </p>
          <p v-if="sent.repairAt" class="text-xs text-brass-ink">{{ t('mailHistory.cancelPending') }}</p>
          <label v-if="needsConsent" class="flex items-start gap-2">
            <input v-model="consent" type="checkbox" :disabled="busy" class="mt-1 shrink-0 accent-cta" data-gs="byo-sync-consent" />
            {{ t('mailHistory.consent') }}
          </label>
        </div>
        <template v-else>
          <div class="grid gap-3 text-xs leading-5 text-ink-secondary sm:grid-cols-2" aria-live="polite">
            <section class="rounded-md border border-border-subtle bg-surface p-3">
              <h3 class="font-semibold text-ink-primary">{{ t('mailHistory.inboxFolder') }}</h3>
              <p>{{ box.imapMailbox || 'INBOX' }}</p>
              <p v-if="box.inboxSync.error" class="text-cinnabar-ink">{{ syncError(box.inboxSync.error) }}</p>
              <p>{{ t('mailHistory.checked') }} · {{ formatDateTime(box.inboxSync.lastPolledAt) }}</p>
              <p v-if="box.inboxSync.backoffUntil">{{ t('mailHistory.backoff') }} · {{ formatDateTime(box.inboxSync.backoffUntil) }}</p>
              <p v-if="box.inboxSync.lastUid">UID · {{ box.inboxSync.lastUid }}</p>
            </section>
            <section class="rounded-md border border-border-subtle bg-surface p-3" data-gs="byo-sent-status">
              <h3 class="font-semibold text-ink-primary">{{ t('mailHistory.sentFolder') }}</h3>
              <p>{{ sent.folder || t('mailHistory.off') }}</p>
              <template v-if="sent.folder">
                <p v-if="sent.error" class="text-cinnabar-ink">{{ syncError(sent.error) }}</p>
                <UiBadge v-if="sent.hasMore" tone="warning">{{ t('mailHistory.pending') }}</UiBadge>
                <UiBadge v-if="sent.repairAt" tone="info">{{ t('mailHistory.waiting') }}</UiBadge>
                <p>{{ t('mailHistory.checked') }} · {{ formatDateTime(sent.lastPolledAt) }}</p>
                <p>{{ t('mailHistory.lastRepair') }} · {{ formatDateTime(sent.lastRepairAt) }}</p>
                <p v-if="sent.lastUid">UID · {{ sent.lastUid }}</p>
                <p>{{ t('mailHistory.counts', { imported: sent.imported, skipped: sent.skipped, duplicates: sent.duplicates }) }}</p>
              </template>
            </section>
          </div>
          <p v-if="box.inboxSync.error || sent.error" class="text-xs text-cinnabar-ink">{{ t('mailHistory.checkConnection') }}</p>
          <div v-if="sent.folder" class="flex flex-wrap items-center gap-3 border-b border-border-subtle pb-4">
            <p class="min-w-40 flex-1 text-xs text-ink-secondary">{{ t('mailHistory.repairHint') }}</p>
            <UiButton size="xs" variant="outline" :disabled="!canRepair" data-gs="byo-sync-repair" @click="review = 'repair'">
              {{ t('mailHistory.repair') }}
            </UiButton>
          </div>
          <label class="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border-subtle px-3 py-3 font-semibold has-disabled:cursor-not-allowed">
            {{ t('mailHistory.enable') }}
            <span class="relative inline-flex shrink-0">
              <input v-model="enabled" type="checkbox" role="switch" class="peer sr-only"
                :disabled="locked || (!available && !sent.folder)" data-gs="byo-sync-toggle" />
              <span aria-hidden="true" class="relative h-5 w-9 rounded-full bg-surface-active after:absolute after:start-0.5 after:top-0.5 after:size-4 after:rounded-full after:bg-elevated after:shadow-level-1 peer-checked:bg-brand-vivid peer-checked:after:start-[18px] peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-focus-ring peer-disabled:opacity-50" />
            </span>
          </label>
          <p v-if="!available" class="text-xs text-brass-ink">{{ t('mailHistory.unavailable') }}</p>
          <template v-if="enabled">
            <div class="space-y-1.5">
              <label for="byo-sent-folder" class="text-xs font-medium">{{ t('mailHistory.path') }}</label>
              <UiInput id="byo-sent-folder" v-model="folder" :maxlength="128" :disabled="locked || !available"
                :invalid="!!folder && invalid" :placeholder="t('mailHistory.pathHint')" data-gs="byo-sync-folder" />
              <p v-if="folder && invalid" role="alert" class="text-xs text-cinnabar-ink">{{ t('mailHistory.invalid') }}</p>
            </div>
            <fieldset class="space-y-2" :disabled="locked || !available">
              <legend class="text-xs font-medium">{{ t('mailHistory.scope') }}</legend>
              <label v-for="option in ['threads', 'contacts']" :key="option" class="flex items-start gap-2 text-[13px]">
                <input v-model="scope" type="radio" name="sent-scope" :value="option" class="mt-1 shrink-0 accent-cta"
                  :data-gs="`byo-sync-${option}`" />
                {{ t(`mailHistory.${option}`) }}
              </label>
            </fieldset>
            <p class="text-xs text-ink-secondary">{{ t('mailHistory.privacyHint') }}</p>
          </template>
          <p v-else class="text-xs text-ink-secondary">{{ t('mailHistory.offHint') }}</p>
          <p class="text-xs text-ink-muted">{{ t('mailHistory.rebind') }}</p>
        </template>
      </template>
    </div>
    <template #footer>
      <template v-if="review">
        <UiButton variant="outline" :disabled="busy" @click="review = undefined; consent = false">
          {{ t('mailHistory.back') }}
        </UiButton>
        <UiButton :disabled="!canConfirm" :loading="busy" data-gs="byo-sync-confirm" @click="submit">
          {{ t(review === 'repair' ? 'mailHistory.repair' : 'mailHistory.save') }}
        </UiButton>
      </template>
      <template v-else>
        <UiButton variant="outline" data-gs="byo-sync-close" @click="close">{{ t('common.close') }}</UiButton>
        <UiButton :disabled="!canSave" data-gs="byo-sync-save" @click="review = 'save'">{{ t('mailHistory.review') }}</UiButton>
      </template>
    </template>
  </UiDialog>
</template>
