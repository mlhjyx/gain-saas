<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { ApiError } from '@/api/http';
import { createCampaignPlanDraft, getCampaignPlanJob, type CampaignPlanJob } from '@/api/domains/settings';
import { copyText } from '@/utils/clipboard';
import { formatDateTime } from '@/utils/format';
import { planReferenceStore, type PlanReference } from '@/domains/settings/plan-reference';
import { planDraftInput, type CampaignDetail, type PlanDraftInput } from '@/domains/settings/campaign';
import { toast, UiButton, UiDialog, UiInput } from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import { useWriteIntent } from '@/composables/useWriteIntent';
import { isUnknownOutcomeError } from '@/utils/id';
import { formatError } from '@/utils/api-error';

const props = defineProps<{
  campaign: CampaignDetail;
  profiles: { id: string; name: string }[];
  job?: CampaignPlanJob | null;
  ready: boolean;
  pinned: boolean;
}>();
const emit = defineEmits<{ follow: [campaignId: string, jobId?: string] }>();
const { t } = useI18n();
const session = useSessionStore();
const generation = session.sessionGeneration;
const campaignId = props.campaign.id;
const write = useWriteIntent();
const open = ref(false);
const confirmed = ref(false);
const form = reactive({ objective: '', icpId: '', audienceSizeCap: '50', maxReplans: '0' });
const selectedProfile = computed(() => props.profiles.find(p => p.id === form.icpId));
const input = computed(() => {
  if (form.icpId && !selectedProfile.value) return null;
  const parsed = planDraftInput.safeParse({ ...form, icpId: form.icpId || undefined });
  return parsed.success ? parsed.data : null;
});
const active = (job?: CampaignPlanJob | null) => job?.state === 'PENDING' || job?.state === 'RUNNING';
const workspaceId = session.workspaceId;
const userId = session.snapshot?.userId;
const allowed = computed(() => session.isAdmin && session.sessionGeneration === generation &&
  !!workspaceId && !!userId && session.workspaceId === workspaceId && session.snapshot?.userId === userId &&
  props.campaign.id === campaignId);

// A different latest job is not proof of this request, even if the objective matches.
type Submission = PlanReference & { payload?: Readonly<PlanDraftInput>; profileName?: string };
type Attempt = { status: 'checking' } | { status: 'submitted' | 'unknown'; submission: Submission };
const attempts = session.sessionResource('settings-plan-attempts', () => reactive(new Map<string, Attempt>()));
const references = workspaceId && userId ? planReferenceStore(workspaceId, userId, campaignId) : null;
const stored = references?.read();
const storageUnavailable = ref(stored === undefined);
if (allowed.value && stored && !attempts.has(campaignId)) {
  attempts.set(campaignId, { status: 'unknown', submission: stored });
}
const attempt = computed(() => attempts.get(campaignId));
const unresolved = computed(() => attempt.value?.status === 'unknown' ? attempt.value.submission : null);
const checkResult = ref<'none' | 'same' | 'different' | 'failed'>();
const checkedId = ref('');
const busy = computed(() => !!attempt.value && attempt.value.status !== 'unknown');
const canStart = computed(() => allowed.value && props.ready && !storageUnavailable.value &&
  !attempt.value && !active(props.job));
const checking = ref(false);
let mounted = true;
onBeforeUnmount(() => { mounted = false; });
watch([input, () => selectedProfile.value?.name, () => props.campaign.name], () => { confirmed.value = false; });
watch([() => props.job?.id, () => props.pinned, allowed], () => { open.value = false; });

function edit() {
  if (!canStart.value) return;
  Object.assign(form, { objective: props.campaign.objective || '', icpId: '', audienceSizeCap: '50', maxReplans: '0' });
  confirmed.value = false;
  open.value = true;
}

async function copyReference() {
  const ref = unresolved.value;
  if (!ref || !allowed.value) return;
  const ok = await copyText([campaignId, ref.operationId, ref.startedAt].join(' · '));
  if (mounted && allowed.value) {
    if (ok) toast.success(t('settings.common.copied'));
    else toast.warning(t('settings.common.copyFailed'));
  }
}

