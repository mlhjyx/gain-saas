import { createI18n } from 'vue-i18n';
import type { SupportedLocale } from '@/stores/uiPrefs';

export const i18n = createI18n({
  legacy: false,
  locale: 'zh-CN',
  fallbackLocale: 'zh-CN',
  messages: {},
});

const loadedCoreLocales = new Set<SupportedLocale>();
const loadedWorkbenchLocales = new Set<SupportedLocale>();
let workbenchActive = false;

type LocaleModuleLoader = () => Promise<Record<string, unknown>>;

const coreLocaleLoaders: Record<SupportedLocale, LocaleModuleLoader> = {
  'zh-CN': async () => (await import('./locales/zh-CN')).default,
  'en-US': async () => (await import('./locales/en-US')).default,
};

const workbenchLocaleLoaders: Record<SupportedLocale, LocaleModuleLoader> = {
  'zh-CN': async () => (await import('./modules/workbench-zh')).workbenchZh,
  'en-US': async () => (await import('./modules/workbench-en')).workbenchEn,
};

/**
 * G5 硬红线：按激活语种异步 import() 懒加载，严禁首屏同步打入第二语种。
 * 核心字典（公开/受限/导航/守卫/通用/运维）与主工作台字典按壳按需分块加载，单 chunk 均严守 ≤15KB gzip。
 */
export async function loadLocaleMessages(locale: SupportedLocale): Promise<void> {
  if (!loadedCoreLocales.has(locale)) {
    const coreMessages = await coreLocaleLoaders[locale]();
    i18n.global.mergeLocaleMessage(locale, coreMessages);
    loadedCoreLocales.add(locale);
  }
  if (workbenchActive && !loadedWorkbenchLocales.has(locale)) {
    const wbMessages = await workbenchLocaleLoaders[locale]();
    i18n.global.mergeLocaleMessage(locale, wbMessages);
    loadedWorkbenchLocales.add(locale);
  }
  i18n.global.locale.value = locale;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

/**
 * 进入壳 ② 主工作台前按当前激活语种按需合并工作台业务字典；
 * 壳 ①（公开与 identityOnly）永不下载工作台业务字典。
 */
export async function ensureWorkbenchLocale(locale?: SupportedLocale): Promise<void> {
  workbenchActive = true;
  const target: SupportedLocale =
    locale ?? (i18n.global.locale.value === 'en-US' ? 'en-US' : 'zh-CN');
  if (!loadedWorkbenchLocales.has(target)) {
    const wbMessages = await workbenchLocaleLoaders[target]();
    i18n.global.mergeLocaleMessage(target, wbMessages);
    loadedWorkbenchLocales.add(target);
  }
}

export function isLocaleLoaded(locale: SupportedLocale): boolean {
  return loadedCoreLocales.has(locale);
}
