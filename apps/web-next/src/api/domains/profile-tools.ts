import { z } from 'zod';
import { httpGet, httpPost } from '../http';
import { sourcingApi, type BuyerProfile, type UpdateBuyerProfileInput } from './sourcing';

const count = z.int().nonnegative();
const counts = z.record(z.string(), count);
const text = z.string();
const example = z.object({
  companyName: text.nullable(), domain: text.nullable(), industry: text.nullable(),
  outcome: text, recordedAt: text,
});
const references = z.object({
  autoApplyIcpChanges: z.literal(false),
  positiveCount: count, negativeCount: count,
  items: z.array(z.object({
    eventId: text, eventType: text, sourceCategory: text, sentiment: z.enum(['positive', 'negative']),
    occurredAt: text.nullable(), evidenceCount: count, companyName: text.nullable(),
    domain: text.nullable(), industry: text.nullable(), country: text.nullable(), detailSummary: text.nullable(),
  })),
});
const summary = z.object({
  icpId: text, icpVersion: z.int().positive(),
  excludedDomains: text.array(), excludedKeywords: text.array(), excludedBusinessModels: text.array(),
  counterExamples: example.extend({ reason: text, note: text.nullable() }).array(),
  positiveExamples: example.array(),
  stats: z.object({
    totalRecorded: count, outcomeCounts: counts, rejectionReasonCounts: counts, lastRecordedAt: text.nullable(),
  }),
  outreachReferences: references.optional(),
});
const report = z.object({
  rows: z.array(z.object({
    dimension: text, dimensionKey: text, accepted: count, rejected: count, reasonCounts: counts,
  })),
  families: z.array(z.object({ queryFamily: text, samples: count, accepted: count, qualityEma: z.number() })),
  suggestions: z.array(z.object({
    type: text, dimension: text, key: text, sampleSize: count, acceptanceRate: z.number(), message: text,
  })),
  outreachReferences: references.optional(),
});
// Only cache a complete detail response. A partial 2xx is not proof that the save succeeded.
const detail = z.object({
  id: text, companyId: text, name: text, status: text, version: z.int().positive(), createdAt: text,
  companyAttributes: z.record(text, z.unknown()), targetMarkets: text.array(), painPoints: text.array(),
  triggerSignals: text.array(), exclusions: text.array(), valueProps: text.array(),
  personas: z.array(z.unknown()), buyingCommittee: z.array(z.unknown()), rules: z.array(z.unknown()), ruleLint: text.array(),
});
const receipt = z.object({ dimensions: count, families: count });
const feedbackPath = (id: string) => `/icps/${encodeURIComponent(id)}/feedback`;

export const profileToolsApi = {
  async report(id: string, signal: AbortSignal) {
    return report.parse(await sourcingApi.getBuyerProfileFeedback(id, signal));
  },
  async summary(id: string, signal: AbortSignal) {
    const result = summary.parse(await httpGet<unknown>(`${feedbackPath(id)}/summary`, { signal }));
    if (result.icpId !== id) throw new Error('Feedback profile mismatch');
    return result;
  },
  async recompute(id: string, idempotencyKey: string) {
    return receipt.parse(await httpPost<unknown>(`${feedbackPath(id)}/recompute`, {}, { idempotencyKey }));
  },
  async latest(profile: BuyerProfile) {
    const latest = await sourcingApi.getBuyerProfile(profile.id);
    detail.parse(latest);
    if (latest.id !== profile.id || latest.companyId !== profile.companyId) throw new Error('Profile mismatch');
    return latest;
  },
  async update(profile: BuyerProfile, patch: UpdateBuyerProfileInput) {
    const updated = await sourcingApi.updateBuyerProfile(profile.id, patch);
    detail.parse(updated);
    if (updated.id !== profile.id || updated.companyId !== profile.companyId ||
        updated.version !== patch.expectedVersion + 1) throw new Error('Unconfirmed profile update');
    return updated;
  },
};
