<script lang="ts" setup>
import type { GainosUserInfo } from '#/api/core/user';
import type { LeadWhatsAppOptions, LeadWhatsAppStartRequest, LeadWhatsAppStartResult } from '#/api/lead-whatsapp';

import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { useRouter } from 'vue-router';

import { formatDateTime } from '@gain-saas/shared';
import { useUserStore } from '@vben/stores';
import { Alert, Button, Checkbox, Input, Select, Space, Spin } from 'ant-design-vue';

import { leadWhatsAppApi, leadWhatsAppStatusLabel } from '#/api/lead-whatsapp';
import GsModal from '#/components/gainos/ui/gs-modal.vue';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { newAttemptId } from '#/utils/attempt-id';

const props = defineProps<{ leadId: string; compact?: boolean; suggestedText?: string }>();
const emit = defineEmits<{ changed: [] }>();
const router = useRouter();
const userStore = useUserStore();
const identity = computed(() => {
  const user = userStore.userInfo as GainosUserInfo | null;
  return JSON.stringify([user?.userId, user?.workspaceId, user?.roles]);
});
const open = ref(false);
const loading = ref(false);
const sending = ref(false);
const options = ref<LeadWhatsAppOptions>();
const readFailed = ref(false);
const sendFailed = ref(false);
const accountChanged = ref(false);
const navigationFailed = ref(false);
const accountId = ref<string>();
const targetId = ref<string>();
const message = ref('');
const confirmed = ref(false);
const syncOnly = ref(false);
const errorCopy = ref('');
const language = ref('en');
const languages = [{value:'en',label:'English'},{value:'zh',label:'中文'},{value:'es',label:'Español'},{value:'pt',label:'Português'}];
function adoptOpening() {
  if (message.value || !target.value || !options.value) return;
  const company = options.value.company;
  const name = target.value.label === company ? '' : target.value.label;
  const greeting = name ? ' ' + name : '';
  const openings: Record<string,string> = {
    en: `Hello${greeting}, are you the right person to discuss purchasing at ${company}? May I send a brief introduction?`,
    zh: `${name}您好，请问您负责${company}的采购吗？方便的话，我想先发一份简短介绍。`,
    es: `Hola${greeting}, ¿se encarga de las compras en ${company}? ¿Puedo enviarle una breve presentación?`,
    pt: `Olá${greeting}, você cuida das compras na ${company}? Posso enviar uma breve apresentação?`,
  };
  const prefix = language.value === 'en' ? options.value.opener?.en
    : language.value === 'zh' ? options.value.opener?.zh : undefined;
  const role = target.value.role;
  const roleQuestions: Record<string, string> = {
    en: `Hello${greeting}, in your role as ${role} at ${company}, do you handle purchasing or could you direct me to the right colleague?`,
    zh: `${name}您好，想请教一下，您在${company}担任${role}，是否也负责采购对接？`,
    es: `Hola${greeting}, como ${role} en ${company}, ¿se encarga de las compras o podría indicarme con quién hablar?`,
    pt: `Olá${greeting}, como ${role} na ${company}, você cuida de compras ou poderia indicar a pessoa responsável?`,
  };
  const opening = (role ? roleQuestions : openings)[language.value] ?? '';
  message.value = prefix && prefix.length < 800 ? opening + '\n' + prefix : opening;
}
const uncertain = ref<LeadWhatsAppStartRequest>();
const sentResult = ref<LeadWhatsAppStartResult>();
let generation = 0;

