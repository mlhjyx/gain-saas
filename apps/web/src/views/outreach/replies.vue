<script lang="ts" setup>
import { copyText as copyToClipboard } from '#/utils/clipboard';
import type {
  OutreachReplyBodyView,
  OutreachReplyCopilotView,
  OutreachReplySyncResult,
  OutreachReplyView,
} from '#/api/gainos';
import type { RecipientReviewSummary } from '#/api/outreach-recipient-review';
import type { ReferredContactLead } from '@gain-saas/shared';

import { computed, nextTick, onMounted, onUnmounted, ref, watch, onDeactivated } from 'vue';

import { Alert, Button, Input, Modal, Space, Table, Tag } from 'ant-design-vue';

import { $t } from '#/locales';

import {
  extractReferredContacts,
  formatDateTime,
} from '@gain-saas/shared';

import AsyncSection from '#/components/gainos/async-section.vue';
import EmptyState from '#/components/gainos/empty-state.vue';
import PageContainer from '#/components/gainos/page-container.vue';
import PageHeader from '#/components/gainos/page-header.vue';
import GsCard from '#/components/gainos/ui/gs-card.vue';

import { failureText, gainosApi } from '#/api/gainos';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';

import { useUserStore } from '@vben/stores';
import CommunicationReply from './communication-reply.vue';
import { isolatedEmailDocument } from './isolated-email';
import InboundThreadsSection from './InboundThreadsSection.vue';
import RecipientReviewSection from './RecipientReviewSection.vue';

/**
 * 回复收件箱：
 * - 任何回复/退信/退订/投诉都会在此出现；停发与退订由后端按回信意图判断；
 * - 自动从回信中提取被转交的新联系人邮箱（REFERRAL），仅供查看。
 */
defineOptions({ name: 'OutreachReplies' });

defineProps<{ embedded?: boolean }>();

const { isAdmin, can, loaded: accessLoaded, ensureLoaded } = useWorkspaceAccess();
const canDraftOutreach = computed(() => isAdmin.value || can('outreach.draft'));
const showReadOnlyHint = computed(
  () => accessLoaded.value && !isAdmin.value && !canDraftOutreach.value,
);

const rows = ref<OutreachReplyView[]>([]);
const loading = ref(false);
const syncing = ref(false);
const error = ref<{ title: string; next?: string } | null>(null);
const reviewSectionRef = ref<InstanceType<typeof RecipientReviewSection> | null>(null);
const inboundSectionRef = ref<InstanceType<typeof InboundThreadsSection> | null>(null);
const reviewsByReplyId = ref<Map<string, RecipientReviewSummary>>(new Map());

const referredLeads = computed<ReferredContactLead[]>(() => extractReferredContacts(rows.value));

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const page = await gainosApi.outreachReplies();
    rows.value = Array.isArray(page) ? page : (page?.data ?? []);
  } catch (err) {
    error.value = failureText(err);
    rows.value = [];
  } finally {
    loading.value = false;
  }
}

async function refreshInbox(): Promise<void> {
  if (syncing.value || loading.value) return;
  syncing.value = true;
  try {
    // 先立即刷新已保存记录；S-163 成员和管理员均可请求一次受冷却保护的增量 IMAP 同步。
    await Promise.all([load(), reviewSectionRef.value?.refresh(), inboundSectionRef.value?.refresh(), ensureLoaded()]);
    let shouldReload = false;
    try {
      const res = await gainosApi.syncOutreachReplies({ silentErrorToast: true });
      const sync =
        (res as { data?: OutreachReplySyncResult })?.data ??
        (res as unknown as OutreachReplySyncResult);
      if (sync && sync.processed > 0 && sync.errors > 0) {
        feedback.message.warning($t('gainos.replies.syncFetchedPartialError', { count: sync.processed }));
        shouldReload = true;
      } else if (sync && sync.processed > 0) {
        feedback.message.success($t('gainos.replies.syncFetched', { count: sync.processed }));
        shouldReload = true;
      } else if (sync && sync.errors > 0) {
        feedback.message.warning($t('gainos.replies.syncPartialError'));
      } else if (sync && sync.mailboxesChecked > 0) {
        shouldReload = true;
      }
    } catch {
      feedback.message.warning($t('gainos.replies.syncFailed'));
    }
    if (shouldReload) {
      await Promise.all([load(), reviewSectionRef.value?.refresh(), inboundSectionRef.value?.refresh()]);
    }
  } finally {
    syncing.value = false;
  }
}

