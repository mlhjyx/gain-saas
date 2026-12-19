import type { OutreachTenant } from './outreach-consent.service.js';

export function visibleDraft(tenant: OutreachTenant) {
  return tenant.senderActor
    ? { purpose: 'ORDINARY', visibility: 'workspace' }
    : { purpose: 'ORDINARY', OR: [{ visibility: 'workspace' }, { visibility: 'private', createdBy: tenant.userId }] };
}

// 整批结果含事件、审批和发送记录，不能只过滤嵌套的草稿。
export function visibleBatch(tenant: OutreachTenant) {
  // every 对空集为真。空批仍有名称和历史事件，仅创建人可恢复编辑。
  const nonempty = { drafts: { some: {} } };
  return {
    purpose: 'ORDINARY',
    drafts: { every: visibleDraft(tenant) },
    OR: tenant.senderActor || !tenant.userId ? [nonempty] : [nonempty, { createdBy: tenant.userId }],
  };
}

// 删除版本后保留原始审计，但复用批次时不向后续读者暴露已移除的来源或附件。
export function visibleDraftEvents<T extends { type: string; detail: unknown }>(
  events: readonly T[],
  drafts: readonly { id: string }[],
  batchName: string,
): T[] {
  const current = new Set(drafts.map(draft => draft.id));
  return events.filter(event => {
    const detail = event.detail as { draftId?: unknown; name?: unknown; mode?: unknown } | null;
    if (event.type === 'BATCH_CREATED' && (detail?.mode === 'single_email' || detail?.mode === 'detached_single_email') &&
        detail.name !== batchName) return false;
    const draftId = detail?.draftId;
    return draftId === undefined || (typeof draftId === 'string' && current.has(draftId));
  });
}

// 未选版本仍可私有。所有进入发送范围的版本都必须已经公开。
export const dispatchableBatchScope = {
  purpose: 'ORDINARY',
  drafts: { every: { purpose: 'ORDINARY', OR: [{ status: { in: ['DRAFT', 'REJECTED'] } }, { visibility: 'workspace' }] } },
} satisfies import('@prisma/client').Prisma.OutreachBatchWhereInput;
