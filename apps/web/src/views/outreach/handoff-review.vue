<script lang="ts" setup>
import { onMounted, onUnmounted, ref } from 'vue';
import { Alert, Button, Input } from 'ant-design-vue';
import { handoffs, type PendingHandoff } from '#/api/outreach-handoff';

const props = defineProps<{ batchId: string }>();
const emit = defineEmits<{ settled: [batchId: string, state: string] }>();
const rows = ref<PendingHandoff[]>([]);
const active = ref<PendingHandoff>();
const mailboxAddress = ref('');
const messageId = ref('');
const busy = ref(false);
const error = ref('');
const notice = ref('');
let disposed = false;

function reset(row?: PendingHandoff) {
  active.value = row;
  mailboxAddress.value = '';
  messageId.value = '';
  error.value = '';
}

async function load() {
  busy.value = true;
  reset();
  try {
    rows.value = await handoffs.list(props.batchId);
  } catch {
    error.value = '暂时无法读取待核交接，请刷新后核对。';
  } finally {
    busy.value = false;
  }
}

async function review() {
  const row = active.value;
  if (!row || !row.known || busy.value || !mailboxAddress.value.trim() || !messageId.value.trim()) return;
  busy.value = true;
  error.value = '';
  try {
    const result = await handoffs.review(props.batchId, {
      sendId: row.sendId, mailboxAddress: mailboxAddress.value.trim(), messageId: messageId.value.trim(),
      action: row.proof ? 'confirm' : 'request',
    });
    if (disposed) return;
    if (result.state !== 'UNCONFIRMED') {
      emit('settled', props.batchId, result.state);
    } else {
      notice.value = '已登记待核申请。未取得原始回执前继续保留占位。';
      await load();
    }
  } catch {
    error.value = '未能确认结果。请核对原发件信箱和完整 Message-ID，刷新查看最新状态，勿重发。';
  } finally {
    busy.value = false;
  }
}

onMounted(load);
onUnmounted(() => { disposed = true; });
</script>

<template>
  <section v-if="rows.length || error" aria-label="待核交接" class="handoff">
    <header>
      <strong>待核交接 · {{ rows.length }}</strong>
      <Button size="small" :disabled="busy" @click="load">刷新</Button>
    </header>
    <p>仅依据发送时留存的服务器回执更新台账。核对不会发送邮件，也不能证明收件人已收到。</p>
    <Alert v-if="error" type="warning" :message="error" show-icon />
    <p v-if="notice" role="status">{{ notice }}</p>
    <article v-for="row in rows" :key="row.sendId">
      <strong>{{ new Date(row.createdAt).toLocaleString() }} · 第 {{ row.attempt }} 次尝试</strong>
      <span>发件域 {{ row.mailboxDomain ?? '未知' }} · 草稿 {{ row.draftId }}</span>
      <span>Message-ID · {{ row.messageId ?? '缺失' }}</span>
      <p v-if="!row.known">缺少原准发依据，保留待核，不能人工放行。</p>
      <p v-else-if="row.proof === 'ACCEPTED'">SMTP 250 · 服务器已接受，等待补记。</p>
      <p v-else-if="row.proof === 'NOT_SENT'">SMTP {{ row.statusCode }} · 服务器明确拒收。核对后仍须重新审批。</p>
      <p v-else>{{ row.requested ? '已登记待核申请。' : '没有可核销的服务器回执。' }}禁止推断未发送。</p>
      <template v-if="row.known && (row.proof || !row.requested)">
        <div v-if="active?.sendId === row.sendId" class="fields">
          <Input v-model:value="mailboxAddress" aria-label="原发件信箱" placeholder="原发件信箱" :disabled="busy" :maxlength="320" />
          <Input v-model:value="messageId" aria-label="完整 Message-ID" placeholder="完整 Message-ID，不含尖括号" :disabled="busy" :maxlength="256" />
          <div>
            <Button :loading="busy" :disabled="!messageId.trim() || !mailboxAddress.trim()" @click="review">
              {{ row.proof ? '按原回执更新台账' : '登记待核申请' }}
            </Button>
            <Button type="link" :disabled="busy" @click="reset()">取消</Button>
          </div>
        </div>
        <Button v-else size="small" :disabled="busy" @click="reset(row)">核对发送记录</Button>
      </template>
    </article>
  </section>
</template>

<style scoped>
.handoff { display: grid; gap: 12px; padding: 16px; background: var(--gs-surface-2); border-radius: 10px; overflow-wrap: anywhere; }
header { display: flex; justify-content: space-between; align-items: center; }
article, .fields { display: grid; gap: 8px; }
article { border-top: 1px solid var(--gs-divider); padding-top: 12px; justify-items: start; }
.fields { width: 100%; }
p { margin: 0; }
span { color: var(--gs-fg-muted); font-size: 12px; }
</style>
