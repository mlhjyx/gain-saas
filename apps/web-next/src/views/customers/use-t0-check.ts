import { computed, ref, shallowReactive, watch, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ApiError } from '@/api/http';
import { customersApi } from '@/api/domains/customers';
import type { LeadPackageData } from '@/api/domains/customers-member';
import { toast } from '@/components/ui';
import { buyerEligible, sanctionsHeld } from '@/domains/customers/lead-eligibility';
import { useSessionStore } from '@/stores/session';
import { channelDecisions } from './compliance-gates';

interface T0Entry {
  generation: number;
  contactRef?: string;
  companyId: string;
  countryCode?: string;
  leadStatus?: string;
  sanctionsHold: boolean;
  result: Record<string, unknown> | null;
}

export function useT0Check(leadId: Ref<string>, companyId: Ref<string>, lead: Ref<LeadPackageData | undefined>,
  country: Ref<string | null | undefined>, open?: Ref<boolean>,
  target?: Ref<{ contactRef?: string; companyName?: string }>) {
  const session = useSessionStore();
  const { t } = useI18n();
  const checks = () => session.sessionResource('t0-check-cache', () => shallowReactive(new Map<string, T0Entry>()));
  const cacheKey = computed(() => JSON.stringify([leadId.value, target?.value.contactRef ?? null]));
  const leadStatus = computed(() => lead.value?.status);
  const sanctionsHold = computed(() => sanctionsHeld(lead.value?.sanctions?.status));
  const t0CheckResult = computed(() => {
    const generation = session.sessionGeneration;
    const entry = checks().get(cacheKey.value);
    if (!entry || entry.generation !== generation || entry.companyId !== companyId.value ||
      entry.countryCode !== (country.value || undefined)) return null;
    // Company-only detail may lack the lead package that the drawer already checked.
    if (entry.contactRef !== target?.value.contactRef) return null;
    if (lead.value && (entry.leadStatus !== leadStatus.value || entry.sanctionsHold !== sanctionsHold.value)) return null;
    return entry.result;
  });
  const checking = ref(false);
  const deniedChannels = computed(() => channelDecisions(t0CheckResult.value).filter(item => item.blocked));
  const lookupEligible = computed(() => {
    const pkg = lead.value;
    return buyerEligible(pkg) && pkg?.fit?.verdict === 'match' &&
      (!pkg.fit.buyerVerification || pkg.fit.buyerContactEligible === true) &&
      (session.isAdmin || pkg.memberContactAccess?.canAccessLead === true);
  });
  let sequence = 0;
  watch([leadId, companyId, country, leadStatus, sanctionsHold, () => target?.value, () => open?.value, () => session.sessionGeneration], () => {
    ++sequence;
    checking.value = false;
  }, { flush: 'sync' });

  async function checkEligibility() {
    if (!leadId.value || checking.value) return;
    const entityId = leadId.value;
    const generation = session.sessionGeneration;
    const seq = ++sequence;
    const current = () => entityId === leadId.value && seq === sequence && session.sessionGeneration === generation;
    const payload = {
      leadId: entityId, countryCode: country.value || undefined,
      leadStatus: leadStatus.value, sanctionsHold: sanctionsHold.value,
    };
    const cache = checks();
    const key = cacheKey.value;
    const previous = cache.get(key);
    const pending = { ...payload, contactRef: target?.value.contactRef, generation, companyId: companyId.value, result: null };
    // A newer review in another mounted view supersedes this request immediately.
    cache.set(key, pending);
    checking.value = true;
    try {
      const result = await customersApi.checkT0Eligibility({ ...payload, ...target?.value });
      if (!current() || cache.get(key) !== pending) return;
      cache.set(key, { ...pending, result });
      toast.success(t('workbench.compliance.recheckSuccess'));
    } catch (err) {
      if (current() && cache.get(key) === pending) toast.error(err instanceof ApiError ? err.message : t('workbench.compliance.recheckFailed'));
    } finally {
      if (cache.get(key) === pending) {
        if (previous?.result) cache.set(key, previous);
        else cache.delete(key);
      }
      if (current()) checking.value = false;
    }
  }
  return { checkEligibility, checking, t0CheckResult, deniedChannels, lookupEligible };
}
