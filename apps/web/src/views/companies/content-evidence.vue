<script setup lang="ts">
import { copyText as copyToClipboard } from '#/utils/clipboard';
import { computed, ref, watch } from 'vue';
import { $t } from '#/locales';
import { Button, Modal, Select, Textarea } from 'ant-design-vue';
import { contentEvidence, evidenceHistory, type EvidenceHistory, type EvidenceResult, type Purpose } from '#/api/content-evidence';
import { useReviewedDrafts } from '#/api/reviewed-drafts';
import type { CompanyOffering } from '#/api/gainos';

const props = defineProps<{ companyId: string; offerings: CompanyOffering[] }>();
const { identity, selectSeller, stageDraft } = useReviewedDrafts();
watch(() => props.companyId, id => selectSeller(id), { immediate: true });
const open = ref(false);
const purpose = ref<Purpose>('email');
const selected = ref<string[]>([]);
const content = ref('');
const result = ref<EvidenceResult>();
const checked = ref('');
const busy = ref(false);
const notice = ref('');
const history = ref<EvidenceHistory[]>();
const reading = ref(false);

async function readHistory() {
  const stamp = epoch;
  reading.value = true;
  try {
    const rows = await evidenceHistory(props.companyId);
    if (stamp === epoch) history.value = rows;
  } catch {
    notice.value = '暂时无法读取历史依据，请稍后重试。';
  } finally {
    reading.value = false;
  }
}
const purposes = [
  { value: 'email', label: '邮件草稿' }, { value: 'whatsapp', label: 'WhatsApp 回复建议' },
  { value: 'social', label: '公开社媒草稿' }, { value: 'site', label: '站点产品字段' },
];
const products = computed(() => props.offerings.map(row => ({
  value: row.id, label: row.name + ' · ' + row.id.slice(-8),
})));
const usable = computed(() => !!result.value?.review.allowed && !!content.value.trim() && checked.value === content.value);
const matched = computed(() => result.value?.facts.filter(fact =>
  result.value?.review.matchedFactIds.includes(fact.id)) ?? []);
const canRead = computed(() => purpose.value === 'social' || selected.value.length > 0);
function linkedSentences(factId: string) {
  return result.value?.review.attributions.filter(row => row.factIds.includes(factId))
    .map(row => row.sentenceIndex + 1).join('、');
}

let epoch = 0;
watch([purpose, selected, identity, () => props.companyId], () => {
  epoch++;
  result.value = undefined;
  history.value = undefined;
  notice.value = '';
  checked.value = '';
  content.value = '';
  busy.value = false;
}, { deep: true, flush: 'sync' });

async function request(edit: boolean) {
  if (busy.value || !canRead.value) return;
  const stamp = ++epoch;
  busy.value = true;
  notice.value = '';
  checked.value = '';
  try {
    const data = await contentEvidence(props.companyId, {
      purpose: purpose.value, offeringIds: selected.value,
      ...(edit ? { text: content.value, expectedCacheKey: result.value?.cacheKey,
        ...(matched.value.length ? { evidenceIds: matched.value.map(row => row.versionedRef) } : {}) } : {}),
    });
    if (stamp !== epoch) return;
    result.value = data;
    history.value = undefined;
    if (!edit && data.draft) content.value = data.draft;
    if (!edit && purpose.value === 'site' && !data.draft) content.value = '';
    if (edit || data.draft) checked.value = content.value;
    if (!data.review.allowed) notice.value = '文稿还不能使用，请核对下方提示或补充产品资料。';
  } catch {
    if (stamp === epoch) notice.value = '暂时无法核对，原文已保留。请稍后重试。';
  } finally {
    if (stamp === epoch) busy.value = false;
  }
}

function stage() {
  if (!usable.value || !result.value || purpose.value === 'site') return;
  const ok = stageDraft({
    id: result.value.evidenceDraftId, purpose: purpose.value, companyId: props.companyId,
    products: selected.value.map(id => products.value.find(row => row.value === id)?.label ?? id),
    versions: matched.value.map(row => row.id.slice(-6) + ' v' + row.version), text: content.value,
  });
  notice.value = ok ? '已加入本标签页的待选稿。请在对应渠道选择已复核稿件，刷新后会清空。' : '无法识别当前工作空间，请重新登录后核对。';
}

async function copy() {
  if (!usable.value || !result.value) return;
  const payload = purpose.value === 'site'
    ? JSON.stringify(matched.value.map(({ offeringId, statement, id, version }) =>
      ({ offeringId, statement, factId: id, version })), null, 2)
    : content.value;
  try {
    await copyToClipboard(payload);
    notice.value = purpose.value === 'site' ? '已复制产品字段。' : '已复制。请粘贴到对应渠道，核对目标并按原流程提交。';
  } catch {
    notice.value = '浏览器未允许复制，请手动选择文字。';
  }
}
</script>

