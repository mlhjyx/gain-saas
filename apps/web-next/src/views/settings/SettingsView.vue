<script setup lang="ts">
import { ArrowLeft, ShieldAlert } from '@lucide/vue';
import { computed, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  EmptyRestrictedSeal,
  GainosOpticalIcon,
  type GainosOpticalIconName,
} from '@/assets/brand';
import { UiBadge, UiButton } from '@/components/ui';
import { ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import SettingsAuditTab from './SettingsAuditTab.vue';
import SettingsChannelsTab from './SettingsChannelsTab.vue';
import SettingsComplianceTab from './SettingsComplianceTab.vue';
import SettingsStrategiesTab from './SettingsStrategiesTab.vue';
import SettingsTeamTab from './SettingsTeamTab.vue';

type SettingsSection = 'team' | 'channels' | 'compliance' | 'strategies' | 'audit';

interface SectionDescriptor {
  key: SettingsSection;
  route: string;
  icon: GainosOpticalIconName;
}

const SECTIONS: readonly SectionDescriptor[] = [
  { key: 'team', route: ROUTES.SETTINGS_TEAM, icon: 'contacts' },
  { key: 'channels', route: ROUTES.SETTINGS_CHANNELS, icon: 'outreach' },
  { key: 'compliance', route: ROUTES.SETTINGS_COMPLIANCE, icon: 'shield' },
  { key: 'strategies', route: ROUTES.SETTINGS_STRATEGIES, icon: 'rules' },
  { key: 'audit', route: ROUTES.SETTINGS_AUDIT, icon: 'vault' },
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

function selectSection(sec: SettingsSection) {
  const targetPath = `/settings/${sec}`;
  if (route.path !== targetPath) {
    void router.replace(targetPath);
  }
}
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
        <span class="gs-triad-amber inline-flex items-center gap-1.5">
          <ShieldAlert :size="13" />
          {{ t('settings.header.adminBadge') }}
        </span>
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

    <!-- 企业管理员完整视图：暖杏态势托盘 + 5 子区路由联动 -->
    <template v-else>
      <header class="gs-warm-tray space-y-5 p-5 sm:p-6" data-gs="settings-header-tray">
        <div class="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div class="flex items-start gap-3.5">
            <div class="mt-0.5 inline-flex size-11 shrink-0 items-center justify-center rounded-xl border border-brand-border bg-brand-tint">
              <GainosOpticalIcon name="vault" :size="24" />
            </div>
            <div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="gs-triad-amber text-[11px]">{{ t('settings.header.badge') }}</span>
                <UiBadge tone="info" dot>{{ t('settings.header.adminBadge') }}</UiBadge>
              </div>
              <h1 class="font-display text-[22px] leading-tight font-semibold tracking-[-0.03em] text-ink-primary sm:text-[26px]">
                {{ t('settings.header.title') }}
              </h1>
              <p class="max-w-2xl text-xs leading-relaxed text-ink-secondary sm:text-sm">
                {{ t('settings.header.subtitle') }}
              </p>
            </div>
          </div>

          <div class="shrink-0 rounded-md border border-border-subtle bg-surface px-3.5 py-2.5 text-xs">
            <p class="text-[11px] text-ink-muted">{{ t('settings.header.workspaceLabel') }}</p>
            <p class="mt-0.5 font-semibold text-ink-primary">
              {{ sessionStore.workspaceName || t('settings.header.workspaceUnnamed') }}
            </p>
          </div>
        </div>

        <!-- 5 子区导航标签 -->
        <nav
          class="flex flex-wrap items-center gap-2 border-t border-border-subtle/80 pt-4"
          :aria-label="t('settings.header.title')"
          data-gs="settings-section-nav"
        >
          <button
            v-for="sec in SECTIONS"
            :key="sec.key"
            type="button"
            class="inline-flex cursor-pointer items-center gap-2 rounded-sm border px-3.5 py-2 text-xs font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus-ring"
            :class="
              activeSection === sec.key
                ? 'border-brand-border bg-surface font-semibold text-brand-ink shadow-warm-sm'
                : 'border-transparent bg-transparent text-ink-secondary hover:border-border-subtle hover:bg-surface/70 hover:text-ink-primary'
            "
            :aria-current="activeSection === sec.key ? 'page' : undefined"
            data-gs="settings-section-tab"
            :data-section="sec.key"
            @click="selectSection(sec.key)"
          >
            <GainosOpticalIcon :name="sec.icon" :size="15" />
            <span>{{ t(`settings.tabs.${sec.key}`) }}</span>
          </button>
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
