<script setup lang="ts">
import { confirmChange, inboxEdits, inboxReplyRefresh } from "./communication";
import { computed, inject, nextTick, onBeforeUnmount, onDeactivated, onMounted, ref, watch } from "vue";
import { preferences } from "@vben/preferences";
import { Button, Input, Space } from "ant-design-vue";
import { replyApi, type Action, type ManualView, type Source } from "#/api/communication-mail";
import { newAttemptId } from "#/utils/attempt-id";
import { t, statusOf } from "./communication";
import CommunicationSuggest from "./communication-suggest.vue";
import { draftAction, matchesSavedReply } from "./manual-reply-actions";

const props = defineProps<{ id: string; mode?: "formal" | "stub"; source?: Source; externallyAnswered?: boolean; inline?: boolean; active?: boolean }>();
const edits = inject(inboxEdits, null);
const emit = defineEmits<{ stale: []; missing: []; revoked: []; ready: [] }>();
const api = computed(() => replyApi(props.id));
const view = ref<ManualView>();
const isFormal = computed(() => (view.value?.mode ?? props.mode) === "formal");
const subject = ref("");
const body = ref("");
const busy = ref(false);
const pendingAction = ref<"read" | "save" | Action | null>(null);
const error = ref("");
const conflict = ref(false);
const revoked = ref(false);
const attempt = ref<{
  action: Action | "save";
  requestId: string;
  version: number;
  approvalId: string | null;
  retryOfSendId: string | null;
}>();
let epoch = 0;
let intent = 0;
function cancelIntent() { intent++; }
watch([() => props.active, () => props.externallyAnswered], cancelIntent, { flush: "sync" });
onDeactivated(cancelIntent);

watch(
  () => props.id,
  () => {
    epoch++;
    view.value = undefined;
    subject.value = "";
    body.value = "";
    busy.value = false;
    pendingAction.value = null;
    error.value = "";
    conflict.value = false;
    revoked.value = false;
    attempt.value = undefined;
  },
);

const version = computed(() => view.value?.draft?.version ?? 0);
watch([subject, body, version], () => {
  if (attempt.value?.action === "save") attempt.value = undefined;
}, { flush: "sync" });
const dirty = computed(
  () =>
    subject.value !== (view.value?.draft?.subject ?? view.value?.defaultSubject ?? "") ||
    body.value !== (view.value?.draft?.body ?? ""),
);
// A list refresh can see an external reply before the editor is safe to reload.
const answered = computed(() => props.externallyAnswered || view.value?.reasonCode === "EXTERNAL_REPLY_SENT");
const draftOpen = computed(
  () =>
    view.value &&
    (view.value.eligibility || !!view.value.draft || view.value.reasonCode === "EXTERNAL_REPLY_SENT") &&
    !busy.value &&
    !conflict.value &&
    (!view.value.status || view.value.status === "DRAFT"),
);
// A lost response does not tell us whether the command took effect. Until a
// successful reread, only an identical retry may use the outstanding request ID.
const uncertain = computed(() => !busy.value && !!attempt.value && attempt.value.action !== "save");
const readOnly = computed(() => answered.value || uncertain.value);
const editable = computed(() => draftOpen.value && !readOnly.value);
onBeforeUnmount(() => {
  const current = view.value;
  if (current && draftOpen.value && dirty.value && !revoked.value) {
    edits?.set(props.id, {
      subject: subject.value, body: body.value, version: version.value,
      from: current.from, to: current.to, mode: current.mode ?? props.mode ?? "",
    });
  }
  epoch++;
});

const valid = computed(
  () =>
    subject.value.trim() &&
    body.value.trim() &&
    !/[\p{Cc}\u2028\u2029]/u.test(subject.value) &&
    subject.value.length <= 300 &&
    body.value.length <= 20000,
);
const allowed = computed<Action[]>(() => {
  const v = view.value;
  if (!v || !version.value || conflict.value || dirty.value) return [];
  if (answered.value) {
    const canClose = v.eligibility || v.reasonCode === "EXTERNAL_REPLY_SENT";
    return canClose && v.status === "PENDING_APPROVAL" && v.approvalId ? ["decline"] : [];
  }
  if (!v.eligibility || !valid.value) return [];
  if (v.status === "PENDING_APPROVAL" && v.approvalId) return ["approve", "decline"];
  if (v.status === "APPROVED" && v.approvalId) return ["send"];
  if (v.status !== "DRAFT" && v.status !== "NOT_SENT") return [];
  if (typeof v.approvalRequired !== "boolean") return [];
  return [
    v.approvalRequired ||
    v.reasonCode === "APPROVAL_DECLINED" ||
    v.reasonCode === "APPROVAL_EXPIRED"
      ? "submit"
      : "send",
  ];
});

