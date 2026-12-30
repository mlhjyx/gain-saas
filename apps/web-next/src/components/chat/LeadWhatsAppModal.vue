<script setup lang="ts">
import { useQueryClient } from '@tanstack/vue-query';
import { computed, onScopeDispose, ref, shallowReactive, shallowRef, useId, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import {
  fetchLeadWhatsAppOptions,
  fetchLeadWhatsAppProgress,
  isLeadWhatsAppOutcomeUncertain,
  LEAD_WHATSAPP_TEXT_LIMIT,
  leadWhatsAppErrorKey,
  leadWhatsAppStatusKey,
  startLeadWhatsApp,
  type LeadWhatsAppOptions,
  type LeadWhatsAppProgressItem,
  type StartLeadWhatsAppPayload,
  type StartLeadWhatsAppResult,
} from '@/api/domains/lead-whatsapp';
import { queryKeys } from '@/api/query-keys';
import { UiBadge, UiButton, UiDialog, toast } from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import { createUuidV4, isUuid } from '@/utils/id';
import { safeExternalHref } from '@/utils/url';
import { invalidateLeadWhatsAppProgress } from './lead-wa-status';

type Destination = Pick<StartLeadWhatsAppResult, 'conversationId'> & { commandId?: string | null };
type Attempt = {
  payload: StartLeadWhatsAppPayload;
  accountLabel: string;
  targetPhone: string;
  running: boolean;
  notice?: string;
};

const props = defineProps<{ leadId: string; companyName?: string; preferredContactId?: string }>();
const open = defineModel<boolean>('open', { default: false });
const emit = defineEmits<{ started: [result: StartLeadWhatsAppResult & { leadId: string }] }>();
const { t, locale } = useI18n();
const router = useRouter();
const queryClient = useQueryClient();
const session = useSessionStore();
const fieldId = useId();
const leadId = computed(() => props.leadId.trim().toLowerCase());
const attempts = computed(() => {
  const generation = session.sessionGeneration;
  return session.sessionResource(`lead-whatsapp-attempts:${generation}`, () => shallowReactive(new Map<string, Attempt>()));
});
const attempt = computed(() => attempts.value.get(leadId.value));

const options = shallowRef<LeadWhatsAppOptions>();
const history = shallowRef<LeadWhatsAppProgressItem[]>([]);
const loading = ref(false);
const readingProgress = ref(false);
const checkedAttempt = shallowRef<Attempt>();
const progressNotice = ref('');
const issue = ref('');
const mustRefresh = ref(false);
const conflict = ref(false);
const accountId = ref('');
const targetId = ref('');
const mode = ref<'message' | 'sync'>('message');
const text = ref('');
const confirmed = ref(false);
const destination = shallowRef<Destination>();
const navigating = ref(false);
const navigationFailed = ref(false);
const account = computed(() => options.value?.accounts.find(item => item.id === accountId.value));
const target = computed(() => options.value?.targets.find(item => item.id === targetId.value && item.allowed === true));
const sourceHref = computed(() => safeExternalHref(target.value?.sourceUrl));
const opener = computed(() => {
  const suggestion = options.value?.opener;
  return (locale.value.startsWith('zh') ? suggestion?.zh || suggestion?.en : suggestion?.en || suggestion?.zh)?.trim();
});
const company = computed(() => options.value?.company || props.companyName);
const canSubmit = computed(() => confirmed.value && account.value && target.value && !attempt.value
  && !loading.value && !mustRefresh.value && !conflict.value && !destination.value
  && (mode.value === 'sync' || (text.value.trim() && text.value.trim().length <= LEAD_WHATSAPP_TEXT_LIMIT)));

let viewVersion = 0;
let optionsRead: AbortController | undefined;
let progressRead: AbortController | undefined;
function currentView(version: number, generation: number) {
  return open.value && viewVersion === version && session.sessionGeneration === generation;
}

async function loadOptions() {
  optionsRead?.abort();
  const controller = new AbortController();
  optionsRead = controller;
  options.value = undefined;
  history.value = [];
  issue.value = '';
  mustRefresh.value = false;
  conflict.value = false;
  accountId.value = '';
  targetId.value = '';
  confirmed.value = false;
  if (!session.workspaceId || session.isIdentityOnly || !isUuid(leadId.value)) {
    issue.value = 'leadWa.error.access';
    return;
  }

  loading.value = true;
  try {
    const result = await fetchLeadWhatsAppOptions(leadId.value, controller.signal);
    if (controller.signal.aborted) return;
    options.value = result;
    history.value = result.history;
    accountId.value = result.accounts.length === 1 ? result.accounts[0]!.id : '';
    const allowed = result.targets.filter(item => item.allowed === true);
    // The options endpoint does not identify which person owns a number.
    targetId.value = !props.preferredContactId && allowed.length === 1 ? allowed[0]!.id : '';
    if (attempt.value && !attempt.value.running) void checkProgress();
  } catch (error) {
    if (!controller.signal.aborted) {
      issue.value = leadWhatsAppErrorKey(error, 'options');
      mustRefresh.value = true;
      if (!attempt.value || !attempt.value.running) void checkProgress();
    }
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}

async function checkProgress() {
  progressRead?.abort();
  const controller = new AbortController();
  progressRead = controller;
  const pending = attempt.value;
  checkedAttempt.value = undefined;
  readingProgress.value = true;
  progressNotice.value = '';
  try {
    const id = leadId.value;
    const result = await fetchLeadWhatsAppProgress([id], controller.signal);
    if (controller.signal.aborted) return;
    history.value = result.items;
    if (attempt.value && !result.items.length) {
      progressNotice.value = result.allowedLeadIds.includes(id) ? 'leadWa.progressPending' : 'leadWa.progressUnavailable';
    }
  } catch {
    if (!controller.signal.aborted && attempt.value) progressNotice.value = 'leadWa.progressUnavailable';
  } finally {
    if (!controller.signal.aborted) {
      readingProgress.value = false;
      if (pending && !pending.running && attempt.value === pending) checkedAttempt.value = pending;
    }
  }
}

function dismissAttempt() {
  if (!attempt.value || attempt.value !== checkedAttempt.value || attempt.value.running
    || readingProgress.value || loading.value || navigating.value) return;
  attempts.value.delete(leadId.value);
  checkedAttempt.value = undefined;
  progressNotice.value = text.value = '';
  mode.value = 'message';
  void loadOptions();
}

watch([accountId, targetId, mode, text], () => { confirmed.value = false; }, { flush: 'sync' });
watch([open, leadId, () => props.preferredContactId, () => session.sessionGeneration], (current, previous) => {
  ++viewVersion;
  optionsRead?.abort();
  progressRead?.abort();
  options.value = undefined;
  history.value = [];
  destination.value = undefined;
  checkedAttempt.value = undefined;
  loading.value = readingProgress.value = navigating.value = navigationFailed.value = false;
  issue.value = progressNotice.value = '';
  accountId.value = targetId.value = text.value = '';
  mode.value = 'message';
  confirmed.value = false;
  if (!open.value) return;
  if (previous?.[3] !== undefined && current[3] !== previous[3]) {
    open.value = false;
    return;
  }
  void loadOptions();
}, { immediate: true, flush: 'sync' });

watch(attempt, (current, previous) => {
  if (!open.value || !previous?.running || destination.value || issue.value) return;
  if (!current) void loadOptions();
  else if (!current.running && !loading.value) void checkProgress();
});

onScopeDispose(() => {
  ++viewVersion;
  optionsRead?.abort();
  progressRead?.abort();
});

async function openConversation(chat: Destination) {
  if (navigating.value || attempt.value?.running) return;
  const id = leadId.value;
  const ledger = attempts.value;
  const pending = history.value.some(item => item.leadId.toLowerCase() === id && item.conversationId === chat.conversationId)
    ? ledger.get(id) : undefined;
  const version = viewVersion;
  const generation = session.sessionGeneration;
  destination.value = chat;
  navigating.value = true;
  navigationFailed.value = false;
  try {
    await router.push({
      path: ROUTES.INBOX,
      query: { tab: 'whatsapp', conversationId: chat.conversationId, ...(chat.commandId && { commandId: chat.commandId }) },
    });
    const route = router.currentRoute.value;
    const opened = route.path === ROUTES.INBOX && route.query.tab === 'whatsapp'
      && route.query.conversationId === chat.conversationId;
    // Navigation may dispose the modal. Only clear the original, idle retry after arrival.
    if (opened && pending && !pending.running && ledger.get(id) === pending) ledger.delete(id);
    if (!currentView(version, generation)) return;
    if (opened) open.value = false;
    else navigationFailed.value = true;
  } catch {
    if (currentView(version, generation)) navigationFailed.value = true;
  } finally {
    if (currentView(version, generation)) navigating.value = false;
  }
}

async function submit() {
  const id = leadId.value;
  const workspaceId = session.workspaceId;
  const userId = session.snapshot?.userId;
  const generation = session.sessionGeneration;
  const version = viewVersion;
  const ledger = attempts.value;
  let pending = ledger.get(id);
  if (!workspaceId || !userId || !open.value || pending?.running || loading.value
      || navigating.value || readingProgress.value || destination.value) return;
  if (!pending) {
    const selectedAccount = account.value;
    const selectedTarget = target.value;
    if (!canSubmit.value || !selectedAccount || !selectedTarget) return;
    let requestId: string;
    try { requestId = createUuidV4(); }
    catch { issue.value = 'leadWa.error.startFailed'; return; }
    const selection = {
      accountId: selectedAccount.id,
      generation: selectedAccount.generation,
      targetId: selectedTarget.id,
      confirmed: true as const,
      requestId,
    };
    pending = {
      payload: mode.value === 'sync' ? { ...selection, syncOnly: true } : { ...selection, text: text.value.trim() },
      accountLabel: selectedAccount.label, targetPhone: selectedTarget.phone, running: false,
    };
  }

  checkedAttempt.value = undefined;
  ledger.set(id, { ...pending, running: true });
  issue.value = '';
  confirmed.value = false;
  let result: StartLeadWhatsAppResult;
  try {
    result = await startLeadWhatsApp(id, pending.payload);
  } catch (error) {
    const notice = leadWhatsAppErrorKey(error);
    if (isLeadWhatsAppOutcomeUncertain(error)) {
      ledger.set(id, { ...pending, running: false, notice });
    } else {
      ledger.delete(id);
      if (currentView(version, generation)) {
        issue.value = notice;
        conflict.value = notice === 'leadWa.error.conversationConflict';
        mustRefresh.value = !conflict.value && notice !== 'leadWa.error.contentReview'
          && notice !== 'leadWa.error.textTooLong' && notice !== 'leadWa.error.invalidSelection';
      }
    }
    return;
  }

  ledger.delete(id);
  if (generation !== session.sessionGeneration) return;
  void invalidateLeadWhatsAppProgress(queryClient, workspaceId, userId, id);
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversations() });
  void queryClient.invalidateQueries({ queryKey: queryKeys.inbox.conversation(result.conversationId) });
  if (!currentView(version, generation)) return;
  toast.success(t(result.existing ? 'leadWa.success.existing'
    : result.commandId ? 'leadWa.success.submitted' : 'leadWa.success.created'));
  destination.value = result;
  emit('started', { ...result, leadId: id });
  if (currentView(version, generation)) void openConversation(result);
}
</script>

