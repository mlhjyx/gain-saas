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
