<script setup lang="ts">
import { ArrowRight, Check } from '@lucide/vue';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { useRouter } from 'vue-router';
import type { ChatPersonalReminderItem, PurchaseHandoverListData } from '@/api/domains/workspace';
import { companyAvatarProps, EntityAvatar } from '@/assets/brand';
import { toast, UiButton } from '@/components/ui';
import { routeBuilders, ROUTES } from '@/router/navigation';
import { useSessionStore } from '@/stores/session';
import HandoverQueue from './HandoverQueue.vue';
import { objectId, type TodayAction } from './today-agenda';

const props = defineProps<{
  row: TodayAction;
  handovers?: PurchaseHandoverListData | null;
  completing: boolean;
}>();
const emit = defineEmits<{
  done: [item: ChatPersonalReminderItem];
  reloadHandovers: [];
  refresh: [];
}>();
const { t, locale } = useI18n();
const router = useRouter();
const session = useSessionStore();
const badge = computed(() => {
  switch (props.row.kind) {
    case 'reminder': return t('todayDesk.myReminder');
    case 'handover': return t('todayDesk.handovers');
    case 'discount': return t('todayDesk.special');
    default: return t('todayDesk.request');
  }
});
function displayDate(iso: string, timeZone?: string) {
  if (!Number.isFinite(Date.parse(iso))) return '—';
  try {
    return new Intl.DateTimeFormat(locale.value, {
      year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone,
    }).format(new Date(iso));
  } catch {
    return '—';
  }
}
function openChat(item: ChatPersonalReminderItem) {
  if (session.isAdmin || !item.conversationId) return;
  const messageId = objectId(item.messageId);
  void router.push({ path: ROUTES.INBOX, query: {
    conversationId: item.conversationId, ...(messageId ? { messageId } : {}),
  } });
}
function openQuote() {
  if (props.row.kind !== 'discount' || !session.isAdmin || session.modeFence) return;
  const quote = props.row.item;
  if (!(Date.parse(quote.validUntil) > Date.now())) {
    toast.info(t('todayDesk.quoteExpired'));
    emit('refresh');
    return;
  }
  void router.push({
    path: routeBuilders.purchaseQuotes(quote.projectId),
    query: { quoteVersionId: quote.id, fromToday: 'discounts' },
  });
}
</script>

