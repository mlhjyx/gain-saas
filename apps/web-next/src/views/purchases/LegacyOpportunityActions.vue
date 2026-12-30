<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQueryClient } from '@tanstack/vue-query';
import { type LegacyCommand, type LegacyQgoItem, LEGACY_OUTCOMES, readPurchases, submitLegacyOpportunity } from '@/api/domains/purchases';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { toast, UiButton, UiDialog, UiInput, UiSelect } from '@/components/ui';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { useSessionStore } from '@/stores/session';
import { isUnknownOutcomeError } from '@/utils/id';

const props = defineProps<{
  item?: LegacyQgoItem;
  lead?: { id: string; name: string };
}>();
const emit = defineEmits<{ saved: [id: string] }>();
const { t } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const queryClient = useQueryClient();
const write = useWriteIntent();
const action = ref<LegacyCommand['kind'] | null>(null);
const busy = ref(false);
const reason = ref('');
const note = ref('');
const when = ref('');
const outcome = ref<typeof LEGACY_OUTCOMES[number]>('REPLIED');
const evidence = ref(['']);
const nextStep = ref('');
const outcomeOptions = computed(() => LEGACY_OUTCOMES.map(value => ({
  value, label: t('purchases.legacy.' + value),
})));
const canPromote = computed(() => evidence.value.some(text => text.trim()) && !!nextStep.value.trim());
let mounted = true;
onBeforeUnmount(() => { mounted = false; });

function getCommand(): LegacyCommand | null {
  const item = props.item;
  switch (action.value) {
    case 'promote':
      return props.lead && canPromote.value ? {
        kind: 'promote', leadRef: props.lead.id, nextStep: nextStep.value.trim(),
        evidence: evidence.value.map(text => text.trim()).filter(Boolean).map(support => ({ type: 'other', support })),
      } : null;
    case 'accept':
      return item?.state === 'OPEN' ? { kind: 'accept', id: item.id } : null;
    case 'decline':
      return item?.state === 'OPEN' && reason.value.trim() ?
        { kind: 'decline', id: item.id, reason: reason.value.trim() } : null;
    case 'outcome':
      if (!item || item.sao?.state !== 'ACCEPTED') return null;
      if (when.value && !Number.isFinite(Date.parse(when.value))) return null;
      return {
        kind: 'outcome', id: item.id, saoId: item.sao.id, outcome: outcome.value,
        occurredAt: when.value ? new Date(when.value).toISOString() : undefined,
        note: note.value.trim() || undefined,
      };
    default: return null;
  }
}

async function submit() {
  if (busy.value || generation !== session.sessionGeneration) return;
  const body = getCommand();
  if (!body) return;
  busy.value = true;
  try {
    const { mode } = await readPurchases();
    if (!mounted || generation !== session.sessionGeneration || !action.value) return;
    if (mode !== 'legacy' || session.snapshot?.purchaseMode !== 'legacy') {
      toast.warning(t('purchases.legacy.closed'));
      void queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
      return;
    }
    const slot = body.kind === 'promote' ? 'promote:' + body.leadRef :
      body.kind === 'outcome' ? 'outcome:' + body.saoId : 'decision:' + body.id;
    const id = await write('legacy:' + slot, body, submitLegacyOpportunity);
    if (generation !== session.sessionGeneration) return;
    if (mounted) {
      action.value = null;
      note.value = '';
      when.value = '';
      toast.success(t('purchases.legacy.saved'));
      emit('saved', id);
    }
    await queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
  } catch (error) {
    if (generation !== session.sessionGeneration) return;
    if (error instanceof ApiError && error.status === 409) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.purchases.all });
    }
    if (!mounted) return;
    if (isUnknownOutcomeError(error)) toast.warning(t('purchases.checkIntent'));
    else if (error instanceof ApiError && error.code === 'LEAD_NOT_QUALIFIED') {
      toast.warning(t('purchases.legacy.notQualified'));
    } else if (error instanceof ApiError && error.code === 'PURCHASE_LEGACY_READ_ONLY') {
      toast.warning(t('purchases.legacy.closed'));
    } else toast.error(t('purchases.errors.retryHint'));
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <div class="flex flex-wrap gap-2">
    <UiButton v-if="lead" size="sm" :disabled="busy" @click="action = 'promote'">
      {{ t('purchases.legacy.promote') }}
    </UiButton>
    <template v-else-if="item?.state === 'OPEN'">
      <UiButton size="sm" :disabled="busy" @click="action = 'accept'">{{ t('purchases.legacy.accept') }}</UiButton>
      <UiButton size="sm" variant="outline" :disabled="busy" @click="action = 'decline'">{{ t('purchases.legacy.decline') }}</UiButton>
    </template>
    <UiButton v-else-if="item?.sao?.state === 'ACCEPTED'" size="sm" :disabled="busy" @click="action = 'outcome'">
      {{ t('purchases.legacy.outcome') }}
    </UiButton>
  </div>
  <UiDialog v-if="action" :open="!!action" :title="t('purchases.legacy.' + action)"
    :description="item?.title || lead?.name" @update:open="!$event && !busy && (action = null)">
    <div class="space-y-3 text-sm" :inert="busy">
      <template v-if="action === 'promote'">
        <label v-for="(_, index) in evidence" :key="index" class="block space-y-1">
          <span>{{ t('purchases.legacy.evidence') }}</span>
          <UiInput v-model="evidence[index]" :maxlength="500" :placeholder="t('purchases.legacy.evidenceHint')" />
        </label>
        <UiButton variant="ghost" size="xs" @click="evidence.push('')">{{ t('purchases.legacy.moreEvidence') }}</UiButton>
        <label class="block space-y-1">
          <span>{{ t('purchases.detail.nextStepLabel') }}</span>
          <UiInput v-model="nextStep" :maxlength="500" />
        </label>
      </template>
      <p v-else-if="action === 'accept'">{{ t('purchases.legacy.acceptNote') }}</p>
      <label v-else-if="action === 'decline'" class="block space-y-1">
        <span>{{ t('purchases.legacy.declineReason') }}</span>
        <UiInput v-model="reason" :maxlength="1000" />
      </label>
      <template v-else>
        <UiSelect v-model="outcome" :options="outcomeOptions" :aria-label="t('purchases.legacy.outcome')" />
        <label class="block space-y-1">
          <span>{{ t('purchases.legacy.when') }}</span>
          <UiInput v-model="when" type="datetime-local" />
        </label>
        <label class="block space-y-1">
          <span>{{ t('purchases.legacy.note') }}</span>
          <UiInput v-model="note" :maxlength="2000" />
        </label>
      </template>
    </div>
    <template #footer>
      <UiButton variant="outline" :disabled="busy" @click="action = null">{{ t('purchases.create.cancelBtn') }}</UiButton>
      <UiButton :loading="busy" :disabled="!getCommand()" :variant="action === 'decline' ? 'danger' : 'primary'" @click="submit">
        {{ t('purchases.legacy.' + action) }}
      </UiButton>
    </template>
  </UiDialog>
</template>