const actions = computed(() => uncertain.value
  ? allowed.value.filter(action => action === attempt.value?.action)
  : allowed.value);
const saveThen = computed(() => {
  if (!props.inline || !props.active || !editable.value || !view.value || (!dirty.value && version.value)) return null;
  return draftAction(view.value);
});

const DETAIL_REASONS: Record<string, { zh: string; en: string }> = {
  EXTERNAL_REPLY_SENT: { zh: "已从外部邮箱回复此来信，已停止重复发送。", en: "Already answered in your external mailbox. Duplicate sending stopped." },
  PARENT_UNVERIFIABLE: { zh: "无法确认原邮件。", en: "Unable to verify the original message." },
  PARENT_MESSAGE_MISSING: {
    zh: "父邮件缺失或无法读取完整原文。",
    en: "Parent message is missing or full source is unavailable.",
  },
  MAILBOX_MISMATCH: {
    zh: "来源邮箱不匹配或已停用。",
    en: "Source mailbox does not match or is inactive.",
  },
  MAILBOX_UNAVAILABLE: {
    zh: "锁定发件邮箱不可用或健康状态异常。",
    en: "Locked sender mailbox is unavailable or unhealthy.",
  },
  RECIPIENT_MISMATCH: {
    zh: "收件人不一致或存在地址冲突。",
    en: "Recipient address mismatch or conflict.",
  },
  THREAD_MISMATCH: {
    zh: "无法核验原会话线程。",
    en: "Original conversation thread could not be verified.",
  },
  REFERENCE_MISMATCH: {
    zh: "邮件引用头与归档记录不一致。",
    en: "Email reference headers do not match archived records.",
  },
  SEND_AMBIGUOUS: {
    zh: "匹配到多条原发送记录，无法唯一确认。",
    en: "Multiple matching outbound records found.",
  },
  SEND_UNVERIFIED: {
    zh: "原发送记录交接状态未确认，不能直接回复。",
    en: "Original outbound handoff is unconfirmed.",
  },
  ARCHIVE_MISMATCH: {
    zh: "原发送归档记录不一致或已清理。",
    en: "Archived outbound record mismatch or erased.",
  },
  SOURCE_CHANGED: {
    zh: "原邮件已变更、过期或进入清理状态。",
    en: "Source message changed, expired, or is being erased.",
  },
  AUTO_REPLY: {
    zh: "自动回复或休假邮件不可作为人工回复来源。",
    en: "Auto-reply or out-of-office messages cannot be replied to.",
  },
  RECORDED_REPLY: {
    zh: "手工录入的回复缺少原件，不可直接回复。",
    en: "Manually recorded replies have no original MIME source.",
  },
  REPLY_KIND: {
    zh: "当前来信类型不支持人工回复。",
    en: "This reply type cannot be used for manual reply.",
  },
  UNSUBSCRIBE: {
    zh: "联系人已退订，禁止发送回复。",
    en: "Recipient has unsubscribed; reply blocked.",
  },
  COMPLAINT: {
    zh: "联系人存在投诉记录，禁止发送回复。",
    en: "Recipient complaint recorded; reply blocked.",
  },
  BOUNCE: {
    zh: "联系人存在硬退信记录，禁止发送回复。",
    en: "Hard bounce recorded; reply blocked.",
  },
  REFUSAL: {
    zh: "联系人已明确拒绝或请求删除，禁止发送回复。",
    en: "Recipient declined or requested deletion; reply blocked.",
  },
  DNC_HELD: {
    zh: "收件人处于禁联或复核拦截状态，禁止发送回复。",
    en: "Recipient is on do-not-contact or compliance hold.",
  },
  APPROVAL_REQUIRED: {
    zh: "当前回复尚未获批，批准前不可发送。",
    en: "Approval is required before sending.",
  },
  BLOCKED_CONSENT: { zh: "缺少有效发信同意证明。", en: "Valid consent proof is missing." },
  BLOCKED_SANCTIONS: { zh: "未通过制裁合规检查。", en: "Blocked by sanctions check." },
  BLOCKED_JURISDICTION: { zh: "未通过法域合规检查。", en: "Blocked by jurisdiction check." },
  BLOCKED_QUOTA: { zh: "发信配额不足，已拦截。", en: "Sending quota exceeded." },
  BLOCKED_EXPERIMENT: { zh: "命中实验避让规则，已拦截。", en: "Blocked by experiment guard." },
  BLOCKED_FOOTER: { zh: "缺少适用合规页脚证明。", en: "Compliance footer proof missing." },
  BLOCKED_WORKSPACE: { zh: "工作空间发信开关或分类受限。", en: "Workspace sending policy blocked." },
  BLOCKED_HANDOFF: { zh: "发信交接通道未就绪。", en: "Handoff readiness check failed." },
  VERSION_CONFLICT: {
    zh: "草稿版本已更新，请核对最新内容后再保存。",
    en: "Draft version changed; reload and compare before saving.",
  },
  REQUEST_ID_REUSED: {
    zh: "同一操作编号不能用于不同参数或动作。",
    en: "The same request ID cannot be reused with different parameters.",
  },
  INVALID_MESSAGE_ID: {
    zh: "邮件标识头格式无效或缺少直接回复引用。",
    en: "Invalid email Message-ID header or missing direct In-Reply-To reference.",
  },
  INVALID_MANUAL_REPLY: {
    zh: "回信参数格式不合法，请检查主题与正文。",
    en: "Invalid manual reply parameters; check subject and body.",
  },
  MANUAL_REPLY_CONFLICT: {
    zh: "草稿、审批或来源状态已变化，请重新读取。",
    en: "Draft, approval, or source state changed; reload before retrying.",
  },
  MANUAL_REPLY_DISABLED: {
    zh: "手工回复功能未开启或已暂停。",
    en: "Manual reply capability is disabled or paused.",
  },
  OUTREACH_SEND_DISABLED: {
    zh: "发信通道尚未开启，暂不能执行发送。",
    en: "Outbound sending is currently disabled.",
  },
  OUTREACH_HANDOFF_UNCONFIRMED: {
    zh: "存在结果待确认的发送记录，请先核对，切勿重复发送。",
    en: "An unconfirmed handoff exists; verify records before retrying.",
  },
  OUTREACH_MAILBOX_TIMEOUT: {
    zh: "发信连接超时，请核对当前状态后再操作。",
    en: "Mailbox operation timed out; verify status before retrying.",
  },
  RECOVERY_HOLD: {
    zh: "系统处于恢复保护期，暂停发送。",
    en: "System is in recovery hold; sending is paused.",
  },
};

