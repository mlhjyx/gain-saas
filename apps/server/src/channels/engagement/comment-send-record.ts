import { createHash, randomUUID } from 'node:crypto';
import { HttpException } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { IDEMPOTENCY_KEY_PATTERN, IDEMPOTENCY_TTL_MS } from '../../shared/idempotency.service.js';
import type { ChannelWriteActor } from '../channel-tenant-write.service.js';
import type { SyncTarget } from './post-engagement.repository.js';

export type CommentSendReceipt =
  | { kind: 'create'; id: string; externalCommentId: string }
  | { kind: 'private'; privateRepliedAt: string; messageId: string };

export interface SendRecord {
  workspaceId: string;
  operation: string;
  key: string;
  hash: string;
  taskId: string;
}

export function unconfirmed(): HttpException {
  return new HttpException({ error: {
    code: 'COMMENT_WRITE_UNCONFIRMED', message: '平台可能已执行该操作，请先核对平台记录，避免重复发送',
  } }, 409);
}

export function requireSendKey(raw: unknown): string {
  if (!raw) {
    throw new HttpException({ error: { code: 'IDEMPOTENCY_KEY_REQUIRED', message: '缺少发送标识，请刷新页面后重试' } }, 400);
  }
  if (typeof raw !== 'string' || !IDEMPOTENCY_KEY_PATTERN.test(raw)) {
    throw new HttpException({ error: { code: 'IDEMPOTENCY_KEY_INVALID', message: '发送标识格式错误，请刷新页面后重试' } }, 400);
  }
  return raw;
}

