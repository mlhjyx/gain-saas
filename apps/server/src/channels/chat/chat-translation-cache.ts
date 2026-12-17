import { ConflictException, NotFoundException } from '@nestjs/common';
import type { ChannelDatabase } from '../persistence/channel-database.js';
import type { PiiCryptoService } from '../../shared/pii-crypto.service.js';

export type Part = { id: string; digest: string; index: number; text: string };
type Scope = { workspace: string; conversation: string; actor: string; language: string };
type Receipt = { requestId: string; startedAt?: string; fingerprint: string; retry: boolean };
type Cached = {
  message_id: string;
  source_digest: string;
  part_index: number;
  ciphertext: string | null;
  state: 'translated' | 'pending' | 'failed';
  actor_id: string;
  request_id: string;
  started_at: Date;
  item_key: number;
  batch_size: number;
  expired: boolean;
};
const key = (p: Part) => JSON.stringify([p.id, p.digest, p.index]);
const purpose = (s: Scope, p: Part) =>
  JSON.stringify(['channels:translation:1', s.conversation, s.language, key(p)]);
const identity = (s: Scope, p: Part) => [s.workspace, s.conversation, p.id, p.digest, s.language, p.index];

export class TranslationCache {
  constructor(
    private db: ChannelDatabase,
    private crypto: PiiCryptoService,
  ) {}

  async clean(workspace: string) {
    await this.db.transaction(async (tx) => {
      await tx.query('DELETE FROM channels.chat_message_translations WHERE workspace_id=$1 AND expires_at <= now()', [workspace]);
      await tx.query('DELETE FROM channels.chat_translation_requests WHERE workspace_id=$1 AND expires_at <= now()', [workspace]);
    });
  }

  async invalidate(workspace: string, conversation: string, ids: string[]) {
    if (!ids.length) return;
    await this.db.query(
      'DELETE FROM channels.chat_message_translations WHERE workspace_id=$1 AND conversation_id=$2 AND message_id=ANY($3::uuid[])',
      [workspace, conversation, ids],
    );
  }

