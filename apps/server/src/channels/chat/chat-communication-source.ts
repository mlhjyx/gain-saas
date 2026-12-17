import { createHmac } from 'node:crypto';
import type { ChatMessageRow } from './chat-read.repository.js';

export const CHAT_COMMUNICATION_SOURCE = Symbol('isolated-chat-messages');
export type SyntheticSource = {
  mode: 'stub';
  page(accountId: number, conversationId: number, before?: number): Promise<Record<string, unknown>[]>;
};

const UUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const OPS_WORKSPACE = '00000000-0000-0000-0000-000000000000';

export function textVersion(workspace: string, row: ChatMessageRow, content: unknown) {
  if (
    process.env.NODE_ENV !== 'test' ||
    process.env.COMMUNICATION_MODE !== 'stub' ||
    !UUID.test(workspace) ||
    workspace === OPS_WORKSPACE ||
    !process.env.COMMUNICATION_AI_WHATSAPP_WORKSPACES?.split(',').some((id) => id.trim() === workspace) ||
    row.direction !== 'incoming' ||
    row.origin !== 'inbound_peer' ||
    typeof content !== 'string' ||
    !content.trim()
  )
    return undefined;
  const raw = process.env.COMMUNICATION_HMAC_KEY_BASE64;
  if (!raw || !/^[A-Za-z0-9+/]{43}=$/.test(raw)) return undefined;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32 || key.toString('base64') !== raw) return undefined;
  return createHmac('sha256', key)
    .update(
      JSON.stringify([
        'whatsapp:1',
        workspace,
        row.conversation_id,
        row.id,
        row.chatwoot_message_id,
        String(row.resource_version),
        content,
      ]),
    )
    .digest('hex');
}

export async function collectPages(
  wanted: Set<number>,
  read: (before?: number) => Promise<Record<string, unknown>[]>,
) {
  const collected = new Map<number, Record<string, unknown>>();
  const targets = [...wanted].filter((id) => Number.isSafeInteger(id) && id > 0).sort((a, b) => b - a);
  let requests = 0;
  let oldest = Infinity;
  for (const target of targets) {
    if (collected.size === targets.length) break;
    if (target >= oldest) continue;
    if (++requests > 12) break;
    const before = target < Number.MAX_SAFE_INTEGER ? target + 1 : undefined;
    const batch = await read(before);
    for (const row of batch) {
      const id = typeof row.id === 'string' || typeof row.id === 'number' ? Number(row.id) : NaN;
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      if (!before || id < before) oldest = Math.min(oldest, id);
      if (wanted.has(id) && !collected.has(id)) collected.set(id, row);
    }
  }
  return collected;
}
