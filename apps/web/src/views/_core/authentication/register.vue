<script lang="ts" setup>
import type { RegistrationProgress } from '#/api/core/auth';

import { computed, reactive, ref, watch } from 'vue';
import { useRoute } from 'vue-router';

import { preferences } from '@vben/preferences';

import {
  registerApi,
  registrationProgressApi,
  registrationSupplementApi,
  requestRegistrationCodeApi,
} from '#/api/core/auth';
import { gainosApi } from '#/api/gainos';
import AuthTools from '#/components/AuthTools.vue';
import { $t } from '#/locales';
import { newAttemptId } from '#/utils/attempt-id';
import { copyText } from '#/utils/clipboard';

defineOptions({ name: 'Register' });

const isEnglish = computed(() => preferences.app.locale === 'en-US');
const route = useRoute();
const retiredInvite = computed(() => 'invite' in route.query);
const modes = ['apply', 'progress', 'supplement'] as const;
type Mode = (typeof modes)[number];
const mode = ref<Mode>('apply');
const policy = ref<Awaited<ReturnType<typeof gainosApi.registrationPolicy>>>();
const loading = ref(false);
const busy = ref(false);
const failure = ref('');
const application = reactive({
  companyName: '',
  email: '',
  region: '',
  registrationNumber: '',
  inviteCode: '',
});
const receipt = ref('');
const copyHint = ref('');
const contact = reactive({ reference: '', email: '' });
const codeRequested = ref(false);
const code = ref('');
const supplement = ref('');
const progress = ref<RegistrationProgress>();
const applicationClosed = ref(false);
const closed = computed(() => mode.value === 'supplement' && applicationClosed.value);

async function loadPolicy() {
  if (retiredInvite.value || loading.value || policy.value) return;
  loading.value = true;
  try {
    const result = await gainosApi.registrationPolicy();
    if (typeof result?.inviteCodeRequired === 'boolean' && typeof result.verificationAvailable === 'boolean') {
      policy.value = result;
    }
  } catch {
    // 保留重试入口，未知策略下不猜测内测码是否必填。
  } finally {
    loading.value = false;
  }
}
watch(retiredInvite, loadPolicy, { immediate: true });

function resetVerification() {
  codeRequested.value = false;
  code.value = '';
  failure.value = '';
  progress.value = undefined;
}
watch(mode, resetVerification, { flush: 'sync' });
watch(contact, () => {
  resetVerification();
  applicationClosed.value = false;
  supplement.value = '';
}, { flush: 'sync' });

// 仅在当前页面保留重试标识。补件重新取码不改变操作号，已确认成功后才开始下一次补件。
const attempts = new Map<string, string>();
function requestIdFor(details: object) {
  const key = JSON.stringify(details);
  const id = attempts.get(key) ?? newAttemptId();
  attempts.set(key, id);
  return id;
}

async function apply() {
  const details = {
    companyName: application.companyName.trim(),
    email: application.email.trim(),
    region: application.region.trim() || undefined,
    registrationNumber: application.registrationNumber.trim() || undefined,
    inviteCode: policy.value?.inviteCodeRequired ? application.inviteCode.trim() : undefined,
  };
  if (!details.companyName || (policy.value?.inviteCodeRequired && !details.inviteCode)) {
    failure.value = 'errRequired';
    return;
  }
  const result = await registerApi({ ...details, requestId: requestIdFor(details) });
  receipt.value = result.reference;
  contact.reference = result.reference;
  contact.email = details.email;
  application.inviteCode = '';
  attempts.delete(JSON.stringify(details));
}

async function verify(purpose: 'progress' | 'supplement', resend: boolean) {
  const details = { reference: contact.reference.trim().toLowerCase(), email: contact.email.trim() };
  if (resend || !codeRequested.value) {
    code.value = '';
    await requestRegistrationCodeApi({ ...details, purpose });
    codeRequested.value = true;
    return;
  }
  const proof = { ...details, code: code.value };
  if (purpose === 'progress') {
    progress.value = await registrationProgressApi(proof);
  } else {
    const text = supplement.value.trim();
    if (!text) {
      failure.value = 'errText';
      return;
    }
    const payload = { ...details, text };
    progress.value = await registrationSupplementApi({ ...proof, text, requestId: requestIdFor(payload) });
    attempts.delete(JSON.stringify(payload));
    supplement.value = '';
  }
  applicationClosed.value = progress.value.status === 'closed';
  codeRequested.value = false;
  code.value = '';
}

