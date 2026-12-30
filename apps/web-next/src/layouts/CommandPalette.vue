<script setup lang="ts">
import { ChevronRight, Globe, Moon, PanelLeftClose, Search, Sun } from '@lucide/vue';
import { type Component, computed, nextTick, ref, useId, watch } from 'vue';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { GainosOpticalIcon, type GainosOpticalIconName } from '@/assets/brand';
import { UiDialog } from '@/components/ui';
import { SHORTCUT_KEYS, useShortcuts } from '@/composables/useShortcuts';
import { loadLocaleMessages } from '@/i18n';
import { getCommandPaletteRoutes, resolveIdentityTier, ROUTES, type RouteSession } from '@/router/navigation';
import { useUiPrefsStore } from '@/stores/uiPrefs';

const open = defineModel<boolean>('open', { default: false });

const props = defineProps<{
  session: RouteSession | null;
}>();

const { t } = useI18n();
const router = useRouter();
const uiPrefs = useUiPrefsStore();

const listId = useId();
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
  'cmd-settings': 'settings',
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
      label: isZh ? t('commandPalette.actionSwitchLocaleToEn') : t('commandPalette.actionSwitchLocaleToZh'),
      group: t('commandPalette.groupQuickActions'),
      hint: isZh ? t('common.localeShortEn') : t('common.localeShortZh'),
      lucideIcon: Globe,
      dataGs: 'cmd-action-locale',
      run: async () => {
        const next = isZh ? 'en-US' : 'zh-CN';
        await loadLocaleMessages(next);
        uiPrefs.setLocale(next);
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

const shortcuts = computed<PaletteEntry[]>(() => {
  const tier = resolveIdentityTier(props.session);
  if (tier !== 'workspace_admin' && tier !== 'workspace_member') return [];
  const admin = tier === 'workspace_admin';
  return [
    { id: 'recent', label: t('actions.recentContacts'), path: ROUTES.CUSTOMERS, query: { view: 'recent' } },
    { id: 'lookups', label: admin ? t('actions.jumpApprovals') : t('actions.jumpContacts'),
      path: ROUTES.TODAY, query: { queue: admin ? 'approvals' : 'lookups' } },
    { id: 'handover', label: t('actions.jumpHandover'), path: ROUTES.TODAY, query: { queue: 'handovers' } },
    { id: 'drafts', label: t('actions.jumpDrafts'), path: ROUTES.INBOX, query: { tab: 'email', pane: 'drafts' } },
    { id: 'campaigns', label: t('actions.campaigns'), path: admin ? ROUTES.SETTINGS_STRATEGIES : ROUTES.TODAY,
      query: admin ? { tab: 'campaigns' } : { panel: 'campaigns' } },
  ].map(({ id, label, path, query }) => ({
    id, label, group: t('commandPalette.groupNavigation'), hint: '',
    opticalIcon: id === 'recent' ? 'customers' : id === 'drafts' ? 'inbox' : 'today', dataGs: 'cmd-' + id,
    run: () => { void router.push({ path, query }); },
  }));
});

const filteredEntries = computed<PaletteEntry[]>(() => {
  const all = [...routeEntries.value, ...shortcuts.value, ...quickActionEntries.value];
  const term = query.value.trim();
  const kw = term.toLowerCase();
  if (!kw) return all;
  const matches = all.filter((item) =>
    [item.label, item.hint, item.group].some(value => value.toLowerCase().includes(kw)),
  );
  // The destination owns its filters, pagination and access scope. No background bulk lookup.
  for (const item of routeEntries.value) {
    if (item.id !== 'cmd-customers' && item.id !== 'cmd-purchases') continue;
    matches.push({
      ...item,
      id: item.id + '-search', dataGs: item.dataGs + '-search', group: t('actions.searchGroup'),
      label: item.id === 'cmd-customers' ? t('actions.searchCustomers', { term }) : t('actions.searchProjects', { term }),
      run: () => { void router.push({ path: item.hint, query: { q: term } }); },
    });
  }
  return matches;
});

watch(() => open.value ? filteredEntries.value : null, (entries) => {
  if (!entries) return;
  selectedIndex.value = 0;
  document.getElementById(listId)?.scrollTo(0, 0);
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
  if (!open.value || !entry) return;
  open.value = false;
  await entry.run();
}

function handleKeyDown(event: KeyboardEvent) {
  if (!open.value || event.isComposing) return;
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
    return;
  } else {
    return;
  }
  void nextTick(() => {
    document.getElementById(listId + '-' + selectedIndex.value)?.scrollIntoView({ block: 'nearest' });
  });
}
</script>

<template>
  <UiDialog
    v-model:open="open"
    compact
    :title="t('commandPalette.title')"
    :description="t('actions.searchHint')"
  >
    <div class="space-y-3" data-gs="command-palette-body">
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
          maxlength="150"
          role="combobox"
          aria-autocomplete="list"
          :aria-label="t('commandPalette.title')"
          :aria-expanded="!!filteredEntries.length"
          :aria-controls="filteredEntries.length ? listId : undefined"
          :aria-activedescendant="filteredEntries.length ? listId + '-' + selectedIndex : undefined"
          @keydown="handleKeyDown"
          :placeholder="t('actions.searchTitle')"
          data-gs="command-palette-input"
          class="h-10 w-full rounded-sm border border-border-control bg-surface pl-9 pr-16 text-sm text-ink-primary placeholder:text-ink-muted"
        />
        <button
          type="button"
          class="absolute inset-y-1 right-2 px-1"
          :aria-label="t('common.close')"
          @click="open = false"
        >
          <kbd class="gs-kbd">Esc</kbd>
        </button>
      </div>

      <!-- 结果列表：导航项全部采用定制光学小 ICO + 暖杏选中态 -->
      <div
        v-if="filteredEntries.length > 0"
        :id="listId"
        role="listbox"
        :aria-label="t('commandPalette.title')"
        class="max-h-[min(52dvh,400px)] overflow-y-auto"
      >
        <template v-for="(entry, idx) in filteredEntries" :key="entry.id">
          <div
            v-if="entry.group !== filteredEntries[idx - 1]?.group"
            role="presentation"
            class="px-2 py-2 text-xs font-medium text-ink-muted"
            :class="{ 'mt-2 border-t border-border-subtle': idx > 0 }"
          >
            {{ entry.group }}
          </div>
          <button
            :id="listId + '-' + idx"
            type="button"
            role="option"
            tabindex="-1"
            :aria-selected="idx === selectedIndex"
            :data-gs="entry.dataGs"
            class="flex w-full items-center gap-3 rounded-sm px-3 py-2.5 text-left text-sm"
            :class="idx === selectedIndex ? 'bg-surface-active font-semibold' : 'hover:bg-surface-hover'"
            @pointermove="selectedIndex = idx"
            @mousedown.prevent
            @click="executeEntry(entry)"
          >
            <GainosOpticalIcon
              v-if="entry.opticalIcon"
              :name="entry.opticalIcon"
              :active="idx === selectedIndex"
              :size="18"
            />
            <component
              v-else-if="entry.lucideIcon"
              :is="entry.lucideIcon"
              class="size-4 shrink-0"
              :stroke-width="1.6"
            />
            <span class="min-w-0 flex-1 break-words">{{ entry.label }}</span>
            <kbd v-if="entry.lucideIcon" class="gs-kbd">{{ entry.hint }}</kbd>
            <ChevronRight v-else class="size-4 shrink-0 text-ink-muted" aria-hidden="true" />
          </button>
        </template>
      </div>

      <!-- 引导空态（绝不显示裸空列表） -->
      <div v-else class="gs-warm-tray px-4 py-7 text-center" data-gs="command-palette-empty">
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
