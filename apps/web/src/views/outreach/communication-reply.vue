<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from "vue";
import { preferences } from "@vben/preferences";
import { Button, Select, Space } from "ant-design-vue";
import { fetchCommunicationCapabilities } from "#/api/communication";
import { replyApi, type Overview, type Source } from "#/api/communication-mail";
import {
  errorCodeOf,
  errorMessage,
  inboxMailCapabilities,
  isSourceOrAccessError,
  languageLabel,
  languages,
  statusOf,
  t,
  useMailCapabilities,
} from "./communication";
import ManualReply from "./manual-reply.vue";

const props = defineProps<{ id: string; admin: boolean; externallyAnswered?: boolean; inline?: boolean; active?: boolean }>();
const emit = defineEmits<{ ready: [] }>();
const caps = (props.inline && inject(inboxMailCapabilities, null)) || useMailCapabilities();
const manualReplyMode = computed<"formal" | "stub" | "disabled">(() => {
  const mode = caps.value.manualReplyMode;
  if (mode === "formal" || mode === "stub" || mode === "disabled") return mode;
  return caps.value.manualReply ? (caps.value.mail ? "stub" : "formal") : "disabled";
});
const isStubSection = computed(() => caps.value.mail || manualReplyMode.value === "stub");
const api = computed(() => replyApi(props.id));
const target = ref<string>(preferences.app.locale);
const source = ref<Source>();
const overview = ref<Overview>();
const error = ref("");
const loading = ref(false);
const analyzing = ref(false);
const translated = ref<Record<number, string>>({});
const failed = ref<Record<number, boolean>>({});
const running = ref(0);
const visible = ref(true);
const pieces = computed(() => [...(source.value?.pieces ?? [])].sort((a, b) => a.index - b.index));
const complete = computed(
  () => pieces.value.length > 0 && pieces.value.every((p) => translated.value[p.index]),
);
let epoch = 0;
let customTarget = false;

function onTargetChange(value: unknown) {
  if (typeof value === "string" && value) {
    customTarget = true;
    target.value = value;
  }
}

function reset() {
  epoch++;
  translated.value = {};
  failed.value = {};
  overview.value = undefined;
  error.value = "";
  analyzing.value = false;
  loading.value = false;
  running.value = 0;
}
function isRevoked(e: unknown) {
  const status = statusOf(e) ?? 0;
  return status === 401 || status === 403 || errorCodeOf(e) === "NOT_FOUND";
}
function revoke() {
  reset();
  source.value = undefined;
  caps.value = { manualReply: false, mail: false, unavailable: true };
}
function stale() {
  reset();
  source.value = undefined;
  error.value = t("stale");
}
async function onMissing() {
  stale();
  if (!props.inline) return;
  // The same 404 covers an expired message and disabled workspace access.
  // Only withdraw inbox-wide access if the capability check also fails.
  const current = epoch;
  const previous = caps.value;
  const result = await fetchCommunicationCapabilities();
  if (current === epoch && previous === caps.value && !result.manualReply) caps.value = result;
}
watch(target, reset, { flush: "sync" });
watch(
  () => preferences.app.locale,
  (locale) => {
    if (!customTarget && locale && target.value !== locale) target.value = locale;
  },
  { flush: "sync" },
);
watch(
  () => props.id,
  () => {
    customTarget = false;
    if (target.value !== preferences.app.locale) target.value = preferences.app.locale;
    reset();
    source.value = undefined;
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  epoch++;
});

