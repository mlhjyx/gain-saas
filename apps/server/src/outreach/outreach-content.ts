import type { State as ManualReplyState } from './manual-reply.types.js';
import { createHash } from 'node:crypto';

export function validOutreachSubject(raw: unknown): raw is string {
  return typeof raw === 'string' && raw.trim().length > 0 && raw.trim().length <= 300
    && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(raw);
}

export interface OutreachHashableDraft {
  contactRef: string;
  recipientEmail: string;
  subject: string;
  body: string;
}

/**
 * 批次审批的内容哈希（M2 步 11-2）：按联系人排序后序列化全部草稿。
 * 11-3 发送前重新计算，与审批时记录的 contentHash 不一致即拒绝发送。
 */
export function hashOutreachDrafts(drafts: ReadonlyArray<OutreachHashableDraft>): string {
  const canonical = drafts
    .map((draft) => ({
      contactRef: draft.contactRef,
      recipientEmail: draft.recipientEmail.trim().toLowerCase(),
      subject: draft.subject,
      body: draft.body,
    }))
    .sort((left, right) =>
      left.contactRef < right.contactRef ? -1 : left.contactRef > right.contactRef ? 1 : 0,
    );
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** 单封草稿的规范化哈希（发送台账按主题/正文分别记录）。 */
export function hashDraftField(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function hashJson(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * 授权 v2 的收件人集合哈希：sha256(sorted(contactRefs).join('\n'))。
 * 签发端（campaign/outreach-authorization.issuer）与消费端（outreach-authorization.consumer）
 * 必须使用同一实现——放在本文件以避免两侧漂移。
 */
export function hashOutreachAudience(contactRefs: readonly string[]): string {
  return createHash('sha256')
    .update([...contactRefs].sort().join('\n'))
    .digest('hex');
}

/** 草稿集哈希：sha256(sorted(`${draftId}:${contentHash}`).join('\n'))，防替换单封。 */
export function hashOutreachDraftSet(
  drafts: ReadonlyArray<{ id: string; contentHash?: string | null }>,
): string {
  return createHash('sha256')
    .update(
      drafts
        .map((draft) => `${draft.id}:${draft.contentHash ?? ''}`)
        .sort()
        .join('\n'),
    )
    .digest('hex');
}

// Keep the v1 field order stable across approval, handoff and reconciliation.
export function manualReplyFreezeDigest(
  ws: string,
  s: Pick<ManualReplyState, 'id' | 'source' | 'sourceDigest' | 'draft'>,
) {
  const headerDigest = hashJson([
    s.source.messageId,
    s.source.parentMessageId,
    s.source.references,
    s.source.subject,
    s.sourceDigest,
  ]);
  return hashJson([
    'manual-reply/v1',
    ws,
    s.id,
    s.draft.version,
    s.source.replyId,
    headerDigest,
    s.source.sendId,
    s.source.threadId,
    s.source.mailboxId,
    s.source.from.trim().toLowerCase(),
    s.source.contactRef,
    s.source.to.trim().toLowerCase(),
    s.source.countryCode,
    s.draft.subject,
    s.draft.body,
  ]);
}
