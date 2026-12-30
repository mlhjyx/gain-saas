<script setup lang="ts">
import { computed, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { actions, correctionSchema, type Candidate, type Correction, type Feedback, type Proposal } from '@/api/domains/market-candidates';
import { UiButton, UiDialog } from '@/components/ui';
import { countryFlag } from '@/utils/country';
import { marketLabel } from './presentation';

const props = defineProps<{
  proposal: Proposal; candidate?: Candidate; revision?: number; editable?: boolean; selectable?: boolean;
  sourceKeys?: string[];
}>();
const emit = defineEmits<{ select: [code: string]; feedback: [id: string, body: Feedback] }>();
const { t, locale } = useI18n();
const countries = ['buyerOrganizationCountry', 'projectCountry'] as const;
const statements = ['application', 'organizationRole', 'fitExplanation', 'entryConditions', 'support', 'counterEvidence', 'gaps'] as const;
const fields = ['supplyDescription', ...countries, 'application', 'organizationRole', 'fitExplanation', 'entryConditions', 'gaps', 'nextVerification'] as const;
type Field = typeof fields[number];
const effective = computed(() => {
  const p = props.proposal;
  return {
    supplyDescription: p.supplyOrCapability.description, buyerOrganizationCountry: p.buyerOrganizationCountry,
    projectCountry: p.projectCountry, application: p.application.text, organizationRole: p.organizationRole.text,
    fitExplanation: p.fitExplanation.text, entryConditions: p.entryConditions.map(s => s.text),
    gaps: p.gaps.map(s => s.text), nextVerification: p.nextVerification, ...props.candidate?.corrections,
  };
});
const markets = computed(() => [...new Set(countries.map(key => effective.value[key])
  .filter((code): code is string => !!code && !!countryFlag(code)))]);
const rows = computed(() => statements.map(key => ({ key, values: [props.proposal[key]].flat() })));
function sources(keys: string[]) {
  const numbers = keys.map(key => (props.sourceKeys?.indexOf(key) ?? -1) + 1);
  return numbers.length && numbers.every(Boolean) ? t('markets.references', { numbers: numbers.join(', ') })
    : t(keys.length ? 'markets.unlinked' : 'markets.noSource');
}
const open = ref(false);
const action = ref<Feedback['action']>();
const reason = ref('');
const draft = ref<Partial<Record<Field, string>>>({});
const asText = (value: string | string[] | null | undefined) => Array.isArray(value) ? value.join('\n') : value ?? '';
function edit() {
  draft.value = Object.fromEntries(fields.map(key => [key, asText(effective.value[key])]));
  reason.value = '';
  action.value = undefined;
  open.value = true;
}
const patch = computed<Correction | undefined>(() => {
  const values: Record<string, string | string[] | null> = {};
  for (const key of fields) {
    const previous = effective.value[key];
    const raw = draft.value[key] ?? '';
    if (raw === asText(previous)) continue;
    const value = raw.trim();
    if (key === 'buyerOrganizationCountry' || key === 'projectCountry') {
      if (value && !countryFlag(value)) return;
      if ((value.toUpperCase() || null) !== previous) values[key] = value.toUpperCase() || null;
    } else if (Array.isArray(previous)) {
      const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
      if (JSON.stringify(lines) !== JSON.stringify(previous)) values[key] = lines;
    } else if (value !== previous?.trim()) values[key] = value;
  }
  const parsed = correctionSchema.safeParse(values);
  return parsed.success && Object.keys(parsed.data).length ? parsed.data : undefined;
});
function submit() {
  if (!props.editable || !props.candidate || !props.revision || !action.value || (action.value === 'CORRECT' && !patch.value)) return;
  emit('feedback', props.candidate.candidateId, {
    expectedRevision: props.revision, action: action.value, ...(reason.value.trim() ? { reason: reason.value } : {}),
    ...(action.value === 'CORRECT' ? { correction: patch.value } : {}),
  });
  open.value = false;
}
</script>

<template>
  <article class="min-w-0 space-y-2 border-t border-border-subtle py-3 text-xs text-ink-secondary [overflow-wrap:anywhere]">
    <header class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <strong class="text-sm text-ink-primary">{{ effective.supplyDescription }}</strong>
      <span v-if="candidate" class="rounded-sm bg-surface-subtle px-2 py-1">{{ t('markets.' + candidate.feedback) }}</span>
    </header>
    <div class="flex flex-wrap gap-x-4 gap-y-1">
      <span v-for="field in countries" :key="field">{{ t('markets.' + field) }} ·
        <strong>{{ effective[field] ? marketLabel(effective[field], locale) : t('markets.UNKNOWN') }}</strong>
      </span>
    </div>
    <p>{{ effective.application }} · {{ effective.organizationRole }}</p>
    <p v-if="candidate?.needsReassessment" class="text-brass-ink">{{ t('markets.reassess') }}</p>
    <p><strong>{{ t('markets.' + proposal.recommendation.status) }}</strong> · {{ proposal.recommendation.reason }}</p>
    <details class="space-y-2">
      <summary class="cursor-pointer font-medium text-brand-ink">{{ t('markets.evidence') }}</summary>
      <dl v-if="candidate && Object.keys(candidate.corrections).length" class="space-y-1 rounded-md bg-surface-subtle p-3">
        <template v-for="(value, key) in candidate.corrections" :key="key">
          <dt class="font-medium">{{ t('markets.correction') }} · {{ t('markets.' + key) }}</dt>
          <dd class="whitespace-pre-wrap">{{ asText(value) || t('markets.cleared') }}</dd>
        </template>
      </dl>
      <p>{{ t('markets.original') }} · {{ proposal.supplyOrCapability.description }}</p>
      <p v-for="key in countries" :key="key">{{ t('markets.' + key) }} ·
        {{ proposal[key] ? marketLabel(proposal[key], locale) : t('markets.UNKNOWN') }}
      </p>
      <div v-for="row in rows" :key="row.key" class="space-y-1">
        <strong>{{ t('markets.' + row.key) }}</strong>
        <p v-if="!row.values.length">{{ t('markets.none') }}</p>
        <div v-for="(value, i) in row.values" :key="i" class="space-y-1 border-l-2 border-border-default pl-2">
          <p>{{ value.text }}</p>
          <p class="text-ink-muted">{{ t('markets.' + value.knowledgeState) }} · {{ sources(value.basisKeys) }}</p>
          <p>{{ t('markets.impact') }} · {{ value.impact }}</p>
        </div>
      </div>
      <p>{{ t('markets.nextVerification') }} · {{ proposal.nextVerification.join(' · ') || t('markets.none') }}</p>
    </details>
    <div class="flex flex-wrap gap-2">
      <UiButton v-if="editable" size="xs" variant="outline" @click="edit">{{ t('markets.feedback') }}</UiButton>
      <template v-if="selectable && candidate?.feedback !== 'REJECTED'">
        <UiButton v-for="code in markets" :key="code" variant="ghost" size="xs" @click="emit('select', code)">
          {{ t('markets.select', { market: marketLabel(code, locale) }) }}
        </UiButton>
      </template>
    </div>
    <UiDialog v-if="editable && candidate" v-model:open="open" :title="t('markets.feedback')" :description="t('markets.feedbackHint')">
      <div class="space-y-4 text-sm">
        <p class="break-words font-medium">{{ effective.supplyDescription }} · {{ t('markets.version', { n: revision }) }}</p>
        <div class="flex flex-wrap gap-2">
          <UiButton v-for="option in actions" :key="option" size="xs" :variant="action === option ? 'primary' : 'outline'"
            :aria-pressed="action === option" @click="action = option">{{ t('markets.' + option) }}</UiButton>
        </div>
        <div v-if="action === 'CORRECT'" class="space-y-2">
          <p class="text-xs text-ink-secondary">{{ t('markets.editHint') }}</p>
          <label v-for="field in fields" :key="field" class="block">
            {{ t('markets.' + field) }}
            <input v-if="field === 'buyerOrganizationCountry' || field === 'projectCountry'" v-model="draft[field]"
              class="mt-1 block w-full rounded-sm border border-border-control px-2 py-1 uppercase" maxlength="2" />
            <textarea v-else v-model="draft[field]" class="mt-1 block w-full rounded-sm border border-border-control px-2 py-1"
              :maxlength="Array.isArray(effective[field]) ? undefined : 2000" rows="2" />
          </label>
          <p v-if="!patch" class="text-xs text-brass-ink">{{ t('markets.changeRequired') }}</p>
        </div>
        <label class="block">{{ t('markets.reason') }}
          <textarea v-model="reason" maxlength="2000" rows="3" class="mt-1 block w-full rounded-sm border border-border-control px-2 py-1" />
        </label>
      </div>
      <template #footer>
        <UiButton variant="outline" @click="open = false">{{ t('markets.cancel') }}</UiButton>
        <UiButton :disabled="!action || (action === 'CORRECT' && !patch)" @click="submit">{{ t('markets.save') }}</UiButton>
      </template>
    </UiDialog>
  </article>
</template>
