<script setup lang="ts">
import { UserRound } from '@lucide/vue';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { ChannelBrandIcon, EntityAvatar } from '@/assets/brand';
import type { ChatConversationView } from '@/api/domains/inbox';
import ContactAvatar from '@/components/customers/ContactAvatar.vue';
import { isBoundContactAvatar } from '@/domains/customers/contact-avatar';
import { knownPeer, peerName } from './conversationLinks';

const props = withDefaults(defineProps<{
  chat: ChatConversationView;
  size?: 'xs' | 'sm' | 'md' | 'lg';
  badge?: boolean;
}>(), { size: 'md' });
const { t } = useI18n();
const label = computed(() => peerName(props.chat, t('inbox.whatsapp.unnamedPeer')));
const dimensions = { xs: 24, sm: 32, md: 40, lg: 64 };
const company = computed(() => props.chat.peer?.companyName?.trim() === label.value);
const person = computed(() => {
  const peer = props.chat.peer;
  return peer?.unverified === false && knownPeer(props.chat) && isBoundContactAvatar(peer.contactAvatar)
    ? peer.contactAvatar : undefined;
});
</script>

<template>
  <ContactAvatar v-if="person" :person="person" :fallback="label" :size="size"
    :badge-channel="badge ? 'whatsapp' : undefined" />
  <EntityAvatar
    v-else-if="knownPeer(chat)"
    :kind="company ? 'company' : 'person'"
    :initials-only="true"
    :name="label"
    :size="size"
    :badge-channel="badge ? 'whatsapp' : undefined"
  />
  <span v-else class="relative inline-flex shrink-0 items-center justify-center rounded-full bg-surface-subtle text-ink-muted"
    :style="{ width: dimensions[size] + 'px', height: dimensions[size] + 'px' }"
    role="img" :aria-label="t('inbox.whatsapp.unverifiedPeer')">
    <UserRound :size="Math.round(dimensions[size] * 0.48)" :stroke-width="1.65" aria-hidden="true" />
    <span v-if="badge" class="absolute -right-0.5 -bottom-0.5 rounded-full bg-surface p-px">
      <ChannelBrandIcon name="whatsapp" :size="Math.max(12, Math.round(dimensions[size] * 0.4))" />
    </span>
  </span>
</template>
