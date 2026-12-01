/**
 * 触达批次的显式状态机（纯函数、无依赖）。
 */

export type OutreachBatchState =
  | 'DRAFT'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'QUEUED'
  | 'SENT'
  | 'COMPLETED'
  | 'CANCELLED';

export interface OutreachActionResult {
  canAddDraft: boolean;
  canSubmit: boolean;
  canApprove: boolean;
  canDecline: boolean;
  canViewReplies: boolean;
  primary: 'addDraft' | 'submit' | 'approve' | 'viewReplies' | 'wait';
}

export interface OutreachActionInput {
  status?: string | null;
  /** 批次里已有草稿数。 */
  draftCount?: number;
}

/**
 * 发送通道默认关闭：APPROVED/QUEUED 的下一步是「等待发送通道开放」。
 */
export function deriveOutreachActions(input: OutreachActionInput): OutreachActionResult {
  const status = (input.status ?? 'DRAFT') as OutreachBatchState;
  const drafts = Number(input.draftCount ?? 0);
  switch (status) {
    case 'DRAFT':
      return {
        canAddDraft: true,
        canSubmit: drafts > 0,
        canApprove: false,
        canDecline: false,
        canViewReplies: false,
        primary: drafts > 0 ? 'submit' : 'addDraft',
      };
    case 'PENDING_APPROVAL':
      return { canAddDraft: false, canSubmit: false, canApprove: true, canDecline: true, canViewReplies: false, primary: 'approve' };
    case 'APPROVED':
    case 'QUEUED':
      return { canAddDraft: false, canSubmit: false, canApprove: false, canDecline: false, canViewReplies: false, primary: 'wait' };
    case 'SENT':
    case 'COMPLETED':
      return { canAddDraft: false, canSubmit: false, canApprove: false, canDecline: false, canViewReplies: true, primary: 'viewReplies' };
    case 'DECLINED':
    case 'EXPIRED':
    case 'CANCELLED':
      return { canAddDraft: false, canSubmit: false, canApprove: false, canDecline: false, canViewReplies: false, primary: 'wait' };
    default:
      return { canAddDraft: false, canSubmit: false, canApprove: false, canDecline: false, canViewReplies: false, primary: 'wait' };
  }
}
