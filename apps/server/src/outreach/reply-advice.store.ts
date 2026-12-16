import { z } from 'zod';
import type { PrismaService } from '../shared/prisma.service.js';
import { Prisma } from '@prisma/client';
import type { PiiCryptoService } from '../shared/pii-crypto.service.js';
import { lockOutreachReplyStop } from './outreach-dispatch-lock.js';
import { OUTREACH_PII_PURPOSE } from './outreach-pii.constants.js';
import { normalizeReviewAddress } from './outreach-recipient-review.js';
import { createRecipientReviewTx, reviewAddressKey, reviewAddressKeys } from './outreach-recipient-review.store.js';

type Tx = Prisma.TransactionClient;

// The adapter binds the registered engage.reply_classify task to a server-owned
// request. No result-supplied identifier is trusted for storage or routing.
export type ReplyAdviceEngine = (request: {
  workspaceId: string; requestId: string; replyId: string; text: string; signal: AbortSignal;
}) => Promise<unknown>;

const resultSchema = z.object({
  intent: z.enum(['POSITIVE', 'NEGATIVE', 'NEUTRAL', 'OUT_OF_OFFICE', 'UNSUBSCRIBE', 'BOUNCE', 'NEEDS_HUMAN']),
  confidence: z.number().min(0).max(1),
}).strict();

// Not registered in production. The caller owns the trusted request envelope.
// Only a validated classification can settle a request, never model-provided scope.
export class ReplyAdviceStore {
  constructor(private readonly crypto: PiiCryptoService, private readonly waitMs: number,
    private readonly classify: ReplyAdviceEngine) {
    if (typeof classify !== 'function' || !Number.isSafeInteger(waitMs) || waitMs <= 0 || waitMs > 2147483647) throw new RangeError('Invalid advice deadline');
  }