async function onSubmit(resend = false) {
  if (retiredInvite.value || !policy.value || busy.value || closed.value) return;
  busy.value = true;
  failure.value = '';
  progress.value = undefined;
  try {
    if (mode.value === 'apply') {
      if (!receipt.value) await apply();
    } else if (policy.value.verificationAvailable) {
      await verify(mode.value, resend);
    }
  } catch (error) {
    const response = (error as { response?: { status?: number; data?: { error?: { code?: string } } } }).response;
    const errorCode = response?.data?.error?.code;
    if (errorCode === 'APPLICATION_CLOSED' && mode.value === 'supplement') {
      resetVerification();
      applicationClosed.value = true;
    } else if (errorCode === 'VERIFICATION_UNAVAILABLE') failure.value = 'unavailable';
    else if (response?.status === 429) failure.value = 'errRate';
    else if (errorCode === 'INVITE_CODE_INVALID') failure.value = 'errInvite';
    else if (mode.value === 'apply') failure.value = 'errApply';
    else if (resend || !codeRequested.value) failure.value = 'errCodeRequest';
    else failure.value = mode.value === 'progress' ? 'errProgress' : 'errSupplement';
  } finally {
    busy.value = false;
  }
}

async function copyReceipt() {
  try {
    await copyText(receipt.value);
    copyHint.value = 'copied';
  } catch {
    copyHint.value = 'copyManually';
  }
}
</script>

