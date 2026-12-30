<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { useQuery } from '@tanstack/vue-query';
import {
  ArrowUpRight, CalendarDays, ChevronLeft, ChevronRight, ClipboardCheck, FileText,
  Mail, MessageCircle, Package, PenLine, RefreshCw, X,
} from '@lucide/vue';
import {
  listPurchaseQuotes, readPurchaseSourceMessage,
  type PurchaseProjectView, type PurchaseQuoteVersionView, type PurchaseSourceView,
} from '@/api/domains/purchases';
import { queryKeys } from '@/api/query-keys';
import { companyAvatarProps, EntityAvatar } from '@/assets/brand';
import { CompanyDualBadge } from '@/components/visual';
import { UiButton } from '@/components/ui';
import { formatDateTime } from '@/utils/format';
import { buyerCountry } from './buyer-country';
import PurchaseContact from './PurchaseContact.vue';
import { dispatchLabelKey, latestDispatch, quoteMoney, verifiedMessage } from './quote-presentation';

const props = defineProps<{
  project: PurchaseProjectView;
  owner: string;
  siblings: PurchaseProjectView[];
  leads: { id: string; name: string }[];
  sources: PurchaseSourceView[];
  preferredSource: PurchaseSourceView | null;
  sourceSummary: (source: PurchaseSourceView) => string;
  sourceBusy: boolean;
  editing: boolean;
  canWrite: boolean;
  admin: boolean;
  sourceUnavailable: boolean;
  wonAmount: string;
}>();
const emit = defineEmits<{
  choose: [project: PurchaseProjectView];
  source: [source: PurchaseSourceView];
  customer: [leadId: string];
  quotes: [version?: string];
  actions: [tab: 'progress' | 'edit' | 'timeline'];
  close: [];
}>();
const { t, te, locale } = useI18n();
const title = ref<HTMLElement | null>(null);
onMounted(() => {
  const el = title.value;
  if (!el) return;
  el.focus({ preventScroll: true });
  // When the inspector replaces the narrow list, keep the Back control in reach.
  if (el.getBoundingClientRect().top < 0) el.parentElement?.scrollIntoView({ block: 'start' });
});
const sameCustomer = computed(() => props.leads.length === 1 ? props.leads[0] : null);
const source = computed(() => props.sourceUnavailable ? null :
  props.preferredSource ?? (props.sources.length === 1 ? props.sources[0] : null));
const chat = computed(() => {
  const row = source.value;
  return row?.origin === 'chat' && row.kind === 'whatsapp' && !!row.threadId ? row : null;
});
const email = computed(() => source.value?.origin === 'mail' && source.value.kind === 'email' && !!source.value.threadId);
const sourceQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.sourceMessage(chat.value?.id ?? 'none')),
  queryFn: ({ queryKey }) => readPurchaseSourceMessage(queryKey[2]),
  enabled: computed(() => !!chat.value),
  retry: false,
  staleTime: 0,
});
const originalText = computed(() => {
  const result = sourceQuery.data.value;
  if (!chat.value || !result || sourceQuery.isFetching.value || !sourceQuery.isSuccess.value) return '';
  const message = verifiedMessage(chat.value, result);
  if (!message || message.contentStatus === 'unavailable') return '';
  return typeof message.content === 'string' ? message.content.trim() : '';
});
const quoteQuery = useQuery({
  queryKey: computed(() => queryKeys.purchases.quotes(props.project.id)),
  queryFn: ({ queryKey }) => listPurchaseQuotes({ projectId: queryKey[2], includeFileDrafts: true }),
  retry: false,
  staleTime: 0,
});
const versions = computed(() => {
  if (!quoteQuery.isSuccess.value || quoteQuery.isFetching.value) return [];
  return (quoteQuery.data.value?.quotes ?? []).filter(q =>
    q.projectId === props.project.id && q.buyerId === props.project.buyerId &&
    q.sellerCompanyId === props.project.sellerCompanyId);
});
const latest = computed(() => versions.value[0]);
const needsBuyerFirst = computed(() => props.canWrite && !props.project.buyerId &&
  quoteQuery.isSuccess.value && !quoteQuery.isFetching.value && quoteQuery.data.value?.quotes.length === 0);
