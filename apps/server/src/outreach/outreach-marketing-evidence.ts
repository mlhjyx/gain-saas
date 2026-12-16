import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { OutreachConsent, OutreachDraft, Prisma } from '@prisma/client';
import { z } from 'zod';
import { FollowupMailLinksService } from '../followup/mail-links.service.js';
import { emailAttachments } from '../content-evidence/content-evidence.service.js';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { hashDraftField, hashJson } from './outreach-content.js';
import { lockOutreachBatch, lockOutreachContact } from './outreach-dispatch-lock.js';
import { stripQuotedReplyText } from './outreach-email-ingest.js';
import { normalizeCountry, outreachJurisdictionPolicy } from './outreach-jurisdiction.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import type { OutreachTenant } from './outreach-consent.service.js';

type Draft = Pick<OutreachDraft, 'id' | 'batchId' | 'recipientEmail' | 'contactRef' | 'contactPointId' | 'countryCode' | 'subject' | 'body'>;
type Tx = Prisma.TransactionClient;
const TYPE = 'MARKETING_EVIDENCE';
const purposeFor = (draftId: string) => 'outreach.marketing-evidence:' + draftId;
const text = z.string().trim().min(1).max(500);
const statement = z.strictObject({ purpose: text, basis: text, sourceRef: text });
const registration = z.union([
  z.strictObject({ revoke: z.literal(true) }),
  statement.extend({
    recipientEmail: z.string().trim().email().max(320),
    subject: z.string().max(300), body: z.string().max(20_000),
    consentReplyId: z.uuid().optional(), consentQuote: text.optional(),
  }),
]);

function pending(): never {
  throw new ConflictException({ error: {
    code: 'OUTREACH_CONSENT_NOT_VERIFIED', message: '本封营销依据或明确同意无法核实，草稿已保留。',
  } });
}

async function binding(tx: Tx, workspaceId: string, draft: Draft, deliveryId: string) {
  return hashJson([workspaceId, draft.id, deliveryId, draft.contactRef, draft.contactPointId,
    draft.recipientEmail.trim().toLowerCase(), normalizeCountry(draft.countryCode), draft.subject, draft.body,
    await emailAttachments(tx, workspaceId, draft.batchId, draft.id)]);
}

// 只接受可在未清理的来信中重新定位的完整、明确授权句。普通来信、转引、
// 回复主题及单独的 OPT_IN 均不构成证据。无法确认的表达保留待核。
function explicitMarketingConsent(text: string): boolean {
  return /^(?:I (?:agree|consent) to receive (?:your )?(?:marketing|promotional) e-?mails(?: from you)?|Ich (?:möchte (?:Ihre )?(?:Werbe|Marketing)-?E-Mails erhalten|stimme dem Erhalt (?:Ihrer |von )?(?:Werbe|Marketing)-?E-Mails zu)|我同意接收(?:你们|贵司|贵公司)?的?(?:营销|推广)邮件)[.!。！]?$/iu.test(text);
}

async function verifiedReply(
  tx: Tx, workspaceId: string, draft: Draft, replyId: string, quoteDigest: string,
  crypto: PiiCryptoService, deliveryId: string,
) {
  const reply = await tx.outreachReply.findFirst({
    where: { workspaceId, id: replyId, contactRef: draft.contactRef, kind: 'REPLY',
      classification: { in: ['POSITIVE', 'NEUTRAL', 'UNKNOWN'] },
      followupMessage: {
        workspaceId, direction: 'inbound', mailboxId: { not: null }, uid: { not: null },
        uidValidity: { not: null }, folderKey: { not: null }, erasedAt: null, erasureHoldAt: null,
        OR: [{ retentionUntil: null }, { retentionUntil: { gt: new Date() } }],
        thread: { workspaceId, claimState: 'linked', touch: {
          workspaceId, deliveryId, contactPointId: draft.contactPointId,
        } },
      },
    },
    select: {
      recipientEmail: true, snippet: true, receivedAt: true,
      followupMessage: { select: {
        subjects: {
          where: { workspaceId, subjectKind: 'address', role: 'sender' },
          select: { subjectId: true },
        },
      } },
    },
  });
  if (!reply?.recipientEmail || !reply.snippet || reply.snippet.length >= 500 || reply.receivedAt > new Date()) return false;
  // 旧导入在 From 缺失时也会回填原收件人，必须同时有真实的发件人索引，且无其他发件人。
  const participants = reply.followupMessage?.subjects;
  const expected = new Set(new FollowupMailLinksService(crypto).addressKeys(workspaceId, draft.recipientEmail));
  if (!participants?.length || !participants.every(({ subjectId }) => expected.has(subjectId))) return false;
  const address = crypto.decryptField(workspaceId, reply.recipientEmail, OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL);
  const quote = stripQuotedReplyText(reply.snippet).trim();
  return address.trim().toLowerCase() === draft.recipientEmail.trim().toLowerCase()
    && explicitMarketingConsent(quote) && hashDraftField(quote) === quoteDigest;
}

