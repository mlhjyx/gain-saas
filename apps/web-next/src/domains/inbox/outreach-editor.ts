import { computed, ref, shallowRef, watch } from 'vue';
import { useI18n } from 'vue-i18n';
import { outreach, type CopyReview, type DraftHandoff, type OutreachRow } from '@/api/domains/inbox-outreach';
import { sourcingApi } from '@/api/domains/sourcing';
import type { LeadListItem } from '@/api/domains/customers';
import { CONFIRMED_STATUSES, isConfirmedRecommendedLead } from '@/domains/outreach/compose-handoff';
import { useSessionStore } from '@/stores/session';
import { formatError } from '@/utils/api-error';
import { deliveryFields, usableSource } from './outreach-policy';

export function useOutreachEditor() {
  const { t } = useI18n();
  const session = useSessionStore();
  const generation = session.sessionGeneration;
  let revision = 0;
  const original = shallowRef<OutreachRow>();
  const leads = shallowRef<LeadListItem[]>([]);
  const leadId = ref('');
  const cursor = ref<string>();
  const status = ref('QUALIFIED');
  const binding = ref(false);
  const subject = ref('');
  const body = ref('');
  const address = ref('');
  const handoff = shallowRef<DraftHandoff>();
  const recipient = ref(-1);
  const confirmed = ref(false);
  const review = shallowRef<CopyReview>();
  const error = ref('');
  const loading = ref(false);
  const source = computed(() => {
    const h = handoff.value;
    if (!h || !original.value || !session.workspaceId || h.leadId !== leadId.value ||
        !usableSource(original.value, h, session.workspaceId, session.isAdmin)) return null;
    return h;
  });
  const fields = computed(() => {
    const row = original.value;
    if (!row || loading.value || !body.value.trim() || !subject.value.trim()) return null;
    const text = { subject: subject.value.trim(), body: body.value.trim() };
    if (!binding.value && !row.followupTouch && address.value.trim()) {
      return {
        origin: 'unbound', recipientEmail: address.value.trim(), ...text,
        ...(row.companyName ? { companyName: row.companyName } : {}),
        ...(row.countryCode ? { countryCode: row.countryCode } : {}),
      };
    }
    if (!source.value || (review.value && review.value.review.allowed !== true)) return null;
    const bound = deliveryFields(source.value, recipient.value, confirmed.value);
    // Omitting attachments retains the existing manifest under the server's stale-evidence check.
    return bound && { ...text, ...bound, ...(review.value ? { evidenceDraftId: review.value.evidenceDraftId } : {}) };
  });

  function resetTarget() {
    revision++;
    loading.value = false;
    error.value = '';
    handoff.value = undefined;
    recipient.value = -1;
    confirmed.value = false;
    review.value = undefined;
  }
  function close() {
    resetTarget();
    original.value = undefined;
    leads.value = [];
    leadId.value = subject.value = body.value = address.value = '';
    cursor.value = undefined;
  }
  function begin(row: OutreachRow, suggestedId: string | null, qualifiedId?: string | null) {
    close();
    original.value = row;
    subject.value = row.subject;
    body.value = row.body;
    address.value = row.recipientEmail;
    status.value = 'QUALIFIED';
    leadId.value = row.followupTouch?.delivery.leadId ?? suggestedId ?? '';
    binding.value = !!leadId.value;
    if (!row.followupTouch && qualifiedId !== undefined && (!suggestedId || !qualifiedId)) {
      error.value = t('outreach.changed');
      return;
    }
    if (leadId.value) void selectLead(leadId.value, row.followupTouch?.delivery.qualifiedLeadId ?? qualifiedId ?? undefined);
  }
  async function load<T>(read: () => Promise<T>, receive: (result: T) => void) {
    const ticket = ++revision;
    const live = () => revision === ticket && session.sessionGeneration === generation;
    loading.value = true;
    error.value = '';
    try {
      const result = await read();
      if (live()) receive(result);
    } catch (err) {
      if (live()) error.value = formatError(err, t('outreach.unavailable'));
    } finally {
      if (live()) loading.value = false;
    }
  }
  function listLeads(next = false) {
    if (!next) {
      resetTarget();
      leads.value = [];
      leadId.value = '';
      cursor.value = undefined;
    }
    return load(() => sourcingApi.listLeads({
      queue: 'recommended', status: status.value, limit: 50, cursor: cursor.value,
    }), page => {
      leads.value = [...leads.value, ...page.data.filter(isConfirmedRecommendedLead)];
      cursor.value = page.page?.nextCursor ?? undefined;
    });
  }
  function toggleBinding() {
    resetTarget();
    if (binding.value) void listLeads();
  }
  function selectLead(id: string, qualifiedId?: string) {
    resetTarget();
    leadId.value = id;
    if (!id) return;
    // by-lead verifies the real queue, assignment, DNC and current delivery on the server.
    return load(() => outreach.handoff(id, qualifiedId), result => {
      if (result.leadId !== id || (qualifiedId && result.selected?.qualifiedLeadId !== qualifiedId) ||
          (!qualifiedId && result.issue === null && result.options.length !== 1)) {
        error.value = t('outreach.changed');
        return;
      }
      handoff.value = result;
      const row = original.value;
      if (row?.followupTouch && source.value) {
        recipient.value = result.candidates.findIndex(c => c.email === row.recipientEmail &&
          c.contactRef === row.contactRef && c.contactPointId === row.contactPointId);
      }
    });
  }
  function reviewText() {
    const h = source.value;
    const text = body.value.trim();
    if (!h?.source || !text || loading.value) return;
    const { sellerCompanyId, productRefs } = h.source;
    const ids = productRefs.length ? productRefs.map(p => p.offeringId) : h.legacyOfferingIds;
    return load(() => outreach.review(sellerCompanyId, ids, text), result => {
      if (text === body.value.trim()) review.value = result;
    });
  }
  watch([subject, body], () => { review.value = undefined; }, { flush: 'sync' });
  watch(recipient, () => { confirmed.value = false; }, { flush: 'sync' });
  return { leads, leadId, status, cursor, binding, subject, body, address, handoff, recipient, confirmed,
    review, error, loading, source, fields, begin, close, listLeads, toggleBinding, selectLead, reviewText, statuses: CONFIRMED_STATUSES };
}
