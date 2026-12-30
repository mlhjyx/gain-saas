import { useMutation, useQueryClient } from '@tanstack/vue-query';
import { computed } from 'vue';
import { useI18n } from 'vue-i18n';
import { adminCustomersApi } from '@/api/domains/customers-admin';
import { ApiError } from '@/api/http';
import { queryKeys } from '@/api/query-keys';
import { toast } from '@/components/ui';
import { useEntityGuard } from '@/composables/useEntityGuard';
import { useSessionStore } from '@/stores/session';
import { isUnknownOutcomeError } from '@/utils/id';
import { pointActions, type ProfileContact } from './customer-presentation';

export function useContactVerification(
  companyId: () => string | undefined,
  selected: () => ProfileContact | undefined,
) {
  const session = useSessionStore();
  const client = useQueryClient();
  const { t } = useI18n();
  const guard = useEntityGuard(() => JSON.stringify([companyId(), selected()?.id]));
  const mutation = useMutation({
    retry: false,
    mutationFn: async ({ pointId, company, current }: {
      pointId: string; company: string; current: () => boolean;
    }) => {
      const contact = selected();
      const point = contact?.contactPoints?.find(item => item.id === pointId);
      if (!current() || !session.isAdmin || !contact || !point || !pointActions(contact, point).canVerify) return;
      const generation = session.sessionGeneration;
      try {
        const result = await adminCustomersApi.verifyContactPoint(pointId);
        if (!current()) return;
        // The persisted address status can differ from this check's verdict.
        const status = result?.id === pointId ? result.verification?.status ?? result.status : undefined;
        if (status === 'VALID') toast.success(t('workbench.detail.verifyPointSuccess'));
        else if (status === 'BLOCKED') toast.info(t('workbench.customers.verifyBlocked'));
        else if (status) toast.info(t('workbench.customers.verifyInconclusive'));
        else toast.info(t('workbench.customers.verifyUnknown'));
      } catch (err) {
        if (current()) toast.error(isUnknownOutcomeError(err) ? t('workbench.customers.verifyUnknown')
          : err instanceof ApiError ? err.message : t('workbench.detail.verifyPointFailed'));
      } finally {
        // Only the freshly loaded permission and suppression data can enable outreach.
        if (session.isAdmin && session.sessionGeneration === generation) {
          await client.invalidateQueries({ queryKey: queryKeys.customers.canonicalDetail(company), exact: true });
        }
      }
    },
  });
  const verifyingPointId = computed(() => mutation.isPending.value && mutation.variables.value?.company === companyId()
    ? mutation.variables.value?.pointId ?? null : null);
  function verifyPoint(pointId: string) {
    const company = companyId();
    if (company && !verifyingPointId.value) mutation.mutate({ company, pointId, current: guard('verify') });
  }
  return { verifyingPointId, verifyPoint };
}
