<script setup lang="ts">
import { computed, ref } from 'vue';
import { ArrowRight, ArrowUpRight, Factory, FileText, MessageCircle } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import { companyAvatarProps, EntityAvatar } from '@/assets/brand';
import { UiBadge } from '@/components/ui';
import { FloatingCommandDock } from '@/components/visual';
import { formatDateTime } from '@/utils/format';
import type { PurchaseQuoteVersionView as Quote, PurchaseSourceView } from '@/api/domains/purchases';
import { buyerCountry } from './buyer-country';
import PurchaseContact from './PurchaseContact.vue';
import { dispatchLabelKey, previousOffer, quoteMoney } from './quote-presentation';

const props = defineProps<{
  quote: Quote;
  versions: Quote[];
  sender: string | null;
  recipient: string;
  source?: PurchaseSourceView;
  canApprove: boolean;
  canRevise: boolean;
  approvalNotice: string;
  approving: boolean;
}>();
const emit = defineEmits<{ approve: []; revise: []; source: [item: PurchaseSourceView] }>();
const { t, te, locale } = useI18n();
const showDocument = ref(false);
const comparison = computed(() => previousOffer(props.quote, props.versions));
const prev = computed(() => comparison.value?.previous);
const isExpired = (version: Quote) => version.expired || Date.parse(version.validUntil) <= Date.now();
const previousIsActive = computed(() => {
  const prior = prev.value;
  return props.quote.status === 'pending_approval' && !!prior &&
    (prior.status === 'confirmed' || prior.status === 'approved') &&
    !isExpired(prior) && Number.isFinite(Date.parse(prior.validUntil)) && !prior.supersededById &&
    !props.versions.some(item => item.quoteId === prior.quoteId && item.revision > prior.revision &&
      (item.status === 'confirmed' || item.status === 'approved'));
});
const showImpact = computed(() => props.canApprove && props.quote.specialDiscount && !!prev.value && !showDocument.value);
const price = (version: Quote, field: 'unitPrice' | 'totalPrice') =>
  quoteMoney(version.currency, version.priceTerms?.[field], locale.value);
const dispatch = (version: Quote) => {
  const path = dispatchLabelKey(version);
  return te(path) ? t(path) : t('purchases.quotes.dispatchStates.unknown');
};
const hasCurrentDiscount = computed(() => props.quote.status === 'pending_approval' && props.quote.specialDiscount);
const approvalActions = computed(() => [
  ...(prev.value ? [{
    id: 'sheet', label: t(showImpact.value ? 'purchases.desk.checkSheet' : 'purchases.desk.impact'),
    handler: () => { showDocument.value = !showDocument.value; },
  }] : []),
  ...(props.canRevise ? [{
    id: 'revise', label: t('purchases.desk.returnToEdit'), disabled: props.approving, handler: () => emit('revise'),
  }] : []),
  { id: 'approve', label: t('purchases.desk.reviewApproval'), primary: true, busy: props.approving, handler: () => emit('approve') },
]);
const heading = computed(() => {
  const { quote } = props;
  if (showImpact.value && prev.value?.priceTerms?.unitPrice && quote.priceTerms?.unitPrice) {
    return t('purchases.desk.proposedUnit', {
      before: price(prev.value, 'unitPrice'),
      after: price(quote, 'unitPrice'),
    });
  }
  return hasCurrentDiscount.value ? t('purchases.desk.reviewPrice') : t('purchases.desk.sheetTitle');
});
</script>

