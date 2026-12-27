<script setup lang="ts">
import { ChannelBrandIcon } from '@/assets/brand';

defineProps<{ provider: string }>();
</script>

<template>
  <ChannelBrandIcon
    v-if="provider === 'linkedin' || provider === 'facebook' || provider === 'instagram' || provider === 'x' || provider === 'tiktok'"
    :name="provider"
    :size="16"
  />
</template>
