<script setup lang="ts">
import {
  confirmChange,
  errorMessage,
  isSourceOrAccessError,
  languageLabel,
  languages,
  t,
} from "./communication";
import { onBeforeUnmount, ref, watch } from "vue";
import { Button, Input, Select } from "ant-design-vue";
import { replyApi, type Suggestion } from "#/api/communication-mail";

const props = defineProps<{ id: string; sourceVersion: string; body: string }>();
const emit = defineEmits<{ adopt: [string]; stale: [] }>();
const target = ref("");
const points = ref("");
const result = ref<Suggestion>();
const busy = ref(false);
const adopting = ref(false);
const error = ref("");
let revision = 0;
let active = true;
watch(
  [() => props.id, () => props.sourceVersion, target, points],
  () => {
    revision++;
    busy.value = false;
    result.value = undefined;
    error.value = "";
  },
  { flush: "sync" },
);
onBeforeUnmount(() => {
  active = false;
  revision++;
});

async function generate() {
  if (!active || !points.value.trim() || busy.value || adopting.value) return;
  const current = revision;
  const requestedTarget = target.value || undefined;
  busy.value = true;
  error.value = "";
  result.value = undefined;
  try {
    const answer = await replyApi(props.id).suggest(
      props.sourceVersion,
      points.value.trim(),
      requestedTarget,
    );
    if (!active || current !== revision) return;
    if (answer.kind === "needs_language") {
      if (requestedTarget) {
        error.value = errorMessage({
          response: { status: 422, data: { error: { code: "OUTPUT_INVALID" } } },
        });
      } else {
        result.value = answer;
      }
    } else if (
      answer.kind === "draft" &&
      answer.body?.trim() &&
      answer.displayBody?.trim() &&
      typeof answer.language === "string" &&
      answer.language.trim() &&
      answer.language !== "und" &&
      (!requestedTarget || answer.language === requestedTarget)
    ) {
      result.value = answer;
    } else {
      error.value = errorMessage({
        response: { status: 422, data: { error: { code: "OUTPUT_INVALID" } } },
      });
    }
  } catch (e) {
    if (!active || current !== revision) return;
    if (isSourceOrAccessError(e)) emit("stale");
    else error.value = errorMessage(e);
  } finally {
    if (active && current === revision) busy.value = false;
  }
}
async function adopt() {
  if (!active || adopting.value || result.value?.kind !== "draft" || !result.value.body.trim()) return;
  const [before, candidate, draftBody, currentRevision] = [
    props.body,
    result.value,
    result.value.body,
    revision,
  ] as const;
  adopting.value = true;
  try {
    if (before && !(await confirmChange(t("replaceBody")))) return;
    if (
      !active ||
      currentRevision !== revision ||
      candidate !== result.value ||
      before !== props.body ||
      result.value?.kind !== "draft" ||
      draftBody !== result.value.body ||
      !draftBody.trim()
    )
      return;
    emit("adopt", draftBody);
    result.value = undefined;
  } finally {
    adopting.value = false;
  }
}
</script>

<template>
  <details>
    <summary class="cursor-pointer">{{ t("suggest") }}</summary>
    <div class="grid gap-2 py-2">
      <Input.TextArea
        v-model:value="points"
        :maxlength="2000"
        :aria-label="t('userPoints')"
        :placeholder="t('userPoints')"
      />
      <Select
        v-model:value="target"
        :aria-label="t('target')"
        :options="[{ value: '', label: t('auto') }, ...languages()]"
      />
      <Button :loading="busy" :disabled="!points.trim() || adopting" @click="generate">{{
        t("generate")
      }}</Button>
      <p v-if="!points.trim()">{{ t("userPoints") }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="result?.kind === 'needs_language'" role="status">{{ t("target") }}</p>
      <template v-if="result?.kind === 'draft'">
        <p v-if="result.coverage === 'partial'">{{ t("partial") }}</p>
        <label
          >{{ t("body") }} · {{ languageLabel(result.language) }}
          <Input.TextArea v-model:value="result.body" :rows="5" :maxlength="20000" />
        </label>
        <p class="whitespace-pre-wrap">{{ t("compare") }} · {{ result.displayBody }}</p>
        <p v-for="item in result.checks" :key="item" role="status">{{ t("check") }} · {{ item }}</p>
        <Button :disabled="adopting || !result.body.trim()" @click="adopt">{{ t("adopt") }}</Button>
      </template>
    </div>
  </details>
</template>
