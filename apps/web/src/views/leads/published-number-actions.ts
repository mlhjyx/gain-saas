import type { CompanyPublishedNumber, LeadPackage } from '#/api/gainos';
import type {
  PublishedNumberAction,
  PublishedNumberActionInput,
  PublishedNumberActionVerdict,
  T0TouchChannel,
} from '@gain-saas/shared';

import { h, shallowReactive, watch } from 'vue';
import { useUserStore } from '@vben/stores';
import { publishedNumberActionValue } from '@gain-saas/shared';
import { Modal } from 'ant-design-vue';

import { gainosApi } from '#/api/gainos';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
import { newAttemptId } from '#/utils/attempt-id';
import { copyText } from '#/utils/clipboard';

import { hasPublicContactAccess, safePublicUrl } from './public-contact-paths';

export function t0TouchChannelLabel(channel: T0TouchChannel): string {
  if (channel === 'mailto' || channel === 'linkedin' || channel === 'whatsapp' || channel === 'form') {
    return $t(`gainos.leads.t0.channel.${channel}`);
  }
  return $t(`gainosPublishedActions.channel.${channel}`);
}

export function publishedNumberActionReason(reason: PublishedNumberActionVerdict): string {
  return reason.allowed ? '' : $t(`gainosPublishedActions.reason.${reason.reasonCode}`);
}

export function publishedNumberActionAvailable(
  lead: LeadPackage,
  row: CompanyPublishedNumber,
  action: PublishedNumberAction,
): boolean {
  return hasPublicContactAccess(lead) && row.companyId.toLowerCase() === lead.company.canonical_company_id.toLowerCase() &&
    !row.review && row.outreachMode === 'MANUAL_DIRECT' && !row.suppression.suppressed &&
    (row.publishedCategory !== 'UNVERIFIED' || Boolean(safePublicUrl(row.sourceUrl))) &&
    publishedNumberActionValue(row, action) !== null;
}

export async function checkPublishedNumberAction(
  lead: LeadPackage,
  row: CompanyPublishedNumber,
  action: PublishedNumberAction,
): Promise<PublishedNumberActionVerdict> {
  const target = publishedNumberActionValue(row, action);
  if (!target || !publishedNumberActionAvailable(lead, row, action)) {
    return { allowed: false, reasonCode: 'SUPPRESSED' };
  }
  try {
    return await checkCurrentAction(lead.lead_id, { id: row.id, action, target });
  } catch {
    return { allowed: false, reasonCode: 'DNC_UNAVAILABLE' };
  }
}

async function checkCurrentAction(
  leadId: string,
  publishedNumber: PublishedNumberActionInput,
): Promise<PublishedNumberActionVerdict> {
  const receipt = await gainosApi.checkT0Outreach({ leadId, publishedNumber });
  if (receipt?.blockedAll === false && receipt.publishedNumberAction?.allowed === true) {
    return { allowed: true };
  }
  const verdict = receipt?.publishedNumberAction;
  return verdict?.allowed === false ? verdict : { allowed: false, reasonCode: 'DNC_UNAVAILABLE' };
}

function confirmSource(sourceUrl: string, rawLabel: string | null, isCurrent: () => boolean): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (confirmed: boolean) => {
      stop();
      resolve(confirmed);
    };
    const modal = Modal.confirm({
      title: $t('gainosPublishedActions.confirmTitle'),
      content: h('div', [
        h('p', $t('gainosPublishedActions.confirmText')),
        rawLabel ? h('p', rawLabel) : null,
        h('a', { href: safePublicUrl(sourceUrl), target: '_blank', rel: 'noopener noreferrer' },
          $t('gainosPublishedActions.sourceLink')),
      ]),
      okText: $t('gainosPublishedActions.confirmAction'),
      cancelText: $t('gainosPublishedActions.cancelAction'),
      onOk: () => finish(true),
      onCancel: () => finish(false),
    });
    const stop = watch(isCurrent, (current) => {
      if (current) return;
      modal.destroy();
      finish(false);
    }, { flush: 'sync' });
  });
}

type PendingReceipt = {
  performed: true;
  recorded: false;
  action: PublishedNumberAction;
  terminal?: 400 | 403 | 404 | 409;
  dismiss: () => void;
  retry: () => Promise<boolean>;
};

type NumberResult =
  | { performed: false; recorded: false; reason: 'blocked' | 'cancelled' | 'failed' | 'stale' }
  | { performed: true; recorded: true }
  | PendingReceipt;

// Keep the original payload in memory only, scoped to this signed-in user.
const queues = new WeakMap<object, { pending: Map<string, PendingReceipt>; active: Set<string> }>();
function queueFor(owner: object) {
  let queue = queues.get(owner);
  if (!queue) {
    queue = { pending: shallowReactive(new Map<string, PendingReceipt>()), active: new Set<string>() };
    queues.set(owner, queue);
  }
  return queue;
}

