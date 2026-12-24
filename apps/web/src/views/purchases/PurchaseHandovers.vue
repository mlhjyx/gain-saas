<script setup lang="ts">
import type { HandoverCommand, HandoverItem, HandoverList } from '#/api/purchase-handovers';

import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue';
import { Button, Modal, Select, Tag } from 'ant-design-vue';

import { getHandovers, submitHandover } from '#/api/purchase-handovers';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { newAttemptId } from '#/utils/attempt-id';
import { tr } from './labels';

type Action = HandoverCommand['action'];
const props = defineProps<{ canManage: boolean }>();
const emit = defineEmits<{ refresh: [] }>();
const { ensureLoaded, isAdmin, role } = useWorkspaceAccess();
const page = shallowRef<HandoverList>();
const cursor = ref<string>();
const loading = ref(false);
const failed = ref(false);
const disabled = ref(false);
const authorized = computed(() => !!page.value && !!role.value &&
  page.value.admin === isAdmin.value && page.value.admin === props.canManage);
const dialog = shallowRef<{ item: HandoverItem; action: Action; retry?: HandoverCommand }>();
const recipient = ref<string>();
const submitting = ref(false);
const retry = computed(() => dialog.value?.retry);
const candidates = computed(() => (page.value?.candidates ?? [])
  .filter(({ id }) => dialog.value?.item.stale || id !== dialog.value?.item.recipientId)
  .map(({ id, name }) => ({ value: id, label: name })));
const validRecipient = computed(() => candidates.value.some((item) => item.value === recipient.value));

let disposed = false;
onBeforeUnmount(() => { disposed = true; });
onMounted(() => load());

async function load(after?: string) {
  if (loading.value || dialog.value) return;
  loading.value = true;
  failed.value = false;
  page.value = undefined;
  try {
    const [result] = await Promise.all([getHandovers(after), ensureLoaded()]);
    page.value = result;
    cursor.value = after;
  } catch (error) {
    disabled.value = (error as { response?: { status: number } })?.response?.status === 404;
    failed.value = !disabled.value;
  } finally {
    loading.value = false;
  }
}

function allowed(item: HandoverItem, action: Action) {
  if (!authorized.value || !page.value?.items.includes(item)) return false;
  if (action === 'cancel') return page.value.admin && !!item.recipientId && item.canCancel === true;
  if (item.blocked !== false) return false;
  if (action === 'offer') return page.value.admin && item.canOffer === true;
  return item.stale === false && item.canAccept === true;
}

function caption(item: HandoverItem, action: Action) {
  if (action === 'cancel') return tr('撤回交接', 'Withdraw handover');
  if (action === 'accept') return tr('确认接收', 'Accept handover');
  return item.recipientId || item.stale ? tr('改派接收人', 'Change recipient') : tr('指定接收人', 'Choose recipient');
}

function open(item: HandoverItem, action: Action) {
  if (dialog.value || !allowed(item, action)) return;
  dialog.value = { item, action };
  recipient.value = undefined;
}

async function refresh() {
  dialog.value = undefined;
  recipient.value = undefined;
  page.value = undefined;
  emit('refresh');
  // The parent normally remounts this list, but can ignore refresh while busy.
  await nextTick();
  if (!disposed) await load();
}

function close() {
  if (submitting.value) return;
  if (retry.value) return refresh();
  dialog.value = undefined;
  recipient.value = undefined;
}

async function save() {
  if (submitting.value || !dialog.value) return;
  const { item, action, retry: previous } = dialog.value;
  if (!allowed(item, action) || (action === 'offer' && !validRecipient.value)) return;
  if (previous && (previous.projectId !== item.projectId || previous.version !== item.version ||
      previous.action !== action || (previous.action === 'offer' && previous.recipientId !== recipient.value))) {
    return refresh();
  }
  const command: HandoverCommand = previous ?? {
    projectId: item.projectId, version: item.version, requestId: newAttemptId(),
    ...(action === 'offer' ? { action, recipientId: recipient.value! } : { action }),
  };
  submitting.value = true;
  try {
    await submitHandover(command);
    feedback.message.success(tr('交接请求已处理，请核对最新状态。', 'Request processed. Check the latest status.'));
  } catch (error) {
    const status = (error as { response?: { status: number } })?.response?.status;
    if (!status || status >= 500 || status === 408) {
      // A lost or malformed response can follow a committed write. Replay the identical request only.
      dialog.value = { item, action, retry: command };
      return;
    }
    feedback.message.warning(tr('无法完成交接，请核对最新状态与权限。', 'Handover failed. Check the current status and your access.'));
  } finally {
    submitting.value = false;
  }
  await refresh();
}
</script>

