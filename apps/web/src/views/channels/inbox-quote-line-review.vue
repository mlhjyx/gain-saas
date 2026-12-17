<script setup lang="ts">
import { computed, onScopeDispose, ref, watch } from 'vue';
import { useUserStore } from '@vben/stores';
import { Alert, Button, Input, Tag } from 'ant-design-vue';
import { getActivePinia } from 'pinia';

import {
  isQuoteLineReviewEnabled,
  parseQuoteLineReview,
  type LineReviewEnv,
  type LineReviewStatus,
} from './quote-line-review';

type StatusFilter = 'all' | 'conflicts' | LineReviewStatus;

const props = defineProps<{
  conversationId: string;
  channelAccountId?: string | null;
  knownModels: string[];
  workspaceKey?: string;
  env?: LineReviewEnv;
}>();

const featureEnabled = computed(() => isQuoteLineReviewEnabled(props.env));
const userStore = getActivePinia() ? useUserStore() : null;

const open = ref(false);
const pastedText = ref('');
const statusFilter = ref<StatusFilter>('all');

const workspaceScopeKey = computed(() => {
  if (props.workspaceKey !== undefined) return props.workspaceKey;
  const info = userStore?.userInfo as { userId?: string; workspaceId?: string } | null | undefined;
  return `${info?.workspaceId ?? ''}::${info?.userId ?? ''}`;
});

const scopeKey = computed(() =>
  JSON.stringify([workspaceScopeKey.value, props.conversationId, props.channelAccountId ?? '']),
);

function resetState() {
  open.value = false;
  pastedText.value = '';
  statusFilter.value = 'all';
}

watch(
  scopeKey,
  (next, prev) => {
    if (prev !== undefined && next !== prev) {
      resetState();
    }
  },
  { flush: 'sync' },
);

onScopeDispose(resetState);

const review = computed(() => parseQuoteLineReview(pastedText.value, props.knownModels));

const filteredRows = computed(() => {
  if (statusFilter.value === 'all') return review.value.rows;
  if (statusFilter.value === 'conflicts') {
    return review.value.rows.filter((row) => row.conflicts.length > 0);
  }
  return review.value.rows.filter((row) => row.status === statusFilter.value);
});

function toggleOpen() {
  if (!featureEnabled.value) return;
  open.value = !open.value;
}

function clearInput() {
  pastedText.value = '';
  statusFilter.value = 'all';
}

function statusMeta(status: LineReviewStatus): { color: string; label: string } {
  if (status === 'matched') return { color: 'success', label: '已匹配（待核实）' };
  if (status === 'needs_confirm') return { color: 'warning', label: '需确认' };
  return { color: 'default', label: '暂不匹配' };
}
</script>

