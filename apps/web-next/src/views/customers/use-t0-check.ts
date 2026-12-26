import { computed, ref, watch, type Ref } from 'vue';
import { useI18n } from 'vue-i18n';
import { ApiError } from '@/api/http';
import { customersApi } from '@/api/domains/customers';
import type { LeadPackageData } from '@/api/domains/customers-member';
import { toast } from '@/components/ui';
import { buyerEligible, sanctionsHeld } from '@/domains/customers/lead-eligibility';
import { useSessionStore } from '@/stores/session';
import { channelDecisions } from './compliance-gates';

export function useT0Check(leadId: Ref<string>, companyId: Ref<string>, lead: Ref<LeadPackageData | undefined>,
  country: Ref<string | null | undefined>, open?: Ref<boolean>) {
  const session = useSessionStore();
  const { t } = useI18n();
  const t0CheckResult = ref<Record<string, unknown> | null>(null);
  const checking = ref(false);
  const deniedChannels = computed(() => channelDecisions(t0CheckResult.value).filter(item => item.blocked));
  const lookupEligible = computed(() => {
    const pkg = lead.value;
    return buyerEligible(pkg) && pkg?.fit?.verdict === 'match' &&
      (!pkg.fit.buyerVerification || pkg.fit.buyerContactEligible === true) &&
      (session.isAdmin || pkg.memberContactAccess?.canAccessLead === true);
  });
  let sequence = 0;
  watch([leadId, companyId, country, () => open?.value], () => {
    ++sequence;
    t0CheckResult.value = null;
    checking.value = false;
  }, { flush: 'sync' });

  async function checkEligibility() {
    if (!leadId.value || checking.value) return;
    const entityId = leadId.value;
    const generation = session.sessionGeneration;
    const seq = ++sequence;
    const current = () => entityId === leadId.value && seq === sequence && session.sessionGeneration === generation;
    t0CheckResult.value = null;
    checking.value = true;
    try {
      const result = await customersApi.checkT0Eligibility({
        leadId: leadId.value, countryCode: country.value || undefined,
        leadStatus: lead.value?.status, sanctionsHold: sanctionsHeld(lead.value?.sanctions?.status),
      });
      if (!current()) return;
      t0CheckResult.value = result;
      toast.success(t('workbench.compliance.recheckSuccess'));
    } catch (err) {
      if (current()) toast.error(err instanceof ApiError ? err.message : t('workbench.compliance.recheckFailed'));
    } finally {
      if (current()) checking.value = false;
    }
  }
  return { checkEligibility, checking, t0CheckResult, deniedChannels, lookupEligible };
}
