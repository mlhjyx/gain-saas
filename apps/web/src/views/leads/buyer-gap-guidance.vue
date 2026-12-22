<script lang="ts" setup>
import type { BuyerGap, ResolvedSpecificationGapDetail } from './buyer-verification';

import { computed } from 'vue';

import { $t } from '#/locales';

const props = defineProps<{
  gap: BuyerGap;
  specificationDetail?: ResolvedSpecificationGapDetail | null;
}>();

const needsProfileContext = computed(() => {
  const detail = props.specificationDetail;
  if (!detail) return false;
  return detail.productLabel === null || detail.items.some((item) => item.text === null);
});
</script>

<template>
  <div class="mt-2 text-sm leading-relaxed" data-gs="buyer-gap">
    <strong class="block">{{ $t(`gainos.leads.buyerVerification.gaps.${gap}.label`) }}</strong>
    <span data-gs="buyer-gap-next">{{ $t(`gainos.leads.buyerVerification.gaps.${gap}.next`) }}</span>
    <div
      v-if="gap === 'specification' && specificationDetail"
      class="mt-2 grid gap-1 rounded-md border border-[var(--gs-border)] bg-[var(--gs-surface-2)] px-3 py-2 text-xs"
      data-gs="buyer-specification-gap"
    >
      <p class="m-0 font-medium text-[var(--gs-fg)]" data-gs="buyer-spec-gap-product">
        {{
          specificationDetail.productLabel
            ? $t('gainos.leads.buyerVerification.specificationGap.product', { product: specificationDetail.productLabel })
            : $t('gainos.leads.buyerVerification.specificationGap.productFallback', { tail: specificationDetail.offeringTail })
        }}
      </p>
      <ul class="m-0 grid list-disc gap-0.5 pl-4 text-[var(--gs-fg-muted)]" data-gs="buyer-spec-gap-missing">
        <li v-for="item in specificationDetail.items" :key="item.index">
          {{
            item.text
              ? $t('gainos.leads.buyerVerification.specificationGap.conditionNamed', { index: item.index, text: item.text })
              : $t('gainos.leads.buyerVerification.specificationGap.conditionFallback', { index: item.index })
          }}
        </li>
      </ul>
      <p v-if="needsProfileContext" class="m-0 text-[var(--gs-fg-subtle)]" data-gs="buyer-spec-gap-fallback-hint">
        {{ $t('gainos.leads.buyerVerification.specificationGap.contextHint') }}
      </p>
    </div>
  </div>
</template>
