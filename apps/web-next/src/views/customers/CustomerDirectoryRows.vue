<script setup lang="ts">
import { computed, ref } from 'vue';
import { useResizeObserver } from '@vueuse/core';
import { TooltipProvider } from 'reka-ui';
import { ArrowUpRight, Ban } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import type { DirectoryView } from '@/domains/customers/customer-navigation';
import { leadWhatsAppStatusKey } from '@/api/domains/lead-whatsapp';
import { CompanyDualBadge, CountryFlagSvg } from '@/components/visual';
import type { useLeadWhatsAppProgress } from '@/components/chat/lead-wa-status';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import LeadContactActions from './LeadContactActions.vue';
import CustomerContactMatrix from './CustomerContactMatrix.vue';
import CustomerAvatarStack from './CustomerAvatarStack.vue';
import type { CustomerTableRow } from './customer-directory-model';
import { useCustomerPreviews } from './customer-previews';

const props = defineProps<{
  progress: ReturnType<typeof useLeadWhatsAppProgress>;
  rows: { row: CustomerTableRow; subtitle: string; statusLabel: string; updated: string }[];
  view: DirectoryView;
  compact: boolean;
  activeId: string | null;
  selected: Set<string>;
  admin: boolean;
  desktop: boolean;
  remaining: number;
}>();
const emit = defineEmits<{
  open: [row: CustomerTableRow];
  profile: [row: CustomerTableRow];
  select: [id: string, checked: boolean];
}>();
const { t, locale } = useI18n();
const previews = useCustomerPreviews();
const cards = computed(() => !props.compact && props.view === 'gallery');

// Follow the container query instead of mounting hidden channel cells and
// their tooltip triggers for every row in a narrow split pane.
const list = ref<HTMLUListElement>();
const wideQueue = ref(false);
useResizeObserver(list, ([entry]) => {
  if (entry) wideQueue.value = getComputedStyle(entry.target).getPropertyValue('--queue-channels').trim() === '1';
});
const showChannels = computed(() => !props.compact || wideQueue.value);
</script>

