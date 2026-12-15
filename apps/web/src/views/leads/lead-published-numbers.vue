<script setup lang="ts">
import ContactReview from './contact-review.vue';
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import { Alert, Button, Input, Modal, Radio, Select } from 'ant-design-vue';
import type { ChannelSuppressionStatus, WorkspaceSuppressionChannelType } from '@gain-saas/shared';
import type { CanonicalContact, CompanyPublishedNumber, LeadPackage, PublishedNumberAssignment } from '#/api/gainos';
import { failureText, gainosApi } from '#/api/gainos';
import ChannelSuppressionAction from '#/components/gainos/channel-suppression-action.vue';
import ChannelSuppressionBadge from '#/components/gainos/channel-suppression-badge.vue';
import GsCard from '#/components/gainos/ui/gs-card.vue';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { safePublicUrl } from './public-contact-paths';
import NumberReceiptRetry from './number-receipt-retry.vue';
import { pendingNumberReceipt, performPublishedNumberAction, publishedNumberActionAvailable } from './published-number-actions';

const props = defineProps<{
  contacts: CanonicalContact[];
  lead: LeadPackage;
  numbers: CompanyPublishedNumber[];
}>();
const emit = defineEmits<{
  assigned: [];
  'touch-recorded': [];
  'suppression-updated': [channel: WorkspaceSuppressionChannelType, value: string, status: ChannelSuppressionStatus];
}>();
const groups = computed(() => (['COMPANY_HOTLINE', 'UNVERIFIED'] as const).map(category => {
  const rows = props.numbers.filter(row => row.publishedCategory === category);
  const lines = new Map<string, CompanyPublishedNumber[]>();
  for (const row of rows) {
    const key = (row.channel === 'phone' || row.channel === 'whatsapp') && row.outreachPhoneE164
      ? row.outreachPhoneE164 : row.id;
    const line = lines.get(key) ?? [];
    line.push(row);
    lines.set(key, line);
  }
  return { category, count: rows.length, lines };
}).filter(group => group.count));
const chosen = ref<CompanyPublishedNumber | null>(null);
const mode = ref<'existing' | 'new'>('existing');
const contactId = ref<string>();
const fullName = ref('');
const jobTitle = ref('');
const saving = ref(false);
const error = ref('');
const performing = ref('');
const disposed = ref(false);
onBeforeUnmount(() => { disposed.value = true; });
const contactOptions = computed(() => props.contacts.map(c => ({
  value: c.id, label: c.title ? `${c.fullName} · ${c.title}` : c.fullName,
})));
const ready = computed(() => mode.value === 'existing'
  ? contactOptions.value.some(c => c.value === contactId.value)
  : fullName.value.trim().length > 0);

function label(code: string | null | undefined): string {
  if (!code) return '—';
  const key = `gainosContactOverview.published.codes.${code}`;
  const translated = $t(key);
  return translated === key ? code.replaceAll('_', ' ') : translated;
}
function dncChannel(row: CompanyPublishedNumber): 'phone' | 'whatsapp' {
  return row.channel === 'whatsapp' ? 'whatsapp' : 'phone';
}
function dncStatus(row: CompanyPublishedNumber): ChannelSuppressionStatus {
  const s = row.suppression;
  return { ...s, scope: s.suppressed ? 'workspace' : null };
}
function startClaim(row: CompanyPublishedNumber) {
  error.value = '';
  contactId.value = undefined;
  fullName.value = '';
  jobTitle.value = '';
  mode.value = contactOptions.value.length ? 'existing' : 'new';
  chosen.value = row;
}
function closeClaim() {
  if (!saving.value) chosen.value = null;
}
async function assign() {
  const row = chosen.value;
  if (!row || saving.value || !ready.value || !props.numbers.includes(row) || row.companyId !== props.lead.company.canonical_company_id) return;
  const title = jobTitle.value.trim();
  const input: PublishedNumberAssignment = mode.value === 'existing'
    ? { contactId: contactId.value! }
    : title
      ? { fullName: fullName.value.trim(), title, roleStatus: 'CONFIRMED' }
      : { fullName: fullName.value.trim(), roleStatus: 'UNKNOWN_NEEDS_ENRICH' };
  saving.value = true;
  error.value = '';
  try {
    await gainosApi.assignPublishedNumber(row.companyId, row.id, input);
    if (disposed.value || row.companyId !== props.lead.company.canonical_company_id) return;
    chosen.value = null;
    feedback.message.success($t('gainosContactOverview.published.assigned'));
    emit('assigned');
  } catch (e) {
    if (!disposed.value && row.companyId === props.lead.company.canonical_company_id) error.value = failureText(e).title;
  } finally {
    saving.value = false;
  }
}
async function act(row: CompanyPublishedNumber, action: 'open' | 'copy') {
  if (performing.value || row.companyId !== props.lead.company.canonical_company_id) return;
  const leadId = props.lead.lead_id;
  const isCurrent = () => !disposed.value && leadId === props.lead.lead_id &&
    props.numbers.includes(row) && publishedNumberActionAvailable(props.lead, row, action);
  performing.value = row.id;
  try {
    const result = await performPublishedNumberAction(props.lead, row, action, isCurrent);
    if (result.recorded && isCurrent()) emit('touch-recorded');
  }
  finally { performing.value = ''; }
}
watch(() => [props.lead.lead_id, props.lead.company.canonical_company_id], () => { chosen.value = null; error.value = ''; });
watch(() => props.numbers, numbers => {
  if (chosen.value && !numbers.includes(chosen.value)) chosen.value = null;
});
</script>