async function checkLatest() {
  if (!allowed.value || checking.value || busy.value) return;
  checking.value = true;
  checkResult.value = undefined;
  checkedId.value = '';
  try {
    const latest = await getCampaignPlanJob(campaignId);
    if (!mounted || !allowed.value) return;
    if (unresolved.value) {
      checkedId.value = latest?.id ?? '';
      checkResult.value = !latest ? 'none' : latest.id === unresolved.value.previousId ? 'same' : 'different';
      // Keep a pinned detail on screen if the latest lookup found nothing.
      if (!latest) return;
    }
    emit('follow', campaignId, latest?.id);
  } catch {
    if (mounted && allowed.value) {
      if (unresolved.value) checkResult.value = 'failed';
      else toast.error(t('settings.common.loadFailed'));
    }
  } finally {
    checking.value = false;
  }
}

async function submit() {
  const payload = input.value;
  if (!canStart.value || !open.value || !confirmed.value || !payload || checking.value || !references) return;
  const previousId = props.job?.id ?? null;
  const profileName = selectedProfile.value?.name;
  attempts.set(campaignId, { status: 'checking' });
  let submission: Submission | undefined;
  try {
    const latest = await getCampaignPlanJob(campaignId);
    if (!mounted || !allowed.value || !props.ready || !open.value || !confirmed.value || input.value !== payload) return;
    if (active(latest) || (latest?.id ?? null) !== previousId) {
      open.value = false;
      toast.warning(t('settings.strategies.campaigns.verifyLatest'));
      emit('follow', campaignId, latest?.id);
      return;
    }
    const receipt = await write(`campaign:plan:${campaignId}:${previousId ?? 'first'}`, payload,
      (body, key, startedAt) => {
        const snapshot = { operationId: key, startedAt, previousId, payload: Object.freeze(body), profileName };
        try {
          references.remember(snapshot);
        } catch {
          storageUnavailable.value = true;
          throw new Error(t('settings.strategies.campaigns.noReferenceStorage'));
        }
        submission = snapshot;
        attempts.set(campaignId, { status: 'submitted', submission });
        return createCampaignPlanDraft(campaignId, body, key);
      });
    if (!mounted || !allowed.value) return;
    open.value = false;
    emit('follow', campaignId, receipt.id);
  } catch (err) {
    const conflict = err instanceof ApiError && err.code === 'CAMPAIGN_PLAN_JOB_ACTIVE';
    const disabled = err instanceof ApiError && ['CAMPAIGN_PLAN_JOB_DISABLED', 'CAMPAIGN_PLAN_ENGINE_NOT_CONFIGURED'].includes(err.code);
    const uncertain = !disabled && isUnknownOutcomeError(err);
    if (submission && uncertain) attempts.set(campaignId, { status: 'unknown', submission });
    if (!mounted || !allowed.value) return;
    confirmed.value = false;
    if ((submission && uncertain) || conflict) {
      open.value = false;
      toast.warning(t(uncertain ? 'settings.strategies.campaigns.unknownResult' : 'settings.strategies.campaigns.verifyLatest'));
      emit('follow', campaignId);
    } else {
      toast.error(formatError(err, t('settings.common.loadFailed')));
    }
  } finally {
    if (attempts.get(campaignId)?.status !== 'unknown') {
      if (submission) references.settle(submission.operationId);
      attempts.delete(campaignId);
    }
  }
}
</script>

