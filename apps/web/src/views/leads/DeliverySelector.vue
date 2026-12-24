<script setup lang="ts">
import type { DraftHandoff, MembersResponse, OutreachDraftView } from '#/api/gainos';
import type { DraftChoice, PreferredRecipientMatch } from './draft-handoff';

import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { formatDateTime } from '@gain-saas/shared';
import { Alert, Button, Checkbox, Select, Skeleton } from 'ant-design-vue';
import { failureText, gainosApi } from '#/api/gainos';
import GsTag from '#/components/gainos/ui/gs-tag.vue';
import { useWorkspaceAccess } from '#/composables/use-workspace-access';
import { feedback } from '#/feedback';
import { GROWTH_PAGE_HIDDEN } from '#/feature-flags';
import { $t } from '#/locales';
import { loadDraftHandoff, outreachRoute } from './draft-handoff';

const props = defineProps<{
  leadId: string;
  qualifiedLeadId?: string;
  preferredRecipient?: PreferredRecipientMatch | null;
  fixedDraft?: OutreachDraftView;
  pickRecipient?: boolean;
  locked?: boolean;
  refreshKey?: string | number;
}>();
const emit = defineEmits<{
  change: [choice: DraftChoice | null];
  delivery: [qualifiedLeadId: string | undefined];
  ownerChanged: [ownerMembershipId: string | null];
}>();
const route = useRoute();
const router = useRouter();
const { isAdmin, ensureLoaded } = useWorkspaceAccess();
const handoff = ref<DraftHandoff | null>(null);
const requested = ref<string>();
const recipientIndex = ref<number>();
const confirmed = ref(false);
const needsConfirmation = computed(() => handoff.value?.source?.productIcpVersion !== undefined);
const loading = ref(false);
const error = ref('');
const preferredRecipientMismatch = ref(false);
const members = ref<MembersResponse['members']>([]);
const membersLoaded = ref(false);
const membersLoading = ref(false);
const ownerBusy = ref(false);
const ownerError = ref('');
const assignOpen = ref(false);
const assignTargetId = ref<string | undefined>(undefined);
const selected = computed(() => handoff.value?.selected);
const issue = computed(() => error.value || handoff.value?.issue);
const canClaim = computed(() =>
  !props.locked &&
  handoff.value?.issue !== 'paused' &&
  Boolean(selected.value?.engagementId) &&
  selected.value?.ownerState === 'unassigned',
);
const canAssign = computed(() =>
  !props.locked && isAdmin.value && !!selected.value?.engagementId &&
  Number.isSafeInteger(selected.value.engagementVersion) && selected.value.engagementVersion > 0 &&
  selected.value.ownerState !== 'inactive',
);
const ownerMemberLabel = computed(() => {
  const id = selected.value?.ownerMembershipId;
  if (!id) return '';
  return members.value.find((m) => m.id === id)?.email ?? id.slice(0, 8);
});
const memberOptions = computed(() =>
  members.value.map((m) => ({
    value: m.id,
    label: m.role === 'admin' ? `${m.email} (${$t('gainos.members.roleAdmin')})` : m.email,
  })),
);
const issueMessage = computed(() => {
  const code = issue.value;
  if (!code) return '';
  if (code === 'admin') {
    const state = selected.value?.ownerState;
    if (state === 'inactive') return $t('followup.inactiveOwner');
    if (state === 'unassigned') return $t('followup.claimOrAssignToDraft');
    if (state === 'assigned') return $t('followup.assignedToOther');
  }
  return $t('followup.' + code);
});
const options = computed(() => handoff.value?.options.map(item => ({
  value: item.id, label: [formatDateTime(item.createdAt), item.icpId?.slice(0, 8), item.id.slice(0, 8)].filter(Boolean).join(' · '),
})) ?? []);
const recipients = computed(() => handoff.value?.candidates.map((item, index) => ({
  value: index,
  label: [item.kind === 'company_channel' ? $t('gainos.outreach.officialInboxTag') :
    item.nameDerivedPendingReview ? $t('gainos.contacts.derivedNamePendingTag') : item.name,
    item.title, item.email].filter(Boolean).join(' · '),
})) ?? []);
let sequence = 0;

