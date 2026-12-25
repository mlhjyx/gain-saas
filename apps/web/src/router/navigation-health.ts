import type { Router } from 'vue-router';

import { h } from 'vue';

import { Button } from 'ant-design-vue';

import { feedback } from '#/feedback';
import { $t } from '#/locales';

const storageKey = 'gainos.navigation-health';
type Incident = 'asset' | 'long-task' | 'navigation' | 'slow-navigation';

// Keep diagnostics in this tab across reloads. Never store a URL, query, error
// message, account identifier or content from the editor.
export function recordIncident(kind: Incident, route: unknown, duration?: number) {
  const entry = {
    at: Date.now(),
    build: __APP_COMMIT__,
    duration: duration === undefined ? undefined : Math.round(duration),
    kind,
    route: typeof route === 'string' ? route : 'unknown',
  };
  try {
    const recent = JSON.parse(sessionStorage.getItem(storageKey) ?? '[]');
    const history = Array.isArray(recent) ? recent.slice(-19) : [];
    sessionStorage.setItem(storageKey, JSON.stringify([...history, entry]));
  } catch {
    // Private browsing or exhausted storage must never break navigation.
  }
  console.warn('[GainOS navigation]', entry);
}

export function observeLongTasks(router: Router) {
  if (!window.PerformanceObserver?.supportedEntryTypes?.includes('longtask')) return;
  const observer = new PerformanceObserver((list) => {
    for (const task of list.getEntries()) {
      if (task.duration >= 500) {
        recordIncident('long-task', router.currentRoute.value.name, task.duration);
      }
    }
  });
  observer.observe({ type: 'longtask' });
  if (import.meta.hot) import.meta.hot.dispose(() => observer.disconnect());
}

export function showNavigationFailure(kind: Exclude<Incident, 'long-task'>) {
  feedback.notification.warning({
    key: 'navigation-failed',
    message: $t('gainos.navigation.' + kind),
    description: $t('gainos.navigation.saveFirst'),
    duration: kind === 'slow-navigation' ? 6 : 0,
    btn: () => h(Button, {
      onClick: () => feedback.confirm({
        title: $t('gainos.navigation.confirm'),
        content: $t('gainos.navigation.loss'),
        okText: $t('gainos.navigation.reload'),
        cancelText: $t('gainos.navigation.stay'),
        onOk: () => window.location.reload(),
      }),
    }, () => $t('gainos.navigation.reload')),
  });
}