<template>
  <div v-if="allowed" class="flex flex-wrap items-center gap-2">
    <UiButton size="sm" data-gs="campaign-auto-plan" :disabled="!canStart || checking" :loading="busy" @click="edit">
      {{ t('settings.strategies.campaigns.planAutomatically') }}
    </UiButton>
    <UiButton v-if="pinned || attempt?.status === 'unknown'" size="sm" variant="outline"
      :loading="checking" :disabled="busy" @click="checkLatest">
      {{ t('settings.strategies.campaigns.checkLatest') }}
    </UiButton>
    <section v-if="unresolved" class="w-full space-y-2 rounded-md bg-brass-bg p-3 text-xs text-brass-ink">
      <p role="alert" class="font-medium">{{ t('settings.strategies.campaigns.unknownResult') }}</p>
      <p>{{ t('settings.strategies.campaigns.noSafeReplay') }}</p>
      <div class="flex flex-wrap items-center gap-2">
        <span>{{ t('settings.strategies.campaigns.operationId') }}</span>
        <code class="select-all break-all">{{ unresolved.operationId }}</code>
        <UiButton size="xs" variant="outline" @click="copyReference">{{ t('settings.strategies.campaigns.copyReference') }}</UiButton>
      </div>
      <p class="break-all">{{ campaignId }} · {{ formatDateTime(unresolved.startedAt, '—', 'local') }}</p>
      <template v-if="unresolved.payload">
        <p class="break-words">{{ t('settings.strategies.campaigns.revisionSummaryLabel') }} · {{ unresolved.payload.objective }}</p>
        <p class="break-words">
          {{ unresolved.profileName || unresolved.payload.icpId || t('settings.strategies.campaigns.noProfileSelected') }}
          · {{ t('settings.strategies.campaigns.scope', { count: unresolved.payload.audienceSizeCap, replans: unresolved.payload.maxReplans }) }}
        </p>
      </template>
      <p v-if="checkResult" role="status" class="break-words">
        {{ t(`settings.strategies.campaigns.lookup.${checkResult}`) }}
        <code v-if="checkedId" class="select-all break-all">{{ checkedId }}</code>
      </p>
    </section>
    <p v-else-if="storageUnavailable" role="alert" class="text-xs text-brass-ink">
      {{ t('settings.strategies.campaigns.noReferenceStorage') }}
    </p>
    <p v-else-if="active(job)" class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.inProgress') }}</p>
    <UiDialog v-model:open="open" :title="t('settings.strategies.campaigns.planAutomatically')" :description="campaign.name">
      <form id="campaign-plan-draft" @submit.prevent="submit">
        <fieldset :disabled="busy" class="space-y-3">
          <label class="block">{{ t('settings.strategies.campaigns.revisionSummaryLabel') }}
            <UiInput v-model="form.objective" required maxlength="500" />
          </label>
          <label class="block">{{ t('settings.strategies.campaigns.profile') }}
            <select v-model="form.icpId" class="block h-10 w-full rounded-sm border border-border-control bg-surface px-2">
              <option value="">{{ t('settings.strategies.campaigns.noProfileSelected') }}</option>
              <option v-for="profile in profiles" :key="profile.id" :value="profile.id">{{ profile.name }}</option>
            </select>
          </label>
          <label class="block">{{ t('settings.strategies.campaigns.sizeCap') }}
            <UiInput v-model="form.audienceSizeCap" type="number" min="1" max="1000" step="1" required />
          </label>
          <label class="block">{{ t('settings.strategies.campaigns.maxReplans') }}
            <select v-model="form.maxReplans" class="block h-10 w-full rounded-sm border border-border-control bg-surface px-2">
              <option v-for="n in ['0', '1', '2']" :key="n" :value="n">{{ n }}</option>
            </select>
          </label>
          <p class="text-xs text-ink-secondary">{{ t('settings.strategies.campaigns.planImpact') }}</p>
          <label class="flex items-start gap-2 text-sm">
            <input v-model="confirmed" type="checkbox" required class="mt-1" />
            {{ t('settings.strategies.campaigns.planCost') }}
          </label>
        </fieldset>
      </form>
      <template #footer>
        <UiButton variant="outline" size="sm" @click="open = false">{{ t('settings.common.cancel') }}</UiButton>
        <UiButton type="submit" form="campaign-plan-draft" size="sm" :loading="busy"
          :disabled="!canStart || !input || !confirmed">
          {{ t('settings.strategies.campaigns.startPlan') }}
        </UiButton>
      </template>
    </UiDialog>
  </div>
</template>
