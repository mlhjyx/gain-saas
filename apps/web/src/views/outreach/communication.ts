import type { InjectionKey, Ref } from "vue";
import type { Content } from "#/api/communication-mail";
import { onActivated, onBeforeUnmount, onDeactivated, ref, watch } from "vue";
import { feedback } from "#/feedback";
import { preferences } from "@vben/preferences";
import { fetchCommunicationCapabilities, type Capabilities } from "#/api/communication";
import { $t } from "#/locales";

export const t = (key: string) => $t("communicationMail." + key);
export function languages() {
  const names = new Intl.DisplayNames([preferences.app.locale], { type: "language" });
  return [
    "en-US",
    "zh-CN",
    "zh-TW",
    "es",
    "fr",
    "de",
    "ar",
    "pt-BR",
    "ja",
    "ko",
    "it",
    "hi",
    "id",
    "nl",
    "ru",
    "tr",
    "vi",
    "th",
    "pl",
  ].map((value) => ({ value, label: names.of(value) ?? value }));
}
type MailCapabilities = Pick<Capabilities, "manualReply" | "manualReplyMode" | "mail" | "unavailable"> & { checking?: boolean };
export const inboxMailCapabilities: InjectionKey<Ref<MailCapabilities>> = Symbol("inboxMailCapabilities");

export function useMailCapabilities(identity?: Ref<string>, retry?: Ref<number>) {
  const capabilities = ref<MailCapabilities>({ manualReply: false, mail: false });
  let active = true;
  let revision = 0;
  async function read() {
    const current = ++revision;
    if (!active || (identity && !identity.value)) {
      capabilities.value = { manualReply: false, mail: false };
      return;
    }
    capabilities.value = { manualReply: false, mail: false, checking: true };
    const result = await fetchCommunicationCapabilities();
    if (current === revision) capabilities.value = result;
  }
  function stop() {
    active = false;
    revision++;
    capabilities.value = { manualReply: false, mail: false };
  }
  onBeforeUnmount(stop);
  onDeactivated(stop);
  onActivated(() => {
    if (active) return;
    active = true;
    void read();
  });
  watch(() => [identity?.value, retry?.value], read, { immediate: true, flush: "sync" });
  return capabilities;
}
export function languageLabel(tag: string): string {
  const value = tag.trim();
  if (!value) return "";
  try {
    return new Intl.DisplayNames([preferences.app.locale], { type: "language" }).of(value) ?? value;
  } catch {
    return value;
  }
}
export function statusOf(error: unknown) {
  return (error as { response?: { status?: number } })?.response?.status;
}
export function errorCodeOf(error: unknown): string | undefined {
  const data = (
    error as { response?: { data?: { code?: unknown; error?: { code?: unknown } } } }
  )?.response?.data;
  const code = data?.error?.code ?? data?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : undefined;
}
function retryAfterOf(error: unknown): number | undefined {
  const data = (
    error as {
      response?: {
        data?: { retryAfterSeconds?: unknown; error?: { retryAfterSeconds?: unknown } };
      };
    }
  )?.response?.data;
  const seconds = data?.error?.retryAfterSeconds ?? data?.retryAfterSeconds;
  return typeof seconds === "number" && Number.isInteger(seconds) && seconds > 0
    ? seconds
    : undefined;
}
const errorMap: Record<string, { zh: string; en: string }> = {
  LIMIT_REACHED: { zh: "已达到当前使用限额，请稍后再试。", en: "Usage limit reached. Try again later." },
  TASK_UNAVAILABLE: { zh: "当前辅助功能暂不可用，可继续人工操作。", en: "AI assistance is currently unavailable. Manual actions remain available." },
  UPSTREAM_TIMEOUT: { zh: "处理超时，请稍后重试或继续人工操作。", en: "Request timed out. Retry later or continue manually." },
  INPUT_INVALID: { zh: "请检查输入内容和语言设置。", en: "Check the input text and language settings." },
  OUTPUT_INVALID: { zh: "返回结果未通过校验，请重试或继续人工操作。", en: "The response failed validation. Retry or continue manually." },
  REQUEST_CHANGED: { zh: "请求参数已变化，请重新发起。", en: "Request parameters changed. Start a new request." },
  RESULT_EXPIRED: { zh: "结果已过期，请重新发起。", en: "Result expired. Start a new request." },
  OUTCOME_UNKNOWN: { zh: "上次请求结果未明，请勿自动重发，核对后再试。", en: "Previous request outcome is unknown. Verify status before retrying." },
  TASK_RUNNING: { zh: "同一请求正在处理中，请稍候。", en: "This request is still running. Please wait." },
  SOURCE_CHANGED: { zh: "原文已变化，请重新打开来信。", en: "The source message changed. Reopen the message." },
  SOURCE_UNAVAILABLE: { zh: "无法确认本次正文，请重新读取原文。", en: "Current message body could not be verified. Reload the source." },
  FORBIDDEN: { zh: "无权执行此操作。", en: "You do not have permission for this action." },
  NOT_FOUND: { zh: "功能未开启或记录不可访问。", en: "Feature is unavailable or record is not accessible." },
};
export function errorMessage(error: unknown): string {
  const code = errorCodeOf(error);
  const entry = code ? errorMap[code] : undefined;
  if (!entry) return t("failed");
  const en = preferences.app.locale === "en-US";
  const base = en ? entry.en : entry.zh;
  const seconds = code === "LIMIT_REACHED" ? retryAfterOf(error) : undefined;
  if (!seconds) return base;
  return en ? `${base} (${seconds}s)` : `${base}（约 ${seconds} 秒后可重试）`;
}
export function isSourceOrAccessError(error: unknown): boolean {
  const status = statusOf(error) ?? 0;
  const code = errorCodeOf(error);
  if ([401, 403, 404].includes(status)) return true;
  if (code === "SOURCE_CHANGED" || code === "SOURCE_UNAVAILABLE") return true;
  return (status === 409 || status === 422) && !code;
}

export function confirmChange(title: string): Promise<boolean> {
  return new Promise((resolve) => {
    feedback.confirm({ title, onOk: () => { resolve(true); }, onCancel: () => { resolve(false); } });
  });
}

// In-memory only, provided by one inbox instance and discarded on identity change.
export type InboxEdit = Content & {
  version: number;
  from: string | null;
  to: string | null;
  mode: string;
};
export const inboxEdits: InjectionKey<Map<string, InboxEdit>> = Symbol("inboxEdits");

export const inboxReplyRefresh: InjectionKey<Ref<number>> = Symbol("inboxReplyRefresh");
