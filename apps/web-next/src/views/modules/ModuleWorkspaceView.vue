<script setup lang="ts">
import { ArrowRight, CircleCheck, Radio } from '@lucide/vue';
import { computed, onMounted, onUnmounted, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRoute, useRouter } from 'vue-router';
import {
  CatalogShowcaseGraphic,
  CatalogValvePreviewGraphic,
  EmptyRestrictedSeal,
  EmptySourcingCompass,
  EmptyTodayClear,
  GainosOpticalIcon,
  type GainosOpticalIconName,
} from '@/assets/brand';
import { UiButton } from '@/components/ui';
import { sseBus } from '@/realtime/sse-bus';
import { ROUTES } from '@/router/navigation';
import { useRealtimeStore } from '@/stores/realtime';
import { useSessionStore } from '@/stores/session';

type ModuleKey =
  | 'sourcing'
  | 'inbox'
  | 'purchases'
  | 'catalog'
  | 'social'
  | 'analytics'
  | 'settings';

type InkTone = 'maritime' | 'pine' | 'brass';
type VisualKind = 'compass' | 'today' | 'valve' | 'catalog' | 'seal';

interface ModuleDescriptor {
  key: ModuleKey;
  tone: InkTone;
  icon: GainosOpticalIconName;
  visual: VisualKind;
  usesChannelsSse: boolean;
  primaryRoute: string;
  secondaryRoute: string;
  contracts: readonly string[];
}

const props = defineProps<{
  moduleKey?: ModuleKey;
}>();

const { t } = useI18n();
const route = useRoute();
const router = useRouter();
const sessionStore = useSessionStore();
const realtimeStore = useRealtimeStore();

const resolvedModuleKey = computed<ModuleKey>(() => {
  if (props.moduleKey) return props.moduleKey;
  const path = route.path;
  if (path.startsWith(ROUTES.SOURCING)) return 'sourcing';
  if (path.startsWith(ROUTES.INBOX)) return 'inbox';
  if (path.startsWith(ROUTES.PURCHASES)) return 'purchases';
  if (path.startsWith(ROUTES.CATALOG)) return 'catalog';
  if (path.startsWith(ROUTES.SOCIAL)) return 'social';
  if (path.startsWith(ROUTES.ANALYTICS)) return 'analytics';
  return 'settings';
});

const MODULE_MAP: Record<ModuleKey, ModuleDescriptor> = {
  sourcing: {
    key: 'sourcing',
    tone: 'maritime',
    icon: 'sourcing',
    visual: 'compass',
    usesChannelsSse: false,
    primaryRoute: ROUTES.CUSTOMERS,
    secondaryRoute: ROUTES.TODAY,
    contracts: ['GET /api/icps', 'GET /api/tasks/summary', 'GET /api/leads'],
  },
  inbox: {
    key: 'inbox',
    tone: 'pine',
    icon: 'inbox',
    visual: 'today',
    usesChannelsSse: true,
    primaryRoute: ROUTES.TODAY,
    secondaryRoute: ROUTES.CUSTOMERS,
    contracts: [
      'GET /api/channels/events (SSE)',
      'GET /api/channels/chat/reminders',
      'GET /api/outreach/replies',
    ],
  },
  purchases: {
    key: 'purchases',
    tone: 'brass',
    icon: 'quotes',
    visual: 'valve',
    usesChannelsSse: false,
    primaryRoute: ROUTES.CUSTOMERS,
    secondaryRoute: ROUTES.TODAY,
    contracts: [
      'GET /api/purchase-handovers',
      'GET /api/employees/projects',
      'GET /api/workspace/usage-summary',
    ],
  },
  catalog: {
    key: 'catalog',
    tone: 'pine',
    icon: 'catalog',
    visual: 'catalog',
    usesChannelsSse: false,
    primaryRoute: ROUTES.TODAY,
    secondaryRoute: ROUTES.CUSTOMERS,
    contracts: [
      'GET /api/companies/:cid/seller-documents',
      'POST /api/companies/:cid/seller-documents/chunks',
      'GET /api/companies/:cid/claims-groups',
    ],
  },
  social: {
    key: 'social',
    tone: 'maritime',
    icon: 'social',
    visual: 'catalog',
    usesChannelsSse: true,
    primaryRoute: ROUTES.CUSTOMERS,
    secondaryRoute: ROUTES.TODAY,
    contracts: [
      'GET /api/channels/events (SSE)',
      'GET /api/publishing/capabilities',
      'GET /api/publishing/drafts',
    ],
  },
  analytics: {
    key: 'analytics',
    tone: 'brass',
    icon: 'analytics',
    visual: 'today',
    usesChannelsSse: false,
    primaryRoute: ROUTES.TODAY,
    secondaryRoute: ROUTES.CUSTOMERS,
    contracts: [
      'GET /api/workspace/usage-summary',
      'GET /api/metrics/source-yield',
      'GET /api/metrics/cost-report',
    ],
  },
  settings: {
    key: 'settings',
    tone: 'brass',
    icon: 'vault',
    visual: 'seal',
    usesChannelsSse: false,
    primaryRoute: ROUTES.TODAY,
    secondaryRoute: ROUTES.CUSTOMERS,
    contracts: [
      'GET /api/employees',
      'GET /api/outreach/health',
      'POST /api/outreach/dnc/workspace/check-channels',
    ],
  },
};