const displayStatus = computed(() => {
  const queuedLabel = t(isFormal.value ? "formalQUEUED" : "QUEUED");
  const acceptedLabel = t(isFormal.value ? "formalACCEPTED" : "ACCEPTED");
  if (pendingAction.value === "send") {
    return t("sending");
  }
  if (pendingAction.value === "submit") {
    const extra = preferences.app.locale === "en-US" ? "Submitting for approval" : "正在提交审批";
    return `${t("PENDING_APPROVAL")} · ${extra}`;
  }
  const st = view.value?.status || "DRAFT";
  if (st === "QUEUED") return queuedLabel;
  if (st === "ACCEPTED") return acceptedLabel;
  return t(st);
});

function reason(code: string | null) {
  if (!code) return t("unavailable");
  if (
    [
      "APPROVAL_DECLINED",
      "APPROVAL_EXPIRED",
      "SOURCE_UNVERIFIED",
      "MANUAL_REPLY_BLOCKED",
      "HANDOFF_UNCONFIRMED",
      "NOT_SENT",
    ].includes(code)
  ) {
    return t(code);
  }
  const detail = DETAIL_REASONS[code];
  if (detail) return preferences.app.locale === "en-US" ? detail.en : detail.zh;
  return code;
}

type Command = "read" | "save" | Action;
async function perform(action: Command, current: number, client: ReturnType<typeof replyApi>) {
  pendingAction.value = action;
  let next: ManualView;
  if (action === "read") {
    next = await client.read();
  } else if (action === "save") {
    if (attempt.value?.action !== action || attempt.value.version !== version.value) {
      attempt.value = { action, requestId: newAttemptId(), version: version.value, approvalId: null, retryOfSendId: null };
    }
    next = await client.save(version.value, { subject: subject.value, body: body.value }, attempt.value.requestId);
  } else {
    const currentApprovalId = view.value?.approvalId ?? null;
    const currentRetryOfSendId = action === "send" ? (view.value?.sendId ?? null) : null;
    if (
      attempt.value?.action !== action ||
      attempt.value.version !== version.value ||
      attempt.value.approvalId !== currentApprovalId ||
      attempt.value.retryOfSendId !== currentRetryOfSendId
    ) {
      attempt.value = {
        action,
        requestId: newAttemptId(),
        version: version.value,
        approvalId: currentApprovalId,
        retryOfSendId: currentRetryOfSendId,
      };
    }
    next = await client.act(
      action,
      version.value,
      attempt.value.requestId,
      currentApprovalId,
      currentRetryOfSendId,
    );
  }
  if (current !== epoch || revoked.value) return;
  if (!next.eligibility) emit("stale");
  attempt.value = undefined;
  conflict.value = false;
  // Declining can return an ordinary DRAFT even though this message is already answered.
  view.value = action === "decline" && answered.value
    ? { ...next, eligibility: false, reasonCode: "EXTERNAL_REPLY_SENT" }
    : next;
  subject.value = next.draft?.subject ?? next.defaultSubject ?? "";
  body.value = next.draft?.body ?? "";
  const saved = edits?.get(props.id);
  edits?.delete(props.id);
  // Recheck the server's recipient, mode, permissions and revision before restoring edits.
  if (action === "read" && saved && (next.eligibility || next.reasonCode === "EXTERNAL_REPLY_SENT") &&
      (!next.status || next.status === "DRAFT") && saved.version === version.value &&
      saved.from === next.from && saved.to === next.to &&
      saved.mode === (next.mode ?? props.mode ?? "")) {
    subject.value = saved.subject;
    body.value = saved.body;
  }
  return next;
}