function closePreview(): void {
  previewSession.value++;
  previewReply.value = null;
  previewBody.value = null;
  previewError.value = null;
}

function replyReviewLabel(review: RecipientReviewSummary): string {
  if (review.status === 'PENDING') return $t('gainos.recipientReview.replyRowTagPending');
  if (review.status === 'CONFIRMED') return $t('gainos.recipientReview.replyRowTagConfirmed');
  return $t('gainos.recipientReview.replyRowTagDismissed');
}

function replyReviewColor(review: RecipientReviewSummary): string {
  if (review.status === 'PENDING') return 'orange';
  if (review.status === 'CONFIRMED') return 'red';
  return 'default';
}

const previewReply = ref<OutreachReplyView | null>(null);
const previewBody = ref<OutreachReplyBodyView | null>(null);
const previewError = ref<string | null>(null);
const loadingFullReply = ref(false);
const previewSession = ref(0);
const userStore = useUserStore();
watch([() => userStore.userInfo?.workspaceId, () => userStore.userInfo?.id], closePreview);
onDeactivated(closePreview);

async function openReply(row: OutreachReplyView): Promise<void> {
  const session = ++previewSession.value;
  previewReply.value = row;
  const opened = previewReply.value;
  previewBody.value = null;
  previewError.value = null;
  loadingFullReply.value = false;
  try {
    const body = await gainosApi.outreachReplyBody(row.id);
    if (session === previewSession.value && previewReply.value === opened) previewBody.value = body;
  } catch (err) {
    if (session === previewSession.value && previewReply.value === opened) previewError.value = failureText(err).title;
  }
}

async function loadFullReplyBody(event: MouseEvent): Promise<void> {
  const trigger = event.currentTarget;
  const dialog = trigger instanceof HTMLElement ? trigger.closest<HTMLElement>('[role="dialog"]') : null;
  const session = previewSession.value;
  const opened = previewReply.value;
  if (!opened || loadingFullReply.value) return;
  loadingFullReply.value = true;
  try {
    const body = await gainosApi.outreachReplyBody(opened.id, { full: true });
    if (session === previewSession.value && previewReply.value === opened) previewBody.value = body;
  } catch (err) {
    if (session === previewSession.value && previewReply.value === opened) previewError.value = failureText(err).title;
  } finally {
    if (session === previewSession.value) {
      loadingFullReply.value = false;
      // Loading can remove either the button or a focused HTML preview.
      // Restore focus only if this dialog lost it during the update.
      if (dialog?.contains(document.activeElement)) {
        await nextTick();
        if (session === previewSession.value && document.activeElement === document.body) {
          dialog.querySelector<HTMLButtonElement>('.ant-modal-close')?.focus();
        }
      }
    }
  }
}

const emailDocument = computed(() =>
  previewBody.value?.format === 'html' && previewBody.value.body
    ? isolatedEmailDocument(previewBody.value.body)
    : '',
);

const copilotOpen = ref(false);
const copilotLoading = ref(false);
const copilotError = ref<string | null>(null);
const copilotKind = ref('REPLY');
let copilotRequest = 0;
const copilotDraft = ref<OutreachReplyCopilotView | null>(null);

async function openCopilot(row: OutreachReplyView): Promise<void> {
  const request = ++copilotRequest;
  copilotKind.value = row.kind;
  copilotOpen.value = true;
  copilotLoading.value = true;
  copilotError.value = null;
  copilotDraft.value = null;
  try {
    const res = await gainosApi.outreachReplyCopilot(row.id);
    const payload =
      (res as { data?: OutreachReplyCopilotView })?.data ??
      (res as unknown as OutreachReplyCopilotView);
    if (request !== copilotRequest || !copilotOpen.value) return;
    copilotDraft.value =
      payload && typeof payload.summary === 'string' && Array.isArray(payload.checklist)
        ? payload
        : null;
  } catch (err) {
    if (request === copilotRequest) copilotError.value = failureText(err).title;
  } finally {
    if (request === copilotRequest) copilotLoading.value = false;
  }
}

async function copyCopilotText(text: string): Promise<void> {
  if (!text) return;
  try {
    await copyToClipboard(text);
    feedback.message.success($t('gainos.replies.copilotCopied'));
  } catch {
    feedback.message.warning($t('gainos.replies.copilotCopy'));
  }
}