  async enqueue(tx: Tx, ws: string, replyId: string, sendId: string, mailboxId: string, address: string,
    excerpt: string, prisma: PrismaService) {
    const text = excerpt.slice(0, 4000).replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+|\+?\d[\d ().-]{6,}\d/giu, ' ').trim();
    if (!text) return null;
    const key = reviewAddressKey(this.crypto, ws, address);
    const [row] = await tx.$queryRaw<{ request_id: string }[]>`
      INSERT INTO public.reply_advice_pending (workspace_id, reply_id, send_id, mailbox_id, address_key)
      VALUES (${ws}::uuid, ${replyId}::uuid, ${sendId}::uuid, ${mailboxId}::uuid, ${key})
      ON CONFLICT (workspace_id, reply_id) DO NOTHING RETURNING request_id`;
    if (!row) return null;
    const requestId = row.request_id;
    // Start only after commit. A crash or unavailable provider leaves a
    // durable pending record, handled at dispatch without re-sending the text.
    return async () => {
      const signal = AbortSignal.timeout(this.waitMs);
      void Promise.resolve().then(() => this.classify({
        workspaceId: ws, replyId, requestId, text, signal,
      })).then(raw => {
        const result = resultSchema.safeParse(raw);
        if (signal.aborted || !result.success || result.data.confidence < 0.6) return;
        return prisma.withWorkspace(ws, tx => this.settle(tx, ws, replyId, requestId, result.data.intent));
      }).catch(() => { /* Keep the original request pending. Never log the body. */ });
    };
  }

  // Called only at dispatch under the reply-stop lock. A slow classifier alone
  // must not put every incoming email in the human review queue.
  async beforeDispatch(tx: Tx, ws: string, address: string): Promise<'clear' | 'waiting' | 'review'> {
    const normalized = normalizeReviewAddress(address);
    if (!normalized) return 'waiting';
    const keys = reviewAddressKeys(this.crypto, ws, normalized);
    const [row] = await tx.$queryRaw<{ reply_id: string; request_id: string; expired: boolean }[]>`
      SELECT reply_id, request_id, created_at <= clock_timestamp() - ${this.waitMs} * interval '1 millisecond' AS expired
      FROM public.reply_advice_pending
      WHERE workspace_id = ${ws}::uuid AND address_key IN (${Prisma.join(keys)})
      ORDER BY created_at, reply_id LIMIT 1`;
    if (!row) return 'clear';
    if (!row.expired) return 'waiting';
    const result = await this.finish(tx, ws, row.reply_id, row.request_id, 'refusal.advice_timeout');
    return result?.reviewId ? 'review' : 'waiting';
  }

  async settle(tx: Tx, ws: string, replyId: string, requestId: string, intent: unknown) {
    // An ambiguous or inconsistent suggestion must not release a pending send.
    if (intent !== 'UNSUBSCRIBE' && intent !== 'NEGATIVE' && intent !== 'POSITIVE' && intent !== 'NEUTRAL') return null;
    await lockOutreachReplyStop(tx, ws);
    return this.finish(tx, ws, replyId, requestId, intent === 'UNSUBSCRIBE' ? 'refusal.advice_conflict' : null);
  }

  private async finish(tx: Tx, ws: string, replyId: string, requestId: string,
    reason: 'refusal.advice_conflict' | 'refusal.advice_timeout' | null) {
    const [row] = await tx.$queryRaw<{ send_id: string; mailbox_id: string; address_key: string }[]>`
      SELECT send_id, mailbox_id, address_key FROM public.reply_advice_pending
      WHERE workspace_id = ${ws}::uuid AND reply_id = ${replyId}::uuid AND request_id = ${requestId}::uuid`;
    if (!row) return null;
    const reply = await tx.outreachReply.findFirst({
      where: { workspaceId: ws, id: replyId, kind: 'REPLY' },
      select: { externalId: true, receivedAt: true, contactRef: true, followupMessage: { select: { id: true } } },
    });
    const send = await tx.outreachSend.findFirst({
      where: { workspaceId: ws, id: row.send_id },
      select: { id: true, batchId: true, draftId: true, recipientEmail: true },
    });
    if (!reply?.externalId || !send) return null;
    const draft = await tx.outreachDraft.findFirst({
      where: { workspaceId: ws, id: send.draftId, contactRef: reply.contactRef },
      select: { contactPointId: true },
    });
    const address = normalizeReviewAddress(this.crypto.decryptField(ws, send.recipientEmail, OUTREACH_PII_PURPOSE.SEND_RECIPIENT_EMAIL));
    if (!draft || !address || !reviewAddressKeys(this.crypto, ws, address).includes(row.address_key)) return null;
    let reviewId: string | null = null;
    if (reason) {
      const review = await createRecipientReviewTx(tx, this.crypto, {
        workspaceId: ws, recipientEmail: address, contactRef: reply.contactRef, contactPointId: draft.contactPointId,
        batchId: send.batchId, draftId: send.draftId, sendId: send.id, replyId,
        inboundMessageId: reply.followupMessage?.id ?? null, mailboxId: row.mailbox_id,
        messageIdentity: reply.externalId, source: 'imap', senderVerified: true, receivedAt: reply.receivedAt,
        review: { kind: 'REFUSAL', legacyAction: 'NONE', signals: [{ id: reason, source: 'rule', at: null }] },
        assessment: null,
      });
      if (!review) throw new Error('REPLY_ADVICE_REVIEW_NOT_CREATED');
      reviewId = review.id;
      if (review.created) {
        await tx.auditLog.create({ data: {
          realm: 'service', workspaceId: ws, actorId: 'reply-advice',
          action: 'outreach.recipient_review.created', target: review.id,
          detail: { kind: 'REFUSAL', legacyAction: 'NONE', signals: reason },
        } });
      }
    }
    await tx.$executeRaw`DELETE FROM public.reply_advice_pending
      WHERE workspace_id = ${ws}::uuid AND reply_id = ${replyId}::uuid AND request_id = ${requestId}::uuid`;
    return { reviewId };
  }
}