<template>
  <div class="directory min-w-0" :class="[compact ? 'queue' : view, { member: !admin }]"
    :data-gs="cards ? 'customers-gallery' : compact ? 'customers-queue' : desktop ? 'customers-table' : 'customers-mobile-list'">
    <div v-if="!compact && !cards" class="head text-xs font-medium text-ink-muted">
      <span>{{ t('workbench.customers.market') }}</span>
      <span>{{ t('workbench.customers.people') }}</span>
      <span v-if="admin">{{ t('workbench.customers.personal') }}</span>
      <span>{{ t('workbench.customers.companyChannels') }}</span>
      <span class="activity">{{ t('workbench.customers.follow.status') }}</span>
      <span class="updated">{{ t('workbench.customers.columns.updated') }}</span>
    </div>
    <TooltipProvider :delay-duration="140" :skip-delay-duration="250">
      <ul ref="list" :aria-busy="remaining > 0 || undefined" :aria-label="t('workbench.customers.companies')">
        <!-- Appending a frame of rows must not rebuild the cells already painted. -->
        <li v-for="{ row, subtitle, statusLabel, updated } in rows" :key="row.leadId"
          v-memo="[row, subtitle, statusLabel, updated, locale, compact, cards, desktop, admin, showChannels,
            progress.isLeadAllowed(row.leadId), progress.getLatestProgress(row.leadId),
            activeId === row.leadId, selected.has(row.leadId), admin && !row.restricted && previews.read(row.companyId)]"
          class="group entry cursor-pointer text-xs text-ink-secondary"
          :class="{ marked: activeId === row.leadId || (!compact && selected.has(row.leadId)) }"
          :aria-current="activeId === row.leadId ? 'true' : undefined"
          :data-gs="cards ? 'customer-gallery-card' : compact ? 'customer-queue-row' : desktop ? 'customer-table-row' : 'customer-mobile-card'"
          @click="emit('open', row)">
          <div class="identity flex min-w-0 items-center gap-2.5">
            <input v-if="!compact" type="checkbox" :checked="selected.has(row.leadId)" :aria-label="row.companyName"
              class="size-3.5 shrink-0 cursor-pointer accent-cta"
              :class="cards && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 checked:opacity-100 [@media(hover:none)]:opacity-100'" @click.stop
              @change="emit('select', row.leadId, ($event.target as HTMLInputElement).checked)" />
            <CompanyDualBadge class="emblem" :stable-id="row.companyId || row.leadId" :name="row.companyName" />
            <div class="company min-w-0 flex-1">
              <div class="name flex items-baseline gap-2">
                <button type="button" class="min-w-0 cursor-pointer truncate text-left text-sm leading-5 font-semibold text-ink-primary hover:text-brand-primary"
                  :title="row.companyName" data-gs="customer-row-drawer-btn" @click.stop="emit('open', row)">{{ row.companyName }}</button>
                <span v-if="row.domain && (row.country || cards)" class="domain truncate text-xs text-ink-secondary">{{ row.domain }}</span>
              </div>
              <div class="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-secondary">
                <CountryFlagSvg v-if="row.country" :iso="row.country" :label="subtitle" />
                <span v-if="row.country || (!cards && row.domain)" class="market-label max-w-[10rem] truncate" :title="subtitle">{{ subtitle }}</span>
                <span v-if="row.score !== null" class="rounded px-1.5 py-px font-mono font-medium tabular-nums"
                  :title="t('workbench.customers.columns.score')" :class="row.score >= 85 && !row.restricted ? 'border border-pine-border bg-pine-bg text-pine-ink' : 'bg-surface-subtle text-ink-secondary'">{{ row.score }}</span>
                <span v-else>{{ t('workbench.customers.scorePending') }}</span>
                <span class="inline-flex items-center gap-1" :class="row.restricted ? 'font-semibold text-cinnabar-ink' : 'followup-status'">
                  <Ban v-if="row.restricted" class="size-3" />
                  <span v-if="compact && !row.paused && progress.isLeadAllowed(row.leadId)" class="max-w-28 truncate rounded bg-brand-tint px-1 text-brand-ink">
                    {{ progress.getLatestProgress(row.leadId) ? t(leadWhatsAppStatusKey(progress.getLatestProgress(row.leadId)!.status)) : t('workbench.customers.follow.new') }}
                  </span>
                  <template v-else>{{ statusLabel }}</template>
                </span>
              </div>
            </div>
          </div>
          <CustomerAvatarStack class="people" :admin="admin" :count="row.people" :gallery="cards" :compact="compact"
            :preview="admin && !row.restricted ? previews.read(row.companyId) : undefined" />
          <div v-if="admin && showChannels" class="email">
            <span class="email-label mr-1 text-ink-muted">{{ t('workbench.customers.personal') }}</span>
            <CustomerContactMatrix :row="row" :admin="admin" email-only />
          </div>
          <CustomerContactMatrix v-if="showChannels" class="channels" :row="row" :admin="admin" />
          <div v-if="!compact" class="activity min-w-0">
            <LeadContactActions v-if="row.companyId && !row.paused && CONFIRMED_STATUSES.includes(row.status.toUpperCase())"
              compact :lead-id="row.leadId" :company-id="row.companyId" :allowed="progress.isLeadAllowed(row.leadId)"
              :latest="progress.getLatestProgress(row.leadId)" />
            <span v-else class="text-ink-muted">—</span>
          </div>
          <time v-if="!compact && !cards" class="updated text-xs whitespace-nowrap text-ink-secondary tabular-nums">{{ updated }}</time>
          <button v-if="!compact" type="button" class="detail grid size-7 cursor-pointer place-items-center rounded-md text-ink-muted hover:bg-brand-tint hover:text-brand-primary"
            :aria-label="t('workbench.customers.rowFullDetail')" :title="t('workbench.customers.rowFullDetail')"
            data-gs="customer-row-detail-btn" @click.stop="emit('profile', row)">
            <ArrowUpRight class="size-4" />
          </button>
        </li>
        <template v-if="cards">
          <li v-for="n in remaining" :key="'pending-' + n" class="h-24" aria-hidden="true" />
        </template>
        <li v-else-if="remaining" aria-hidden="true"
          :style="{ height: remaining * (compact ? 3.5 : desktop ? 3.75 : 6) + 'rem' }" />
      </ul>
    </TooltipProvider>
  </div>
</template>

