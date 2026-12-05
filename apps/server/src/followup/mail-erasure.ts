import { Prisma } from '@prisma/client';
import { OUTREACH_PII_PURPOSE } from '../outreach/outreach-pii.constants.js';
import { FollowupMailLinksService, PENDING_FOLLOWUP_ERASURE } from './mail-links.service.js';

export type ErasureAddress = { ref: string; email: string; shared: boolean };

type Referral = { sourceRef: string; newRef: string; draftId: string; replyId?: string };

const ROLE_MAILBOXES = new Set(['admin', 'contact', 'hello', 'info', 'office', 'sales', 'support', 'team']);

export function isRoleMailbox(email: string): boolean {
  return ROLE_MAILBOXES.has(email.split(/[+@]/u, 1)[0]!);
}

async function recipientAddresses(
  tx: Prisma.TransactionClient, workspaceId: string, links: FollowupMailLinksService,
): Promise<ErasureAddress[]> {
  const sources = [
    [Prisma.sql`public.outreach_draft r`, Prisma.sql`r.contact_ref`, Prisma.empty, OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL],
    [Prisma.sql`public.outreach_send r JOIN public.outreach_draft d
      ON d.workspace_id = r.workspace_id AND d.id = r.draft_id`, Prisma.sql`d.contact_ref`, Prisma.empty,
    OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL],
    // For imported replies the sender can be a colleague. Only a manual
    // history row associates its recipient address directly with its contact.
    [Prisma.sql`public.outreach_reply r`, Prisma.sql`r.contact_ref`, Prisma.sql`AND NOT EXISTS (
      SELECT 1 FROM public.followup_message m WHERE m.workspace_id = r.workspace_id AND m.reply_id = r.id
    )`, OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL],
    [Prisma.sql`public.outreach_unsubscribe_token r`, Prisma.sql`r.contact_ref`, Prisma.empty,
      OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL],
  ] as const;
  const addresses = new Map<string, ErasureAddress>();
  for (const [source, ref, filter, purpose] of sources) {
    let after: string | undefined;
    for (;;) {
      const rows: { id: string; ref: string; email: string }[] = await tx.$queryRaw(Prisma.sql`
        SELECT r.id, ${ref} AS ref, r.recipient_email AS email FROM ${source}
        WHERE r.workspace_id = ${workspaceId}::uuid AND r.recipient_email IS NOT NULL ${filter}
          ${after ? Prisma.sql`AND r.id > ${after}::uuid` : Prisma.empty}
        ORDER BY r.id LIMIT 250
      `);
      for (const row of rows) {
        const email = links.readAddressBeforeErasure(workspaceId, row.email, purpose);
        if (email) addresses.set(`${row.ref}:${email}`, { ref: row.ref, email, shared: isRoleMailbox(email) });
      }
      if (rows.length < 250) break;
      after = rows[rows.length - 1]!.id;
    }
  }
  return [...addresses.values()];
}

