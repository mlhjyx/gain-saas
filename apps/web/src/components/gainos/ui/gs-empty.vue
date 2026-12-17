<script lang="ts" setup>
/**
 * 统一空态（PR-UI1）：基于 AntDV Empty 薄封装，以克制线条图标替换默认插画。
 * 保持 props（title / description / simple）与 #actions / #icon 槽位完全向后兼容。
 */
import { Inbox } from '@vben/icons';
import { Empty } from 'ant-design-vue';

defineOptions({ name: 'GsEmpty' });

defineProps<{ description?: string; simple?: boolean; title?: string }>();
</script>

<template>
  <Empty
    :class="{ 'gs-empty--simple': simple }"
    :image-style="{ height: 'auto', marginBottom: '4px' }"
    class="gs-empty"
    data-gs="empty"
  >
    <template #image>
      <span aria-hidden="true" class="gs-empty__icon">
        <slot name="icon">
          <Inbox :size="simple ? 16 : 18" />
        </slot>
      </span>
    </template>
    <template #description>
      <p v-if="title" class="gs-empty__title">{{ title }}</p>
      <p v-if="description" class="gs-empty__desc">{{ description }}</p>
    </template>
    <div v-if="$slots.actions" class="gs-empty__actions">
      <slot name="actions"></slot>
    </div>
  </Empty>
</template>

<style scoped>
.gs-empty {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
  margin-inline: 0;
  padding: 40px 16px;
  text-align: center;
}

.gs-empty--simple {
  padding: 24px 16px;
}

.gs-empty__icon {
  display: inline-grid;
  place-items: center;
  width: 38px;
  height: 38px;
  border: 1px solid var(--gs-border);
  border-radius: 10px;
  background: var(--gs-surface-2);
  color: var(--gs-fg-subtle);
}

.gs-empty--simple .gs-empty__icon {
  width: 32px;
  height: 32px;
  border-radius: 8px;
}

.gs-empty__title {
  margin: 0;
  color: var(--gs-fg);
  font-size: 14px;
  line-height: 20px;
  font-weight: 500;
}

.gs-empty__desc {
  margin: 6px 0 0;
  max-width: 420px;
  color: var(--gs-fg-muted);
  font-size: 13px;
  line-height: 20px;
}

.gs-empty__actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 8px;
  margin-top: 4px;
}
</style>
