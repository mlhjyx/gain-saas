<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { httpGet } from '@/api/http';
import EntityAvatar from '@/assets/brand/EntityAvatar.vue';
import { useSessionStore } from '@/stores/session';
import { isUuid } from '@/utils/id';

const props = defineProps<{ leadId: string; compact?: boolean }>();
const emit = defineEmits<{ expand: [] }>();
const { t } = useI18n();
const session = useSessionStore();
const rows = shallowRef<{ contactId: string; fullName: string; avatarUrl: string | null }[]>([]);
const generation = session.sessionGeneration;
const leadId = computed(() =>
  session.sessionGeneration === generation &&
  session.snapshot?.role === 'member' && !session.isIdentityOnly && session.workspaceId && isUuid(props.leadId)
    ? props.leadId.toLowerCase()
    : null,
);
defineExpose({ count: computed(() => rows.value.length) });
let pending: AbortController | undefined;

function clear() {
  pending?.abort();
  pending = undefined;
  rows.value = [];
}

async function refresh() {
  clear();
  const id = leadId.value;
  if (!id || document.visibilityState !== 'visible') return;
  const request = new AbortController();
  pending = request;
  const base = `/api/employees/customers/${id}`;
  try {
    const response = await httpGet<{ data?: { leadId?: unknown; contacts?: unknown } }>(
      base + '/contact-avatars',
      { signal: request.signal, noStore: true, rawEnvelope: true, deferRecovery: true },
    );
    if (pending !== request || leadId.value !== id || response?.data?.leadId !== id || !Array.isArray(response.data.contacts)) return;
    const people = new Map<string, typeof rows.value[number]>();
    const conflicts = new Set<string>();
    for (const row of response.data.contacts) {
      if (!row || !isUuid(row.contactId) || !isUuid(row.qualifiedLeadId) || !isUuid(row.contactPointId) ||
          typeof row.fullName !== 'string' || !row.fullName.trim()) continue;

      const prefix = `${base}/deliveries/${row.qualifiedLeadId}/contact-avatars/${row.contactId}/${row.contactPointId}/`;
      const url = row.avatarUrl;
      if (url !== null && (typeof url !== 'string' || !url.startsWith(prefix) || !isUuid(url.slice(prefix.length)))) {
        conflicts.add(row.contactId);
        continue;
      }
      const previous = people.get(row.contactId);
      if (previous && (previous.fullName !== row.fullName || previous.avatarUrl !== url)) {
        conflicts.add(row.contactId);
        continue;
      }
      people.set(row.contactId, { contactId: row.contactId, fullName: row.fullName, avatarUrl: url });
    }
    rows.value = [...people.values()].filter(row => !conflicts.has(row.contactId));
  } catch {
    // A failed authorization read leaves this optional panel empty.
  } finally {
    if (pending === request) pending = undefined;
  }
}

watch([leadId, () => session.sessionGeneration], refresh, { flush: 'sync' });
onMounted(() => {
  window.addEventListener('focus', refresh);
  window.addEventListener('pagehide', clear);
  window.addEventListener('pageshow', onPageShow);
  document.addEventListener('visibilitychange', refresh);
  void refresh();
});
function onPageShow(event: PageTransitionEvent) {
  if (event.persisted) void refresh();
}
onBeforeUnmount(() => {
  window.removeEventListener('focus', refresh);
  window.removeEventListener('pagehide', clear);
  window.removeEventListener('pageshow', onPageShow);
  document.removeEventListener('visibilitychange', refresh);
  clear();
});
</script>

<template>
  <section v-if="rows.length" class="space-y-2" data-gs="employee-contact-avatars">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <h3 class="text-sm font-semibold text-ink-primary">
        {{ t('workbench.detail.assignedContacts') }}
        <span class="ml-1 rounded-full bg-surface-subtle px-2 py-0.5 text-xs text-ink-secondary tabular-nums">{{ rows.length }}</span>
      </h3>
      <button v-if="compact && rows.length > 2" type="button" class="min-h-8 cursor-pointer text-xs text-brand-primary"
        @click="emit('expand')">{{ t('workbench.common.viewAll') }} ({{ rows.length }})</button>
    </div>
    <ul class="gs-clean-list">
      <li v-for="row in compact ? rows.slice(0, 2) : rows" :key="row.contactId" class="flex min-w-0 items-center gap-3 py-2.5 text-sm">
        <span class="shrink-0 rounded-full ring-1 ring-border-default">
          <EntityAvatar :key="row.avatarUrl ?? row.contactId" kind="person" size="md" :name="row.fullName" :src="row.avatarUrl" />
        </span>
        <span class="min-w-0 font-medium text-ink-primary [overflow-wrap:anywhere]">{{ row.fullName }}</span>
      </li>
    </ul>
  </section>
</template>
