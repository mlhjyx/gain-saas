import { createHash } from 'node:crypto';
import type { ResolvedWhatsappPeer } from './chat-peer-resolver.service.js';

/** Use the existing workspace-authenticated cipher to commit to the intended
 * device and recipient, including on a resumed delivery. This purpose is
 * recomputed at each hop. It is never persisted or sent to the provider. */
export function commandContentPurpose(
  commandId: string, conversationId: string, peer: ResolvedWhatsappPeer,
): string {
  const binding = createHash('sha256').update(JSON.stringify([
    conversationId, peer.channelAccountId, peer.generation, peer.phoneE164, peer.sendAddress,
  ])).digest('hex');
  return `channels:chat:command:${commandId}:recipient-v2:${binding}`;
}