<template>
  <UiDialog v-model:open="open" :title="t('leadWa.title')" :description="t('leadWa.description')">
    <div class="space-y-4" data-gs="lead-wa-modal" :aria-busy="loading || navigating || attempt?.running">
      <p v-if="company" class="break-words font-medium">{{ company }}</p>
      <p v-if="destination" role="status">
        {{ t(navigationFailed ? 'leadWa.navigationFailed' : 'leadWa.opening') }}
      </p>
      <template v-else>
        <section v-if="history.length" class="space-y-2 rounded-md border border-border-subtle bg-surface p-3" data-gs="lead-wa-history">
          <h3 class="font-medium">{{ t('leadWa.history') }}</h3>
          <div v-for="chat in history" :key="chat.conversationId" class="flex flex-wrap items-center gap-2">
            <span v-if="chat.phoneMasked" dir="ltr">{{ chat.phoneMasked }}</span>
            <UiBadge>{{ t(leadWhatsAppStatusKey(chat.status)) }}</UiBadge>
            <UiButton variant="secondary" :disabled="attempt?.running" data-gs="lead-wa-continue" @click="openConversation(chat)">
              {{ t('leadWa.continueConversation') }}
            </UiButton>
          </div>
        </section>

        <p v-if="loading && !attempt" role="status" class="text-ink-secondary">{{ t('leadWa.loading') }}</p>
        <p v-if="issue && !attempt" role="alert" class="rounded-md border border-border-subtle p-3" data-gs="lead-wa-issue">
          {{ t(issue) }}
          <RouterLink v-if="conflict" :to="{ path: ROUTES.INBOX, query: { tab: 'whatsapp' } }" class="block underline">
            {{ t('leadWa.reviewInbox') }}
          </RouterLink>
        </p>

        <section v-if="attempt" class="space-y-2 rounded-md border border-border-subtle p-3" data-gs="lead-wa-attempt">
          <p role="status">{{ t(attempt.running ? 'leadWa.working' : attempt.notice ?? 'leadWa.error.uncertain') }}</p>
          <p class="text-ink-secondary">{{ t('leadWa.attemptAccount', { account: attempt.accountLabel }) }}</p>
          <p class="text-ink-secondary">{{ t('leadWa.attemptTarget') }} <bdi>{{ attempt.targetPhone }}</bdi></p>
          <p v-if="attempt.payload.syncOnly" class="text-ink-secondary">{{ t('leadWa.modeSync') }}</p>
          <details v-else class="text-ink-secondary">
            <summary class="cursor-pointer">{{ t('leadWa.originalMessage') }}</summary>
            <p class="whitespace-pre-wrap break-words pt-1">{{ attempt.payload.text }}</p>
          </details>
          <p v-if="progressNotice" role="status" class="text-ink-secondary">{{ t(progressNotice) }}</p>
          <div v-if="checkedAttempt === attempt && !attempt.running && !readingProgress && !loading" class="space-y-1">
            <p class="text-xs text-ink-secondary">{{ t('leadWa.dismissHint') }}</p>
            <UiButton variant="secondary" size="sm" class="h-auto whitespace-normal" data-gs="lead-wa-dismiss" @click="dismissAttempt">
              {{ t('leadWa.dismissAttempt') }}
            </UiButton>
          </div>
        </section>

        <template v-else-if="options && !mustRefresh && !conflict">
          <div v-if="!options.accounts.length" class="space-y-2 text-ink-secondary" data-gs="lead-wa-no-account">
            <p>{{ t(session.isAdmin ? 'leadWa.noAccountAdmin' : 'leadWa.noAccountMember') }}</p>
            <RouterLink v-if="session.isAdmin" :to="ROUTES.SETTINGS_CHANNELS" class="text-ink-primary underline">
              {{ t('leadWa.connectAccount') }}
            </RouterLink>
          </div>

          <label v-else class="grid gap-1.5">
            <span class="font-medium">{{ t('leadWa.account') }}</span>
            <select v-model="accountId" class="lead-wa-input" data-gs="lead-wa-account">
              <option disabled value="">{{ t('leadWa.chooseAccount') }}</option>
              <option v-for="item in options.accounts" :key="item.id" :value="item.id">{{ item.label }}</option>
            </select>
          </label>

          <fieldset v-if="options.accounts.length" class="space-y-2" data-gs="lead-wa-targets">
            <legend class="mb-1 font-medium">{{ t('leadWa.target') }}</legend>
            <p v-if="!options.targets.length" class="text-ink-secondary">{{ t('leadWa.noTargets') }}</p>
            <p v-else-if="preferredContactId && !target" class="text-ink-secondary">{{ t('leadWa.matchContact') }}</p>
            <label v-for="item in options.targets" :key="item.id" class="flex items-start gap-2 rounded-md border border-border-subtle p-2">
              <input v-model="targetId" class="mt-1 accent-current" type="radio" :name="`${fieldId}-target`" :value="item.id" :disabled="item.allowed !== true" data-gs="lead-wa-target" />
              <span class="grid min-w-0 gap-1">
                <span class="break-words">
                  {{ item.label }}<span v-if="item.role?.trim()" class="text-ink-secondary"> · {{ item.role.trim() }}</span>
                  <bdi>{{ item.phone }}</bdi>
                </span>
                <span v-if="item.allowed !== true" class="text-xs text-ink-secondary">{{ t(leadWhatsAppErrorKey(item.reason, 'target')) }}</span>
                <UiBadge v-else-if="item.unverified" tone="warning" class="w-fit">{{ t('leadWa.unverified') }}</UiBadge>
              </span>
            </label>
            <a v-if="sourceHref" :href="sourceHref" target="_blank" rel="noopener noreferrer" class="inline-block underline">
              {{ t('leadWa.viewSource') }}
            </a>
          </fieldset>

          <template v-if="account && target">
            <fieldset class="space-y-2" data-gs="lead-wa-mode">
              <legend class="mb-1 font-medium">{{ t('leadWa.mode') }}</legend>
              <label class="flex items-center gap-2">
                <input v-model="mode" type="radio" :name="`${fieldId}-mode`" value="message" class="accent-current" />
                {{ t('leadWa.modeMessage') }}
              </label>
              <label class="flex items-center gap-2">
                <input v-model="mode" type="radio" :name="`${fieldId}-mode`" value="sync" class="accent-current" />
                {{ t('leadWa.modeSync') }}
              </label>
              <p v-if="mode === 'sync'" class="text-ink-secondary">{{ t('leadWa.syncNote') }}</p>
            </fieldset>

            <div v-if="mode === 'message'" class="space-y-2">
              <label class="grid gap-1.5">
                <span class="font-medium">{{ t('leadWa.message') }}</span>
                <textarea v-model="text" class="lead-wa-input min-h-24 resize-y" rows="4" :maxlength="LEAD_WHATSAPP_TEXT_LIMIT" data-gs="lead-wa-message" />
              </label>
              <UiButton v-if="opener" variant="secondary" data-gs="lead-wa-use-opener" @click="text = opener">
                {{ t('leadWa.useOpener') }}
              </UiButton>
              <p v-if="text.trim().length > LEAD_WHATSAPP_TEXT_LIMIT" role="alert">{{ t('leadWa.error.textTooLong') }}</p>
            </div>

            <label class="flex items-start gap-2 border-t border-border-subtle pt-3">
              <input v-model="confirmed" type="checkbox" class="mt-1 accent-current" data-gs="lead-wa-confirm" />
              <span>{{ t(mode === 'message' ? 'leadWa.confirmMessage' : 'leadWa.confirmSync') }}</span>
            </label>
          </template>
        </template>
      </template>
    </div>
    <template #footer>
      <UiButton variant="secondary" @click="open = false">{{ t('leadWa.close') }}</UiButton>
      <UiButton v-if="destination && navigationFailed" @click="openConversation(destination)" data-gs="lead-wa-open-created">
        {{ t('leadWa.openCreated') }}
      </UiButton>
      <template v-else-if="attempt && !destination">
        <UiButton variant="secondary" :disabled="attempt.running" :loading="readingProgress" @click="checkProgress">
          {{ t('leadWa.checkProgress') }}
        </UiButton>
        <UiButton :loading="attempt.running" :disabled="loading || readingProgress" @click="submit" data-gs="lead-wa-retry">
          {{ t(attempt.running ? 'leadWa.working' : 'leadWa.retryOriginal') }}
        </UiButton>
      </template>
      <UiButton v-else-if="mustRefresh && !destination" :loading="loading" @click="loadOptions" data-gs="lead-wa-refresh">
        {{ t('leadWa.refreshOptions') }}
      </UiButton>
      <UiButton v-else-if="options?.accounts.length && !conflict && !destination" :disabled="!canSubmit" @click="submit" data-gs="lead-wa-submit">
        {{ t(mode === 'message' ? 'leadWa.send' : 'leadWa.createConversation') }}
      </UiButton>
    </template>
  </UiDialog>
</template>

<style scoped>
.lead-wa-input {
  width: 100%;
  padding: 0.5rem 0.75rem;
  border: 1px solid var(--gs-border-default);
  border-radius: 0.5rem;
  color: inherit;
  background: var(--gs-bg-surface);
}
.lead-wa-input:focus-visible {
  outline: 2px solid var(--gs-focus-ring);
  outline-offset: 2px;
}
</style>
