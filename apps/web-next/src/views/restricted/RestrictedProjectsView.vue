<script setup lang="ts">
import RestrictedSupplierPortals from './RestrictedSupplierPortals.vue';
import { useWriteIntent } from '@/composables/useWriteIntent';
import {
  AlertTriangle,
  Lock,
  RefreshCw,
  ShieldAlert,
} from '@lucide/vue';
import { useMutation, useQuery, useQueryClient } from '@tanstack/vue-query';
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  fetchEmployeeProjects,
  updateEmployeeProjectProgress,
  type RestrictedEmployeeProjectItem,
} from '@/api/domains/workspace';
import { ApiError } from '@/api/http';
import { isUnknownOutcomeError } from '@/utils/id';
import { queryKeys } from '@/api/query-keys';
import { atelierMedia } from '@/assets/generated';
import { toast, UiButton, UiDrawer } from '@/components/ui';

const write = useWriteIntent();
const { t } = useI18n();
const queryClient = useQueryClient();

const cursor = ref<string | undefined>(undefined);
const projectsQuery = useQuery({
  queryKey: computed(() => queryKeys.restricted.projects({ cursor: cursor.value })),
  queryFn: ({ signal }) => fetchEmployeeProjects({ cursor: cursor.value }, signal),
});

const items = computed(() => projectsQuery.data.value?.items ?? []);
const total = computed(() => projectsQuery.data.value?.total ?? 0);
const nextCursor = computed(() => projectsQuery.data.value?.nextCursor ?? null);

const scopeLabel = computed(() => {
  const scope = projectsQuery.data.value?.scope;
  if (scope === 'enterprise') return t('restricted.projects.scopeEnterprise');
  if (scope === 'department') return t('restricted.projects.scopeDepartment');
  return t('restricted.projects.scopeSelf');
});

function isLocked(item: RestrictedEmployeeProjectItem): boolean {
  const lower = item.state.toLowerCase();
  return !item.canEdit || lower === 'won' || lower === 'lost';
}

function stateDotClass(state: string): string {
  const lower = state.toLowerCase();
  if (lower === 'won') return 'gs-dot gs-dot-pine';
  if (lower === 'lost') return 'gs-dot gs-dot-neutral';
  return 'gs-dot gs-dot-maritime';
}

function stateLabel(state: string): string {
  const lower = state.toLowerCase();
  if (lower === 'won') return t('restricted.projects.stateWon');
  if (lower === 'lost') return t('restricted.projects.stateLost');
  if (lower === 'accepted') return t('restricted.projects.stateAccepted');
  if (lower === 'quoted') return t('restricted.projects.stateQuoted');
  if (lower === 'pending' || lower === 'not_started') return t('restricted.projects.statePending');
  if (!lower || lower === 'active' || lower === 'in_progress') return t('restricted.projects.stateActive');
  return state;
}

// ── 更新推进抽屉（兼容 409 PURCHASE_VERSION_CONFLICT 保留草稿合并） ──
const drawerOpen = ref(false);
const editingItem = ref<RestrictedEmployeeProjectItem | null>(null);
const draftNextStep = ref('');
const drawerError = ref('');
const versionConflict = ref(false);

function openEdit(item: RestrictedEmployeeProjectItem) {
  if (!canOpenEdit(item)) return;
  if (writeUnresolved.value) {
    // Reopen the original draft for a retry with the same command ID.
    drawerOpen.value = true;
    return;
  }
  editingItem.value = item;
  draftNextStep.value = item.nextStep ?? '';
  drawerError.value = '';
  versionConflict.value = false;
  drawerOpen.value = true;
}

const updateMutation = useMutation({
  mutationFn: (input: Omit<Parameters<typeof updateEmployeeProjectProgress>[0], 'commandId'>) =>
    write(`project:${input.projectId}`, input, (body, commandId) =>
      updateEmployeeProjectProgress({ ...body, commandId })),
  onSuccess: async () => {
    toast.success(t('restricted.projects.saveSuccess'));
    drawerOpen.value = false;
    editingItem.value = null;
    versionConflict.value = false;
    await queryClient.invalidateQueries({ queryKey: queryKeys.restricted.all });
  },
  onError: (err) => {
    if (err instanceof ApiError && err.status === 409 && err.code === 'PURCHASE_VERSION_CONFLICT') {
      versionConflict.value = true;
      drawerError.value = '';
    } else if (err instanceof ApiError) {
      drawerError.value = err.message || t('common.unknownError');
    } else {
      drawerError.value = t('common.networkError');
    }
  },
});