async function run(action: Command, followUp?: "send" | "submit") {
  if (busy.value || revoked.value) return;
  const current = epoch;
  const client = api.value;
  if (action === "read") {
    const before = [subject.value, body.value, version.value] as const;
    if (dirty.value && !(await confirmChange(t("discard")))) return;
    if (
      current !== epoch ||
      busy.value ||
      revoked.value ||
      before[0] !== subject.value ||
      before[1] !== body.value ||
      before[2] !== version.value
    )
      return;
  } else if (action === "save") {
    if (!editable.value || !valid.value || (followUp && saveThen.value !== followUp)) return;
  } else if (!actions.value.includes(action)) return;
  const direct = action === "save" && followUp && view.value
    ? { action: followUp, before: view.value, content: { subject: subject.value, body: body.value }, intent }
    : null;
  busy.value = true;
  error.value = "";
  try {
    const saved = await perform(action, current, client);
    if (!saved || !direct) return;
    // Keep the editor locked across both requests, including the render in
    // which a refresh, external reply, or change of channel can arrive.
    await nextTick();
    if (current !== epoch || direct.intent !== intent || !props.active || answered.value || revoked.value) return;
    if (!matchesSavedReply(direct.before, direct.content, saved) || !actions.value.includes(direct.action)) {
      conflict.value = true;
      error.value = t("reviewSavedReply");
      return;
    }
    await perform(direct.action, current, client);
  } catch (e) {
    if (current !== epoch) return;
    const status = statusOf(e);
    if ([401, 403, 404].includes(status ?? 0)) edits?.delete(props.id);
    if (status === 401 || status === 403) {
      revoked.value = true;
      view.value = undefined;
      body.value = subject.value = "";
      attempt.value = undefined;
      conflict.value = false;
      error.value = "";
      emit("revoked");
      return;
    }
    if (status === 404) {
      view.value = undefined;
      body.value = subject.value = "";
      attempt.value = undefined;
      conflict.value = false;
      error.value = t("replyMissing");
      emit("missing");
      return;
    }
    if (action !== "read" && (status === 400 || status === 422)) {
      attempt.value = undefined;
    }
    if (status === 409) {
      conflict.value = true;
      if (action !== "read") attempt.value = undefined;
    }
    const code = (e as { response?: { data?: { error?: { code?: string } } } })?.response?.data
      ?.error?.code;
    const validCode = code && /^[A-Z0-9_]+$/.test(code) ? code : "";
    const detail = validCode ? reason(validCode) : "";
    error.value =
      t(conflict.value ? "conflict" : "failed") +
      (validCode ? " · " + validCode + (detail && detail !== validCode ? " · " + detail : "") : "");
  } finally {
    if (current === epoch) {
      busy.value = false;
      pendingAction.value = null;
    }
  }
}
const refresh = inject(inboxReplyRefresh, null);
if (refresh) watch(refresh, () => {
  // Keep unsaved edits and uncertain operations intact until explicit reconciliation.
  if (view.value && !busy.value && !dirty.value && !attempt.value && !conflict.value && !revoked.value) {
    void run("read");
  }
});