function choose(index?: number) {
  recipientIndex.value = index;
  if (index !== undefined) preferredRecipientMismatch.value = false;
  const data = handoff.value;
  const recipient = index === undefined ? null : data?.candidates[index];
  emit('change', data && recipient && !issue.value && (!needsConfirmation.value || confirmed.value)
    ? { handoff: data, recipient, confirmedProductDigest: needsConfirmation.value ? data.source?.productDigest : undefined }
    : null);
}

function matchPreferredRecipientIndex(
  candidates: DraftHandoff['candidates'],
  preferred: PreferredRecipientMatch,
): number {
  const targetEmail = preferred.email?.trim().toLowerCase() ?? '';
  const targetRef = preferred.contactRef?.trim() ?? '';
  const targetPointId = typeof preferred.contactPointId === 'string' ? preferred.contactPointId.trim() : '';
  const targetKind = preferred.kind;

  // M8：严格按联系点/联系人/规范化邮箱唯一匹配；绝不静默退化到他人或其他邮箱。
  const matchedIndices: number[] = [];
  candidates.forEach((item, index) => {
    const itemEmail = item.email.trim().toLowerCase();
    if (targetEmail && itemEmail !== targetEmail) return;
    if (targetKind && item.kind !== targetKind) return;
    if (targetPointId) {
      if (item.contactPointId !== targetPointId) return;
      if (targetRef && item.contactRef !== targetRef) return;
      matchedIndices.push(index);
      return;
    }
    if (targetKind === 'company_channel') {
      if (item.kind !== 'company_channel') return;
      matchedIndices.push(index);
      return;
    }
    if (targetRef) {
      if (item.contactRef !== targetRef) return;
      matchedIndices.push(index);
      return;
    }
    if (targetEmail) {
      matchedIndices.push(index);
    }
  });
  return matchedIndices.length === 1 ? matchedIndices[0]! : -1;
}

async function load(qualifiedLeadId?: string, first = false) {
  const request = ++sequence;
  const id = props.leadId;
  requested.value = qualifiedLeadId;
  confirmed.value = false;
  choose();
  emit('delivery', qualifiedLeadId);
  loading.value = true;
  error.value = '';
  preferredRecipientMismatch.value = false;
  handoff.value = null;
  try {
    const data = await loadDraftHandoff(id, qualifiedLeadId, () => request === sequence);
    if (request !== sequence) return;
    if (data?.leadId !== id || !Array.isArray(data.options) || !Array.isArray(data.candidates) ||
        !Array.isArray(data.checks) || !Array.isArray(data.products) ||
        (data.selected && (!Array.isArray(data.selected.roles) || !data.selected.deliveryId || !data.selected.icpId ||
          (qualifiedLeadId && data.selected.qualifiedLeadId !== qualifiedLeadId))) ||
        (!data.issue && (!data.selected || !data.source || !data.source.productDigest ||
          !Array.isArray(data.source.productRefs) || data.source.contactRevision === undefined ||
          data.source.leadId !== id || data.source.qualifiedLeadId !== data.selected.qualifiedLeadId))) {
      error.value = 'unavailable';
      return;
    }
    handoff.value = data;
    ownerError.value = '';
    assignOpen.value = false;
    requested.value = data.selected?.qualifiedLeadId ?? qualifiedLeadId ?? (data.options.length === 1 ? data.options[0]?.id : undefined);
    emit('delivery', requested.value);
    if (data.selected?.ownerState === 'assigned' && !membersLoaded.value) {
      void loadMembers();
    }
    if (!props.pickRecipient || data.issue || !data.source) return;
    const draft = props.fixedDraft;
    if (draft?.followupTouch) {
      const index = data.candidates.findIndex(item => item.contactRef === draft.contactRef &&
        item.contactPointId === (draft.contactPointId ?? null) &&
        item.email === draft.recipientEmail.trim().toLowerCase());
      if (index < 0 || data.selected?.deliveryId !== draft.followupTouch.deliveryId) error.value = 'changedRecipient';
      else choose(index);
    } else {
      const preferred = props.preferredRecipient;
      const hasPreferred = Boolean(
        preferred &&
          (preferred.email?.trim() || preferred.contactRef?.trim() || preferred.contactPointId?.trim()),
      );
      if (preferred?.requireManualSelection) {
        preferredRecipientMismatch.value = true;
      } else if (hasPreferred && preferred) {
        const matchedIndex = matchPreferredRecipientIndex(data.candidates, preferred);
        if (matchedIndex >= 0) {
          choose(matchedIndex);
        } else {
          // M8：指定目标无法唯一匹配时，绝不回退自动选中其他联系人，提示用户手动确认收件邮箱。
          preferredRecipientMismatch.value = true;
        }
      } else if ((first || data.candidates.length === 1) && data.candidates.length === 1) {
        choose(0);
      }
    }
  } catch {
    if (request === sequence) error.value = 'unavailable';
  } finally {
    if (request === sequence) loading.value = false;
  }
}