function digest(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

// An empty summary is an outstanding send. Never expire it into an automatic retry:
// a timeout, a lost response or a failed local commit can all follow an actual send.
export async function reserveCommentSend(
  db: PoolClient, actor: ChannelWriteActor, target: SyncTarget, externalCommentId: string | null,
  request: { kind: 'create' | 'private'; key: string; message: string; commentId: string | null },
): Promise<{ record: SendRecord; receipt?: CommentSendReceipt }> {
  const { workspaceId, taskId } = target;
  const privateReply = request.kind === 'private';
  // Only one Instagram private reply per comment, even across members and client keys.
  const key = privateReply ? digest([taskId, externalCommentId]) : digest([taskId, actor.userId, request.key]);
  const operation = privateReply ? 'publish_task.comment_private_replied' : 'publish_task.comment_created';
  const hash = digest([workspaceId, actor.userId, taskId, target.channelAccountId, target.provider,
    target.upstreamProfileUsername, target.upstreamPostId, target.upstreamRequestId, externalCommentId, request]);
  const record = { workspaceId, operation, key, hash, taskId };
  const inserted = await db.query(`
    INSERT INTO channels.idempotency_records
      (workspace_id, operation, idempotency_key, request_hash, resource_type, resource_id)
    VALUES ($1, $2, $3, $4, 'publish_task', $5)
    ON CONFLICT (workspace_id, operation, idempotency_key) DO NOTHING
  `, [workspaceId, operation, key, hash, taskId]);
  if (inserted.rowCount === 1) return { record };

  const { rows: [existing] } = await db.query<{ request_hash: string; result_summary: Partial<CommentSendReceipt> }>(`
    SELECT request_hash, result_summary FROM channels.idempotency_records
     WHERE workspace_id = $1 AND operation = $2 AND idempotency_key = $3
       AND resource_type = 'publish_task' AND resource_id = $4
     FOR UPDATE
  `, [workspaceId, operation, key, taskId]);
  if (!existing) throw unconfirmed();
  const summary = existing.result_summary;
  if (existing.request_hash !== hash) {
    if (privateReply) {
      if (summary.kind !== 'private') throw unconfirmed();
      throw new HttpException({ error: { code: 'PRIVATE_REPLY_ALREADY_SENT', message: '该评论已私信回复' } }, 409);
    }
    throw new HttpException({ error: { code: 'IDEMPOTENCY_KEY_REUSED', message: '同一发送标识已用于其他评论或目标' } }, 409);
  }
  if (summary.kind === 'create' && !privateReply && summary.id && summary.externalCommentId) {
    return { record, receipt: { kind: 'create', id: summary.id, externalCommentId: summary.externalCommentId } };
  }
  if (summary.kind === 'private' && privateReply && summary.messageId && summary.privateRepliedAt) {
    return { record, receipt: { kind: 'private', messageId: summary.messageId, privateRepliedAt: summary.privateRepliedAt } };
  }
  throw unconfirmed();
}

export async function completeCommentSend(db: PoolClient, record: SendRecord, receipt: CommentSendReceipt): Promise<void> {
  const { workspaceId, operation, key, hash, taskId } = record;
  const result = await db.query(`
    UPDATE channels.idempotency_records SET result_summary = $6::jsonb
     WHERE workspace_id = $1 AND operation = $2 AND idempotency_key = $3
       AND request_hash = $4 AND resource_id = $5 AND result_summary = '{}'::jsonb
  `, [workspaceId, operation, key, hash, taskId, JSON.stringify(receipt)]);
  if (result.rowCount !== 1) throw unconfirmed();
}

// An additional short-lived row serializes mutations. Every acquisition gets a new
// owner token, so a late response cannot remove its successor's row or commit over it.
// Public sends retain their separate, permanent request-key record after a timeout.
export async function reserveInteraction(
  db: PoolClient, actor: ChannelWriteActor, target: SyncTarget, externalCommentId: string | null,
  request: { kind: 'create'; message: string } | { kind: 'settings' | 'moderate' | 'delete' },
): Promise<SendRecord> {
  const { workspaceId, taskId } = target;
  const content = request.kind === 'create';
  const operation = content ? 'publish_task.pending_comment' : 'publish_task.comment_action';
  const key = content
    ? digest([actor.userId, taskId, externalCommentId, request.message])
    : digest([taskId, externalCommentId]);
  const hash = digest([randomUUID()]);
  // 60 s covers the 15 s HTTP timeout and the two short database transactions.
  const ttlMs = content ? IDEMPOTENCY_TTL_MS : 60_000;
  const result = await db.query(`
    INSERT INTO channels.idempotency_records
      (workspace_id, operation, idempotency_key, request_hash, resource_type, resource_id, created_at)
    VALUES ($1, $2, $3, $4, 'publish_task', $5, clock_timestamp())
    ON CONFLICT (workspace_id, operation, idempotency_key) DO UPDATE
       SET request_hash = EXCLUDED.request_hash, created_at = clock_timestamp()
     WHERE channels.idempotency_records.resource_id = EXCLUDED.resource_id
       AND channels.idempotency_records.created_at <= clock_timestamp() - $6 * interval '1 millisecond'
  `, [workspaceId, operation, key, hash, taskId, ttlMs]);
  if (result.rowCount !== 1) {
    if (content) throw new HttpException({ error: {
      code: 'COMMENT_DUPLICATE_UNCONFIRMED',
      message: '相同评论的发送结果尚未确认，请先核对平台。首次发送后 24 小时内不能换新请求重复发送',
    } }, 409);
    throw new HttpException({ error: {
      code: 'COMMENT_WRITE_IN_PROGRESS', message: '该评论或评论区设置正在处理中，请稍后刷新再操作',
    } }, 409);
  }
  return { workspaceId, operation, key, hash, taskId };
}

export async function releasePendingRecord(db: PoolClient, record: SendRecord): Promise<void> {
  const { workspaceId, operation, key, hash, taskId } = record;
  const result = await db.query(`
    DELETE FROM channels.idempotency_records
     WHERE workspace_id = $1 AND operation = $2 AND idempotency_key = $3
       AND request_hash = $4 AND resource_id = $5 AND result_summary = '{}'::jsonb
  `, [workspaceId, operation, key, hash, taskId]);
  if (result.rowCount !== 1) throw unconfirmed();
}
