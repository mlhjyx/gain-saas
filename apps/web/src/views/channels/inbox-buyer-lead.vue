<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { Alert, Button, Input, Modal, Popconfirm, Select } from 'ant-design-vue';

import { chatApi, type ChatBuyerLead } from '#/api/channels';

const props = defineProps<{ conversationId: string }>();
const emit = defineEmits<{ updated: [buyerLead: null | ChatBuyerLead] }>();
const association = ref<{ buyerLead: null | ChatBuyerLead; version: number } | null>(null);
const choices = ref<ChatBuyerLead[]>([]);
const searching = ref(false);
const moreChoices = ref(false);
const searchFailed = ref(false);
const editing = ref(false);
const busy = ref(false);
const error = ref('');
const status = ref('');
const modalOpen = ref(false);
const modalError = ref('');
const form = ref({ name: '', company: '', phone: '', email: '' });
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchVersion = 0;

const currentBuyer = computed(() => association.value?.buyerLead ?? null);
const options = computed(() => choices.value.map((buyer) => ({
  label: [buyerLabel(buyer), buyer.hint].filter(Boolean).join(' · '),
  value: buyer.id,
})));

function buyerLabel(buyer: ChatBuyerLead) {
  return [buyer.name, buyer.company].filter(Boolean).join(' · ') || '买家线索';
}

async function loadLink() {
  error.value = '';
  try {
    const current = await chatApi.context(props.conversationId);
    association.value = { buyerLead: current.buyerLead ?? null, version: current.version };
  } catch {
    error.value = '暂时无法读取买家关联，请重试。';
  }
}

function searchChoices(text = '') {
  clearTimeout(searchTimer);
  const version = ++searchVersion;
  searching.value = true;
  searchFailed.value = false;
  choices.value = [];
  moreChoices.value = false;
  searchTimer = setTimeout(async () => {
    try {
      const result = await chatApi.buyerLeads(props.conversationId, text.trim());
      if (version !== searchVersion) return;
      choices.value = result.choices;
      moreChoices.value = result.more;
    } catch {
      if (version === searchVersion) searchFailed.value = true;
    } finally {
      if (version === searchVersion) searching.value = false;
    }
  }, text ? 250 : 0);
}

async function errorMessage(cause: unknown, fallback: string) {
  const code = (cause as { response?: { data?: { error?: { code?: string } } } })?.response?.data?.error?.code;
  if (code === 'CHAT_CONTEXT_VERSION_CONFLICT') {
    await loadLink();
    return '其他成员刚修改了关联。已尝试刷新，请核对后重试。';
  }
  if (code === 'CHAT_CONTEXT_REFERENCE_INVALID') return '无法使用这条线索，请刷新后重试。';
  if (code === 'CHAT_BUYER_INVALID') return '请检查买家资料的格式。';
  return fallback;
}

async function changeLink(value: unknown) {
  if (!association.value || busy.value || (value !== null && typeof value !== 'string')) return;
  busy.value = true;
  error.value = '';
  status.value = '';
  try {
    const result = await chatApi.updateContext(props.conversationId, { leadRef: value }, association.value.version);
    association.value = { buyerLead: result.buyerLead ?? null, version: result.version };
    editing.value = false;
    status.value = value === null ? '已解除关联' : '已关联买家线索';
    emit('updated', association.value.buyerLead);
  } catch (cause) {
    error.value = await errorMessage(cause, '没能保存买家关联，请重试。');
  } finally {
    busy.value = false;
  }
}

function startNew() {
  form.value = { name: '', company: '', phone: '', email: '' };
  modalError.value = '';
  modalOpen.value = true;
}

async function createBuyer() {
  if (!association.value || busy.value) return;
  const { name, company, phone, email } = form.value;
  if (!name.trim()) {
    modalError.value = '请填写联系人姓名。';
    return;
  }
  if (phone.trim() && (!/^[\d+() .-]+$/.test(phone.trim()) || !/^\d{6,20}$/.test(phone.replace(/\D/g, '')))) {
    modalError.value = '请填写有效的电话号码，可包含国家或地区区号。';
    return;
  }
  if (email.trim() && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
    modalError.value = '请填写有效的邮箱地址。';
    return;
  }
  busy.value = true;
  modalError.value = '';
  error.value = '';
  status.value = '';
  try {
    association.value = await chatApi.createBuyerLead(props.conversationId, {
      name: name.trim(), company: company.trim() || undefined,
      phone: phone.trim() || undefined, email: email.trim() || undefined,
    }, association.value.version);
    modalOpen.value = false;
    editing.value = false;
    status.value = '已新建并关联买家线索';
    emit('updated', association.value.buyerLead);
  } catch (cause) {
    modalError.value = await errorMessage(cause, '没能新建并关联，已保留填写内容，请重试。');
  } finally {
    busy.value = false;
  }
}

watch(
  () => props.conversationId,
  () => {
    editing.value = false;
    status.value = '';
    void loadLink();
  },
);

onMounted(loadLink);
onBeforeUnmount(() => { clearTimeout(searchTimer); searchVersion++; });
</script>