async function loadMembers(force = false) {
  if (membersLoading.value || (membersLoaded.value && !force)) return;
  membersLoading.value = true;
  try {
    const res = await gainosApi.members();
    members.value = Array.isArray(res?.members) ? res.members : [];
    membersLoaded.value = true;
  } catch {
    // 成员列表拉取失败不阻断交付卡片展示，指派时可再试。
  } finally {
    membersLoading.value = false;
  }
}

async function claimOwner() {
  const engagementId = selected.value?.engagementId;
  if (!engagementId || ownerBusy.value || !canClaim.value) return;
  ownerBusy.value = true;
  ownerError.value = '';
  try {
    const updated = await gainosApi.claimEngagementOwner(engagementId);
    assignOpen.value = false;
    feedback.message.success($t('followup.ownerActions.claimed'));
    emit('ownerChanged', updated.ownerMembershipId);
    await load(requested.value);
  } catch (cause) {
    const failure = failureText(cause);
    ownerError.value = failure.title;
    if (failure.code === 'ENGAGEMENT_ALREADY_ASSIGNED') {
      await load(requested.value);
    }
  } finally {
    ownerBusy.value = false;
  }
}

function openAssign() {
  if (!canAssign.value || ownerBusy.value) return;
  ownerError.value = '';
  assignTargetId.value = selected.value?.ownerMembershipId ?? undefined;
  assignOpen.value = true;
  void loadMembers(true);
}

async function submitAssign(targetId: string | null) {
  const current = selected.value;
  if (!current || !canAssign.value || !assignOpen.value || ownerBusy.value) return;
  ownerBusy.value = true;
  ownerError.value = '';
  try {
    const updated = await gainosApi.assignEngagementOwner(current.engagementId, targetId, current.engagementVersion);
    assignOpen.value = false;
    feedback.message.success($t(targetId ? 'followup.ownerActions.assigned' : 'followup.ownerActions.cleared'));
    emit('ownerChanged', updated.ownerMembershipId);
    await load(requested.value);
  } catch (cause) {
    if (current !== selected.value) return;
    const failure = failureText(cause);
    if (failure.code === 'ENGAGEMENT_VERSION_CONFLICT' || failure.code === 'ENGAGEMENT_ALREADY_ASSIGNED') {
      assignOpen.value = false;
      await load(current.qualifiedLeadId);
    }
    ownerError.value = failure.title;
  } finally {
    ownerBusy.value = false;
  }
}

onMounted(() => {
  void ensureLoaded();
});
watch(() => [props.leadId, props.qualifiedLeadId, props.refreshKey] as const,
  (_, prior) => void load(prior && prior[0] === props.leadId && prior[1] === props.qualifiedLeadId
    ? requested.value : props.qualifiedLeadId, !prior), { immediate: true });
watch(() => route.query.tab, (nextTab, prevTab) => {
  if (!props.pickRecipient && prevTab === 'people' && nextTab !== 'people') {
    void load(requested.value);
  }
});
onBeforeUnmount(() => { sequence++; });
</script>

