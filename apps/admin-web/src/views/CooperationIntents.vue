<script setup lang="ts">
import { CircleAlert, RefreshCw, Search } from '@lucide/vue';
import { computed, nextTick, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue';
import { activeUserId, canEraseCooperation, canReadCooperation, endSession, loginNotice, platformRole } from '../api/admin';
import {
  COOPERATION_PAGE_SIZE, confirmCooperationErasure, listCooperationIntents, previewCooperationErasure,
  updateCooperationIntent, type CooperationErasePreview, type CooperationIntentItem,
  type CooperationListResponse, type CooperationStatus, type CooperationUpdate,
} from '../api/cooperation';
import { ApiError, time } from '../api/desk';

type Filter = CooperationStatus | 'ALL';
type Action = 'follow-up' | 'preview' | 'erase';
type Feedback = { text: string; error?: boolean };

const filters: Filter[] = ['ALL', 'NEW', 'CONTACTED', 'CLOSED', 'ERASED'];
const labels: Record<Filter, string> = {
  ALL: '全部', NEW: '新意向', CONTACTED: '已联系', CLOSED: '已关闭', ERASED: '已擦除',
};
const tones: Record<CooperationStatus, string> = {
  NEW: 'unknown', CONTACTED: 'verified', CLOSED: 'closed', ERASED: 'blocked',
};

const filter = ref<Filter>('ALL');
const offset = ref(0);
const result = shallowRef<CooperationListResponse>();
const counts = shallowRef<CooperationListResponse['counts']>();
const globalTotal = computed(() => counts.value && Object.values(counts.value).reduce((sum, count) => sum + count, 0));
const loading = ref(false);
const listError = ref('');
const feedback = ref<Feedback>();
const noteDrafts = reactive(new Map<string, string>());
const action = ref<Action>();

const eraseEmail = ref('');
const eraseInput = ref<HTMLInputElement>();
const preview = shallowRef<CooperationErasePreview>();
const eraseChecked = ref(false);
const eraseError = ref('');
const eraseResult = ref('');
const cancelButton = ref<HTMLButtonElement>();
const canConfirm = computed(() => {
  const value = preview.value;
  return Boolean(eraseChecked.value && value && value.count > 0 && value.previewToken && value.expectedConsequence);
});

let listSequence = 0;
let listRequest: AbortController | undefined;
let actionSequence = 0;
let actionRequest: AbortController | undefined;

function clearAllState() {
  result.value = undefined;
  counts.value = undefined;
  loading.value = false;
  listError.value = '';
  feedback.value = undefined;
  noteDrafts.clear();
  action.value = undefined;
  resetErasure();
}

function handleAccessFailure(error: unknown): boolean {
  if (!(error instanceof ApiError) || ![401, 403].includes(error.status)) return false;
  stopRequests();
  clearAllState();
  if (error.status === 401) {
    endSession();
    loginNotice.value = '管理会话已过期或权限有变，请重新登录。';
    return true;
  }
  listError.value = '当前账号没有执行此操作的权限。';
  return true;
}

function accessError(error: unknown) {
  if (!(error instanceof ApiError)) return;
  if (error.status === 401) return '登录已失效，请重新登录。';
  if (error.status === 403) return '当前账号没有执行此操作的权限。';
  if (error.code === 'ADMIN_BRIDGE_NOT_CONFIGURED') return '合作意向服务尚未配置，请联系管理员。';
  if (error.disabled) return '管理服务当前未启用。';
}

async function loadList() {
  if (!canReadCooperation.value) return;
  const sequence = ++listSequence;
  listRequest?.abort();
  const controller = new AbortController();
  listRequest = controller;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
  const current = () => sequence === listSequence && canReadCooperation.value;
  loading.value = true;
  listError.value = '';
  result.value = undefined;
  try {
    const data = await listCooperationIntents(filter.value, offset.value, signal);
    if (!current()) return;
    counts.value = data.counts;
    if (offset.value > 0 && offset.value >= data.total) {
      offset.value = Math.floor(Math.max(0, data.total - 1) / COOPERATION_PAGE_SIZE) * COOPERATION_PAGE_SIZE;
      await loadList();
      return;
    }
    const activeIds = new Set(data.intents.filter(item => item.status !== 'ERASED').map(item => item.id));
    for (const id of noteDrafts.keys()) {
      if (!activeIds.has(id)) noteDrafts.delete(id);
    }
    result.value = data;
  } catch (error) {
    if (!current()) return;
    if (handleAccessFailure(error)) return;
    listError.value = accessError(error) ?? '暂时无法读取合作意向，请刷新重试。';
  } finally {
    if (sequence === listSequence) {
      listRequest = undefined;
      loading.value = false;
    }
  }
}

function selectFilter(value: Filter) {
  if (value === filter.value) return;
  filter.value = value;
  offset.value = 0;
  void loadList();
}

function movePage(direction: -1 | 1) {
  if (!result.value || loading.value) return;
  const nextOffset = offset.value + direction * COOPERATION_PAGE_SIZE;
  if (nextOffset < 0 || nextOffset >= result.value.total) return;
  offset.value = nextOffset;
  void loadList();
}

async function runAction(kind: Action, request: (signal: AbortSignal, current: () => boolean) => Promise<void>) {
  if (action.value || !canReadCooperation.value || (kind !== 'follow-up' && !canEraseCooperation.value)) return;
  const sequence = ++actionSequence;
  const controller = new AbortController();
  actionRequest = controller;
  action.value = kind;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]);
  const current = () => sequence === actionSequence && canReadCooperation.value &&
    (kind === 'follow-up' || canEraseCooperation.value);
  try {
    await request(signal, current);
  } finally {
    if (sequence === actionSequence) {
      actionRequest = undefined;
      action.value = undefined;
    }
  }
}

