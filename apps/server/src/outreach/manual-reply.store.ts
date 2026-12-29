import { ForbiddenException, Inject, Injectable, NotFoundException, Optional } from "@nestjs/common";
import { canonicalizeSuppressionChannel } from "@gain-saas/shared";
import type { AppConfig } from "../config/configuration.js";
import { APP_CONFIG } from "../shared/config.module.js";
import { PrismaService } from "../shared/prisma.service.js";
import { PiiCryptoService } from "../shared/pii-crypto.service.js";
import { computeAllPiiBlindIndexes } from "../shared/pii-crypto.js";
import type { Actor } from "../communication/communication-client.js";
import type { Receipt, State, Tx, Source } from "./manual-reply.types.js";
import { singleAddress } from "./manual-reply-headers.js";
import { requireManualReplyOrigin } from "./manual-reply-mailbox.js";
import { mailboxOwnershipEnabled } from "./mailbox-ownership.js";
import { heldRecipientAddresses, heldReviewDrafts, reviewAddressKeys } from "./outreach-recipient-review.store.js";
import { inspectWorkspacePendingSuppressions } from "./outreach-global-suppression.service.js";
import { localEmailSuppression } from "./outreach-dnc.checker.js";
import { lockOutreachContact, lockOutreachReplyStop } from "./outreach-dispatch-lock.js";
import { OUTREACH_PII_PURPOSE } from "./outreach-pii.constants.js";

