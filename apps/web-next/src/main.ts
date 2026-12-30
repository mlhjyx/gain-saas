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

const CHUNK_RELOAD_KEY = 'gainos:web-next:chunk-reload-at';
const CHUNK_RELOAD_COOLDOWN_MS = 15_000;

function recoverStaleChunk(): boolean {
  try {
    const last = Number(sessionStorage.getItem(CHUNK_RELOAD_KEY) ?? '0');
    const now = Date.now();
    if (Number.isFinite(last) && now - last < CHUNK_RELOAD_COOLDOWN_MS) return false;
    sessionStorage.setItem(CHUNK_RELOAD_KEY, String(now));
  } catch {
    // Private browsing or disabled storage: skip automatic reload to avoid loops.
    return false;
  }
  window.location.reload();
  return true;
}

window.addEventListener('vite:preloadError', (event) => {
  if (recoverStaleChunk()) event.preventDefault();
});

router.onError((error) => {
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(message)) {
    recoverStaleChunk();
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
