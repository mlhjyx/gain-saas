import { channelWorkspaceId } from '../persistence/channel.repository.js';

export const channelEventTopic = 'gainos:channels:v1:resource';
export const channelEventType = 'channel.resource.updated' as const;

const allowed = {
  channel_account: new Set(['pending', 'connected', 'disconnected', 'action_required', 'disabled']),
  publish_batch: new Set(['queued', 'running', 'succeeded', 'partially_succeeded', 'failed', 'cancelled', 'result_unknown']),
  publish_task: new Set([
    'queued', 'preparing', 'uploading', 'submitting', 'succeeded', 'failed', 'action_required', 'result_unknown', 'cancelled',
  ]),
  chat_conversation: new Set(['open', 'pending', 'resolved', 'snoozed']),
  chat_message: new Set([
    'incoming', 'outgoing', 'sent', 'delivered', 'read', 'failed', 'received',
    'result_unknown', 'submitted_to_device', 'action_required', 'partially_submitted',
  ]),
};

export type ChannelResource = keyof typeof allowed;
export interface ChannelResourceChange {
  resourceType: ChannelResource;
  resourceId: string;
  status: string;
  version: number;
}

export interface ChannelEvent extends ChannelResourceChange {
  eventId: string;
  workspaceId: string;
}
function isResource(input: unknown): input is ChannelResource {
  return typeof input === 'string' && Object.hasOwn(allowed, input);
}

export function readChannelEvent(raw: string): ChannelEvent | null {
  if (raw.length > 1024) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const { eventId, workspaceId, resourceType, resourceId, status, version } = value as Record<string, unknown>;
    if (typeof eventId !== 'string' || !channelWorkspaceId(eventId)
      || typeof workspaceId !== 'string' || !channelWorkspaceId(workspaceId)
      || typeof resourceId !== 'string' || !channelWorkspaceId(resourceId)
      || !isResource(resourceType) || typeof status !== 'string' || !allowed[resourceType].has(status)
      || typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) return null;
    return { eventId, workspaceId, resourceType, resourceId, status, version };
  } catch {
    return null;
  }
}