function noteValue(item: CooperationIntentItem) {
  return noteDrafts.get(item.id) ?? item.note ?? '';
}

function saveNote(item: CooperationIntentItem) {
  const note = noteValue(item).trim() || null;
  if (note === (item.note ?? null)) return;
  void saveFollowUp(item, { note });
}

function saveFollowUp(item: CooperationIntentItem, update: CooperationUpdate) {
  if (item.status === 'ERASED' || loading.value) return;
  return runAction('follow-up', async (signal, current) => {
    feedback.value = undefined;
    try {
      await updateCooperationIntent(item.id, update, signal);
      if (!current()) return;
      if (update.note !== undefined) noteDrafts.delete(item.id);
      feedback.value = { text: update.status ? '状态已更新为「' + labels[update.status] + '」。' : '备注已保存。' };
      void loadList();
    } catch (error) {
      if (!current()) return;
      if (handleAccessFailure(error)) return;
      if (error instanceof ApiError && error.code === 'COOPERATION_INTENT_ERASED') {
        noteDrafts.delete(item.id);
        feedback.value = { text: '这条合作意向已被擦除，列表正在更新。', error: true };
        void loadList();
        return;
      }
      feedback.value = {
        text: accessError(error) ?? (error instanceof ApiError && error.status === 400
          ? '提交内容有误，请检查备注内容或刷新后重试。'
          : '无法确认更新结果，请先刷新列表。'),
        error: true,
      };
    }
  });
}

function clearPreview() {
  preview.value = undefined;
  eraseChecked.value = false;
}

function resetErasure() {
  clearPreview();
  eraseEmail.value = '';
  eraseError.value = '';
  eraseResult.value = '';
}

function onEraseEmailInput() {
  clearPreview();
  eraseError.value = '';
  eraseResult.value = '';
}

async function loadPreview() {
  const email = eraseEmail.value.trim();
  if (!email || action.value) return;
  await runAction('preview', async (signal, current) => {
    onEraseEmailInput();
    try {
      const value = await previewCooperationErasure(email, signal);
      if (!current()) return;
      if (
        !Number.isInteger(value.count) ||
        value.count < 0 ||
        (value.count > 0 && (!value.email || !value.previewToken || !value.expectedConsequence))
      ) {
        eraseError.value = '擦除预览缺少确认信息，请重新预览。';
        return;
      }
      preview.value = value;
    } catch (error) {
      if (!current()) return;
      if (handleAccessFailure(error)) return;
      eraseError.value = accessError(error) ?? (error instanceof ApiError && error.status === 400
        ? '请输入有效的邮箱地址。' : '暂时无法预览擦除，请重试。');
    }
  });
  await nextTick();
  if (!action.value && canEraseCooperation.value) cancelButton.value?.focus();
}