<template>
  <div class="g-login" :class="{ 'is-en': isEnglish }">
    <AuthTools />

    <!-- 品牌面板(与登录同构,信息密度更低) -->
    <section class="g-brand" aria-hidden="true">
      <div class="g-brand__glow g-brand__glow--a"></div>
      <div class="g-brand__glow g-brand__glow--b"></div>
      <svg class="g-brand__net" viewBox="0 0 640 640" fill="none" preserveAspectRatio="xMidYMid slice">
        <g class="g-brand__layer g-brand__layer--slow">
          <path d="M100 460 L220 340 L340 400 L460 240 L580 280" stroke="rgba(51,92,255,.18)" stroke-width="1" />
          <circle cx="220" cy="340" r="3" fill="#335CFF" /><circle cx="340" cy="400" r="2.4" fill="#3559E9" opacity=".8" />
          <circle cx="460" cy="240" r="3.6" fill="#335CFF" /><circle cx="580" cy="280" r="2" fill="#335CFF" opacity=".6" />
        </g>
      </svg>
      <header class="g-brand__mark">
        <img class="g-brand__mark-img" src="/logo-mark.svg" alt="" width="44" height="44" />
        <div class="g-brand__mark-text">
          <span class="g-brand__word">Gain<em>OS</em></span>
          <span class="g-brand__sub">{{ $t('gainos.brand.tagline') }}</span>
        </div>
      </header>
      <div v-if="!retiredInvite" class="g-brand__hero">
        <h1 class="g-brand__title">
          <span class="g-brand__line">{{ $t('gainos.brand.registerLine1') }}</span>
          <span class="g-brand__line">
            {{ $t('gainos.brand.registerLine2Before') }}<em>{{ $t('gainos.brand.registerLine2Em') }}</em>{{ $t('gainos.brand.registerLine2After') }}
          </span>
        </h1>
        <p class="g-brand__desc">{{ $t('gainos.brand.registerDesc') }}</p>
      </div>
      <footer v-if="!retiredInvite" class="g-brand__steps">
        <div class="g-brand__step"><span class="g-brand__num">01</span><div><strong>{{ $t('gainos.brand.regStep1Title') }}</strong><small>{{ $t('gainos.brand.regStep1Desc') }}</small></div></div>
        <div class="g-brand__step"><span class="g-brand__num">02</span><div><strong>{{ $t('gainos.brand.regStep2Title') }}</strong><small>{{ $t('gainos.brand.regStep2Desc') }}</small></div></div>
        <div class="g-brand__step"><span class="g-brand__num">03</span><div><strong>{{ $t('gainos.brand.regStep3Title') }}</strong><small>{{ $t('gainos.brand.regStep3Desc') }}</small></div></div>
      </footer>
    </section>

    <section class="g-panel">
      <div class="g-panel__box">
        <div v-if="retiredInvite" class="g-panel__head" role="status">
          <h2>{{ $t('gainos.register.inviteTitle') }}</h2>
          <p>{{ $t('gainos.register.inviteSubtitle') }}</p>
        </div>

        <template v-else>
          <div class="g-panel__head">
            <h2>{{ $t('gainos.register.title') }}</h2>
            <p>{{ $t('gainos.register.subtitle') }}</p>
          </div>

          <p v-if="loading" role="status">{{ $t('gainos.register.loading') }}</p>
          <div v-else-if="!policy" role="alert">
            <p class="g-failure">{{ $t('gainos.register.policyFailed') }}</p>
            <button class="g-submit" type="button" @click="loadPolicy">{{ $t('gainos.register.retry') }}</button>
          </div>

          <template v-else>
            <div v-if="policy.verificationAvailable" class="g-modes">
              <button
                v-for="item in modes"
                :key="item"
                type="button"
                :disabled="busy"
                :aria-pressed="mode === item"
                @click="mode = item"
              >
                {{ $t(item === 'apply' && receipt ? 'gainos.register.receipt' : 'gainos.register.' + item) }}
              </button>
            </div>
            <p v-else class="g-notice" role="status">{{ $t('gainos.register.unavailable') }}</p>

            <div v-if="mode === 'apply' && receipt" class="g-result" role="status">
              <strong>{{ $t('gainos.register.received') }}</strong>
              <p>{{ $t('gainos.register.keepReceipt') }}</p>
              <span class="g-field__label">{{ $t('gainos.register.reference') }}</span>
              <code>{{ receipt }}</code>
              <button type="button" class="g-field__forgot" @click="copyReceipt">{{ $t('gainos.register.copy') }}</button>
              <p v-if="copyHint" class="g-field__hint">{{ $t('gainos.register.' + copyHint) }}</p>
            </div>

            <form v-else @submit.prevent="onSubmit()">
              <fieldset :disabled="busy">
                <template v-if="mode === 'apply'">
                  <label class="g-field">
                    <span class="g-field__label">{{ $t('gainos.register.company') }}</span>
                    <span class="g-field__wrap">
                      <input v-model="application.companyName" required maxlength="128" autocomplete="organization" :placeholder="$t('gainos.register.companyPlaceholder')" />
                    </span>
                  </label>
                  <label class="g-field">
                    <span class="g-field__label">{{ $t('gainos.register.email') }}</span>
                    <span class="g-field__wrap">
                      <input v-model="application.email" type="email" required autocomplete="email" placeholder="you@company.com" />
                    </span>
                  </label>
                  <label class="g-field">
                    <span class="g-field__label">{{ $t('gainos.register.region') }}</span>
                    <span class="g-field__wrap">
                      <input v-model="application.region" maxlength="64" autocomplete="country-name" />
                    </span>
                  </label>
                  <label class="g-field">
                    <span class="g-field__label">{{ $t('gainos.register.registrationNumber') }}</span>
                    <span class="g-field__wrap">
                      <input v-model="application.registrationNumber" maxlength="100" autocomplete="off" />
                    </span>
                  </label>
                  <label v-if="policy.inviteCodeRequired" class="g-field">
                    <span class="g-field__label">{{ $t('gainos.register.inviteCode') }}</span>
                    <span class="g-field__wrap">
                      <input v-model="application.inviteCode" required autocomplete="off" />
                    </span>
                  </label>
                </template>

                <template v-else>
                  <p class="g-notice">{{ $t('gainos.register.verifyHint') }}</p>
                  <label class="g-field">
                    <span class="g-field__label">{{ $t('gainos.register.reference') }}</span>
                    <span class="g-field__wrap">
                      <input v-model.trim="contact.reference" required autocomplete="off" pattern="[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}" :title="$t('gainos.register.referenceHint')" />
                    </span>
                  </label>
                  <label class="g-field">
                    <span class="g-field__label">{{ $t('gainos.register.originalEmail') }}</span>
                    <span class="g-field__wrap">
                      <input v-model="contact.email" type="email" required autocomplete="email" placeholder="you@company.com" />
                    </span>
                  </label>
                  <div v-if="progress" class="g-result" role="status">
                    <strong v-if="mode === 'supplement'">{{ $t('gainos.register.supplementReceived') }}</strong>
                    <dl>
                      <dt>{{ $t('gainos.register.status') }}</dt>
                      <dd>{{ $t('gainos.register.states.' + progress.status) }}</dd>
                      <template v-if="progress.status === 'needs_info' && progress.supplementPrompt">
                        <dt>{{ $t('gainos.register.supplementPrompt') }}</dt>
                        <dd class="g-result__prompt">{{ progress.supplementPrompt }}</dd>
                      </template>
                      <dt>{{ $t('gainos.register.submittedAt') }}</dt>
                      <dd>{{ new Date(progress.submittedAt).toLocaleString(preferences.app.locale) }}</dd>
                      <dt>{{ $t('gainos.register.supplementCount') }}</dt>
                      <dd>{{ progress.supplementCount }}</dd>
                    </dl>
                  </div>
                  <template v-if="codeRequested">
                    <p class="g-notice" role="status">{{ $t('gainos.register.codeRequested') }}</p>
                    <div class="g-field">
                      <label for="registration-code" class="g-field__label">{{ $t('gainos.register.code') }}</label>
                      <span class="g-field__wrap">
                        <input id="registration-code" v-model="code" required inputmode="numeric" pattern="[0-9]{8}" maxlength="8" autocomplete="one-time-code" />
                      </span>
                      <button type="button" class="g-field__forgot" @click="onSubmit(true)">{{ $t('gainos.register.resend') }}</button>
                    </div>
                    <label v-if="mode === 'supplement'" class="g-field">
                      <span class="g-field__label">{{ $t('gainos.register.text') }}</span>
                      <span class="g-field__wrap">
                        <textarea v-model="supplement" required rows="4" maxlength="2000" autocomplete="off"></textarea>
                      </span>
                    </label>
                  </template>
                </template>

                <p v-if="failure" role="alert" class="g-failure">{{ $t('gainos.register.' + failure) }}</p>
                <p v-if="closed" role="status" class="g-notice">{{ $t('gainos.register.closed') }}</p>
                <button v-else class="g-submit" type="submit">
                  <span v-if="busy" class="g-submit__spin" :aria-label="$t('gainos.register.submitting')"></span>
                  <template v-else-if="mode === 'apply'">{{ $t('gainos.register.submit') }}</template>
                  <template v-else-if="!codeRequested">{{ $t('gainos.register.requestCode') }}</template>
                  <template v-else>{{ $t(mode === 'progress' ? 'gainos.register.check' : 'gainos.register.sendSupplement') }}</template>
                </button>
              </fieldset>
            </form>
          </template>
        </template>

        <div class="g-panel__alt">
          <span>{{ $t('gainos.register.haveAccount') }}</span>
          <RouterLink to="/auth/login">{{ $t('gainos.register.goLogin') }}</RouterLink>
        </div>
      </div>
    </section>
  </div>
