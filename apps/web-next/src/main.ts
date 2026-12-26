import '@fontsource-variable/plus-jakarta-sans';
import '@fontsource-variable/inter';
import '@fontsource-variable/jetbrains-mono';
import './styles/main.css';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import { createPinia } from 'pinia';
import { createApp } from 'vue';
import App from './App.vue';
import { i18n, loadLocaleMessages } from './i18n';
import { initGainosRuntime } from './realtime/runtime-wiring';
import { router } from './router';
import { useRealtimeStore } from './stores/realtime';
import { useSessionStore } from './stores/session';
import { useUiPrefsStore } from './stores/uiPrefs';

async function bootstrap() {
  const app = createApp(App);
  const pinia = createPinia();
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: 1,
        refetchOnWindowFocus: false,
      },
    },
  });

  app.use(pinia);
  app.use(router);
  app.use(i18n);
  app.use(VueQueryPlugin, { queryClient });

  const sessionStore = useSessionStore(pinia);
  const uiPrefsStore = useUiPrefsStore(pinia);
  const realtimeStore = useRealtimeStore(pinia);

  initGainosRuntime({
    router,
    queryClient,
    sessionStore,
    uiPrefsStore,
    realtimeStore,
  });

  await loadLocaleMessages(uiPrefsStore.locale);
  await router.isReady();

  app.mount('#app');
}

void bootstrap();
