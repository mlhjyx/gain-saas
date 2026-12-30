import { z } from 'zod';
import { httpGet, httpPost, LONG_TASK_TIMEOUT_MS } from '../http';

const id = z.uuid();
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const positive = z.int().positive();
const country = z.string().regex(/^[A-Z]{2}$/).nullable();
const text = z.string().min(1).max(2000);
const list = z.array(text).max(200);
const statement = z.object({
  text, impact: text, basisKeys: z.array(z.string()),
  knowledgeState: z.enum(['SELLER_ASSERTION', 'REVIEWED_SOURCE_FACT', 'INFERENCE', 'CONFLICT', 'UNKNOWN']),
});
const proposal = z.object({
  supplyOrCapability: z.object({ offeringId: id, description: text }),
  buyerOrganizationCountry: country, projectCountry: country,
  application: statement, organizationRole: statement, fitExplanation: statement,
  entryConditions: statement.array(), support: statement.array(), counterEvidence: statement.array(),
  gaps: statement.array(), nextVerification: list,
  recommendation: z.object({
    status: z.enum(['COMPARABLE', 'CONDITIONAL', 'INSUFFICIENT_EVIDENCE', 'NOT_RECOMMENDED']), reason: text,
  }),
});
export const correctionSchema = z.strictObject({
  supplyDescription: text, buyerOrganizationCountry: country, projectCountry: country,
  application: text, organizationRole: text, fitExplanation: text,
  entryConditions: list, gaps: list, nextVerification: list,
}).partial();
const candidate = z.object({
  candidateId: id, proposal, corrections: correctionSchema, needsReassessment: z.boolean(),
  impactScope: z.enum(['NONE', 'UNKNOWN']),
  feedback: z.enum(['PENDING', 'CONFIRMED', 'CORRECTED', 'PENDING_EVIDENCE', 'REJECTED']),
});
const source = z.object({
  kind: z.enum(['OFFERING', 'CLAIM', 'EVIDENCE', 'SELLER_DOCUMENT', 'SELLER_DOCUMENT_CHUNK']),
  sourceId: id, key: z.string(), version: positive.nullable(), digest, sourceDate: z.string().nullable(),
  position: z.object({
    page: positive.nullable(), section: z.string().nullable(), seq: z.int().nullable(),
    quoteStart: z.int().nullable(), quoteEnd: z.int().nullable(),
  }).nullable(),
});
const availability = z.array(z.object({
  key: z.string(), status: z.enum(['CURRENT', 'CHANGED', 'UNAVAILABLE', 'UNKNOWN']),
  reason: z.enum(['MATCHED', 'VERSION_OR_DIGEST_CHANGED', 'SOURCE_UNAVAILABLE', 'FINGERPRINT_UNKNOWN']),
}));
const outcome = z.enum(['CANDIDATES_PROPOSED', 'COMPLETED_EMPTY']);
const summary = z.object({ revision: positive, documentHash: digest, createdBy: id, createdAt: z.string() });
const revision = summary.omit({ revision: true }).extend({
  document: z.object({
    schemaVersion: z.literal('market-candidate-set/v1'), companyId: id, setId: id, revision: positive,
    generationOutcome: outcome, candidates: candidate.array().max(100),
    basisSnapshot: z.object({ company: z.object({ companyId: id, version: positive }), sources: source.array() }),
  }).refine(d => d.companyId === d.basisSnapshot.company.companyId
    && new Set(d.candidates.map(c => c.candidateId)).size === d.candidates.length
    && (d.generationOutcome === 'COMPLETED_EMPTY') === !d.candidates.length),
  historical: z.boolean(), basisAvailability: availability,
});
const latest = z.discriminatedUnion('status', [
  z.object({ status: z.literal('NOT_ANALYZED'), result: z.null() }),
  z.object({ status: z.literal('AVAILABLE'), result: revision }),
]);
const page = z.object({ revisions: summary.array(), nextCursor: z.string().regex(/^[1-9]\d*$/).nullable() });
const generation = z.object({
  generationId: id, companyId: id, intentId: id, intentDigest: digest,
  preparedAt: z.string(), updatedAt: z.string(),
  phase: z.enum(['PREPARED', 'RUNNING', 'RESULT_UNKNOWN', 'RESULT_READY', 'PERSISTED', 'FAILED', 'NOT_APPLIED']),
  reasonCode: z.enum(['BASIS_UNAVAILABLE', 'BASIS_CHANGED', 'SUPERSEDED', 'VERSION_CONFLICT', 'OUTPUT_INVALID',
    'EXECUTION_REJECTED', 'EXECUTION_FAILED', 'RESULT_UNKNOWN', 'RESULT_NOT_FOUND', 'SAVE_PENDING']).nullable(),
  set: z.object({ setId: id, revision: z.literal(1), documentHash: digest }).nullable(),
  execution: z.object({
    operationId: id, resultSchema: z.literal('market-candidates-generation/v1'), resultDigest: digest, ackId: z.string(),
  }).nullable(),
}).refine(g => (g.phase === 'PERSISTED') === !!g.set);
const preview = z.object({
  companyId: id, preview: z.literal(true), requiresApprovedClaimsForExecution: z.boolean(), inputMaterialDigest: digest,
  basisSummary: z.object({
    offeringsCount: z.int().nonnegative(), approvedClaimsCount: z.int().nonnegative(), unapprovedClaimsCount: z.int().nonnegative(),
  }),
  draft: z.object({ generationOutcome: outcome, candidates: z.array(z.object({ proposal })).max(100) })
    .refine(d => (d.generationOutcome === 'COMPLETED_EMPTY') === !d.candidates.length),
});
export const actions = ['CONFIRM', 'CORRECT', 'KEEP_PENDING', 'REJECT'] as const;
const action = z.enum(actions);
const receipt = z.object({
  feedbackId: id, setId: id, candidateId: id, recordedRevision: positive, documentHash: digest, action,
  before: candidate, after: candidate, replayed: z.boolean(), basisAvailability: availability,
  correction: correctionSchema.nullable(), reason: z.string().nullable(), actorId: id, createdAt: z.string(),
});
export type Proposal = z.infer<typeof proposal>;
export type Candidate = z.infer<typeof candidate>;
export type Correction = z.infer<typeof correctionSchema>;
export type Revision = z.infer<typeof revision>;
export type Summary = z.infer<typeof summary>;
export type Generation = z.infer<typeof generation>;
export type Preview = z.infer<typeof preview>;
export type Feedback = { expectedRevision: number; action: typeof actions[number]; correction?: Correction; reason?: string };

