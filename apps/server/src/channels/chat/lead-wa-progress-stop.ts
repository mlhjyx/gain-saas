import type { ChannelDatabase } from '../persistence/channel-database.js';
import { computePhoneFingerprint, normalizeLidJid, normalizePhoneJid } from './chat-peer-identity.js';

type Query = Pick<ChannelDatabase, 'query'>;

// Only whole, explicit unsubscribe commands. A negative sales answer (e.g. "no thanks"),
// a quoted instruction, a later greeting or an outgoing device message grants no permission.
export function explicitWaStop(content: string): boolean {
  if (content.length > 160) return false;
  const text = content.normalize('NFKC').trim().replace(/[.。!！]+$/u, '').trim().replace(/\s+/gu, ' ');
  return /^(?:stop|stopall|unsubscribe|opt[ -]?out|(?:please )?(?:do not|don't|stop) (?:contact|contacting|message|messaging|text|texting) me(?: again)?|darme de baja|no me contacten|no me escriban más|cancelar inscrição|não me contate|pare de me enviar mensagens|退订|取消订阅|停止联系|请勿联系|不要再联系我|请不要再联系我)$/iu.test(text);
}

function lidKey(workspaceId: string, accountId: string, lid: string) {
  return computePhoneFingerprint(workspaceId, 'lid:' + accountId.toLowerCase() + ':' + lid);
}

export async function recordWaStop(
  db: Query, workspaceId: string, accountId: string, payload: Record<string, unknown>, sender: string,
) {
  const text = typeof payload.content === 'string' ? payload.content : typeof payload.text === 'string' ? payload.text : '';
  if (payload.fromMe !== false || payload.isGroup === true || payload.chatType === 'group' || !explicitWaStop(text)) return;
  const candidates = [sender, payload.senderAlt, payload.peerPhoneJid, payload.peerLid]
    .filter((value): value is string => typeof value === 'string');
  const phones = new Set(candidates.map(normalizePhoneJid).filter((x): x is string => !!x));
  const lids = new Set(candidates.map(normalizeLidJid).filter((x): x is string => !!x));
  if (phones.size > 1 || lids.size > 1) throw new Error('CHAT_PEER_ALIAS_CONFLICT');
  const fingerprints = new Set<string>();
  for (const phone of phones) fingerprints.add(computePhoneFingerprint(workspaceId, phone.split('@')[0]!));
  for (const lid of lids) {
    fingerprints.add(lidKey(workspaceId, accountId, lid));
    // A bare LID is not a phone number. Only an existing active mapping on this account
    // can supply the matching phone fingerprint for other accounts in this workspace.
    if (!phones.size) {
      const { rows } = await db.query<{ phone: string }>(`
        SELECT DISTINCT pn.alias_value AS phone
          FROM channels.chat_conversation_peer_aliases lid
          JOIN channels.chat_conversation_peer_aliases pn
            ON pn.workspace_id=lid.workspace_id AND pn.channel_account_id=lid.channel_account_id
           AND pn.conversation_id=lid.conversation_id AND pn.active AND pn.alias_kind='phone_fp'
         WHERE lid.workspace_id=$1 AND lid.channel_account_id=$2 AND lid.active
           AND lid.alias_kind='lid_jid' AND lid.alias_value=$3
         LIMIT 2`, [workspaceId, accountId, lid]);
      if (rows.length === 1 && /^[a-f0-9]{64}$/.test(rows[0]!.phone)) fingerprints.add(rows[0]!.phone);
    }
  }
  if (!fingerprints.size) throw new Error('CHANNEL_PEER_UNRESOLVED');
  await db.query(`
    INSERT INTO channels.whatsapp_peer_stops(workspace_id, phone_fingerprint)
    SELECT $1, value FROM unnest($2::text[]) AS value ORDER BY value
    ON CONFLICT (workspace_id, phone_fingerprint) DO NOTHING`, [workspaceId, [...fingerprints]]);
}

export async function isWaStopped(
  db: Query, workspaceId: string, phoneDigits: string,
  peer?: { accountId: string; conversationId: string; rawAddress: string },
): Promise<boolean> {
  const phone = phoneDigits.replace(/^\+/, '');
  if (!/^[1-9]\d{6,14}$/.test(phone)) throw new Error('CHANNEL_PEER_INVALID');
  const fingerprints = new Set([computePhoneFingerprint(workspaceId, phone)]);
  if (peer) {
    const { rows } = await db.query<{ lid: string }>(`
      SELECT alias_value AS lid FROM channels.chat_conversation_peer_aliases
       WHERE workspace_id=$1 AND channel_account_id=$2 AND conversation_id=$3
         AND alias_kind='lid_jid' AND active`, [workspaceId, peer.accountId, peer.conversationId]);
    for (const value of [peer.rawAddress, ...rows.map(row => row.lid)]) {
      const lid = normalizeLidJid(value);
      if (lid) fingerprints.add(lidKey(workspaceId, peer.accountId, lid));
    }
  }
  const result = await db.query(`
    SELECT 1 FROM channels.whatsapp_peer_stops WHERE workspace_id=$1
      AND phone_fingerprint=ANY($2::text[]) LIMIT 1`, [workspaceId, [...fingerprints]]);
  return result.rows.length > 0;
}
