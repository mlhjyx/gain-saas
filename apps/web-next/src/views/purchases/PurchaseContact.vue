<script setup lang="ts">
import { computed } from 'vue';
import ContactAvatar from '@/components/customers/ContactAvatar.vue';
import { isBoundContactAvatar, type ContactAvatarRef } from '@/domains/customers/contact-avatar';
import { useSessionStore } from '@/stores/session';

const props = defineProps<{ person?: ContactAvatarRef | null }>();
const session = useSessionStore();
const generation = session.sessionGeneration;
const contact = computed(() =>
  session.sessionGeneration === generation && session.isAdmin && session.workspaceId &&
  isBoundContactAvatar(props.person) ? props.person : undefined,
);
</script>

<template>
  <span v-if="contact" class="flex min-w-0 items-center gap-1.5 text-xs text-ink-secondary">
    <ContactAvatar :key="contact.contactId" size="xs" :person="contact" :fallback="contact.fullName" />
    <span class="truncate">{{ contact.fullName }}</span>
  </span>
</template>