// Opening the editor only reads the verified reply.
onMounted(async () => {
  if (!props.inline) return;
  await run("read");
  await nextTick();
  emit("ready");
});
</script>

<template>
  <div v-if="!revoked" class="grid gap-2" :class="{ 'inline-reply': inline }">
    <div class="draft-head">
      <span v-if="inline && view">{{ t("from") }} · {{ view.from || "—" }} → {{ view.to || "—" }}</span>
      <Button :size="inline ? 'small' : 'middle'" :loading="busy" @click="run('read')">{{ t(view ? "refresh" : "reply") }}</Button>
    </div>
    <p v-if="uncertain" role="alert">{{ t("uncertainAction") }}</p>
    <p v-else-if="error" role="alert">{{ error }}</p>
    <template v-if="view">
      <p v-if="!inline">{{ t("from") }} · {{ view.from || "—" }} → {{ t("to") }} · {{ view.to || "—" }}</p>
      <p role="status">
        {{ displayStatus }}<template v-if="version"> · v{{ version }}</template><template v-if="!isFormal"> · {{ t("stub") }}</template>
      </p>
      <p v-if="view.approvalId && (view.status === 'PENDING_APPROVAL' || view.status === 'APPROVED')">
        {{ preferences.app.locale === "en-US" ? "Approval ID" : "审批编号" }} · {{ view.approvalId }}
      </p>
      <p v-if="view.sendId">{{ t(isFormal ? "formalReceipt" : "receipt") }} · {{ view.sendId }}</p>
      <p v-if="view.reasonCode || !view.eligibility" role="alert">
        {{ t("reason") }} · {{ reason(view.reasonCode) }}
      </p>
      <label
        >{{ t("subject") }}
        <Input v-model:value="subject" :readonly="readOnly" :disabled="!readOnly && !editable" :maxlength="300" />
      </label>
      <p v-if="view.defaultSubject && subject !== view.defaultSubject">{{ t("thread") }}</p>
      <label
        >{{ t("body") }}
        <Input.TextArea v-model:value="body" :readonly="readOnly" :disabled="!readOnly && !editable"
          :placeholder="inline && editable ? t('replyPlaceholder') : undefined" :rows="inline ? 3 : 6" :maxlength="20000" />
      </label>
      <CommunicationSuggest
        v-if="editable && view.eligibility && source?.format === 'full' && source.overviewAvailable"
        :key="source.sourceVersion"
        :id="id"
        :source-version="source.sourceVersion"
        :body="body"
        @adopt="body = $event"
        @stale="emit('stale')"
      />
      <Space wrap :class="{ 'draft-actions': inline }">
        <Button
          v-if="editable"
          :disabled="!valid || (!dirty && !view.reasonCode)"
          @click="run('save')"
          >{{ t("save") }}</Button
        >
        <Button v-if="saveThen" type="primary" :disabled="!valid || busy" @click="run('save', saveThen)">
          {{ t(saveThen === "send" ? "formalSend" : "submit") }}
        </Button>
        <Button v-for="action in actions" :key="action" :disabled="busy"
          :type="inline && !uncertain && (action === 'submit' || action === 'send') ? 'primary' : 'default'" @click="run(action)">
          {{
            t(
              uncertain ? "retryUnchanged" : action === "send"
                ? view.status === "NOT_SENT"
                  ? isFormal
                    ? "formalResend"
                    : "resend"
                  : isFormal
                    ? "formalSend"
                    : "send"
                : action,
            )
          }}
        </Button>
      </Space>
    </template>
  </div>
</template>

<style scoped>
.draft-head { display: grid; }
.inline-reply .draft-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
}
.inline-reply p { margin: 0; }
.inline-reply label {
  display: grid;
  grid-template-columns: 4em minmax(0, 1fr);
  align-items: baseline;
  gap: 8px;
}
.draft-actions {
  position: sticky;
  bottom: 0;
  z-index: 1;
  justify-content: flex-end;
  padding: 6px 0 12px;
  background: var(--gs-inbox-surface);
}
</style>