</template>

<style scoped src="./auth-brand.css"></style>
<style scoped>
@media (min-width: 921px) {
  .g-panel { padding-top: 80px; }
}
.g-panel, fieldset { min-width: 0; }
fieldset { padding: 0; margin: 0; border: none; }
.g-panel__head p { margin-bottom: 20px; line-height: 1.6; }
.g-modes { display: flex; gap: 4px; padding: 4px; margin-bottom: 20px; border-radius: 12px; background: var(--gs-bg); border: 1px solid var(--gs-border); }
.g-modes button { flex: 1; padding: 9px 4px; border-radius: 9px; color: var(--gs-fg-muted); font-size: 13px; cursor: pointer; }
.g-modes button[aria-pressed="true"] { color: var(--gs-accent-strong); background: var(--gs-surface); font-weight: 600; box-shadow: 0 1px 4px rgb(0 0 0 / 9%); }
.g-notice, .g-result { margin-bottom: 18px; font-size: 13px; color: var(--gs-fg-muted); line-height: 1.65; }
.g-result { border: 1px solid var(--gs-border); border-radius: 12px; padding: 16px; background: var(--gs-surface); }
.g-result strong { color: var(--gs-fg); font-size: 15px; }
.g-result p { margin: 8px 0 16px; }
.g-result code { color: var(--gs-fg); display: block; user-select: all; overflow-wrap: anywhere; }
.g-result dl { display: grid; grid-template-columns: auto 1fr; gap: 8px; margin: 0; }
.g-result__prompt { overflow-wrap: anywhere; }
.g-result dd { color: var(--gs-fg); text-align: right; margin: 0; }
.g-field__wrap textarea { width: 100%; resize: vertical; padding: 13px 14px; font-size: 15px; color: var(--gs-fg); background: transparent; border: none; outline: none; }
</style>
