<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import dayjs from 'dayjs';
import { useRouter } from 'vue-router';
import { useI18n } from 'vue-i18n';
import { memberCustomersApi } from '@/api/domains/customers';
import { leadWhatsAppStatusKey, type LeadWhatsAppProgressItem } from '@/api/domains/lead-whatsapp';
import LeadWhatsAppModal from '@/components/chat/LeadWhatsAppModal.vue';
import { GainIcon } from '@/components/visual';
import { toast } from '@/components/ui';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { CONFIRMED_STATUSES } from '@/domains/outreach/compose-handoff';
import { buildLeadEmailComposeRoute } from '@/domains/outreach/lead-compose';
import { useSessionStore } from '@/stores/session';
import { isUuid } from '@/utils/id';
import { restriction } from '../sourcing/lead-visibility';
import { useDeliverySelection } from './use-delivery-selection';

const props = defineProps<{
  leadId: string; companyId?: string | null; allowed: boolean; latest?: LeadWhatsAppProgressItem;
  compact?: boolean; dock?: boolean; emailDisabled?: boolean; chatDisabled?: boolean; contactId?: string;
}>();
const session = useSessionStore();
const router = useRouter();
const { t } = useI18n();
const open = ref(false);
const busy = ref(false);
const identity = () => JSON.stringify([session.sessionGeneration, props.leadId, props.companyId, props.contactId]);
const guard = useEntityGuard(identity);
const selected = useDeliverySelection(() => props.leadId, () => props.companyId ?? '');
const canChat = computed(() => !!props.companyId && props.allowed && !props.chatDisabled);
const chatLabel = computed(() => t(props.latest ? 'workbench.customers.follow.resume' : 'workbench.customers.follow.send'));
watch(canChat, allowed => { if (!allowed) open.value = false; }, { flush: 'sync' });
watch(identity, () => { open.value = false; busy.value = false; }, { flush: 'sync' });

// Never prefill a recipient from a list summary. Recheck the buyer and assignment
// on demand. The contact-specific composer in the full profile binds a destination.
async function begin(channel: 'chat' | 'email') {
  const user = session.snapshot;
  if (busy.value || user?.identityOnly || !user?.workspaceId || !user.userId || !props.companyId || !isUuid(props.leadId)) return;
  const current = guard('begin');
  const delivery = selected.value;
  busy.value = true;
  try {
    const lead = await memberCustomersApi.fetchLeadPackage(props.leadId);
    if (!current() || delivery !== selected.value) return;
    if (lead.lead_id !== props.leadId || lead.company?.canonical_company_id !== props.companyId ||
      !CONFIRMED_STATUSES.includes(lead.status) || restriction(lead) ||
      lead.memberContactAccess?.canAccessLead === false ||
      (!session.isAdmin && (!lead.memberContactAccess?.canAccessLead || lead.memberContactAccess.channelsRestrictedByAssignment))) {
      return toast.error(t('workbench.customers.follow.unavailable'));
    }
    if (channel === 'chat') {
      if (canChat.value) open.value = true;
      return;
    }
    if (props.emailDisabled) return;
    const route = buildLeadEmailComposeRoute({
      workspaceId: user.workspaceId, userId: user.userId, leadId: lead.lead_id,
      qualifiedLeadId: delivery || undefined, countryCode: lead.company.country ?? undefined, internalDraft: true,
    });
    if (!route) return toast.error(t('common.handoffExpired'));
    await router.push(route);
  } catch {
    if (current()) toast.error(t('workbench.customers.follow.unavailable'));
  } finally {
    if (current()) busy.value = false;
  }
}
</script>

<template>
  <div v-if="companyId && isUuid(leadId) && !session.isIdentityOnly"
    class="flex min-w-0 items-center gap-1 text-xs" :class="dock ? 'text-white' : 'text-brand-ink'" @click.stop>
    <button v-if="canChat" type="button" :disabled="busy" :title="chatLabel" :aria-label="chatLabel"
      :class="compact && (latest?.status === 'replied' || latest?.status === 'incoming' ? 'bg-pine-bg text-pine-ink' :
        latest?.status === 'failed' || latest?.status === 'unknown' ? 'bg-cinnabar-bg text-cinnabar-ink' : 'bg-brand-tint')"
      class="inline-flex min-h-8 min-w-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 hover:bg-current/10"
      data-gs="lead-open-whatsapp" @click="begin('chat')">
      <GainIcon name="whatsapp" :size="16" class="shrink-0" />
      <span v-if="compact" class="min-w-0 truncate text-left">
        {{ latest ? t(leadWhatsAppStatusKey(latest.status)) : t('workbench.customers.follow.new') }}
        <time v-if="latest?.at && dayjs(latest.at).isValid()" class="block text-[11px] text-ink-muted">{{ dayjs(latest.at).format('MM/DD HH:mm') }}</time>
      </span>
      <span v-else>{{ chatLabel }}</span>
    </button>
    <button v-if="!emailDisabled" type="button" :disabled="busy" :title="t('workbench.customers.follow.email')"
      class="inline-flex min-h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg px-1.5 hover:bg-current/10"
      data-gs="lead-write-email" @click="begin('email')">
      <GainIcon name="email" :size="16" /><span :class="compact && 'sr-only'">{{ t('workbench.customers.follow.email') }}</span>
    </button>
    <LeadWhatsAppModal v-if="open && canChat" v-model:open="open" :lead-id="leadId" :preferred-contact-id="contactId" />
  </div>
</template>