const writeUnresolved = computed(() =>
  updateMutation.isError.value && isUnknownOutcomeError(updateMutation.error.value),
);

function canOpenEdit(item: RestrictedEmployeeProjectItem): boolean {
  if (isLocked(item) || updateMutation.isPending.value) return false;
  if (writeUnresolved.value) return !drawerOpen.value && editingItem.value?.id === item.id;
  if (!drawerOpen.value) return true;
  return editingItem.value?.id !== item.id && draftNextStep.value === (editingItem.value?.nextStep ?? '');
}

function handleSaveProgress() {
  if (!editingItem.value || updateMutation.isPending.value) return;
  drawerError.value = '';
  const trimmed = draftNextStep.value.trim();
  if (trimmed.length < 1 || trimmed.length > 500) {
    drawerError.value = t('restricted.projects.validationRequired');
    return;
  }

  updateMutation.mutate({
    projectId: editingItem.value.id,
    version: editingItem.value.version,
    nextStep: trimmed,
  });
}

async function reloadConflictedItem() {
  if (!editingItem.value) return;
  const targetId = editingItem.value.id;
  const result = await projectsQuery.refetch();
  if (editingItem.value?.id !== targetId || !versionConflict.value) return;
  const latest = result.data?.items.find((row) => row.id === targetId);
  if (latest) {
    editingItem.value = latest;
    versionConflict.value = false;
  }
}
</script>

