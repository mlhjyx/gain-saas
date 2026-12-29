import { z } from 'zod';

const id = z.uuid().transform((raw) => raw.toLowerCase());
const label = z
  .string()
  .min(1)
  .max(254)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const confirmation = z.strictObject({
  confirmed: z.literal(true),
  targetId: label,
  targetLabel: label,
  consequence: z.string().min(1).max(400),
});
const code = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-z0-9_.:-]+$/iu);
const identifier = code.transform((value) => (z.uuid().safeParse(value).success ? value.toLowerCase() : value));
const agentKey = z.enum(['discovery.source_scout', 'discovery.qualifier']);
const status = z.enum(['ACTIVE', 'DISABLED']);
const reason = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(/^[^\p{Cc}\p{Cf}]+$/u);
const time = z.iso.datetime({ offset: true });

export const governanceRead = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('audit'),
    query: z
      .strictObject({
        actorId: identifier.optional(),
        workspaceId: id.optional(),
        reference: identifier.optional(),
        action: code.optional(),
        realm: z.enum(['ops', 'service', 'tenant']).optional(),
        asOf: time.optional(),
        before: time.optional(),
        beforeId: id.optional(),
      })
      .refine((q) => !!q.before === !!q.beforeId && !!q.asOf === !!q.before),
  }),
  z.strictObject({ op: z.literal('agents') }),
  z.strictObject({ op: z.literal('purge'), workspaceId: id }),
]);

export const governanceWrite = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('agent.status'),
    agentKey,
    input: z.strictObject({
      status,
      expectedStatus: status,
      expectedUpdatedAt: time,
      reason: reason.optional(),
      confirmation,
    }),
  }),
  z.strictObject({ op: z.literal('purge.request'), workspaceId: id, input: z.strictObject({ reason }) }),
  z.strictObject({
    op: z.literal('purge.approve'),
    workspaceId: id,
    approvalId: id,
    input: z.strictObject({ confirmation }),
  }),
  z.strictObject({
    op: z.literal('purge.execute'),
    workspaceId: id,
    input: z.strictObject({
      confirmName: label,
      approvalId: id.optional(),
      confirmation,
    }),
  }),
  z.strictObject({
    op: z.literal('purge.retry'),
    workspaceId: id,
    input: z.strictObject({ receiptId: id, expectedUpdatedAt: time, confirmation }),
  }),
]);

export type GovernanceRead = z.infer<typeof governanceRead>;
export type GovernanceWrite = z.infer<typeof governanceWrite>;
export type AgentKey = z.infer<typeof agentKey>;
export const agentLabels: Record<AgentKey, string> = {
  'discovery.source_scout': '寻源查询',
  'discovery.qualifier': '快速初筛',
};

export function purgeConsequence(kind: 'approve' | 'execute' | 'retry', reference?: string): string {
  if (kind === 'approve')
    return '批准提前清理申请 ' + reference + '，申请人可在批准有效期内执行清理。本次不删除数据。';
  if (kind === 'retry')
    return '继续处理清理回执 ' + reference + '，仅重试原单未完成的引擎清理。已删除的数据无法恢复。';
  return (
    '永久清理该企业空间的数据并撤销登录，已删除的数据无法恢复。' +
    (reference ? '使用提前批准 ' + reference + '。' : '')
  );
}
export function agentConsequence(key: AgentKey, next: 'ACTIVE' | 'DISABLED') {
  return (
    (next === 'DISABLED' ? '停用' : '恢复') +
    '所有企业的' +
    agentLabels[key] +
    '。新回合读取配置最多约需 30 秒，当前执行不会被立即中断。'
  );
}

export function expectedGovernanceTarget(command: Exclude<GovernanceWrite, { op: 'purge.request' }>) {
  if (command.op === 'agent.status') {
    return {
      targetId: command.agentKey,
      targetLabel: agentLabels[command.agentKey],
      consequence: agentConsequence(command.agentKey, command.input.status),
    };
  }
  // The bridge resolves the workspace name again before dispatch and the legacy
  // service checks it while holding the workspace lock.
  const targetId = command.workspaceId;
  const targetLabel =
    command.op === 'purge.execute' ? command.input.confirmName : command.input.confirmation.targetLabel;
  const consequence =
    command.op === 'purge.approve'
      ? purgeConsequence('approve', command.approvalId)
      : command.op === 'purge.retry'
        ? purgeConsequence('retry', command.input.receiptId)
        : purgeConsequence('execute', command.input.approvalId);
  return { targetId, targetLabel, consequence };
}