<template>
  <section class="quote-frame flex flex-col" :class="canApprove && 'md:min-h-[calc(100dvh-6rem)]'" data-gs="quote-sheet">
    <header class="mb-5 flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
      <h2 class="text-[22px] leading-snug font-semibold tracking-tight">{{ heading }}</h2>
      <div class="flex flex-wrap items-center gap-1.5">
        <span class="mr-1 text-xs font-medium">{{ t('purchases.quotes.badges.revision', { revision: quote.revision }) }}</span>
        <UiBadge :tone="hasCurrentDiscount ? 'warning' : 'neutral'">
          {{ te(`purchases.quotes.status.${quote.status}`) ? t(`purchases.quotes.status.${quote.status}`) : t('purchases.errors.unknownStatus') }}
        </UiBadge>
        <UiBadge v-if="!quote.termsComplete" tone="warning">{{ t('purchases.quotes.badges.fileDraft') }}</UiBadge>
        <UiBadge v-if="isExpired(quote)" tone="danger">{{ t('purchases.quotes.badges.expired') }}</UiBadge>
        <span class="text-xs text-ink-secondary">{{ dispatch(quote) }}</span>
      </div>
    </header>
    <p v-if="approvalNotice" class="mb-4 text-[13px] leading-relaxed text-brass-ink" role="status" data-gs="quote-approval-notice">
      {{ approvalNotice }}
    </p>
    <div v-if="prev" class="mb-6 grid gap-4 rounded-xl border border-border-subtle bg-shell p-4 sm:grid-cols-2">
      <div v-for="version in [prev, quote]" :key="version.id" class="space-y-2">
        <div class="flex flex-wrap items-center gap-2">
          <strong class="text-sm">{{ t('purchases.quotes.badges.revision', { revision: version.revision }) }}</strong>
          <UiBadge v-if="version.id === prev.id && previousIsActive" tone="success">{{ t('purchases.desk.currentActive') }}</UiBadge>
          <UiBadge v-else :tone="version.status === 'pending_approval' ? 'warning' : 'neutral'">
            {{ te(`purchases.quotes.status.${version.status}`) ? t(`purchases.quotes.status.${version.status}`) : t('purchases.errors.unknownStatus') }}
          </UiBadge>
          <UiBadge v-if="isExpired(version)" tone="danger">{{ t('purchases.quotes.badges.expired') }}</UiBadge>
        </div>
        <p class="gs-tabular text-sm">{{ t('purchases.quotes.fields.unitPrice') }} · {{ price(version, 'unitPrice') }}</p>
        <p class="gs-tabular text-sm">{{ t('purchases.desk.total') }} · {{ price(version, 'totalPrice') }}</p>
        <p class="text-xs text-ink-secondary">{{ t('purchases.quotes.fields.leadTime') }} ·
          <template v-if="version.leadTimeTerms">{{ version.leadTimeTerms.value }} {{ t(`purchases.quotes.leadTimeUnits.${version.leadTimeTerms.unit}`) }}</template><template v-else>—</template>
        </p>
      </div>
    </div>
    <div class="quote-columns" :class="canApprove && 'pb-6'">
      <div class="min-w-0">
        <section v-if="showImpact && prev" class="space-y-5" data-gs="quote-price-impact">
          <div class="flex items-center gap-4">
            <span class="inline-flex size-14 shrink-0 items-center justify-center rounded-md bg-brand-tint text-brand-primary">
              <FileText :size="25" aria-hidden="true" />
            </span>
            <div>
              <h3 class="font-semibold">{{ quote.modelOrOfferingRefs.join(' · ') || quote.projectTitle }}</h3>
              <p class="mt-1 text-[13px] text-ink-secondary">{{ t('purchases.quotes.fields.createdAt', { time: formatDateTime(quote.createdAt) }) }}</p>
            </div>
          </div>
          <div class="impact-prices gs-tabular grid items-center gap-3 rounded-md bg-shell p-4 sm:p-5">
            <div class="space-y-2">
              <p class="text-xs text-ink-secondary">{{ t('purchases.quotes.badges.revision', { revision: prev.revision }) }} · {{ dispatch(prev) }}</p>
              <strong class="block text-xl font-semibold tracking-tight">{{ price(prev, 'totalPrice') }}</strong>
              <p class="text-xs text-ink-secondary">{{ t('purchases.quotes.fields.unitPrice') }} {{ price(prev, 'unitPrice') }}</p>
            </div>
            <ArrowRight :size="17" aria-hidden="true" />
            <div class="space-y-2 text-right">
              <p class="text-xs text-ink-secondary">{{ t('purchases.desk.requested') }}</p>
              <strong class="block text-xl font-semibold tracking-tight text-brand-primary">{{ price(quote, 'totalPrice') }}</strong>
              <p class="text-xs text-ink-secondary">{{ t('purchases.quotes.fields.unitPrice') }} {{ price(quote, 'unitPrice') }}</p>
            </div>
          </div>
          <div v-if="comparison?.reduced" class="gs-tabular flex flex-wrap items-center justify-between gap-3">
            <strong class="text-sm font-semibold">{{ t('purchases.desk.saving', { amount: quoteMoney(quote.currency, comparison.reduced, locale) }) }}</strong>
            <span class="text-[13px] text-ink-secondary">{{ t('purchases.desk.reduction', { percent: comparison.percentage }) }}</span>
          </div>
        </section>
        <div :class="showImpact ? 'pt-6' : 'quote-paper'">
          <template v-if="!showImpact">
            <div class="flex flex-wrap items-center justify-between gap-3">
              <span v-if="sender" class="inline-flex items-center gap-2 text-base font-semibold text-ink-secondary"><Factory :size="20" aria-hidden="true" />{{ sender }}</span>
              <h3 class="ml-auto text-xl font-semibold tracking-tight">{{ t('purchases.desk.sheetTitle') }}</h3>
            </div>
            <div class="flex flex-wrap justify-between gap-3 py-7 text-[13px]">
              <div class="min-w-0 flex-1 basis-40 space-y-1">
                <b class="block font-semibold">{{ quote.buyerName || t('purchases.board.unconfirmedBuyer') }}</b>
                <PurchaseContact :person="quote.contactAvatar" />
                <p class="text-xs text-ink-secondary">{{ recipient }}</p>
              </div>
              <div class="space-y-1 sm:text-right">
                <p>{{ formatDateTime(quote.createdAt, '—', 'YYYY-MM-DD') }}</p>
                <p class="text-xs text-ink-secondary">{{ t('purchases.quotes.badges.validUntil', { date: formatDateTime(quote.validUntil, '—', 'YYYY-MM-DD') }) }}</p>
              </div>
            </div>
            <dl class="quote-terms gs-tabular">
              <div>
                <dt>{{ t('purchases.quotes.fields.models') }}</dt>
                <dd>{{ quote.modelOrOfferingRefs.join(' · ') || '—' }}</dd>
              </div>
              <div>
                <dt>{{ t('purchases.quotes.fields.quantity') }}</dt>
                <dd v-if="quote.quantityTerms">{{ quote.quantityTerms.min }}{{ quote.quantityTerms.max ? ' – ' + quote.quantityTerms.max : '' }} {{ quote.quantityTerms.unit }}</dd>
                <dd v-else>—</dd>
              </div>
              <div><dt>{{ t('purchases.quotes.fields.unitPrice') }}</dt><dd>{{ price(quote, 'unitPrice') }}</dd></div>
              <div><dt>{{ t('purchases.quotes.fields.totalPrice') }}</dt><dd>{{ price(quote, 'totalPrice') }}</dd></div>
            </dl>
            <div v-if="quote.priceTerms?.totalPrice" class="gs-tabular flex flex-wrap items-center justify-end gap-4 pt-5 pb-8">
              <span class="text-sm font-semibold">{{ t('purchases.desk.total') }}</span>
              <strong class="text-xl font-semibold tracking-tight">{{ price(quote, 'totalPrice') }}</strong>
            </div>
          </template>
          <dl class="quote-details">
            <div v-if="showImpact && quote.quantityTerms">
              <dt>{{ t('purchases.quotes.fields.quantity') }}</dt>
              <dd>{{ quote.quantityTerms.min }}{{ quote.quantityTerms.max ? ' – ' + quote.quantityTerms.max : '' }} {{ quote.quantityTerms.unit }}</dd>
            </div>
            <div v-if="quote.quantityTerms?.note">
              <dt>{{ t('purchases.desk.notes') }}</dt><dd>{{ quote.quantityTerms.note }}</dd>
            </div>
            <div v-if="quote.priceTerms?.basis || quote.priceTerms?.note">
              <dt>{{ t('purchases.quotes.form.priceBasisLabel') }}</dt>
              <dd>{{ [quote.priceTerms.basis, quote.priceTerms.note].filter(Boolean).join(' · ') }}</dd>
            </div>
            <div>
              <dt>{{ t('purchases.quotes.fields.incoterm') }}</dt>
              <dd>{{ [quote.incoterm, quote.namedPlace].filter(Boolean).join(' · ') || '—' }}</dd>
            </div>
            <div>
              <dt>{{ t('purchases.quotes.fields.leadTime') }}</dt>
              <dd v-if="quote.leadTimeTerms">
                {{ quote.leadTimeTerms.startEvent === 'deposit_received' ? t('purchases.quotes.form.depositReceived') : quote.leadTimeTerms.startEvent }}
                · {{ quote.leadTimeTerms.value }} {{ t(`purchases.quotes.leadTimeUnits.${quote.leadTimeTerms.unit}`) }}
              </dd>
              <dd v-else>—</dd>
            </div>
            <div><dt>{{ t('purchases.quotes.fields.paymentTerms') }}</dt><dd>{{ quote.paymentTerms || '—' }}</dd></div>
            <div v-if="showImpact">
              <dt>{{ t('purchases.desk.validUntil') }}</dt><dd>{{ formatDateTime(quote.validUntil, '—', 'YYYY-MM-DD') }}</dd>
            </div>
          </dl>
        </div>
      </div>
      <aside class="space-y-5">
        <section class="space-y-3">
          <h3 class="text-[15px] font-semibold">{{ t('purchases.desk.aboutInquiry') }}</h3>
          <div class="flex items-center gap-3">
            <EntityAvatar kind="company" size="sm" v-bind="companyAvatarProps(quote)" :country="buyerCountry(quote)" :name="quote.buyerName || '?'" />
            <div class="min-w-0 space-y-0.5">
              <p class="text-sm font-semibold">{{ quote.buyerName || t('purchases.board.unconfirmedBuyer') }}</p>
              <p class="text-xs text-ink-secondary">{{ quote.projectTitle }}</p>
            </div>
          </div>
          <div v-if="showImpact" class="space-y-1">
            <PurchaseContact :person="quote.contactAvatar" />
            <p class="text-xs text-ink-secondary">{{ t('purchases.quotes.originalRecipient') }} · {{ recipient }}</p>
          </div>
          <button v-if="source" type="button" class="flex min-h-10 w-full cursor-pointer items-center gap-2 rounded-sm bg-shell px-3 py-2 text-left text-[13px] hover:text-brand-primary"
            @click="$emit('source', source)">
            <MessageCircle class="text-pine-ink" :size="16" aria-hidden="true" />
            {{ t('purchases.desk.originalChat') }} · {{ t('purchases.sourceKinds.whatsapp') }}
            <ArrowUpRight class="ml-auto shrink-0" :size="15" aria-hidden="true" />
          </button>
        </section>
        <section v-if="quote.specialDiscount || quote.specialDiscountReason" class="space-y-3 border-t border-border-subtle pt-5">
          <h3 class="text-[15px] font-semibold">{{ t('purchases.quotes.fields.specialDiscountReason') }}</h3>
          <p class="text-[13px] leading-relaxed text-ink-secondary">{{ quote.specialDiscountReason || '—' }}</p>
          <template v-if="prev && !showImpact">
            <div class="gs-tabular flex justify-between gap-2 text-[13px]"><span>{{ t('purchases.desk.previousUnitPrice') }}</span><b class="text-right font-medium">{{ price(prev, 'unitPrice') }}</b></div>
            <div class="gs-tabular flex justify-between gap-2 text-[13px]"><span>{{ t('purchases.desk.newUnitPrice') }}</span><b class="text-right font-medium">{{ price(quote, 'unitPrice') }}</b></div>
            <p v-if="comparison?.reduced" class="text-[13px] font-semibold text-brand-primary">{{ t('purchases.desk.saving', { amount: quoteMoney(quote.currency, comparison.reduced, locale) }) }}</p>
          </template>
          <p v-else-if="!prev && quote.revision > 1" class="text-xs leading-relaxed text-ink-secondary">{{ t('purchases.desk.noComparison') }}</p>
          <p v-if="hasCurrentDiscount && !approvalNotice" class="text-[13px] leading-relaxed text-ink-secondary">
            {{ canApprove ? t('purchases.desk.afterApproval') : t('purchases.desk.awaitingApproval') }}
          </p>
        </section>
        <section v-if="quote.pendingFields.length || quote.revokeReason" class="space-y-2 border-t border-border-subtle pt-4 text-[13px] text-brass-ink">
          <p v-if="quote.pendingFields.length">{{ t('purchases.quotes.fields.pendingFields') }} · {{ quote.pendingFields.join(' / ') }}</p>
          <p v-if="quote.revokeReason">{{ t('purchases.quotes.fields.revokeReason') }} · {{ quote.revokeReason }}</p>
        </section>
      </aside>
    </div>
    <FloatingCommandDock v-if="canApprove" class="mt-auto justify-center" :actions="approvalActions" />
  </section>
