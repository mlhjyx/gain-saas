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

export type FeatureLocaleKey =
  | 'today'
  | 'sourcing'
  | 'catalog'
  | 'inbox'
  | 'purchases'
  | 'social'
  | 'analytics'
  | 'settings';

type LocaleModuleLoader = () => Promise<Record<string, unknown>>;

const coreLocaleLoaders: Record<SupportedLocale, LocaleModuleLoader> = {
  'zh-CN': async () => (await import('./locales/zh-CN')).default,
  'en-US': async () => (await import('./locales/en-US')).default,
};

const workbenchLocaleLoaders: Record<SupportedLocale, LocaleModuleLoader> = {
  'zh-CN': async () => {
    const [core, extra] = await Promise.all([import('./modules/workbench-zh'), import('./modules/actions-zh')]);
    return { ...core.workbenchZh, ...extra.actionsZh };
  },
  'en-US': async () => {
    const [core, extra] = await Promise.all([import('./modules/workbench-en'), import('./modules/actions-en')]);
    return { ...core.workbenchEn, ...extra.actionsEn };
  },
};

const featureLocaleLoaders: Record<FeatureLocaleKey, Record<SupportedLocale, LocaleModuleLoader>> = {
  today: {
    'zh-CN': async () => (await import('./modules/today-zh')).default,
    'en-US': async () => (await import('./modules/today-en')).default,
  },
  sourcing: {
    'zh-CN': async () => {
      const [sourcing, markets, profileTools] = await Promise.all([import('./modules/sourcing-zh'), import('./modules/markets-zh'), import('./modules/profile-tools-zh')]);
      return { ...sourcing.sourcingZh, ...markets.marketsZh, ...profileTools.profileToolsZh };
    },
    'en-US': async () => {
      const [sourcing, markets, profileTools] = await Promise.all([import('./modules/sourcing-en'), import('./modules/markets-en'), import('./modules/profile-tools-en')]);
      return { ...sourcing.sourcingEn, ...markets.marketsEn, ...profileTools.profileToolsEn };
    },
  },
  catalog: {
    'zh-CN': async () => (await import('./modules/catalog-zh')).catalogZh,
    'en-US': async () => (await import('./modules/catalog-en')).catalogEn,
  },
  inbox: {
    'zh-CN': async () => {
      const [inbox, outreach, history] = await Promise.all([import('./modules/inbox-zh'), import('./modules/outreach-zh'), import('./modules/history-zh')]);
      return { ...inbox.inboxZh, ...outreach.outreachZh, ...history.historyZh };
    },
    'en-US': async () => {
      const [inbox, outreach, history] = await Promise.all([import('./modules/inbox-en'), import('./modules/outreach-en'), import('./modules/history-en')]);
      return { ...inbox.inboxEn, ...outreach.outreachEn, ...history.historyEn };
    },
  },
  purchases: {
    'zh-CN': async () => (await import('./modules/purchases-zh')).purchasesZh,
    'en-US': async () => (await import('./modules/purchases-en')).purchasesEn,
  },
  social: {
    'zh-CN': async () => (await import('./modules/social-zh')).socialZh,
    'en-US': async () => (await import('./modules/social-en')).socialEn,
  },
  analytics: {
    'zh-CN': async () => (await import('./modules/analytics-zh')).analyticsZh,
    'en-US': async () => (await import('./modules/analytics-en')).analyticsEn,
  },
  settings: {
    'zh-CN': async () => {
      const [settings, history] = await Promise.all([import('./modules/settings-zh'), import('./modules/history-zh')]);
      return { ...settings.settingsZh, ...history.historyZh };
    },
    'en-US': async () => {
      const [settings, history] = await Promise.all([import('./modules/settings-en'), import('./modules/history-en')]);
      return { ...settings.settingsEn, ...history.historyEn };
    },
  },
};

const activeFeatures = new Set<FeatureLocaleKey>();
const loadedFeatureLocales = new Set<string>();

/**
 * G5 硬红线：按激活语种异步 import() 懒加载，严禁首屏同步打入第二语种。
 * 核心字典（公开/受限/导航/守卫/通用/运维）、主工作台字典与各业务域字典按壳按需分块加载，单 chunk 均严守 ≤15KB gzip。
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
  for (const feature of activeFeatures) {
    const cacheKey = `${feature}:${locale}`;
    if (!loadedFeatureLocales.has(cacheKey)) {
      const messages = await featureLocaleLoaders[feature][locale]();
      i18n.global.mergeLocaleMessage(locale, messages);
      loadedFeatureLocales.add(cacheKey);
    }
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

/**
 * 按需合并单个业务域字典（仅在路由进入该模块时加载当前激活语种）。
 */
export async function ensureFeatureLocale(
  feature: FeatureLocaleKey,
  locale?: SupportedLocale,
): Promise<void> {
  activeFeatures.add(feature);
  const target: SupportedLocale =
    locale ?? (i18n.global.locale.value === 'en-US' ? 'en-US' : 'zh-CN');
  const cacheKey = `${feature}:${target}`;
  if (!loadedFeatureLocales.has(cacheKey)) {
    const messages = await featureLocaleLoaders[feature][target]();
    i18n.global.mergeLocaleMessage(target, messages);
    loadedFeatureLocales.add(cacheKey);
  }
}

export function isLocaleLoaded(locale: SupportedLocale): boolean {
  return loadedCoreLocales.has(locale);
}
