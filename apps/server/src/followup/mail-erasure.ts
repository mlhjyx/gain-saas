import type { Prisma } from '@prisma/client';
import { OUTREACH_PII_PURPOSE } from '../outreach/outreach-pii.constants.js';
import { FollowupMailLinksService, PENDING_FOLLOWUP_ERASURE } from './mail-links.service.js';

async function shredMessages(tx: Prisma.TransactionClient, workspaceId: string, ids: string[], now: Date) {
  if (!ids.length) return 0;
  await tx.followupMessageSubject.deleteMany({ where: { workspaceId, messageId: { in: ids } } });
  const erased = await tx.followupMessage.updateMany({
    where: { workspaceId, id: { in: ids }, erasedAt: null },
    data: {
      threadId: null, sendId: null, replyId: null, inReplyToKey: null, referenceKeys: [],
      encryptedPendingContent: null, erasedAt: now, erasureHoldAt: null,
    },
  });
  // Keep an opaque delivery receipt so a late replay cannot rehydrate erased content.
  await tx.followupThread.deleteMany({
    where: { workspaceId, claimState: { in: ['pending', 'legacy_matched'] }, messages: { none: {} } },
  });
  return erased.count;
}

export async function eraseFollowupMail(
  tx: Prisma.TransactionClient, workspaceId: string,
  input: { buyerCompanyId: string | null; contactIds: string[] },
  links?: FollowupMailLinksService,
) {
  const { buyerCompanyId } = input;
  const now = new Date();
  const explicitRefs = [...input.contactIds, ...(buyerCompanyId ? [buyerCompanyId] : [])];
  const touches = await tx.followupTouch.findMany({
    where: {
      workspaceId, OR: [
        { contactId: { in: input.contactIds } },
        { draft: { workspaceId, contactRef: { in: explicitRefs } } },
        ...(buyerCompanyId ? [{ delivery: { engagement: { buyerCompanyId } } }] : []),
      ],
    },
    select: { id: true, draftId: true, contactId: true, contactPointId: true, threads: { select: { id: true } } },
  });
  const touchIds = touches.map(touch => touch.id);
  const threadIds = touches.flatMap(touch => touch.threads.map(thread => thread.id));
  const contactIds = [...new Set([...input.contactIds, ...touches.flatMap(touch => touch.contactId ? [touch.contactId] : [])])];
  const outreachRefs = [...new Set([...explicitRefs, ...contactIds])];
  const drafts = await tx.outreachDraft.findMany({
    where: { workspaceId, OR: [
      { contactRef: { in: outreachRefs } }, { id: { in: touches.map(touch => touch.draftId) } },
    ] },
    select: { id: true, contactRef: true, contactPointId: true, recipientEmail: true },
  });
  const contactPointIds = [...new Set([...touches, ...drafts].flatMap(row => row.contactPointId ? [row.contactPointId] : []))];
  const draftIds = drafts.map(draft => draft.id);

  const [outbound, sends, replies] = await Promise.all([
    tx.followupMessage.findMany({
      where: { workspaceId, direction: 'outbound', threadId: { in: threadIds }, erasedAt: null },
      select: {
        thread: { select: { touch: { select: { contactId: true } } } },
        subjects: { where: { subjectKind: 'address', role: 'recipient' }, select: { subjectId: true } },
      },
    }),
    tx.outreachSend.findMany({
      where: { workspaceId, draftId: { in: draftIds } },
      select: { id: true, draftId: true, recipientEmail: true, messageId: true, followupMessage: { select: { id: true } } },
    }),
    tx.outreachReply.findMany({
      where: { workspaceId, contactRef: { in: outreachRefs } },
      select: { id: true, contactRef: true, recipientEmail: true, externalId: true, followupMessage: { select: { id: true } } },
    }),
  ]);
  const aliasKeys = new Set(outbound.flatMap(row => row.subjects.map(item => item.subjectId)));
  const knownContacts = new Set(outbound.filter(row => row.subjects.length > 0).map(row => row.thread?.touch?.contactId));
  const draftRefs = new Map(drafts.map(draft => [draft.id, draft.contactRef]));
  const addresses: { ref: string; email: string }[] = [];
  if (links) {
    const identifiable = [
      ...drafts.map(row => ({ ref: row.contactRef, email: row.recipientEmail, purpose: OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL })),
      ...sends.map(row => ({ ref: draftRefs.get(row.draftId), email: row.recipientEmail, purpose: OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL })),
      // A matched inbound reply may come from a colleague. Only the historical manual
      // reply's explicit subject can supply an additional recipient alias here.
      ...replies.filter(row => !row.followupMessage).map(row => ({
        ref: row.contactRef, email: row.recipientEmail, purpose: OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL,
      })),
    ];
    for (const { ref, email, purpose } of identifiable) {
      const address = links.readAddressBeforeErasure(workspaceId, email, purpose);
      if (!address) continue;
      if (ref) addresses.push({ ref, email: address });
      const keys = links.addressKeysBeforeErasure(workspaceId, address);
      if (keys.length && ref) knownContacts.add(ref);
      for (const key of keys) aliasKeys.add(key);
    }
    await links.retainLegacyErasureKeys(tx, workspaceId, now,
      sends.filter(row => !row.followupMessage).map(row => row.messageId),
      replies.filter(row => !row.followupMessage).map(row => row.externalId));
  }

  const subject: Prisma.FollowupMessageSubjectWhereInput[] = [
    { subjectKind: 'contact', subjectId: { in: outreachRefs } },
    { subjectKind: 'contact_point', subjectId: { in: contactPointIds } },
    { subjectKind: 'address', subjectId: { in: [...aliasKeys] } },
    ...(buyerCompanyId ? [{ subjectKind: 'buyer_company', subjectId: buyerCompanyId }] : []),
  ];
  const targets = await tx.followupMessage.findMany({
    where: { workspaceId, erasedAt: null, OR: [
      { threadId: { in: threadIds } }, { subjects: { some: { workspaceId, OR: subject } } },
    ] },
    select: { id: true, replyId: true },
  });
  const erased = await shredMessages(tx, workspaceId, targets.map(row => row.id), now);
  const removedTouches = await tx.followupTouch.deleteMany({ where: { workspaceId, id: { in: touchIds } } });
  const uncertain = Boolean(buyerCompanyId) || contactIds.some(contact => !knownContacts.has(contact));
  const pending = { workspaceId, arrivedAt: { lte: now }, erasedAt: null, encryptedPendingContent: { not: null } };
  if (uncertain) await tx.followupMessage.updateMany({
    where: { ...pending, erasureHoldAt: null },
    data: { erasureHoldAt: now },
  });
  return {
    at: now, draftIds, contactIds, contactPointIds, outreachRefs, addresses, messageIds: targets.map(row => row.id),
    sendIds: sends.map(row => row.id),
    replyIds: [...new Set([...replies.map(row => row.id), ...targets.flatMap(row => row.replyId ? [row.replyId] : [])])],
    deleted: erased + removedTouches.count,
    pendingReview: uncertain && Boolean(await tx.followupMessage.findFirst({
      where: { ...pending, erasureHoldAt: { not: null } }, select: { id: true },
    })),
  };
}

export async function expireFollowupInbox(tx: Prisma.TransactionClient, workspaceId: string, now: Date) {
  const expired = await tx.followupMessage.findMany({
    where: { workspaceId, retentionUntil: { lte: now }, encryptedPendingContent: { not: null } },
    take: 250, orderBy: [{ retentionUntil: 'asc' }, { id: 'asc' }], select: { id: true },
  });
  await shredMessages(tx, workspaceId, expired.map(row => row.id), now);
  // Later erasure requests can hold later arrivals without extending an older request.
  await tx.$executeRaw`
    UPDATE deletion_mirror d
    SET status = 'COMPLETED'
    WHERE d.workspace_id = ${workspaceId}::uuid AND d.status = ${PENDING_FOLLOWUP_ERASURE}
      AND NOT EXISTS (
        SELECT 1 FROM followup_message m
        WHERE m.workspace_id = d.workspace_id AND m.encrypted_pending_content IS NOT NULL
          AND m.erasure_hold_at <= (d.at AT TIME ZONE 'UTC')
      )
  `;
}