export function pendingNumberReceipt(leadId: string, numberId: string) {
  const owner = useUserStore().userInfo;
  return owner ? queueFor(owner).pending.get(leadId.toLowerCase() + '/' + numberId.toLowerCase()) : undefined;
}

function stopped(reason: 'blocked' | 'cancelled' | 'failed' | 'stale'): NumberResult {
  return { performed: false, recorded: false, reason };
}

export async function performPublishedNumberAction(
  lead: LeadPackage,
  row: CompanyPublishedNumber,
  action: PublishedNumberAction,
  isCurrent: () => boolean = () => true,
): Promise<NumberResult> {
  const store = useUserStore();
  const owner = store.userInfo;
  if (!owner) return stopped('stale');
  const location = window.location.href;
  const leadId = lead.lead_id;
  const { channel, id, rawLabel, sourceUrl } = row;
  const target = publishedNumberActionValue(row, action);
  const { pending: queue, active } = queueFor(owner);
  const key = leadId.toLowerCase() + '/' + id.toLowerCase();
  const stillCurrent = () => store.userInfo === owner && lead.lead_id === leadId &&
    row.id === id && row.channel === channel && row.sourceUrl === sourceUrl && isCurrent() && window.location.href === location &&
    publishedNumberActionAvailable(lead, row, action) && publishedNumberActionValue(row, action) === target;
  if (!target || !stillCurrent()) return stopped('stale');
  const pending = queue.get(key);
  if (pending) return pending;

  if (active.has(key)) return stopped('blocked');
  active.add(key);

  // Reserve a blank tab during the user gesture so async checks cannot turn
  // a valid HTTPS action into a blocked popup. It stays blank until approval.
  let popup: Window | null = null;
  let performed = false;
  try {
    let confirmedSourceUrl: string | undefined;
    if (row.publishedCategory === 'UNVERIFIED') {
      if (!sourceUrl || !await confirmSource(sourceUrl, rawLabel, stillCurrent)) return stopped('cancelled');
      if (!stillCurrent()) return stopped('stale');
      confirmedSourceUrl = sourceUrl;
    }

    if (action === 'open' && target.startsWith('https://')) {
      popup = window.open('', '_blank');
      if (!popup) {
        feedback.message.error($t('gainosPublishedActions.popupBlocked'));
        return stopped('blocked');
      }
      popup.opener = null;
    }
    const publishedNumber = { id, action, target, confirmedSourceUrl };
    const verdict = await checkCurrentAction(leadId, publishedNumber);
    if (!stillCurrent()) return stopped('stale');
    if (!verdict.allowed) {
      feedback.message.warning(publishedNumberActionReason(verdict));
      return stopped('blocked');
    }

    const payload = Object.freeze({
      actionId: newAttemptId(),
      leadId,
      channel,
      publishedNumber: Object.freeze(publishedNumber),
      outcome: action === 'open' ? 'OPENED' as const : 'COPIED' as const,
    });
    if (action === 'copy') {
      await copyText(target);
      if (stillCurrent()) feedback.message.success($t('gainosUi2.numberReceipt.copied'));
    } else if (popup) {
      if (popup.closed) return stopped('cancelled');
      popup.location.replace(target);
    } else {
      window.location.href = target;
    }
    performed = true;

    let saving: Promise<boolean> | undefined;
    let saved = false;
    let dismissed = false;
    const result = shallowReactive<PendingReceipt>({
      performed: true, recorded: false, action, retry,
      dismiss() {
        if (store.userInfo !== owner || !result.terminal || queue.get(key) !== result) return;
        dismissed = true;
        queue.delete(key);
      },
    });
    async function save(): Promise<boolean> {
      if (store.userInfo !== owner || dismissed || result.terminal) return false;
      try {
        const receipt = await gainosApi.recordT0Touch(payload);
        saved = Boolean(receipt?.id) && receipt.leadId?.toLowerCase() === leadId.toLowerCase() &&
          receipt.channel === channel && receipt.outcome === payload.outcome;
        if (saved) queue.delete(key);
      } catch (error) {
        // A lost response may already have committed. Only replay this payload.
        const status = (error as { response?: { status?: number } } | null)?.response?.status;
        if (status === 400 || status === 403 || status === 404 || status === 409) {
          result.terminal = status;
        }
      }
      return saved;
    }
    function retry(): Promise<boolean> {
      if (saved) return Promise.resolve(true);
      return saving ??= save().finally(() => { saving = undefined; });
    }
    if (await retry()) return { performed: true, recorded: true };
    queue.set(key, result);
    if (stillCurrent()) feedback.message.error($t('gainosPublishedActions.auditFailed'));
    return result;
  } catch {
    if (stillCurrent()) feedback.message.error($t('gainosPublishedActions.actionFailed'));
    return stopped('failed');
  } finally {
    active.delete(key);
    if (!performed) popup?.close();
  }
}