<template>
  <section v-if="!disabled" class="grid min-w-0 gap-2" data-gs="purchase-handovers" :aria-busy="loading || submitting">
    <div class="flex flex-wrap items-center gap-2">
      <strong>{{ tr('采购项目交接', 'Purchase handovers') }}</strong>
      <Tag v-if="page && authorized" data-gs="handover-total">
        {{ page.admin ? tr('剩余项目', 'Remaining projects') : tr('待我接收', 'Awaiting my acceptance') }} · {{ page.total }}
      </Tag>
    </div>
    <div v-if="failed || (page && !authorized)" role="alert">
      {{ tr('交接清单暂不可用，请刷新后核对。', 'Handovers unavailable. Refresh to check again.') }}
      <Button size="small" @click="refresh">{{ tr('刷新', 'Refresh') }}</Button>
    </div>
    <template v-else-if="page && authorized">
      <p v-if="page.total">
        {{ tr('接收人确认后才会变更项目和关联跟进的负责人。个人授权不会转移，也不会自动发送消息。',
          'Ownership of the project and linked follow-ups changes only on acceptance. Personal permissions stay with each user. No messages are sent automatically.') }}
      </p>
      <article v-for="item in page.items" :key="item.projectId" class="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--gs-border)] py-3 [overflow-wrap:anywhere]" :data-handover-id="item.projectId">
        <div class="grid min-w-0 gap-1">
          <strong>{{ page.admin && item.title || tr('待接收项目', 'Pending project') }} · {{ item.projectId.slice(0, 8) }}</strong>
          <span v-if="page.admin">{{ tr('原负责人', 'Former owner') }} · {{ item.formerOwnerName || '—' }}</span>
          <span>{{ tr('关联跟进', 'Linked follow-ups') }} · {{ item.followupCount }}</span>
          <span v-if="page.admin && item.recipientId && !item.stale">
            {{ tr('等待接收', 'Awaiting acceptance') }} · {{ item.recipientName || '—' }}
          </span>
          <span v-if="item.blocked" role="status">
            {{ tr('请先核对关联跟进的归属和关联项目。', 'Review follow-up ownership and links to other projects before proceeding.') }}
          </span>
          <span v-else-if="item.stale" role="status">
            {{ tr('原交接已失效，请管理员重新指定接收人。', 'This handover expired. An administrator must choose a recipient again.') }}
          </span>
        </div>
        <div class="flex flex-wrap gap-2">
          <Button v-if="allowed(item, 'accept')" type="primary" data-gs="handover-accept" @click="open(item, 'accept')">
            {{ caption(item, 'accept') }}
          </Button>
          <Button v-if="allowed(item, 'offer')" data-gs="handover-offer" @click="open(item, 'offer')">
            {{ caption(item, 'offer') }}
          </Button>
          <Button v-if="allowed(item, 'cancel')" data-gs="handover-cancel" @click="open(item, 'cancel')">
            {{ caption(item, 'cancel') }}
          </Button>
        </div>
      </article>
      <div v-if="cursor || page.nextCursor" class="flex flex-wrap gap-2">
        <Button v-if="cursor" data-gs="handover-first" @click="load()">{{ tr('回到首页', 'First page') }}</Button>
        <Button v-if="page.nextCursor" data-gs="handover-next" @click="load(page.nextCursor)">{{ tr('下一页', 'Next page') }}</Button>
      </div>
      <Modal
        v-if="dialog"
        open
        :title="caption(dialog.item, dialog.action)"
        :mask-closable="false"
        :keyboard="!submitting"
        :closable="!submitting"
        :confirm-loading="submitting"
        :cancel-button-props="{ disabled: submitting }"
        :ok-button-props="{ disabled: dialog.action === 'offer' && !validRecipient }"
        :ok-text="retry ? tr('重试原请求', 'Retry request') : tr('确认', 'Confirm')"
        :cancel-text="retry ? tr('刷新核对', 'Refresh') : tr('取消', 'Cancel')"
        @cancel="close"
        @ok="save"
      >
        <div class="grid min-w-0 gap-3 break-words" data-gs="handover-dialog">
          <strong>{{ page.admin && dialog.item.title || tr('待接收项目', 'Pending project') }} · {{ dialog.item.projectId.slice(0, 8) }}</strong>
          <span>{{ tr('关联跟进', 'Linked follow-ups') }} · {{ dialog.item.followupCount }}</span>
          <span v-if="page.admin && dialog.item.recipientId && !dialog.item.stale">
            {{ tr('当前接收人', 'Current recipient') }} · {{ dialog.item.recipientName || '—' }}
          </span>
          <template v-if="dialog.action === 'offer'">
            <Select
              v-if="candidates.length"
              v-model:value="recipient"
              data-gs="handover-recipient"
              :options="candidates"
              :disabled="!!retry || submitting"
              :placeholder="tr('选择本企业接收人', 'Choose a recipient in your company')"
              :aria-label="tr('接收人', 'Recipient')"
              show-search
              option-filter-prop="label"
            />
            <p v-else>{{ tr('暂无其他可接收的企业成员。', 'No other eligible members are available.') }}</p>
            <p>{{ tr('接收人确认后才会变更负责人。', 'Ownership changes only after the recipient accepts.') }}</p>
          </template>
          <p v-else-if="dialog.action === 'cancel'">
            {{ tr('撤回后项目仍待交接。', 'The project will still need a recipient.') }}
          </p>
          <p v-else>
            {{ tr('确认后，你将负责此项目及关联跟进。个人授权不会转移，也不会自动发送消息。',
              'You will own this project and its linked follow-ups. Personal permissions stay with each user. No messages are sent automatically.') }}
          </p>
          <p v-if="retry" role="alert">
            {{ tr('处理结果未知。请重试同一请求或刷新核对。', 'Result unknown. Retry the same request or refresh to check.') }}
          </p>
        </div>
      </Modal>
    </template>
  </section>
</template>
