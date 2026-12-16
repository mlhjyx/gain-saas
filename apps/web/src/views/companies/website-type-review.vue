<script lang="ts" setup>
import { ref } from 'vue';
import { Button } from 'ant-design-vue';

import GsSelect from '#/components/gainos/ui/gs-select.vue';
import { $t } from '#/locales';

defineProps<{
  canReview: boolean;
  disabled: boolean;
  options: { label: string; value: string }[];
}>();
const emit = defineEmits<{ approve: [reviewedType: string] }>();
const selected = ref<string>();
</script>

<template>
  <div class="flex flex-wrap items-center gap-2" data-gs="website-type-review">
    <span class="text-muted-foreground">{{ $t('gainos.companies.typeHold') }}</span>
    <template v-if="canReview">
      <div class="min-w-40">
        <GsSelect
          v-model="selected"
          :aria-label="$t('gainos.companies.chooseType')"
          :disabled="disabled"
          :options="options"
          :placeholder="$t('gainos.companies.chooseType')"
          class="w-full"
          size="small"
        />
      </div>
      <Button
        :disabled="disabled || !selected"
        size="small"
        @click="selected && emit('approve', selected)"
      >
        {{ $t('gainos.companies.classifyApprove') }}
      </Button>
    </template>
  </div>
</template>