</template>

<style scoped>
.quote-frame { container-type: inline-size; font-size: .875rem; overflow-wrap: anywhere; }
.quote-columns { display: grid; grid-template-columns: minmax(0, 1fr) clamp(17rem, 28%, 21rem); align-items: start; gap: 2rem; }
.quote-paper {
  padding: clamp(1rem, 3cqw, 2.2rem);
  border: 1px solid var(--gs-border-default);
  border-top: 1px solid var(--gs-border-default);
  background: var(--gs-bg-surface);
  border-radius: .375rem;
}
.impact-prices { grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr); }
.quote-terms {
  display: grid;
  grid-template-columns: 1.4fr .75fr 1fr 1.1fr;
  border-block: 1px solid var(--gs-border-subtle);
  font-size: .8125rem;
}
.quote-terms > div { display: grid; grid-template-rows: auto 1fr; text-align: right; }
.quote-terms > div:first-child { text-align: left; }
.quote-terms dt { padding: .75rem .2rem; border-bottom: 1px solid var(--gs-border-subtle); }
.quote-terms dd { padding: 1.25rem .2rem; font-weight: 550; }
.quote-details { display: grid; gap: .875rem; padding-top: 1.25rem; border-top: 1px solid var(--gs-border-subtle); font-size: .8125rem; }
.quote-details > div { display: grid; grid-template-columns: minmax(6.5rem, 27%) 1fr; gap: .5rem; }
dt { color: var(--gs-ink-secondary); font-size: .75rem; }
@container (width < 57rem) {
  .quote-columns { grid-template-columns: minmax(0, 1fr); gap: 1.5rem; }
  .quote-columns aside { border-top: 1px solid var(--gs-border-subtle); padding-top: 1.25rem; }
}
@container (width < 35rem) {
  .quote-terms, .quote-details { display: grid; grid-template-columns: minmax(0, 1fr); gap: .75rem; }
  .quote-terms { padding-block: 1rem; }
  .quote-terms > div, .quote-details > div { display: grid; grid-template-columns: 5rem 1fr; text-align: left; gap: .75rem; grid-template-rows: auto; }
  .quote-terms dt, .quote-terms dd { padding: 0; border: none; }
  .quote-terms dd, .quote-details dd { text-align: right; }
  .impact-prices { grid-template-columns: minmax(0, 1fr); }
  .impact-prices svg { transform: rotate(90deg); }
  .impact-prices div { text-align: left; }
}
</style>
