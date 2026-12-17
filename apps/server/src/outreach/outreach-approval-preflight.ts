import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { FollowupDraftEvidenceService } from '../followup/draft-evidence.service.js';
import type { OutreachTenant } from './outreach-consent.service.js';
import { hashJson } from './outreach-content.js';

export type ApprovalCandidate = {
  batchId: string;
  id: string;
  contactRef: string;
  contactPointId: string | null;
  recipientEmail: string;
  companyName: string | null;
  countryCode: string | null;
  subject: string;
  body: string;
  visibility: string;
  followupTouch: { id: string } | null;
};

function changed(): never {
  throw new ConflictException({ error: {
    code: 'OUTREACH_APPROVAL_CHANGED',
    message: '无法确认当前交付、联系点或收件资格，请重新核对后再批准',
  } });
}

function fingerprint(d: ApprovalCandidate) {
  return hashJson([d.id, d.batchId, d.contactRef, d.contactPointId, d.recipientEmail, d.companyName,
    d.countryCode, d.subject, d.body, d.visibility, d.followupTouch?.id]);
}

// 外部查询只用已通过可见性和范围检查的草稿，不在批次锁内等待引擎。
export async function verifyApprovalSources(
  followup: FollowupDraftEvidenceService | undefined, tenant: OutreachTenant,
  batchId: string | null, drafts: readonly ApprovalCandidate[],
) {
  if (!followup || !drafts.length) changed();
  type Proof = Awaited<ReturnType<FollowupDraftEvidenceService['verifySend']>>;
  const proofs = new Map<string, { digest: string; proof: Proof }>();
  for (const draft of drafts) {
    const digest = fingerprint(draft);
    const proof = await followup.verifySend(tenant.workspaceId, draft.id, draft.recipientEmail,
      { tenant, batchId: batchId ?? draft.batchId, draft }).catch(changed);
    if (proof.touchId !== draft.followupTouch?.id || proof.email !== draft.recipientEmail ||
        proof.contactPointId !== draft.contactPointId) changed();
    proofs.set(draft.id, { digest, proof });
  }

  return async (tx: Prisma.TransactionClient, current: readonly ApprovalCandidate[]) => {
    if (current.length !== proofs.size) changed();
    for (const draft of current) {
      const entry = proofs.get(draft.id);
      if (!entry || entry.digest !== fingerprint(draft)) changed();
      await followup.recheckDraft(tx, tenant.workspaceId, entry.proof);
    }
    if ([...proofs.values()].some(({ proof }) => proof.liveValidUntil.getTime() <= Date.now())) changed();
  };
}

export type RecheckApproval = Awaited<ReturnType<typeof verifyApprovalSources>>;
