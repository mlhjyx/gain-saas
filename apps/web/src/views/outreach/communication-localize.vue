<script setup lang="ts">
import {
  confirmChange,
  errorMessage,
  languages,
  statusOf,
  t,
  useMailCapabilities,
} from "./communication";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { Button, Input, Select } from "ant-design-vue";
import { localize, type Content } from "#/api/communication-mail";

const props = defineProps<{
  subject: string;
  body: string;
  disabled: boolean;
  hasRecipient: boolean;
}>();
const emit = defineEmits<{ adopt: [Content] }>();
const caps = useMailCapabilities();
const mode = ref<"draft" | "points">("draft");
const target = ref("");
const region = ref("");
const points = ref("");
const purpose = ref("");
const result = ref<Awaited<ReturnType<typeof localize>>>();
const busy = ref(false);
const adopting = ref(false);
const error = ref("");
const input = computed<Parameters<typeof localize>[0]>(() => ({
  mode: mode.value,
  targetLanguage: target.value,
  region: region.value.trim() || undefined,
  ...(mode.value === "draft"
    ? { subject: props.subject.trim() || undefined, text: props.body.trim() }
    : { purpose: purpose.value.trim(), text: points.value.trim() }),
}));
function validSubject(value: string) {
  return !!value.trim() && Array.from(value).length <= 300 && !/[\r\n\u2028\u2029\p{Cc}]/u.test(value);
}
const tooLong = computed(
  () =>
    Array.from(input.value.region ?? "").length > 120 ||
    Array.from(input.value.subject ?? "").length > 300 ||
    Array.from(
      [input.value.text, input.value.region, input.value.subject, input.value.purpose].join(""),
    ).length > 8000,
);
const ready = computed(
  () =>
    target.value &&
    input.value.text &&
    !tooLong.value &&
    (!input.value.subject || validSubject(input.value.subject)) &&
    (mode.value === "draft" || input.value.purpose),
);
let revision = 0;
let active = true;
watch(
  input,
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
  if (!active || busy.value || adopting.value || !ready.value || props.disabled) return;
  const current = revision;
  busy.value = true;
  error.value = "";
  result.value = undefined;
  try {
    const response = await localize(input.value);
    if (active && current === revision) result.value = response;
  } catch (e) {
    if (!active || current !== revision) return;
    if ([401, 403, 404].includes(statusOf(e) ?? 0)) {
      result.value = undefined;
      caps.value = { manualReply: false, mail: false };
    }
    error.value = errorMessage(e);
  } finally {
    if (active && current === revision) busy.value = false;
  }
}
async function adopt() {
  if (!active || !caps.value.mail || !result.value || props.disabled || adopting.value) return;
  const [subject, body, candidate, draftSubject, draftBody, currentRevision] = [
    props.subject,
    props.body,
    result.value,
    result.value.subject,
    result.value.body,
    revision,
  ] as const;
  if (!validSubject(draftSubject) || !draftBody.trim() || Array.from(draftBody).length > 20000) return;
  adopting.value = true;
  try {
    if ((subject || body) && !(await confirmChange(t("replace")))) return;
    if (
      !active ||
      !caps.value.mail ||
      currentRevision !== revision ||
      candidate !== result.value ||
      props.disabled ||
      body !== props.body ||
      subject !== props.subject ||
      draftSubject !== result.value.subject ||
      draftBody !== result.value.body ||
      !validSubject(draftSubject) ||
      !draftBody.trim() ||
      Array.from(draftBody).length > 20000
    )
      return;
    emit("adopt", { subject: draftSubject, body: draftBody });
    result.value = undefined;
  } finally {
    adopting.value = false;
  }
}
</script>

<template>
  <details v-if="caps.mail" class="mb-3" @keydown.enter.stop data-gs="communication-localize">
    <summary class="cursor-pointer">{{ t("first") }} · {{ t("stub") }}</summary>
    <div class="grid gap-2 py-2">
      <Select
        v-model:value="mode"
        :aria-label="t('mode')"
        :options="['draft', 'points'].map((value) => ({ value, label: t(value) }))"
      />
      <template v-if="mode === 'points'">
        <Input.TextArea
          v-model:value="points"
          :placeholder="t('points')"
          :aria-label="t('points')"
        />
        <Input v-model:value="purpose" :placeholder="t('purpose')" :aria-label="t('purpose')" />
      </template>
      <Select
        v-model:value="target"
        :aria-label="t('target')"
        :options="[{ value: '', label: t('target') }, ...languages()]"
      />
      <p v-if="!target" role="status">{{ t("target") }}</p>
      <Input
        v-model:value="region"
        :maxlength="120"
        :placeholder="t('region')"
        :aria-label="t('region')"
      />
      <p v-if="tooLong" role="alert">{{ t("long") }}</p>
      <Button :loading="busy" :disabled="!ready || disabled || adopting" @click="generate">{{
        t("generate")
      }}</Button>
      <p v-if="error" role="alert">{{ error }}</p>
      <template v-if="result">
        <Input v-model:value="result.subject" :aria-label="t('subject')" :maxlength="300" />
        <Input.TextArea
          v-model:value="result.body"
          :rows="5"
          :aria-label="t('body')"
          :maxlength="20000"
        />
        <p v-for="question in result.questions" :key="question" role="status">
          {{ t("check") }} · {{ question }}
        </p>
        <Button
          :disabled="disabled || adopting || !validSubject(result.subject) || !result.body.trim()"
          @click="adopt"
          >{{ t("adopt") }}</Button
        >
      </template>
      <p v-if="!hasRecipient" role="status">{{ t("recipient") }}</p>
    </div>
  </details>
</template>