<template>
  <GsCard v-if="groups.length" :title="$t('gainosContactOverview.published.title')" data-gs="published-numbers">
    <section v-for="group in groups" :key="group.category" class="pn-group" :data-category="group.category">
      <h3>{{ $t(group.category === 'COMPANY_HOTLINE' ? 'gainosContactOverview.published.hotline' : 'gainosContactOverview.published.unverified') }} <span>({{ group.count }})</span>
        <GsTag v-if="group.category === 'UNVERIFIED'" tone="warning">{{ $t('gainosContactOverview.published.lowConfidence') }}</GsTag>
      </h3>
      <div v-for="[key, line] in group.lines" :key="key" class="pn-line">
        <article v-for="row in line" :key="row.id" class="pn-row" :data-number-id="row.id">
          <NumberReceiptRetry :lead-id="lead.lead_id" :number-id="row.id" @recorded="emit('touch-recorded')" />
          <div class="pn-value"><span>{{ label(row.channel) }}</span> <strong>{{ row.value }}</strong>
            <span v-if="row.phoneExt">{{ $t('gainosContactOverview.published.extension', { value: row.phoneExt }) }}</span>
            <ChannelSuppressionBadge v-if="row.suppression.suppressed" :status="dncStatus(row)" />
          </div>
          <div class="pn-meta">
            <span>{{ row.rawLabel || label(row.labelStatus) }}</span><span>{{ label(row.pageLocation) }}</span>
            <span v-if="row.phoneType">{{ label(row.phoneType) }}</span>
            <span>{{ label(row.credibilityTier) }} · {{ row.confidence }}/100</span>
            <a v-if="safePublicUrl(row.sourceUrl)" :href="safePublicUrl(row.sourceUrl)" target="_blank" rel="noopener noreferrer">{{ $t('gainosContactOverview.published.source') }}</a>
          </div>
          <details class="pn-evidence">
            <summary>{{ $t('gainosContactOverview.published.evidence') }}</summary>
            <dl>
              <dt>{{ $t('gainosContactOverview.company') }}</dt><dd>{{ lead.company.name }}</dd>
              <dt>{{ $t('gainosContactOverview.published.attribution') }}</dt><dd>{{ label(row.publishedCategory) }} · {{ label(row.unassignedReason) }}</dd>
              <dt>{{ $t('gainosContactOverview.published.label') }}</dt><dd>{{ label(row.labelStatus) }}<span v-if="row.rawLabel"> · {{ row.rawLabel }}</span></dd>
              <dt>{{ $t('gainosContactOverview.published.source') }}</dt><dd>{{ label(row.sourceType) }} · {{ label(row.pageLocation) }}</dd>
              <dt>{{ $t('gainosContactOverview.published.method') }}</dt><dd>{{ label(row.attributionMethod) }}</dd>
              <dt>{{ $t('gainosContactOverview.published.confidence') }}</dt><dd>{{ label(row.credibilityTier) }} · {{ row.confidence }}/100</dd>
              <dt>{{ $t('gainosContactOverview.published.observed') }}</dt><dd>{{ row.firstSeenAt?.slice(0, 10) || '—' }} / {{ row.lastSeenAt?.slice(0, 10) || '—' }}</dd>
            </dl>
          </details>
          <ContactReview v-if="row.review === 'PENDING'" :lead-id="lead.lead_id" :target-id="row.id"
            kind="published" :pending="true" :allowed="!row.suppression.suppressed" :value="row.value" status="RISKY" @refresh="emit('assigned')" />
          <div class="pn-actions">
            <Button :disabled="!!pendingNumberReceipt(lead.lead_id, row.id)" v-if="publishedNumberActionAvailable(lead, row, 'copy')" size="small" :loading="performing === row.id" @click="act(row, 'copy')">{{ $t('gainosContactOverview.copy') }}</Button>
            <Button :disabled="!!pendingNumberReceipt(lead.lead_id, row.id)" v-if="publishedNumberActionAvailable(lead, row, 'open')" size="small" :loading="performing === row.id" @click="act(row, 'open')">{{ $t(row.channel === 'phone' ? 'gainosContactOverview.call' : 'gainosContactOverview.open') }}</Button>
            <ChannelSuppressionAction v-if="row.outreachPhoneE164 && (!row.suppression.suppressed || row.suppression.scope === 'channel')"
              :channel-type="dncChannel(row)" :value="row.outreachPhoneE164" :status="dncStatus(row)"
              @updated="(status) => emit('suppression-updated', dncChannel(row), row.outreachPhoneE164!, status)" />
            <Button v-if="row.unassignedReason !== 'shared_mobile_across_staff'" size="small" @click="startClaim(row)">{{ $t('gainosContactOverview.published.assign') }}</Button>
          </div>
        </article>
      </div>
    </section>
  </GsCard>

  <Modal :open="!!chosen" :title="$t('gainosContactOverview.published.assign')" :ok-text="$t('gainosContactOverview.published.confirm')"
    :ok-button-props="{ disabled: !ready }" :confirm-loading="saving" :mask-closable="!saving" @cancel="closeClaim" @ok="assign">
    <template v-if="chosen">
      <p class="pn-modal-value">{{ chosen.value }}
        <a v-if="safePublicUrl(chosen.sourceUrl)" :href="safePublicUrl(chosen.sourceUrl)" target="_blank" rel="noopener noreferrer">{{ $t('gainosContactOverview.published.source') }}</a>
      </p>
      <Radio.Group v-model:value="mode" class="pn-modes">
        <Radio value="existing" :disabled="!contactOptions.length">{{ $t('gainosContactOverview.published.existing') }}</Radio>
        <Radio value="new">{{ $t('gainosContactOverview.published.new') }}</Radio>
      </Radio.Group>
      <label v-if="mode === 'existing'" class="pn-field">{{ $t('gainosContactOverview.published.person') }}
        <Select v-model:value="contactId" show-search option-filter-prop="label" :options="contactOptions" data-gs="published-claim-person" />
      </label>
      <template v-else>
        <label class="pn-field">{{ $t('gainosContactOverview.published.fullName') }}<Input v-model:value="fullName" :maxlength="200" data-gs="published-claim-name" /></label>
        <label class="pn-field">{{ $t('gainosContactOverview.published.jobTitle') }}<Input v-model:value="jobTitle" :maxlength="200" /></label>
      </template>
      <Alert v-if="error" type="error" :message="error" show-icon class="mt-3" />
    </template>
  </Modal>
