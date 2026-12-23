<script setup lang="ts">
import type { ActivationKind } from '#/api/core/auth';

import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue';

import {
  activationAvailableApi,
  completeActivationApi,
  requestActivationCodeApi,
  verifyActivationCodeApi,
} from '#/api/core/auth';
import { $t } from '#/locales';
import { useAuthStore } from '#/store';

// login.vue keys this component by kind. Changing the entry discards the whole flow.
const { kind } = defineProps<{ kind: ActivationKind }>();
const prefix = `${kind}-activation`;
const copy = `gainos.${kind}Activation`;
const emit = defineEmits<{ back: [] }>();
const authStore = useAuthStore();
type Step = 'checking' | 'unavailable' | 'email' | 'code' | 'password' | 'fallback' | 'uncertain';
const step = ref<Step>('checking');
const busy = ref(false);
const failure = ref('');
const resent = ref(false);
const email = ref('');
const code = ref('');
const password = ref('');
const confirm = ref('');
const heading = ref<HTMLElement>();
// Only the current component holds the proof, never the router or a shared store.
let ticket = '';
let expiry: ReturnType<typeof setTimeout> | undefined;
let closed = false;

function clearProof() {
  clearTimeout(expiry);
  ticket = code.value = password.value = confirm.value = '';
  resent.value = false;
}

function changeStep(next: Step) {
  clearProof();
  failure.value = '';
  step.value = next;
  void nextTick(() => heading.value?.focus());
}

function close() {
  closed = true;
  email.value = '';
  clearProof();
}

function back() {
  close();
  emit('back');
}

onMounted(() => {
  window.addEventListener('pagehide', back);
  void checkAvailability();
});
onBeforeUnmount(() => {
  window.removeEventListener('pagehide', back);
  close();
});

async function checkAvailability() {
  changeStep('checking');
  const available = await activationAvailableApi(kind).catch(() => false);
  if (!closed) changeStep(available ? 'email' : 'unavailable');
}

async function activate() {
  const username = email.value;
  const secret = password.value;
  await completeActivationApi(kind, username, ticket, secret);
  if (closed) return;
  clearProof();
  email.value = '';
  try {
    await authStore.authLogin({ username, password: secret });
  } catch {
    if (!closed) changeStep('fallback');
  }
}

