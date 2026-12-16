import type { OutreachTenant } from './outreach-consent.service.js';

export function visibleDraft(tenant: OutreachTenant) {
  return tenant.senderActor
    ? { visibility: 'workspace' }
    : { OR: [{ visibility: 'workspace' }, { visibility: 'private', createdBy: tenant.userId }] };
}

// 整批结果含事件、审批和发送记录，不能只过滤嵌套的草稿。
export function visibleBatch(tenant: OutreachTenant) {
  return { drafts: { every: visibleDraft(tenant) } };
}

// 未选版本仍可私有。所有进入发送范围的版本都必须已经公开。
export const dispatchableBatchScope = {
  drafts: { every: { OR: [{ status: { in: ['DRAFT', 'REJECTED'] } }, { visibility: 'workspace' }] } },
} satisfies import('@prisma/client').Prisma.OutreachBatchWhereInput;