<template>
  <div class="space-y-5 text-sm leading-relaxed text-ink-primary [overflow-wrap:anywhere]">
    <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span class="rounded-[5px] px-1.5 py-1 font-medium"
        :class="row.kind === 'handover' || row.kind === 'lookup' ? 'bg-maritime-bg text-maritime-ink' : 'bg-brand-tint text-brand-primary'">
        {{ badge }}
      </span>
      <span class="gs-tabular" :class="row.attention ? 'text-brass-ink' : 'text-ink-muted'">{{ row.meta }}</span>
    </div>
    <h2 id="today-detail-title" class="font-display text-xl font-semibold leading-snug tracking-[-0.025em]">{{ row.title }}</h2>

    <template v-if="row.kind === 'reminder'">
      <blockquote v-if="row.item.messageExcerpt && row.item.messageExcerpt !== row.title" class="border-l-2 border-brand-border pl-3.5 font-medium whitespace-pre-wrap">{{ row.item.messageExcerpt }}</blockquote>
      <div class="space-y-1 border-t border-border-subtle pt-4">
        <p class="text-ink-secondary">{{ t('todayDesk.reminderZone', { time: displayDate(row.item.dueAt, row.item.timeZone), zone: row.item.timeZone }) }}</p>
        <p class="font-semibold">{{ t('todayDesk.reminderPrivacy') }}</p>
      </div>
      <div class="space-y-2">
        <UiButton v-if="row.item.conversationId" size="md" class="w-full" data-gs="today-reminder-chat" @click="openChat(row.item)">
          {{ t('actions.openChat') }} <ArrowRight class="size-4" aria-hidden="true" />
        </UiButton>
        <UiButton size="md" variant="outline" class="w-full" :disabled="completing"
          data-gs="today-reminder-done" @click="emit('done', row.item)">
          <Check class="size-4" aria-hidden="true" /> {{ t('workbench.today.member.remindersMarkDone') }}
        </UiButton>
      </div>
    </template>

    <template v-else-if="row.kind === 'lookup'">
      <div class="flex items-center gap-2.5">
        <EntityAvatar kind="company" v-bind="companyAvatarProps(row.item)" size="sm" :name="row.subtitle" />
        <div class="min-w-0">
          <p class="font-semibold">{{ row.subtitle }}</p>
          <p v-if="row.kind === 'lookup'" class="text-xs text-ink-muted">
            {{ t('todayDesk.updatedAt', { time: displayDate(row.item.updatedAt) }) }}
          </p>
        </div>
      </div>
      <blockquote v-if="row.item.note" class="border-l-2 border-brand-border pl-3.5 font-medium whitespace-pre-wrap">{{ row.item.note }}</blockquote>
      <div class="space-y-1.5 border-t border-border-subtle pt-4">
        <p v-if="row.item.decisionNote" class="whitespace-pre-wrap" :class="row.item.status === 'REJECTED' ? 'text-cinnabar-ink' : 'text-ink-secondary'">
          {{ row.item.decisionNote }}
        </p>
        <p v-if="row.item.reusedCount > 0" class="text-ink-secondary">{{ t('todayDesk.reused', row.item.reusedCount) }}</p>
        <p v-if="row.item.status === 'EXECUTION_UNCERTAIN'" class="text-brass-ink">{{ t('todayDesk.reviewResult') }}</p>
        <template v-if="row.item.status === 'PENDING_APPROVAL'">
          <p v-if="row.item.requiresPaidExecution" class="text-brass-ink">{{ t('todayDesk.paidHint') }}</p>
          <p class="font-semibold">{{ t('todayDesk.requestWaiting') }}</p>
        </template>
        <p v-else class="text-xs text-ink-muted">{{ t('todayDesk.requestedAt', { time: displayDate(row.item.createdAt) }) }}</p>
      </div>
      <UiButton size="md" class="h-auto min-h-10 w-full whitespace-normal py-2" @click="router.push({ path: routeBuilders.customerLead(row.item.leadId), query: { fromToday: 'lookups' } })">
        {{ t('actions.openFromToday') }} <ArrowRight class="size-4" aria-hidden="true" />
      </UiButton>
    </template>

    <HandoverQueue v-else-if="row.kind === 'handover' && handovers" :page="handovers" :item="row.item"
      @reload="emit('reloadHandovers')" />

    <template v-else-if="row.kind === 'discount'">
      <p class="font-medium">{{ row.subtitle }}</p>
      <blockquote v-if="row.item.specialDiscountReason" class="border-l-2 border-brand-border pl-3.5 font-medium whitespace-pre-wrap">{{ row.item.specialDiscountReason }}</blockquote>
      <dl class="space-y-2 border-t border-border-subtle pt-4 text-ink-secondary">
        <div v-if="row.item.priceTerms?.unitPrice" class="flex flex-wrap justify-between gap-2">
          <dt>{{ t('todayDesk.unitPrice') }}</dt>
          <dd class="gs-tabular font-semibold text-ink-primary">{{ row.item.currency }} {{ row.item.priceTerms.unitPrice }}</dd>
        </div>
        <div v-if="row.item.priceTerms?.totalPrice" class="flex flex-wrap justify-between gap-2">
          <dt>{{ t('todayDesk.totalPrice') }}</dt>
          <dd class="gs-tabular font-semibold text-ink-primary">{{ row.item.currency }} {{ row.item.priceTerms.totalPrice }}</dd>
        </div>
        <div class="flex flex-wrap justify-between gap-2">
          <dt>{{ t('todayDesk.validUntil') }}</dt>
          <dd class="gs-tabular">{{ displayDate(row.item.validUntil) }}</dd>
        </div>
      </dl>
      <p class="text-ink-secondary">{{ t('todayDesk.approvalHint') }}</p>
      <UiButton size="md" class="w-full" data-gs="today-open-quote" @click="openQuote">
        {{ t('todayDesk.openQuote') }} <ArrowRight class="size-4" aria-hidden="true" />
      </UiButton>
    </template>
  </div>
</template>
