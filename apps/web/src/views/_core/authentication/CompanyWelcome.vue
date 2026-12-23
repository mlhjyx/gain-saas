<script setup lang="ts">
import { computed, ref } from 'vue';

import { useUserStore } from '@vben/stores';

import AuthTools from '#/components/AuthTools.vue';
import { $t } from '#/locales';
import { useAuthStore } from '#/store';

const userStore = useUserStore();
const authStore = useAuthStore();
const company = computed(() => userStore.userInfo?.workspaceName);
const signingOut = ref(false);

async function signOut() {
  if (signingOut.value) return;
  signingOut.value = true;
  try {
    await authStore.logout(false);
  } finally {
    signingOut.value = false;
  }
}
</script>

<template>
  <main id="company-welcome" class="welcome">
    <AuthTools />
    <header>
      <img src="/logo-mark.svg" alt="" width="36" height="36" />
      <span>Gain<strong>OS</strong></span>
    </header>
    <section aria-labelledby="company-name">
      <p class="status">{{ $t('gainos.companyWelcome.active') }}</p>
      <h1 id="company-name">{{ company }}</h1>
      <dl>
        <div>
          <dt>{{ $t('gainos.companyWelcome.role') }}</dt>
          <dd>{{ $t('gainos.companyWelcome.owner') }}</dd>
        </div>
        <div>
          <dt>{{ $t('gainos.companyWelcome.email') }}</dt>
          <dd id="company-email">{{ userStore.userInfo?.username }}</dd>
        </div>
      </dl>
      <p class="notice">{{ $t('gainos.companyWelcome.pending') }}</p>
      <button id="company-logout" type="button" :disabled="signingOut" @click="signOut">
        {{ $t('gainos.companyWelcome.logout') }}
      </button>
    </section>
  </main>
</template>

<style scoped>
.welcome {
  min-height: 100vh;
  padding: 18px clamp(20px, 4vw, 60px) 42px;
  background: var(--gs-bg);
  color: var(--gs-fg);
  overflow-wrap: anywhere;
}
header { display: flex; gap: 10px; align-items: center; font-size: 24px; font-weight: 700; }
strong { color: var(--gs-accent-strong); }
section {
  max-width: 560px;
  margin: clamp(40px, 14vh, 150px) auto 0;
  padding: clamp(22px, 4vw, 40px);
  background: var(--gs-surface);
  border: 1px solid var(--gs-border);
  border-radius: 16px;
}
.status {
  display: inline-flex;
  gap: 8px;
  align-items: center;
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: var(--gs-success-fg);
}
.status::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
h1 { margin: 14px 0 24px; font-size: clamp(22px, 4vw, 30px); line-height: 1.3; }
dl { display: grid; gap: 12px; padding: 22px 0; margin: 0; border-block: 1px solid var(--gs-border); }
dl div { display: grid; grid-template-columns: 110px 1fr; gap: 4px 18px; }
dt, .notice { color: var(--gs-fg-muted); }
dd { margin: 0; font-weight: 500; }
.notice { margin: 22px 0; line-height: 1.65; }
button {
  min-height: 42px;
  padding: 0 18px;
  color: var(--gs-fg);
  font-weight: 500;
  cursor: pointer;
  background: var(--gs-surface);
  border: 1px solid var(--gs-border-strong);
  border-radius: 10px;
}
button:hover, button:focus-visible { color: var(--gs-accent-strong); border-color: currentColor; }
@media (max-width: 480px) {
  dl div { grid-template-columns: 1fr; }
  button { width: 100%; }
}
</style>
