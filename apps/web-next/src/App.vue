<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import { RouterView } from 'vue-router';
import UiToaster from '@/components/ui/UiToaster.vue';
import { useSessionStore } from '@/stores/session';

const MaintenanceHoldShield = defineAsyncComponent(
  () => import('@/layouts/MaintenanceHoldShield.vue'),
);

const sessionStore = useSessionStore();
</script>

<template>
  <RouterView />
  <UiToaster />
  <MaintenanceHoldShield v-if="sessionStore.maintenanceHoldSeconds !== null" />
</template>
