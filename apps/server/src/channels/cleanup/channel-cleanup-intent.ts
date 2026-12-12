import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';

export type ChannelCleanupIntentKind = 'workspace' | 'subject';

export interface ChannelCleanupIntent {
  workspaceId: string;
  requestId: string;
  kind: ChannelCleanupIntentKind;
  approvedScope: object;
  requestedBy: string;
  requestedAt: Date;
}

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function enqueueChannelCleanup(
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  intent: Omit<ChannelCleanupIntent, 'requestedAt'>,
): Promise<void> {
  await tx.$executeRaw`
    INSERT INTO public.channel_cleanup_outbox (workspace_id, request_id, kind, approved_scope, requested_by)
    VALUES (${intent.workspaceId}::uuid, ${intent.requestId}::uuid, ${intent.kind},
            ${JSON.stringify(intent.approvedScope)}::jsonb, ${intent.requestedBy})
    ON CONFLICT (workspace_id, request_id, kind) DO NOTHING
  `;
}

export function subjectCleanupRequestId(requestId: string): string {
  if (uuid.test(requestId)) return requestId.toLowerCase();
  const digest = createHash('sha256').update('gainos:channel-cleanup:subject:').update(requestId).digest('hex');
  return [digest.slice(0, 8), digest.slice(8, 12), '8' + digest.slice(13, 16),
    '8' + digest.slice(17, 20), digest.slice(20, 32)].join('-');
}