async function cancelErasure() {
  if (action.value) return;
  clearPreview();
  await nextTick();
  eraseInput.value?.focus();
}

function eraseIntents() {
  const value = preview.value;
  if (!canConfirm.value || !value?.previewToken || !value.expectedConsequence) return;
  const { email, previewToken, expectedConsequence } = value;
  return runAction('erase', async (signal, current) => {
    eraseError.value = '';
    try {
      const { data } = await confirmCooperationErasure({
        email,
        previewToken,
        confirmation: { targetId: email, targetLabel: email, consequence: expectedConsequence, confirmed: true },
      }, signal);
      if (!current()) return;
      resetErasure();
      noteDrafts.clear();
      eraseResult.value = '已永久擦除 ' + data.count + ' 条合作意向中的个人信息。';
      void loadList();
    } catch (error) {
      if (!current()) return;
      if (handleAccessFailure(error)) return;
      clearPreview();
      if (error instanceof ApiError && error.code === 'COOPERATION_ERASE_PREVIEW_REQUIRED') {
        eraseError.value = '擦除预览已过期或命中记录已变化，请重新预览。';
      } else if (error instanceof ApiError && error.status === 400) {
        eraseError.value = '擦除确认未通过，请重新预览并确认。';
      } else {
        eraseError.value = accessError(error) ?? '无法确认擦除结果，请重新预览以核对当前命中条数。';
        void loadList();
      }
    }
  });
}

function stopRequests() {
  listSequence++;
  listRequest?.abort();
  listRequest = undefined;
  actionSequence++;
  actionRequest?.abort();
  actionRequest = undefined;
}

watch([activeUserId, canReadCooperation, canEraseCooperation, platformRole], ([, canRead]) => {
  stopRequests();
  clearAllState();
  filter.value = 'ALL';
  offset.value = 0;
  if (canRead) void loadList();
}, { immediate: true });

onBeforeUnmount(stopRequests);
</script>