<template>
  <section class="grid min-w-0 gap-2 text-xs" data-gs="delivery-selector" :aria-label="$t('followup.title')">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <strong>{{ $t('followup.title') }}</strong>
      <Button size="small" :disabled="locked || loading" data-gs="refresh-delivery" @click="load(requested)">
        {{ $t('followup.refresh') }}
      </Button>
    </div>
    <Skeleton v-if="loading" active :paragraph="{ rows: 2 }" :title="false" />
    <template v-else>
      <div v-if="pickRecipient && handoff && (handoff.companyName || handoff.countryCode)" class="flex flex-wrap gap-x-5 gap-y-1 text-sm">
        <span>{{ $t('gainos.outreach.company') }} · <strong data-gs="draft-company">{{ handoff.companyName || '—' }}</strong></span>
        <span>{{ $t('gainos.outreach.countryCode') }} · <strong data-gs="draft-country">{{ handoff.countryCode || '—' }}</strong></span>
      </div>
      <Select
        v-if="options.length > 1" :value="requested" :options="options"
        :disabled="locked || Boolean(fixedDraft?.followupTouch)" :placeholder="$t('followup.choose')"
        :aria-label="$t('followup.choose')" data-gs="choose-delivery" option-filter-prop="label" show-search
        @change="value => load(String(value))"
      />
      <div v-if="selected && handoff" class="grid min-w-0 gap-1 break-words text-[var(--gs-fg-muted)]">
        <div class="flex flex-wrap items-center gap-1">
          <GsTag :tone="issue ? 'warning' : 'success'">{{ $t('followup.delivered') }}</GsTag>
          <span>{{ formatDateTime(selected.createdAt) }} · {{ selected.deliveryId.slice(0, 8) }}</span>
        </div>
        <span class="font-medium text-[var(--gs-fg)]">{{ handoff.products.join(' · ') || $t('followup.productsUnknown') }}</span>
        <span>{{ $t('followup.seller', { seller: handoff.sellerCompanyId?.slice(0, 8) ?? '—', profile: selected.icpId.slice(0, 8), version: selected.icpVersion ?? '—' }) }}</span>
        <span v-if="handoff.source?.targetMarkets?.length">{{ $t('followup.markets', { markets: handoff.source.targetMarkets.join(' · ') }) }}</span>
        <span v-if="handoff.source?.buyerRoles?.length">{{ $t('followup.targetRoles', { roles: handoff.source.buyerRoles.join(' · ') }) }}</span>
        <span v-if="handoff.source?.productRefs?.length === 0">{{ $t('followup.historical') }}</span>
        <span v-if="selected.roles.length">{{ $t('followup.roles', { roles: selected.roles.join(' · ') }) }}</span>
        <div class="flex flex-wrap items-center gap-2" data-gs="delivery-owner-row">
          <span data-gs="delivery-owner-status">
            {{ $t('followup.owner.' + selected.ownerState, { member: ownerMemberLabel }) }}
          </span>
          <RouterLink v-if="selected.ownerState === 'inactive'" to="/opportunities">
            {{ $t('followup.handoverLink') }}
          </RouterLink>
          <Button
            v-if="canClaim"
            size="small"
            type="primary"
            :loading="ownerBusy"
            data-gs="claim-engagement-owner"
            @click="claimOwner"
          >
            {{ $t('followup.ownerActions.claim') }}
          </Button>
          <Button
            v-if="canAssign && !assignOpen"
            size="small"
            :disabled="ownerBusy"
            data-gs="open-assign-engagement-owner"
            @click="openAssign"
          >
            {{ $t(selected.ownerState === 'unassigned'
              ? 'followup.ownerActions.assign'
              : 'followup.ownerActions.reassign') }}
          </Button>
        </div>
        <div
          v-if="canAssign && assignOpen"
          class="flex flex-wrap items-center gap-2 rounded border border-[var(--gs-border)] bg-[var(--gs-surface-2)] p-2"
          data-gs="assign-owner-panel"
        >
          <Select
            v-model:value="assignTargetId"
            class="min-w-[180px] flex-1"
            size="small"
            :loading="membersLoading"
            :options="memberOptions"
            :placeholder="$t('followup.ownerActions.selectMember')"
            :aria-label="$t('followup.ownerActions.selectMember')"
            show-search
            option-filter-prop="label"
            data-gs="assign-owner-select"
          />
          <Button
            size="small"
            type="primary"
            :disabled="!assignTargetId"
            :loading="ownerBusy"
            data-gs="confirm-assign-engagement-owner"
            @click="submitAssign(assignTargetId ?? null)"
          >
            {{ $t('followup.ownerActions.confirmAssign') }}
          </Button>
          <Button
            v-if="selected.ownerMembershipId"
            size="small"
            :disabled="ownerBusy"
            data-gs="clear-engagement-owner"
            @click="submitAssign(null)"
          >
            {{ $t('followup.ownerActions.clearOwner') }}
          </Button>
          <Button size="small" :disabled="ownerBusy" @click="assignOpen = false">
            {{ $t('followup.ownerActions.cancel') }}
          </Button>
        </div>
        <Alert
          v-if="ownerError"
          :message="ownerError"
          type="error"
          role="alert"
          show-icon
          data-gs="owner-action-error"
        />
        <span>{{ $t('followup.expiry', { date: formatDateTime(selected.validUntil) || '—', revision: selected.contactRevision ?? $t('followup.original') }) }}</span>
        <span v-if="handoff.liveValidUntil && handoff.liveValidUntil !== selected.validUntil">
          {{ $t('followup.liveExpiry', { date: formatDateTime(handoff.liveValidUntil) }) }}
        </span>
        <span v-if="selected.planStatus === 'pending_upstream'">
          {{ $t(selected.missingReason === 'upstream_contract_unavailable' ? 'followup.pendingPlan' : 'followup.noPlan') }}
        </span>
        <span v-else-if="!selected.planStatus">{{ $t('followup.noPlan') }}</span>
        <span v-else>{{ $t('followup.plan.' + selected.planStatus) }}</span>
        <div v-if="!pickRecipient && !GROWTH_PAGE_HIDDEN && selected.recentDrafts?.length" class="flex flex-wrap gap-2">
          <Button
            v-for="draft in selected.recentDrafts" :key="draft.id" size="small" data-gs="linked-draft"
            @click="router.push({ path: '/outreach', query: { tab: 'batches', batch: draft.batchId } })"
          >
            {{ $t('followup.openDraft', { id: draft.id.slice(0, 8) }) }}
          </Button>
        </div>
      </div>
      <span v-else-if="requested" class="text-[var(--gs-fg-muted)]">
        {{ $t('followup.requested', { id: requested.slice(0, 8) }) }}
      </span>
      <Alert v-if="issue" :message="issueMessage" type="warning" role="status" show-icon data-gs="delivery-reason" />
      <template v-if="!issue && handoff?.source && recipients.length">
        <Checkbox
          v-if="pickRecipient && needsConfirmation" :checked="confirmed" :disabled="locked"
          data-gs="confirm-products" @change="confirmed = $event.target.checked === true; choose(recipientIndex)"
        >
          {{ $t('followup.confirmProducts', { version: handoff.source.productIcpVersion, products: handoff.products.join(' · ') }) }}
        </Checkbox>
        <label v-if="pickRecipient" class="text-sm font-medium">{{ $t('gainos.outreach.recipient') }}</label>
        <Alert
          v-if="pickRecipient && preferredRecipientMismatch"
          :message="$t('gainos.outreach.queuePreferredRecipientMismatch')"
          data-gs="preferred-recipient-mismatch"
          role="status"
          show-icon
          type="warning"
        />
        <Select
          v-if="pickRecipient" :value="recipientIndex" :options="recipients" :placeholder="$t('followup.recipient')"
          :aria-label="$t('followup.recipient')" :disabled="locked || Boolean(fixedDraft?.followupTouch)"
          show-search option-filter-prop="label" data-gs="choose-recipient" @change="value => choose(Number(value))"
        />
        <div v-else class="flex flex-wrap items-center gap-2">
          <GsTag tone="success">{{ $t('followup.ready', { count: recipients.length }) }}</GsTag>
          <Button v-if="!GROWTH_PAGE_HIDDEN" data-gs="open-delivery-draft" @click="router.push(outreachRoute(leadId, requested))">
            {{ $t('gainos.leads.goOutreach') }}
          </Button>
        </div>
      </template>
      <span v-for="note in handoff?.checks.filter(note => note !== issue)" :key="note" class="text-[var(--gs-fg-muted)]">
        {{ $t('followup.' + note) }}
      </span>
      <RouterLink
        v-if="pickRecipient && (issue === 'noEmail' || issue === 'changedRecipient' || handoff?.checks.includes('verifyEmail'))"
        :to="{ path: '/leads/' + leadId, query: { tab: 'people' } }" target="_blank" rel="noopener"
        class="text-sm" data-gs="review-recipients"
      >{{ $t('followup.review') }}</RouterLink>
      <Button
        v-if="!pickRecipient && (issue || handoff?.checks.length)" size="small" data-gs="review-handoff-contacts"
        @click="router.push({ path: '/leads/' + leadId, query: { tab: 'people' } })"
      >
        {{ $t('followup.review') }}
      </Button>
    </template>
  </section>
</template>
