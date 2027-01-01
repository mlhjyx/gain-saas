import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  type Actor,
  assertCommunicationEnabled,
} from "../communication/communication-client.js";
import type { AppConfig } from "../config/configuration.js";
import { assertManualReplyContent, containsInternalInfo } from "../content-evidence/content-evidence.service.js";
import { OPS_ENGINE_WORKSPACE } from "../service/engine-token.signer.js";
import { APP_CONFIG } from "../shared/config.module.js";
import { mailboxOwnershipEnabled } from "./mailbox-ownership.js";
import { bindLabMailbox, requireLabMailbox } from "./manual-reply-mailbox.js";
import { ManualReplySourceService } from "./manual-reply-source.service.js";
import { singleAddress } from "./manual-reply-headers.js";
import type { ManualReplyDispatch } from "./manual-reply-dispatch.js";
import { ManualReplyStore } from "./manual-reply.store.js";
import {
  commandSchema,
  formalManualReplyEnabled,
  MANUAL_REPLY_STUB,
  REQUIRED_PROOFS,
  type ManualReplyStub,
  type State,
  type View,
  type Source,
  type Command,
  type Tx,
  type Envelope,
  type Outcome,
} from "./manual-reply.types.js";
import { OutreachBatchService } from "./outreach-batch.service.js";
import { OutreachSendGate } from "./outreach-send.gate.js";
import { OutreachSendService } from "./outreach-send.service.js";
import { buildMimeMessage } from "./outreach-smtp.transport.js";
import { hashJson, manualReplyFreezeDigest } from "./outreach-content.js";
export { manualReplyFreezeDigest };