const accountOptions = computed(() =>
  (options.value?.accounts ?? []).map((item) => ({ value: item.id, label: item.label })),
);
const accountLabels = computed(() => new Map(accountOptions.value.map((account) => [account.value, account.label])));
const targetOptions = computed(() =>
  (options.value?.targets ?? []).map((item) => ({
    value: item.id,
    label: `${item.label}${item.role ? ' · ' + item.role : ''} · ${item.phone} · ${$t(`leadWhatsApp.kind.${item.kind}`)}`,
  })),
);
const account = computed(() => options.value?.accounts.find((item) => item.id === accountId.value));
const target = computed(() => options.value?.targets.find((item) => item.id === targetId.value));
const sourceHref = computed(() => {
  if (!target.value?.sourceUrl) return;
  try {
    const url = new URL(target.value.sourceUrl);
    if (['https:', 'http:'].includes(url.protocol) && !url.username && !url.password) return url.href;
  } catch {
    return;
  }
});
const blockedCopy = computed(() => {
  const code = target.value?.reason ?? '';
  if (/SUPPRESS|OPT_OUT|DO_NOT_CONTACT/i.test(code)) return $t('leadWhatsApp.dnc');
  if (/JURISDICTION|REPLY_ONLY/i.test(code)) return $t('leadWhatsApp.region');
  return $t('leadWhatsApp.blocked');
});
const locked = computed(() => sending.value || Boolean(uncertain.value || sentResult.value));
const showComposer = computed(() => Boolean(options.value?.targets.length && options.value.accounts.length));
const canSend = computed(() =>
  !locked.value && !loading.value && Boolean(account.value && Number.isSafeInteger(account.value.generation) && account.value.generation > 0 && target.value?.allowed &&
  (syncOnly.value || (message.value.trim() && message.value.length <= 4000)) && confirmed.value),
);
watch([accountId, targetId, message, syncOnly], () => { confirmed.value = false; }, { flush: 'sync' });
watch([() => props.leadId, identity], () => {
  generation++;
  open.value = false;
  loading.value = false;
  sending.value = false;
  options.value = undefined;
  uncertain.value = undefined;
  sentResult.value = undefined;
  message.value = '';
  syncOnly.value = false;
  confirmed.value = false;
  accountId.value = undefined;
  targetId.value = undefined;
}, { flush: 'sync' });
onBeforeUnmount(() => { generation++; });

async function load() {
  const epoch = ++generation;
  loading.value = true;
  readFailed.value = false;
  try {
    const next = await leadWhatsAppApi.options(props.leadId);
    if (generation !== epoch) return;
    options.value = next;
    if (!next.accounts.some((item) => item.id === accountId.value)) {
      accountId.value = next.accounts.length === 1 ? next.accounts[0]?.id : undefined;
    }
    if (!next.targets.some((item) => item.id === targetId.value)) {
      targetId.value = next.targets.length === 1 ? next.targets[0]?.id : undefined;
    }
    confirmed.value = false;
  } catch {
    if (epoch === generation) readFailed.value = true;
  } finally {
    if (epoch === generation) loading.value = false;
  }
}

function show() {
  open.value = true;
  navigationFailed.value = false;
  accountChanged.value = false;
  if (!locked.value) {
    sendFailed.value = false;
    void load();
  }
}

async function openConversation(conversationId: string) {
  navigationFailed.value = false;
  try {
    const failure = await router.push(`/inbox/${encodeURIComponent(conversationId)}`);
    if (failure) {
      navigationFailed.value = true;
      return;
    }
    open.value = false;
  } catch {
    navigationFailed.value = true;
  }
}

function uncertainRequest(error: unknown): boolean {
  const status = (error as { response?: { status?: number } } | null)?.response?.status;
  return !status || status >= 500 || [408, 425, 429].includes(status);
}

