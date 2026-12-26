import { defineStore } from 'pinia';
import { ref } from 'vue';

export type SupportedLocale = 'zh-CN' | 'en-US';
export type ThemeMode = 'light' | 'dark';

const STORAGE_KEY = 'gainos:ui-prefs:v1';

interface PersistedPrefs {
  locale: SupportedLocale;
  theme: ThemeMode;
  sidebarCollapsed: boolean;
}

function readInitialPrefs(): PersistedPrefs {
  if (typeof window === 'undefined') {
    return { locale: 'zh-CN', theme: 'light', sidebarCollapsed: false };
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return { locale: 'zh-CN', theme: 'light', sidebarCollapsed: false };
    const parsed = JSON.parse(raw) as Partial<PersistedPrefs>;
    return {
      locale: parsed.locale === 'en-US' ? 'en-US' : 'zh-CN',
      theme: parsed.theme === 'dark' ? 'dark' : 'light',
      sidebarCollapsed: Boolean(parsed.sidebarCollapsed),
    };
  } catch {
    return { locale: 'zh-CN', theme: 'light', sidebarCollapsed: false };
  }
}

export const useUiPrefsStore = defineStore('uiPrefs', () => {
  const initial = readInitialPrefs();
  const locale = ref<SupportedLocale>(initial.locale);
  const theme = ref<ThemeMode>(initial.theme);
  const sidebarCollapsed = ref<boolean>(initial.sidebarCollapsed);

  function persist() {
    if (typeof window === 'undefined') return;
    try {
      const payload: PersistedPrefs = {
        locale: locale.value,
        theme: theme.value,
        sidebarCollapsed: sidebarCollapsed.value,
      };
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // 隐私模式禁用存储时静默降级为内存态
    }
  }

  function applyThemeClass(next: ThemeMode) {
    if (typeof document === 'undefined') return;
    document.documentElement.classList.toggle('dark', next === 'dark');
    document.documentElement.dataset.theme = next;
  }

  function setLocale(next: SupportedLocale, broadcast = true) {
    locale.value = next;
    if (typeof document !== 'undefined') {
      document.documentElement.lang = next;
    }
    persist();
    if (broadcast) {
      void import('@/realtime/auth-sync').then(({ authSync }) => authSync.broadcast({ type: 'PREFERENCES_CHANGED', locale: next }));
    }
  }

  function setTheme(next: ThemeMode, broadcast = true) {
    theme.value = next;
    applyThemeClass(next);
    persist();
    if (broadcast) {
      void import('@/realtime/auth-sync').then(({ authSync }) => authSync.broadcast({ type: 'PREFERENCES_CHANGED', theme: next }));
    }
  }

  function toggleSidebar() {
    sidebarCollapsed.value = !sidebarCollapsed.value;
    persist();
  }

  applyThemeClass(theme.value);

  return {
    locale,
    theme,
    sidebarCollapsed,
    setLocale,
    setTheme,
    toggleSidebar,
  };
});