<style scoped>
.directory { container-type: inline-size; }
.head, .entry { display: grid; align-items: center; gap: .625rem; padding: .75rem; }
.entry { transition: background-color 130ms, border-color 140ms, box-shadow 160ms; }
.entry:hover { background: var(--gs-bg-surface-hover); }
.entry.marked { --customer-row-bg: var(--gs-bg-row-selected); background: var(--gs-bg-row-selected); box-shadow: inset 3px 0 var(--gs-brand-vivid); }
.list .entry { border-bottom: 1px solid var(--gs-border-subtle); min-height: 3.75rem; padding-block: .4375rem; }
@container (min-width: 46rem) {
  /* Defer offscreen layout while keeping every company in the keyboard order. */
  .list .entry { content-visibility: auto; contain-intrinsic-block-size: auto calc(3.75rem - .875rem - 1px); }
}
.list .head { background: var(--gs-bg-surface-subtle); padding-block: .55rem; border-radius: .5rem; }
.head span:first-child { padding-left: 1.5rem; }
.list .head, .list .entry { grid-template-columns: minmax(0, 1fr) 7rem 5rem 6.5rem 8.75rem 1.75rem; }
.list.member :is(.head, .entry) { grid-template-columns: minmax(0, 1fr) 9rem 6.5rem 8.75rem 1.75rem; }
.domain, .updated, .list .email-label { display: none; }
@container (min-width: 65rem) {
  .list .head, .list .entry { grid-template-columns: minmax(0, 1fr) 10rem 6rem 7rem 10rem 5rem 1.75rem; }
  .list.member :is(.head, .entry) { grid-template-columns: minmax(0, 1fr) 10rem 7rem 10rem 5rem 1.75rem; }
  .list :is(.domain, .updated) { display: block; }
}
.gallery ul { display: grid; gap: .875rem; grid-template-columns: repeat(2, minmax(0, 1fr)); }
.gallery .entry { align-items: start; align-content: start; grid-template-rows: auto 1fr auto; grid-template-columns: minmax(0,1fr) auto auto; gap: .875rem .5rem; border: 1px solid var(--gs-border-default); border-radius: .875rem; padding: 1rem; }
.gallery .entry:hover { border-color: var(--gs-brand-border); box-shadow: 0 5px 18px rgb(51 78 135 / 0.06); }
.gallery .activity { grid-column: 1 / -1; min-height: 2.5rem; border-top: 1px solid var(--gs-border-subtle); padding-top: .375rem; }
.gallery .channels { grid-row: 3; }
.list .activity { min-height: 2.25rem; display: flex; align-items: center; }
.gallery .entry.marked { border-color: var(--gs-brand-vivid); box-shadow: var(--gs-shadow-warm-sm); }
.gallery .identity { grid-column: 1 / 3; }
.gallery .name { display: grid; gap: .125rem; }
.gallery .domain { display: block; }
.gallery .detail { grid-area: 1 / 3; }
.gallery .people { grid-column: 1 / -1; background: var(--gs-bg-surface-subtle); border-radius: .625rem; }
.gallery .channels { grid-column: 2 / 4; justify-self: end; }
@container (min-width: 70rem) {
  .gallery ul { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}
@container (max-width: 42rem) {
  .gallery ul { grid-template-columns: 1fr; }
}
@container (max-width: 46rem) {
  .list .head { display: none; }
  .list .entry, .list.member .entry { grid-template-columns: minmax(0, 1fr) auto; gap: .45rem; padding-inline: .375rem; }
  .list .activity { grid-column: 1 / -1; }
  .list .detail { grid-area: 1 / 2; justify-self: end; }
  .list .channels { grid-area: 2 / 2; justify-self: end; }
  .list .email-label { display: inline; }
  .list :is(.email, .people) { padding-left: 1.5rem; }
}
.queue .entry {
  scroll-margin-block: .625rem;
  grid-template-columns: auto minmax(0, 1fr) auto;
  gap: 0 .625rem;
  min-height: 3.5rem;
  padding: .3125rem .625rem;
  border: 1px solid transparent;
  border-radius: .625rem;
}
.queue .entry.marked {
  background: var(--gs-bg-row-selected);
  border-color: var(--gs-brand-border);
  box-shadow: inset 3px 0 var(--gs-brand-vivid);
}
.queue .identity, .queue .company { display: contents; }
.queue .emblem { grid-row: 1 / 3; width: 2rem; height: 2rem; }
.queue .name { grid-column: 2 / -1; }
.queue .people { margin-top: .25rem; white-space: nowrap; }
.queue :is(.email, .channels, .email-label), .queue .followup-status { display: none; }
@container (min-width: 26rem) {
  .queue .entry { grid-template-columns: minmax(0, 1fr) auto; column-gap: .75rem; }
  .queue .identity { display: flex; }
  .queue .emblem { grid-row: auto; }
  .queue .company { display: block; }
  .queue .people { margin-top: 0; }
  .queue .followup-status { display: inline-flex; }
}
@container (min-width: 34rem) {
  .queue .domain { display: block; }
}
@container (min-width: 44rem) {
  .directory ul { --queue-channels: 1; }
  .queue .entry { grid-template-columns: minmax(0, 32rem) 10rem 5.5rem 7rem; }
  .queue.member .entry { grid-template-columns: minmax(0, 32rem) 10rem 7rem; }
  .queue .email { display: block; }
  .queue .channels { display: inline-grid; }
}
@container (max-width: 22rem) {
  .queue .market-label { display: none; }
}
@container (max-width: 14rem) {
  .queue .entry { padding-inline: .375rem; column-gap: .375rem; }
  .queue .emblem { width: 1.75rem; height: 1.75rem; }
  .queue .people { gap: .25rem; }
  .queue .people :deep(.stack) { display: none; }
}
@media (prefers-reduced-motion: reduce) {
  .entry { transition: none; }
}
</style>
