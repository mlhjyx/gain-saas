import { z } from 'zod';

// Each group has a distinct bridge action, scope and authorizer. A signed operation
// never accepts a URL, HTTP verb, actor identity or arbitrary upstream method.
const id = z.uuid().transform(s => s.toLowerCase());
const text = (n: number) => z.string().trim().min(1).max(n).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const key = text(200).regex(/^[a-z0-9][a-z0-9_.:-]*$/iu);
const params = z.record(z.string(), z.unknown());
const limit = (max: number) => z.union([z.number(), z.string().regex(/^[1-9]\d{0,3}$/).transform(Number)])
  .pipe(z.int().min(1).max(max)).optional();
const confirmation = z.strictObject({
  confirmed: z.literal(true), targetId: text(254), targetLabel: text(254), consequence: text(400),
});
const schedule = z.strictObject({
  workflowType: text(254), taskQueue: text(254), paused: z.boolean(),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime().nullable(),
  previousStarts: z.int().nonnegative(),
});
export type ScheduleIdentity = z.infer<typeof schedule>;
const scheduleId = text(200).regex(/^[a-z0-9][a-z0-9_.:@-]*$/iu);
const hash = z.string().regex(/^[a-f0-9]{64}$/u);
const change = z.strictObject({
  action: z.enum(['claim', 'recheck', 'authorize-resume', 'abandon']),
  expectedVersion: z.int().min(0).max(2_147_483_646),
  originalBindingVerified: z.boolean().optional(), v4KeyRetained: z.boolean().optional(),
  noDeletionOrPurge: z.boolean().optional(), senderStoppedVerified: z.boolean().optional(),
  reason: text(500).optional(),
});

export const platformRead = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('providers') }),
  z.strictObject({ op: z.literal('sources'), query: z.strictObject({
    status: z.enum(['ACTIVE','PAUSED','ARCHIVED','RETIRED']).optional(), q: text(200).optional(), limit: limit(500),
  }) }),
  z.strictObject({ op: z.literal('source'), id }),
  z.strictObject({ op: z.literal('channels') }),
  z.strictObject({ op: z.literal('channel'), id }),
  z.strictObject({ op: z.literal('records'), id, query: z.strictObject({
    reviewStatus: z.enum(['APPROVED','REJECTED','PENDING']).optional(), limit: limit(200),
  }) }),
  z.strictObject({ op: z.literal('schedules') }),
  z.strictObject({ op: z.literal('workflows'), query: z.strictObject({
    status: z.enum(['Running','Completed','Failed','Canceled','Terminated','ContinuedAsNew','TimedOut']).optional(),
    limit: limit(200),
  }) }),
  z.strictObject({ op: z.literal('runtime') }),
]);

export const platformWrite = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('provider.status'), key, input: z.strictObject({ status: z.enum(['ENABLED','DISABLED']), confirmation }) }),
  z.strictObject({ op: z.literal('source.create'), input: params }),
  z.strictObject({ op: z.literal('source.update'), id, input: params }),
  z.strictObject({ op: z.literal('source.status'), id, input: z.strictObject({ status: z.enum(['ACTIVE','PAUSED','ARCHIVED']) }) }),
  z.strictObject({ op: z.literal('source.delete'), id, input: z.strictObject({ expectedUpdatedAt: z.iso.datetime({ offset: true }), confirmation }) }),
  z.strictObject({ op: z.literal('channel.create'), input: params }),
  z.strictObject({ op: z.literal('channel.update'), id, input: params }),
  z.strictObject({ op: z.literal('channel.test'), id, input: z.strictObject({}) }),
  z.strictObject({ op: z.literal('schedule.create'), input: z.strictObject({
    scheduleId: text(200).regex(/^[a-z0-9][a-z0-9-]*$/iu), workflowType: text(254),
    intervalMinutes: z.int().min(1).max(525600), note: text(200).optional(), confirmation,
  }) }),
  z.strictObject({ op: z.literal('schedule.action'), id: scheduleId,
    action: z.enum(['pause','unpause','trigger','delete']),
    input: z.strictObject({ expected: schedule, confirmation, note: text(200).optional() }),
  }),
]);

export const channelReview = z.strictObject({
  id, input: z.strictObject({
    recordIds: z.array(id).min(1).max(200), verdict: z.enum(['APPROVED','REJECTED']),
    expectedContentHashes: z.record(id, hash),
  }),
});
export const workspaceRead = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('attribution'), workspaceId: id }),
  z.strictObject({ op: z.literal('batches'), workspaceId: id, query: z.strictObject({limit: limit(100)}) }),
  z.strictObject({ op: z.literal('diagnostics'), workspaceId: id }),
  z.strictObject({ op: z.literal('cleanup'), workspaceId: id, id }),
  z.strictObject({ op: z.literal('publish'), workspaceId: id, id }),
]);
export const dispatchReview = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('list'), workspaceId: id, query: z.strictObject({
    after: id.optional(), view: z.enum(['open','abandoned','receipts']).optional(),
  }) }),
  z.strictObject({ op: z.literal('act'), workspaceId: id, id, input: change }),
]);

export type PlatformRead = z.infer<typeof platformRead>;
export type PlatformWrite = z.infer<typeof platformWrite>;
export type ChannelReview = z.infer<typeof channelReview>;
export type WorkspaceRead = z.infer<typeof workspaceRead>;
export type DispatchReviewCommand = z.infer<typeof dispatchReview>;

export function expectedConfirmation(command: PlatformWrite) {
  if (command.op === 'provider.status') {
    const verb = command.input.status === 'ENABLED' ? '启用' : '停用';
    return { targetId:command.key, targetLabel:command.key,
      consequence:verb + '全平台数据源“' + command.key + '”，影响使用该数据源的所有企业。' };
  }
  if (command.op === 'source.delete') {
    const key = command.input.confirmation.targetLabel;
    return { targetId: command.id, targetLabel: key, consequence: '永久删除监控源“' + key + '”，所有企业将无法再使用该监控源。' };
  }
  if (command.op === 'schedule.create') {
    const { scheduleId, workflowType, intervalMinutes } = command.input;
    return { targetId: scheduleId, targetLabel: workflowType,
      consequence: '创建全平台定时任务“' + scheduleId + '”，每 ' + intervalMinutes + ' 分钟运行一次。' };
  }
  if (command.op !== 'schedule.action') return undefined;
  const action = {
    pause: '暂停该任务后所有企业都不再按此计划新增运行，已启动的任务继续执行。',
    unpause: '恢复所有企业的原定计划，不额外触发。',
    trigger: '立即为全平台单独触发一次，即使当前已暂停也会执行。',
    delete: '永久删除这条全平台定时计划，已启动的任务继续执行。',
  }[command.action];
  return { targetId: command.id, targetLabel: command.input.expected.workflowType,
    consequence: '定时任务“' + command.id + '”。' + action };
}