  async claim(s: Scope, parts: Part[], r: Receipt) {
    return this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,31))', [s.workspace]);
      const {
        rows: [old],
      } = await tx.query<{ actor_id: string; fingerprint: string; started_at: Date; expired?: boolean }>(
        `
        SELECT actor_id,fingerprint,started_at,expires_at<=now() AS expired FROM channels.chat_translation_requests
         WHERE workspace_id=$1 AND request_id=$2`,
        [s.workspace, r.requestId],
      );
      if (old && old.actor_id !== s.actor) throw new NotFoundException();
      if (old?.expired) throw new ConflictException('RESULT_EXPIRED');
      if (old && old.fingerprint !== r.fingerprint) throw new ConflictException('REQUEST_CHANGED');
      const startedAt = old?.started_at.toISOString() ?? r.startedAt ?? new Date().toISOString();
      if (!old)
        await tx.query(
          `
        INSERT INTO channels.chat_translation_requests
          (workspace_id,conversation_id,actor_id,request_id,fingerprint,started_at)
        VALUES ($1,$2,$3,$4,$5,$6)`,
          [s.workspace, s.conversation, s.actor, r.requestId, r.fingerprint, startedAt],
        );
      if (!parts.length)
        return { batch: [] as Part[], outcomes: new Map<string, string>(), requestId: r.requestId, startedAt };
      // Only retire old ciphertext after a successful authoritative read of this message.
      await tx.query(
        `DELETE FROM channels.chat_message_translations AS t
        USING unnest($3::uuid[], $4::text[]) AS src(id,digest)
        WHERE t.workspace_id=$1 AND t.conversation_id=$2 AND t.message_id=src.id
          AND t.source_digest<>src.digest`,
        [s.workspace, s.conversation, ...sourcePairs(parts)],
      );
      const { rows } = await tx.query<Cached>(
        `
        SELECT t.*, lease_until<=now() AS expired FROM channels.chat_message_translations t
          JOIN unnest($4::uuid[], $5::text[]) AS src(id,digest)
            ON message_id=src.id AND source_digest=src.digest
         WHERE workspace_id=$1 AND conversation_id=$2 AND target_language=$3
           AND task_version='1' AND expires_at>now() FOR UPDATE OF t`,
        [s.workspace, s.conversation, s.language, ...sourcePairs(parts)],
      );
      const cache = new Map(
        rows.map((row) => [JSON.stringify([row.message_id, row.source_digest, row.part_index]), row]),
      );
      const outcomes = new Map<string, string>();
      let batch: Part[] = [];
      let remaining = 6000;
      const recoveries: Cached[] = [];
      const seenRecovery = new Set<string>();
      for (const p of parts) {
        const row = cache.get(key(p));
        if (row?.state === 'translated' && row.ciphertext) {
          outcomes.set(key(p), this.crypto.decryptSecret(s.workspace, row.ciphertext, purpose(s, p)));
          continue;
        }
        if (row?.state === 'pending') {
          if (row.expired && row.actor_id === s.actor && !seenRecovery.has(row.request_id)) {
            seenRecovery.add(row.request_id);
            recoveries.push(row);
          }
          continue;
        }
        if (row?.state === 'failed') outcomes.set(key(p), '');
        // A source that was unavailable on the first attempt has no cache row.
        // Explicit retries may claim it, but never take over pending or completed work.
        if (old || (row && (!r.retry || row.state !== 'failed')) || batch.length >= 10) continue;
        const length = Array.from(p.text).length;
        if (length > remaining) continue;
        batch.push(p);
        remaining -= length;
      }
      // A lease timeout is never permission to dispatch under a new identity.
      // Only replay the original ordered batch and timestamp through the engine receipt.
      for (const recovery of recoveries) {
        const previous = rows
          .filter(
            (row) =>
              row.request_id === recovery.request_id &&
              row.actor_id === s.actor &&
              row.expired &&
              row.state === 'pending',
          )
          .sort((a, b) => a.item_key - b.item_key);
        if (previous.length === recovery.batch_size && previous.every((row, i) => row.item_key === i)) {
          const mapped = previous.map((row) =>
            parts.find(
              (p) => p.id === row.message_id && p.digest === row.source_digest && p.index === row.part_index,
            ),
          );
          if (mapped.every((p): p is Part => p !== undefined)) {
            batch = mapped;
            await tx.query(
              `UPDATE channels.chat_message_translations SET lease_until=now()+interval '45 seconds'
              WHERE workspace_id=$1 AND conversation_id=$2 AND request_id=$3 AND actor_id=$4
                AND target_language=$5 AND task_version='1' AND state='pending' AND expires_at>now()`,
              [s.workspace, s.conversation, recovery.request_id, s.actor, s.language],
            );
            return { batch, outcomes, requestId: recovery.request_id, startedAt: recovery.started_at.toISOString() };
          }
        }
      }
      for (const [i, p] of batch.entries()) {
        outcomes.delete(key(p));
        await tx.query(
          `
          INSERT INTO channels.chat_message_translations
            (workspace_id,conversation_id,message_id,source_digest,target_language,part_index,
             actor_id,request_id,started_at,item_key,batch_size,state,lease_until,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending',now()+interval '45 seconds',now()+interval '24 hours')
          ON CONFLICT (workspace_id,conversation_id,message_id,source_digest,target_language,task_version,part_index)
          DO UPDATE SET actor_id=excluded.actor_id,request_id=excluded.request_id,started_at=excluded.started_at,
            item_key=excluded.item_key,batch_size=excluded.batch_size,state='pending',ciphertext=NULL,
            lease_until=excluded.lease_until,expires_at=excluded.expires_at`,
          [...identity(s, p), s.actor, r.requestId, startedAt, i, batch.length],
        );
      }
      return { batch, outcomes, requestId: r.requestId, startedAt };
    });
  }

  async finish(s: Scope, claim: Awaited<ReturnType<TranslationCache['claim']>>, items: unknown) {
    await this.db.transaction(async (tx) => {
      for (const [i, p] of claim.batch.entries()) {
        const matches = Array.isArray(items) ? items.filter((v) => v?.key === i) : [];
        const item = matches.length === 1 ? matches[0] : null;
        const text =
          item?.status === 'translated' && typeof item.translation === 'string' && item.translation.trim()
            ? item.translation
            : '';
        const cipher = text ? this.crypto.encryptSecret(s.workspace, text, purpose(s, p)).ciphertext : null;
        const result = await tx.query(
          `
          UPDATE channels.chat_message_translations SET ciphertext=$9,state=$10,expires_at=now()+interval '24 hours'
           WHERE workspace_id=$1 AND conversation_id=$2 AND message_id=$3 AND source_digest=$4
             AND target_language=$5 AND task_version='1' AND part_index=$6 AND actor_id=$7 AND request_id=$8
             AND state='pending' AND expires_at>now()`,
          [...identity(s, p), s.actor, claim.requestId, cipher, text ? 'translated' : 'failed'],
        );
        if (result.rowCount === 1) claim.outcomes.set(key(p), text);
      }
    });
  }
}

function sourcePairs(parts: Part[]) {
  const sources = new Map(parts.map((p) => [p.id, p.digest]));
  return [[...sources.keys()], [...sources.values()]];
}

export function combine(parts: Part[], outcomes: Map<string, string>) {
  const values = parts.map((p) => outcomes.get(key(p)));
  if (values.includes('')) return { status: 'failed' };
  if (values.includes(undefined)) return { status: 'pending' };
  return { status: 'translated', translation: values.join('') };
}
