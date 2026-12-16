<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { Alert, Button, Modal, Skeleton, Space, Tag } from 'ant-design-vue';
import { formatDateTime } from '@gain-saas/shared';

import {
  chatApi,
  type ChatMessageView,
  type ChatPurchaseSourceMessageResult,
} from '#/api/channels';
import { failureText } from '#/api/gainos';
import type { Source } from '#/api/purchases';
import ErrorNotice from '#/components/error-notice.vue';
import { tr } from './labels';

const props = defineProps<{ source: Source }>();
const router = useRouter();
const open = ref(false);
const loading = ref(false);
const error = ref<ReturnType<typeof failureText>>();
const verifiedResult = ref<Extract<ChatPurchaseSourceMessageResult, { verified: true }>>();
const unverifiedResult = ref<Extract<ChatPurchaseSourceMessageResult, { verified: false }>>();

function unverifiedTitle(reason: string): string {
  switch (reason) {
    case 'REBIND_PROOF_MISSING':
      return tr(
        '原业务号码连续性暂无法核实（缺少同号重绑证明）',
        'Business number continuity cannot be verified (missing rebind proof)',
      );
    case 'ACCOUNT_MISMATCH':
      return tr(
        '原业务号码连续性暂无法核实（账号不匹配）',
        'Business number continuity cannot be verified (account mismatch)',
      );
    case 'MESSAGE_NOT_FOUND':
      return tr('未找到对应的原始来信', 'Original incoming message not found');
    default:
      return tr('原业务号码连续性暂无法核实', 'Original message continuity cannot be verified');
  }
}

function messageTime(msg: ChatMessageView): string {
  return formatDateTime(msg.sentAt ?? msg.createdAt);
}

async function locate() {
  const source = props.source;
  if (!source.threadId || source.origin !== 'chat' || loading.value) return;
  verifiedResult.value = undefined;
  unverifiedResult.value = undefined;
  error.value = undefined;
  open.value = true;
  loading.value = true;
  try {
    const res = await chatApi.purchaseSourceMessage(source.id);
    if (res.verified) {
      verifiedResult.value = res;
    } else {
      unverifiedResult.value = res;
    }
  } catch (cause) {
    error.value = failureText(cause);
  } finally {
    loading.value = false;
  }
}

function openInInbox(conversationId: string) {
  open.value = false;
  void router.push(`/inbox/${encodeURIComponent(conversationId)}`);
}
</script>

<template>
  <Button v-if="source.origin === 'chat' && source.threadId" type="link" @click="locate">
    {{ tr('查看原消息', 'View original message') }}
  </Button>
  <Modal v-model:open="open" :title="tr('会话来信原件', 'Original incoming message')" :footer="null" destroy-on-close>
    <Skeleton v-if="loading" active />
    <ErrorNotice v-else-if="error" v-bind="error" />

    <div v-else-if="verifiedResult" class="grid gap-3 pt-1">
      <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--gs-fg-muted)]">
        <Space :size="6" wrap>
          <span>{{ messageTime(verifiedResult.message) }}</span>
          <Tag v-if="verifiedResult.accountContinuity === 'verified_rebind'" color="blue">
            {{ tr('已验证同号重绑', 'Verified same-number rebind') }}
          </Tag>
          <Tag v-else color="green">
            {{ tr('原账号已核实', 'Original account verified') }}
          </Tag>
        </Space>
        <Button type="link" size="small" @click="openInInbox(verifiedResult.conversationId)">
          {{ tr('在共享收件箱中打开', 'Open in Shared Inbox') }}
        </Button>
      </div>

      <Alert
        v-if="verifiedResult.accountContinuity === 'verified_rebind'"
        type="info"
        show-icon
        :message="
          tr(
            '该会话曾经历同一业务号码重绑，系统已核验同号指纹连续性，以下为原入站消息。',
            'This conversation went through a same-number rebind; continuity has been verified.',
          )
        "
      />

      <p class="m-0 whitespace-pre-wrap break-words rounded-lg border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-3 text-sm">
        {{
          verifiedResult.message.content?.trim() ||
          tr('原文暂不可用或只含附件。', 'Text unavailable or attachments only.')
        }}
      </p>

      <div v-if="verifiedResult.message.attachments.length" class="grid gap-1.5 text-xs">
        <strong>{{ tr('附带原件', 'Attachments') }}</strong>
        <a
          v-for="att in verifiedResult.message.attachments"
          :key="att.id"
          :href="
            chatApi.attachmentPath(verifiedResult.conversationId, verifiedResult.message.id, att.id, {
              download: true,
            })
          "
          target="_blank"
          rel="noopener"
          class="text-[var(--gs-accent-fg)]"
        >
          {{ att.filename || tr('附件', 'Attachment') }}
        </a>
      </div>
    </div>

    <div v-else-if="unverifiedResult" class="grid gap-3 pt-1">
      <Alert
        type="warning"
        show-icon
        :message="unverifiedTitle(unverifiedResult.reason)"
        :description="unverifiedResult.message"
      />
      <p class="m-0 text-xs text-[var(--gs-fg-muted)]">
        {{
          tr(
            '为防止换号误认或跨会话错看，系统不会在连续性未核实时展示消息正文。',
            'To prevent cross-account misattribution, message content is hidden when account continuity cannot be verified.',
          )
        }}
      </p>
    </div>

    <p v-else>{{ tr('未找到这条来信。', 'This message was not found.') }}</p>
  </Modal>
</template>
