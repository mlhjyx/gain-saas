import { corporateEmailDomain, normalizeCompanyKey, recipientDomain } from './outreach-company-scope.js';
import type { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { computeAllPiiBlindIndexes } from '../shared/pii-crypto.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import {
  normalizeReviewAddress, type RecipientReviewAssessment, type RecipientReviewRoute,
} from './outreach-recipient-review.js';

/** 待核与已确认拒联都阻断原发送地址；判为误报的只关闭本条。 */
export const RECIPIENT_REVIEW_BLOCKING = ['PENDING', 'CONFIRMED'] as const;
// A dismissed company request cannot undo a personal unsubscribe carried by the same message.
export const ADDRESS_BLOCKING: Prisma.OutreachRecipientReviewWhereInput = {
  OR: [
    { status: { in: [...RECIPIENT_REVIEW_BLOCKING] } },
    { signals: { array_contains: [{ id: 'personal.suppressed' }] } },
  ],
};
const ADDRESS_PURPOSE = OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_ADDRESS_INDEX;

function fallbackKey(workspaceId: string, email: string): string {
  return 'sha256:' + createHash('sha256').update(`${ADDRESS_PURPOSE}\0${workspaceId}\0${email}`).digest('hex');
}

/** 写入用：当前密钥的盲索引；未配置密钥环时退回按空间加盐的摘要。 */
export function reviewAddressKey(crypto: PiiCryptoService | undefined, workspaceId: string, email: string): string {
  const ws = workspaceId.toLowerCase();
  return crypto?.enabled ? crypto.blindIndex(ws, email, ADDRESS_PURPOSE)! : fallbackKey(ws, email);
}

/** 查询用：所有历史密钥的盲索引加退回摘要，换钥或后补密钥环后旧记录仍能命中。 */
export function reviewAddressKeys(crypto: PiiCryptoService | undefined, workspaceId: string, email: string): string[] {
  const ws = workspaceId.toLowerCase();
  const keys = crypto?.enabled ? computeAllPiiBlindIndexes(crypto.requireKeyring(), ws, email, ADDRESS_PURPOSE) : [];
  return [...keys, fallbackKey(ws, email)];
}

/** 返回本空间内命中本地硬退信地址锁的盲索引键集合（不连带同公司其他邮箱，不跨租户）。 */
export async function heldBounceAddressKeys(
  tx: Prisma.TransactionClient, workspaceId: string, keys: readonly string[],
): Promise<Set<string>> {
  const held = new Set<string>();
  for (let i = 0; i < keys.length; i += 500) {
    const slice = keys.slice(i, i + 500);
    if (!slice.length) continue;
    const bounced = await tx.$queryRaw<Array<{ key: string }>>`
      SELECT DISTINCT evidence->>'bounceAddressKey' AS key FROM public.outreach_consent
      WHERE workspace_id = ${workspaceId}::uuid
        AND channel IN ('email', 'email_bounce')
        AND status = 'OPT_OUT'
        AND source IN ('smtp:hard_bounce','reply:bounce')
        AND evidence->>'bounceAddressKey' = ANY(${slice}::text[])
    `;
    for (const row of bounced) held.add(row.key);
  }
  return held;
}

/**
 * 返回本空间内受限的地址（已规范化）。只做精确地址匹配：同企业其他收件人、其他空间都不连带。
 * 调用方须在 withWorkspace 事务内；与发送交接共用 reply-stop 锁时可保证读到已提交的待核。
 */