const setPath = (setId: string) => `/market-candidate-sets/${id.parse(setId)}`;
const generationPath = (generationId: string) => `/market-candidate-generations/${id.parse(generationId)}`;
const preparePath = (companyId: string) => `/companies/${id.parse(companyId)}/market-candidate-generations`;

export const marketCandidatesApi = {
  async latest(companyId: string, signal: AbortSignal) {
    const result = latest.parse(await httpGet(`/companies/${id.parse(companyId)}/market-candidate-sets/latest`, { signal, noStore: true })).result;
    if (result && (result.document.companyId !== companyId || result.historical)) throw new Error('Invalid latest set');
    return result;
  },
  async current(setId: string, signal: AbortSignal) {
    return revision.parse(await httpGet(setPath(setId), { signal, noStore: true }));
  },
  async revisions(setId: string, cursor: string | null, signal: AbortSignal) {
    return page.parse(await httpGet(`${setPath(setId)}/revisions`, { params: { cursor, limit: 20 }, signal, noStore: true }));
  },
  async revision(companyId: string, setId: string, row: Pick<Summary, 'revision' | 'documentHash'>, signal: AbortSignal) {
    const result = revision.parse(await httpGet(`${setPath(setId)}/revisions/${positive.parse(row.revision)}`, { signal, noStore: true }));
    const doc = result.document;
    if (doc.companyId !== companyId || doc.setId !== setId || doc.revision !== row.revision
      || result.documentHash !== row.documentHash) throw new Error('Revision mismatch');
    return result;
  },
  async preview(companyId: string, signal: AbortSignal) {
    const result = preview.parse(await httpPost(`${preparePath(companyId)}/preview`, {}, { signal, timeoutMs: LONG_TASK_TIMEOUT_MS }));
    if (result.companyId !== companyId) throw new Error('Preview mismatch');
    return result;
  },
  async prepare(companyId: string, intentId: string, signal: AbortSignal) {
    return generation.parse(await httpPost(preparePath(companyId), { intentId: id.parse(intentId) }, { signal }));
  },
  async generation(generationId: string, signal: AbortSignal) {
    return generation.parse(await httpGet(generationPath(generationId), { signal, noStore: true }));
  },
  async execute(g: Generation, signal: AbortSignal) {
    return generation.parse(await httpPost(`${generationPath(g.generationId)}/execute`,
      { intentDigest: g.intentDigest }, { signal, timeoutMs: LONG_TASK_TIMEOUT_MS }));
  },
  async recover(generationId: string, signal: AbortSignal) {
    return generation.parse(await httpPost(`${generationPath(generationId)}/recover`, {}, { signal }));
  },
  async feedback(setId: string, candidateId: string, body: Feedback, key: string, signal: AbortSignal) {
    const result = receipt.parse(await httpPost(`${setPath(setId)}/candidates/${id.parse(candidateId)}/feedback`,
      body, { signal, idempotencyKey: id.parse(key) }));
    if (result.setId !== setId || result.candidateId !== candidateId || result.action !== body.action
      || result.recordedRevision !== body.expectedRevision + 1 || result.before.candidateId !== candidateId
      || result.after.candidateId !== candidateId) throw new Error('Feedback mismatch');
    return result;
  },
};
