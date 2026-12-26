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
  <RouterView
    v-if="$route.meta.shell === 'ops' || !$route.meta.requiresAuth || (sessionStore.isAuthenticated
      && (!$route.meta.requiresAdmin || sessionStore.isAdmin)
      && ($route.meta.shell !== 'workbench' || !sessionStore.isIdentityOnly)
      && ($route.meta.shell !== 'restricted' || sessionStore.isIdentityOnly)
      && (!$route.meta.requiresEmployeeManage || sessionStore.canManageEmployees))"
    :key="$route.meta.shell === 'ops' ? 'ops' : sessionStore.sessionGeneration"
  />
  <UiToaster />
  <MaintenanceHoldShield v-if="sessionStore.maintenanceHoldSeconds !== null" />
</template>