</template>

<style scoped>
.pn-group + .pn-group { margin-top: 20px; }
.pn-group h3 { margin: 0; font-size: 14px; font-weight: 600; }
.pn-group h3 span, .pn-meta, .pn-evidence { color: var(--gs-fg-muted); }
.pn-line { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 275px), 1fr)); gap: 0 20px; border-bottom: 1px solid var(--gs-border-subtle, #d9dde2); }
.pn-line:last-child { border-bottom: 0; }
.pn-row { min-width: 0; padding: 12px 0; }
.pn-value, .pn-meta, .pn-actions, .pn-modal-value { display: flex; align-items: baseline; flex-wrap: wrap; gap: 6px 12px; overflow-wrap: anywhere; }
.pn-value strong { font-weight: 600; }
.pn-meta, .pn-evidence { margin-top: 4px; font-size: 12px; }
.pn-evidence summary { cursor: pointer; width: fit-content; }
.pn-evidence dl { display: grid; grid-template-columns: max-content 1fr; gap: 3px 12px; margin: 8px 0; }
.pn-evidence dd { margin: 0; overflow-wrap: anywhere; }
.pn-actions { margin-top: 8px; }
.pn-field { display: grid; gap: 4px; margin-top: 12px; }
.pn-modes { margin: 8px 0; }
</style>