async function send() {
  if (sending.value || sentResult.value) return;
  let request = uncertain.value;
  if (!request) {
    if (!canSend.value || !account.value || !targetId.value) return;
    request = {
      accountId: account.value.id,
      targetId: targetId.value,
      generation: account.value.generation,
      ...(syncOnly.value ? { syncOnly: true as const } : { text: message.value.trim() }),
      confirmed: true,
      requestId: newAttemptId(),
    };
  }
  const epoch = generation;
  sending.value = true;
  sendFailed.value = false;
  accountChanged.value = false;
  let reloadAccount = false;
  try {
    const result = await leadWhatsAppApi.start(props.leadId, request);
    if (epoch !== generation) return;
    if (!result?.conversationId) throw new Error('Missing conversation');
    uncertain.value = undefined;
    sentResult.value = result;
    emit('changed');
    if (result.existing) feedback.message.info($t('leadWhatsApp.existingNotice'));
    else feedback.message.success($t(result.commandId ? 'leadWhatsApp.queued' : 'leadWhatsApp.created'));
    await openConversation(result.conversationId);
  } catch (error) {
    if (epoch !== generation) return;
    const code = (error as { response?: { data?: { error?: { code?: string } } } } | null)
      ?.response?.data?.error?.code;
    if (code === 'CHANNEL_ACCOUNT_CHANGED') {
      uncertain.value = undefined;
      confirmed.value = false;
      accountId.value = undefined;
      accountChanged.value = true;
      reloadAccount = true;
    } else if (uncertainRequest(error) || code === 'PROJECTION_IN_FLIGHT' || code === 'LEAD_WHATSAPP_UNCONFIRMED') {
      uncertain.value = request;
    } else {
      uncertain.value = undefined;
      errorCopy.value = code === 'CHAT_LEAD_CONFLICT' || code === 'CHAT_PEER_ALIAS_CONFLICT'
        ? $t('leadWhatsApp.conflict') : code === 'WHATSAPP_FIRST_CONTENT_REQUIRES_REVIEW'
          ? $t('leadWhatsApp.contentReview') : $t('leadWhatsApp.requestError');
      reloadAccount = code === 'CONTACT_CHANGED' || code === 'CHAT_NOT_CONNECTED' || code === 'CHANNEL_DNC_SUPPRESSED';
      sendFailed.value = true;
      confirmed.value = false;
    }
  } finally {
    if (epoch === generation) sending.value = false;
  }
  if (reloadAccount) await load();
}
</script>

