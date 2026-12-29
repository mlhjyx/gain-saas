<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { ApiError, time } from '../../api/desk';
import { canReviewChannels, useResourceApi, withResourceRequestId } from '../../api/resources';
import {
  channelError, channelPath, channelVersion, channelWriteUncertain, reviewStatuses, visibleSource,
  type Channel, type ChannelRecord, type ChannelRecordList, type ChannelReviewResult, type ReviewStatus, type ReviewVerdict,
} from '../../api/resource-channels';

const props = defineProps<{ channel: Channel }>();
const emit = defineEmits<{ close: [] }>();
const { request, active } = useResourceApi();
const filter = ref<ReviewStatus | ''>('PENDING');
const result = ref<ChannelRecordList>();
const picked = ref<string[]>([]);
const confirmation = ref<{ verdict: ReviewVerdict; items: ChannelRecord[] }>();
const loading = ref(false);
const reviewing = ref(false);
const readError = ref('');
const writeError = ref('');
const feedback = ref('');
const candidates = computed(() => result.value?.records.filter(row => channelVersion(row.contentHash)) ?? []);
const allPicked = computed(() => candidates.value.length > 0 && picked.value.length === candidates.value.length);
const locked = computed(() => loading.value || reviewing.value || !!confirmation.value);

async function loadRecords() {
  if (!active()) return;
  loading.value = true;
  readError.value = '';
  picked.value = [];
  confirmation.value = undefined;
  result.value = undefined;
  const query = new URLSearchParams({ limit: '50' });
  if (filter.value) query.set('reviewStatus', filter.value);
  try {
    const payload = await request<ChannelRecordList>(`${channelPath(props.channel.id)}/records?${query}`);
    if (!active()) return;
    if (payload.channelId !== props.channel.id) throw new Error('CHANNEL_RECORDS_TARGET_MISMATCH');
    result.value = payload;
  } catch (reason) {
    if (active()) readError.value = channelError(reason);
  } finally {
    if (active()) loading.value = false;
  }
}

function beginReview(verdict: ReviewVerdict) {
  if (!canReviewChannels.value || locked.value || !active()) return;
  const items = candidates.value.filter(row => picked.value.includes(row.id));
  if (!items.length) return;
  confirmation.value = { verdict, items };
  writeError.value = feedback.value = '';
}

async function review() {
  const batch = confirmation.value;
  if (!batch || !canReviewChannels.value || reviewing.value || loading.value || !active()) return;
  const expectedContentHashes: Record<string, string> = {};
  for (const { id, contentHash } of batch.items) {
    if (!channelVersion(contentHash)) return;
    expectedContentHashes[id] = contentHash;
  }
  const recordIds = batch.items.map(row => row.id);
  reviewing.value = true;
  writeError.value = '';
  try {
    const updated = await request<ChannelReviewResult>(`${channelPath(props.channel.id)}/records/review`, {
      recordIds, expectedContentHashes, verdict: batch.verdict,
    });
    if (!active()) return;
    if (updated.channelId !== props.channel.id || updated.verdict !== batch.verdict || updated.reviewed !== recordIds.length) {
      throw new Error('CHANNEL_REVIEW_RESULT_MISMATCH');
    }
    feedback.value = `已${batch.verdict === 'APPROVED' ? '通过' : '拒绝'} ${updated.reviewed} 条记录。` +
      (updated.autoDisabled ? '拒绝率触发抽检规则，此渠道已自动停用。' : '');
    await loadRecords();
  } catch (reason) {
    if (!active()) return;
    const changed = reason instanceof ApiError && reason.code === 'CHANNEL_RECORD_VERSION_CONFLICT';
    const uncertain = channelWriteUncertain(reason);
    if (changed || uncertain) {
      writeError.value = changed
        ? '记录内容已变更，整批未复核。请按最新版本逐条核对后重新选择。'
        : withResourceRequestId('本次复核结果待核对。请查看当前状态，再决定是否重新复核。', reason);
      await loadRecords();
    } else {
      writeError.value = channelError(reason);
      confirmation.value = undefined;
    }
  } finally {
    if (active()) reviewing.value = false;
  }
}

watch(canReviewChannels, allowed => {
  if (!allowed) {
    confirmation.value = undefined;
    picked.value = [];
  }
});
onMounted(loadRecords);
</script>

