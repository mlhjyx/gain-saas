import { z } from 'zod';

// Only opaque references survive a tab reload. Never persist the objective, name or profile.
const referenceSchema = z.object({
  operationId: z.uuid(),
  startedAt: z.iso.datetime(),
  previousId: z.uuid().nullable(),
});
export type PlanReference = z.infer<typeof referenceSchema>;

export function planReferenceStore(workspaceId: string, userId: string, campaignId: string) {
  const key = 'gainos-plan-reference-v1:' + JSON.stringify([workspaceId, userId, campaignId]);
  function read() {
    try {
      const raw = sessionStorage.getItem(key);
      return raw === null ? null : referenceSchema.parse(JSON.parse(raw));
    } catch {
      return undefined;
    }
  }
  function remember({ operationId, startedAt, previousId }: PlanReference) {
    // The job and the HTTP replay record are not committed together. Save before dispatch.
    sessionStorage.setItem(key, JSON.stringify({ operationId, startedAt, previousId }));
  }
  function settle(operationId: string) {
    try {
      if (read()?.operationId === operationId) sessionStorage.removeItem(key);
    } catch {
      // A leftover reference can only block another submission.
    }
  }
  return { read, remember, settle };
}
