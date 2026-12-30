// Both pages can be opened before the other page's language bundle is loaded.
export function inquiryStageKey(state: string) {
  switch (state?.trim().toLowerCase()) {
    case 'quoted': return 'workbench.inquiry.quoted';
    case 'active':
    case 'in_progress':
    case 'accepted': return 'workbench.inquiry.active';
    case 'won': return 'workbench.inquiry.won';
    case 'lost': return 'workbench.inquiry.lost';
    case 'needs_review':
    case 'review': return 'workbench.inquiry.review';
    case 'pending': return 'workbench.inquiry.pending';
    default: return 'workbench.inquiry.unknown';
  }
}
