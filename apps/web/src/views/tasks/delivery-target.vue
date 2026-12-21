<script lang="ts" setup>
import type { DiscoveryDeliveryTarget } from '#/api/execution-body';
import { computed } from 'vue';
import GsSelect from '#/components/gainos/ui/gs-select.vue';
import { $t } from '#/locales';
import { deliveryTargets } from '#/api/execution-body';

const props = defineProps<{ disabled?: boolean; targets?: readonly DiscoveryDeliveryTarget[] }>();
const model = defineModel<DiscoveryDeliveryTarget>({ required: true });
const options = computed(() => (props.targets ?? deliveryTargets).map(value => ({
  value, label: value === 'all' ? $t('gainosBuyerJourney.sourcing.deliveryTargetAll') : String(value),
})));

function select(value: unknown) {
  const option = options.value.find(item => item.value === value);
  if (option) model.value = option.value;
}
</script>

<template>
  <label class="grid gap-1" data-gs="delivery-target">
    <span>{{ $t('gainosBuyerJourney.sourcing.deliveryTarget') }}</span>
    <GsSelect :aria-label="$t('gainosBuyerJourney.sourcing.deliveryTarget')" :disabled="disabled"
      :value="model" :options="options" @change="select" />
  </label>
</template>
