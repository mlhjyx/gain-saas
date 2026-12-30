<script setup lang="ts">
import { ArrowLeft } from '@lucide/vue';
import { computed, defineAsyncComponent, h, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { EmptyRestrictedSeal } from '@/assets/brand';
import { UiSelect, UiButton } from '@/components/ui';
import { GainIcon } from '@/components/visual';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';

type SettingsSection = 'team' | 'channels' | 'compliance' | 'strategies' | 'audit';

const SECTIONS = [
  { key: 'team', icon: 'customers', route: ROUTES.SETTINGS_TEAM },
  { key: 'channels', icon: 'email', route: ROUTES.SETTINGS_CHANNELS },
  { key: 'compliance', icon: 'shield', route: ROUTES.SETTINGS_COMPLIANCE },
  { key: 'strategies', icon: 'sliders', route: ROUTES.SETTINGS_STRATEGIES },
  { key: 'audit', icon: 'quote', route: ROUTES.SETTINGS_AUDIT },
] as const;

const VALID_SECTION_SET = new Set<string>(SECTIONS.map((s) => s.key));

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const sessionStore = useSessionStore();

// The authorized branch mounts one loader. A retry remounts only the failed
// section, and query changes inside a section leave the open forms intact.
const retryKey = ref(0);
const panelFeedback = {
  delay: 100,
  loadingComponent: () => h('div', {
    role: 'status', 'aria-busy': 'true',
    class: 'flex min-h-32 items-center justify-center gap-2 text-sm text-ink-muted',
  }, [
    h('span', { class: 'size-4 animate-spin rounded-full border-2 border-brand-vivid border-t-transparent', 'aria-hidden': 'true' }),
    t('settings.common.loading'),
  ]),
  errorComponent: () => h('div', {
    role: 'alert', class: 'gs-warm-tray flex flex-wrap items-center justify-between gap-3 p-4 text-sm text-ink-secondary',
  }, [
    t('workbench.common.loadFailed'),
    h(UiButton, { variant: 'outline', size: 'sm', onClick: () => { retryKey.value++; } }, () => t('workbench.common.retry')),
  ]),
};
const panels = {
  team: defineAsyncComponent({ ...panelFeedback, loader: () => import('./SettingsTeamTab.vue') }),
  channels: defineAsyncComponent({ ...panelFeedback, loader: () => import('./SettingsChannelsTab.vue') }),
  compliance: defineAsyncComponent({ ...panelFeedback, loader: () => import('./SettingsComplianceTab.vue') }),
  strategies: defineAsyncComponent({ ...panelFeedback, loader: () => import('./SettingsStrategiesTab.vue') }),
  audit: defineAsyncComponent({ ...panelFeedback, loader: () => import('./SettingsAuditTab.vue') }),
};

const isAdmin = computed(() => sessionStore.isAdmin);

const rawSectionParam = computed(() =>
  typeof route.params.section === 'string' ? route.params.section.trim().toLowerCase() : '',
);

const activeSection = computed<SettingsSection>(() => {
  if (VALID_SECTION_SET.has(rawSectionParam.value)) {
    return rawSectionParam.value as SettingsSection;
  }
  return 'team';
});

// 双向路由联动：访问 /settings 或非法子区时无痛规范至 /settings/team
watch(
  [rawSectionParam, isAdmin],
  ([raw, admin]) => {
    if (!admin) return;
    if (!raw || !VALID_SECTION_SET.has(raw)) {
      if (route.path !== ROUTES.SETTINGS_TEAM) {
        void router.replace(ROUTES.SETTINGS_TEAM);
      }
    }
  },
  { immediate: true },
);

const tabs = computed(() => SECTIONS.map(({ key }) => ({ value: key, label: t(`settings.tabs.${key}`) })));

function selectSection(key: string) {
  const target = SECTIONS.find((section) => section.key === key);
  if (!target || route.path === target.route) return;
  void router.replace(target.key === 'channels' ? { path: target.route, query: { tab: 'domains' } } : target.route);
}
</script>

<template>
  <section class="w-full min-w-0 bg-surface" data-gs="settings-view">
    <!-- 零 403 硬守卫：非企业管理员绝不挂载子区、绝不发出任何管理域请求 -->
    <div
      v-if="!isAdmin"
      class="gs-warm-tray mx-auto my-8 flex max-w-xl flex-col items-center gap-5 p-8 text-center"
      data-gs="settings-non-admin-guard"
    >
      <EmptyRestrictedSeal :width="220" :height="140" />
      <div class="space-y-2">
        <h1 class="font-display text-xl font-semibold text-ink-primary">
          {{ t('settings.guard.title') }}
        </h1>
        <p class="text-sm leading-relaxed text-ink-secondary">
          {{ t('settings.guard.desc') }}
        </p>
      </div>
      <UiButton
        variant="primary"
        size="md"
        data-gs="settings-guard-back-today"
        @click="router.replace(ROUTES.TODAY)"
      >
        <ArrowLeft :size="15" />
        {{ t('settings.guard.backToToday') }}
      </UiButton>
    </div>

    <template v-else>
      <header class="flex min-h-[50px] flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-4 py-1 sm:px-6" data-gs="settings-header-tray">
        <div class="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h1 class="flex items-center gap-2 text-base font-semibold tracking-tight text-ink-primary">
            <GainIcon name="settings" :size="17" class="text-ink-secondary" />{{ t('settings.header.title') }}
          </h1>
          <p class="min-w-0 wrap-anywhere border-border-subtle text-xs text-ink-secondary sm:border-l sm:pl-3">
            {{ sessionStore.workspaceName || t('settings.header.workspaceUnnamed') }}
          </p>
        </div>
        <!-- The team panel owns the invitation permissions, form and receipt. -->
        <div v-if="activeSection === 'team'" id="settings-team-actions" class="empty:hidden" />
      </header>

      <div class="grid min-w-0 lg:min-h-[calc(100dvh-7rem)] lg:grid-cols-[208px_minmax(0,1fr)]">
        <nav class="border-border-subtle px-4 py-3 lg:border-r lg:px-3 lg:py-6" :aria-label="t('settings.header.title')" data-gs="settings-section-nav">
          <UiSelect class="w-full lg:hidden" :options="tabs" :model-value="activeSection"
            :aria-label="t('settings.header.title')" @update:model-value="selectSection" />
          <ul class="hidden space-y-1 lg:block">
            <li v-for="section in SECTIONS" :key="section.key">
              <button type="button" :aria-current="activeSection === section.key ? 'page' : undefined"
                data-gs="settings-section-tab" :data-section="section.key"
                class="flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2.5 text-start text-sm text-ink-secondary hover:bg-surface-hover focus-visible:outline-focus-ring aria-[current=page]:bg-surface-active aria-[current=page]:font-semibold aria-[current=page]:text-ink-primary"
                @click="selectSection(section.key)">
                <GainIcon :name="section.icon" :size="17" />{{ t(`settings.tabs.${section.key}`) }}
              </button>
            </li>
          </ul>
        </nav>

        <div class="mx-auto w-full max-w-5xl min-w-0 space-y-5 px-4 pt-2 pb-8 sm:px-6 lg:px-8 lg:pt-6">
          <div>
            <h2 class="text-2xl font-semibold tracking-tight text-ink-primary">{{ t(`settings.tabs.${activeSection}`) }}</h2>
            <p class="mt-1 text-sm text-ink-secondary">{{ t(`settings.sectionHints.${activeSection}`) }}</p>
          </div>
          <!-- Mount one authorized section per session. -->
          <div :key="`${sessionStore.sessionGeneration}:${activeSection}`" class="gs-route-panel min-w-0"
            data-gs="settings-section-body" :data-active-section="activeSection">
            <component :is="panels[activeSection]" :key="retryKey" />
          </div>
        </div>
      </div>
    </template>
  </section>
</template>
