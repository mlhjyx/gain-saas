<script setup lang="ts">
import { defineAsyncComponent, watchEffect } from 'vue';
import { useI18n } from 'vue-i18n';
import { RouterView, useRoute } from 'vue-router';
import UiToaster from '@/components/ui/UiToaster.vue';
import { useSessionStore } from '@/stores/session';

const MaintenanceHoldShield = defineAsyncComponent(
  () => import('@/layouts/MaintenanceHoldShield.vue'),
);

const sessionStore = useSessionStore();
const route = useRoute();
const { t } = useI18n();
watchEffect(() => {
  const key = route.meta.titleKey;
  // Page names are safe to show in tab history. Never include the customer or a message.
  document.title = typeof key === 'string' ? `${t(key)} · GainOS` : 'GainOS';
});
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
