<script setup lang="ts">
import { useQuery } from '@tanstack/vue-query';
import { Layers, RefreshCw } from '@lucide/vue';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import {
  resolveVerticalPackEcho,
  sameVerticalPackSnapshot,
  toVerticalPackSnapshot,
  verticalPackOptionKey,
  verticalPacksApi,
  type VerticalPackArchetypeMode,
  type VerticalPackItem,
  type VerticalPackSnapshot,
} from '@/api/domains/vertical-packs';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { UiBadge, UiButton, UiSelect, type SelectOption } from '@/components/ui';

const NONE_OPTION_VALUE = '__none__';

const model = defineModel<VerticalPackSnapshot | null>({ default: null });

const props = withDefaults(
  defineProps<{
    mode?: 'select' | 'readonly';
    snapshot?: VerticalPackSnapshot | null;
    disabled?: boolean;
    enabled?: boolean;
    compact?: boolean;
  }>(),
  {
    mode: 'select',
    snapshot: null,
    disabled: false,
    enabled: true,
    compact: false,
  },
);

const { t } = useI18n();

const packsQuery = useQuery({
  queryKey: queryKeys.sourcing.verticalPacks(),
  queryFn: ({ signal }) => verticalPacksApi.list(signal),
  enabled: computed(() => props.enabled),
  staleTime: 30_000,
  retry: false,
});

const catalogItems = computed<VerticalPackItem[]>(() => packsQuery.data.value?.items ?? []);

function archetypeLabel(mode: VerticalPackArchetypeMode): string {
  switch (mode) {
    case 'engineering_spec':
      return t('sourcing.verticalPack.archetypeEngineering');
    case 'cultural_provenance':
      return t('sourcing.verticalPack.archetypeCultural');
    default: {
      const _exhaustive: never = mode;
      return _exhaustive;
    }
  }
}

function shortDigest(digest: string): string {
  if (digest.length <= 16) return digest;
  return `${digest.slice(0, 8)}…${digest.slice(-6)}`;
}

const isHistoricalSelection = computed(() => {
  const current = model.value;
  if (!current) return false;
  return !catalogItems.value.some((item) => sameVerticalPackSnapshot(item, current));
});

const selectOptions = computed<SelectOption[]>(() => {
  const base: SelectOption[] = [
    {
      value: NONE_OPTION_VALUE,
      label: t('sourcing.verticalPack.noneOption'),
    },
  ];
  for (const item of catalogItems.value) {
    base.push({
      value: verticalPackOptionKey(item),
      label: t('sourcing.verticalPack.optionLabel', {
        title: item.title,
        profileId: item.profileId,
        version: item.version,
      }),
    });
  }
  if (model.value && isHistoricalSelection.value) {
    base.push({
      value: verticalPackOptionKey(model.value),
      label: t('sourcing.verticalPack.historicalOptionLabel', {
        packKey: model.value.packKey,
        profileId: model.value.profileId,
        version: model.value.version,
      }),
    });
  }
  return base;
});

const selectedOptionValue = computed<string>({
  get: () => (model.value ? verticalPackOptionKey(model.value) : NONE_OPTION_VALUE),
  set: (nextKey: string) => {
    if (!nextKey || nextKey === NONE_OPTION_VALUE) {
      model.value = null;
      return;
    }
    if (model.value && verticalPackOptionKey(model.value) === nextKey) {
      return;
    }
    const found = catalogItems.value.find((item) => verticalPackOptionKey(item) === nextKey);
    if (found) {
      model.value = toVerticalPackSnapshot(found);
    }
  },
});

const activeSnapshot = computed<VerticalPackSnapshot | null>(() =>
  props.mode === 'readonly' ? props.snapshot ?? null : model.value,
);

const resolvedEcho = computed(() =>
  resolveVerticalPackEcho(activeSnapshot.value, catalogItems.value),
);

const loadErrorMessage = computed<string>(() => {
  const err = packsQuery.error.value;
  if (err instanceof ApiError && err.status === 403) {
    return err.userCopy?.title || t('sourcing.verticalPack.forbiddenError');
  }
  if (err instanceof ApiError && err.userCopy?.title) {
    return err.userCopy.title;
  }
  return t('sourcing.verticalPack.loadError');
});
</script>