<template>
  <section class="cooperation stack" data-testid="cooperation-page">
    <header><h1>合作意向</h1></header>
    <template v-if="canReadCooperation">
      <div class="panel pad list-controls">
        <div class="actions" role="group" aria-label="按意向状态筛选">
          <button v-for="option in filters" :key="option" type="button" class="small-button filter"
            :aria-pressed="filter === option" :data-testid="'coop-filter-' + option" @click="selectFilter(option)">
            {{ labels[option] }}
            <span v-if="counts">{{ option === 'ALL' ? globalTotal : counts[option] }}</span>
          </button>
        </div>
        <button type="button" class="small-button inline" data-testid="coop-refresh" @click="loadList">
          <RefreshCw :size="16" aria-hidden="true" />刷新列表
        </button>
      </div>

      <p v-if="feedback" class="message" :class="{ error: feedback.error }"
        :role="feedback.error ? 'alert' : 'status'" data-testid="coop-feedback">{{ feedback.text }}</p>

      <section v-if="canEraseCooperation" class="panel pad stack erase-panel" data-testid="coop-erase-panel">
        <h2 class="inline"><CircleAlert :size="18" aria-hidden="true" />永久擦除个人信息</h2>
        <form class="erase-form" novalidate @submit.prevent="loadPreview">
          <label class="field">
            <span>目标邮箱</span>
            <input ref="eraseInput" v-model="eraseEmail" type="email" required autocomplete="off" spellcheck="false"
              data-testid="coop-erase-email" :disabled="action !== undefined" @input="onEraseEmailInput" />
          </label>
          <button type="submit" class="small-button inline" data-testid="coop-erase-preview-btn"
            :disabled="action !== undefined || !eraseEmail.trim()">
            <Search :size="16" aria-hidden="true" />{{ action === 'preview' ? '正在预览…' : '预览擦除' }}
          </button>
        </form>

        <div v-if="preview" class="panel stack erase-preview" data-testid="coop-erase-preview-card">
          <p v-if="preview.count <= 0" role="status" data-testid="coop-erase-zero">
            {{ preview.email }} 没有可擦除的合作意向。
          </p>
          <template v-else>
            <dl class="meta intent-fields">
              <div><dt>目标邮箱</dt><dd>{{ preview.email }}</dd></div>
              <div><dt>命中条数</dt><dd data-testid="coop-erase-count">{{ preview.count }}</dd></div>
            </dl>
            <p class="erase-consequence">{{ preview.expectedConsequence }}</p>
            <p v-if="preview.expiresAt">预览有效至 {{ time(preview.expiresAt) }}</p>
            <label class="confirm-check">
              <input v-model="eraseChecked" type="checkbox" data-testid="coop-erase-confirm-check"
                :disabled="action !== undefined" />
              <span>我已核对目标邮箱与命中条数，确认永久擦除且不可恢复</span>
            </label>
            <div class="actions">
              <button ref="cancelButton" type="button" class="small-button" data-testid="coop-erase-cancel"
                :disabled="action !== undefined" @click="cancelErasure">取消</button>
              <button type="button" class="small-button danger" data-testid="coop-erase-confirm-btn"
                :disabled="!canConfirm || action !== undefined" @click="eraseIntents">
                {{ action === 'erase' ? '正在擦除…' : '确认永久擦除' }}
              </button>
            </div>
          </template>
        </div>
        <p v-if="eraseError" class="message error" role="alert">{{ eraseError }}</p>
        <p v-if="eraseResult" class="message" role="status" data-testid="coop-erase-result">{{ eraseResult }}</p>
      </section>

      <section class="stack results" aria-label="合作意向列表" :aria-busy="loading">
        <p v-if="loading" class="panel blank" role="status">正在读取合作意向…</p>
        <p v-else-if="listError" class="message error" role="alert">{{ listError }}</p>
        <template v-else-if="result">
          <p v-if="!result.intents.length" class="panel blank">当前状态没有合作意向。</p>
          <article v-for="item in result.intents" :key="item.id" class="panel pad intent"
            data-testid="coop-row" :data-intent-id="item.id" :data-intent-status="item.status">
            <header class="row-head">
              <div>
                <h2 v-if="item.status !== 'ERASED'">{{ item.name || '未填写姓名' }}</h2>
                <p class="code">{{ item.id }}</p>
              </div>
              <span class="flag" :class="tones[item.status]">{{ labels[item.status] }}</span>
            </header>

            <dl class="meta intent-fields">
              <template v-if="item.status !== 'ERASED'">
                <div><dt>公司</dt><dd>{{ item.company || '—' }}</dd></div>
                <div><dt>邮箱</dt><dd>{{ item.email || '—' }}</dd></div>
                <div><dt>联系方式</dt><dd>{{ item.contact || '—' }}</dd></div>
                <div><dt>行业</dt><dd>{{ item.industry || '—' }}</dd></div>
                <div><dt>地区</dt><dd>{{ item.region || '—' }}</dd></div>
              </template>
              <div><dt>来源</dt><dd>{{ item.source }}</dd></div>
              <div><dt>创建时间</dt><dd>{{ time(item.createdAt) }}</dd></div>
              <div v-if="item.status === 'ERASED'">
                <dt>擦除时间</dt><dd>{{ item.erasedAt ? time(item.erasedAt) : '—' }}</dd>
              </div>
              <template v-else>
                <div><dt>处理时间</dt><dd>{{ item.handledAt ? time(item.handledAt) : '—' }}</dd></div>
                <div class="intent-message"><dt>留言</dt><dd>{{ item.message || '—' }}</dd></div>
              </template>
            </dl>

            <form v-if="item.status !== 'ERASED'" class="follow-up" @submit.prevent="saveNote(item)">
              <label class="field">
                <span>跟进备注</span>
                <textarea :value="noteValue(item)" :disabled="action !== undefined" rows="2" maxlength="1000"
                  data-testid="coop-note-input"
                  @input="noteDrafts.set(item.id, ($event.target as HTMLTextAreaElement).value)" />
              </label>
              <div class="actions row-actions">
                <button type="submit" class="primary" data-testid="coop-save-note"
                  :disabled="action !== undefined || noteValue(item).trim() === (item.note ?? '')">保存备注</button>
                <button v-if="item.status === 'NEW'" type="button" class="small-button" data-testid="coop-mark-contacted"
                  :disabled="action !== undefined" @click="saveFollowUp(item, { status: 'CONTACTED' })">标记已联系</button>
                <button v-if="item.status === 'NEW' || item.status === 'CONTACTED'" type="button" class="small-button"
                  data-testid="coop-mark-closed" :disabled="action !== undefined"
                  @click="saveFollowUp(item, { status: 'CLOSED' })">关闭</button>
                <button v-if="item.status === 'CONTACTED' || item.status === 'CLOSED'" type="button" class="small-button"
                  data-testid="coop-reopen" :disabled="action !== undefined"
                  @click="saveFollowUp(item, { status: 'NEW' })">重开为新意向</button>
              </div>
            </form>
          </article>
          <nav v-if="result.total > 0" class="actions pagination" aria-label="合作意向分页">
            <span>共 {{ result.total }} 条 · 第 {{ Math.floor(offset / COOPERATION_PAGE_SIZE) + 1 }} 页</span>
            <button type="button" class="small-button" data-testid="coop-prev-page"
              :disabled="offset === 0" @click="movePage(-1)">上一页</button>
            <button type="button" class="small-button" data-testid="coop-next-page"
              :disabled="offset + COOPERATION_PAGE_SIZE >= result.total" @click="movePage(1)">下一页</button>
          </nav>
        </template>
      </section>
    </template>
    <p v-else class="panel blank" role="alert">当前账号没有查看合作意向的权限。</p>
  </section>
