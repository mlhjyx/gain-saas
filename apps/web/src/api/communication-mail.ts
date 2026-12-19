import { newAttemptId } from "#/utils/attempt-id";
import { communicationHeaders } from "#/api/communication";
import { requestClient } from "./request";

export type Content = { subject: string; body: string };
export type ManualView = {
  eligibility: boolean;
  mode?: "formal" | "stub";
  approvalRequired: boolean;
  from: string | null;
  to: string | null;
  defaultSubject: string | null;
  draft: (Content & { version: number }) | null;
  status:
    | "DRAFT"
    | "PENDING_APPROVAL"
    | "APPROVED"
    | "QUEUED"
    | "ACCEPTED"
    | "NOT_SENT"
    | "UNCONFIRMED"
    | null;
  reasonCode: string | null;
  approvalId: string | null;
  sendId: string | null;
};
export type Source = {
  sourceVersion: string;
  format: "full" | "excerpt" | "unavailable";
  pieces: { index: number; kind: "subject" | "body" }[];
  overviewAvailable: boolean;
};
export type Overview = {
  summary: string;
  intent: "inquiry" | "interested" | "declined" | "unclear";
  evidence: string[];
  sourceLanguage: string;
  languageState: string;
  coverage?: string;
};
export type Suggestion =
  | { kind: "needs_language" }
  | {
      kind: "draft";
      body: string;
      displayBody: string;
      checks: string[];
      language: string;
      coverage?: string;
    };
export type Action = "submit" | "approve" | "decline" | "send";

function options() {
  return { headers: communicationHeaders(), silentErrorToast: true };
}
async function generate<T>(path: string, input: object, stillCurrent?: () => boolean) {
  const request = { ...input, requestId: newAttemptId(), startedAt: new Date().toISOString() };
  const config = options();
  const post = () => requestClient.post<T>(path, request, config);
  try {
    return await post();
  } catch (error) {
    // Only retry a lost transport once, while the same segment is still visible.
    // A manual retry calls generate again and receives a new identity.
    if (!stillCurrent?.() || !error || typeof error !== "object" ||
        ("response" in error && error.response) || !("code" in error) ||
        !["ERR_NETWORK", "ETIMEDOUT", "ECONNABORTED"].includes(String(error.code))) throw error;
    return post();
  }
}
export function localize(input: {
  mode: "draft" | "points";
  text: string;
  subject?: string;
  purpose?: string;
  targetLanguage: string;
  region?: string;
}) {
  return generate<Content & { questions: string[] }>("/outreach/ai/localize", input);
}
export function replyApi(id: string) {
  const root = "/outreach/replies/" + encodeURIComponent(id);
  const draft = root + "/reply-draft";
  return {
    read: () => requestClient.get<ManualView>(draft, options()),
    save: (expectedVersion: number, content: Content, requestId: string) =>
      requestClient.put<ManualView>(draft, { expectedVersion, ...content, requestId }, options()),
    act(
      action: Action,
      expectedVersion: number,
      requestId: string,
      approvalId: string | null,
      retryOfSendId: string | null = null,
    ) {
      const decide = action === "approve" || action === "decline";
      if (decide && !approvalId) throw new Error("Missing approval");
      const path = decide
        ? "/approvals/" + encodeURIComponent(approvalId!) + "/decide"
        : "/" + action;
      return requestClient.post<ManualView>(
        draft + path,
        {
          expectedVersion,
          requestId,
          ...(decide ? { decision: action } : {}),
          ...(action === "send"
            ? {
                expectedApprovalId: approvalId ?? null,
                retryOfSendId: retryOfSendId ?? null,
              }
            : {}),
        },
        options(),
      );
    },
    source: () => requestClient.get<Source>(root + "/ai-source", options()),
    translate: (sourceVersion: string, targetLanguage: string, pieceIndex: number, stillCurrent?: () => boolean) =>
      generate<{ translation: string }>(root + "/ai-analysis", {
        action: "translate",
        sourceVersion,
        targetLanguage,
        pieceIndex,
      }, stillCurrent),
    overview: (sourceVersion: string, targetLanguage: string) =>
      generate<Overview>(root + "/ai-analysis", {
        action: "overview",
        sourceVersion,
        targetLanguage,
      }),
    suggest: (sourceVersion: string, userPoints: string, targetLanguage?: string) =>
      generate<Suggestion>(root + "/ai-reply-draft", { sourceVersion, userPoints, targetLanguage }),
  };
}
