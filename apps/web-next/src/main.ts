import '@fontsource-variable/plus-jakarta-sans';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles/main.css';
import { createPinia } from 'pinia';
import { createApp } from 'vue';
import App from './App.vue';
import { i18n, loadLocaleMessages } from './i18n';
import { router } from './router';
import { useSessionStore } from './stores/session';
import { useUiPrefsStore } from './stores/uiPrefs';

const CHUNK_RELOAD_LATCH_KEY = 'gainos:web-next:chunk-reload-attempted';
const CHUNK_BANNER_ID = 'gs-chunk-recovery-banner';

function currentRouteKey(): string {
  return `${window.location.pathname}${window.location.search}`;
}

function showManualReloadBanner(): void {
  if (document.getElementById(CHUNK_BANNER_ID)) return;
  const bar = document.createElement('div');
  bar.id = CHUNK_BANNER_ID;
  bar.setAttribute('role', 'alert');
  bar.style.cssText =
    'position:fixed;inset-block-start:12px;inset-inline-start:50%;transform:translateX(-50%);z-index:9999;' +
    'display:flex;align-items:center;gap:12px;padding:10px 14px;border-radius:10px;' +
    'background:var(--gs-ink-primary,#18181b);color:var(--gs-bg-surface,#fff);font-size:13px;box-shadow:0 8px 24px rgb(0 0 0 / 0.18);';
  const isEn = String(i18n.global.locale.value ?? document.documentElement.lang ?? '').toLowerCase().startsWith('en');
  const text = document.createElement('span');
  text.textContent = isEn
    ? 'App assets updated or interrupted. Click to reload.'
    : '页面资源已更新或加载中断，请点击手动刷新恢复';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.textContent = isEn ? 'Reload' : '手动刷新';
  btn.style.cssText =
    'padding:4px 10px;border-radius:6px;border:none;background:var(--gs-brand-primary,#2563eb);color:#fff;font-size:12px;font-weight:600;cursor:pointer;';
  btn.addEventListener('click', () => {
    try { sessionStorage.removeItem(CHUNK_RELOAD_LATCH_KEY); } catch { /* ignore */ }
    window.location.reload();
  });
  bar.append(text, btn);
  document.body?.appendChild(bar);
}

function recoverStaleChunk(): boolean {
  const key = currentRouteKey();
  try {
    // Latch strictly once per failure cycle (no time-based reset) so persistent
    // slow failures never form an infinite reload loop.
    if (sessionStorage.getItem(CHUNK_RELOAD_LATCH_KEY) === key) {
      showManualReloadBanner();
      return false;
    }
    sessionStorage.setItem(CHUNK_RELOAD_LATCH_KEY, key);
  } catch {
    // Private browsing or disabled storage: show manual recovery, never auto-reload.
    showManualReloadBanner();
    return false;
  }
  window.location.reload();
  return true;
}

window.addEventListener('vite:preloadError', (event) => {
  event.preventDefault();
  recoverStaleChunk();
});

router.onError((error) => {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(message)) {
    recoverStaleChunk();
  }
});

// Clear the one-shot reload latch only after a distinct healthy route transition succeeds.
router.afterEach((to, from, failure) => {
  if (!failure && from.matched.length > 0 && to.fullPath !== from.fullPath) {
    try { sessionStorage.removeItem(CHUNK_RELOAD_LATCH_KEY); } catch { /* ignore */ }
    document.getElementById(CHUNK_BANNER_ID)?.remove();
  }
});

async function bootstrap() {
  const app = createApp(App);
  const pinia = createPinia();
  app.use(pinia);
  app.use(i18n);
  const uiPrefsStore = useUiPrefsStore(pinia);
  const ops = /^\/ops(?:\/|$)/i.test(window.location.pathname);
  if (!ops) {
    const [{ QueryClient, VueQueryPlugin }, { initGainosRuntime }, { useRealtimeStore }] = await Promise.all([
      import('@tanstack/vue-query'),
      import('./realtime/runtime-wiring'),
      import('./stores/realtime'),
    ]);
    const sessionStore = useSessionStore(pinia);
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false } },
    });
    app.use(VueQueryPlugin, { queryClient });
    initGainosRuntime({ router, queryClient, sessionStore, uiPrefsStore, realtimeStore: useRealtimeStore(pinia) });
  }
  app.use(router);

  await loadLocaleMessages(uiPrefsStore.locale);
  await router.isReady();

  app.mount('#app');
}

void bootstrap();
