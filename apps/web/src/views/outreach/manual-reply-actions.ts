import type { Content, ManualView } from '#/api/communication-mail';

// Only a fresh, verified draft can combine saving with an explicit send/submit.
// Retries and previously reviewed versions keep their separate confirmation steps.
export function draftAction(view: ManualView): 'send' | 'submit' | null {
  if (view.mode !== 'formal' || view.eligibility !== true || !view.from || !view.to ||
      (view.status !== 'DRAFT' && view.status !== null) || view.reasonCode !== null ||
      view.approvalId !== null || view.sendId !== null || typeof view.approvalRequired !== 'boolean') {
    return null;
  }
  return view.approvalRequired ? 'submit' : 'send';
}

export function matchesSavedReply(before: ManualView, content: Content, saved: ManualView) {
  const action = draftAction(before);
  return action !== null && draftAction(saved) === action &&
    before.from === saved.from && before.to === saved.to &&
    saved.draft?.version === (before.draft?.version ?? 0) + 1 &&
    saved.draft.subject === content.subject.trim() &&
    saved.draft.body === content.body.replace(/\r\n?/g, '\n').trim();
}
