import type { CompanyPublishedNumber, LeadPackage } from '#/api/gainos';
import type {
  PublishedNumberAction,
  PublishedNumberActionInput,
  PublishedNumberActionVerdict,
  T0TouchChannel,
} from '@gain-saas/shared';

import { h, watch } from 'vue';
import { publishedNumberActionValue } from '@gain-saas/shared';
import { Modal } from 'ant-design-vue';

import { gainosApi } from '#/api/gainos';
import { feedback } from '#/feedback';
import { $t } from '#/locales';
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
  return hasPublicContactAccess(lead) && row.companyId === lead.company.canonical_company_id &&
    row.outreachMode === 'MANUAL_DIRECT' && !row.suppression.suppressed &&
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

export async function performPublishedNumberAction(
  lead: LeadPackage,
  row: CompanyPublishedNumber,
  action: PublishedNumberAction,
  isCurrent: () => boolean = () => true,
): Promise<boolean> {
  const location = window.location.href;
  const leadId = lead.lead_id;
  const { channel, id, rawLabel, sourceUrl } = row;
  const target = publishedNumberActionValue(row, action);
  const stillCurrent = () => isCurrent() && window.location.href === location &&
    publishedNumberActionAvailable(lead, row, action) && publishedNumberActionValue(row, action) === target;
  if (!target || !stillCurrent()) return false;

  let confirmedSourceUrl: string | undefined;
  if (row.publishedCategory === 'UNVERIFIED') {
    if (!sourceUrl || !await confirmSource(sourceUrl, rawLabel, stillCurrent) || !stillCurrent()) return false;
    confirmedSourceUrl = sourceUrl;
  }

  // Reserve a blank tab during the user gesture so async checks cannot turn
  // a valid HTTPS action into a blocked popup. It stays blank until approval.
  let popup: Window | null = null;
  let performed = false;
  try {
    if (action === 'open' && target.startsWith('https://')) {
      popup = window.open('', '_blank');
      if (!popup) {
        feedback.message.error($t('gainosPublishedActions.popupBlocked'));
        return false;
      }
      popup.opener = null;
    }
    const publishedNumber = { id, action, target, confirmedSourceUrl };
    const verdict = await checkCurrentAction(leadId, publishedNumber);
    if (!stillCurrent()) return false;
    if (!verdict.allowed) {
      feedback.message.warning(publishedNumberActionReason(verdict));
      return false;
    }

    if (action === 'copy') {
      await copyText(target);
      feedback.message.success($t('gainos.leads.copied'));
    } else if (popup) {
      if (popup.closed) return false;
      popup.location.replace(target);
    } else {
      window.location.href = target;
    }
    performed = true;

    try {
      await gainosApi.recordT0Touch({
        leadId,
        channel,
        publishedNumber,
        outcome: action === 'open' ? 'OPENED' : 'COPIED',
      });
    } catch {
      feedback.message.error($t('gainosPublishedActions.auditFailed'));
    }
    return true;
  } catch {
    if (stillCurrent()) feedback.message.error($t('gainosPublishedActions.actionFailed'));
    return false;
  } finally {
    if (!performed) popup?.close();
  }
}
