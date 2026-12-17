import { createHmac } from 'node:crypto';
import type { ChatMessageRow } from './chat-read.repository.js';
import { communicationEnabled } from '../../communication/communication-client.js';

export function commitmentsEnabled(workspace: string) {
  return communicationEnabled('whatsapp', workspace) &&
    (process.env.COMMUNICATION_COMMITMENT_WORKSPACES ?? '').split(',').some(id => id.trim() === workspace);
}

export function eligibleCommitment(row: ChatMessageRow) {
  if (row.direction === 'incoming') return row.origin === 'inbound_peer';
  return row.direction === 'outgoing' && ['saas_web', 'other_device'].includes(row.origin) &&
    ['sent', 'delivered', 'read'].includes(row.delivery_status);
}

export function commitmentVersion(workspace: string, row: ChatMessageRow, content: unknown) {
  if (!commitmentsEnabled(workspace) || !eligibleCommitment(row) || !row.account_fingerprint ||
      !row.connection_generation || !/^[1-9][0-9]*$/u.test(row.connection_generation) ||
      typeof content !== 'string' || !content.trim() || Array.from(content).length > 4000) return;
  const raw = process.env.COMMUNICATION_HMAC_KEY_BASE64 ?? '';
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw) return;
  return createHmac('sha256', key).update(JSON.stringify([
    'commitment:v1', workspace, row.conversation_id, row.id, row.direction, row.origin, row.author_user_id, row.delivery_status, row.sent_at,
    row.chatwoot_message_id, row.account_fingerprint, row.connection_generation, String(row.resource_version), content,
  ])).digest('hex');
}