const currentModule = computed<ModuleDescriptor>(() => MODULE_MAP[resolvedModuleKey.value]);

const dotToneClass = computed(() => {
  switch (currentModule.value.tone) {
    case 'maritime':
      return 'gs-dot-maritime';
    case 'pine':
      return 'gs-dot-pine';
    default:
      return 'gs-dot-brass';
  }
});

const needsChannelsSse = computed(
  () => currentModule.value.usesChannelsSse || route.meta?.needsChannelsSse === true,
);

// ── G4 关键机制：停留 /inbox 或 /social 时按需开启 channels SSE，离开释放并 15s 自动断开 ──

let releaseChannelsStream: (() => void) | null = null;

function reconcileChannelsStream(active: boolean) {
  if (active && !releaseChannelsStream) {
    releaseChannelsStream = sseBus.acquireChannelsStream();
  } else if (!active && releaseChannelsStream) {
    releaseChannelsStream();
    releaseChannelsStream = null;
  }
}

onMounted(() => {
  reconcileChannelsStream(needsChannelsSse.value);
});

watch(needsChannelsSse, (active) => {
  reconcileChannelsStream(active);
});

onUnmounted(() => {
  reconcileChannelsStream(false);
});

// ── 辅助状态：/catalog Day-0 守卫 & /settings 子分区导航 ──

const isCatalogDayZero = computed(
  () => resolvedModuleKey.value === 'catalog' && sessionStore.companyId === null,
);

const SETTINGS_SECTIONS = [
  { key: 'team', route: ROUTES.SETTINGS_TEAM },
  { key: 'channels', route: ROUTES.SETTINGS_CHANNELS },
  { key: 'compliance', route: ROUTES.SETTINGS_COMPLIANCE },
  { key: 'strategies', route: ROUTES.SETTINGS_STRATEGIES },
  { key: 'audit', route: ROUTES.SETTINGS_AUDIT },
] as const;

const activeSettingsSection = computed(() => {
  const param = typeof route.params.section === 'string' ? route.params.section : 'team';
  const valid = SETTINGS_SECTIONS.some((s) => s.key === param);
  return valid ? param : 'team';
});

const sseStatusMessage = computed(() => {
  if (realtimeStore.health === 'degraded') return t('workbench.modules.sseDegraded');
  if (realtimeStore.activeAudiences.includes('channels') || realtimeStore.health === 'connected') {
    return t('workbench.modules.sseActiveChannels');
  }
  if (realtimeStore.health === 'reconnecting') return t('workbench.modules.sseConnecting');
  return t('workbench.modules.sseActiveChannels');
});
</script>