onMounted(() => {
  void ensureLoaded();
  void load();
});

onUnmounted(() => {
  closePreview();
});

const CLASS_TONE: Record<string, string> = {
  POSITIVE: 'success',
  NEGATIVE: 'neutral',
  DELETION_REQUEST: 'warning',
  NEUTRAL: 'neutral',
  OUT_OF_OFFICE: 'warning',
  UNKNOWN: 'neutral',
};

function classLabel(value?: string | null): string {
  const key = `gainos.replies.class.${value ?? 'UNKNOWN'}`;
  const text = $t(key);
  return text === key ? ($t('gainos.replies.class.UNKNOWN') as string) : text;
}

function classBadge(value?: string | null): string {
  return `gs-badge--${CLASS_TONE[value ?? 'UNKNOWN'] ?? 'neutral'}`;
}

function kindLabel(value?: string | null): string {
  const key = `gainos.replies.kind.${value ?? 'REPLY'}`;
  const text = $t(key);
  return text === key ? (value ?? '—') : text;
}

function fmtTime(ts?: string | null): string {
  return formatDateTime(ts) || '—';
}

const columns = [
  { key: 'receivedAt', dataIndex: 'receivedAt', title: $t('gainos.replies.colTime'), width: 170 },
  { key: 'recipientEmail', dataIndex: 'recipientEmail', title: $t('gainos.replies.colRecipient'), width: 240 },
  { key: 'classification', dataIndex: 'classification', title: $t('gainos.replies.colClass'), width: 190 },
  { key: 'subject', dataIndex: 'subject', title: $t('gainos.replies.colSubject') },
  { key: 'action', title: $t('gainos.replies.colAction'), width: 120 },
];
defineExpose({ rows, error, loading, syncing, inboundSectionRef, openReply, openCopilot, refreshInbox, load });
</script>

