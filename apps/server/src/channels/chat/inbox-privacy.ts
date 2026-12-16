import { z } from 'zod';

// No collaborator mapping exists for upstream private notes. Never infer visibility from direction.
export type PublicChatMessage = Record<string, unknown> & { private: false };

export function isPublicChatMessage(message: Record<string, unknown>): message is PublicChatMessage {
  return message.private === false;
}

// Validate the envelope before the existing size, identifier and file signature checks.
export const outgoingEnvelope = z.strictObject({
  content: z.string().optional(),
  evidenceDraftId: z.string().optional(),
  quoteVersionId: z.string().nullish(),
  quotedSourceMessageId: z.string().nullish(),
  useQuoteAttachments: z.boolean().optional(),
  attachments: z.array(z.strictObject({
    filename: z.string(),
    mimeType: z.string().optional(),
    dataBase64: z.string().optional(),
    contentBase64: z.string().optional(),
  })).optional(),
});