<template>
  <Button @click="open = true">{{ $t('gainosOb.origin.draft') }}</Button>
  <Modal v-model:open="open" :title="$t('gainosOb.origin.draft')" :footer="null" :width="620">
    <section class="evidence">
      <Select v-model:value="selected" aria-label="产品" mode="multiple" placeholder="选择产品"
        :options="products" option-filter-prop="label" :disabled="busy" />
      <Select v-model:value="purpose" aria-label="用途" :options="purposes" :disabled="busy" />
      <div class="actions">
        <Button :disabled="!canRead" :loading="busy" @click="request(false)">
          {{ purpose === 'site' ? '读取公开字段' : content ? '重新生成' : '生成建议' }}
        </Button>
        <span>切换产品或用途会清空当前文稿。</span>
      </div>
      <Textarea v-if="purpose !== 'site'" v-model:value="content" aria-label="待核对的文稿"
        placeholder="也可以粘贴已有文稿，再核对产品陈述" :rows="6" :maxlength="20000" :disabled="busy"
        @change="notice = ''" />
      <div class="actions">
        <Button v-if="purpose !== 'site'" :disabled="!canRead || !content.trim() || busy" @click="request(true)">
          核对文稿
        </Button>
        <Button v-if="purpose !== 'site'" type="primary" :disabled="!usable || busy" @click="stage">
          加入待选稿
        </Button>
        <Button :disabled="!usable || busy" @click="copy">
          {{ purpose === 'site' ? '复制产品字段' : '复制已核对文稿' }}
        </Button>
      </div>
      <p v-if="notice" role="status">{{ notice }}</p>
      <ul v-if="result && checked === content && result.review.issues.length">
        <li v-for="(issue, i) in result.review.issues" :key="i">
          <mark v-if="issue.startChar != null && issue.endChar != null">{{ checked.slice(issue.startChar, issue.endChar) }}</mark>
          {{ issue.message }}
        </li>
      </ul>
      <p v-for="(gap, i) in result?.gaps" :key="i">{{ gap.message }} {{ gap.suggestedQuestion }}</p>
      <article v-for="fact in result?.facts" :key="fact.id">
        <strong>{{ fact.statement }}</strong>
        <small>{{ fact.offeringId ? products.find(row => row.value === fact.offeringId)?.label : '公司资料' }} · 版本 {{ fact.version }}</small>
        <small v-if="checked === content && linkedSentences(fact.id)">用于第 {{ linkedSentences(fact.id) }} 句</small>
        <small>{{ purposes.filter(option => fact.allowedPurposes.some(value => value === option.value)).map(option => option.label).join('、') }}</small>
        <small>{{ fact.validUntil ? '有效至 ' + fact.validUntil : '未设置截止日期' }}</small>
        <details>
          <summary>查看依据</summary>
          <small>事实 {{ fact.id }} · {{ fact.verifiedAt ?? '未记录确认时间' }}</small>
          <small v-for="entry in fact.evidence" :key="entry.evidenceId">
            {{ entry.sourceType }} · {{ entry.evidenceId }}
            <template v-if="entry.documentId"> · 文档 {{ entry.documentId }} · 修订 {{ entry.parseRevision }} · 片段 {{ entry.chunkSeq }}</template>
          </small>
        </details>
      </article>
      <Button :loading="reading" @click="readHistory">查看我最近 10 次取材依据</Button>
      <p v-if="history?.length === 0">还没有取材记录。</p>
      <details v-for="row in history" :key="row.id">
        <summary>
          {{ new Date(row.createdAt).toLocaleString() }} · {{ purposes.find(option => option.value === row.purpose)?.label }}
          · {{ row.allowed ? '当时通过' : '当时未通过' }}
        </summary>
        <article v-for="fact in row.facts" :key="fact.id">
          <small>{{ fact.offeringId ?? '公司资料' }} · 事实 {{ fact.id }} · 版本 {{ fact.version }}</small>
          <small v-for="line in row.attributions.filter(line => line.factIds.includes(fact.id))" :key="line.sentenceIndex">
            第 {{ line.sentenceIndex + 1 }} 句
          </small>
          <small v-for="entry in fact.evidence" :key="entry.evidenceId">
            依据 {{ entry.evidenceId }} <template v-if="entry.documentId"> · 文档 {{ entry.documentId }} · 修订 {{ entry.parseRevision }}</template>
          </small>
        </article>
      </details>
    </section>
  </Modal>
</template>

<style scoped>
.evidence { display: grid; gap: 12px; padding-top: 12px; overflow-wrap: anywhere; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.actions span, small { color: var(--gs-fg-muted); font-size: 12px; }
article { display: grid; gap: 4px; border-top: 1px solid var(--gs-divider); padding-top: 12px; }
small { display: block; }
summary { cursor: pointer; }
p, ul { margin: 0; }
</style>