export async function heldRecipientAddresses(
  tx: Prisma.TransactionClient, workspaceId: string, emails: readonly (string | null | undefined)[],
  crypto?: PiiCryptoService,
): Promise<Set<string>> {
  const byKey = new Map<string, string>();
  for (const raw of emails) {
    const email = normalizeReviewAddress(raw);
    if (!email) continue;
    for (const key of reviewAddressKeys(crypto, workspaceId, email)) byKey.set(key, email);
  }
  const held = new Set<string>();
  const keys = [...byKey.keys()];
  for (let i = 0; i < keys.length; i += 500) {
    const rows = await tx.outreachRecipientReview.findMany({
      where: { workspaceId, ...ADDRESS_BLOCKING, addressKey: { in: keys.slice(i, i + 500) } },
      select: { addressKey: true },
    });
    for (const row of rows) held.add(byKey.get(row.addressKey)!);
  }
  // A new contact record must not bypass an address rejection while the
  // remote writeback is still waiting or temporarily unavailable.
  for (const key of await heldBounceAddressKeys(tx, workspaceId, keys)) {
    const email = byKey.get(key);
    if (email) held.add(email);
  }
  return held;
}

// Prefixes separate company and domain keys from each other and from address keys.
// Resolve every active key version, just as we do for individual addresses.
export async function heldReviewDrafts(
  tx: Prisma.TransactionClient, workspaceId: string,
  drafts: readonly { id: string; recipientEmail: string; companyName?: string | null }[],
  crypto?: PiiCryptoService, masked = false,
): Promise<Set<string>> {
  const addresses = masked ? new Set<string>() : await heldRecipientAddresses(tx, workspaceId, drafts.map(d => d.recipientEmail), crypto);
  const held = new Set<string>();
  for (let i = 0; i < drafts.length; i += 500) {
    const candidates = drafts.slice(i, i + 500).map(d => {
      const company = normalizeCompanyKey(d.companyName);
      const domain = recipientDomain(d.recipientEmail);
      return {
        draft: d,
        companies: company ? reviewAddressKeys(crypto, workspaceId, 'company\0' + company) : [],
        domains: domain ? reviewAddressKeys(crypto, workspaceId, 'domain\0' + domain) : [],
      };
    });
    const rows = await tx.outreachRecipientReview.findMany({
      where: { workspaceId, companyReleasedAt: null, status: { in: [...RECIPIENT_REVIEW_BLOCKING] }, OR: [
        { companyKey: { in: candidates.flatMap(c => c.companies) } },
        { domainKey: { in: candidates.flatMap(c => c.domains) } },
      ] },
      select: { companyKey: true, domainKey: true },
    });
    const names = new Set(rows.map(row => row.companyKey));
    const domains = new Set(rows.map(row => row.domainKey));
    for (const c of candidates) {
      if (addresses.has(c.draft.recipientEmail.trim().toLowerCase()) ||
          c.companies.some(key => names.has(key)) || c.domains.some(key => domains.has(key))) {
        held.add(c.draft.id);
      }
    }
  }
  return held;
}

export function recipientReviewMessageDigest(workspaceId: string, messageIdentity: string): string {
  return createHash('sha256').update(`recipient-review:v1\0${workspaceId.toLowerCase()}\0${messageIdentity}`).digest('hex');
}

export interface RecipientReviewInput {
  readonly workspaceId: string;
  /** 原发送的收件地址。来信 From 与正文中的其他地址一律不作为目标。 */
  readonly recipientEmail: string;
  readonly companyName?: string | null;
  readonly officialDomain?: string | null;
  readonly contactRef: string;
  readonly contactPointId: string | null;
  readonly batchId: string;
  readonly draftId: string;
  readonly sendId: string;
  readonly replyId: string;
  readonly inboundMessageId: string | null;
  readonly mailboxId: string | null;
  /** 来信 Message-ID 或原文摘要，用于重复投递去重。 */
  readonly messageIdentity: string;
  readonly source: 'imap' | 'manual';
  readonly senderVerified: boolean;
  readonly review: NonNullable<RecipientReviewRoute['review']>;
  readonly assessment: RecipientReviewAssessment | null;
  readonly receivedAt: Date;
}

/**
 * 在调用方事务内建一条待核。同一封邮件（任何状态）已有待核时不新建、不重开。
 * 持有 reply-stop 锁，与发送交接前复查串行。
 */
