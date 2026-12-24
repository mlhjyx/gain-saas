<script setup lang="ts">
import type { GainosUserInfo } from '#/api/core/user';

import { computed, onBeforeUnmount, onMounted, ref } from 'vue';

import { useUserStore } from '@vben/stores';

import { AUTH_SESSION_CHANGING_KEY } from '#/api/core/auth';
import AuthTools from '#/components/AuthTools.vue';
import { $t } from '#/locales';
import { COMPANY_WELCOME_PATH } from '#/router/company';
import { useAuthStore } from '#/store';

import CompanyEmployees from './CompanyEmployees.vue';
import CompanyProjects from './CompanyProjects.vue';

const userStore = useUserStore();
const authStore = useAuthStore();
const user = computed(() => userStore.userInfo as GainosUserInfo | null);
const signingOut = ref(false);
const managing = ref(false);
const denied = ref(false);
const allowed = computed(() => user.value?.canManageEmployees === true && !denied.value);

function resetCompany() {
  denied.value = true;
  managing.value = false;
}

// Another tab may have changed the cookie. Never reuse an open roster or draft.
function sessionChanged(event: StorageEvent) {
  if (event.key === AUTH_SESSION_CHANGING_KEY) resetCompany();
}
onMounted(() => window.addEventListener('storage', sessionChanged));
onBeforeUnmount(() => window.removeEventListener('storage', sessionChanged));

async function signOut() {
  if (signingOut.value) return;
  signingOut.value = true;
  resetCompany();
  try {
    await authStore.logout(false);
  } finally {
    signingOut.value = false;
  }
}
</script>

<template>
  <main id="company-welcome" class="welcome">
    <header>
      <img src="/logo-mark.svg" alt="" width="34" height="34" />
      <span>Gain<strong>OS</strong></span>
      <AuthTools />
    </header>
    <aside>
      <h1 id="company-name">{{ user?.workspaceName }}</h1>
      <nav v-if="allowed" aria-labelledby="company-nav">
        <h2 id="company-nav">{{ $t('gainos.employees.management') }}</h2>
        <button type="button" :aria-current="!managing ? 'page' : undefined" @click="managing = false">
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 21h18M5 21V3h10v18m0-13h4v13M9 8h2m-2 4h2m-2 4h2" /></svg>
          {{ $t('gainos.employees.overview') }}
        </button>
        <button id="company-employees" type="button" :aria-current="managing ? 'page' : undefined" @click="managing = true">
          <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="9" cy="8" r="4" /><path d="M2 21v-2a4 4 0 0 1 4-4h6a4 4 0 0 1 4 4v2m1-17a4 4 0 0 1 0 8m2 3a4 4 0 0 1 3 4v2" /></svg>
          {{ $t('gainos.employees.title') }}
        </button>
      </nav>
      <button id="company-logout" type="button" :disabled="signingOut" @click="signOut">
        {{ $t('gainos.companyWelcome.logout') }}
      </button>
    </aside>
    <div class="content">
      <CompanyEmployees
        v-if="allowed && managing"
        :key="user?.workspaceId"
        @denied="resetCompany"
      />
      <section v-else class="overview" aria-labelledby="overview">
        <h2 id="overview">{{ $t('gainos.employees.overview') }}</h2>
        <p v-if="denied" role="alert">{{ $t('gainos.employees.denied') }}</p>
        <template v-else>
          <p class="status">{{ $t('gainos.companyWelcome.active') }}</p>
          <dl>
            <dt>{{ $t('gainos.companyWelcome.role') }}</dt>
            <dd id="company-position">{{ $t(`gainos.companyWelcome.${user?.position ?? 'unknown'}`) }}</dd>
            <dt>{{ $t('gainos.companyWelcome.email') }}</dt>
            <dd id="company-email">{{ user?.username }}</dd>
          </dl>
          <CompanyProjects
            v-if="user?.homePath === COMPANY_WELCOME_PATH && user.position && user.position !== 'member'"
            :key="`${user.workspaceId}/${user.userId}/${user.position}`"
            :position="user.position"
          />
          <p v-else>{{ $t('gainos.companyWelcome.pending') }}</p>
        </template>
      </section>
    </div>
  </main>
</template>

<style scoped>
.welcome {
  display: grid;
  grid-template: auto 1fr / clamp(220px, 20vw, 280px) minmax(0, 1fr);
  min-height: 100vh;
  background: var(--gs-bg);
  color: var(--gs-fg);
  overflow-wrap: anywhere;
}
header, aside, .overview { background: var(--gs-surface); }
header {
  display: flex;
  grid-column: 1 / -1;
  gap: 10px;
  align-items: center;
  padding: 14px 24px;
  border-bottom: 1px solid var(--gs-border);
  font-size: 24px;
  font-weight: 700;
}
header :deep(.auth-tools) { position: static; margin-left: auto; z-index: auto; }
strong { color: var(--gs-accent-fg); }
aside { display: flex; flex-direction: column; gap: 28px; padding: 28px 16px; border-right: 1px solid var(--gs-border); }
h1 { margin: 0 10px; font-size: 18px; font-weight: 650; }
nav h2 { margin: 0 10px 8px; color: var(--gs-fg-muted); font-size: 13px; }
button {
  display: flex;
  gap: 10px;
  align-items: center;
  width: 100%;
  min-height: 44px;
  padding: 8px 10px;
  font-size: 14px;
  font-weight: 550;
  color: var(--gs-fg-2);
  cursor: pointer;
  background: transparent;
  border: 0;
  border-radius: 8px;
  text-align: left;
}
svg { flex: none; width: 18px; fill: none; stroke: currentColor; stroke-width: 1.7; stroke-linecap: round; }
button:hover { background: var(--gs-surface-2); }
button[aria-current] { background: var(--gs-accent-soft); color: var(--gs-accent-fg); }
button:focus-visible { outline: 2px solid var(--gs-accent-fg); }
#company-logout { justify-content: center; margin-top: auto; border: 1px solid var(--gs-border-strong); }
.content { padding: clamp(20px, 3vw, 48px); }
.overview { max-width: 720px; padding: clamp(20px, 3vw, 36px); border: 1px solid var(--gs-border); border-radius: 14px; }
section h2 { margin: 0 0 18px; font-size: 24px; font-weight: 650; }
p { margin: 0; color: var(--gs-fg-muted); line-height: 1.65; }
.status { display: inline-flex; gap: 8px; align-items: center; font-weight: 600; color: var(--gs-success-fg); }
.status::before { content: ''; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
dl { display: grid; grid-template-columns: 110px 1fr; gap: 12px 18px; padding: 22px 0; margin: 20px 0; border-block: 1px solid var(--gs-border); }
dt { color: var(--gs-fg-muted); }
dd { margin: 0; font-weight: 500; }
@media (max-width: 800px) {
  .welcome { display: block; }
  header, aside, .content { padding: 14px 16px; }
  aside { display: grid; gap: 12px; grid-template-columns: 1fr auto; align-items: center; border: 0; border-bottom: 1px solid var(--gs-border); }
  h1 { margin: 0; font-size: 16px; }
  #company-logout { grid-area: 1 / 2; margin: 0; }
  nav { grid-column: 1 / -1; display: grid; grid-template-columns: auto 1fr; gap: 6px; }
  nav h2 { grid-column: 1 / -1; margin: 0; }
  nav button { padding: 6px; gap: 6px; }
}
@media (max-width: 480px) {
  dl { grid-template-columns: 1fr; gap: 6px; }
  dd + dt { margin-top: 8px; }
  nav svg { display: none; }
}
</style>
