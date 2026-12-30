import {
  actOnSocialComment, createSocialPostComment, deleteSocialComment, listSocialPostComments,
  sendSocialCommentPrivateReply, updateSocialCommentSettings,
  type SocialCommentActionVerb, type SocialPostComment, type SocialPublishTaskItem,
} from '@/api/domains/social';

export type CommentOperation = SocialCommentActionVerb | 'create' | 'reply' | 'private' | 'delete' | 'enable' | 'disable';
export interface CommentButton { title: string; url: string }
export interface CommentIntent {
  task: string;
  provider: string;
  account: string;
  post: string;
  action: CommentOperation;
  target?: SocialPostComment;
  cursor?: string;
  includeHidden: boolean;
  message: string;
  buttons: CommentButton[];
  key: string;
}

export function deletionUnknown(task: SocialPublishTaskItem) {
  return task.deleteState === 'delete_failed' &&
    ['DELETE_RESULT_UNKNOWN', 'UPSTREAM_UNAVAILABLE', 'UPSTREAM_RESPONSE_TOO_LARGE'].includes(String(task.deleteErrorCode));
}

export function availablePost(task?: SocialPublishTaskItem | null, allowPresenceCheck = false) {
  return !!task && ['facebook', 'instagram', 'tiktok', 'x'].includes(task.provider)
    && task.status === 'succeeded' && !task.deletedAt && !task.manualDeleted
    && task.deleteErrorCode !== 'DELETE_IDENTITY_CHANGED'
    && (task.deleteState === null || (task.deleteState === 'delete_failed' && (allowPresenceCheck || !deletionUnknown(task))));
}

export function interactionContext(task: SocialPublishTaskItem | undefined, analytics: Record<string, unknown> | undefined) {
  if (!task || !availablePost(task) || !analytics || analytics.taskId !== task.taskId ||
      analytics.provider !== task.provider || analytics.status !== 'succeeded' ||
      typeof task.channelAccountId !== 'string' || !task.channelAccountId || task.channelAccountId !== analytics.accountId ||
      analytics.accountStatus !== 'connected' || typeof analytics.upstreamPostId !== 'string' || !analytics.upstreamPostId.trim() ||
      !analytics.sync || typeof analytics.sync !== 'object' || !('status' in analytics.sync) || analytics.sync.status === 'reauth_required') return;
  const capabilities = analytics.accountCapabilities;
  if (task.provider === 'tiktok' && (!Array.isArray(capabilities) || (capabilities.length && !capabilities.includes('comments')))) return;
  const metrics = analytics.platformMetrics;
  const disabled = task.provider === 'instagram' && metrics && typeof metrics === 'object' &&
    'commentsEnabled' in metrics && metrics.commentsEnabled === false;
  return { task: task.taskId, provider: task.provider, account: task.channelAccountId, post: analytics.upstreamPostId, enabled: !disabled };
}

export function syncedComment(provider: string, row: SocialPostComment) {
  const nativeId = provider === 'facebook' ? /^\d{1,32}(?:_\d{1,32})?$/ : /^\d{1,32}$/;
  return row.provider === provider && !!row.id && typeof row.externalCommentId === 'string' &&
    nativeId.test(row.externalCommentId) && !row.deletedAt && !row.isDeleted;
}

export function allowedOperations(
  context: ReturnType<typeof interactionContext>, admin: boolean, row?: SocialPostComment,
): CommentOperation[] {
  const actions: CommentOperation[] = [];
  if (!context) return actions;
  const { provider, task, enabled } = context;
  if (!row) {
    if (enabled) actions.push('create');
    if (admin && provider === 'instagram') actions.push(enabled ? 'disable' : 'enable');
    return actions;
  }
  if (row.taskId !== task || !syncedComment(provider, row)) return actions;
  if (!row.parentExternalId && !row.parentCommentId && enabled) actions.push('reply');
  if (provider === 'instagram' && row.isOwnComment === false && row.privateRepliedAt === null && typeof row.commentedAt === 'string') {
    const age = Date.now() - Date.parse(row.commentedAt);
    if (age >= 0 && age < 7 * 24 * 60 * 60 * 1000) actions.push('private');
  }
  if (provider !== 'instagram' && typeof row.isLikedByAccount === 'boolean') actions.push(row.isLikedByAccount ? 'unlike' : 'like');
  if (!admin) return actions;
  if (provider !== 'x' && typeof row.isHidden === 'boolean') actions.push(row.isHidden ? 'unhide' : 'hide');
  if (provider === 'tiktok' && typeof row.isPinned === 'boolean' && (row.isPinned || (!row.parentExternalId && !row.parentCommentId))) {
    actions.push(row.isPinned ? 'unpin' : 'pin');
  }
  if (provider === 'facebook') actions.push('edit');
  if (provider === 'facebook' || provider === 'instagram' || row.isOwnComment === true) actions.push('delete');
  return actions;
}

