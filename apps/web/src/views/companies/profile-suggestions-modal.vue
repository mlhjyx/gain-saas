<script lang="ts" setup>
import { onMounted, ref } from 'vue';
import { Button, Modal, Skeleton, Space } from 'ant-design-vue';

import { type CompanyProfileSuggestion, type OnboardingSuggestionView, failureText, gainosApi } from '#/api/gainos';
import ErrorNotice from '#/components/error-notice.vue';
import GsEmpty from '#/components/gainos/ui/gs-empty.vue';
import { $t } from '#/locales';

const props = defineProps<{
  companyId: string;
  companyName: string;
  companyStatus?: string;
  companyVersion?: number;
  companyWebsite?: string | null;
}>();
const emit = defineEmits<{
  close: [];
  reviewed: [decision: 'approve' | 'reject', companyId: string, websiteAdded: boolean];
}>();

const suggestions = ref<CompanyProfileSuggestion[]>([]);
const workspaceSuggestions = ref<OnboardingSuggestionView[]>([]);
const loading = ref(false);
const error = ref<ReturnType<typeof failureText> | null>(null);
const reviewing = ref<string | null>(null);
const staleSuggestions = ref(new Set<string>());
const staleWorkspaceSuggestions = ref(new Set<string>());
const actionNotice = ref<string | null>(null);

const fields = {
  name: 'gainos.companies.name',
  website: 'gainos.companies.website',
  industry: 'gainos.companies.industryLabel',
  industryCode: 'gainos.companies.profileIndustryCode',
  businessEmail: 'gainos.companies.businessEmailLabel',
  targetMarkets: 'gainos.companies.profileTargetMarkets',
  productDescription: 'gainos.companies.profileProductDescription',
} satisfies Record<keyof CompanyProfileSuggestion['patch'], string>;

function proposedValues(patch: CompanyProfileSuggestion['patch']) {
  return Object.entries(fields).flatMap(([key, label]) => {
    const value = patch[key as keyof typeof fields];
    if (value === undefined || (key === 'industryCode' && patch.industry)) return [];
    return [{ key, label, value: Array.isArray(value) ? value.join(', ') || $t('gainos.companies.profileCleared') : value }];
  });
}

function isStale(suggestion: CompanyProfileSuggestion): boolean {
  return staleSuggestions.value.has(suggestion.id)
    || (props.companyStatus !== undefined && props.companyStatus !== 'DRAFT')
    || (props.companyVersion !== undefined && props.companyVersion !== suggestion.baseVersion);
}

function isWorkspaceSuggestionStale(item: OnboardingSuggestionView): boolean {
  if (staleWorkspaceSuggestions.value.has(item.id)) return true;
  if (item.companyId && item.baseVersion != null && props.companyVersion !== undefined) {
    return props.companyVersion !== item.baseVersion;
  }
  return false;
}

async function load(): Promise<void> {
  loading.value = true;
  error.value = null;
  try {
    const [engineRows, saasRows] = await Promise.all([
      gainosApi.companyProfileSuggestions(props.companyId).catch(() => []),
      gainosApi.onboardingSuggestions({ status: 'PENDING' }).catch(() => []),
    ]);
    suggestions.value = Array.isArray(engineRows) ? engineRows : [];
    workspaceSuggestions.value = (Array.isArray(saasRows) ? saasRows : []).filter(
      (row) => row.companyId === props.companyId || row.companyId === null,
    );
  } catch (cause) {
    error.value = failureText(cause);
  } finally {
    loading.value = false;
  }
}

async function reviewWorkspaceSuggestion(
  suggestion: OnboardingSuggestionView,
  decision: 'approve' | 'reject',
): Promise<void> {
  if (reviewing.value) return;
  reviewing.value = suggestion.id;
  error.value = null;
  actionNotice.value = null;
  try {
    const result = await gainosApi.reviewOnboardingSuggestion(suggestion.id, decision, {
      ...(decision === 'approve' && suggestion.companyId && props.companyVersion !== undefined
        ? { expectedVersion: props.companyVersion }
        : {}),
    });
    if (decision === 'approve' && result.appliedToEngine) {
      for (const row of workspaceSuggestions.value) {
        if (row.id !== suggestion.id && row.companyId === props.companyId) {
          staleWorkspaceSuggestions.value.add(row.id);
        }
      }
    }
    if (decision === 'approve' && result.requiresManualOnboarding) {
      actionNotice.value = $t('gainosOb.setup.suggestionApprovedManualOnboarding');
    } else if (decision === 'approve' && result.unappliedFields?.length) {
      actionNotice.value = $t('gainos.companies.profileSuggestionPartialApplied', {
        fields: result.unappliedFields.join(', '),
      });
    }
    emit(
      'reviewed',
      decision,
      props.companyId,
      decision === 'approve' && Boolean(result.appliedToEngine) && !props.companyWebsite && Boolean(suggestion.payload.website),
    );
    await load();
  } catch (cause) {
    const failure = failureText(cause);
    error.value = failure;
    if (failure.code === 'PROFILE_SUGGESTION_STALE') {
      staleWorkspaceSuggestions.value.add(suggestion.id);
    }
  } finally {
    reviewing.value = null;
  }
}

