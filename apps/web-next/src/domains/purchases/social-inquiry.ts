import type { SocialPostComment, SocialPublishTaskItem } from '@/api/domains/social';
import type { PurchaseSourceView } from '@/api/domains/purchases';
import { useSessionStore } from '@/stores/session';
import { createUuidV4, uuidValidator } from '@/utils/id';

const providerNames = { facebook: 'Facebook', instagram: 'Instagram', tiktok: 'TikTok', x: 'X' } as const;
const assertId = uuidValidator(() => new Error('Invalid source ID'));
const ttl = 15 * 60_000;

function isId(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  try { return assertId(value, 'id') === value; } catch { return false; }
}
function text(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

export function socialSourceReference(source: PurchaseSourceView) {
  if (source.kind !== 'social' || source.origin !== 'manual') return null;
  const [provider, account, extraAccount] = source.account.split(':');
  const [prefix, task, comment, extraId] = source.externalId.split(':');
  if (!provider || !Object.hasOwn(providerNames, provider) || !isId(account) || prefix !== 'comment' ||
      !isId(task) || !isId(comment) || extraAccount || extraId) return null;
  return { platform: providerNames[provider as keyof typeof providerNames], account: account.slice(0, 8),
    task: task.slice(0, 8), comment: comment.slice(0, 8) };
}

export function commentSource(
  task: SocialPublishTaskItem | null,
  analytics: Record<string, unknown> | undefined,
  comment: SocialPostComment,
  parent: SocialPostComment | undefined,
  cursor: string | undefined,
  includeHidden: boolean,
  parentCursor?: string,
) {
  const accountId = task?.channelAccountId;
  const provider = task?.provider;
  const rawDate = text(comment.commentedAt);
  const timestamp = Date.parse(rawDate);
  const body = text(comment.bodyText);
  if (!task || !analytics || !provider || !Object.hasOwn(providerNames, provider) ||
      task.status !== 'succeeded' || task.deletedAt || task.manualDeleted || task.deleteState ||
      !isId(task.taskId) || !isId(accountId) || !isId(comment.id) || !text(comment.externalCommentId) ||
      task.taskId !== analytics.taskId || task.taskId !== comment.taskId || accountId !== analytics.accountId ||
      provider !== analytics.provider || provider !== comment.provider || comment.isOwnComment !== false ||
      comment.isHidden !== false || !body || !Number.isFinite(timestamp) || timestamp > Date.now() + 60_000 ||
      new Date(timestamp).toISOString() !== rawDate || (cursor && !isId(cursor))) return null;
  if (parent ? (!isId(parent.id) || (parentCursor && !isId(parentCursor)) ||
      parent.parentCommentId != null || parent.parentExternalId != null || parent.id === comment.id ||
      parent.taskId !== task.taskId || parent.provider !== provider ||
      !text(parent.externalCommentId) || parent.id !== comment.parentCommentId ||
      parent.externalCommentId !== comment.parentExternalId || parent.isHidden !== false)
    : (comment.parentCommentId != null || comment.parentExternalId != null)) return null;

  const platform = providerNames[provider as keyof typeof providerNames];
  const occurredAt = new Date(timestamp).toISOString();
  // The purchase endpoint accepts manual origins. Keep stable internal references, not mutable labels.
  const account = provider + ':' + accountId;
  const externalId = 'comment:' + task.taskId + ':' + comment.id;
  const accountLabel = text(analytics.accountDisplayName) || accountId.slice(0, 8);
  const author = text(comment.authorDisplayName) || text(comment.authorHandle);
  const summary = body.replace(/\s+/gu, ' ').slice(0, 500).replace(/[\uD800-\uDBFF]$/, '').trim();
  if (!summary || /[\u0000-\u001f\u007f]/u.test(summary)) return null;
  return {
    taskId: task.taskId, provider, accountId, platform, accountLabel, account,
    id: comment.id, externalCommentId: comment.externalCommentId, externalId,
    parentId: parent?.id, parentExternalId: parent?.externalCommentId, cursor, parentCursor, includeHidden,
    author, body, summary, occurredAt,
  };
}

export type SocialInquiry = NonNullable<ReturnType<typeof commentSource>>;

export async function verifyComment(source: SocialInquiry) {
  // These are tenant-scoped, read-only endpoints. No sync or upstream publishing is requested.
  const { getSocialPublishTask, getSocialPostAnalytics, listSocialPostComments } = await import('@/api/domains/social');
  // The replies endpoint does not reject a hidden parent. Read the two levels independently.
  // Cursors are hints only. A shifted page must never substitute a neighbouring comment.
  const [task, analytics, page, roots] = await Promise.all([
    getSocialPublishTask(source.taskId),
    getSocialPostAnalytics(source.taskId),
    listSocialPostComments(source.taskId, {
      parentCommentId: source.parentId, includeHidden: source.includeHidden, cursor: source.cursor, limit: 10,
    }),
    source.parentId ? listSocialPostComments(source.taskId, {
      includeHidden: source.includeHidden, cursor: source.parentCursor, limit: 10,
    }) : undefined,
  ]);
  const live = page.items.find(row => row.id === source.id);
  const parent = roots?.items.find(row => row.id === source.parentId);
  if (!live || (source.parentId && !parent)) return false;
  const current = commentSource(task, analytics, live, parent, source.cursor, source.includeHidden, source.parentCursor);
  return !!current && sameComment(current, source);
}

export function sameComment(current: SocialInquiry, source: SocialInquiry) {
  return current.id === source.id && current.taskId === source.taskId && current.account === source.account &&
    current.accountLabel === source.accountLabel && current.externalCommentId === source.externalCommentId &&
    current.parentId === source.parentId && current.parentExternalId === source.parentExternalId &&
    current.author === source.author && current.body === source.body && current.occurredAt === source.occurredAt;
}

export function sameSocialSource(row: PurchaseSourceView, source: SocialInquiry) {
  return row.origin === 'manual' && row.kind === 'social' && row.revision === 1 && row.account === source.account &&
    row.externalId === source.externalId;
}

export function useSocialInquiryHandoff() {
  const session = useSessionStore();
  const generation = session.sessionGeneration;
  const current = () => generation === session.sessionGeneration && !!session.workspaceId &&
    session.isAuthenticated && !session.isIdentityOnly;
  const entries = session.sessionResource('social-inquiry-handoff', () =>
    new Map<string, { source: SocialInquiry; expiresAt: number }>());
  return {
    save(source: SocialInquiry) {
      if (!current()) return null;
      const token = createUuidV4().replaceAll('-', '');
      entries.clear();
      entries.set(token, { source, expiresAt: Date.now() + ttl });
      return token;
    },
    take(token: unknown) {
      if (!current() || typeof token !== 'string') return null;
      const entry = entries.get(token);
      entries.delete(token);
      return entry && entry.expiresAt > Date.now() ? entry.source : null;
    },
  };
}