async function submit(resend = false) {
  if (busy.value || closed) return;
  const current = step.value;
  if (!['email', 'code', 'password'].includes(current)) return;
  busy.value = true;
  failure.value = '';
  resent.value = false;
  try {
    if (current === 'email' || resend) {
      email.value = email.value.trim();
      if (email.value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value)) {
        failure.value = 'badEmail';
        return;
      }
      code.value = '';
      await requestActivationCodeApi(kind, email.value);
      if (closed) return;
      changeStep('code');
      resent.value = resend;
    } else if (current === 'code') {
      if (!/^\d{8}$/.test(code.value)) {
        failure.value = 'badCode';
        return;
      }
      const proof = await verifyActivationCodeApi(kind, email.value, code.value);
      if (closed) return;
      changeStep('password');
      ticket = proof;
      expiry = setTimeout(() => {
        if (!busy.value) {
          changeStep('email');
          failure.value = 'expired';
        }
      }, 10 * 60_000);
    } else if (password.value.length < 10 || password.value.length > 128 ||
      !/[a-zA-Z]/.test(password.value) || !/\d/.test(password.value)) {
      failure.value = 'badPassword';
    } else if (password.value !== confirm.value) {
      failure.value = 'mismatch';
    } else {
      await activate();
    }
  } catch (error) {
    if (closed) return;
    const response = (error as { response?: { status?: number; data?: { error?: { code?: string } } } }).response;
    const reason = response?.data?.error?.code;
    if (reason === 'VERIFICATION_UNAVAILABLE' || response?.status === 503 && current !== 'password') {
      changeStep('unavailable');
    } else if ((current === 'email' || resend) && response?.status === 400 && reason === 'VALIDATION_ERROR') {
      changeStep('email');
      failure.value = 'badEmail';
    } else if (response?.status === 429 || reason === 'RATE_LIMITED') {
      failure.value = 'rate';
    } else if (current === 'password') {
      if (reason === 'VERIFICATION_FAILED' || response?.status === 403) {
        changeStep('email');
        failure.value = 'expired';
      } else if (reason === 'VALIDATION_ERROR') {
        failure.value = 'badPassword';
      } else {
        // A lost completion response does not establish whether activation committed.
        changeStep('uncertain');
      }
    } else if (current === 'code' && !resend) {
      code.value = '';
      failure.value = reason === 'VERIFICATION_FAILED' ? 'failed' : 'verifyError';
    } else {
      failure.value = 'requestError';
    }
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="g-panel__box activation">
    <div class="g-panel__head">
      <h2 ref="heading" tabindex="-1">{{ $t(`${copy}.start`) }}</h2>
      <p v-if="step === 'checking'" role="status">{{ $t('gainos.ownerActivation.checking') }}</p>
      <p v-else-if="step === 'unavailable'" :id="`${prefix}-unavailable`" role="alert">
        {{ $t('gainos.ownerActivation.unavailable') }}
      </p>
      <p v-else-if="step === 'fallback'" :id="`${prefix}-fallback`" role="status">
        {{ $t('gainos.ownerActivation.fallback') }}
      </p>
      <p v-else-if="step === 'uncertain'" role="alert">{{ $t('gainos.ownerActivation.uncertain') }}</p>
      <p v-else-if="step === 'password'" role="status">{{ $t('gainos.ownerActivation.passwordHint') }}</p>
      <p v-else role="status">{{ $t(`${copy}.${step}Hint`, { email }) }}</p>
    </div>

    <button v-if="step === 'unavailable'" type="button" class="g-submit" @click="checkAvailability">
      {{ $t('gainos.register.retry') }}
    </button>
    <form
      v-if="step === 'email' || step === 'code' || step === 'password'"
      novalidate autocomplete="off" :aria-busy="busy"
      @input="failure = ''; resent = false"
      @submit.prevent="submit()"
    >
      <label v-if="step === 'email'" class="g-field">
        <span class="g-field__label">{{ $t('gainos.login.email') }}</span>
        <span class="g-field__wrap">
          <input :id="`${prefix}-email`" v-model="email" type="email" autocomplete="off"
            placeholder="you@company.com" :disabled="busy" required />
        </span>
      </label>
      <template v-else-if="step === 'code'">
        <label class="g-field">
          <span class="g-field__label">{{ $t('gainos.ownerActivation.code') }}</span>
          <span class="g-field__wrap">
            <input :id="`${prefix}-code`" v-model="code" type="text" inputmode="numeric"
              autocomplete="one-time-code" pattern="[0-9]{8}" :disabled="busy" required />
          </span>
        </label>
        <div class="actions">
          <button :id="`${prefix}-resend`" type="button" class="link" :disabled="busy" @click="submit(true)">
            {{ $t('gainos.ownerActivation.resend') }}
          </button>
          <span v-if="resent" role="status">{{ $t('gainos.ownerActivation.resent') }}</span>
        </div>
      </template>
      <template v-else>
        <label class="g-field">
          <span class="g-field__label">{{ $t('gainos.ownerActivation.password') }}</span>
          <span class="g-field__wrap">
            <input :id="`${prefix}-password`" v-model="password" type="password"
              autocomplete="new-password" :disabled="busy" required />
          </span>
        </label>
        <label class="g-field">
          <span class="g-field__label">{{ $t('gainos.ownerActivation.confirm') }}</span>
          <span class="g-field__wrap">
            <input :id="`${prefix}-confirm`" v-model="confirm" type="password"
              autocomplete="new-password" :disabled="busy" required />
          </span>
        </label>
      </template>
      <p v-if="failure" :id="`${prefix}-error`" class="g-failure" role="alert">
        {{ $t(`gainos.ownerActivation.${failure}`) }}
      </p>
      <button :id="`${prefix}-submit`" class="g-submit" type="submit" :disabled="busy">
        {{ busy ? $t('gainos.register.submitting') : $t(`gainos.ownerActivation.${step}Submit`) }}
      </button>
    </form>
    <div class="g-panel__alt">
      <button :id="`${prefix}-back`" type="button" class="link" :disabled="busy" @click="back">
        {{ $t('gainos.ownerActivation.back') }}
      </button>
      <button
        v-if="step === 'code' || step === 'password'"
        :id="`${prefix}-restart`" type="button" class="link" :disabled="busy" @click="changeStep('email')"
      >{{ $t('gainos.ownerActivation.restart') }}</button>
    </div>
  </div>
</template>

<style scoped src="./auth-brand.css"></style>
<style scoped>
.activation { min-width: 0; overflow-wrap: anywhere; }
.activation h2:focus { outline: 0; }
.activation .g-panel__head p { line-height: 1.65; }
.activation .g-submit { letter-spacing: .03em; text-indent: 0; }
.activation .g-field__wrap input { font-size: 16px; }
.activation input[inputmode="numeric"] { font-variant-numeric: tabular-nums; letter-spacing: .26em; }
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 12px;
  align-items: center;
  margin: -12px 0 12px;
  font-size: 13px;
  color: var(--gs-fg-muted);
}
.link {
  min-height: 38px;
  padding: 0;
  font: inherit;
  font-weight: 600;
  color: var(--gs-accent-strong);
  cursor: pointer;
  background: none;
  border: 0;
}
.link:hover { text-decoration: underline; text-underline-offset: 3px; }
.link:disabled { cursor: default; opacity: .65; }
.link:focus-visible { outline: 2px solid var(--gs-accent); outline-offset: 3px; }
</style>