<template>
  <section
    class="grid min-w-0 gap-5 md:[&>.gs-split-inspector]:sticky md:[&>.gs-split-inspector]:top-[54px] md:[&>.gs-split-inspector]:h-[calc(100dvh-74px)] md:[&>.gs-split-inspector]:self-start"
    :class="drawerOpen ? 'md:grid-cols-[minmax(0,1fr)_minmax(320px,38%)]' : 'grid-cols-1'"
    data-gs="restricted-projects-page"
  >
    <div class="min-w-0 space-y-5">
    <!-- 页头工具条（无任何导出按钮） -->
    <div class="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 class="font-display text-[22px] font-semibold tracking-[-0.025em] text-ink-primary">
          {{ t('restricted.projects.title') }}
        </h1>
        <p class="mt-1 text-[13px] text-ink-muted">
          {{ t('restricted.projects.subtitle') }}
        </p>
      </div>

      <div class="flex flex-wrap items-center gap-2.5 text-xs text-ink-secondary">
        <span v-if="projectsQuery.data.value" class="inline-flex items-center gap-1.5">
          <span class="gs-dot gs-dot-neutral" />
          <span>{{ t('restricted.projects.scopeLabel') }}：{{ scopeLabel }}</span>
        </span>
        <span
          v-if="projectsQuery.data.value"
          class="gs-tabular inline-flex items-center gap-1.5 font-mono text-ink-primary"
        >
          <span class="gs-dot gs-dot-maritime" />
          <span>{{ t('restricted.projects.totalCount', { count: total }) }}</span>
        </span>
        <UiButton
          variant="outline"
          size="xs"
          :disabled="projectsQuery.isFetching.value"
          data-gs="restricted-projects-refresh"
          @click="projectsQuery.refetch()"
        >
          <RefreshCw
            class="h-3.5 w-3.5"
            :class="projectsQuery.isFetching.value ? 'animate-spin' : ''"
            :stroke-width="1.65"
          />
          <span>{{ t('common.refresh') }}</span>
        </UiButton>
      </div>
    </div>

    <RestrictedSupplierPortals />

    <!-- 加载骨架 -->
    <div v-if="projectsQuery.isPending.value" class="space-y-3 py-2">
      <div v-for="n in 4" :key="n" class="h-12 w-full rounded-xl bg-shell" />
    </div>

    <!-- 接口报错 -->
    <div v-else-if="projectsQuery.isError.value" class="gs-panel-cinnabar space-y-3 p-5">
      <div class="flex items-start gap-2.5 text-sm">
        <ShieldAlert class="mt-0.5 h-4 w-4 shrink-0 text-cinnabar-accent" :stroke-width="1.75" />
        <span>{{ projectsQuery.error.value?.message || t('common.unknownError') }}</span>
      </div>
      <UiButton variant="outline" size="xs" @click="projectsQuery.refetch()">
        <RefreshCw class="h-3.5 w-3.5" :stroke-width="1.75" />
        <span>{{ t('common.retry') }}</span>
      </UiButton>
    </div>

    <!-- 空态：Nano Banana 3D 精密安全印章静物（丝绸浅灰无缝融合 / 深色微光展框） -->
    <div
      v-else-if="items.length === 0"
      class="flex flex-col items-center justify-center rounded-2xl bg-shell px-6 py-14 text-center dark:border dark:border-border-subtle"
      data-gs="restricted-projects-empty"
    >
      <div class="flex justify-center">
        <img
          :src="atelierMedia.emptySecurity"
          :alt="t('restricted.projects.emptyTitle')"
          class="gs-studio-blend-light mx-auto h-44 w-auto object-contain select-none sm:h-48 dark:rounded-xl dark:brightness-[0.84] dark:contrast-[1.06]"
        />
      </div>
      <h2 class="mt-5 font-display text-[17px] font-semibold tracking-[-0.02em] text-ink-primary">
        {{ t('restricted.projects.emptyTitle') }}
      </h2>
      <p class="mt-2 max-w-[44ch] text-sm leading-[1.6] text-ink-secondary">
        {{ t('restricted.projects.emptyDesc') }}
      </p>
      <p class="mt-1.5 text-xs text-ink-muted">
        {{ t('restricted.projects.emptyHint') }}
      </p>
    </div>

    <!-- 桌面高密度极净表格 + 移动端无框列表 -->
    <template v-else>
      <div class="hidden overflow-x-auto md:block">
        <table class="w-full min-w-[530px] border-collapse text-left">
          <thead class="gs-table-head">
            <tr>
              <th class="px-3 py-3">{{ t('restricted.projects.colTitle') }}</th>
              <th class="w-32 px-3 py-3">{{ t('restricted.projects.colState') }}</th>
              <th class="px-3 py-3">{{ t('restricted.projects.colNextStep') }}</th>
              <th class="w-36 px-3 py-3 text-right">{{ t('restricted.projects.colAction') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="item in items"
              :key="item.id"
              class="gs-table-row"
              :class="{ 'gs-row-selected': drawerOpen && editingItem?.id === item.id }"
              :data-gs="`restricted-project-row-${item.id}`"
            >
              <td class="px-3 py-3.5">
                <p class="text-[13px] font-semibold text-ink-primary">{{ item.title }}</p>
                <p class="gs-tabular mt-0.5 font-mono text-[11px] text-ink-muted">
                  #{{ item.id.slice(0, 8) }}
                </p>
              </td>
              <td class="px-3 py-3.5">
                <span class="inline-flex items-center gap-2 text-xs font-medium text-ink-primary">
                  <span :class="stateDotClass(item.state)" />
                  <span>{{ stateLabel(item.state) }}</span>
                </span>
              </td>
              <td class="px-3 py-3.5 break-words text-[13px] leading-[1.55] text-ink-secondary">
                {{ item.nextStep || '—' }}
              </td>
              <td class="px-3 py-3.5 text-right">
                <span
                  v-if="isLocked(item)"
                  class="inline-flex items-center gap-1 text-xs text-ink-muted"
                >
                  <Lock class="h-3 w-3" :stroke-width="1.6" />
                  <span>{{ t('restricted.projects.readOnlyTag') }}</span>
                </span>
                <UiButton
                  v-else
                  variant="outline"
                  size="xs"
                  :aria-expanded="drawerOpen && editingItem?.id === item.id"
                  :disabled="!canOpenEdit(item)"
                  :data-gs="`restricted-project-edit-${item.id}`"
                  @click="openEdit(item)"
                >
                  {{ t('restricted.projects.editAction') }}
                </UiButton>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- 移动端极净列表 -->
      <div class="gs-clean-list divide-y divide-border-subtle rounded-xl border border-border-subtle bg-surface md:hidden">
        <article
          v-for="item in items"
          :key="item.id"
          class="space-y-2.5 p-4"
        >
          <div class="flex items-start justify-between gap-2">
            <div>
              <h2 class="text-sm font-semibold text-ink-primary">{{ item.title }}</h2>
              <p class="gs-tabular mt-0.5 font-mono text-[11px] text-ink-muted">
                #{{ item.id.slice(0, 8) }}
              </p>
            </div>
            <span class="inline-flex shrink-0 items-center gap-1.5 text-xs font-medium text-ink-primary">
              <span :class="stateDotClass(item.state)" />
              <span>{{ stateLabel(item.state) }}</span>
            </span>
          </div>

          <p class="gs-tray p-3 break-words text-[13px] leading-[1.55] text-ink-secondary">
            {{ item.nextStep || '—' }}
          </p>

          <div class="flex justify-end">
            <span v-if="isLocked(item)" class="inline-flex items-center gap-1 text-xs text-ink-muted">
              <Lock class="h-3 w-3" :stroke-width="1.6" />
              <span>{{ t('restricted.projects.readOnlyTag') }}</span>
            </span>
            <UiButton v-else variant="primary" size="xs" :disabled="!canOpenEdit(item)" @click="openEdit(item)">
              {{ t('restricted.projects.editAction') }}
            </UiButton>
          </div>
        </article>
      </div>

      <div v-if="nextCursor" class="flex justify-center pt-2">
        <UiButton variant="outline" size="sm" :disabled="drawerOpen" @click="cursor = nextCursor">
          {{ t('restricted.projects.loadMore') }}
        </UiButton>
      </div>
    </template>

    </div>
    <!-- Reka UI 推进编辑抽屉（统一使用受控 UiDrawer） -->
    <UiDrawer
      docked
      v-model:open="drawerOpen"
      :title="t('restricted.projects.drawerTitle')"
      :description="`${editingItem?.title ?? ''} · ${t('restricted.projects.drawerDesc')}`"
    >
      <div class="space-y-4" data-gs="restricted-project-drawer">
        <div v-if="versionConflict" role="alert" class="gs-panel-brass space-y-2.5 p-3.5 text-[13px]">
          <div class="flex items-start gap-2">
            <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-brass-accent" :stroke-width="1.75" />
            <div>
              <p class="font-semibold">{{ t('restricted.projects.conflictTitle') }}</p>
              <p class="mt-0.5 text-xs">{{ t('restricted.projects.conflictDesc') }}</p>
            </div>
          </div>
          <UiButton variant="outline" size="xs" @click="reloadConflictedItem">
            <RefreshCw class="h-3.5 w-3.5" :stroke-width="1.75" />
            <span>{{ t('restricted.projects.conflictRefresh') }}</span>
          </UiButton>
        </div>

        <div v-if="drawerError" role="alert" class="gs-panel-cinnabar px-3.5 py-2.5 text-[13px]">
          {{ drawerError }}
        </div>

        <div class="space-y-1.5">
          <div class="flex items-center justify-between text-[13px]">
            <label for="project-next-step" class="font-medium text-ink-primary">
              {{ t('restricted.projects.nextStepLabel') }}
            </label>
            <span
              class="gs-tabular font-mono text-xs"
              :class="draftNextStep.trim().length > 500 ? 'text-cinnabar-accent' : 'text-ink-muted'"
            >
              {{ t('restricted.projects.charCount', { count: draftNextStep.trim().length }) }}
            </span>
          </div>
          <textarea
            id="project-next-step"
            v-model="draftNextStep"
            rows="6"
            maxlength="500"
            :placeholder="t('restricted.projects.nextStepPlaceholder')"
            data-gs="restricted-project-next-step-input"
            class="w-full rounded-[10px] border border-border-default bg-surface px-3.5 py-2.5 text-sm leading-[1.55] text-ink-primary shadow-level-1 placeholder:text-ink-muted focus-visible:border-brand-primary focus-visible:outline-none"
          />
        </div>
      </div>

      <template #footer>
        <UiButton variant="outline" size="sm" @click="drawerOpen = false">
          {{ t('common.cancel') }}
        </UiButton>
        <UiButton
          variant="primary"
          size="sm"
          :loading="updateMutation.isPending.value"
          data-gs="restricted-project-save"
          @click="handleSaveProgress"
        >
          {{ updateMutation.isPending.value ? t('common.saving') : t('common.save') }}
        </UiButton>
      </template>
    </UiDrawer>
  </section>
</template>
