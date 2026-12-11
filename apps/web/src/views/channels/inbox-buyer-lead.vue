<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Alert, Button, Input, Modal, Popconfirm, Select } from 'ant-design-vue';

import { chatApi, type ChatBuyerLead } from '#/api/channels';

const props = defineProps<{ conversationId: string }>();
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
  } catch (cause) {
    modalError.value = await errorMessage(cause, '没能新建并关联，已保留填写内容，请重试。');
  } finally {
    busy.value = false;
  }
}

onMounted(loadLink);
onBeforeUnmount(() => { clearTimeout(searchTimer); searchVersion++; });
</script>

<template>
  <section class="border-t border-[var(--gs-border)] pt-3" aria-label="买家线索">
    <div class="flex flex-wrap items-center gap-2">
      <span class="me-1 text-sm font-medium">{{ currentBuyer && !editing ? '已关联买家线索' : '关联买家线索' }}</span>
      <template v-if="association">
        <template v-if="currentBuyer && !editing">
          <strong class="break-words text-sm">{{ buyerLabel(currentBuyer) }}</strong>
          <span v-if="currentBuyer.hint" class="text-xs text-[var(--gs-fg-2)]">{{ currentBuyer.hint }}</span>
          <Button type="link" size="small" :disabled="busy" @click="editing = true">更换</Button>
          <Popconfirm title="解除这条会话与买家线索的关联？" ok-text="解除关联" cancel-text="取消" @confirm="changeLink(null)">
            <Button type="link" size="small" :disabled="busy">解除关联</Button>
          </Popconfirm>
        </template>
        <template v-else>
          <div class="w-64 max-w-full">
            <Select
              show-search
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
          <Button :disabled="busy" @click="startNew">＋ 新建线索</Button>
          <Button v-if="editing" type="link" :disabled="busy" @click="editing = false">取消更换</Button>
        </template>
      </template>
      <Button v-else-if="error" type="link" size="small" @click="loadLink">重试</Button>
    </div>
    <p v-if="association && moreChoices && (!currentBuyer || editing)" class="mb-0 mt-2 text-xs text-[var(--gs-fg-2)]">
      输入姓名或公司名可缩小范围。
    </p>
    <p v-if="error" class="mb-0 mt-2 text-sm text-[var(--gs-danger-fg)]" role="alert">{{ error }}</p>
    <p v-else-if="status" class="mb-0 mt-2 text-sm text-[var(--gs-fg-2)]" role="status">{{ status }}</p>

    <Modal v-model:open="modalOpen" title="新建买家线索" ok-text="创建并关联" cancel-text="取消"
      :confirm-loading="busy" :closable="!busy" :mask-closable="!busy" :keyboard="!busy"
      :cancel-button-props="{ disabled: busy }" @ok="createBuyer">
      <form class="grid gap-3 pt-2" @submit.prevent="createBuyer">
        <label class="grid gap-1">联系人姓名
          <Input v-model:value="form.name" :maxlength="120" :disabled="busy" required />
        </label>
        <label class="grid gap-1">公司（选填）
          <Input v-model:value="form.company" :maxlength="160" :disabled="busy" />
        </label>
        <label class="grid gap-1">电话（选填）
          <Input v-model:value="form.phone" type="tel" :maxlength="40" :disabled="busy" />
        </label>
        <label class="grid gap-1">邮箱（选填）
          <Input v-model:value="form.email" type="email" :maxlength="254" :disabled="busy" />
        </label>
        <Alert v-if="modalError" :message="modalError" type="error" show-icon />
      </form>
    </Modal>
  </section>
</template>