<template>
  <section
    v-if="featureEnabled"
    class="grid gap-2 rounded-xl border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3 text-xs"
    data-gs="quote-line-review"
  >
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex flex-wrap items-center gap-1.5">
        <strong class="text-[var(--gs-fg)]">逐行核对辅助</strong>
        <Tag color="blue">本地隔离 · 仅人审</Tag>
      </div>
      <Button
        size="small"
        :aria-expanded="open"
        data-gs="quote-line-review-toggle"
        @click="toggleOpen"
      >
        {{ open ? '收起核对' : '展开核对' }}
      </Button>
    </div>

    <div v-if="open" class="grid gap-2.5">
      <Alert
        type="info"
        show-icon
        message="仅本地核对用户主动粘贴的纯文本或 TSV 行，完整保留原文、编号、未匹配项与冲突；不读取真实附件、不调用模型、不缓存本地、不自动建单或覆盖草稿、不触发发送且不改变价格与审批权限。"
      />

      <div class="text-[11px] text-[var(--gs-fg-muted)]">
        <span v-if="review.knownModels.length">
          当前仅对照本会话可见报价型号（{{ review.knownModels.length }}）：{{ review.knownModels.join(' / ') }}
        </span>
        <span v-else>
          当前会话暂无可对照报价型号，所有粘贴行均会保留原文并标为暂不匹配或需确认。
        </span>
      </div>

      <Input.TextArea
        v-model:value="pastedText"
        :rows="5"
        data-gs="quote-line-review-input"
        placeholder="主动粘贴纯文本或制表符（TSV）多行采购清单；空行外每行都会保留行号与原文，未匹配行绝不丢弃。"
      />

      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-1" data-gs="quote-line-review-counts">
          <Tag>总计 {{ review.rows.length }} 行</Tag>
          <Tag color="success">已匹配 {{ review.matchedCount }}</Tag>
          <Tag color="warning">需确认 {{ review.needsConfirmCount }}</Tag>
          <Tag>暂不匹配 {{ review.unmatchedCount }}</Tag>
          <Tag v-if="review.conflictRowCount" color="error">冲突/异常 {{ review.conflictRowCount }}</Tag>
        </div>
        <Button
          size="small"
          :disabled="!pastedText"
          data-gs="quote-line-review-clear"
          @click="clearInput"
        >
          清空输入
        </Button>
      </div>

      <div v-if="review.headerLine" class="rounded border border-[var(--gs-border)] bg-[var(--gs-surface)] px-2 py-1 text-[11px] text-[var(--gs-fg-muted)]">
        表头原文（第 {{ review.headerLine.lineNumber }} 行，已保留）：{{ review.headerLine.rawLine }}
      </div>

      <template v-if="review.rows.length">
        <div class="flex flex-wrap items-center gap-1">
          <Button
            size="small"
            :type="statusFilter === 'all' ? 'primary' : 'default'"
            @click="statusFilter = 'all'"
          >
            全部 ({{ review.rows.length }})
          </Button>
          <Button
            size="small"
            :type="statusFilter === 'matched' ? 'primary' : 'default'"
            @click="statusFilter = 'matched'"
          >
            已匹配 ({{ review.matchedCount }})
          </Button>
          <Button
            size="small"
            :type="statusFilter === 'needs_confirm' ? 'primary' : 'default'"
            @click="statusFilter = 'needs_confirm'"
          >
            需确认 ({{ review.needsConfirmCount }})
          </Button>
          <Button
            size="small"
            :type="statusFilter === 'unmatched' ? 'primary' : 'default'"
            @click="statusFilter = 'unmatched'"
          >
            暂不匹配 ({{ review.unmatchedCount }})
          </Button>
          <Button
            v-if="review.conflictRowCount"
            size="small"
            :type="statusFilter === 'conflicts' ? 'primary' : 'default'"
            @click="statusFilter = 'conflicts'"
          >
            仅看冲突 ({{ review.conflictRowCount }})
          </Button>
        </div>

        <div class="grid gap-2" data-gs="quote-line-review-rows">
          <div
            v-for="row in filteredRows"
            :key="row.lineNumber"
            class="grid gap-1 rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface)] p-2"
            data-gs="quote-line-review-row"
          >
            <div class="flex flex-wrap items-center justify-between gap-1">
              <div class="flex flex-wrap items-center gap-1">
                <strong class="tabular-nums text-[var(--gs-fg)]">第 {{ row.lineNumber }} 行</strong>
                <Tag v-if="row.itemNumber">编号 {{ row.itemNumber }}</Tag>
                <Tag>{{ row.format === 'tsv' ? 'TSV' : '纯文本' }}</Tag>
                <Tag :color="statusMeta(row.status).color">{{ statusMeta(row.status).label }}</Tag>
                <Tag v-if="row.conflicts.length" color="error">
                  冲突/待核 ({{ row.conflicts.length }})
                </Tag>
              </div>
              <span v-if="row.conflictWithLines.length" class="text-[11px] text-[var(--gs-fg-muted)]">
                关联冲突行：第 {{ row.conflictWithLines.join('、') }} 行
              </span>
            </div>

            <div class="grid gap-0.5 text-[var(--gs-fg-2)]">
              <div>
                型号：{{ row.model ?? '未识别（保留原文）' }}
                · 数量：{{ row.quantityRaw ? `${row.quantityRaw}${row.unit ? ` ${row.unit}` : ''}` : '待核' }}
              </div>
              <div v-if="row.matchedModels.length">
                对照候选：{{ row.matchedModels.join(' / ') }}
              </div>
              <div v-if="row.specTokens.length || row.priceHint">
                摘录线索：{{ [...row.specTokens, ...(row.priceHint ? [row.priceHint] : [])].join(' · ') }}
              </div>
              <div v-if="row.reasons.length" class="text-[11px] text-[var(--gs-fg-muted)]">
                核对提示：{{ row.reasons.join('；') }}
              </div>
            </div>

            <div class="rounded border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-2 py-1 font-mono text-[11px] break-all text-[var(--gs-fg)]">
              原文：{{ row.rawLine }}
            </div>
          </div>
        </div>
      </template>

      <details
        v-if="review.rawText.trim()"
        class="rounded border border-[var(--gs-border)] bg-[var(--gs-surface)] px-2 py-1.5 text-[11px] text-[var(--gs-fg-muted)]"
      >
        <summary class="cursor-pointer font-medium text-[var(--gs-fg)]">
          查看完整粘贴原文（共 {{ review.totalLines }} 行，空行 {{ review.blankLines }} 行）
        </summary>
        <pre class="m-0 mt-1.5 whitespace-pre-wrap break-all font-mono text-[11px] text-[var(--gs-fg)]">{{ review.rawText }}</pre>
      </details>

      <p v-if="!review.rows.length" class="m-0 text-[11px] text-[var(--gs-fg-muted)]">
        粘贴纯文本或 TSV 采购清单后即可在本地逐行核对，未匹配项与冲突行会完整保留供人工确认。
      </p>
    </div>
  </section>
</template>