@Injectable()
export class ManualReplyStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: PiiCryptoService,
    @Optional() @Inject(APP_CONFIG) private readonly config?: AppConfig,
  ) {}
  async assertActiveAdmin(actor: Actor): Promise<void> {
    if (actor.role !== "admin" || ("kind" in actor && actor.kind === "service")) {
      throw new ForbiddenException();
    }
    const { workspaceId: ws, userId } = actor;
    await this.prisma.withWorkspace(
      ws,
      async (tx) => {
        const [admin] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM public.membership m JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.workspace_id=${ws}::uuid AND m.user_id=${userId}::uuid AND m.role='admin'
      AND m.status='active' AND u.status='active' AND w.status='ACTIVE'`;
        if (!admin) throw new ForbiddenException();
      },
      { requireTopLevel: true },
    );
  }
  run<T>(actor: Actor, replyId: string, fn: (tx: Tx, state: State | null, retainedUntil: number, answeredExternally: boolean) => Promise<T>) {
    if (mailboxOwnershipEnabled(this.config) &&
        ("binding" in actor || ("kind" in actor && actor.kind === "service") || actor.role !== "admin"))
      throw new ForbiddenException();
    const { workspaceId: ws, userId } = actor;
    return this.prisma.withWorkspace(
      ws,
      async (tx) => {
        const [admin] = await tx.$queryRaw<{ id: string }[]>`
    SELECT m.id FROM public.membership m JOIN public.users u ON u.id=m.user_id
    JOIN public.workspace w ON w.id=m.workspace_id
    WHERE m.workspace_id=${ws}::uuid AND m.user_id=${userId}::uuid AND m.role='admin'
      AND m.status='active' AND u.status='active' AND w.status='ACTIVE' FOR SHARE OF m,u,w`;
        if (!admin) throw new ForbiddenException();
        await lockOutreachReplyStop(tx, ws);
        const [parent] = await tx.$queryRaw<{ id: string; answered: boolean }[]>`
    SELECT id, EXISTS (
      SELECT 1 FROM public.outreach_sent_record s
      WHERE s.workspace_id=r.workspace_id AND s.reply_id=r.id AND s.kind='reply'
    ) AS answered FROM public.outreach_reply r WHERE r.workspace_id=${ws}::uuid AND r.id=${replyId}::uuid
     AND NOT EXISTS (SELECT 1 FROM public.followup_message m
       WHERE m.workspace_id=r.workspace_id AND m.reply_id=r.id AND
         (m.erased_at IS NOT NULL OR m.erasure_hold_at IS NOT NULL OR m.retention_until<=clock_timestamp()))
    FOR UPDATE OF r`;
        if (!parent) throw new NotFoundException();
        const [row] = await tx.$queryRaw<{
          snapshot: string; messageId: string; threadId: string; mailboxId: string; sourceSendId: string;
        }[]>`
    SELECT r.snapshot, r.message_id AS "messageId", r.thread_id AS "threadId",
           r.mailbox_id AS "mailboxId", r.source_send_id AS "sourceSendId"
    FROM public.outreach_manual_reply r JOIN public.followup_message m
     ON m.workspace_id=r.workspace_id AND m.id=r.message_id
    WHERE r.workspace_id=${ws}::uuid AND r.reply_id=${replyId}::uuid AND m.erased_at IS NULL
     AND m.erasure_hold_at IS NULL AND (m.retention_until IS NULL OR m.retention_until>clock_timestamp())
    FOR UPDATE OF r FOR SHARE OF m`;
        // All interactive paths, including replay and the preflight fast path,
        // pass this check before decrypting the snapshot or reading any action.
        const origin = mailboxOwnershipEnabled(this.config)
          ? await requireManualReplyOrigin(tx, ws, replyId, actor)
          : undefined;
        if (row && origin !== undefined && (!origin || row.messageId !== origin.messageId ||
            row.mailboxId !== origin.mailboxId || row.threadId !== origin.threadId))
          throw new NotFoundException();
        if (
          !row &&
          (await tx.outreachManualReply.findFirst({
            where: { workspaceId: ws, replyId },
            select: { version: true },
          }))
        )
          throw new NotFoundException();
        const state = row
          ? (JSON.parse(this.crypto.decryptSecret(ws, row.snapshot, "manual/v1/" + replyId)) as State)
          : null;
        if (state && origin && (state.source.replyId !== replyId || state.source.messageId !== origin.messageId ||
            state.source.threadId !== origin.threadId || state.source.mailboxId !== origin.mailboxId ||
            state.source.sendId !== row.sourceSendId || state.source.from !== origin.from))
          throw new NotFoundException();
        const envelope = state?.attempt?.envelope;
        if (envelope && origin && (envelope.workspaceId !== ws || envelope.threadId !== origin.threadId ||
            envelope.mailboxId !== origin.mailboxId || envelope.from !== origin.from))
          throw new NotFoundException();
        // An unsent attempt deliberately has no outbound archive. All other
        // claimed attempts require both messages for reads and handoff.
        const retainedUntil = state?.attempt && (state.status === "UNCONFIRMED" || state.status === "ACCEPTED") &&
          (state.attempt.phase === "reserved" || state.attempt.phase === "settled")
          ? await this.archiveDeadline(tx, ws, state.source, state.attempt.envelope.sendId)
          : Infinity;
        if (!(retainedUntil > Date.now())) throw new NotFoundException();
        const result = await fn(tx, state, retainedUntil, parent.answered);
        if (!(retainedUntil > Date.now())) throw new NotFoundException();
        return result;
      },
      { requireTopLevel: true },
    );
  }
  async archiveDeadline(
    tx: Tx, ws: string, source: Pick<Source, "messageId" | "replyId" | "threadId" | "mailboxId">, sendId: string,
  ): Promise<number> {
    const [pair] = await tx.$queryRaw<{ sourceUntil: Date | null; archiveUntil: Date | null }[]>`
      SELECT m.retention_until AS "sourceUntil", n.retention_until AS "archiveUntil"
      FROM public.followup_message m JOIN public.followup_message n
        ON n.workspace_id=m.workspace_id AND n.thread_id=m.thread_id AND n.mailbox_id=m.mailbox_id
      WHERE m.workspace_id=${ws}::uuid AND m.id=${source.messageId}::uuid AND m.reply_id=${source.replyId}::uuid
        AND m.thread_id=${source.threadId}::uuid AND m.mailbox_id=${source.mailboxId}::uuid AND m.direction='inbound'
        AND n.direction='outbound' AND n.send_id=${sendId}::uuid
        AND m.erased_at IS NULL AND m.erasure_hold_at IS NULL AND n.erased_at IS NULL AND n.erasure_hold_at IS NULL
        AND (m.retention_until IS NULL OR m.retention_until>clock_timestamp())
        AND (n.retention_until IS NULL OR n.retention_until>clock_timestamp()) FOR SHARE OF m,n`;
    return pair ? Math.min(pair.sourceUntil?.getTime() ?? Infinity, pair.archiveUntil?.getTime() ?? Infinity) : 0;
  }
  async save(tx: Tx, workspaceId: string, s: State, settle = false) {
    const { replyId, messageId, threadId, mailboxId, sendId: sourceSendId } = s.source;
    const data = {
      version: s.draft.version,
      snapshot: this.crypto.encryptSecret(workspaceId, JSON.stringify(s), "manual/v1/" + replyId)
        .ciphertext,
    };
    if (settle) {
      await tx.outreachManualReply.update({
        where: { workspaceId_replyId: { workspaceId, replyId } }, data,
      });
      return;
    }
    await tx.outreachManualReply.upsert({
      where: { workspaceId_replyId: { workspaceId, replyId } },
      create: { workspaceId, replyId, messageId, threadId, mailboxId, sourceSendId, ...data },
      update: data,
    });
  }
  async receipt(
    tx: Tx,
    workspaceId: string,
    replyId: string,
    requestId: string,
  ): Promise<Receipt | null> {
    const row = await tx.outreachManualReplyAction.findUnique({
      where: { workspaceId_replyId_requestId: { workspaceId, replyId, requestId } },
    });
    return row
      ? JSON.parse(
          this.crypto.decryptSecret(
            workspaceId,
            row.receipt,
            "manual/action/" + replyId + "/" + requestId,
          ),
        )
      : null;
  }
  async record(
    tx: Tx,
    actor: Actor,
    replyId: string,
    requestId: string,
    kind: string,
    value: Receipt,
    settle = false,
  ) {
    const { workspaceId, userId: actorId } = actor;
    const receipt = this.crypto.encryptSecret(
      workspaceId,
      JSON.stringify(value),
      "manual/action/" + replyId + "/" + requestId,
    ).ciphertext;
    if (settle)
      await tx.outreachManualReplyAction.update({
        where: { workspaceId_replyId_requestId: { workspaceId, replyId, requestId } },
        data: { receipt },
      });
    else
      await tx.outreachManualReplyAction.create({
        data: { workspaceId, replyId, requestId, actorId, kind, receipt },
      });
  }
  async isActiveAdminTx(tx: Tx, workspaceId: string, userId: string): Promise<boolean> {
    const [admin] = await tx.$queryRaw<{ id: string }[]>`
      SELECT m.id FROM public.membership m
      JOIN public.users u ON u.id = m.user_id
      JOIN public.workspace w ON w.id = m.workspace_id
      WHERE m.workspace_id = ${workspaceId}::uuid
        AND m.user_id = ${userId}::uuid
        AND m.role = 'admin'
        AND m.status = 'active'
        AND u.status = 'active'
        AND w.status = 'ACTIVE'
      FOR SHARE OF m, u, w`;
    return Boolean(admin);
  }
  async clearReason(tx: Tx, workspaceId: string, s: State["source"], formal = false): Promise<string | null> {
    const { contactRef } = s;
    await lockOutreachContact(tx, workspaceId, contactRef);
    const [box] = await tx.$queryRaw<
      { address: string; smtpHost: string | null; cipher: string | null; domainState: string | null; domainHealth: string | null; answered: boolean }[]
    >`SELECT m.address, m.smtp_host AS "smtpHost", m.credentials_ciphertext AS cipher,
             d.state AS "domainState", d.health_state AS "domainHealth",
             EXISTS (SELECT 1 FROM public.outreach_sent_record ext
                     WHERE ext.workspace_id=m.workspace_id AND ext.mailbox_id=m.id
                       AND ext.reply_id=${s.replyId}::uuid AND ext.thread_id=${s.threadId}::uuid
                       AND ext.kind='reply') AS answered
      FROM public.outreach_mailbox m
      LEFT JOIN public.outreach_domain d ON d.workspace_id = m.workspace_id AND d.id = m.domain_id
      WHERE m.workspace_id=${workspaceId}::uuid AND m.id=${s.mailboxId}::uuid AND m.state='ACTIVE' AND m.health_state='CLOSED'
      FOR SHARE OF m`;
    if (!box || box.address.trim().toLowerCase() !== s.from.toLowerCase()) return "MAILBOX_UNAVAILABLE";
    if (box.answered) return "EXTERNAL_REPLY_SENT";
    if (formal) {
      if (!box.smtpHost || !box.cipher || box.domainState !== "ACTIVE" || box.domainHealth !== "CLOSED") {
        return "MAILBOX_UNAVAILABLE";
      }
      const domain = s.from.trim().toLowerCase().split("@")[1] ?? "";
      const breakers = await tx.$queryRaw<{ state: string }[]>`
        SELECT state FROM public.outreach_breaker
        WHERE workspace_id=${workspaceId}::uuid AND (
          scope='workspace'
          OR (scope='mailbox' AND lower(scope_ref)=${s.from.trim().toLowerCase()})
          OR (scope='domain' AND lower(scope_ref)=${domain})
        ) FOR SHARE`;
      if (breakers.some((b) => b.state !== "CLOSED" && b.state !== "HALF_OPEN")) {
        return "MAILBOX_UNAVAILABLE";
      }
    }
    if (
      await tx.outreachUnsubscribeToken.findFirst({
        where: { workspaceId, contactRef, usedAt: { not: null } },
        select: { id: true },
      })
    )
      return "UNSUBSCRIBE";
    if (formal && this.crypto.enabled) {
      const keys = computeAllPiiBlindIndexes(
        this.crypto.requireKeyring(),
        workspaceId,
        s.to.trim().toLowerCase(),
        "followup.participant_email",
      );
      if (keys.length) {
        const usedTokens = await tx.$queryRaw<{ recipient: string | null }[]>`
          WITH candidates AS MATERIALIZED (
            SELECT t.recipient_email, t.used_at FROM public.outreach_unsubscribe_token t
            JOIN public.outreach_send n ON n.workspace_id=t.workspace_id AND n.unsubscribe_token_id=t.id
            JOIN public.followup_message m ON m.workspace_id=n.workspace_id AND m.send_id=n.id
            WHERE t.workspace_id=${workspaceId}::uuid
              AND t.contact_ref<>${contactRef}::uuid AND m.direction='outbound'
              AND EXISTS (SELECT 1 FROM public.followup_message_subject p
                WHERE p.workspace_id=m.workspace_id AND p.message_id=m.id AND p.subject_kind='address'
                  AND p.role='recipient' AND p.subject_id=ANY(${keys}::text[]))
            FOR SHARE OF t
          ) SELECT c.recipient_email AS recipient FROM candidates c WHERE c.used_at IS NOT NULL`;
        for (const token of usedTokens) {
          let recipient: string | null = null;
          try {
            recipient = token.recipient
              ? singleAddress(this.crypto.decryptField(workspaceId, token.recipient, OUTREACH_PII_PURPOSE.UNSUBSCRIBE_RECIPIENT_EMAIL))
              : null;
          } catch {
            recipient = null;
          }
          if (!recipient || recipient === s.to.trim().toLowerCase()) return "UNSUBSCRIBE";
        }
      }
    }
    const targetEmail = s.to.trim().toLowerCase();
    // 先于通用 OPT_OUT 判定精确回复原因（区分 COMPLAINT vs UNSUBSCRIBE），且硬退信严格按精确地址匹配（B-R08 / B-F02）。
    const blockedReplies = await tx.outreachReply.findMany({
      where: {
        workspaceId,
        contactRef,
        OR: [
          { kind: { in: ["UNSUBSCRIBE", "COMPLAINT"] } },
          { kind: "BOUNCE", bounceType: "HARD" },
          { classification: { in: ["NEGATIVE", "DELETION_REQUEST"] } },
        ],
      },
      select: { id: true, kind: true, bounceType: true, classification: true, recipientEmail: true },
    });
    if (blockedReplies.some((r) => r.kind === "COMPLAINT")) return "COMPLAINT";
    if (blockedReplies.some((r) => r.kind === "UNSUBSCRIBE")) return "UNSUBSCRIBE";
    const matchesTargetBounce = (stored: string | null): boolean => {
      if (!stored) return false;
      try {
        const plain = this.crypto.enabled
          ? this.crypto.decryptField(workspaceId, stored, OUTREACH_PII_PURPOSE.REPLY_RECIPIENT_EMAIL)
          : stored;
        return singleAddress(plain) === targetEmail;
      } catch {
        return false;
      }
    };
    if (
      blockedReplies.some(
        (r) => r.kind === "BOUNCE" && r.bounceType === "HARD" && matchesTargetBounce(r.recipientEmail),
      )
    ) {
      return "BOUNCE";
    }
    if (
      blockedReplies.some(
        (r) => r.classification === "NEGATIVE" || r.classification === "DELETION_REQUEST",
      )
    ) {
      return "REFUSAL";
    }
    const optOuts = await tx.outreachConsent.findMany({
      where: {
        workspaceId,
        contactRef,
        status: "OPT_OUT",
        channel: { in: ["email", "email_bounce"] },
      },
      select: { id: true, channel: true, source: true, evidence: true },
    });
    if (optOuts.some((row) => row.channel === "email" && row.source === "reply:complaint")) {
      return "COMPLAINT";
    }
    if (optOuts.some((row) => row.channel === "email")) {
      return "UNSUBSCRIBE";
    }
    const bounceConsents = optOuts.filter((row) => row.channel === "email_bounce");
    if (bounceConsents.length > 0) {
      const targetKeys = new Set(reviewAddressKeys(this.crypto, workspaceId, targetEmail));
      for (const row of bounceConsents) {
        const ev =
          row.evidence && typeof row.evidence === "object" && !Array.isArray(row.evidence)
            ? (row.evidence as Record<string, unknown>)
            : null;
        const key = typeof ev?.bounceAddressKey === "string" ? ev.bounceAddressKey : null;
        if (!key || targetKeys.has(key)) {
          return "BOUNCE";
        }
      }
    }
    if (await localEmailSuppression(tx, workspaceId, this.crypto, s.to,
      { contactRef }, "MANUAL_REPLY") !== "NO_LOCAL_MATCH") return "DNC_HELD";
    if ((await heldRecipientAddresses(tx, workspaceId, [s.to], this.crypto)).size) return "DNC_HELD";
    return null;
  }
  // Isolated dispatch also checks company/domain and pending synchronization.
  async dispatchHeld(tx: Tx, workspaceId: string, s: State["source"], companyName: string | null) {
    if (await localEmailSuppression(tx, workspaceId, this.crypto, s.to,
      { contactRef: s.contactRef }, "MANUAL_REPLY") !== "NO_LOCAL_MATCH") return true;
    const held = await heldReviewDrafts(tx, workspaceId, [
      { id: s.draftId, recipientEmail: s.to, companyName },
    ], this.crypto, true);
    if (held.size) return true;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtext('outreach-global-dnc'), 0)`;
    const pending = await inspectWorkspacePendingSuppressions(tx, workspaceId, this.crypto);
    if (pending.mode === "workspace_block") return true;
    const email = canonicalizeSuppressionChannel("email", s.to);
    return !email || pending.pendingEmails.has(email);
  }
  async clear(tx: Tx, workspaceId: string, s: Source) {
    return (await this.clearReason(tx, workspaceId, s)) === null;
  }
  async purgeExpired(workspaceId: string): Promise<number> {
    return this.prisma.withWorkspace(
      workspaceId,
      async (tx) => {
        await lockOutreachReplyStop(tx, workspaceId);
        const removed = await tx.$queryRaw<{ reply_id: string }[]>`
          DELETE FROM public.outreach_manual_reply r
          USING public.followup_message m
          WHERE r.workspace_id=${workspaceId}::uuid
            AND m.workspace_id=r.workspace_id
            AND m.id=r.message_id
            AND (
              m.erased_at IS NOT NULL
              OR m.erasure_hold_at IS NOT NULL
              OR (m.retention_until IS NOT NULL AND m.retention_until<=clock_timestamp())
            )
          RETURNING r.reply_id`;
        return removed.length;
      },
      { requireTopLevel: true },
    );
  }
}