const lastSubmitted = computed(() => versions.value.find(q =>
  q.quoteId === latest.value?.quoteId && q.conversationId === latest.value?.conversationId &&
  q.recipientBindingHash === latest.value?.recipientBindingHash &&
  q.dispatches.some(d => d.state === 'device_submitted' || d.state === 'external_recorded')));
const featured = computed(() => lastSubmitted.value ?? latest.value);
const differentVersion = computed(() => latest.value && latest.value.id !== featured.value?.id ? latest.value : null);
const pricing = computed(() => {
  const quote = latest.value;
  return quote?.status === 'pending_approval' && quote.specialDiscount && !quote.expired;
});
function status(quote: PurchaseQuoteVersionView) {
  const key = `purchases.quotes.status.${quote.status}`;
  return te(key) ? t(key) : t('purchases.errors.unknownStatus');
}
function delivery(quote: PurchaseQuoteVersionView) {
  const key = dispatchLabelKey(quote);
  return te(key) ? t(key) : t('purchases.quotes.dispatchStates.unknown');
}
</script>

<template>
  <aside class="inquiry-overview gs-split-inspector text-ink-primary" data-gs="inquiry-inspector"
    :aria-label="t('purchases.desk.details')" @keydown.esc.stop="!editing && emit('close')">
    <header class="flex min-h-14 flex-wrap items-center justify-between gap-2 border-b border-border-subtle">
      <button class="overview-back flex cursor-pointer items-center text-[13px] text-ink-secondary" type="button" @click="emit('close')">
        <ChevronLeft :size="16" aria-hidden="true" />{{ t('purchases.desk.backList') }}
      </button>
      <h2 ref="title" tabindex="-1" class="min-w-16 flex-1 text-[13px] font-medium outline-none">{{ t('purchases.desk.details') }}</h2>
      <slot name="origin" />
      <UiButton variant="ghost" size="xs" class="overview-close size-8 px-0" :aria-label="t('common.close')" @click="emit('close')">
        <X :size="16" aria-hidden="true" />
      </UiButton>
    </header>
    <section class="space-y-4 py-5">
      <div class="flex items-center gap-3">
        <CompanyDualBadge :stable-id="project.id" :name="project.buyerName || t('purchases.board.unconfirmedBuyer')" />
        <div class="min-w-0 space-y-1">
          <h3 class="text-lg leading-snug font-semibold tracking-tight">{{ project.title }}</h3>
          <div class="flex flex-wrap items-center gap-2 text-xs">
            <span class="inline-flex items-center gap-1.5" :class="{
              'text-pine-ink': ['quoted', 'won'].includes(project.state),
              'text-brass-ink': ['pending','review'].includes(project.state),
              'text-maritime-ink': project.state === 'accepted',
            }">
              <span class="size-1.5 rounded-full bg-current" aria-hidden="true" />
              {{ te(`purchases.states.${project.state}`) ? t(`purchases.states.${project.state}`) : t('purchases.errors.unknownStatus') }}
            </span>
            <span v-if="project.needsHandover" class="text-brass-ink">{{ t('purchases.board.needsHandoverTag') }}</span>
            <span v-if="wonAmount">{{ wonAmount }}</span>
          </div>
        </div>
      </div>
      <p v-if="project.products.length && project.products.join(' · ') !== project.title" class="text-[13px] text-ink-secondary">
        {{ project.products.join(' · ') }}
      </p>
      <div class="flex items-center gap-2">
        <EntityAvatar kind="company" size="sm" v-bind="companyAvatarProps(project)" :country="buyerCountry(project)" :name="project.buyerName || '?'" />
        <button v-if="sameCustomer" type="button" class="inline-flex min-w-0 cursor-pointer items-center gap-1 text-left text-sm hover:text-brand-primary"
          @click="emit('customer', sameCustomer.id)">
          {{ project.buyerName || sameCustomer.name }} <ChevronRight :size="15" class="shrink-0 text-ink-muted" aria-hidden="true" />
        </button>
        <span v-else class="text-sm">{{ project.buyerName || t('purchases.board.unconfirmedBuyer') }}</span>
      </div>
      <PurchaseContact :person="project.contactAvatar" />
      <div v-if="leads.length > 1" class="flex flex-wrap items-center gap-2">
        <button v-for="lead in leads" :key="lead.id" type="button" class="cursor-pointer rounded-sm bg-shell px-2.5 py-1 text-xs text-brand-primary"
          @click="emit('customer', lead.id)">{{ t('purchases.links.openLead', { name: lead.name }) }}</button>
      </div>
      <p v-if="sourceUnavailable" class="text-xs text-brass-ink" role="status">{{ t('purchases.links.unavailable') }}</p>
      <div v-if="source" class="rounded-md bg-shell p-3.5">
        <div class="mb-1.5 flex items-center gap-1.5 text-xs text-ink-secondary">
          <MessageCircle v-if="chat" :size="15" aria-hidden="true" class="text-pine-ink" />
          <Mail v-else-if="email" :size="15" aria-hidden="true" />
          <span>{{ originalText ? t('purchases.desk.original') : t('purchases.desk.summary') }}</span>
          <span class="ml-auto text-[11px]">{{ formatDateTime(source.occurredAt) }}</span>
        </div>
        <button v-if="chat || email" type="button" class="flex w-full cursor-pointer items-start justify-between gap-2 text-left text-sm leading-relaxed font-medium hover:text-brand-primary"
          :disabled="sourceBusy" @click="emit('source', source)">
          <span class="line-clamp-4">{{ originalText || sourceSummary(source) || t('purchases.desk.openSource') }}</span>
          <ArrowUpRight :size="14" class="mt-1 shrink-0" aria-hidden="true" />
        </button>
        <p v-else class="text-sm">{{ sourceSummary(source) }}</p>
        <p v-if="chat && !sourceQuery.isFetching.value && !originalText" class="mt-1.5 text-xs text-ink-secondary">{{ t('purchases.desk.noOriginal') }}</p>
      </div>
      <button v-else-if="sources.length" type="button" class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-md bg-shell p-3.5 text-left text-[13px] hover:text-brand-primary"
        @click="emit('actions', 'edit')">
        {{ t('purchases.desk.sources', { count: sources.length }) }}
        <ChevronRight :size="15" aria-hidden="true" />
      </button>
    </section>
    <section class="space-y-3 border-t border-border-subtle py-5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h3 class="text-[15px] font-semibold">{{ lastSubmitted ? t('purchases.desk.lastQuote') : t('purchases.desk.quotes') }}</h3>
        <span v-if="featured" class="gs-tabular rounded-xs bg-shell px-2 py-1 text-[11px] font-medium text-ink-secondary"
          :class="{ 'bg-pine-bg text-pine-ink': !!latestDispatch(featured)?.customerConfirmedAt }">
          {{ t('purchases.quotes.badges.revision', { revision: featured.revision }) }} · {{ delivery(featured) }}
        </span>
      </div>
      <p v-if="quoteQuery.isPending.value || quoteQuery.isFetching.value" class="text-xs text-ink-muted" role="status">{{ t('purchases.quotes.loading') }}</p>
      <div v-else-if="quoteQuery.isError.value" class="space-y-2 text-xs text-ink-secondary" role="alert">
        <p>{{ t('purchases.quotes.loadFailed') }}</p>
        <UiButton size="xs" variant="outline" @click="quoteQuery.refetch()"><RefreshCw :size="13" aria-hidden="true" />{{ t('purchases.retry') }}</UiButton>
      </div>
      <template v-else-if="featured">
        <button type="button" class="w-full cursor-pointer space-y-1 text-left hover:text-brand-primary" @click="emit('quotes', featured.id)">
          <strong class="gs-tabular block text-2xl font-semibold tracking-tight">
            {{ featured.priceTerms?.totalPrice ? quoteMoney(featured.currency, featured.priceTerms.totalPrice, locale)
              : t('purchases.quotes.fields.totalPrice') + ' —' }}
          </strong>
          <span class="block text-xs text-ink-secondary">
            <template v-if="featured.quantityTerms">{{ featured.quantityTerms.min }}{{ featured.quantityTerms.max ? ' – ' + featured.quantityTerms.max : '' }} {{ featured.quantityTerms.unit }} · </template>
            {{ t('purchases.quotes.fields.unitPrice') }} {{ quoteMoney(featured.currency, featured.priceTerms?.unitPrice, locale) }}
          </span>
          <PurchaseContact :person="featured.contactAvatar" />
        </button>
        <div v-if="featured.validUntil" class="detail-line">
          <CalendarDays :size="15" aria-hidden="true" />
          {{ t('purchases.desk.validUntil') }}
          <b :class="{ 'text-cinnabar-ink': featured.expired }">{{ formatDateTime(featured.validUntil, '—', 'YYYY-MM-DD') }}</b>
        </div>
        <div v-if="featured.leadTimeTerms" class="detail-line">
          <Package :size="15" aria-hidden="true" />{{ t('purchases.desk.leadTime') }}
          <b>{{ featured.leadTimeTerms.startEvent === 'deposit_received' ? t('purchases.quotes.form.depositReceived') : featured.leadTimeTerms.startEvent }}
            · {{ featured.leadTimeTerms.value }} {{ t(`purchases.quotes.leadTimeUnits.${featured.leadTimeTerms.unit}`) }}</b>
        </div>
        <div v-if="featured.expired || featured.status === 'revoked' || featured.status === 'superseded' || !lastSubmitted" class="text-xs text-brass-ink">
          {{ status(featured) }}<template v-if="featured.expired"> · {{ t('purchases.quotes.badges.expired') }}</template>
        </div>
        <button v-if="differentVersion" type="button" class="flex w-full cursor-pointer items-center gap-3 pt-1 text-left text-[13px] hover:text-brand-primary"
          @click="emit('quotes', differentVersion.id)">
          <span class="flex size-9 shrink-0 items-center justify-center rounded-sm bg-brand-tint text-brand-primary"><FileText :size="17" aria-hidden="true" /></span>
          <span class="min-w-0"><b class="block font-semibold">{{ t('purchases.quotes.badges.revision', { revision: differentVersion.revision }) }} · {{ status(differentVersion) }}</b>
            <span class="mt-0.5 block text-xs text-ink-secondary">{{ quoteMoney(differentVersion.currency, differentVersion.priceTerms?.totalPrice, locale) }} · {{ delivery(differentVersion) }}</span>
            <PurchaseContact class="mt-1" :person="differentVersion.contactAvatar" />
          </span>
          <ChevronRight class="ml-auto shrink-0 text-ink-muted" :size="15" aria-hidden="true" />
        </button>
      </template>
      <p v-else class="text-[13px] leading-relaxed text-ink-secondary">
        {{ quoteQuery.data.value?.quotes.length ? t('purchases.desk.olderQuotes')
          : !project.buyerId ? t('purchases.quotes.form.buyerRequired')
          : !sources.some(row => row.origin === 'chat' && row.kind === 'whatsapp' && row.threadId) ? t('purchases.quotes.form.conversationEmptyHint')
          : t('purchases.desk.noQuote') }}
      </p>
    </section>
    <section class="space-y-3 border-t border-border-subtle py-5">
      <h3 class="text-[15px] font-semibold">{{ t('purchases.board.nextStepLabel') }}</h3>
      <div class="flex items-center gap-3">
        <ClipboardCheck :size="19" class="shrink-0 text-brand-primary" aria-hidden="true" />
        <div class="space-y-1 text-[13px]">
          <p class="font-medium">{{ project.nextStep || t('purchases.board.noNextStep') }}</p>
          <p class="text-xs text-ink-secondary">{{ t('purchases.board.tableColOwner') }} · {{ owner }}</p>
        </div>
      </div>
      <div class="flex flex-wrap gap-2 pt-1">
        <UiButton v-if="needsBuyerFirst" class="h-auto min-h-9 flex-1 whitespace-normal py-2"
          @click="emit('actions', 'progress')">
          <PenLine :size="15" aria-hidden="true" />{{ t('purchases.detail.confirmBuyerTitle') }}
        </UiButton>
        <UiButton v-else class="h-auto min-h-9 flex-1 whitespace-normal py-2" @click="emit('quotes', pricing ? latest?.id : undefined)">
          <FileText :size="15" aria-hidden="true" />
          {{ pricing ? (admin && canWrite ? t('purchases.desk.reviewPrice') : t('purchases.desk.viewPrice')) : t('purchases.detail.openQuotesBtn') }}
        </UiButton>
        <UiButton v-if="source && (chat || email)" class="h-auto min-h-9 flex-1 whitespace-normal py-2" variant="outline" :loading="sourceBusy" @click="emit('source', source)">
          <MessageCircle :size="15" aria-hidden="true" />
          {{ chat ? t('purchases.desk.originalChat') : t('purchases.links.mail') }}
        </UiButton>
      </div>
      <div class="flex flex-wrap items-center gap-x-4 gap-y-1">
        <button v-if="needsBuyerFirst" type="button" class="min-h-8 cursor-pointer text-xs text-ink-secondary hover:text-brand-primary"
          @click="emit('quotes')">{{ t('purchases.board.openQuotesBtn') }}</button>
        <button v-else type="button" class="inline-flex min-h-8 cursor-pointer items-center gap-1.5 text-xs font-medium text-brand-primary" @click="emit('actions', 'progress')">
          <PenLine :size="14" aria-hidden="true" />
          {{ canWrite ? t('purchases.desk.progress') : t('purchases.board.openDetailBtn') }}
        </button>
        <button type="button" class="min-h-8 cursor-pointer text-xs text-ink-secondary hover:text-brand-primary" @click="emit('actions', 'edit')">{{ t('purchases.detail.actionsTabs.edit') }}</button>
        <button type="button" class="min-h-8 cursor-pointer text-xs text-ink-secondary hover:text-brand-primary" @click="emit('actions', 'timeline')">{{ t('purchases.detail.actionsTabs.timeline') }}</button>
      </div>
    </section>
    <section v-if="siblings.length" class="border-t border-border-subtle py-5">
      <h3 class="mb-2 text-[15px] font-semibold">{{ t('purchases.desk.otherInquiries') }}</h3>
      <button v-for="sibling in siblings" :key="sibling.id" type="button"
        class="flex w-full cursor-pointer items-center gap-3 py-2.5 text-left text-[13px] hover:text-brand-primary" @click="emit('choose', sibling)">
        <span class="flex size-9 shrink-0 items-center justify-center rounded-sm bg-maritime-bg text-maritime-ink"><Package :size="17" aria-hidden="true" /></span>
        <span class="min-w-0">
          <span class="block font-medium">{{ sibling.title }}</span>
          <span class="mt-1 block text-xs text-ink-secondary">{{ sibling.nextStep || t('purchases.board.noNextStep') }}</span>
        </span>
        <ChevronRight :size="15" class="ml-auto shrink-0 text-ink-muted" aria-hidden="true" />
      </button>
    </section>
  </aside>
</template>

<style scoped>
.inquiry-overview { overflow-wrap: anywhere; padding-inline: clamp(1.25rem, 3cqw, 2.5rem); background: var(--gs-bg-surface); }
.inquiry-overview > header { scroll-margin-top: var(--gs-topbar-h); }
.overview-back { display: none; }
.detail-line { display: flex; align-items: center; gap: .5rem; color: var(--gs-ink-secondary); font-size: .8125rem; }
.detail-line b { min-width: 0; margin-left: auto; max-width: 68%; color: var(--gs-ink-primary); text-align: right; font-weight: 510; }
.detail-line b.text-cinnabar-ink { color: var(--gs-cinnabar-ink); }
@container inquiry (width < 51rem) {
  .inquiry-overview { padding-inline: 1rem; border: none; }
  .overview-back { display: inline-flex; }
  .overview-close { display: none; }
  header h2 { text-align: center; }
}
</style>