<template>
  <section
    class="mx-auto max-w-[1280px] space-y-8 px-5 py-7 sm:px-8 sm:py-9"
    data-gs="module-workspace"
    :data-module="currentModule.key"
  >
    <!-- 顶部炽橙暖瓷页头（模块专属定制光学 ICO + 唯一炽橙主 CTA） -->
    <header class="flex flex-col gap-5 sm:flex-row sm:items-end sm:justify-between">
      <div class="flex items-start gap-3.5">
        <div class="mt-0.5 inline-flex size-11 shrink-0 items-center justify-center rounded-xl border border-brand-border bg-brand-tint/85">
          <GainosOpticalIcon :name="currentModule.icon" :size="24" />
        </div>
        <div class="space-y-1.5">
          <p class="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs font-medium text-ink-muted">
            <span class="inline-flex items-center gap-2 text-ink-secondary">
              <span class="gs-dot" :class="dotToneClass" />
              {{ t(`workbench.modules.items.${currentModule.key}.badge`) }}
            </span>
            <span aria-hidden="true">·</span>
            <span v-if="needsChannelsSse" class="gs-triad-mint text-[11px]" data-gs="module-sse-badge">
              <Radio class="size-3 text-pine-accent" />
              {{ t('workbench.modules.contractLiveSse') }}
            </span>
            <span v-else class="gs-triad-slate text-[11px]">{{ t('workbench.modules.contractReady') }}</span>
          </p>

          <h1 class="font-display text-[24px] leading-tight font-semibold tracking-[-0.03em] text-ink-primary sm:text-[28px]">
            {{ t(`workbench.modules.items.${currentModule.key}.title`) }}
          </h1>
          <p class="max-w-2xl text-sm leading-relaxed text-ink-secondary">
            {{ t(`workbench.modules.items.${currentModule.key}.subtitle`) }}
          </p>
        </div>
      </div>

      <div class="flex shrink-0 flex-wrap items-center gap-2.5">
        <UiButton
          variant="outline"
          size="md"
          data-gs="module-secondary-cta"
          @click="router.push(currentModule.secondaryRoute)"
        >
          {{ t(`workbench.modules.items.${currentModule.key}.ctaSecondary`) }}
        </UiButton>
        <UiButton
          variant="primary"
          size="md"
          data-gs="module-primary-cta"
          @click="router.push(currentModule.primaryRoute)"
        >
          {{ t(`workbench.modules.items.${currentModule.key}.ctaPrimary`) }}
          <ArrowRight class="size-4" />
        </UiButton>
      </div>
    </header>

    <!-- /settings/:section? 极简底线式子分区导航 -->
    <nav
      v-if="currentModule.key === 'settings'"
      class="flex flex-wrap items-center gap-6 border-b border-border-subtle"
      data-gs="module-settings-tabs"
    >
      <UiButton
        v-for="sec in SETTINGS_SECTIONS"
        :key="sec.key"
        variant="ghost"
        size="sm"
        class="-mb-px h-auto rounded-none border-b-2 px-0 pb-3 text-[13px] hover:bg-transparent"
        :class="
          activeSettingsSection === sec.key
            ? 'border-brand-vivid font-semibold text-brand-ink'
            : 'border-transparent font-medium text-ink-muted hover:text-ink-primary'
        "
        data-gs="settings-subnav"
        :data-section="sec.key"
        @click="router.push(sec.route)"
      >
        {{ t(`workbench.modules.settingsTabs.${sec.key}`) }}
      </UiButton>
    </nav>

    <!-- /inbox & /social 按需单轨 SSE 实时通道状态条（直接支撑 G4 真机压测） -->
    <div
      v-if="needsChannelsSse"
      class="flex flex-col gap-2 rounded-xl border border-pine-border bg-pine-bg px-5 py-3.5 text-xs sm:flex-row sm:items-center sm:justify-between"
      data-gs="module-channels-sse-banner"
    >
      <div class="flex items-start gap-3">
        <span class="gs-dot gs-dot-pine gs-dot-pulse mt-1.5" />
        <div class="space-y-0.5">
          <p class="font-semibold text-pine-ink">{{ t('workbench.modules.sseBannerTitle') }}</p>
          <p class="text-pine-ink/90">{{ sseStatusMessage }}</p>
        </div>
      </div>
      <span class="gs-tabular shrink-0 font-mono text-[11px] text-pine-ink">
        channels · {{ realtimeStore.health }}
      </span>
    </div>

    <!-- /catalog Day-0 companyId === null 守卫提示 -->
    <div
      v-if="isCatalogDayZero"
      class="flex items-start gap-3 rounded-xl border border-brass-border bg-brass-bg px-5 py-3.5 text-xs text-brass-ink"
      data-gs="module-catalog-day0-guard"
    >
      <span class="gs-dot gs-dot-brass mt-1.5" />
      <div class="space-y-0.5">
        <p class="font-semibold">{{ t('workbench.modules.catalogDay0Title') }}</p>
        <p class="opacity-90">{{ t('workbench.modules.catalogDay0Desc') }}</p>
      </div>
    </div>

    <!-- 炽橙暖瓷多图层轻托盘 + 纯白契约能力清单双栏展台 -->
    <div class="grid grid-cols-1 items-stretch gap-7 lg:grid-cols-12">
      <div class="gs-warm-tray flex items-center justify-center p-7 lg:col-span-5">
        <CatalogShowcaseGraphic
          v-if="currentModule.visual === 'catalog'"
          :anchor-label="t('workbench.today.showcase.anchorLabel')"
          :shield-label="t('workbench.today.showcase.shieldLabel')"
          :page-label="t('workbench.today.showcase.pageLabel')"
          :width="284"
          :height="158"
          class="gs-float-gentle w-full max-w-[292px]"
        />
        <CatalogValvePreviewGraphic
          v-else-if="currentModule.visual === 'valve'"
          :highlight-text="t('workbench.detail.catalogPreviewHighlight')"
          :width="268"
          :height="152"
          class="w-full max-w-[276px]"
        />
        <EmptySourcingCompass
          v-else-if="currentModule.visual === 'compass'"
          :width="260"
          :height="164"
          class="w-full max-w-[268px]"
        />
        <EmptyRestrictedSeal
          v-else-if="currentModule.visual === 'seal'"
          :width="260"
          :height="164"
          class="w-full max-w-[268px]"
        />
        <EmptyTodayClear
          v-else
          :width="260"
          :height="164"
          class="w-full max-w-[268px]"
        />
      </div>

      <div class="gs-card space-y-6 p-6 lg:col-span-7">
        <div class="flex items-center gap-2.5 border-b border-border-subtle pb-3.5">
          <GainosOpticalIcon :name="currentModule.icon" :size="18" />
          <h2 class="font-display text-base font-semibold text-ink-primary">
            {{ t('workbench.modules.contractSectionTitle') }}
          </h2>
        </div>

        <ul class="gs-clean-list text-sm text-ink-primary">
          <li class="flex items-start gap-3 py-3.5">
            <CircleCheck class="mt-0.5 size-4 shrink-0 text-pine-accent" />
            <span>{{ t(`workbench.modules.items.${currentModule.key}.capability1`) }}</span>
          </li>
          <li class="flex items-start gap-3 py-3.5">
            <CircleCheck class="mt-0.5 size-4 shrink-0 text-pine-accent" />
            <span>{{ t(`workbench.modules.items.${currentModule.key}.capability2`) }}</span>
          </li>
          <li class="flex items-start gap-3 py-3.5">
            <CircleCheck class="mt-0.5 size-4 shrink-0 text-pine-accent" />
            <span>{{ t(`workbench.modules.items.${currentModule.key}.capability3`) }}</span>
          </li>
        </ul>

        <div class="space-y-2 border-t border-border-subtle pt-4">
          <p class="text-xs font-medium text-ink-muted">
            {{ t('workbench.modules.quickNavTitle') }}
          </p>
          <div class="flex flex-wrap gap-2">
            <code
              v-for="endpoint in currentModule.contracts"
              :key="endpoint"
              class="rounded-md border border-border-subtle bg-shell px-2.5 py-1 font-mono text-[11px] text-ink-secondary"
            >
              {{ endpoint }}
            </code>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
