<script setup lang="ts">
import {
  Globe,
  Moon,
  PanelLeftClose,
  Search,
  Sun,
} from '@lucide/vue';
import { type Component, computed, nextTick, ref, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { GainosOpticalIcon, type GainosOpticalIconName } from '@/assets/brand';
import { UiDialog } from '@/components/ui';
import { SHORTCUT_KEYS, useShortcuts } from '@/composables/useShortcuts';
import { loadLocaleMessages } from '@/i18n';
import { getCommandPaletteRoutes, type RouteSession } from '@/router/navigation';
import { useUiPrefsStore } from '@/stores/uiPrefs';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  session: RouteSession | null;
}>();

const { t } = useI18n();
const router = useRouter();
const uiPrefs = useUiPrefsStore();

const query = ref('');
const selectedIndex = ref(0);
const searchInputRef = ref<HTMLInputElement | null>(null);

const opticalRouteIconMap: Record<string, GainosOpticalIconName> = {
  'cmd-today': 'today',
  'cmd-sourcing': 'sourcing',
  'cmd-sourcing-leads': 'ai',
  'cmd-sourcing-tasks': 'sourcing',
  'cmd-sourcing-strategy': 'proof',
  'cmd-customers': 'buyers',
  'cmd-inbox': 'inbox',
  'cmd-purchases': 'quotes',
  'cmd-catalog': 'catalog',
  'cmd-social': 'social',
  'cmd-analytics': 'analytics',
  'cmd-settings': 'vault',
  'cmd-settings-team': 'contacts',
  'cmd-settings-channels': 'outreach',
  'cmd-settings-compliance': 'shield',
  'cmd-settings-strategies': 'rules',
  'cmd-settings-audit': 'proof',
  'cmd-account': 'vault',
};

interface PaletteEntry {
  id: string;
  label: string;
  group: string;
  hint: string;
  opticalIcon?: GainosOpticalIconName;
  lucideIcon?: Component;
  dataGs: string;
  run: () => void | Promise<void>;
}

const routeEntries = computed<PaletteEntry[]>(() => {
  return getCommandPaletteRoutes(props.session).map((item) => ({
    id: item.id,
    label: t(item.labelKey),
    group: t('commandPalette.groupNavigation'),
    hint: item.to,
    opticalIcon: opticalRouteIconMap[item.id] ?? 'today',
    dataGs: item.dataGs,
    run: () => {
      void router.push(item.to);
    },
  }));
});

const quickActionEntries = computed<PaletteEntry[]>(() => {
  const isDark = uiPrefs.theme === 'dark';
  const isZh = uiPrefs.locale === 'zh-CN';
  return [
    {
      id: 'action-toggle-theme',
      label: isDark
        ? t('commandPalette.actionToggleThemeToLight')
        : t('commandPalette.actionToggleThemeToDark'),
      group: t('commandPalette.groupQuickActions'),
      hint: isDark ? t('common.themeLight') : t('common.themeDark'),
      lucideIcon: isDark ? Sun : Moon,
      dataGs: 'cmd-action-theme',
      run: () => {
        uiPrefs.setTheme(isDark ? 'light' : 'dark');
      },
    },
    {
      id: 'action-toggle-locale',
      label: isZh
        ? t('commandPalette.actionSwitchLocaleToEn')
        : t('commandPalette.actionSwitchLocaleToZh'),
      group: t('commandPalette.groupQuickActions'),
      hint: isZh ? t('common.localeShortEn') : t('common.localeShortZh'),
      lucideIcon: Globe,
      dataGs: 'cmd-action-locale',
      run: async () => {
        const next = isZh ? 'en-US' : 'zh-CN';
        uiPrefs.setLocale(next);
        await loadLocaleMessages(next);
      },
    },
    {
      id: 'action-toggle-sidebar',
      label: t('commandPalette.actionToggleSidebar'),
      group: t('commandPalette.groupQuickActions'),
      hint: '[',
      lucideIcon: PanelLeftClose,
      dataGs: 'cmd-action-sidebar',
      run: () => {
        uiPrefs.toggleSidebar();
      },
    },
  ];
});

const filteredEntries = computed<PaletteEntry[]>(() => {
  const all = [...routeEntries.value, ...quickActionEntries.value];
  const kw = query.value.trim().toLowerCase();
  if (!kw) return all;
  return all.filter(
    (item) =>
      item.label.toLowerCase().includes(kw) ||
      item.hint.toLowerCase().includes(kw) ||
      item.group.toLowerCase().includes(kw),
  );
});

watch(filteredEntries, (next) => {
  if (selectedIndex.value >= next.length) {
    selectedIndex.value = 0;
  }
});

