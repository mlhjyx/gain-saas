<script setup lang="ts">
import { useI18n } from 'vue-i18n';
import type { ChatConversationView } from '@/api/domains/inbox';
import { knownPeer, peerCompany, peerName } from './conversationLinks';
import InboxPeerAvatar from './InboxPeerAvatar.vue';

defineProps<{
  chat: ChatConversationView;
  selected: boolean;
  hasDraft: boolean;
  time: string;
}>();
const { t } = useI18n();
</script>

<template>
  <button type="button" class="flex w-full cursor-pointer items-start gap-3 border-b border-border-subtle px-3 py-4 text-left transition-colors focus-visible:-outline-offset-2"
    :aria-pressed="selected" :class="selected ? 'gs-row-selected' : 'hover:bg-surface-hover'">
    <span class="relative shrink-0">
      <span v-if="(chat.unreadCount ?? 0) > 0" class="absolute -left-2 top-4 size-1.5 rounded-full bg-brand-primary" aria-hidden="true" />
      <InboxPeerAvatar :chat="chat" badge />
    </span>
    <span class="min-w-0 flex-1">
      <span class="flex items-baseline justify-between gap-1.5">
        <span class="truncate text-[13px] font-semibold text-ink-primary">{{ peerName(chat, t('inbox.whatsapp.unnamedPeer')) }}</span>
        <span v-if="time" class="gs-tabular shrink-0 text-[11px] text-ink-muted">{{ time }}</span>
      </span>
      <span v-if="peerCompany(chat)" class="mt-0.5 block truncate text-xs text-ink-muted">{{ peerCompany(chat) }}</span>
      <span class="mt-1 line-clamp-2 text-xs leading-relaxed text-ink-secondary [overflow-wrap:anywhere]">
        {{ chat.lastMessage?.preview || t('inbox.whatsapp.noPreview') }}
      </span>
      <span class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] leading-tight empty:hidden">
        <span v-if="hasDraft" class="font-medium text-brass-ink">{{ t('inbox.whatsapp.draftHint') }}</span>
        <span v-if="(chat.unreadCount ?? 0) > 0" class="rounded-full bg-brand-tint px-1.5 py-0.5 font-medium text-brand-ink">
          {{ t('inbox.whatsapp.unreadBadge', { count: chat.unreadCount }) }}
        </span>
        <span v-if="chat.awaitingSince" class="text-brand-primary">{{ t('inbox.whatsapp.awaitingTag') }}</span>
        <span v-if="chat.hasDeliveryIssue" class="font-medium text-cinnabar-ink">{{ t('inbox.whatsapp.issueTag') }}</span>
        <span v-if="!knownPeer(chat)" class="text-brass-ink">{{ t('inbox.whatsapp.unverifiedPeer') }}</span>
      </span>
    </span>
  </button>
</template>
