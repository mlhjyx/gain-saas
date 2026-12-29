import { z } from 'zod';

const id = z.uuid().transform((value) => value.toLowerCase());
const text = (size: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(size)
    .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const filter = text(64).regex(/^[a-z0-9_.:-]+$/iu);
const stamp = z.iso.datetime({ offset: true });
const limit = (max: number) =>
  z
    .union([
      z.int(),
      z
        .string()
        .regex(/^[1-9]\d{0,2}$/u)
        .transform(Number),
    ])
    .pipe(z.int().min(1).max(max))
    .optional();
const fetchStatus = z.enum(['RUNNING', 'DONE', 'PARTIAL', 'FAILED']);
const scope = { workspaceId: id };
const event = { ...scope, eventId: id };

export const operationsRead = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('overview') }),
  z.strictObject({ op: z.literal('alerts') }),
  z.strictObject({ op: z.literal('reconcile') }),
  z.strictObject({ op: z.literal('users'), query: z.strictObject({ q: text(254).optional() }) }),
  z.strictObject({
    op: z.literal('campaign-metrics'),
    query: z.strictObject({
      from: stamp.optional(),
      to: stamp.optional(),
      workspaceId: id.optional(),
    }),
  }),
  z.strictObject({
    op: z.literal('fetches'),
    query: z.strictObject({ status: fetchStatus.optional(), limit: limit(200) }),
  }),
  z.strictObject({ op: z.literal('changes'), query: z.strictObject({ type: filter.optional(), limit: limit(200) }) }),
  z.strictObject({ op: z.literal('attribution'), ...scope }),
  z.strictObject({ op: z.literal('followup-class'), ...scope }),
  z.strictObject({ op: z.literal('leads'), ...scope }),
  z.strictObject({ op: z.literal('outbox'), ...scope }),
  z.strictObject({ op: z.literal('runs'), ...scope }),
  z.strictObject({
    op: z.literal('traces'),
    ...scope,
    query: z.strictObject({ status: filter.optional(), limit: limit(500) }),
  }),
  z.strictObject({
    op: z.literal('campaign-plan-recoveries'),
    ...scope,
    query: z.strictObject({ jobId: id.optional(), after: id.optional() }).refine((q) => !(q.jobId && q.after)),
  }),
  z.strictObject({
    op: z.literal('events'),
    ...scope,
    query: z.strictObject({
      type: text(150).optional(),
      error: text(128).optional(),
      view: z.enum(['quarantined', 'queued']).optional(),
      from: stamp.optional(),
      to: stamp.optional(),
      limit: z
        .string()
        .regex(/^[1-9]\d{0,2}$/u)
        .optional(),
      after: text(72).optional(),
    }),
  }),
  z.strictObject({ op: z.literal('event'), ...event }),
  z.strictObject({ op: z.literal('history'), ...event }),
]);
export const operationsExport = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('sources'),
    query: z.strictObject({ status: z.enum(['ACTIVE', 'PAUSED', 'ARCHIVED', 'RETIRED']).optional() }),
  }),
  z.strictObject({ kind: z.literal('fetches'), query: z.strictObject({ status: fetchStatus.optional() }) }),
  z.strictObject({
    kind: z.literal('entities'),
    query: z.strictObject({ sourceId: id.optional(), search: text(200).optional() }),
  }),
  z.strictObject({ kind: z.literal('leads'), query: z.strictObject({ workspaceId: id, queue: filter.optional() }) }),
]);
export type OperationsRead = z.infer<typeof operationsRead>;
export type OperationsExport = z.infer<typeof operationsExport>;