watch(open, async (isOpen) => {
  if (isOpen) {
    query.value = '';
    selectedIndex.value = 0;
    await nextTick();
    searchInputRef.value?.focus();
  }
});

// 接入 useShortcuts 最高优先级 priority: 30，按 Esc 仅关闭命令面板
useShortcuts([
  {
    combo: SHORTCUT_KEYS.CLOSE_OVERLAY,
    priority: 30,
    allowInInput: true,
    enabled: open,
    handler: () => {
      open.value = false;
    },
  },
]);

async function executeEntry(entry: PaletteEntry | undefined) {
  if (!entry) return;
  open.value = false;
  await entry.run();
}

function handleKeyDown(event: KeyboardEvent) {
  const list = filteredEntries.value;
  if (list.length === 0) return;

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    selectedIndex.value = (selectedIndex.value + 1) % list.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    selectedIndex.value = (selectedIndex.value - 1 + list.length) % list.length;
  } else if (event.key === 'Enter') {
    event.preventDefault();
    void executeEntry(list[selectedIndex.value]);
  }
}
</script>

<template>
  <UiDialog
    v-model:open="open"
    :title="t('commandPalette.title')"
    :description="t('commandPalette.description')"
  >
    <div class="space-y-3" data-gs="command-palette-body" @keydown="handleKeyDown">
      <!-- 搜索输入框 -->
      <div class="relative">
        <Search
          class="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-ink-muted"
          :stroke-width="1.65"
        />
        <input
          ref="searchInputRef"
          v-model="query"
          type="search"
          :placeholder="t('commandPalette.placeholder')"
          data-gs="command-palette-input"
          class="h-10 w-full rounded-lg border border-border-default bg-surface pl-9 pr-3 text-sm text-ink-primary placeholder:text-ink-muted"
        />
      </div>

      <!-- 结果列表：导航项全部采用定制光学小 ICO + 暖杏选中态 -->
      <div
        v-if="filteredEntries.length > 0"
        role="listbox"
        class="max-h-[320px] space-y-1 overflow-y-auto pr-0.5"
      >
        <button
          v-for="(entry, idx) in filteredEntries"
          :key="entry.id"
          type="button"
          role="option"
          :aria-selected="idx === selectedIndex"
          :data-gs="entry.dataGs"
          class="flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left transition-colors"
          :class="
            idx === selectedIndex
              ? 'border-brand-border bg-surface-active text-brand-ink'
              : 'border-transparent bg-surface text-ink-primary hover:bg-surface-hover'
          "
          @mouseenter="selectedIndex = idx"
          @click="executeEntry(entry)"
        >
          <span class="flex min-w-0 items-center gap-2.5">
            <GainosOpticalIcon
              v-if="entry.opticalIcon"
              :name="entry.opticalIcon"
              :size="18"
            />
            <component
              :is="entry.lucideIcon"
              v-else-if="entry.lucideIcon"
              class="h-4 w-4 shrink-0"
              :class="idx === selectedIndex ? 'text-brand-primary' : 'text-ink-secondary'"
              :stroke-width="1.65"
            />
            <span class="truncate text-[13px] font-medium">{{ entry.label }}</span>
          </span>
          <span class="shrink-0 font-mono text-[11px] text-ink-muted">
            {{ entry.hint }}
          </span>
        </button>
      </div>

      <!-- 引导空态（绝不显示裸空列表） -->
      <div
        v-else
        class="gs-warm-tray px-4 py-7 text-center"
        data-gs="command-palette-empty"
      >
        <p class="text-[13px] font-semibold text-ink-primary">
          {{ t('commandPalette.emptyTitle') }}
        </p>
        <p class="mt-1 text-xs text-ink-secondary">
          {{ t('commandPalette.emptyDesc') }}
        </p>
      </div>
    </div>

    <template #footer>
      <div class="flex w-full items-center justify-between text-[11px] text-ink-muted">
        <div class="flex items-center gap-3">
          <span class="inline-flex items-center gap-1">
            <kbd class="gs-kbd">↑</kbd><kbd class="gs-kbd">↓</kbd>
            <span>{{ t('commandPalette.footerMove') }}</span>
          </span>
          <span class="inline-flex items-center gap-1">
            <kbd class="gs-kbd">↵</kbd>
            <span>{{ t('commandPalette.footerConfirm') }}</span>
          </span>
        </div>
        <span class="inline-flex items-center gap-1">
          <kbd class="gs-kbd">Esc</kbd>
          <span>{{ t('commandPalette.footerClose') }}</span>
        </span>
      </div>
    </template>
  </UiDialog>
</template>
