import type { Prisma } from "@prisma/client";
import type { Actor } from "../communication/communication-client.js";
import type { AppConfig } from "../config/configuration.js";
import { OPS_ENGINE_WORKSPACE } from "../service/engine-token.signer.js";
import type { ManualReplySourceService } from "./manual-reply-source.service.js";
import { z } from "zod";

const FORMAL_UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export type ManualReplyMode = "formal" | "stub" | "disabled";

/** Formal manual reply allowlist check. Separate from the isolated stub allowlist and default off. */
export function formalManualReplyEnabled(
  config: Partial<Pick<AppConfig, "OUTREACH_MANUAL_REPLY_ENABLED" | "OUTREACH_MANUAL_REPLY_FORMAL_WORKSPACES">> | undefined,
  workspaceId: string,
): boolean {
  if (process.env.COMMUNICATION_MODE === "stub") return false;
  if (config?.OUTREACH_MANUAL_REPLY_ENABLED !== true) return false;
  const ws = typeof workspaceId === "string" ? workspaceId.trim().toLowerCase() : "";
  if (!FORMAL_UUID.test(ws) || ws === OPS_ENGINE_WORKSPACE) return false;
  const allowed = config.OUTREACH_MANUAL_REPLY_FORMAL_WORKSPACES;
  return Array.isArray(allowed) && allowed.some((id) => id.trim().toLowerCase() === ws);
}

export type Source = NonNullable<Awaited<ReturnType<ManualReplySourceService["resolve"]>>>;
export type Tx = Prisma.TransactionClient;
const version = z.number().int().min(1).max(2147483646);
export const editSchema = z
  .object({
    expectedVersion: z.number().int().min(0).max(2147483645),
    requestId: z.string().uuid().toLowerCase().optional(),
    subject: z
      .string()
      .max(300)
      .regex(/^[^\p{Cc}\u2028\u2029]+$/u)
      .trim()
      .min(1),
    body: z
      .string()
      .max(20000)
      .refine((v) => !v.includes("\0"))
      .transform((v) => v.replace(/\r\n?/g, "\n").trim())
      .pipe(z.string().min(1)),
  })
  .strict();
export const actionSchema = z
  .object({ expectedVersion: version, requestId: z.string().uuid().toLowerCase() })
  .strict();
export const sendActionSchema = actionSchema
  .extend({
    expectedApprovalId: z.string().uuid().toLowerCase().nullable().optional(),
    retryOfSendId: z.string().uuid().toLowerCase().nullable().optional(),
  })
  .strict();
export const decisionSchema = actionSchema.extend({
  decision: z.enum(["approve", "decline"]),
  reason: z.string().trim().max(500).optional(),
});
export const commandSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("read") }).strict(),
  editSchema.extend({ kind: z.literal("edit") }),
  actionSchema.extend({ kind: z.literal("submit") }),
  sendActionSchema.extend({ kind: z.literal("send") }),
  decisionSchema.extend({ kind: z.literal("decide"), approvalId: z.string().uuid().toLowerCase() }),
]);
export type Command = z.infer<typeof commandSchema>;
export interface Envelope {
  workspaceId: string;
  threadId: string;
  mailboxId: string;
  sendId: string;
  messageId: string;
  inReplyTo: string;
  references: string[];
  from: string;
  to: string;
  subject: string;
  body: string;
}
export type Outcome = "NOT_SENT" | "UNCONFIRMED" | "ACCEPTED";
export interface State {
  id: string;
  source: Omit<Source, "text">;
  sourceDigest: string;
  draft: { version: number; subject: string; body: string };
  status: "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | Outcome;
  approvalId: string | null;
  batchId?: string | null;
  draftId?: string | null;
  lastNotSentSendId?: string | null;
  expires: number;
  digest: string | null;
  reasonCode: string | null;
  attempt?: {
    requestId: string;
    envelope: Envelope;
    inboundId?: string;
    phase?: "issued" | "queued" | "reserved" | "settled";
    owner?: string;
    batchId?: string;
    draftId?: string;
    approvalId?: string;
    authorizationId?: string;
    jobId?: string;
    /** Only in the encrypted snapshot, never in the draft, approval or response. */
    claimToken?: string;
  };
  editReceipts?: Record<string, { fingerprint: string; view: View }>;
}
export interface View {
  eligibility: boolean;
  mode?: "formal" | "stub";
  from: string | null;
  to: string | null;
  defaultSubject: string | null;
  draft: State["draft"] | null;
  status: State["status"] | "QUEUED" | null;
  reasonCode: string | null;
  approvalId: string | null;
  sendId: string | null;
}
export interface Receipt {
  fingerprint: string;
  view: View;
  reason?: string;
  envelope?: Envelope;
}
export const MANUAL_REPLY_STUB = Symbol("MANUAL_REPLY_STUB");
export const REQUIRED_PROOFS = [
  "consent",
  "dnc",
  "refusal",
  "unsubscribe",
  "bounce",
  "complaint",
  "sanctions",
  "jurisdiction",
  "health",
  "quota",
  "experiment",
  "footer",
  "workspace",
  "handoff",
] as const;
export interface InboundArchive {
  /** Direct parent first, then distinct References in the parser's newest-first order. */
  candidates: readonly string[];
  replyId: string;
  folder: string;
  uid: number;
  uidValidity: string;
}

export interface ManualReplyStub {
  mode: "stub";
  prove(
    tx: Tx,
    actor: Actor,
    source: Source,
    draft: State["draft"],
  ): Promise<Record<(typeof REQUIRED_PROOFS)[number], boolean>>;
  handoff(message: Envelope, mime: Buffer): Promise<Outcome>;
  verifyInbound?(
    actor: Actor,
    evidence: unknown,
  ): Promise<null | Pick<
    Envelope,
    "workspaceId" | "mailboxId" | "messageId" | "inReplyTo" | "from" | "to"
  > & { archive?: InboundArchive }>;
}