async function review(suggestion: CompanyProfileSuggestion, decision: 'approve' | 'reject'): Promise<void> {
  if (reviewing.value) return;
  reviewing.value = suggestion.id;
  error.value = null;
  const { companyId, companyWebsite } = props;
  try {
    const reviewed = await gainosApi.reviewCompanyProfileSuggestion(companyId, suggestion.id, decision);
    if (decision === 'approve') {
      for (const row of suggestions.value) staleSuggestions.value.add(row.id);
    }
    emit('reviewed', decision, companyId, decision === 'approve' && !companyWebsite && Boolean(reviewed.patch.website));
    await load();
  } catch (cause) {
    const failure = failureText(cause);
    error.value = failure;
    if (failure.code === 'PROFILE_SUGGESTION_STALE' || failure.code === 'COMPANY_NOT_EDITABLE') {
      staleSuggestions.value.add(suggestion.id);
    }
  } finally {
    reviewing.value = null;
  }
}
onMounted(() => void load());
</script>

<template>
  <Modal
    :open="true"
    :title="$t('gainos.companies.reviewProfileSuggestions')"
    :footer="null"
    :width="640"
    data-gs="profile-suggestions-dialog"
    @cancel="emit('close')"
  >
    <div class="grid gap-3">
      <p v-if="companyName" class="font-medium">{{ companyName }}</p>
      <p v-if="actionNotice" class="m-0 rounded border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-3 py-2 text-xs text-[var(--gs-fg)]" data-gs="profile-suggestion-notice">
        {{ actionNotice }}
      </p>
      <ErrorNotice v-if="error" :title="error.title" :why="error.why" :next="error.next" :code="error.code" />
      <Skeleton v-if="loading" active :paragraph="{ rows: 3 }" />
      <GsEmpty v-else-if="!suggestions.length && !workspaceSuggestions.length && !error" :title="$t('gainos.companies.profileSuggestionsEmpty')" simple />
      <Button v-else-if="!suggestions.length && !workspaceSuggestions.length" class="justify-self-start" @click="load">
        {{ $t('gainos.common.retry') }}
      </Button>
      <ul v-else class="m-0 grid max-h-[55vh] list-none gap-4 overflow-y-auto p-0">
        <li v-for="suggestion in suggestions" :key="suggestion.id" class="grid gap-2 border-b pb-3">
          <dl class="m-0 grid gap-2">
            <div v-for="field in proposedValues(suggestion.patch)" :key="field.key" class="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2">
              <dt class="text-muted-foreground">{{ $t(field.label) }}</dt>
              <dd class="m-0 break-words">{{ field.value }}</dd>
            </div>
          </dl>
          <p v-if="isStale(suggestion)" class="text-muted-foreground">{{ $t('gainos.companies.profileSuggestionStale') }}</p>
          <Space class="justify-self-end">
            <Button :disabled="Boolean(reviewing)" @click="review(suggestion, 'reject')">
              {{ $t('gainos.companies.profileSuggestionReject') }}
            </Button>
            <Button type="primary" :disabled="Boolean(reviewing) || isStale(suggestion)" @click="review(suggestion, 'approve')">
              {{ $t('gainos.companies.profileSuggestionApprove') }}
            </Button>
          </Space>
        </li>
        <li
          v-for="item in workspaceSuggestions"
          :key="`ws-${item.id}`"
          class="grid gap-2 border-b pb-3"
          data-gs="workspace-profile-suggestion-row"
        >
          <dl class="m-0 grid gap-2">
            <div v-for="field in proposedValues(item.payload)" :key="field.key" class="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2">
              <dt class="text-muted-foreground">{{ $t(field.label) }}</dt>
              <dd class="m-0 break-words">{{ field.value }}</dd>
            </div>
            <div v-if="item.payload.products?.length" class="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2">
              <dt class="text-muted-foreground">{{ $t('gainosOb.setup.memberSuggestProducts') }}</dt>
              <dd class="m-0 break-words">{{ item.payload.products.join(' / ') }}</dd>
            </div>
            <div v-if="item.note" class="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2">
              <dt class="text-muted-foreground">{{ $t('gainosOb.setup.memberSuggestNote') }}</dt>
              <dd class="m-0 break-words">{{ item.note }}</dd>
            </div>
          </dl>
          <p v-if="isWorkspaceSuggestionStale(item)" class="text-xs text-muted-foreground" data-gs="workspace-suggestion-stale">
            {{ $t('gainos.companies.profileSuggestionStale') }}
          </p>
          <p v-else-if="item.kind === 'onboarding' && !item.companyId" class="text-xs text-muted-foreground">
            {{ $t('gainosOb.setup.suggestionManualOnboardingHint') }}
          </p>
          <Space class="justify-self-end">
            <Button :disabled="Boolean(reviewing)" @click="reviewWorkspaceSuggestion(item, 'reject')">
              {{ $t('gainos.companies.profileSuggestionReject') }}
            </Button>
            <Button
              type="primary"
              :disabled="Boolean(reviewing) || isWorkspaceSuggestionStale(item)"
              data-gs="workspace-suggestion-approve-btn"
              @click="reviewWorkspaceSuggestion(item, 'approve')"
            >
              {{ $t('gainos.companies.profileSuggestionApprove') }}
            </Button>
          </Space>
        </li>
      </ul>
    </div>
  </Modal>
</template>