export async function createRecipientReviewTx(
  tx: Prisma.TransactionClient, crypto: PiiCryptoService | undefined, input: RecipientReviewInput,
): Promise<{ id: string; created: boolean } | null> {
  const { workspaceId } = input;
  const email = normalizeReviewAddress(input.recipientEmail);
  if (!email) return null;
  await lockOutreachReplyStop(tx, workspaceId);
  const messageDigest = recipientReviewMessageDigest(workspaceId, input.messageIdentity);
  const existing = await tx.outreachRecipientReview.findFirst({
    where: { workspaceId, OR: [{ messageDigest }, { replyId: input.replyId }] },
    select: { id: true },
  });
  if (existing) return { id: existing.id, created: false };
  const seal = (value: string, purpose: string) => crypto ? crypto.encryptField(workspaceId, value, purpose) : value;
  const excerpt = input.assessment?.excerpt?.trim() || null;
  const company = input.review.company && normalizeCompanyKey(input.companyName);
  const domain = input.review.company && corporateEmailDomain(email, input.officialDomain);
  const row = await tx.outreachRecipientReview.create({
    data: {
      workspaceId, status: 'PENDING', kind: input.review.kind,
      addressKey: reviewAddressKey(crypto, workspaceId, email),
      companyKey: company ? reviewAddressKey(crypto, workspaceId, 'company\0' + company) : null,
      domainKey: domain ? reviewAddressKey(crypto, workspaceId, 'domain\0' + domain) : null,
      recipientEmail: seal(email, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EMAIL),
      contactRef: input.contactRef, contactPointId: input.contactPointId,
      batchId: input.batchId, draftId: input.draftId, sendId: input.sendId, replyId: input.replyId,
      inboundMessageId: input.inboundMessageId, mailboxId: input.mailboxId, messageDigest,
      source: input.source, senderVerified: input.senderVerified,
      signals: input.review.signals.map(({ id, source, at }) => ({ id, source, at })) as Prisma.InputJsonValue,
      longReply: input.assessment?.longReply ?? false,
      subjectOnly: input.assessment?.subjectOnly ?? false,
      automatic: input.assessment?.automatic ?? false,
      legacyAction: input.review.legacyAction,
      // 手工导入无可回读的邮箱。仅在有加密能力时临时保留待核原文，裁决或擦除即清空。
      reviewOriginal: input.source === 'manual' && crypto?.enabled && input.assessment?.original
        ? seal(JSON.stringify(input.assessment.original), OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_ORIGINAL) : null,
      excerpt: excerpt ? seal(excerpt, OUTREACH_PII_PURPOSE.RECIPIENT_REVIEW_EXCERPT) : null,
      excerptTruncated: Boolean(excerpt && input.assessment?.excerptTruncated),
      receivedAt: input.receivedAt,
    },
    select: { id: true },
  });
  const delayed = input.review.signals.some(s => s.id === 'refusal.advice_timeout');
  const refused = input.review.signals.some(s => s.id === 'personal.refused');
  const paused = !company && !domain && !refused && input.review.signals.some(s => s.id === 'refusal.temporary_pause');
  await tx.notification.create({
    data: {
      workspaceId, type: 'outreach.recipient_review.pending', refId: row.id,
      title: paused ? '对方要求暂缓联系，请管理员核对原信中的期限' : delayed ? '回信未能及时判定，已暂停向该地址发信，请管理员核对原信' : refused ? '对方已拒绝，已停发，可撤回。请管理员核对原信' : company || domain ? '收到公司拒联请求，已在本空间暂停向该公司发信，请管理员核对原信' : '有一封回信疑似拒绝联系，已暂停向该地址发信，请管理员核对原邮件',
      titleEn: paused ? 'Contact paused pending admin review of the requested period' : delayed ? 'Reply classification timed out. Sending to this address is paused for admin review.' : refused ? 'Recipient declined. Sending is blocked until an admin revokes the restriction.' : company || domain ? 'Company email paused in this workspace pending admin review' : 'A reply may refuse contact. Sending to that address is paused until an admin reviews it',
    },
  });
  return { id: row.id, created: true };
}
