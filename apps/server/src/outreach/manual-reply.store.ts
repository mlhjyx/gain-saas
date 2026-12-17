import { ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../shared/prisma.service.js";
import { PiiCryptoService } from "../shared/pii-crypto.service.js";
import type { Actor } from "../communication/communication-client.js";
import type { Receipt, State, Tx, Source } from "./manual-reply.types.js";
import { heldRecipientAddresses } from "./outreach-recipient-review.store.js";
import { lockOutreachContact, lockOutreachReplyStop } from "./outreach-dispatch-lock.js";

@Injectable()
export class ManualReplyStore {
  constructor(
    private readonly prisma: PrismaService,
    private readonly crypto: PiiCryptoService,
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
  run<T>(actor: Actor, replyId: string, fn: (tx: Tx, state: State | null) => Promise<T>) {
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
        const [parent] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM public.outreach_reply WHERE workspace_id=${ws}::uuid AND id=${replyId}::uuid FOR UPDATE`;
        if (!parent) throw new NotFoundException();
        const [row] = await tx.$queryRaw<{ snapshot: string }[]>`
    SELECT r.snapshot FROM public.outreach_manual_reply r JOIN public.followup_message m
     ON m.workspace_id=r.workspace_id AND m.id=r.message_id
    WHERE r.workspace_id=${ws}::uuid AND r.reply_id=${replyId}::uuid AND m.erased_at IS NULL
     AND m.erasure_hold_at IS NULL AND (m.retention_until IS NULL OR m.retention_until>clock_timestamp())
    FOR UPDATE OF r FOR SHARE OF m`;
        if (
          !row &&
          (await tx.outreachManualReply.findFirst({
            where: { workspaceId: ws, replyId },
            select: { version: true },
          }))
        )
          throw new NotFoundException();
        return fn(
          tx,
          row
            ? (JSON.parse(
                this.crypto.decryptSecret(ws, row.snapshot, "manual/v1/" + replyId),
              ) as State)
            : null,
        );
      },
      { requireTopLevel: true },
    );
  }
  async save(tx: Tx, workspaceId: string, s: State) {
    const { replyId, messageId, threadId, mailboxId, sendId: sourceSendId } = s.source;
    const data = {
      version: s.draft.version,
      snapshot: this.crypto.encryptSecret(workspaceId, JSON.stringify(s), "manual/v1/" + replyId)
        .ciphertext,
    };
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
  async clearReason(tx: Tx, workspaceId: string, s: Source): Promise<string | null> {
    const { contactRef } = s;
    await lockOutreachContact(tx, workspaceId, contactRef);
    const [box] = await tx.$queryRaw<
      { address: string }[]
    >`SELECT address FROM public.outreach_mailbox
    WHERE workspace_id=${workspaceId}::uuid AND id=${s.mailboxId}::uuid AND state='ACTIVE' AND health_state='CLOSED' FOR SHARE`;
    if (!box || box.address.trim().toLowerCase() !== s.from.toLowerCase()) return "MAILBOX_UNAVAILABLE";
    if (
      await tx.outreachUnsubscribeToken.findFirst({
        where: { workspaceId, contactRef, usedAt: { not: null } },
        select: { id: true },
      })
    )
      return "UNSUBSCRIBE";
    const optOut = await tx.outreachConsent.findFirst({
      where: {
        workspaceId,
        contactRef,
        status: "OPT_OUT",
        channel: { in: ["email", "email_bounce"] },
      },
      select: { id: true, channel: true },
    });
    if (optOut) return optOut.channel === "email_bounce" ? "BOUNCE" : "UNSUBSCRIBE";
    const blockedReply = await tx.outreachReply.findFirst({
      where: {
        workspaceId,
        contactRef,
        OR: [
          { kind: { in: ["UNSUBSCRIBE", "COMPLAINT"] } },
          { kind: "BOUNCE", bounceType: "HARD" },
          { classification: { in: ["NEGATIVE", "DELETION_REQUEST"] } },
        ],
      },
      select: { id: true, kind: true, bounceType: true, classification: true },
    });
    if (blockedReply) {
      if (blockedReply.kind === "COMPLAINT") return "COMPLAINT";
      if (blockedReply.kind === "UNSUBSCRIBE") return "UNSUBSCRIBE";
      if (blockedReply.kind === "BOUNCE" && blockedReply.bounceType === "HARD") return "BOUNCE";
      return "REFUSAL";
    }
    if ((await heldRecipientAddresses(tx, workspaceId, [s.to], this.crypto)).size) return "DNC_HELD";
    return null;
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
