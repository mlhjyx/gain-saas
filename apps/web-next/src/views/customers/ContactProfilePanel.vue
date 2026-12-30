<script setup lang="ts">
import { BadgeCheck, ExternalLink, UserRound } from '@lucide/vue';
import { computed, ref, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import type { ContactEvidence } from '@/api/domains/customers';
import ContactAvatar from '@/components/customers/ContactAvatar.vue';
import { UiButton, UiDialog } from '@/components/ui';
import { useSessionStore } from '@/stores/session';
import {
  humanizeAffiliation, humanizeBuyingRole, humanizeDepartment, humanizeSeniority, humanizeSourceType,
} from '@/utils/humanize-labels';
import { safeExternalHref } from '@/utils/url';
import ContactValue from './ContactValue.vue';
import { useContactChannel } from './contact-channel';
import {
  confidencePercent, optionalText, pointDisplay, profileAvatar, profileDate, useCustomerLabels, type ProfileContact,
} from './customer-presentation';

const props = defineProps<{
  contact: ProfileContact;
  companyId: string;
  mayReadContacts: boolean;
  canCompose?: boolean;
  evidence?: ContactEvidence[];
  verifyingPointId: string | null;
}>();
const emit = defineEmits<{ verify: [pointId: string]; compose: [recipient: string, pointId: string] }>();
const { t, locale } = useI18n();
const session = useSessionStore();
const { formatEvidenceFieldLabel } = useCustomerLabels();
const channel = useContactChannel();
const role = computed(() => humanizeBuyingRole(optionalText(props.contact.buyingRole), locale.value));
const position = computed(() => [
  humanizeSeniority(props.contact.seniority, locale.value),
  humanizeDepartment(props.contact.department, locale.value),
].filter(Boolean).join(' · '));
const primarySource = computed(() => safeExternalHref(props.contact.primarySourceUrl));
const facts = computed(() => {
  const contact = props.contact;
  const confidence = confidencePercent(contact.identityConfidence);
  const lastSeen = profileDate(contact.lastSeenAt);
  const titleSeen = profileDate(contact.titleLastSeenAt);
  return [
    contact.affiliationStatus === 'FORMER_SUSPECTED' ? t('workbench.customers.suspectedFormer')
      : humanizeAffiliation(optionalText(contact.affiliationStatus), locale.value),
    confidence && t('workbench.detail.confidence', { value: confidence }),
    lastSeen && t('workbench.detail.lastSeen', { date: lastSeen }),
    titleSeen && titleSeen !== lastSeen ? t('workbench.detail.titleSeen', { date: titleSeen }) : '',
  ].filter(Boolean);
});
const channels = computed(() => (props.contact.contactPoints ?? []).map(point => ({
  ...point,
  ...pointDisplay(props.contact, point, locale.value),
  channel: channel(point.type).label,
  source: humanizeSourceType(optionalText(point.sourceType), locale.value),
  href: safeExternalHref(point.sourceUrl),
  profileHref: safeExternalHref(point.value),
  verified: profileDate(point.verifiedAt),
  score: confidencePercent(point.confidence),
})));
const selectedPointId = ref('');
const selectedPoint = computed(() => session.isAdmin && props.mayReadContacts
  ? channels.value.find(point => point.id === selectedPointId.value && point.canVerify) : undefined);
const verifyOpen = computed({
  get: () => !!selectedPoint.value,
  set: (open: boolean) => { if (!open) selectedPointId.value = ''; },
});
watch([() => props.contact.id, () => selectedPoint.value?.value], ([contactId, value], [oldId, oldValue]) => {
  if (contactId !== oldId || (oldValue && value !== oldValue)) selectedPointId.value = '';
}, { flush: 'sync' });
function confirmVerification() {
  const point = selectedPoint.value;
  selectedPointId.value = '';
  if (point && props.verifyingPointId === null) emit('verify', point.id);
}
const sources = computed(() => (props.evidence ?? [])
  .filter(ev => ev.entityId === props.contact.id)
  .map(ev => {
    const href = safeExternalHref(ev.sourceUrl);
    return {
      id: ev.id, label: formatEvidenceFieldLabel(ev.field), href,
      origin: href ? new URL(href).hostname : humanizeSourceType(optionalText(ev.providerKey), locale.value),
      date: profileDate(ev.fetchedAt),
    };
  }));
</script>

<template>
  <article v-if="mayReadContacts" class="@container space-y-3 text-xs text-ink-secondary [overflow-wrap:anywhere]">
    <header class="flex items-start gap-3">
      <div v-if="!contact.nameDerivedPendingReview && optionalText(contact.fullName)" class="flex shrink-0 flex-col items-center gap-1">
        <ContactAvatar :key="contact.id" :company-id="companyId" size="lg" :person="profileAvatar(contact)" :fallback="contact.fullName" reportable />
      </div>
      <span v-else class="grid size-12 shrink-0 place-content-center rounded-full bg-surface-subtle text-ink-muted">
        <UserRound class="size-6" />
      </span>
      <div class="min-w-0 space-y-1">
        <div class="flex flex-wrap items-center gap-1.5">
          <h3 class="font-display text-lg font-semibold text-ink-primary">{{ contact.fullName || t('workbench.detail.nameDerivedPending') }}</h3>
          <span v-if="contact.nameDerivedPendingReview" class="gs-inference-tag">{{ t('workbench.detail.nameDerivedPending') }}</span>
          <span v-if="role" class="gs-triad-mint">{{ role }}</span>
        </div>
        <p v-if="contact.title" class="text-sm text-ink-primary">{{ contact.title }}</p>
        <p v-if="position">{{ position }}</p>
      </div>
    </header>
    <div v-if="facts.length || primarySource" class="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-lg bg-shell px-3 py-2.5">
      <span v-for="fact in facts" :key="fact">{{ fact }}</span>
      <a v-if="primarySource" :href="primarySource" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 font-medium text-pine-ink hover:underline">
        {{ t('workbench.detail.publicSource') }} <ExternalLink class="size-3" />
      </a>
    </div>
    <div class="grid gap-5" :class="sources.length > 0 && '@[40rem]:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)] @[40rem]:gap-7'">
      <section class="min-w-0">
        <h4 class="text-sm font-semibold text-ink-primary">{{ t('workbench.detail.contactMethods') }}</h4>
        <p v-if="!channels.length" class="mt-2 text-ink-muted">{{ t('workbench.detail.noMethods') }}</p>
        <ul v-else class="divide-y divide-border-subtle">
          <li v-for="point in channels" :key="point.id" class="space-y-1.5 py-2">
            <div class="flex flex-wrap items-center gap-2">
              <span class="font-medium">{{ point.channel }}</span>
              <span v-if="point.alsoCompanyHotline">{{ t('workbench.detail.hotlineTag') }}</span>
              <span class="inline-flex items-center gap-1.5" :class="{ 'text-cinnabar-ink': !point.canCopy }">
                <span class="gs-dot" :class="point.dot" />
                {{ point.pendingReview ? t('workbench.customers.manualReview') :
                  point.status === 'VALID' ? t('workbench.customers.methodVerified') : point.label }}
                <span v-if="point.viewOnly">· {{ t('workbench.customers.profileOnly') }}</span>
              </span>
              <UiButton
                v-if="canCompose && point.canCompose && point.id"
                variant="outline"
                size="xs"
                class="ml-auto"
                @click="emit('compose', point.copyValue, point.id)"
              >
                {{ t('common.composeEmail') }}
              </UiButton>
              <UiButton
                v-if="session.isAdmin && point.canVerify"
                variant="outline"
                size="xs"
                class="ml-auto"
                :disabled="verifyingPointId !== null"
                data-gs="drawer-verify-point"
                @click="selectedPointId = point.id"
              >
                <BadgeCheck class="size-3" />
                {{ verifyingPointId === point.id ? t('workbench.compliance.rechecking') : t('workbench.detail.verifyPointBtn') }}
              </UiButton>
            </div>
            <ContactValue v-if="point.canCopy" :channel="point.type" :value="point.copyValue" :can-copy="mayReadContacts" />
            <span v-else-if="point.viewOnly" class="break-all">{{ point.value }}</span>
            <a v-if="(point.canCopy || point.viewOnly) && point.profileHref" :href="point.profileHref"
              target="_blank" rel="noopener noreferrer" class="flex w-fit items-center gap-1 font-medium text-brand-primary hover:underline">
              {{ t('workbench.customers.openPublicProfile') }} <ExternalLink class="size-3.5" />
            </a>
            <div v-if="point.source || point.href || point.verified || point.score" class="flex flex-wrap items-center gap-2 text-[11px]">
              <a v-if="point.href" :href="point.href" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 rounded-md bg-pine-bg px-2 py-1 text-pine-ink hover:underline">
                {{ point.source || t('workbench.detail.publicSource') }} <ExternalLink class="size-3" />
              </a>
              <span v-else-if="point.source" class="rounded-md bg-shell px-2 py-1">{{ point.source }}</span>
              <span v-if="point.verified">{{ t('workbench.detail.verifiedOn', { date: point.verified }) }}</span>
              <span v-if="point.score">{{ t('workbench.detail.confidence', { value: point.score }) }}</span>
            </div>
          </li>
        </ul>
      </section>
      <section v-if="sources.length" class="min-w-0 space-y-2">
        <h4 class="text-sm font-semibold text-ink-primary">{{ t('workbench.detail.contactSources') }}</h4>
        <ul class="space-y-2">
          <li v-for="(source, index) in sources" :key="source.id ?? index" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-subtle p-3">
            <div class="min-w-0 space-y-1">
              <p class="font-medium text-ink-primary">{{ source.label }}</p>
              <a v-if="source.href" :href="source.href" target="_blank" rel="noopener noreferrer" class="inline-flex items-center gap-1 text-pine-ink hover:underline">
                {{ source.origin }} <ExternalLink class="size-3 shrink-0" />
              </a>
              <p v-else>{{ source.origin || t('workbench.detail.sourceUnknown') }}</p>
            </div>
            <time v-if="source.date" class="gs-tabular text-ink-muted">{{ source.date }}</time>
          </li>
        </ul>
      </section>
    </div>
    <UiDialog v-model:open="verifyOpen" :title="t('workbench.detail.verifyPointBtn')" :description="contact.fullName">
      <p class="break-all font-medium">{{ selectedPoint?.value }}</p>
      <p class="mt-2 text-sm text-ink-secondary">{{ t('workbench.customers.verifyHelp') }}</p>
      <template #footer>
        <UiButton variant="ghost" @click="verifyOpen = false">{{ t('workbench.customers.cancel') }}</UiButton>
        <UiButton variant="primary" :disabled="!selectedPoint || verifyingPointId !== null" @click="confirmVerification">
          {{ t('workbench.detail.verifyPointBtn') }}
        </UiButton>
      </template>
    </UiDialog>
  </article>
</template>
