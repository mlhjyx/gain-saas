import type {
  ChannelSuppressionStatus,
  WorkspaceSuppressionChannelType,
} from '@gain-saas/shared';

import {
  canonicalizeSuppressionChannel,
  formatDateTime,
  maskEmailLocalPart,
  normalizePhoneDigits,
} from '@gain-saas/shared';

import { $t } from '#/locales';

export const NOT_SUPPRESSED_STATUS: ChannelSuppressionStatus = Object.freeze({
  suppressed: false,
  reason: null,
  actorId: null,
  suppressedAt: null,
  revocable: false,
  scope: null,
});

export function isChannelSuppressed(status?: ChannelSuppressionStatus | null): boolean {
  return Boolean(status?.suppressed);
}

export function isSuppressibleChannelKind(kind: string): kind is WorkspaceSuppressionChannelType {
  return kind === 'email' || kind === 'phone' || kind === 'whatsapp';
}

/**
 * 将界面上的联系方式规范化为引擎可接受的禁联值（邮箱小写、电话/WhatsApp 转为 E.164）。
 */
export function resolveSuppressibleChannelValue(
  type: WorkspaceSuppressionChannelType,
  raw: string | null | undefined,
): string | null {
  const direct = canonicalizeSuppressionChannel(type, raw);
  if (direct) return direct;
  if (type === 'phone' || type === 'whatsapp') {
    const digits = normalizePhoneDigits(raw);
    if (digits) return canonicalizeSuppressionChannel(type, `+${digits}`);
  }
  return null;
}

const KNOWN_REASON_KEYS = new Set([
  'recipient_request',
  'recipient_review',
  'unsubscribe_link',
  'unsubscribe',
  'complaint',
  'hard_bounce',
  'bounce',
  'legal',
  'manual',
  'sanctions_hold',
]);

export function suppressionReasonLabel(reason: string | null | undefined): string {
  const raw = (reason ?? '').trim().toLowerCase();
  const normalized = raw === 'tenant:recipient_review' ? 'recipient_review' : raw;
  if (KNOWN_REASON_KEYS.has(normalized)) {
    const key = `gainos.suppression.reason.${normalized}` as Parameters<typeof $t>[0];
    const translated = $t(key);
    if (translated !== key) return translated;
  }
  return $t('gainos.suppression.reason.default');
}

export function suppressionActorLabel(
  actorId: string | null | undefined,
  scope?: 'workspace' | 'global' | null,
): string {
  const raw = (actorId ?? '').trim();
  if (!raw) {
    return scope === 'global'
      ? $t('gainos.suppression.actor.platform')
      : $t('gainos.suppression.actor.system');
  }
  const isService = raw.startsWith('service:');
  const normalized = isService ? raw.slice('service:'.length).trim() : raw;
  if (!normalized) {
    return $t('gainos.suppression.actor.system');
  }
  const lower = normalized.toLowerCase();
  if (lower === 'gain-saas:unsubscribe' || lower === 'unsubscribe') {
    return $t('gainos.suppression.actor.unsubscribeLink');
  }
  if (lower === 'gain-saas:complaint' || lower === 'complaint') {
    return $t('gainos.suppression.actor.complaintReport');
  }
  if (normalized.includes('@')) return maskEmailLocalPart(normalized);
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(normalized)) {
    return $t('gainos.suppression.actor.memberShort', { id: normalized.slice(0, 8) });
  }
  if (isService) {
    return $t('gainos.suppression.actor.system');
  }
  return normalized;
}

export function suppressionTimeLabel(suppressedAt: string | null | undefined): string {
  return formatDateTime(suppressedAt) || '';
}

export function suppressionTooltipText(status: ChannelSuppressionStatus): string {
  const parts: string[] = [suppressionReasonLabel(status.reason)];
  const actor = suppressionActorLabel(status.actorId, status.scope);
  if (actor) parts.push(`${$t('gainos.suppression.metaActor')}: ${actor}`);
  const at = suppressionTimeLabel(status.suppressedAt);
  if (at) parts.push(`${$t('gainos.suppression.metaTime')}: ${at}`);
  parts.push(
    status.revocable
      ? $t('gainos.suppression.revocable')
      : $t('gainos.suppression.nonRevocable'),
  );
  return parts.join(' · ');
}
