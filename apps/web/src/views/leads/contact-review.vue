<script setup lang="ts">
import type { ContactReviewInput } from '#/api/gainos';
import { computed, ref, watch } from 'vue';
import { Alert, Button, Modal, Select, Tag } from 'ant-design-vue';
import { failureText, gainosApi } from '#/api/gainos';
import { feedback } from '#/feedback';
import { $t } from '#/locales';

const props = defineProps<{
  leadId: string;
  targetId?: string;
  kind: ContactReviewInput['kind'];
  value: string;
  pending: boolean;
  allowed: boolean;
  status: string;
}>();
const emit = defineEmits<{ refresh: [] }>();
const decision = ref<ContactReviewInput['decision']>();
const basis = ref<ContactReviewInput['basis']>();
const busy = ref(false);
const error = ref('');
const needsRefresh = ref(false);
const options = computed(() => (decision.value === 'INVALID'
  ? ['incorrect_reading', 'no_longer_valid']
  : [...(props.pending ? ['official_image'] : []), 'independent_source', 'direct_confirmation'])
  .map(value => ({ label: $t('gainosContactOverview.review.' + value), value })));
const valid = computed(() => props.status === 'VALID' && !props.pending);
function close() {
  decision.value = undefined;
  basis.value = undefined;
  error.value = '';
  needsRefresh.value = false;
}
watch(() => [props.leadId, props.targetId, props.status, props.value, props.pending] as const, (next, prior) => {
  if (next.some((item, index) => item !== prior[index])) close();
});
async function submit() {
  if (!props.allowed || !props.targetId || !decision.value || !basis.value || busy.value) return;
  const id = props.leadId;
  const targetId = props.targetId;
  busy.value = true;
  error.value = '';
  try {
    await gainosApi.reviewContact(id, {
      targetId, kind: props.kind, decision: decision.value,
      expectedStatus: valid.value ? 'VALID' : 'PENDING', basis: basis.value,
    });
    if (id !== props.leadId || targetId !== props.targetId) return;
    close();
    feedback.message.success($t('gainosContactOverview.review.saved'));
    emit('refresh');
  } catch (err) {
    if (id !== props.leadId || targetId !== props.targetId) return;
    const failure = failureText(err);
    const code = failure.code ?? '';
    needsRefresh.value = !['IMAGE_REVIEW_INVALID', 'IMAGE_REVIEW_FORBIDDEN'].includes(code);
    error.value = needsRefresh.value ? $t('gainosContactOverview.review.refreshError') : failure.title;
  } finally {
    busy.value = false;
  }
}
function refresh() {
  close();
  emit('refresh');
}
</script>

<template>
  <span class="inline-flex flex-wrap items-center gap-1" data-gs="contact-review">
    <Tag :color="valid ? 'green' : 'gold'">{{ $t('gainosContactOverview.review.' + (valid ? 'valid' : pending ? 'image' : 'unverified')) }}</Tag>
    <template v-if="allowed && targetId">
      <Button v-if="!valid && kind !== 'published' && status !== 'BLOCKED'" size="small" @click="decision = 'VALID'">
        {{ $t('gainosContactOverview.review.confirm') }}
      </Button>
      <Button size="small" type="link" danger @click="decision = 'INVALID'">{{ $t('gainosContactOverview.review.invalid') }}</Button>
    </template>
    <Modal :open="!!decision" :title="$t('gainosContactOverview.review.' + (decision === 'VALID' ? 'confirm' : 'invalid'))"
      :confirm-loading="busy" :closable="!busy" :mask-closable="!busy" :keyboard="!busy" :cancel-button-props="{ disabled: busy }"
      :ok-text="$t('gainosContactOverview.review.' + (needsRefresh ? 'refresh' : 'save'))"
      :ok-button-props="{ disabled: !needsRefresh && !basis, danger: !needsRefresh && decision === 'INVALID' }"
      @ok="needsRefresh ? refresh() : submit()" @cancel="close">
      <div class="grid gap-3">
        <strong class="break-all">{{ value }}</strong>
        <span v-if="kind === 'company'">{{ $t('gainosContactOverview.review.shared') }}</span>
        <Select v-model:value="basis" :options="options" :disabled="busy || needsRefresh"
          :aria-label="$t('gainosContactOverview.review.basis')" :placeholder="$t('gainosContactOverview.review.basis')" />
        <Alert v-if="error" type="error" show-icon :message="error" />
      </div>
    </Modal>
  </span>
</template>