async function addReferralContacts(
  tx: Prisma.TransactionClient, workspaceId: string, contacts: Set<string>,
  matchingDrafts: ReadonlySet<string>, referrals: readonly Referral[],
) {
  if (!referrals.length) return;
  const replies = await tx.outreachReply.findMany({
    where: { workspaceId, id: { in: referrals.flatMap(row => row.replyId ?? []) } },
    select: { id: true, contactRef: true },
  });
  const replyContacts = new Map(replies.map(row => [row.id, row.contactRef]));
  const descendants = new Map<string, Set<string>>();
  const matched = new Set(contacts);
  for (const { sourceRef, newRef, replyId, draftId } of referrals) {
    if (matchingDrafts.has(draftId)) matched.add(newRef);
    const replyContact = replyId && replyContacts.get(replyId);
    for (const ref of replyContact ? [sourceRef, replyContact] : [sourceRef]) {
      const children = descendants.get(ref) ?? new Set<string>();
      children.add(newRef);
      descendants.set(ref, children);
    }
  }
  for (const ref of matched) {
    contacts.add(ref);
    for (const child of descendants.get(ref) ?? []) matched.add(child);
  }
}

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
  input: {
    buyerCompanyId: string | null;
    contactIds: string[];
    referrals: readonly Referral[];
    historicalAddresses: readonly ErasureAddress[];
  },
  links?: FollowupMailLinksService,
) {
  const { buyerCompanyId } = input;
  const now = new Date();
  const contactRefSet = new Set(input.contactIds);
  const companyDrafts = buyerCompanyId ? await tx.followupTouch.findMany({
    where: { workspaceId, delivery: { engagement: { buyerCompanyId } } },
    select: { draftId: true, contactId: true, draft: { select: { contactRef: true } } },
  }) : [];
  for (const draft of companyDrafts) {
    if (draft.contactId) contactRefSet.add(draft.contactId);
    if (draft.draft.contactRef !== buyerCompanyId) contactRefSet.add(draft.draft.contactRef);
  }
  await addReferralContacts(tx, workspaceId, contactRefSet, new Set(companyDrafts.map(row => row.draftId)), input.referrals);
  const initialRefs = [...contactRefSet, ...(buyerCompanyId ? [buyerCompanyId] : [])];
  const touches = await tx.followupTouch.findMany({
    where: {
      workspaceId, OR: [
        { contactId: { in: [...contactRefSet] } },
        { draft: { workspaceId, contactRef: { in: initialRefs } } },
        ...(buyerCompanyId ? [{ delivery: { engagement: { buyerCompanyId } } }] : []),
      ],
    },
    select: { id: true, draftId: true, contactId: true, contactPointId: true, threads: { select: { id: true } } },
  });
  const touchIds = touches.map(touch => touch.id);
  const threadIds = touches.flatMap(touch => touch.threads.map(thread => thread.id));
  const contactIds = [...new Set([...contactRefSet, ...touches.flatMap(touch => touch.contactId ? [touch.contactId] : [])])];
  const outreachRefs = [...new Set([...initialRefs, ...contactIds])];
  const drafts = await tx.outreachDraft.findMany({
    where: { workspaceId, OR: [
      { contactRef: { in: outreachRefs } }, { id: { in: touches.map(touch => touch.draftId) } },
    ] },
    select: { id: true, contactPointId: true },
  });
  const contactPointIds = [...new Set([...touches, ...drafts].flatMap(row => row.contactPointId ? [row.contactPointId] : []))];
  const draftIds = drafts.map(draft => draft.id);

  const [outbound, sends, replies, storedAddresses] = await Promise.all([
    tx.followupMessage.findMany({
      where: { workspaceId, direction: 'outbound', threadId: { in: threadIds }, erasedAt: null },
      select: {
        thread: { select: { touch: { select: { contactId: true } } } },
        subjects: { where: { subjectKind: 'address', role: 'recipient' }, select: { subjectId: true } },
      },
    }),
    tx.outreachSend.findMany({
      where: { workspaceId, draftId: { in: draftIds } },
      select: { id: true, messageId: true, followupMessage: { select: { id: true } } },
    }),
    tx.outreachReply.findMany({
      where: { workspaceId, contactRef: { in: outreachRefs } },
      select: { id: true, externalId: true, followupMessage: { select: { id: true } } },
    }),
    links ? recipientAddresses(tx, workspaceId, links) : [],
  ]);
  const addresses = [...storedAddresses, ...input.historicalAddresses];
  const erasedRefs = new Set(outreachRefs);
  const aliasKeys = new Set(outbound.flatMap(row => row.subjects.map(item => item.subjectId)));
  const knownContacts = new Set(outbound.filter(row => row.subjects.length > 0).map(row => row.thread?.touch?.contactId));
  const sharedKeys = new Set<string>();
  const addressKeys = new Map<string, string[]>();
  if (links) {
    for (const { ref, email } of addresses) {
      if (!erasedRefs.has(ref)) continue;
      const keys = addressKeys.get(email) ?? links.addressKeysBeforeErasure(workspaceId, email);
      addressKeys.set(email, keys);
      if (keys.length) knownContacts.add(ref);
      for (const key of keys) aliasKeys.add(key);
    }
    const covered = new Set([...addressKeys.values()].flat());
    const hasBlindOnlyAlias = [...aliasKeys].some(key => !covered.has(key));
    for (const { ref, email, shared } of addresses) {
      if (!shared && erasedRefs.has(ref)) continue;
      // A foreign address with different plaintext cannot share the keyed
      // index. Check the rest only when an outbound alias has no plaintext.
      const keys = addressKeys.get(email) ?? (hasBlindOnlyAlias ? links.addressKeysBeforeErasure(workspaceId, email) : []);
      for (const key of keys) if (aliasKeys.has(key)) sharedKeys.add(key);
    }
    await links.retainLegacyErasureKeys(tx, workspaceId, now,
      sends.filter(row => !row.followupMessage).map(row => row.messageId),
      replies.filter(row => !row.followupMessage).map(row => row.externalId));
  }

  const direct: Prisma.FollowupMessageWhereInput[] = [
    { threadId: { in: threadIds } },
    { sendId: { in: sends.map(row => row.id) } },
    { replyId: { in: replies.map(row => row.id) } },
    { subjects: { some: { workspaceId, subjectKind: 'contact', subjectId: { in: outreachRefs } } } },
    ...(buyerCompanyId ? [{ subjects: { some: { workspaceId, subjectKind: 'buyer_company', subjectId: buyerCompanyId } } }] : []),
  ];
  const addressOrPoint: Prisma.FollowupMessageSubjectWhereInput[] = [
    { subjectKind: 'contact_point', subjectId: { in: contactPointIds } },
    { subjectKind: 'address', subjectId: { in: [...aliasKeys] } },
  ];
  const targets = await tx.followupMessage.findMany({
    where: { workspaceId, erasedAt: null, OR: direct }, select: { id: true, replyId: true },
  });
  const directIds = new Set(targets.map(row => row.id));
  const candidates = await tx.followupMessage.findMany({
    where: { workspaceId, erasedAt: null, subjects: { some: { workspaceId, OR: addressOrPoint } } },
    select: {
      id: true, replyId: true, sendId: true,
      thread: { select: { touchId: true } },
      subjects: { where: { workspaceId }, select: { subjectKind: true, subjectId: true } },
    },
  });
  const indirect = candidates.filter(row => !directIds.has(row.id));
  const isBound = (row: typeof indirect[number]) => Boolean(row.thread?.touchId || row.replyId || row.sendId ||
    row.subjects.some(item => item.subjectKind === 'contact' || item.subjectKind === 'buyer_company'));
  for (const row of indirect.filter(isBound)) {
    for (const item of row.subjects) if (item.subjectKind === 'address') sharedKeys.add(item.subjectId);
  }
  const pointIds = new Set(contactPointIds);
  for (const row of indirect) {
    if (isBound(row)) continue;
    if (row.subjects.some(item => item.subjectKind === 'contact_point' && pointIds.has(item.subjectId))) {
      targets.push({ id: row.id, replyId: row.replyId });
      continue;
    }
    const keys = row.subjects.filter(item => item.subjectKind === 'address').map(item => item.subjectId);
    if (keys.some(key => aliasKeys.has(key) && sharedKeys.has(key))) continue;
    if (keys.some(key => aliasKeys.has(key))) targets.push({ id: row.id, replyId: row.replyId });
  }
  for (const address of addresses) {
    address.shared ||= addressKeys.get(address.email)?.some(key => sharedKeys.has(key)) ?? false;
  }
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