export async function recordMarketingEvidence(
  tx: Tx, actor: OutreachTenant, draftId: string, raw: unknown, crypto?: PiiCryptoService,
) {
  if (actor.role !== 'admin' || actor.senderActor) throw new ForbiddenException();
  const input = registration.safeParse(raw);
  if (!z.uuid().safeParse(draftId).success || !input.success) throw new BadRequestException({ error: {
    code: 'VALIDATION_ERROR', message: '请填写本封邮件用途、依据和来源记录。',
  } });
  const { workspaceId, userId } = actor;
  const where = { workspaceId, id: draftId, visibility: 'workspace' };
  const prior = await tx.outreachDraft.findFirst({ where, select: { batchId: true } });
  if (!prior) throw new NotFoundException();
  await lockOutreachBatch(tx, workspaceId, prior.batchId);
  const row = await tx.outreachDraft.findFirst({
    where: { ...where, batchId: prior.batchId }, include: { followupTouch: { select: { deliveryId: true } } },
  });
  if (!row) throw new NotFoundException();
  const data = input.data;
  let detail: Prisma.InputJsonObject = { draftId: row.id, revoked: true };
  if (!('revoke' in data)) {
    if (!row.followupTouch || !crypto?.enabled || !['DRAFT','PENDING_APPROVAL','APPROVED'].includes(row.status)) pending();
    const deliveryId = row.followupTouch.deliveryId;
    const recipientEmail = crypto.decryptField(workspaceId, row.recipientEmail, OUTREACH_PII_PURPOSE.DRAFT_RECIPIENT_EMAIL);
    const draft = { ...row, recipientEmail };
    if (data.recipientEmail.toLowerCase() !== recipientEmail.trim().toLowerCase() ||
        data.subject !== draft.subject || data.body !== draft.body) pending();
    await lockOutreachContact(tx, workspaceId, row.contactRef);
    const consent = await tx.outreachConsent.findFirst({
      where: { workspaceId, contactRef: row.contactRef, channel: 'email' },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    });
    if (consent?.status === 'OPT_OUT') pending();
    const requiresConsent = outreachJurisdictionPolicy(row.countryCode) === 'CONSENT_REQUIRED';
    const replyId = data.consentReplyId;
    const quoteDigest = data.consentQuote ? hashDraftField(data.consentQuote) : undefined;
    if (requiresConsent && (!replyId || !quoteDigest || consent?.status !== 'OPT_IN' ||
      !await verifiedReply(tx, workspaceId, draft, replyId, quoteDigest, crypto, deliveryId))) pending();
    const sealed = crypto.encryptSecret(workspaceId, JSON.stringify({
      purpose: data.purpose, basis: data.basis, sourceRef: data.sourceRef,
    }), purposeFor(row.id));
    detail = {
      draftId: row.id, digest: await binding(tx, workspaceId, draft, deliveryId), evidence: sealed.ciphertext,
      ...(requiresConsent ? { consentId: consent!.id, replyId: replyId!, quoteDigest: quoteDigest! } : {}),
    };
  }
  // 批次锁内按草稿单调排序。相同毫秒的撤回也必须晚于原登记，不能按随机 ID 裁决。
  const previous = await tx.outreachBatchEvent.findFirst({
    where: { workspaceId, type: TYPE, detail: { path: ['draftId'], equals: row.id } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { createdAt: true },
  });
  const createdAt = new Date(Math.max(Date.now(), (previous?.createdAt.getTime() ?? 0) + 1));
  await tx.outreachBatchEvent.create({
    data: { workspaceId, batchId: row.batchId, actor: userId, type: TYPE, detail, createdAt },
  });
  return { recorded: true as const };
}

export async function currentMarketingEvidence(
  tx: Tx, workspaceId: string, draft: Draft, consent: OutreachConsent | undefined | null,
  crypto?: PiiCryptoService,
): Promise<'consent' | 'purpose' | undefined> {
  const policy = outreachJurisdictionPolicy(draft.countryCode);
  if (policy === 'OPT_OUT' || consent?.status === 'OPT_OUT' || !crypto?.enabled) return;
  const event = await tx.outreachBatchEvent.findFirst({
    where: { workspaceId, type: TYPE, detail: { path: ['draftId'], equals: draft.id } },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { detail: true },
  });
  const detail = event?.detail;
  if (!detail || Array.isArray(detail) || typeof detail !== 'object' || detail.revoked ||
      typeof detail.evidence !== 'string') return;
  const touch = await tx.followupTouch.findUnique({
    where: { workspaceId_draftId: { workspaceId, draftId: draft.id } }, select: { deliveryId: true },
  });
  if (!touch || detail.digest !== await binding(tx, workspaceId, draft, touch.deliveryId)) return;
  try {
    const stored = JSON.parse(crypto.decryptSecret(workspaceId, detail.evidence, purposeFor(draft.id)));
    if (!statement.safeParse(stored).success) return;
    if (policy === 'REVIEW_REQUIRED') return 'purpose';
    if (!consent || consent.status !== 'OPT_IN' || consent.id !== detail.consentId ||
        typeof detail.replyId !== 'string' || typeof detail.quoteDigest !== 'string') return;
    if (await verifiedReply(tx, workspaceId, draft, detail.replyId, detail.quoteDigest, crypto, touch.deliveryId)) {
      return 'consent';
    }
  } catch {
    // 已擦除、失效或无法复核的依据保持待核。
    return;
  }
}
