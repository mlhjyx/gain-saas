<script setup lang="ts">
import { ArrowLeft } from '@lucide/vue';
import { computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import { EmptyRestrictedSeal } from '@/assets/brand';
import { UiTabs, UiButton } from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import SettingsAuditTab from './SettingsAuditTab.vue';
import SettingsChannelsTab from './SettingsChannelsTab.vue';
import SettingsComplianceTab from './SettingsComplianceTab.vue';
import SettingsStrategiesTab from './SettingsStrategiesTab.vue';
import SettingsTeamTab from './SettingsTeamTab.vue';

type SettingsSection = 'team' | 'channels' | 'compliance' | 'strategies' | 'audit';

const SECTIONS = [
  { key: 'team', route: ROUTES.SETTINGS_TEAM },
  { key: 'channels', route: ROUTES.SETTINGS_CHANNELS },
  { key: 'compliance', route: ROUTES.SETTINGS_COMPLIANCE },
  { key: 'strategies', route: ROUTES.SETTINGS_STRATEGIES },
  { key: 'audit', route: ROUTES.SETTINGS_AUDIT },
] as const;

const VALID_SECTION_SET = new Set<string>(SECTIONS.map((s) => s.key));

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const sessionStore = useSessionStore();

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
  if (target && route.path !== target.route) void router.replace(target.route);
}

// UiTabs owns the triggers. Retain the existing section selectors on their actual buttons.
const vSectionHooks = {
  mounted(nav: HTMLElement) {
    nav.querySelectorAll<HTMLElement>('[role="tab"]').forEach((button, index) => {
      const section = SECTIONS[index];
      if (!section) return;
      button.dataset.gs = 'settings-section-tab';
      button.dataset.section = section.key;
    });
  },
};
</script>

<template>
  <section class="mx-auto max-w-[1280px] space-y-6 px-5 py-7 sm:px-8 sm:py-8" data-gs="settings-view">
    <!-- 零 403 硬守卫：非企业管理员绝不挂载子区、绝不发出任何管理域请求 -->
    <div
      v-if="!isAdmin"
      class="gs-warm-tray mx-auto flex max-w-xl flex-col items-center gap-5 p-8 text-center"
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
      <header class="space-y-3" data-gs="settings-header-tray">
        <div class="flex flex-wrap items-center gap-3">
          <h1 class="font-display text-2xl font-bold tracking-tight text-ink-primary">
            {{ t('settings.header.title') }}
          </h1>
          <span class="max-w-full truncate rounded-md bg-shell px-2.5 py-1 text-xs text-ink-secondary">
            {{ sessionStore.workspaceName || t('settings.header.workspaceUnnamed') }}
          </span>
        </div>
        <nav v-section-hooks :aria-label="t('settings.header.title')" data-gs="settings-section-nav">
          <UiTabs
            variant="underline"
            :items="tabs"
            :model-value="activeSection"
            @update:model-value="selectSection"
          />
        </nav>
      </header>

      <!-- 按激活子区挂载，保证切换流畅且无冗余请求 -->
      <div data-gs="settings-section-body" :data-active-section="activeSection">
        <SettingsTeamTab v-if="activeSection === 'team'" />
        <SettingsChannelsTab v-else-if="activeSection === 'channels'" />
        <SettingsComplianceTab v-else-if="activeSection === 'compliance'" />
        <SettingsStrategiesTab v-else-if="activeSection === 'strategies'" />
        <SettingsAuditTab v-else />
      </div>
    </template>
  </section>
</template>
