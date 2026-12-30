<script setup lang="ts">
import { computed, ref } from 'vue';
import { ChevronRight, UserRoundSearch, UsersRound } from '@lucide/vue';
import { useI18n } from 'vue-i18n';
import ContactAvatar from '@/components/customers/ContactAvatar.vue';
import CustomerHint from './CustomerHint.vue';
import type { CustomerPreview } from './customer-previews';

const props = defineProps<{ preview?: CustomerPreview; count: number; gallery?: boolean; compact?: boolean; admin: boolean }>();
const { t } = useI18n();
const selected = ref('');
const people = computed(() => props.admin ? props.preview?.people ?? [] : []);
const main = computed(() => people.value.find(p => p.id === selected.value) ?? people.value[0]);
const total = computed(() => props.admin && props.preview ? props.preview.total : props.count);
</script>

<template>
  <div class="flex min-w-0 items-center gap-2 text-xs text-ink-secondary"
    :class="gallery && (main ? 'min-h-20 flex-wrap p-3.5' : 'min-h-0 justify-between px-3 py-2.5')">
    <div v-if="gallery && main" class="flex min-w-0 flex-1 basis-36 items-center gap-3">
      <ContactAvatar :key="main.id" :person="{ ...main, contactId: main.id }" :expected-id="main.id" fallback="" size="lg" />
      <div class="min-w-0">
        <p class="truncate text-sm font-semibold text-ink-primary">{{ main.fullName }}</p>
        <p v-if="main.title" class="truncate text-ink-muted">{{ main.title }}</p>
      </div>
    </div>
    <div v-if="people.length && (!gallery || people.length > 1)" class="stack relative h-7 shrink-0"
      :style="{ width: 28 + (people.length - 1) * (gallery ? 31 : 24) + 'px' }" :class="{ gallery }">
      <CustomerHint v-for="(person, i) in people" :key="person.id" :title="person.fullName" :detail="person.title">
        <button type="button"
          class="face absolute top-0 left-0 grid size-7 cursor-pointer place-items-center rounded-full bg-[var(--face-surface)] ring-2 ring-[var(--face-surface)]"
          :style="{ '--i': i }" :aria-label="person.fullName" :aria-pressed="gallery ? main?.id === person.id : undefined"
          @mouseenter="selected = person.id" @focus="selected = person.id"
          @click="gallery && ($event.stopPropagation(), selected = person.id)">
          <ContactAvatar :person="{ ...person, contactId: person.id }" :expected-id="person.id" fallback="" size="xs" />
        </button>
      </CustomerHint>
    </div>
    <div v-if="!compact || total" class="flex min-w-0 items-center gap-2">
      <component v-if="!main && (gallery || total)" :is="total ? UsersRound : UserRoundSearch" class="size-4 shrink-0" :stroke-width="1.75" />
      <span class="tabular-nums">
        {{ total ? (compact || main ? total : t('workbench.customers.peopleCount', { count: total }, total)) : t('workbench.customers.needsPeople') }}
      </span>
    </div>
    <span v-if="gallery && !main" class="inline-flex items-center gap-0.5" :class="admin && 'text-brand-primary'">
      {{ t(admin ? 'workbench.customers.openPeople' : 'workbench.customers.memberRedactedHint') }}
      <ChevronRight v-if="admin" class="size-3.5 shrink-0" />
    </span>
  </div>
</template>

<style scoped>
.face { --face-surface: var(--customer-row-bg, var(--gs-bg-surface)); z-index: calc(3 - var(--i)); transform: translateX(calc(var(--i) * 19px)); }
.stack:not(.gallery):is(:hover, :focus-within) .face { transform: translateX(calc(var(--i) * 24px)); }
.stack:not(.gallery) .face:is(:hover, :focus-visible) { z-index: 8; transform: translateX(calc(var(--i) * 24px)) translateY(-2px) scale(1.08); }
.gallery .face { transform: translateX(calc(var(--i) * 31px)); }
.gallery .face[aria-pressed=true] { outline: 2px solid var(--gs-brand-vivid); }
@media (prefers-reduced-motion: no-preference) {
  .face { transition: transform 165ms cubic-bezier(.2,.85,.3,1.08); }
}
</style>
