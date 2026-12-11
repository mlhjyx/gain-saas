import { ForbiddenException } from '@nestjs/common';
import { followupUuid } from '../followup/delivery-projection.js';
import type { FollowupJobCode, FollowupServiceActor } from '../followup/service-principals.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';

export type UserOutreachActor = OutreachTenant & { readonly kind: 'user' };
export type OutreachActor<Job extends FollowupJobCode> = UserOutreachActor | FollowupServiceActor<Job>;

export function isOutreachServiceActor(actor: unknown): actor is FollowupServiceActor {
  return !!actor && typeof actor === 'object' && 'kind' in actor && actor.kind === 'service';
}

export function requireOutreachUser(tenant: OutreachTenant): UserOutreachActor {
  if (isOutreachServiceActor(tenant) || !followupUuid(tenant?.userId) ||
      !followupUuid(tenant?.workspaceId) || !['admin', 'member'].includes(tenant?.role)) {
    throw new ForbiddenException({ error: { code: 'OUTREACH_USER_REQUIRED', message: '该操作要求有效的租户用户身份' } });
  }
  return { ...tenant, kind: 'user' };
}
