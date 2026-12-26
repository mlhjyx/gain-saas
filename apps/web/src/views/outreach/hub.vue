<script lang="ts" setup>
import { watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import CampaignsList from '#/views/campaigns/index.vue';

defineOptions({ name: 'OutreachHub' });

const route = useRoute();
const router = useRouter();

// Existing bookmarks, lead handoffs and campaign links retain every query parameter.
watch(() => route.fullPath, () => {
  if (route.path === '/outreach' && ['batches', 'replies'].includes(String(route.query.tab))) {
    void router.replace({ path: '/inbox', query: route.query, hash: route.hash });
  }
}, { immediate: true });
</script>

<template>
  <CampaignsList v-if="!['batches', 'replies'].includes(String(route.query.tab))" />
</template>