<template>
  <section class="panel pad stack records" :aria-busy="loading || reviewing" data-testid="channel-records">
    <div class="heading">
      <header>
        <h2>渠道记录</h2>
        <p>{{ channel.name }} · <span class="code">{{ channel.id }}</span></p>
      </header>
      <button type="button" class="small-button" :disabled="reviewing" data-testid="channel-records-close" @click="emit('close')">返回渠道列表</button>
    </div>
    <div class="actions">
      <label class="inline">复核状态
        <select v-model="filter" :disabled="locked" data-testid="channel-records-filter" @change="loadRecords">
          <option value="">全部</option>
          <option v-for="(label, value) in reviewStatuses" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <button type="button" class="small-button" :disabled="locked" data-testid="channel-records-refresh" @click="loadRecords">刷新记录</button>
    </div>
    <p v-if="loading" role="status">正在读取记录…</p>
    <p v-if="readError" role="alert">读取记录失败。{{ readError }}</p>
    <p v-if="writeError" role="alert" data-testid="channel-review-error">{{ writeError }}</p>
    <p v-if="feedback" role="status" class="notice" data-testid="channel-review-result">{{ feedback }}</p>
    <template v-if="result">
      <p>该渠道共 <span v-for="(label, value) in reviewStatuses" :key="value" class="count">{{ label }} {{ result.counts[value] }} 条</span></p>
      <p v-if="!result.records.length">当前筛选下没有记录。</p>
      <template v-else>
        <p>按最近发现时间展示最多 50 条记录。</p>
        <div v-if="canReviewChannels" class="actions review-actions">
          <label class="inline">
            <input type="checkbox" :checked="allPicked" :disabled="locked || !candidates.length"
              data-testid="channel-review-select-all" @change="picked = allPicked ? [] : candidates.map(row => row.id)" />
            选择本次展示中可复核的记录
          </label>
          <span role="status">已选 {{ picked.length }} 条</span>
          <button type="button" class="primary" :disabled="locked || !picked.length" data-testid="channel-review-approve" @click="beginReview('APPROVED')">通过所选</button>
          <button type="button" class="small-button" :disabled="locked || !picked.length" data-testid="channel-review-reject" @click="beginReview('REJECTED')">拒绝所选</button>
        </div>
        <section v-if="confirmation && canReviewChannels" class="notice stack" aria-labelledby="channel-review-heading" data-testid="channel-review-confirmation">
          <h3 id="channel-review-heading">确认{{ confirmation.verdict === 'APPROVED' ? '通过' : '拒绝' }} {{ confirmation.items.length }} 条记录</h3>
          <p>目标渠道 {{ channel.name }} · <span class="code">{{ channel.id }}</span></p>
          <p v-if="confirmation.verdict === 'APPROVED'">通过的记录可进入共享数据。</p>
          <p>渠道已抽检至少 20 条且拒绝率超过 20% 时，已启用的渠道会自动停用。</p>
          <ul class="batch">
            <li v-for="item in confirmation.items" :key="item.id">
              {{ item.name || '未登记公司名' }} · <span class="code">{{ item.id }}</span>
            </li>
          </ul>
          <div class="actions">
            <button type="button" class="small-button" :disabled="reviewing" data-testid="channel-review-cancel" @click="confirmation = undefined">取消</button>
            <button type="button" class="primary" :disabled="reviewing" data-testid="channel-review-confirm" @click="review">
              {{ reviewing ? '正在提交…' : '确认复核' }}
            </button>
          </div>
        </section>
        <article v-for="row in result.records" :key="row.id" class="record">
          <div class="heading">
            <label v-if="canReviewChannels" class="inline pick">
              <input v-model="picked" type="checkbox" :value="row.id" :disabled="locked || !channelVersion(row.contentHash)"
                :aria-label="`选择 ${row.name || '未登记公司名'} ${row.id}`" data-testid="channel-record-select" />
              <strong>{{ row.name || '未登记公司名' }}</strong>
            </label>
            <h3 v-else>{{ row.name || '未登记公司名' }}</h3>
            <span class="flag" :class="{ verified: row.reviewStatus === 'APPROVED', blocked: row.reviewStatus === 'REJECTED', unknown: row.reviewStatus === 'PENDING' }">
              {{ reviewStatuses[row.reviewStatus] }}
            </span>
          </div>
          <dl class="meta">
            <div><dt>来源</dt><dd>{{ visibleSource(row.sourceUrl) }}</dd></div>
            <div><dt>最近发现</dt><dd>{{ time(row.lastSeenAt) }}</dd></div>
            <div v-if="row.country || row.industry"><dt>国家或行业</dt><dd>{{ [row.country, row.industry].filter(Boolean).join(' · ') }}</dd></div>
            <div><dt>记录编号</dt><dd class="code">{{ row.id }}</dd></div>
            <div><dt>内容版本</dt><dd class="code">{{ channelVersion(row.contentHash) ? row.contentHash : '缺少有效版本，暂不可复核' }}</dd></div>
          </dl>
        </article>
      </template>
    </template>
  </section>
</template>

<style scoped>
.records { overflow-wrap: anywhere; }
.heading { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: 12px; }
.record { display: grid; gap: 12px; padding-top: 14px; border-top: 1px solid var(--edge); }
.count { display: inline-block; margin: 0 8px; }
.batch { margin: 0; padding-left: 20px; max-height: 15rem; overflow: auto; }
.pick input { flex: none; }
select { min-width: 0; max-width: 100%; padding: 7px 8px; border: 1px solid var(--edge); border-radius: 7px; }
[role='alert'] { color: var(--alert); }
@container (max-width: 540px) { .meta { grid-template-columns: minmax(0, 1fr); } }
</style>