<template>
  <PageContainer :compact="embedded" :class="{ 'rpl--embedded': embedded }">
    <PageHeader v-if="!embedded" :subtitle="$t('gainos.replies.subtitle')" :title="$t('gainos.replies.title')">
      <template #actions>
        <Button :disabled="loading || syncing" :loading="loading || syncing" @click="refreshInbox">
          {{ $t('gainos.common.refresh') }}
        </Button>
      </template>
    </PageHeader>
    <div v-else class="rpl__embedded-head">
      <p class="rpl__sub">{{ $t('gainos.replies.subtitle') }}</p>
      <Button :disabled="loading || syncing" :loading="loading || syncing" @click="refreshInbox">
        {{ $t('gainos.common.refresh') }}
      </Button>
    </div>

    <Alert
      v-if="showReadOnlyHint"
      :message="$t('gainosP0.access.outreachReadonlyHint')"
      data-gs="outreach-readonly-hint"
      role="status"
      show-icon
      type="info"
    />

    <RecipientReviewSection
      ref="reviewSectionRef"
      @reviews-loaded="reviewsByReplyId = $event"
    />

    <InboundThreadsSection ref="inboundSectionRef" />

    <GsCard
      v-if="referredLeads.length > 0"
      :title="$t('gainos.replies.referralTitle')"
      data-gs="referral-leads-card"
    >
      <p class="rpl__ref-desc">{{ $t('gainos.replies.referralDesc') }}</p>
      <ul class="rpl__ref-list">
        <li
          v-for="item in referredLeads"
          :key="`${item.replyId}-${item.referredEmail}`"
          class="rpl__ref-item"
          data-gs="referral-lead-row"
        >
          <div class="rpl__ref-meta">
            <Space :size="6" wrap>
              <strong>{{ item.referredEmail }}</strong>
              <Tag v-if="item.sourceEmail" :bordered="false" class="m-0 text-xs">
                {{ $t('gainos.replies.referralSource') }}: {{ item.sourceEmail }}
              </Tag>
              <span v-if="item.receivedAt" class="rpl__ref-time">{{ fmtTime(item.receivedAt) }}</span>
            </Space>
            <small v-if="item.subject" class="rpl__snippet">{{ item.subject }}</small>
          </div>
        </li>
      </ul>
    </GsCard>

    <GsCard :title="$t('gainos.replies.outboundSectionTitle')" data-gs="outbound-replies-section">
    <AsyncSection
      :error="error"
      :empty="!loading && !error && rows.length === 0"
      :loading="loading"
      :loading-text="$t('gainos.common.loading')"
      :retry-text="$t('gainos.common.retry')"
      @retry="load"
    >
      <template #empty>
        <EmptyState :title="$t('gainos.replies.empty')">
          <template #actions>
            <Button type="primary" @click="$router.push('/outreach?tab=batches')">
              {{ $t('gainos.outreach.title') }}
            </Button>
            <Button @click="$router.push('/leads')">
              {{ $t('gainos.leads.title') }}
            </Button>
          </template>
        </EmptyState>
      </template>
      <Table
        :columns="columns"
        :data-source="rows"
        :pagination="false"
        :scroll="{ x: 720 }"
        row-key="id"
        size="middle"
      >
        <template #bodyCell="{ column, record }">
          <template v-if="column.key === 'receivedAt'">{{ fmtTime(record.receivedAt) }}</template>
          <template v-else-if="column.key === 'recipientEmail'">{{ record.recipientEmail ?? '—' }}</template>
          <template v-else-if="column.key === 'classification'">
            <Space :size="4" wrap>
              <span class="gs-badge" :class="classBadge(record.classification)">{{ classLabel(record.classification) }}</span>
              <span class="rpl__kind">{{ kindLabel(record.kind) }}</span>
              <Tag
                v-if="reviewsByReplyId.get((record as OutreachReplyView).id)"
                :bordered="false"
                :color="replyReviewColor(reviewsByReplyId.get((record as OutreachReplyView).id)!)"
                class="m-0 cursor-pointer text-xs"
                data-gs="reply-row-review-link"
                role="button"
                tabindex="0"
                @click="reviewSectionRef?.openByReplyId((record as OutreachReplyView).id)"
                @keydown.enter.prevent="reviewSectionRef?.openByReplyId((record as OutreachReplyView).id)"
                @keydown.space.prevent="reviewSectionRef?.openByReplyId((record as OutreachReplyView).id)"
              >
                {{ replyReviewLabel(reviewsByReplyId.get((record as OutreachReplyView).id)!) }}
              </Tag>
            </Space>
          </template>
          <template v-else-if="column.key === 'subject'">
            <Button class="rpl__subject" type="link" @click="openReply(record as OutreachReplyView)">
              {{ record.subject || $t('gainos.replies.noSubject') }}
            </Button>
          </template>
          <template v-else-if="column.key === 'action'">
            <Button data-gs="reply-copilot-btn" size="small" @click="openCopilot(record as OutreachReplyView)">
              {{ $t(record.kind === 'REPLY' ? 'gainos.replies.copilotAction' : 'gainos.replies.handlingAdvice') }}
            </Button>
          </template>
        </template>
      </Table>
    </AsyncSection>
    </GsCard>

    <Modal
      :footer="null"
      :open="Boolean(previewReply)"
      :title="previewReply?.subject || $t('gainos.replies.noSubject')"
      :width="800"
      destroy-on-close
      @cancel="closePreview"
    >
      <p v-if="isAdmin && previewReply" class="rpl__sub">
        {{ $t('gainos.replies.replyId') }} · <code>{{ previewReply.id }}</code>
      </p>
      <Alert v-if="previewError" :message="previewError" role="alert" show-icon type="error" />
      <p v-else-if="!previewBody" role="status">{{ $t('gainos.common.loading') }}</p>
      <template v-else>
        <Alert
          v-if="previewBody.format === 'excerpt'"
          :message="$t('gainos.replies.originalUnavailableExcerpt')"
          class="mb-3"
          show-icon
          type="info"
        />
        <Alert
          v-else-if="previewBody.truncated"
          :message="previewBody.canLoadFull ? $t('gainos.replies.truncatedReplyHint') : $t('gainos.replies.truncatedReplyLimit')"
          class="mb-3"
          data-gs="reply-truncated-alert"
          show-icon
          type="warning"
        >
          <template v-if="previewBody.canLoadFull" #action>
            <Button
              :loading="loadingFullReply"
              data-gs="load-full-reply-btn"
              size="small"
              type="primary"
              @click="loadFullReplyBody"
            >
              {{ $t('gainos.replies.loadFullReplyBtn') }}
            </Button>
          </template>
        </Alert>
        <p v-if="previewBody.format === 'unavailable'" class="rpl__sub">
          {{ $t('gainos.replies.originalUnavailable') }}
        </p>
        <iframe
          v-else-if="emailDocument"
          :srcdoc="emailDocument"
          :title="$t('gainos.replies.originalBody')"
          class="rpl__email-frame"
          referrerpolicy="no-referrer"
          sandbox=""
        />
        <div v-else class="rpl__email-text">{{ previewBody.body }}</div>
      </template>
      <CommunicationReply
        v-if="previewReply"
        :key="previewSession"
        :id="previewReply.id"
        :admin="isAdmin && previewReply.kind === 'REPLY'"
      />
    </Modal>

    <Modal
      :footer="null"
      :open="copilotOpen"
      :title="$t(copilotKind === 'REPLY' ? 'gainos.replies.copilotTitle' : 'gainos.replies.handlingAdvice')"
      :width="640"
      data-gs="reply-copilot-modal"
      @cancel="copilotOpen = false"
    >
      <p v-if="copilotLoading" class="rpl__sub">{{ $t('gainos.common.loading') }}</p>
      <Alert v-else-if="copilotError" :message="copilotError" role="alert" show-icon type="error" />
      <div v-else-if="copilotDraft" class="rpl__copilot">
        <Alert
          :message="copilotDraft.summary"
          :type="copilotDraft.sendBlocked ? 'error' : 'info'"
          show-icon
        />
        <div v-if="copilotDraft.checklist.length > 0" class="rpl__copilot-block">
          <div class="rpl__copilot-label">{{ $t('gainos.replies.copilotChecklist') }}</div>
          <ul class="rpl__copilot-list">
            <li v-for="(tip, idx) in copilotDraft.checklist" :key="idx">{{ tip }}</li>
          </ul>
        </div>
        <template v-if="!copilotDraft.sendBlocked && copilotDraft.suggestedBody">
          <div class="rpl__copilot-block">
            <div class="rpl__copilot-label">{{ $t('gainos.replies.copilotSubject') }}</div>
            <Input :value="copilotDraft.suggestedSubject ?? ''" readonly />
          </div>
          <div class="rpl__copilot-block">
            <div class="rpl__copilot-head">
              <span class="rpl__copilot-label">{{ $t('gainos.replies.copilotBody') }}</span>
              <Button size="small" @click="copyCopilotText(copilotDraft.suggestedBody ?? '')">
                {{ $t('gainos.replies.copilotCopy') }}
              </Button>
            </div>
            <Input.TextArea :rows="6" :value="copilotDraft.suggestedBody" readonly />
          </div>
        </template>
        <p v-else-if="!copilotDraft.sendBlocked" class="rpl__sub">
          {{ $t('gainos.replies.copilotNoDraft') }}
        </p>
      </div>
    </Modal>
  </PageContainer>