async function read() {
  if (loading.value || running.value) return;
  reset();
  const current = epoch;
  loading.value = true;
  source.value = undefined;
  try {
    const result = await api.value.source();
    if (current === epoch) source.value = result;
  } catch (e) {
    if (current !== epoch) return;
    if (isRevoked(e)) revoke();
    else error.value = isSourceOrAccessError(e) ? t("unavailable") : errorMessage(e);
  } finally {
    if (current === epoch) loading.value = false;
  }
}
async function analyze() {
  if (!source.value?.overviewAvailable || source.value.format !== "full" || analyzing.value) return;
  const current = epoch;
  analyzing.value = true;
  error.value = "";
  try {
    const result = await api.value.overview(source.value.sourceVersion, target.value);
    if (current === epoch) overview.value = result;
  } catch (e) {
    if (current !== epoch) return;
    if (isRevoked(e)) revoke();
    else if (isSourceOrAccessError(e)) stale();
    else error.value = errorMessage(e);
  } finally {
    if (current === epoch) analyzing.value = false;
  }
}
async function translate(retry?: number) {
  const src = source.value;
  if (!src || src.format === "unavailable" || running.value) return;
  const current = epoch;
  visible.value = true;
  error.value = "";
  const queue = pieces.value.filter(({ index }) =>
    retry === undefined
      ? !translated.value[index] && !failed.value[index]
      : index === retry && failed.value[index],
  );
  async function worker(version: string) {
    if (current !== epoch) return;
    running.value++;
    try {
      while (current === epoch && queue.length) {
        const { index } = queue.shift()!;
        delete failed.value[index];
        try {
          const result = await api.value.translate(version, target.value, index, () => current === epoch);
          if (current !== epoch) return;
          if (result.translation?.trim()) translated.value[index] = result.translation;
          else {
            failed.value[index] = true;
            error.value = errorMessage({
              response: { status: 422, data: { error: { code: "OUTPUT_INVALID" } } },
            });
          }
        } catch (e) {
          if (current !== epoch) return;
          if (isRevoked(e)) return revoke();
          if (isSourceOrAccessError(e)) return stale();
          failed.value[index] = true;
          error.value = errorMessage(e);
        }
      }
    } finally {
      if (current === epoch) running.value = Math.max(0, running.value - 1);
    }
  }
  await Promise.all([worker(src.sourceVersion), worker(src.sourceVersion)]);
}
</script>

<template>
  <section v-if="caps.mail || (admin && caps.manualReply)" :class="inline ? 'grid gap-2' : 'mt-4 grid gap-3 border-t pt-3'">
    <strong v-if="isStubSection">{{ t("stub") }}</strong>
    <strong v-else-if="!inline">{{ t("formalTitle") }}</strong>
    <template v-if="caps.mail">
      <Space wrap>
        <Button :loading="loading" :disabled="!!running" @click="read">{{
          t(source ? "reload" : "read")
        }}</Button>
        <Select
          v-if="source"
          :value="target"
          :aria-label="t('target')"
          :options="languages()"
          style="min-width: 150px"
          @update:value="onTargetChange"
        />
      </Space>
      <p v-if="error" role="alert">{{ error }}</p>
      <template v-if="source">
        <p role="status">{{ t(source.format) }}</p>
        <template v-if="source.format !== 'unavailable'">
          <Space wrap>
            <Button
              v-if="pieces.length && !complete && !Object.keys(failed).length"
              :loading="!!running"
              @click="translate()"
              >{{ t("translate") }}</Button
            >
            <Button v-if="Object.keys(translated).length" @click="visible = !visible">{{
              t(visible ? "hide" : "show")
            }}</Button>
            <Button
              v-if="source.format === 'full' && source.overviewAvailable"
              :loading="analyzing"
              @click="analyze"
              >{{ t("overview") }}</Button
            >
            <span v-else>{{ t("uncertain") }}</span>
          </Space>
          <div v-if="visible" aria-live="polite">
            <div v-for="piece in pieces" :key="piece.index">
              <p v-if="translated[piece.index]" class="whitespace-pre-wrap break-words">
                {{ t(piece.kind) }} · {{ translated[piece.index] }}
              </p>
              <Button
                v-if="failed[piece.index]"
                :disabled="!!running"
                @click="translate(piece.index)"
                >{{ t("retry") }} · {{ piece.index }}</Button
              >
            </div>
            <p v-if="complete">{{ t(source.format === "full" ? "complete" : "excerptDone") }}</p>
          </div>
          <div v-if="overview">
            <p v-if="overview.coverage === 'partial'">{{ t("partial") }}</p>
            <p>
              {{ t("language") }} ·
              {{
                overview.languageState === "single" &&
                overview.sourceLanguage &&
                overview.sourceLanguage !== "und"
                  ? languageLabel(overview.sourceLanguage)
                  : t(overview.languageState === "single" ? "unknown" : overview.languageState)
              }}
            </p>
            <strong>{{ t(overview.evidence.length ? overview.intent : "unclear") }}</strong>
            <p>{{ overview.summary }}</p>
            <blockquote v-for="quote in overview.evidence" :key="quote">{{ quote }}</blockquote>
          </div>
        </template>
      </template>
    </template>
    <ManualReply
      v-if="admin && caps.manualReply"
      :id="id"
      :inline="inline"
      :active="active"
      :externally-answered="externallyAnswered"
      :mode="manualReplyMode === 'stub' ? 'stub' : 'formal'"
      :source="source"
      @ready="emit('ready')"
      @missing="onMissing"
      @revoked="revoke"
      @stale="stale"
    />
  </section>
</template>