<template>
  <!-- 只读回显模式（计划或运行服务端快照，可空） -->
  <div
    v-if="mode === 'readonly'"
    data-gs="sourcing-vertical-pack-echo"
    :class="compact ? 'inline-flex flex-wrap items-center gap-1.5 text-xs' : 'rounded-md border border-border-subtle bg-shell px-3 py-2.5 text-xs space-y-1.5'"
  >
    <template v-if="resolvedEcho">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <span class="inline-flex items-center gap-1.5 font-medium text-ink-primary">
          <Layers class="size-3.5 shrink-0 text-brand-vivid" aria-hidden="true" />
          <span>{{ resolvedEcho.matchedItem?.title ?? resolvedEcho.snapshot.packKey }}</span>
        </span>
        <div class="flex flex-wrap items-center gap-1.5">
          <UiBadge v-if="resolvedEcho.matchedItem" tone="info">
            {{ archetypeLabel(resolvedEcho.matchedItem.archetypeMode) }}
          </UiBadge>
          <UiBadge tone="neutral">
            {{ t('sourcing.verticalPack.versionBadge', { version: resolvedEcho.snapshot.version }) }}
          </UiBadge>
        </div>
      </div>
      <div
        v-if="!compact"
        class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-secondary"
      >
        <span>{{ t('sourcing.verticalPack.packKeyLabel') }} · {{ resolvedEcho.snapshot.packKey }}</span>
        <span>{{ t('sourcing.verticalPack.profileLabel') }} · {{ resolvedEcho.snapshot.profileId }}</span>
        <span
          class="font-mono text-ink-muted"
          :title="resolvedEcho.snapshot.digest"
          data-gs="sourcing-vertical-pack-digest"
        >
          {{ t('sourcing.verticalPack.digestLabel') }} · {{ shortDigest(resolvedEcho.snapshot.digest) }}
        </span>
        <span v-if="resolvedEcho.catalogUpdated" class="text-brass-ink">
          {{ t('sourcing.verticalPack.snapshotPinnedHint') }}
        </span>
      </div>
      <span
        v-else
        class="font-mono text-[11px] text-ink-muted"
        :title="resolvedEcho.snapshot.digest"
        data-gs="sourcing-vertical-pack-digest"
      >
        {{ resolvedEcho.snapshot.profileId }} · {{ shortDigest(resolvedEcho.snapshot.digest) }}
      </span>
    </template>
    <div v-else-if="!compact" class="flex items-center justify-between gap-2 text-ink-muted" data-gs="sourcing-vertical-pack-echo-empty">
      <span class="inline-flex items-center gap-1.5">
        <Layers class="size-3.5 shrink-0" aria-hidden="true" />
        <span>{{ t('sourcing.verticalPack.echoNone') }}</span>
      </span>
    </div>
  </div>

  <!-- 交互选择模式（生成新查询计划前选择行业包） -->
  <div v-else class="space-y-2" data-gs="sourcing-vertical-pack-selector">
    <div class="flex items-center justify-between gap-2">
      <span class="inline-flex items-center gap-1.5 text-xs font-medium text-ink-secondary">
        <Layers class="size-3.5 text-brand-vivid" aria-hidden="true" />
        {{ t('sourcing.verticalPack.label') }}
      </span>
      <span class="text-[11px] text-ink-muted">
        {{ t('sourcing.verticalPack.optionalHint') }}
      </span>
    </div>

    <div
      v-if="packsQuery.isPending.value"
      class="h-9 w-full animate-pulse rounded-sm bg-surface-subtle"
      data-gs="sourcing-vertical-pack-loading"
    />

    <div
      v-else-if="packsQuery.isError.value"
      class="gs-panel-cinnabar flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-xs"
      role="alert"
      data-gs="sourcing-vertical-pack-error"
    >
      <span>{{ loadErrorMessage }}</span>
      <UiButton
        variant="outline"
        size="xs"
        :disabled="disabled"
        data-gs="sourcing-vertical-pack-retry-btn"
        @click="packsQuery.refetch()"
      >
        <RefreshCw class="size-3.5" />
        {{ t('sourcing.verticalPack.retryBtn') }}
      </UiButton>
    </div>

    <template v-else>
      <div
        v-if="catalogItems.length === 0 && !model"
        class="rounded-sm border border-border-subtle bg-shell px-3 py-2 text-xs space-y-0.5"
        data-gs="sourcing-vertical-pack-empty"
      >
        <p class="font-medium text-ink-primary">{{ t('sourcing.verticalPack.emptyTitle') }}</p>
        <p class="text-ink-muted">{{ t('sourcing.verticalPack.emptyDesc') }}</p>
      </div>

      <UiSelect
        v-else
        v-model="selectedOptionValue"
        :disabled="disabled"
        :options="selectOptions"
        :placeholder="t('sourcing.verticalPack.placeholder')"
        class="h-9 w-full"
        data-gs="sourcing-vertical-pack-select"
      />

      <div
        v-if="resolvedEcho"
        class="rounded-sm border border-border-subtle bg-shell px-3 py-2 text-xs space-y-1"
        data-gs="sourcing-vertical-pack-selected"
      >
        <div class="flex flex-wrap items-center justify-between gap-2">
          <strong class="font-medium text-ink-primary">
            {{ resolvedEcho.matchedItem?.title ?? resolvedEcho.snapshot.packKey }}
          </strong>
          <div class="flex flex-wrap items-center gap-1.5">
            <UiBadge v-if="resolvedEcho.matchedItem" tone="info">
              {{ archetypeLabel(resolvedEcho.matchedItem.archetypeMode) }}
            </UiBadge>
            <UiBadge tone="neutral">
              {{ t('sourcing.verticalPack.versionBadge', { version: resolvedEcho.snapshot.version }) }}
            </UiBadge>
          </div>
        </div>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-ink-secondary">
          <span>{{ t('sourcing.verticalPack.packKeyLabel') }} · {{ resolvedEcho.snapshot.packKey }}</span>
          <span>{{ t('sourcing.verticalPack.profileLabel') }} · {{ resolvedEcho.snapshot.profileId }}</span>
          <span
            class="font-mono text-ink-muted"
            :title="resolvedEcho.snapshot.digest"
            data-gs="sourcing-vertical-pack-selected-digest"
          >
            {{ t('sourcing.verticalPack.digestLabel') }} · {{ shortDigest(resolvedEcho.snapshot.digest) }}
          </span>
        </div>
      </div>
    </template>
  </div>
</template>
