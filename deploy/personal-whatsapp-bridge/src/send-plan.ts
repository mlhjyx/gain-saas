import type { AnyMessageContent } from '@whiskeysockets/baileys';
import {
  isAudioAttachment,
  isImageAttachment,
  isVideoAttachment,
  type MessageAttachment,
} from './message-attachments.js';

export type SendItemKind = 'text' | 'image' | 'audio' | 'video' | 'document';

export type BridgeSendItemResult = {
  itemIndex: number;
  kind: SendItemKind;
  filename: string | null;
  status: 'submitted' | 'failed' | 'result_unknown' | 'not_attempted';
  platformMessageId: string | null;
  errorCode: string | null;
};

export type BridgeSendResponse = {
  status: 'submitted_to_device' | 'partially_submitted' | 'failed';
  attachmentCount: number;
  items: BridgeSendItemResult[];
};

export type SendPlanItem = {
  itemIndex: number;
  kind: SendItemKind;
  filename: string | null;
  payload: AnyMessageContent;
};

export function buildSendPlan(captionInput: string, attachments: MessageAttachment[]): SendPlanItem[] {
  let caption = captionInput.trim() === '[附件]' ? '' : captionInput.trim();
  if (!attachments.length) {
    return [{
      itemIndex: 0,
      kind: 'text',
      filename: null,
      payload: { text: caption },
    }];
  }
  const plan: SendPlanItem[] = [];
  for (const attachment of attachments) {
    if (isAudioAttachment(attachment)) {
      if (caption) {
        plan.push({
          itemIndex: plan.length,
          kind: 'text',
          filename: null,
          payload: { text: caption },
        });
        caption = '';
      }
      plan.push({
        itemIndex: plan.length,
        kind: 'audio',
        filename: attachment.filename,
        payload: {
          audio: attachment.bytes,
          mimetype: attachment.mimeType,
          ptt: attachment.mimeType === 'audio/ogg',
        },
      });
    } else if (isImageAttachment(attachment)) {
      plan.push({
        itemIndex: plan.length,
        kind: 'image',
        filename: attachment.filename,
        payload: {
          image: attachment.bytes,
          ...(caption ? { caption } : {}),
        },
      });
      caption = '';
    } else if (isVideoAttachment(attachment)) {
      plan.push({
        itemIndex: plan.length,
        kind: 'video',
        filename: attachment.filename,
        payload: {
          video: attachment.bytes,
          mimetype: attachment.mimeType,
          ...(caption ? { caption } : {}),
        },
      });
      caption = '';
    } else {
      plan.push({
        itemIndex: plan.length,
        kind: 'document',
        filename: attachment.filename,
        payload: {
          document: attachment.bytes,
          mimetype: attachment.mimeType,
          fileName: attachment.filename,
          ...(caption ? { caption } : {}),
        },
      });
      caption = '';
    }
  }
  return plan;
}

function classifySendError(error: unknown): { status: 'failed' | 'result_unknown'; errorCode: string } {
  const message = error instanceof Error ? error.message.toLowerCase() : '';
  const name = error instanceof Error ? error.name.toLowerCase() : '';
  if (
    name.includes('timeout')
    || name.includes('abort')
    || message.includes('timed out')
    || message.includes('timeout')
    || message.includes('etimedout')
  ) {
    return { status: 'result_unknown', errorCode: 'BRIDGE_SEND_TIMEOUT' };
  }
  if (
    message.includes('connection closed')
    || message.includes('not connected')
    || message.includes('socket')
    || message.includes('stream errored')
  ) {
    return { status: 'result_unknown', errorCode: 'BRIDGE_CONNECTION_LOST' };
  }
  return { status: 'failed', errorCode: 'BRIDGE_SEND_FAILED' };
}

export async function executeSendPlan(
  plan: SendPlanItem[],
  attachmentCount: number,
  hooks: {
    isConnected: () => boolean;
    send: (payload: AnyMessageContent) => Promise<{ key?: { id?: string | null } } | undefined>;
    onSubmitted?: (itemIndex: number, platformMessageId: string) => void;
  },
): Promise<BridgeSendResponse> {
  const items: BridgeSendItemResult[] = [];
  let stopped = false;

  for (let itemIndex = 0; itemIndex < plan.length; itemIndex += 1) {
    const step = plan[itemIndex];
    if (stopped) {
      items.push({
        itemIndex,
        kind: step.kind,
        filename: step.filename,
        status: 'not_attempted',
        platformMessageId: null,
        errorCode: null,
      });
      continue;
    }

    if (!hooks.isConnected()) {
      items.push({
        itemIndex,
        kind: step.kind,
        filename: step.filename,
        status: 'failed',
        platformMessageId: null,
        errorCode: 'SESSION_DISCONNECTED',
      });
      stopped = true;
      continue;
    }

    try {
      const sent = await hooks.send(step.payload);
      const rawId = typeof sent?.key?.id === 'string' ? sent.key.id.trim() : '';
      const platformMessageId = rawId.length > 0 ? rawId : null;
      if (!platformMessageId) {
        items.push({
          itemIndex,
          kind: step.kind,
          filename: step.filename,
          status: 'result_unknown',
          platformMessageId: null,
          errorCode: 'PLATFORM_MESSAGE_ID_MISSING',
        });
        stopped = true;
        continue;
      }
      if (hooks.onSubmitted) {
        hooks.onSubmitted(itemIndex, platformMessageId);
      }
      items.push({
        itemIndex,
        kind: step.kind,
        filename: step.filename,
        status: 'submitted',
        platformMessageId,
        errorCode: null,
      });
    } catch (error) {
      const classified = classifySendError(error);
      items.push({
        itemIndex,
        kind: step.kind,
        filename: step.filename,
        status: classified.status,
        platformMessageId: null,
        errorCode: classified.errorCode,
      });
      stopped = true;
    }
  }

  const submittedCount = items.filter(
    (item) => item.status === 'submitted' && typeof item.platformMessageId === 'string' && item.platformMessageId.length > 0,
  ).length;
  const status: BridgeSendResponse['status'] =
    items.length > 0 && submittedCount === items.length
      ? 'submitted_to_device'
      : submittedCount > 0
        ? 'partially_submitted'
        : 'failed';

  return {
    status,
    attachmentCount,
    items,
  };
}
