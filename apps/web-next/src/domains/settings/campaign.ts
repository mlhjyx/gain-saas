import { z } from 'zod';

// The campaign-plan/v0 endpoint accepts discovery only. Outreach approvals are separate.
export interface CampaignPlan {
  schemaVersion: 'campaign-plan/v0';
  goal: { objective: string; successMetric?: string };
  audience: {
    icpIds: string[];
    sizeCap: number;
    includeFilters?: Record<string, unknown>;
    excludeFilters?: Record<string, unknown>;
  };
  motions: { type: 'discovery'; icpIds: string[] }[];
  approvalPolicy: { required: true };
  decisionPolicy: { maxReplans: 0 | 1 | 2 };
  schedule?: { notBefore?: string; notAfter?: string };
  budget?: { capMicros?: number; currency: 'USD' };
}

export interface CampaignRevision {
  id: string;
  revisionNo: number;
  state: string;
  plan: CampaignPlan;
  createdAt: string;
  approvals: {
    id: string;
    state: string;
    expiresAt: string;
    decidedAt: string | null;
    decisionReason: string | null;
  }[];
}

export interface CampaignDetail {
  id: string;
  name: string;
  objective: string;
  revisions: CampaignRevision[];
  authorizations: {
    id: string;
    revisionId: string;
    state: string;
    expiresAt: string;
    uses: number;
    maxUses: number;
  }[];
}

const revisionFields = z.object({
  objective: z.string().trim().min(1).max(500),
  successMetric: z.string().trim().max(200),
  icpIds: z.array(z.uuid()).min(1).max(20),
  sizeCap: z.coerce.number().int().min(1).max(1000),
  maxReplans: z.enum(['0', '1', '2']),
});

export function campaignPlan(form: unknown, profiles: readonly { id: string }[]): CampaignPlan | null {
  const parsed = revisionFields.safeParse(form);
  if (!parsed.success) return null;
  const { objective, successMetric, icpIds, sizeCap, maxReplans } = parsed.data;
  if (!icpIds.every(id => profiles.some(profile => profile.id === id))) return null;
  return {
    schemaVersion: 'campaign-plan/v0',
    goal: { objective, ...(successMetric && { successMetric }) },
    audience: { icpIds, sizeCap },
    motions: [{ type: 'discovery', icpIds: [...icpIds] }],
    approvalPolicy: { required: true },
    decisionPolicy: { maxReplans: maxReplans === '2' ? 2 : maxReplans === '1' ? 1 : 0 },
  };
}

export const planDraftInput = z.object({
  objective: z.string().trim().min(1).max(500),
  icpId: z.uuid().optional(),
  audienceSizeCap: z.coerce.number().int().min(1).max(1000),
  maxReplans: z.coerce.number().int().min(0).max(2),
});
export type PlanDraftInput = z.output<typeof planDraftInput>;
