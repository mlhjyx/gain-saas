<script lang="ts" setup>
import type { BuyerGap } from './buyer-verification';

import { $t } from '#/locales';

defineProps<{ gap: BuyerGap }>();
</script>

<template>
  <div class="mt-2 text-sm leading-relaxed" data-gs="buyer-gap">
    <strong class="block">{{ $t(`gainos.leads.buyerVerification.gaps.${gap}.label`) }}</strong>
    <span data-gs="buyer-gap-next">{{ $t(`gainos.leads.buyerVerification.gaps.${gap}.next`) }}</span>
  </div>
</template>