<template>
  <div class="ibl" aria-label="买家线索" data-gs="inbox-buyer-lead">
    <div class="ibl__row">
      <span class="ibl__label">
        <svg aria-hidden="true" class="ibl__icon" fill="none" height="14" viewBox="0 0 16 16" width="14">
          <circle cx="8" cy="5.2" r="2.7" stroke="currentColor" stroke-width="1.35" />
          <path d="M3 13.4c.55-2.3 2.35-3.6 5-3.6s4.45 1.3 5 3.6" stroke="currentColor" stroke-linecap="round" stroke-width="1.35" />
        </svg>
        {{ currentBuyer && !editing ? '已关联买家' : '关联买家线索' }}
      </span>

      <template v-if="association">
        <template v-if="currentBuyer && !editing">
          <strong class="ibl__name">{{ buyerLabel(currentBuyer) }}</strong>
          <span v-if="currentBuyer.hint" class="ibl__hint">{{ currentBuyer.hint }}</span>
          <span class="ibl__actions">
            <Button class="ibl__link" type="link" size="small" :disabled="busy" @click="editing = true">更换</Button>
            <Popconfirm title="解除这条会话与买家线索的关联？" ok-text="解除关联" cancel-text="取消" @confirm="changeLink(null)">
              <Button class="ibl__link ibl__link--muted" type="link" size="small" :disabled="busy">解除关联</Button>
            </Popconfirm>
          </span>
        </template>
        <template v-else>
          <div class="ibl__picker">
            <Select
              show-search
              size="small"
              class="w-full"
              aria-label="搜索买家线索"
              placeholder="搜索联系人或公司"
              :filter-option="false"
              :disabled="busy"
              :loading="searching"
              :not-found-content="searching ? '正在查找…' : searchFailed ? '查找失败，请重新打开下拉框' : '没有匹配的买家线索'"
              :options="options"
              @search="searchChoices"
              @dropdown-visible-change="$event && searchChoices()"
              @change="changeLink"
            />
          </div>
          <Button size="small" :disabled="busy" @click="startNew">新建线索</Button>
          <Button v-if="editing" class="ibl__link" type="link" size="small" :disabled="busy" @click="editing = false">取消</Button>
        </template>
      </template>
      <span v-else-if="!error" class="ibl__hint">读取中…</span>
      <Button v-else class="ibl__link" type="link" size="small" @click="loadLink">重试</Button>
    </div>

    <p v-if="association && moreChoices && (!currentBuyer || editing)" class="ibl__meta">
      输入姓名或公司名可缩小范围。
    </p>
    <p v-if="error" class="ibl__meta ibl__meta--error" role="alert">{{ error }}</p>
    <p v-else-if="status" class="ibl__meta" role="status">{{ status }}</p>

    <Modal v-model:open="modalOpen" title="新建买家线索" ok-text="创建并关联" cancel-text="取消"
      :confirm-loading="busy" :closable="!busy" :mask-closable="!busy" :keyboard="!busy"
      :cancel-button-props="{ disabled: busy }" @ok="createBuyer">
      <form class="grid gap-3 pt-2" @submit.prevent="createBuyer">
        <label class="grid gap-1 text-sm">联系人姓名
          <Input v-model:value="form.name" :maxlength="120" :disabled="busy" required />
        </label>
        <label class="grid gap-1 text-sm">公司（选填）
          <Input v-model:value="form.company" :maxlength="160" :disabled="busy" />
        </label>
        <label class="grid gap-1 text-sm">电话（选填）
          <Input v-model:value="form.phone" type="tel" :maxlength="40" :disabled="busy" />
        </label>
        <label class="grid gap-1 text-sm">邮箱（选填）
          <Input v-model:value="form.email" type="email" :maxlength="254" :disabled="busy" />
        </label>
        <Alert v-if="modalError" :message="modalError" type="error" show-icon />
      </form>
    </Modal>
  </div>
</template>

<style scoped>
.ibl {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.ibl__row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 8px;
  min-width: 0;
}

.ibl__label {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12.5px;
  font-weight: 500;
  color: var(--gs-fg-muted);
  white-space: nowrap;
}

.ibl__icon {
  flex-shrink: 0;
  color: var(--gs-fg-subtle);
}

.ibl__name {
  font-size: 13px;
  font-weight: 600;
  color: var(--gs-fg);
  overflow-wrap: anywhere;
}

.ibl__hint {
  font-size: 12px;
  color: var(--gs-fg-muted);
  overflow-wrap: anywhere;
}

.ibl__actions {
  display: inline-flex;
  align-items: center;
  gap: 2px;
}

.ibl__link {
  padding-inline: 4px;
  height: auto;
  font-size: 12.5px;
}

.ibl__link--muted {
  color: var(--gs-fg-muted);
}

.ibl__link--muted:hover {
  color: var(--gs-danger-fg);
}

.ibl__picker {
  width: 240px;
  max-width: 100%;
}

.ibl__meta {
  margin: 0;
  font-size: 12px;
  line-height: 18px;
  color: var(--gs-fg-muted);
}

.ibl__meta--error {
  color: var(--gs-danger-fg);
}
</style>
