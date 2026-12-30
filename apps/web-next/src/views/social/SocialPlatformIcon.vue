<script setup lang="ts">
import { ChannelBrandIcon } from '@/assets/brand';

withDefaults(defineProps<{ provider: string; size?: number }>(), { size: 16 });
</script>

<template>
  <ChannelBrandIcon
    v-if="provider === 'linkedin' || provider === 'facebook' || provider === 'instagram' || provider === 'x' || provider === 'tiktok'"
    :name="provider"
    :size="size"
  />
</template>