<template>
  <Button :size="compact ? 'small' : 'middle'" data-gs="lead-whatsapp-open" @click="show">{{ $t('leadWhatsApp.action') }}</Button>
  <GsModal v-model:open="open" :title="$t('leadWhatsApp.title')" :confirm-loading="sending" size="md">
    <Spin :spinning="loading">
      <div class="grid gap-4" :aria-busy="loading || sending">
        <Alert v-if="readFailed" type="error" show-icon :message="$t('leadWhatsApp.readError')">
          <template #action>
            <Button size="small" :disabled="locked" @click="load">{{ $t('leadWhatsApp.retry') }}</Button>
          </template>
        </Alert>
        <template v-if="options && !readFailed">
          <p v-if="options.company" class="mb-0 font-semibold">{{ options.company }}</p>
          <section v-if="options.history.length" class="grid gap-2">
            <h3 class="m-0 text-sm font-semibold">{{ $t('leadWhatsApp.history') }}</h3>
            <div
              v-for="entry in options.history"
              :key="entry.conversationId"
              class="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--gs-divider)] pb-2"
            >
              <div class="grid gap-1">
                <strong>{{ entry.phoneMasked }}</strong>
                <small>{{ accountLabels.get(entry.accountId) }}<template v-if="accountLabels.has(entry.accountId)"> · </template>{{ leadWhatsAppStatusLabel(entry.status) }}<template v-if="entry.at"> · {{ formatDateTime(entry.at) }}</template></small>
              </div>
              <Button
                data-gs="lead-whatsapp-existing"
                size="small"
                :type="options.history.length === 1 ? 'primary' : 'default'"
                :disabled="sending"
                @click="openConversation(entry.conversationId)"
              >{{ $t('leadWhatsApp.openChat') }}</Button>
            </div>
          </section>
          <Alert v-if="!options.targets.length" show-icon type="info" :message="$t('leadWhatsApp.noTargets')" />
          <Alert v-else-if="!options.accounts.length" show-icon type="info" :message="$t('leadWhatsApp.noAccounts')" />
          <section v-if="showComposer && !sentResult" class="grid gap-3">
            <h3 class="m-0 text-sm font-semibold">{{ $t('leadWhatsApp.startSection') }}</h3>
            <p v-if="options.history.length" class="m-0 text-xs text-[var(--gs-fg-muted)]">{{ $t('leadWhatsApp.useExisting') }}</p>
            <label class="grid gap-1">
              <span>{{ $t('leadWhatsApp.target') }}</span>
              <Select
                v-model:value="targetId"
                data-gs="lead-whatsapp-target"
                :disabled="locked"
                :options="targetOptions"
                :placeholder="$t('leadWhatsApp.choose')"
              />
            </label>
            <Alert v-if="target && !target.allowed" show-icon type="warning" :message="blockedCopy" />
            <Alert v-else-if="target?.kind === 'phone'" show-icon type="info" :message="$t('leadWhatsApp.candidate')" />
            <a v-if="sourceHref" class="w-fit" :href="sourceHref" target="_blank" rel="noopener noreferrer">{{ $t('leadWhatsApp.source') }}</a>
            <label class="grid gap-1">
              <span>{{ $t('leadWhatsApp.account') }}</span>
              <Select
                v-model:value="accountId"
                data-gs="lead-whatsapp-account"
                :disabled="locked"
                :options="accountOptions"
                :placeholder="$t('leadWhatsApp.choose')"
              />
            </label>
            <Alert v-if="target?.unverified" type="warning" show-icon :message="$t('leadWhatsApp.unverified')" />
            <Checkbox v-model:checked="syncOnly" data-gs="lead-sync-only" :disabled="locked">
              {{ $t('leadWhatsApp.syncOnly') }}
            </Checkbox>
            <Alert v-if="syncOnly" type="info" show-icon :message="$t('leadWhatsApp.syncScope')" />
            <template v-else>
            <Space v-if="target && !message" wrap>
              <Select v-model:value="language" :options="languages" :disabled="locked" class="w-32" />
              <Button size="small" :disabled="locked" @click="adoptOpening">{{ $t('leadWhatsApp.opening') }}</Button>
            </Space>
            <label class="grid gap-1">
              <span>{{ $t('leadWhatsApp.message') }}</span>
              <Input.TextArea
                v-model:value="message"
                data-gs="lead-whatsapp-message"
                :disabled="locked"
                :maxlength="4000"
                :rows="4"
              />
            </label>
            <Button
              v-if="suggestedText?.trim() && suggestedText.length <= 4000 && !message"
              class="w-fit" size="small" :disabled="locked" @click="message = suggestedText"
            >{{ $t('leadWhatsApp.suggested') }}</Button>
            <p class="m-0 text-xs text-[var(--gs-fg-muted)]">{{ $t('leadWhatsApp.optOut') }}</p>
            </template>
            <Checkbox v-model:checked="confirmed" data-gs="lead-whatsapp-confirm" :disabled="locked">
              {{ $t(syncOnly ? 'leadWhatsApp.syncConfirm' : 'leadWhatsApp.confirm') }}
            </Checkbox>
          </section>
        </template>
        <Alert v-if="accountChanged" show-icon type="warning" :message="$t('leadWhatsApp.accountChanged')" />
        <Alert v-if="sendFailed" show-icon type="error" :message="errorCopy" />
        <Alert v-if="uncertain" show-icon type="warning" :message="$t('leadWhatsApp.unknownOutcome')" />
        <Alert v-if="navigationFailed" show-icon type="warning" :message="$t('leadWhatsApp.openError')" />
      </div>
    </Spin>
    <template #footer>
      <Space>
        <Button :disabled="sending" @click="open = false">{{ $t('leadWhatsApp.close') }}</Button>
        <Button v-if="sentResult" type="primary" @click="openConversation(sentResult.conversationId)">
          {{ $t('leadWhatsApp.openChat') }}
        </Button>
        <Button
          v-else-if="showComposer || uncertain"
          type="primary"
          data-gs="lead-whatsapp-send"
          :disabled="readFailed || (!canSend && !uncertain)"
          :loading="sending"
          @click="send"
        >{{ $t(uncertain ? 'leadWhatsApp.retrySame' : syncOnly ? 'leadWhatsApp.createOnly' : 'leadWhatsApp.send') }}</Button>
      </Space>
    </template>
  </GsModal>
</template>