function conflict(code = "MANUAL_REPLY_CONFLICT"): never {
  throw new ConflictException({ error: { code, message: "请重新核对草稿、审批和原邮件" } });
}
function containsInternalReplyInfo({ subject, body }: Pick<State["draft"], "subject" | "body">): boolean {
  return containsInternalInfo(subject) || containsInternalInfo(body);
}
function header(raw: unknown) {
  if (typeof raw !== "string") conflict("INVALID_MESSAGE_ID");
  const id = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
  if (!/^[^<>@\s\p{Cc}]+@[^<>@\s\p{Cc}]+$/u.test(id) || Buffer.byteLength(id) > 898)
    conflict("INVALID_MESSAGE_ID");
  return "<" + id + ">";
}
const PROOF_REASONS: Record<(typeof REQUIRED_PROOFS)[number], string> = {
  consent: "BLOCKED_CONSENT",
  dnc: "DNC_HELD",
  refusal: "REFUSAL",
  unsubscribe: "UNSUBSCRIBE",
  bounce: "BOUNCE",
  complaint: "COMPLAINT",
  sanctions: "BLOCKED_SANCTIONS",
  jurisdiction: "BLOCKED_JURISDICTION",
  health: "MAILBOX_UNAVAILABLE",
  quota: "BLOCKED_QUOTA",
  experiment: "BLOCKED_EXPERIMENT",
  footer: "BLOCKED_FOOTER",
  workspace: "BLOCKED_WORKSPACE",
  handoff: "BLOCKED_HANDOFF",
};
const MAX_EDIT_RECEIPTS = 64;
const CLEANUP_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
function replyReferences(source: Pick<State["source"], "parentMessageId" | "references">) {
  const inReplyTo = header(source.parentMessageId);
  const references = [...new Set(source.references.map(header))]
    .filter((r) => r !== inReplyTo)
    .slice(-19);
  references.push(inReplyTo);
  while (Buffer.byteLength(references.join(" ")) > 900) references.shift();
  return { inReplyTo, references };
}
function isValidAngleMessageId(raw: unknown): raw is string {
  if (typeof raw !== "string" || !raw.startsWith("<") || !raw.endsWith(">")) return false;
  const id = raw.slice(1, -1);
  return /^[^<>@\s\p{Cc}]+@[^<>@\s\p{Cc}]+$/u.test(id) && Buffer.byteLength(id) <= 898;
}
function sameStringList(a: unknown, b: readonly string[]): boolean {
  return Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]);
}
function envelope(workspaceId: string, s: State, formal = false): Envelope {
  const { threadId, mailboxId, from, to } = s.source;
  const { inReplyTo, references } = replyReferences(s.source);
  const fromDomain = from.trim().toLowerCase().split("@")[1] ?? "";
  const domain = formal
    ? (/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i.test(fromDomain)
        ? fromDomain
        : conflict("INVALID_MESSAGE_ID"))
    : "manual.invalid";
  return {
    workspaceId,
    threadId,
    mailboxId,
    from,
    to,
    sendId: randomUUID(),
    messageId: "<" + randomUUID() + "@" + domain + ">",
    inReplyTo,
    references,
    subject: s.draft.subject,
    body: s.draft.body,
  };
}
function sourceBinding(src: Source): State["source"] {
  return {
    replyId: src.replyId,
    messageId: src.messageId,
    threadId: src.threadId,
    mailboxId: src.mailboxId,
    sendId: src.sendId,
    draftId: src.draftId,
    contactRef: src.contactRef,
    contactPointId: src.contactPointId,
    countryCode: src.countryCode,
    from: src.from,
    to: src.to,
    subject: src.subject,
    parentMessageId: src.parentMessageId,
    references: [...src.references],
    ...(src.requestedQuote ? { requestedQuote: true as const } : {}),
  };
}
function sourceBindingMatches(stored: State["source"], resolved: Source): boolean {
  return (
    hashJson(sourceBinding(resolved)) ===
    hashJson({
      replyId: stored.replyId,
      messageId: stored.messageId,
      threadId: stored.threadId,
      mailboxId: stored.mailboxId,
      sendId: stored.sendId,
      draftId: stored.draftId,
      contactRef: stored.contactRef,
      contactPointId: stored.contactPointId,
      countryCode: stored.countryCode,
      from: stored.from,
      to: stored.to,
      subject: stored.subject,
      parentMessageId: stored.parentMessageId,
      references: [...stored.references],
      ...(stored.requestedQuote ? { requestedQuote: true as const } : {}),
    })
  );
}
function envelopeMatchesState(
  ws: string,
  s: State,
  message: Envelope,
  reserved?: Envelope,
): boolean {
  if (!reserved) return false;
  const { inReplyTo, references } = replyReferences(s.source);
  if (
    !isValidAngleMessageId(message.messageId) ||
    message.messageId === inReplyTo ||
    references.includes(message.messageId)
  ) {
    return false;
  }
  return (
    message.workspaceId === ws &&
    message.threadId === s.source.threadId &&
    message.mailboxId === s.source.mailboxId &&
    message.from === s.source.from &&
    message.to === s.source.to &&
    message.subject === s.draft.subject &&
    message.body === s.draft.body &&
    message.inReplyTo === inReplyTo &&
    sameStringList(message.references, references) &&
    reserved.workspaceId === message.workspaceId &&
    reserved.threadId === message.threadId &&
    reserved.mailboxId === message.mailboxId &&
    reserved.sendId === message.sendId &&
    reserved.messageId === message.messageId &&
    reserved.inReplyTo === message.inReplyTo &&
    sameStringList(reserved.references, references) &&
    reserved.from === message.from &&
    reserved.to === message.to &&
    reserved.subject === message.subject &&
    reserved.body === message.body
  );
}
function freeze(ws: string, s: State) {
  return manualReplyFreezeDigest(ws, s);
}
function sourceHash(s: Source) {
  return hashJson([
    s.replyId,
    s.messageId,
    s.threadId,
    s.mailboxId,
    s.sendId,
    s.draftId,
    s.contactRef,
    s.contactPointId,
    s.countryCode,
    s.from,
    s.to,
    s.subject,
    s.parentMessageId,
    s.references,
    s.text,
  ]);
}
function view(
  s: State | null,
  source: Source | null,
  reason?: string,
  sourceReason?: string,
  mode?: "formal" | "stub",
): View {
  const locked = s?.source ?? source;
  const subject = locked?.subject?.trim() ?? "";
  return {
    eligibility: !!source && !reason,
    ...(mode ? { mode } : {}),
    from: locked?.from ?? null,
    to: locked?.to ?? null,
    defaultSubject: locked ? (/^re\s*:/i.test(subject) ? subject : "Re: " + subject) : null,
    draft: s?.draft ?? null,
    status: s?.attempt?.phase === "queued" && s.status === "UNCONFIRMED" ? "QUEUED" : s?.status ?? "DRAFT",
    reasonCode: reason ?? (source ? s?.reasonCode ?? null : sourceReason ?? s?.reasonCode ?? "SOURCE_UNVERIFIED"),
    approvalId: s?.approvalId ?? null,
    sendId: s?.attempt?.envelope.sendId ?? s?.lastNotSentSendId ?? null,
  };
}
function reset(s: State, reason: string) {
  s.status = s.attempt || s.lastNotSentSendId ? "NOT_SENT" : "DRAFT";
  s.approvalId = null;
  s.batchId = null;
  s.draftId = null;
  s.expires = 0;
  if (!s.attempt && !s.lastNotSentSendId) s.digest = null;
  s.reasonCode = reason;
}
function storeEditReceipt(s: State, requestId: string, fingerprint: string, output: View) {
  const entries = Object.entries(s.editReceipts ?? {});
  while (entries.length >= MAX_EDIT_RECEIPTS) entries.shift();
  entries.push([requestId, { fingerprint, view: output }]);
  s.editReceipts = Object.fromEntries(entries);
}
@Injectable()
export class ManualReplyService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  // Cleanup-only scopes survive allowlist revocation. They never grant reading or sending.
  private readonly cleanupScopes = new Set<string>();

  constructor(
    private readonly store: ManualReplyStore,
    private readonly sources: ManualReplySourceService,
    @Inject(APP_CONFIG) private readonly config: AppConfig,
    @Optional() @Inject(MANUAL_REPLY_STUB) private readonly stub?: ManualReplyStub,
    @Optional() @Inject("MANUAL_REPLY_DISPATCH") private readonly dispatch?: ManualReplyDispatch,
    @Optional() private readonly batches?: OutreachBatchService,
    @Optional() @Inject(forwardRef(() => OutreachSendService)) private readonly sends?: OutreachSendService,
    @Optional() private readonly sendGate?: OutreachSendGate,
  ) {}
  private get isStubMode() {
    return this.stub?.mode === "stub";
  }
  get approvalRequired() {
    return this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED !== false;
  }
  private addCleanupScope(raw: string) {
    const wsId = raw.trim().toLowerCase();
    if (CLEANUP_UUID.test(wsId) && wsId !== OPS_ENGINE_WORKSPACE) {
      this.cleanupScopes.add(wsId);
    }
  }
  private collectCleanupScopes(): string[] {
    if (process.env.NODE_ENV !== "test" || process.env.COMMUNICATION_MODE !== "stub") return [];
    for (const raw of (process.env.OUTREACH_MANUAL_REPLY_WORKSPACES ?? "").split(",")) {
      this.addCleanupScope(raw);
    }
    for (const raw of (process.env.COMMUNICATION_CLEANUP_WORKSPACES ?? "").split(",")) {
      this.addCleanupScope(raw);
    }
    return [...this.cleanupScopes];
  }
  async cleanupOnce(): Promise<number> {
    if (
      process.env.NODE_ENV !== "test" ||
      process.env.COMMUNICATION_MODE !== "stub" ||
      this.stub?.mode !== "stub" ||
      typeof this.store.purgeExpired !== "function"
    ) {
      return 0;
    }
    let removed = 0;
    let failed = false;
    for (const wsId of this.collectCleanupScopes()) {
      try {
        removed += await this.store.purgeExpired(wsId);
      } catch {
        failed = true;
      }
    }
    if (failed) process.emitWarning("MANUAL_REPLY_CLEANUP_FAILED");
    return removed;
  }
  onModuleInit() {
    if (
      process.env.NODE_ENV !== "test" ||
      process.env.COMMUNICATION_MODE !== "stub" ||
      this.stub?.mode !== "stub" ||
      typeof this.store.purgeExpired !== "function"
    ) {
      return;
    }
    this.collectCleanupScopes();
    if (this.timer) clearInterval(this.timer);
    const sweep = () => {
      void this.cleanupOnce().catch(() => process.emitWarning("MANUAL_REPLY_CLEANUP_FAILED"));
    };
    this.timer = setInterval(sweep, 60000);
    this.timer.unref();
  }
  onModuleDestroy() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
  private guard(actor: Actor) {
    if (this.isStubMode) {
      assertCommunicationEnabled("reply", actor.workspaceId);
      this.addCleanupScope(actor.workspaceId);
    } else if (!formalManualReplyEnabled(this.config, actor.workspaceId)) {
      throw new NotFoundException("NOT_FOUND");
    }
    if (actor.role !== "admin" || ("kind" in actor && actor.kind === "service"))
      throw new ForbiddenException();
  }
  private async resolveDetailed(
    actor: Actor,
    id: string,
    precheckedAdmin = false,
    historical = false,
  ): Promise<{ source: Source; reason?: undefined } | { source: null; reason: string }> {
    this.guard(actor);
    if (!precheckedAdmin) await this.store.assertActiveAdmin(actor);
    const resolved =
      typeof this.sources.resolveDetailed === "function"
        ? await this.sources.resolveDetailed(actor, id, historical && !!this.dispatch).catch(() => ({ source: null as null, reason: "SOURCE_UNVERIFIED" }))
        : await this.sources
            .resolve(actor, id)
            .then((source) => (source ? { source } : { source: null as null, reason: "SOURCE_UNVERIFIED" }))
            .catch(() => ({ source: null as null, reason: "SOURCE_UNVERIFIED" }));
    const src = resolved.source;
    if (!src) return { source: null, reason: resolved.reason ?? "SOURCE_UNVERIFIED" };
    if (src.replyId !== id) return { source: null, reason: "SOURCE_CHANGED" };
    if (![src.from, src.to].every((v) => z.string().email().safeParse(v).success))
      return { source: null, reason: "RECIPIENT_MISMATCH" };
    return { source: src };
  }
  private async retainedDetailed(tx: Tx, actor: Actor, src: Source): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (typeof this.sources.retainedDetailed === "function") {
      return this.sources.retainedDetailed(tx, actor, src);
    }
    return (await this.sources.retained(tx, actor, src))
      ? { ok: true }
      : { ok: false, reason: "SOURCE_CHANGED" };
  }
  private async permitReason(tx: Tx, a: Actor, s: State, src: Source): Promise<string | null> {
    if (!this.stub || this.stub.mode !== "stub") return "MANUAL_REPLY_BLOCKED";
    const clearBlock =
      typeof this.store.clearReason === "function"
        ? await this.store.clearReason(tx, a.workspaceId, src)
        : (await this.store.clear(tx, a.workspaceId, src))
          ? null
          : "MANUAL_REPLY_BLOCKED";
    if (clearBlock) return clearBlock;
    if (containsInternalReplyInfo(s.draft)) return "MANUAL_REPLY_BLOCKED";
    const proofs = await this.stub
      .prove(tx, a, structuredClone(src), structuredClone(s.draft))
      .catch(() => null);
    if (!proofs) return "MANUAL_REPLY_BLOCKED";
    const failed = REQUIRED_PROOFS.find((key) => proofs[key] !== true);
    return failed ? PROOF_REASONS[failed] : null;
  }
  async act(a: Actor, id: string, input: Command): Promise<View> {
    this.guard(a);
    await this.store.assertActiveAdmin(a);
    const parsed = commandSchema.safeParse(input);
    if (!parsed.success)
      throw new BadRequestException({
        error: { code: "INVALID_MANUAL_REPLY", message: "请检查回信参数" },
      });
    const c = parsed.data;
    if (!this.isStubMode) {
      return this.actFormal(a, id, c);
    }
    const ws = a.workspaceId;
    const lab = this.dispatch;
    const historical = c.kind === "read" || (c.kind === "send" && process.env.COMMUNICATION_MAIL_LAB !== "1");
    if (!lab && c.kind === "send" && process.env.COMMUNICATION_MEMORY_FIXTURE !== "1") conflict("MANUAL_REPLY_BLOCKED");
    if (lab || process.env.COMMUNICATION_MAIL_LAB === "1") {
      if (!lab) conflict("MANUAL_REPLY_BLOCKED");
      await lab.checkSession(a, historical);
    }
    const resolved = await this.resolveDetailed(a, id, true, historical);
    const fingerprint = hashJson([ws, id, a.userId, c]);
    const result = await this.store.run<{ view: View; reserve?: string; expiredApproval?: boolean }>(a, id, async (tx, s) => {
      this.guard(a);
      if (lab) await lab.authorize(tx, a, historical);
      if (lab && s?.attempt && s.status === "UNCONFIRMED" &&
          (s.attempt.phase === "issued" || s.attempt.phase === "queued") && s.expires <= Date.now()) {
        const req = s.attempt.requestId;
        await lab.expire(tx, ws, s);
        s.attempt = undefined;
        reset(s, "APPROVAL_EXPIRED");
        await this.store.save(tx, ws, s);
        const old = await this.store.receipt(tx, ws, id, req);
        if (old) await this.store.record(tx, a, id, req, "send", { ...old, view: view(s, null) }, true);
        return { view: view(s, null), expiredApproval: c.kind !== "read" };
      }
      const expired = Boolean(
        s &&
          (s.status === "APPROVED" || s.status === "PENDING_APPROVAL") &&
          s.expires <= Date.now(),
      );
      if (expired && s) {
        reset(s, "APPROVAL_EXPIRED");
        await this.store.save(tx, ws, s);
      }
      let source: Source | null = null;
      let sourceReason = resolved.source ? undefined : resolved.reason;
      if (resolved.source) {
        if (
          s &&
          (s.sourceDigest !== sourceHash(resolved.source) ||
            !sourceBindingMatches(s.source, resolved.source))
        ) {
          sourceReason = "SOURCE_CHANGED";
        } else {
          const retained = await this.retainedDetailed(tx, a, resolved.source);
          if (retained.ok) source = resolved.source;
          else sourceReason = retained.reason;
        }
      }
      if ("requestId" in c && c.requestId) {
        const actionOld = await this.store.receipt(tx, ws, id, c.requestId);
        const old = actionOld ?? s?.editReceipts?.[c.requestId];
        if (old) {
          if (old.fingerprint !== fingerprint) conflict("REQUEST_ID_REUSED");
          if (c.kind === "send") {
            // Only the original explicit send may resume a durable, unqueued authorization.
            if (lab && !historical && s?.attempt?.requestId === c.requestId && s.attempt.phase === "issued" &&
                s.attempt.owner === a.userId && s.status === "UNCONFIRMED") {
              return { view: old.view, reserve: s.attempt.envelope.sendId };
            }
            return { view: old.view };
          }
          if (c.kind === "submit" || c.kind === "decide") {
            if (
              s &&
              (expired ||
                s.status !== old.view.status ||
                s.approvalId !== old.view.approvalId ||
                s.draft.version !== old.view.draft?.version ||
                s.reasonCode !== old.view.reasonCode ||
                !source ||
                old.view.eligibility !== !!source)
            ) {
              const current = view(s, source, undefined, sourceReason);
              return { view: current };
            }
            return { view: old.view };
          }
          if (
            s &&
            (s.status !== old.view.status ||
              s.draft.version !== old.view.draft?.version ||
              s.reasonCode !== old.view.reasonCode ||
              !source ||
              old.view.eligibility !== !!source)
          ) {
            return { view: view(s, source, undefined, sourceReason) };
          }
          return { view: old.view };
        }
      }
      if (c.kind === "read") return { view: view(s, source, undefined, sourceReason) };
      if ((s?.draft.version ?? 0) !== c.expectedVersion) conflict("VERSION_CONFLICT");
      if (c.kind === "edit") {
        if (s && s.status !== "DRAFT") conflict();
        if (!s) {
          if (!source) conflict(sourceReason ?? "SOURCE_UNVERIFIED");
          s = {
            id: randomUUID(),
            source: sourceBinding(source),
            sourceDigest: sourceHash(source),
            draft: { version: 0, body: "", subject: "" },
            status: "DRAFT",
            approvalId: null,
            expires: 0,
            digest: null,
            reasonCode: null,
          };
        }
        if (containsInternalReplyInfo(c)) conflict("MANUAL_REPLY_BLOCKED");
        s.draft = { version: c.expectedVersion + 1, subject: c.subject, body: c.body };
        s.digest = null;
        s.reasonCode = null;
        const output = view(s, source, undefined, sourceReason);
        if (c.requestId) storeEditReceipt(s, c.requestId, fingerprint, output);
        await this.store.save(tx, ws, s);
        return { view: output };
      }
      if (!s) conflict(source ? "MANUAL_REPLY_CONFLICT" : (sourceReason ?? "SOURCE_UNVERIFIED"));
      if (!source) conflict(sourceReason ?? "SOURCE_UNVERIFIED");
      // Throwing inside this transaction would resurrect the expired approval on rollback.
      if ((c.kind === "send" || c.kind === "decide") && s.reasonCode === "APPROVAL_EXPIRED") {
        return { view: view(s, source), expiredApproval: true };
      }
      const digest = freeze(ws, s);
      if (s.digest && s.digest !== digest) conflict();
      const editable = s.status === "DRAFT" || s.status === "NOT_SENT";
      let reserve: string | undefined;
      let blocked: string | undefined;
      if (c.kind === "submit") {
        if (!editable) conflict();
        if (containsInternalReplyInfo(s.draft)) conflict("MANUAL_REPLY_BLOCKED");
        s.digest = digest;
        s.status = "PENDING_APPROVAL";
        s.reasonCode = null;
        s.approvalId = randomUUID();
        s.expires = Date.now() + this.config.OUTREACH_APPROVAL_TTL_HOURS * 3600000;
      } else if (c.kind === "decide") {
        if (s.status !== "PENDING_APPROVAL" || s.approvalId !== c.approvalId || s.digest !== digest)
          conflict();
        if (c.decision === "approve") {
          if (containsInternalReplyInfo(s.draft)) conflict("MANUAL_REPLY_BLOCKED");
          s.status = "APPROVED";
        } else reset(s, "APPROVAL_DECLINED");
      } else {
        if (s.status === "UNCONFIRMED") conflict("HANDOFF_UNCONFIRMED");
        if (s.status === "ACCEPTED") conflict("MANUAL_REPLY_CONFLICT");
        if (s.reasonCode === "APPROVAL_DECLINED") conflict("APPROVAL_DECLINED");
        const approved =
          s.status === "APPROVED" && s.approvalId && s.digest === digest && s.expires > Date.now();
        if (
          !approved &&
          (!editable || this.config.OUTREACH_ENTERPRISE_APPROVAL_REQUIRED !== false)
        )
          conflict("APPROVAL_REQUIRED");
        const blockReason = await this.permitReason(tx, a, s, source);
        if (lab && (historical || blockReason)) conflict(blockReason ?? "MANUAL_REPLY_BLOCKED");
        if (blockReason) blocked = blockReason;
        else {
          if (!approved) {
            s.approvalId = randomUUID();
            s.expires = Date.now() + this.config.OUTREACH_APPROVAL_TTL_HOURS * 3600000;
          }
          s.digest = digest;
          s.attempt = { requestId: c.requestId, envelope: envelope(ws, s) };
          reserve = s.attempt.envelope.sendId;
          // A lost commit acknowledgement must never create a dispatchable job.
          s.status = "UNCONFIRMED";
          s.reasonCode = "HANDOFF_UNCONFIRMED";
          if (lab) {
            s.attempt.phase = "issued";
            s.attempt.owner = a.userId;
            if (mailboxOwnershipEnabled(this.config)) await bindLabMailbox(tx, a, s);
            await lab.issue(tx, a, s);
          }
        }
      }
      await this.store.save(tx, ws, s);
      const output = view(s, source, blocked, undefined, "stub");
      await this.store.record(tx, a, id, c.requestId, c.kind, {
        fingerprint,
        view: output,
        reason: c.kind === "decide" ? c.reason : undefined,
        envelope: reserve ? s.attempt?.envelope : undefined,
      });
      return { view: output, reserve };
    });
    if (result.expiredApproval) conflict("APPROVAL_EXPIRED");
    if (!result.reserve) return result.view;
    if (lab) return this.advanceQueue(a, id, c, fingerprint, "enqueue");
    // Legacy memory-only stub: only the request that committed owns this capability.
    const freshRes = await this.resolveDetailed(a, id);
    return this.store.run(a, id, async (tx, s) => {
      this.guard(a);
      if (!s?.attempt || s.attempt.envelope.sendId !== result.reserve || s.status !== "UNCONFIRMED")
        conflict();
      const { requestId, envelope: message } = s.attempt;
      const receipt = await this.store.receipt(tx, ws, id, requestId);
      if (
        !receipt ||
        receipt.fingerprint !== fingerprint ||
        s.digest !== freeze(ws, s) ||
        !envelopeMatchesState(ws, s, message, receipt.envelope)
      )
        conflict();
      let outcome: Outcome = "NOT_SENT";
      let blockReason: string | null = null;
      let sourceRetained = false;
      const fresh = freshRes.source;
      if (!fresh) {
        blockReason = freshRes.reason;
      } else if (sourceHash(fresh) !== s.sourceDigest || !sourceBindingMatches(s.source, fresh)) {
        blockReason = "SOURCE_CHANGED";
      } else {
        const retained = await this.retainedDetailed(tx, a, fresh);
        if (!retained.ok) {
          blockReason = retained.reason;
        } else {
          sourceRetained = true;
          if (s.expires <= Date.now()) {
            blockReason = "APPROVAL_EXPIRED";
          } else {
            blockReason = await this.permitReason(tx, a, s, fresh);
          }
        }
      }
      const ready = blockReason === null && fresh !== null;
      if (ready && this.stub?.mode === "stub") {
        this.guard(a);
        try {
          const mime = buildMimeMessage({
            fromAddress: message.from,
            fromName: "",
            to: message.to,
            subject: message.subject,
            body: message.body,
            messageId: message.messageId.slice(1, -1),
            date: new Date(),
            headers: { "In-Reply-To": message.inReplyTo, References: message.references.join(" ") },
          });
          const response = await this.stub.handoff(
            structuredClone(message),
            Buffer.from(mime, "utf8"),
          );
          outcome = response === "ACCEPTED" || response === "NOT_SENT" ? response : "UNCONFIRMED";
        } catch {
          outcome = "UNCONFIRMED";
        }
      }
      s.status = outcome;
      s.reasonCode = !ready
        ? (blockReason ?? "MANUAL_REPLY_BLOCKED")
        : outcome === "ACCEPTED"
          ? null
          : outcome === "UNCONFIRMED"
            ? "HANDOFF_UNCONFIRMED"
            : outcome;
      if (outcome === "NOT_SENT") {
        s.approvalId = null;
        s.expires = 0;
      }
      await this.store.save(tx, ws, s);
      const keepEligible =
        !ready && blockReason === "APPROVAL_EXPIRED" && sourceRetained && fresh !== null;
      receipt.view = keepEligible
        ? view(s, fresh)
        : view(s, ready ? fresh : null, !ready ? (blockReason ?? "MANUAL_REPLY_BLOCKED") : undefined);
      await this.store.record(tx, a, id, requestId, "send", receipt, true);
      return receipt.view;
    });
  }
  /**
   * 正式手工回复命令处理：单顶层事务完成审批或确认入队，复用正式审批、v2 授权和共享队列。
   * 绝不在此路径调用模拟回环或直接发送 SMTP。
   */
  private async actFormal(a: Actor, id: string, c: Command): Promise<View> {
    const ws = a.workspaceId;
    if (!this.batches || !this.sends || !this.sendGate) {
      conflict("MANUAL_REPLY_BLOCKED");
    }
    const fingerprint = hashJson([ws, id, a.userId, c]);
    const resolved = await this.resolveDetailed(a, id, true, false);

    // 确认发送与读取前先核实已提交 250 回执对账及外部预检：
    // 绝不吞掉读库异常（B-F01）；对已提交 SMTP_HANDOFF_RECEIPT 的 UNCONFIRMED 自动触发对账收敛（B-R09）。
    let preflight:
      | Awaited<ReturnType<OutreachSendService["preflightManualReplyConfirm"]>>
      | undefined;
    let preflightDraftVersion: number | null = null;
    if (c.kind === "read" || c.kind === "send") {
      const preCheck = await this.store.run(a, id, async (tx, s) => {
        const old = c.kind === "send" ? await this.store.receipt(tx, ws, id, c.requestId) : null;
        let reconcileBatchId: string | null = null;
        if (s?.status === "UNCONFIRMED" && s.batchId && s.attempt?.phase !== "queued") {
          const sendRow = await tx.outreachSend.findFirst({
            where: { workspaceId: ws, batchId: s.batchId, deliveryState: "UNCONFIRMED" },
            select: { id: true },
          });
          if (sendRow) {
            const hasReceipt = await tx.outreachBatchEvent.findFirst({
              where: { workspaceId: ws, batchId: s.batchId, type: "SMTP_HANDOFF_RECEIPT" },
              select: { id: true },
            });
            if (hasReceipt) reconcileBatchId = s.batchId;
          }
        }
        // A cached draft can still be displayed by its current mailbox user
        // when IMAP is unavailable. Only a matching original enters preflight.
        if (mailboxOwnershipEnabled(this.config) && c.kind === "send" && !old && s && resolved.source) {
          if (s.sourceDigest !== sourceHash(resolved.source) || !sourceBindingMatches(s.source, resolved.source) ||
              !(await this.retainedDetailed(tx, a, resolved.source)).ok)
            return { old, draft: null, reconcileBatchId };
        }
        return { old, draft: s?.draft ?? null, reconcileBatchId };
      });
      if (preCheck.reconcileBatchId) {
        await this.sends.reconcileManualReplyReceipt(a, preCheck.reconcileBatchId);
      }
      if (c.kind === "send") {
        if (preCheck.old && !preCheck.reconcileBatchId) {
          if (preCheck.old.fingerprint !== fingerprint) conflict("REQUEST_ID_REUSED");
          if (preCheck.old.view.status !== "QUEUED") {
            return { ...preCheck.old.view, mode: "formal" };
          }
        }
        if (!preCheck.old && preCheck.draft && resolved.source) {
          preflightDraftVersion = preCheck.draft.version;
          preflight = await this.sends.preflightManualReplyConfirm(a, resolved.source, preCheck.draft);
        }
      }
    }

    const result = await this.store.run<{ view: View; expiredApproval?: boolean }>(a, id, async (tx, s, _deadline, answeredExternally) => {
      this.guard(a);
      // 清理已过期的待审/已批准或未准发排队批次
      if (
        s?.attempt &&
        s.status === "UNCONFIRMED" &&
        s.attempt.phase === "queued" &&
        s.expires <= Date.now()
      ) {
        const expiredOk = await this.batches!.expireManualReplyInTx(tx, ws, s);
        if (expiredOk) {
          const req = s.attempt.requestId;
          s.attempt = undefined;
          reset(s, "APPROVAL_EXPIRED");
          await this.store.save(tx, ws, s);
          const old = await this.store.receipt(tx, ws, id, req);
          if (old) {
            await this.store.record(tx, a, id, req, "send", { ...old, view: view(s, null, undefined, undefined, "formal") }, true);
          }
          return { view: view(s, null, undefined, undefined, "formal"), expiredApproval: c.kind !== "read" };
        }
      }
      // B-R08：若已入队但尚未准发的人工回复已被外部退订/硬退/投诉取消或撤权，读取或重放时统一收敛状态。
      if (
        s?.attempt &&
        s.status === "UNCONFIRMED" &&
        s.attempt.phase === "queued" &&
        s.batchId
      ) {
        const hasSend = await tx.outreachSend.findFirst({
          where: { workspaceId: ws, batchId: s.batchId },
          select: { id: true },
        });
        if (!hasSend) {
          const [curBatch, curJob, curAuth] = await Promise.all([
            tx.outreachBatch.findFirst({
              where: { workspaceId: ws, id: s.batchId, purpose: "MANUAL_REPLY" },
              select: { status: true, authorizationId: true, manualSendId: true },
            }),
            tx.outreachSendJob.findFirst({
              where: { workspaceId: ws, batchId: s.batchId, purpose: "MANUAL_REPLY" },
              orderBy: { createdAt: "desc" },
              select: { state: true, lastError: true },
            }),
            s.attempt.authorizationId
              ? tx.campaignExecutionAuthorization.findFirst({
                  where: { workspaceId: ws, id: s.attempt.authorizationId, purpose: "MANUAL_REPLY" },
                  select: { state: true, revokedAt: true },
                })
              : Promise.resolve(null),
          ]);
          const cancelledExternally =
            curJob?.state === "CANCELLED" ||
            curBatch?.status === "CANCELLED" ||
            curAuth?.state === "REVOKED" ||
            Boolean(curAuth?.revokedAt);
          if (cancelledExternally && curJob?.state !== "CLAIMED") {
            const clearCode = await this.store.clearReason(tx, ws, s.source, true);
            const reasonCode = clearCode ?? curJob?.lastError ?? "MANUAL_REPLY_BLOCKED";
            const now = new Date();
            await tx.outreachSendJob.updateMany({
              where: { workspaceId: ws, batchId: s.batchId, purpose: "MANUAL_REPLY", state: "PENDING" },
              data: { state: "CANCELLED", claimToken: null, lastError: reasonCode.slice(0, 1000) },
            });
            await tx.outreachDraft.updateMany({
              where: {
                workspaceId: ws,
                batchId: s.batchId,
                purpose: "MANUAL_REPLY",
                status: { in: ["PENDING_APPROVAL", "APPROVED"] },
              },
              data: { status: "FAILED", rejectionReason: reasonCode.slice(0, 500) },
            });
            await tx.outreachBatch.updateMany({
              where: { workspaceId: ws, id: s.batchId, purpose: "MANUAL_REPLY", status: "QUEUED" },
              data: { status: "CANCELLED" },
            });
            const authId = curBatch?.authorizationId ?? s.attempt.authorizationId;
            if (authId) {
              await tx.campaignExecutionAuthorization.updateMany({
                where: { workspaceId: ws, id: authId, purpose: "MANUAL_REPLY", state: "ISSUED", uses: 0 },
                data: { state: "REVOKED", revokedAt: now, revokeReason: reasonCode.slice(0, 200) },
              });
            }
            const req = s.attempt.requestId;
            const settledSendId = curBatch?.manualSendId ?? s.attempt.envelope.sendId;
            s.status = "NOT_SENT";
            s.attempt.phase = "settled";
            s.lastNotSentSendId = settledSendId;
            s.approvalId = null;
            s.batchId = null;
            s.draftId = null;
            s.expires = 0;
            s.reasonCode = reasonCode;
            await this.store.save(tx, ws, s, true);
            const old = await this.store.receipt(tx, ws, id, req);
            if (old) {
              old.view = {
                ...old.view,
                status: "NOT_SENT",
                reasonCode,
                approvalId: null,
                sendId: settledSendId,
                eligibility: clearCode ? false : old.view.eligibility,
              };
              // Settlement updates the receipt only, preserving its original actor.
              await this.store.record(tx, a, id, req, "send", old, true);
            }
          }
        }
      }
      const expired = Boolean(
        s &&
          (s.status === "APPROVED" || s.status === "PENDING_APPROVAL") &&
          s.expires <= Date.now(),
      );
      if (expired && s) {
        await this.batches!.expireManualReplyInTx(tx, ws, s);
        reset(s, "APPROVAL_EXPIRED");
        await this.store.save(tx, ws, s);
      }

      let source: Source | null = null;
      let sourceReason = resolved.source ? undefined : resolved.reason;
      if (resolved.source) {
        if (
          s &&
          (s.sourceDigest !== sourceHash(resolved.source) ||
            !sourceBindingMatches(s.source, resolved.source))
        ) {
          sourceReason = "SOURCE_CHANGED";
        } else {
          const retained = await this.retainedDetailed(tx, a, resolved.source);
          if (retained.ok) source = resolved.source;
          else sourceReason = retained.reason;
        }
      }

      if ("requestId" in c && c.requestId) {
        const actionOld = await this.store.receipt(tx, ws, id, c.requestId);
        const old = actionOld ?? s?.editReceipts?.[c.requestId];
        if (old) {
          if (old.fingerprint !== fingerprint) conflict("REQUEST_ID_REUSED");
          if (c.kind === "send") {
            return { view: { ...old.view, mode: "formal" } };
          }
          if (c.kind === "submit" || c.kind === "decide") {
            if (
              s &&
              (expired ||
                s.status !== old.view.status ||
                s.approvalId !== old.view.approvalId ||
                s.draft.version !== old.view.draft?.version ||
                s.reasonCode !== old.view.reasonCode ||
                !source ||
                old.view.eligibility !== !!source)
            ) {
              return { view: view(s, source, undefined, sourceReason, "formal") };
            }
            return { view: { ...old.view, mode: "formal" } };
          }
          if (
            s &&
            (s.status !== old.view.status ||
              s.draft.version !== old.view.draft?.version ||
              s.reasonCode !== old.view.reasonCode ||
              !source ||
              old.view.eligibility !== !!source)
          ) {
            return { view: view(s, source, undefined, sourceReason, "formal") };
          }
          return { view: { ...old.view, mode: "formal" } };
        }
      }

      // An operator already answered this exact inbound message elsewhere.
      // Keep drafts and immutable attempt receipts, and still allow declining approval.
      if (answeredExternally && (c.kind === "submit" || (c.kind === "decide" && c.decision === "approve"))) {
        conflict("EXTERNAL_REPLY_SENT");
      }

      if (c.kind === "read") {
        let complianceBlock: string | undefined;
        if (source && s?.status !== "ACCEPTED" && s?.status !== "UNCONFIRMED") {
          const clearBlock = await this.store.clearReason(tx, ws, source, true);
          if (clearBlock) complianceBlock = clearBlock;
        }
        return { view: view(s, source, complianceBlock, sourceReason, "formal") };
      }

      if ((s?.draft.version ?? 0) !== c.expectedVersion) conflict("VERSION_CONFLICT");

      if (c.kind === "edit") {
        if (s && s.status !== "DRAFT") conflict();
        if (!s) {
          if (!source) conflict(sourceReason ?? "SOURCE_UNVERIFIED");
          s = {
            id: randomUUID(),
            source: sourceBinding(source),
            sourceDigest: sourceHash(source),
            draft: { version: 0, body: "", subject: "" },
            status: "DRAFT",
            approvalId: null,
            batchId: null,
            draftId: null,
            lastNotSentSendId: null,
            expires: 0,
            digest: null,
            reasonCode: null,
          };
        }
        assertManualReplyContent(c.subject, c.body);
        s.draft = { version: c.expectedVersion + 1, subject: c.subject, body: c.body };
        s.digest = null;
        s.reasonCode = null;
        const output = view(s, source, undefined, sourceReason, "formal");
        if (c.requestId) storeEditReceipt(s, c.requestId, fingerprint, output);
        await this.store.save(tx, ws, s);
        return { view: output };
      }

      if (!s) conflict(source ? "MANUAL_REPLY_CONFLICT" : (sourceReason ?? "SOURCE_UNVERIFIED"));
      if (!source) conflict(sourceReason ?? "SOURCE_UNVERIFIED");
      if ((c.kind === "send" || c.kind === "decide") && s.reasonCode === "APPROVAL_EXPIRED") {
        return { view: view(s, source, undefined, undefined, "formal"), expiredApproval: true };
      }

      const digest = freeze(ws, s);
      if (s.digest && s.digest !== digest) conflict();
      const editable = s.status === "DRAFT" || s.status === "NOT_SENT";

      if (c.kind === "submit") {
        if (!editable) conflict();
        assertManualReplyContent(s.draft.subject, s.draft.body);
        const origin = await this.sends!.traceManualReplyOriginTx(tx, ws, source);
        if (!origin) conflict("SOURCE_CHANGED");
        const expiresAt = new Date(Date.now() + this.config.OUTREACH_APPROVAL_TTL_HOURS * 3600_000);
        const submitted = await this.batches!.submitManualReplyInTx(
          tx,
          a,
          s,
          { companyName: origin.companyName },
          expiresAt,
        );
        s.digest = submitted.digest;
        s.status = "PENDING_APPROVAL";
        s.reasonCode = null;
        s.approvalId = submitted.approvalId;
        s.batchId = submitted.batchId;
        s.draftId = submitted.draftId;
        s.expires = expiresAt.getTime();
        await this.store.save(tx, ws, s);
        const output = view(s, source, undefined, undefined, "formal");
        await this.store.record(tx, a, id, c.requestId, "submit", { fingerprint, view: output });
        return { view: output };
      }

      if (c.kind === "decide") {
        if (s.status !== "PENDING_APPROVAL" || s.approvalId !== c.approvalId || s.digest !== digest) {
          conflict();
        }
        if (c.decision === "approve") {
          assertManualReplyContent(s.draft.subject, s.draft.body);
        }
        await this.batches!.decideManualReplyInTx(tx, a, s, c.decision, c.reason);
        if (c.decision === "approve") {
          s.status = "APPROVED";
          s.reasonCode = null;
        } else {
          reset(s, "APPROVAL_DECLINED");
        }
        await this.store.save(tx, ws, s);
        const output = view(s, source, undefined, undefined, "formal");
        await this.store.record(tx, a, id, c.requestId, "decide", {
          fingerprint,
          view: output,
          reason: c.reason,
        });
        return { view: output };
      }

      // c.kind === "send": 明确确认发送，在同一顶层事务中原子签发 v2 授权并入队唯一作业。
      if (s.status === "UNCONFIRMED") conflict("HANDOFF_UNCONFIRMED");
      if (s.status === "ACCEPTED") conflict("MANUAL_REPLY_CONFLICT");
      if (s.reasonCode === "APPROVAL_DECLINED") conflict("APPROVAL_DECLINED");

      // 确认幂等校验：防止首次快速 NOT_SENT 后，迟到的旧点击被误当作重新确认。
      const expectedRetry = s.lastNotSentSendId ?? null;
      const givenRetry = c.retryOfSendId ?? null;
      if (givenRetry !== expectedRetry) conflict("MANUAL_REPLY_CONFLICT");

      const approved = Boolean(
        s.status === "APPROVED" && s.approvalId && s.batchId && s.draftId && s.digest === digest && s.expires > Date.now(),
      );
      if (approved) {
        if (c.expectedApprovalId !== s.approvalId) conflict("MANUAL_REPLY_CONFLICT");
      } else {
        if (!editable || this.approvalRequired) conflict("APPROVAL_REQUIRED");
        if ((c.expectedApprovalId ?? null) !== null) conflict("MANUAL_REPLY_CONFLICT");
      }

      if (!this.sendGate!.enabled() || this.sends!.isShadowMode()) conflict("OUTREACH_SEND_DISABLED");
      if (!preflight) conflict("MANUAL_REPLY_BLOCKED");
      if (preflightDraftVersion !== s.draft.version) conflict("VERSION_CONFLICT");
      if (!preflight.ok) conflict(preflight.code);
      assertManualReplyContent(s.draft.subject, s.draft.body);

      const clearBlock = await this.store.clearReason(tx, ws, source, true);
      if (clearBlock) conflict(clearBlock);
      const origin = await this.sends!.traceManualReplyOriginTx(tx, ws, source);
      if (!origin) conflict("SOURCE_CHANGED");
      if (await this.store.dispatchHeld(tx, ws, source, origin.companyName)) conflict("DNC_HELD");
      if (origin.experimentId) {
        const [exp] = await tx.$queryRaw<{ state: string }[]>`
          SELECT state FROM public.outreach_experiment
          WHERE workspace_id = ${ws}::uuid AND id = ${origin.experimentId}::uuid
          FOR SHARE
        `;
        if (!exp || (exp.state === "RUNNING" && await tx.outreachExperimentAssignment.findFirst({
          where: {
            workspaceId: ws,
            experimentId: origin.experimentId,
            subjectType: "contact",
            subjectRef: source.contactRef,
            arm: "holdout",
          },
          select: { id: true },
        }))) {
          conflict("BLOCKED_EXPERIMENT");
        }
      }

      const env = envelope(ws, s, true);
      const expiresAt = approved
        ? new Date(s.expires)
        : new Date(Date.now() + this.config.OUTREACH_APPROVAL_TTL_HOURS * 3600_000);
      const queued = await this.batches!.queueManualReplyInTx(
        tx,
        a,
        s,
        { companyName: origin.companyName },
        {
          approved,
          requestId: c.requestId,
          sendId: env.sendId,
          messageId: env.messageId,
          inReplyTo: env.inReplyTo,
          references: env.references,
          expiresAt,
        },
      );
      s.digest = digest;
      s.approvalId = queued.approvalId;
      s.batchId = queued.batchId;
      s.draftId = queued.draftId;
      s.expires = expiresAt.getTime();
      s.status = "UNCONFIRMED";
      s.reasonCode = null;
      s.attempt = {
        requestId: c.requestId,
        envelope: env,
        phase: "queued",
        owner: a.userId,
        batchId: queued.batchId,
        draftId: queued.draftId,
        approvalId: queued.approvalId,
        authorizationId: queued.authorizationId,
        jobId: queued.jobId,
      };
      await this.store.save(tx, ws, s);
      const output = view(s, source, undefined, undefined, "formal");
      await this.store.record(tx, a, id, c.requestId, "send", {
        fingerprint,
        view: output,
        envelope: env,
      });
      return { view: output };
    });

    if (result.expiredApproval) conflict("APPROVAL_EXPIRED");
    return result.view;
  }

  // Called only by the isolated test host. No HTTP job or delivery endpoint.
  async runQueued(a: Actor, id: string, requestId: string): Promise<View> {
    this.guard(a);
    if (!this.dispatch) conflict();
    await this.dispatch.checkSession(a);
    const c = await this.store.run(a, id, async (tx, s) => {
      await this.dispatch!.authorize(tx, a);
      if (!s || s.attempt?.owner !== a.userId || s.attempt.requestId !== requestId) conflict();
      return commandSchema.parse({ kind: "send", expectedVersion: s.draft.version, requestId });
    });
    return this.advanceQueue(a, id, c, hashJson([a.workspaceId, id, a.userId, c]), "claim");
  }

  private async advanceQueue(a: Actor, id: string, c: Command, fingerprint: string,
    action: "enqueue" | "claim"): Promise<View> {
    const lab = this.dispatch;
    if (!lab || c.kind !== "send" || this.stub?.mode !== "stub") conflict();
    const ws = a.workspaceId;
    await lab.checkSession(a);
    const { source } = await this.resolveDetailed(a, id);
    const result = await this.store.run<{ output: View; handoff?: () => Promise<void> }>(a, id, async (tx, s) => {
      this.guard(a);
      await lab.authorize(tx, a);
      const receipt = await this.store.receipt(tx, ws, id, c.requestId);
      if (!s?.attempt || !receipt || receipt.fingerprint !== fingerprint ||
          s.attempt.owner !== a.userId || s.attempt.requestId !== c.requestId ||
          s.digest !== freeze(ws, s) || !envelopeMatchesState(ws, s, s.attempt.envelope, receipt.envelope)) conflict();
      const expected = action === "enqueue" ? "issued" : "queued";
      if (s.attempt.phase !== expected || s.status !== "UNCONFIRMED") return { output: receipt.view };
      if (!source || sourceHash(source) !== s.sourceDigest || !sourceBindingMatches(s.source, source) ||
          !(await this.retainedDetailed(tx, a, source)).ok) conflict("SOURCE_CHANGED");
      const binding = mailboxOwnershipEnabled(this.config) ? await requireLabMailbox(tx, a, s) : undefined;
      const block = await this.permitReason(tx, a, s, source);
      if (block) conflict(block);
      let handoff: (() => Promise<void>) | undefined;
      if (action === "enqueue") {
        await lab.enqueue(tx, a, s);
        s.attempt.phase = "queued";
        s.reasonCode = null;
      } else {
        handoff = await lab.reserve(tx, a, s, this.stub!, fingerprint, this.store, binding);
        s.attempt.phase = "reserved";
        s.reasonCode = "HANDOFF_UNCONFIRMED";
      }
      await this.store.save(tx, ws, s);
      receipt.view = view(s, source);
      await this.store.record(tx, a, id, c.requestId, "send", receipt, true);
      return { output: receipt.view, handoff };
    });
    if (!result.handoff) return result.output;
    // The committed attempt owns its outcome even when the operator has since
    // lost access. Reauthorize separately before exposing any receipt or draft.
    await result.handoff();
    this.guard(a);
    return this.store.run(a, id, async (tx, s) => {
      await lab.authorize(tx, a, true);
      const receipt = await this.store.receipt(tx, ws, id, c.requestId);
      if (!s?.attempt || !receipt || receipt.fingerprint !== fingerprint ||
          s.attempt.requestId !== c.requestId || s.attempt.envelope.sendId !== result.output.sendId ||
          s.attempt.phase !== "settled" || !envelopeMatchesState(ws, s, s.attempt.envelope, receipt.envelope)) conflict();
      return receipt.view;
    });
  }

  // Internal stub only. There is deliberately no HTTP route for asserting delivery.
  async loopback(a: Actor, id: string, evidence: unknown) {
    this.guard(a);
    await this.store.assertActiveAdmin(a);
    if (this.stub?.mode !== "stub" || !this.stub.verifyInbound) conflict();
    if (this.dispatch) await this.dispatch.checkSession(a, true);
    const incoming = await this.stub.verifyInbound(a, evidence);
    const resolved = await this.resolveDetailed(a, id, true, true);
    const src = resolved.source;
    return this.store.run(a, id, async (tx, s) => {
      this.guard(a);
      if (
        !incoming ||
        typeof incoming.messageId !== "string" ||
        typeof incoming.inReplyTo !== "string" ||
        typeof incoming.from !== "string" ||
        typeof incoming.to !== "string" ||
        !s?.attempt ||
        !src ||
        sourceHash(src) !== s.sourceDigest ||
        !sourceBindingMatches(s.source, src) ||
        !(await this.retainedDetailed(tx, a, src)).ok ||
        !["ACCEPTED", "UNCONFIRMED"].includes(s.status)
      )
        conflict();
      const m = s.attempt.envelope;
      const receipt = await this.store.receipt(tx, a.workspaceId, id, s.attempt.requestId);
      if (
        !receipt ||
        s.digest !== freeze(a.workspaceId, s) ||
        !envelopeMatchesState(a.workspaceId, s, m, receipt.envelope)
      )
        conflict();
      const key = header(incoming.messageId);
      if (
        incoming.workspaceId !== a.workspaceId ||
        incoming.mailboxId !== m.mailboxId ||
        header(incoming.inReplyTo) !== m.messageId ||
        singleAddress(incoming.from) !== m.to.toLowerCase() ||
        singleAddress(incoming.to) !== m.from.toLowerCase() ||
        key === m.messageId ||
        m.references.includes(key)
      )
        conflict();
      if (s.attempt.inboundId && s.attempt.inboundId !== key) conflict();
      if (s.attempt.phase) {
        if (!this.dispatch || !incoming.archive || !["reserved", "settled"].includes(s.attempt.phase)) conflict();
        await this.dispatch.reconcile(tx, a, s, key.slice(1, -1), incoming.archive);
        s.attempt.phase = "settled";
      }
      if (!s.attempt.inboundId) {
        s.attempt.inboundId = key;
        s.status = "ACCEPTED";
        s.reasonCode = null;
        await this.store.save(tx, a.workspaceId, s);
        receipt.view = view(s, src);
        await this.store.record(tx, a, id, s.attempt.requestId, "send", receipt, true);
        await this.store.record(tx, a, id, randomUUID(), "loopback", {
          fingerprint: hashJson(incoming),
          view: receipt.view,
        });
      }
      return { threadId: m.threadId, sendId: m.sendId, status: s.status };
    });
  }
}
