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

const qualityStamp = z.iso.datetime().transform(value => new Date(value).toISOString());
export const qualityPeriod = z.strictObject({ from: qualityStamp, to: qualityStamp }).refine(({from,to}) => {
  const span = Date.parse(to) - Date.parse(from);
  return span > 0 && span <= 366 * 86_400_000;
});
export const acquisitionBinding = z.strictObject({ taskId: id, taskRunId: id, engineRunId: id, planId: id });

export const operationsRead = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('quality'), ...scope,
    query: qualityPeriod.safeExtend({ run: acquisitionBinding.optional() }) }),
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

const confirmation = z.strictObject({
  confirmed: z.literal(true),
  targetId: text(254),
  targetLabel: text(254),
  consequence: text(400),
});
const accountState = z.enum(['active', 'disabled']);
const classification = z.enum(['live', 'test', 'demo', 'unclassified']);
const version = z.int().min(0).max(2_147_483_646);
export const operationsWrite = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('account'),
    userId: id,
    input: z
      .strictObject({
        status: accountState,
        expectedStatus: accountState,
        expectedUpdatedAt: stamp,
        confirmation,
      })
      .refine((v) => v.status !== v.expectedStatus),
  }),
  z.strictObject({
    op: z.literal('classify'),
    ...scope,
    input: z.strictObject({
      class: classification,
      expectedClass: classification,
      expectedVersion: version,
      reasonCode: z.enum([
        'verified_business',
        'verified_test',
        'verified_demo',
        'insufficient_evidence',
        'correction',
      ]),
      confirmation,
    }),
  }),
  z.strictObject({
    op: z.literal('replay'),
    ...event,
    input: z.strictObject({
      operationKey: id,
      expectedGeneration: version,
      reason: z.enum(['DEPENDENCY_FIXED', 'PARSER_RELEASED', 'TRANSIENT_FAILURE']),
      ticketRef: text(64).regex(/^[A-Za-z0-9][A-Za-z0-9._#-]{1,63}$/u),
      repairVersion: z.literal('passthrough-v1'),
      confirmation,
    }),
  }),
]);
export type OperationsWrite = z.infer<typeof operationsWrite>;
function accountTarget(userId: string, status: 'active' | 'disabled') {
  return {
    targetId: userId,
    targetLabel: '客户账号 ' + userId,
    consequence:
      status === 'disabled'
        ? '停用该账号，撤销其在所有企业的登录会话并断开实时连接。所有企业均受影响。'
        : '恢复该账号在所有企业的登录资格，不恢复已撤销的会话，不变更任职或企业权限。',
  };
}
const classLabels = { live: '实际业务', test: '测试', demo: '演示', unclassified: '未分类' };
function classificationTarget(workspaceId: string, next: keyof typeof classLabels) {
  return {
    targetId: workspaceId,
    targetLabel: '企业空间 ' + workspaceId,
    consequence:
      '将此企业的跟进分类确认为“' +
      classLabels[next] +
      '”。即使分类相同也会产生新版本，旧记录不能沿用原资格。' +
      (next === 'live' ? '后续记录仍须符合原业务条件才能进入实际跟进。' : '后续记录不能作为实际业务跟进来源。'),
  };
}
function replayTarget(workspaceId: string, eventId: string, generation: number) {
  return {
    targetId: eventId,
    targetLabel: '企业 ' + workspaceId + ' 的隔离事件',
    consequence:
      '按原事件 ' +
      eventId +
      ' 和当前代次 ' +
      generation +
      ' 重新排队。只处理该企业的原单，处理成功会更新企业业务记录。排队不代表成功。',
  };
}
export function operationsTarget(cmd: OperationsWrite) {
  switch (cmd.op) {
    case 'account':
      return accountTarget(cmd.userId, cmd.input.status);
    case 'classify':
      return classificationTarget(cmd.workspaceId, cmd.input.class);
    case 'replay':
      return replayTarget(cmd.workspaceId, cmd.eventId, cmd.input.expectedGeneration);
  }
}

export type OperationsRead = z.infer<typeof operationsRead>;
export type OperationsExport = z.infer<typeof operationsExport>;