</template>

<style scoped>
.cooperation{overflow-wrap:anywhere}
.list-controls,.row-head,.erase-form{display:flex;gap:14px}
.list-controls,.row-head{align-items:flex-start;justify-content:space-between}
.list-controls,.erase-form{flex-wrap:wrap}
.list-controls .inline,.erase-form .inline{justify-content:center}
.filter span{margin-inline-start:5px;color:var(--muted)}
.filter[aria-pressed="true"]{background:var(--wash);border-color:var(--accent);color:var(--accent)}
.filter[aria-pressed="true"] span{color:inherit}
.message{background:var(--wash);border:1px solid var(--edge);border-radius:7px;color:var(--accent);padding:10px 14px}
.error{background:var(--sheet);border-color:var(--alert);color:var(--alert)}
.results{gap:12px}
.intent{display:grid;gap:16px}
.row-head > div{min-width:0}
.row-head h2{margin-bottom:3px}
.row-head .flag{flex:none}
.flag.closed{color:var(--muted);background:var(--canvas)}
.intent-fields{grid-template-columns:repeat(auto-fit,minmax(min(100%,175px),1fr));gap:12px 18px}
.intent-message{grid-column:1/-1}
.intent-message dd{white-space:pre-wrap;font-weight:400}
.follow-up{border-top:1px solid var(--edge);padding-top:14px}
.follow-up textarea{resize:vertical}
.row-actions{margin-top:10px}
.pagination{justify-content:flex-end;color:var(--muted)}
.erase-panel h2{color:var(--alert)}
.erase-form{align-items:end}
.erase-form .field{flex:1 1 250px;max-width:430px}
.erase-form button{min-height:43px}
.erase-preview{gap:12px;padding:16px;background:var(--canvas)}
.erase-consequence{color:var(--alert);font-weight:600}
.confirm-check{display:flex;align-items:flex-start;gap:8px;width:fit-content;cursor:pointer}
.confirm-check input{flex:none;margin:4px 0 0;accent-color:var(--accent)}
.danger{color:var(--sheet);background:var(--alert);border-color:var(--alert)}
.danger:not(:disabled):hover{color:var(--alert);background:var(--sheet)}
@container (max-width:480px){
  .list-controls .inline,.erase-form .inline{width:100%}
  .erase-form .field{max-width:none}
}
</style>