export function normalizeButtons(input: CommentButton[]) {
  if (input.length > 3) return null;
  const buttons: CommentButton[] = [];
  for (const button of input) {
    const title = button.title.trim();
    const url = button.url.trim();
    if (!title || title.length > 20 || url.length > 2048) return null;
    try {
      const parsed = new URL(url);
      if (!['https:', 'http:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.href.length > 2048) return null;
      buttons.push({ title, url: parsed.href });
    } catch { return null; }
  }
  return buttons;
}

// Re-read the exact row in its original filtered thread. A missing or moved anchor requires a new review.
export async function currentTarget(intent: CommentIntent) {
  if (!intent.target) return;
  const { target, cursor, includeHidden, task } = intent;
  const page = await listSocialPostComments(task, { cursor, parentCommentId: target.parentCommentId ?? undefined, includeHidden, limit: 1 });
  const row = page.items[0];
  if (!row || row.id !== target.id || row.externalCommentId !== target.externalCommentId ||
      row.parentCommentId !== target.parentCommentId || row.parentExternalId !== target.parentExternalId ||
      row.bodyText !== target.bodyText || row.authorDisplayName !== target.authorDisplayName || row.authorHandle !== target.authorHandle ||
      row.isOwnComment !== target.isOwnComment || row.commentedAt !== target.commentedAt || row.isHidden !== target.isHidden) return;
  return row;
}

function requireReceipt(valid: unknown): asserts valid {
  if (!valid) throw new Error('Missing or inconsistent comment receipt');
}

export async function executeComment(intent: CommentIntent) {
  const { task, provider, action, target, message, buttons, key } = intent;
  if (action === 'create' || action === 'reply') {
    const result = await createSocialPostComment(task, { message, parentCommentId: target?.id }, key);
    const row = result?.comment;
    requireReceipt(row && row.taskId === task && syncedComment(provider, row) && row.isOwnComment === true &&
      row.bodyText === message && row.parentExternalId === (target?.externalCommentId ?? null));
    return result.delayedIndexHint === true;
  }
  if (action === 'enable' || action === 'disable') {
    const enabled = action === 'enable';
    const result = await updateSocialCommentSettings(task, { enabled });
    requireReceipt(result?.commentsEnabled === enabled);
    return false;
  }
  requireReceipt(target);
  if (action === 'private') {
    const result = await sendSocialCommentPrivateReply(task, target.id, { message, ...(buttons.length ? { buttons } : {}) }, key);
    requireReceipt(typeof result?.messageId === 'string' && result.messageId.trim() &&
      typeof result.privateRepliedAt === 'string' && Number.isFinite(Date.parse(result.privateRepliedAt)));
  } else if (action === 'delete') {
    const result = await deleteSocialComment(task, target.id);
    requireReceipt(result?.deleted === true);
  } else {
    const result = await actOnSocialComment(task, target.id, { action, ...(action === 'edit' ? { message } : {}) });
    const row = result?.comment as SocialPostComment | undefined;
    requireReceipt(row && row.id === target.id && row.taskId === task && row.provider === provider &&
      row.externalCommentId === target.externalCommentId);
    switch (action) {
      case 'edit': requireReceipt(row.bodyText === message); break;
      case 'hide': case 'unhide': requireReceipt(row.isHidden === (action === 'hide')); break;
      case 'like': case 'unlike': requireReceipt(row.isLikedByAccount === (action === 'like')); break;
      case 'pin': case 'unpin': requireReceipt(row.isPinned === (action === 'pin')); break;
    }
  }
  return false;
}
