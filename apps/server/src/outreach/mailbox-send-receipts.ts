import { z } from 'zod';
import { CheckStoredResponse } from '../shared/idempotency.interceptor.js';
import type { PrismaService } from '../shared/prisma.service.js';
import { bindingFields, readMailboxBinding, requireBoundMailbox } from './mailbox-binding.js';
import { mailboxChanged, mailboxDenied, requireMailboxActor, verifyMailboxDeadline } from './mailbox-ownership.js';
import { enterpriseOperator, type MailboxOperator } from './mailbox-receipts.js';

const dispatchSummary = z.object({ results: z.array(z.object({ error: z.string().nullish() })) });
const dispatchReceipt = z.object({ data: dispatchSummary });
const confirmation = z.object({
  data: z.object({
    confirmation: z.object({ batchId: z.uuid(), approvalId: z.uuid() }),
    preflight: z.object({ mailbox: z.object({ address: z.string().nullable(), source: z.string() }) }),
    sendResult: dispatchSummary.nullish(),
  }),
});

// The interceptor returns the original response object. Validate its shape
// and filter only that in-memory view after checking the caller's authority.
function assertReceipt<T extends z.ZodType>(schema: T, body: unknown): asserts body is z.infer<T> {
  if (!schema.safeParse(body).success) throw mailboxChanged();
}

function filterDispatchErrors(summary: z.infer<typeof dispatchSummary>) {
  for (const item of summary.results) {
    if (item.error) item.error = sanitizePublicErrorCode(item.error);
  }
}

// Quick confirmations include the private sending address. Keep the original
// request key: changing it would let a retry repeat a confirmed operation.
export const CheckConfirmation = () =>
  CheckStoredResponse(async (tx, req, body) => {
    const actor = req.tenant;
    if (!actor?.mailboxOwnership) return;
    assertReceipt(confirmation, body);
    const {
      confirmation: { batchId, approvalId },
      preflight,
      sendResult,
    } = body.data;
    const requested = req.params.batchId;
    if (typeof requested !== 'string' || batchId !== requested.toLowerCase()) throw mailboxChanged();

    const { member, deadline } = await requireMailboxActor(tx, actor, new Date(), true);
    const row = await tx.outreachBatch.findFirst({
      where: {
        id: batchId,
        workspaceId: actor.workspaceId,
        approvals: {
          some: { id: approvalId, state: 'APPROVED', requestedBy: actor.userId, decidedBy: actor.userId },
        },
      },
      select: { ...bindingFields, submittedAt: true },
    });
    const binding = row && readMailboxBinding(row);
    if (
      !binding ||
      binding.mailboxUserId !== actor.userId ||
      binding.mailboxMembershipId !== member.id ||
      binding.mailboxBoundAt.getTime() !== row?.submittedAt?.getTime()
    )
      throw mailboxDenied();
    const current = await requireBoundMailbox(tx, actor.workspaceId, binding);
    if (preflight.mailbox.source === 'byo' && current.address !== preflight.mailbox.address) throw mailboxChanged();
    verifyMailboxDeadline(deadline);
    if (sendResult) filterDispatchErrors(sendResult);
  });

const action = 'outreach.send.requested';
const MACHINE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

/** Only application codes belong in a dispatch response, never a server's rejection text. */
export function sanitizePublicErrorCode(
  raw: string | undefined,
  fallback = 'OUTREACH_SMTP_REJECTED',
): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed) return undefined;
  return MACHINE_CODE_RE.test(trimmed) ? trimmed : fallback;
}

// Manual dispatch may also run a separately approved order. Its operator
// need not be the submitter. Record who requested this operation before any
// external side effect, never the key or the message contents.
export async function rememberDispatchRequest(prisma: PrismaService, actor: MailboxOperator) {
  const request = actor.mailboxRequest;
  if (!request) return;
  await prisma.withWorkspace(actor.workspaceId, async (tx) => {
    const claim = await tx.idempotencyRecord.findUnique({
      where: { workspaceId_scope_key: request, responseStatus: 0, expiresAt: { gt: new Date() } },
      select: { id: true, createdAt: true },
    });
    if (!claim) throw mailboxChanged();
    const { member, deadline } = await requireMailboxActor(tx, actor, claim.createdAt, true);
    verifyMailboxDeadline(deadline);
    await tx.auditLog.create({
      data: {
        realm: 'tenant',
        workspaceId: actor.workspaceId,
        actorId: actor.userId,
        action,
        target: claim.id,
        detail: { membershipId: member.id },
      },
    });
  });
}

export const CheckDispatchReceipt = () =>
  CheckStoredResponse(async (tx, req, body) => {
    if (!req.tenant?.mailboxOwnership) return;
    const actor = enterpriseOperator(req);
    if (!actor.mailboxRequest) throw mailboxChanged();
    const claim = await tx.idempotencyRecord.findUnique({
      where: {
        workspaceId_scope_key: actor.mailboxRequest,
        responseStatus: { gt: 0 },
        expiresAt: { gt: new Date() },
      },
      select: { id: true, createdAt: true },
    });
    if (!claim) throw mailboxChanged();
    const { member, deadline } = await requireMailboxActor(tx, actor, claim.createdAt, true);
    const original = await tx.auditLog.findFirst({
      where: {
        workspaceId: actor.workspaceId,
        actorId: actor.userId,
        realm: 'tenant',
        action,
        target: claim.id,
        detail: { path: ['membershipId'], equals: member.id },
      },
      select: { id: true },
    });
    verifyMailboxDeadline(deadline);
    if (!original) throw mailboxDenied();

    assertReceipt(dispatchReceipt, body);
    filterDispatchErrors(body.data);
  });