</template>

<style scoped>
.rpl--embedded { padding: 0; max-width: none; margin: 0; gap: 12px; }
.rpl__embedded-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }
.rpl__sub { margin: 0; font-size: 13px; color: var(--gs-fg-muted); }
.rpl__kind { margin-left: 8px; font-size: 12px; color: var(--gs-fg-subtle); }
.rpl__subject { padding-inline: 0; max-width: 100%; height: auto; white-space: normal; text-align: left; }
.rpl__email-text { white-space: pre-wrap; overflow-wrap: anywhere; overflow: auto; max-height: 65vh; }
.rpl__email-frame { display: block; width: 100%; height: 65vh; border: 1px solid var(--gs-divider); background: white; }
.rpl__snippet { display: block; margin-top: 4px; color: var(--gs-fg-subtle); font-size: 12.5px; }
.rpl__ref-desc { margin: 0 0 10px; font-size: 12.5px; color: var(--gs-fg-muted); }
.rpl__ref-list { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.rpl__ref-item { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 12px; border: 1px solid var(--gs-divider); border-radius: 10px; background: var(--gs-surface); }
.rpl__ref-meta { display: grid; gap: 2px; }
.rpl__ref-time { font-size: 12px; color: var(--gs-fg-subtle); }
.rpl__copilot { display: grid; gap: 12px; }
.rpl__copilot-block { display: grid; gap: 6px; }
.rpl__copilot-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
.rpl__copilot-label { font-size: 13px; font-weight: 500; color: var(--gs-fg); }
.rpl__copilot-list { margin: 0; padding-left: 18px; display: grid; gap: 4px; font-size: 13px; color: var(--gs-fg-muted); }
</style>
