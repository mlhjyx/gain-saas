import {
  BadRequestException,
  ConflictException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import {
  Client,
  Connection,
  NamespaceNotFoundError,
  ScheduleAlreadyRunning,
  ScheduleNotFoundError,
  type ScheduleHandle,
} from '@temporalio/client';
import type { ScheduleIdentity } from '../shared/admin-resources.js';
import { APP_CONFIG } from '../shared/config.module.js';
import type { AppConfig } from '../config/configuration.js';

/**
 * 运营端 Temporal 调度面(dev 集群 7233,无 TLS)。只做 schedule 列表/暂停恢复/触发/创建/删除
 * 和只读 workflow 查询;workflow 由引擎 worker 执行。平台集群 17233 有 JWT 边界,不在此模块。
 */
export const SCHEDULE_WORKFLOW_WHITELIST = [
  { type: 'rawRetentionSweepWorkflow', label: 'raw 保留期清理' },
] as const;

const RETIRED_WORKFLOW_TYPES = new Set([
  'externalIntentSweepWorkflow',
  'contactWeeklyReportWorkflow',
  'backlogSweepWorkflow',
  'domainResolutionWorkflow',
  'recallAuditWorkflow',
]);

const TASK_QUEUE = 'understanding';

/**
 * 运营台的 workflow 列表只看引擎获客/合规主链路;同 namespace 下还有 site-builder 等
 * 其他产品线的每分钟 sweep,不在此页展示(避免把真正的获客 run 挤出前 50 条)。
 */
const ACQUISITION_WORKFLOW_TYPES = new Set([
  'understandingWorkflow',
  'qualifyWorkflow',
  'discoveryWorkflow',
  'deletionWorkflow',
  'kbIngestWorkflow',
  'refurbishWorkflow',
  'backlogSweepWorkflow',
  'externalIntentSweepWorkflow',
  'sanctionsRefreshWorkflow',
  'rawRetentionSweepWorkflow',
  'assetObjectCleanupWorkflow',
  'personalArtifactCleanupWorkflow',
]);

function shouldReconnect(error: unknown): boolean {
  return !(error instanceof HttpException || error instanceof ScheduleNotFoundError
    || error instanceof ScheduleAlreadyRunning || error instanceof NamespaceNotFoundError);
}

type Description = Awaited<ReturnType<ScheduleHandle['describe']>>;

function identity(detail: Description): ScheduleIdentity | null {
  if (!detail.info?.createdAt || !detail.action?.workflowType || !detail.action.taskQueue) return null;
  return {
    workflowType: detail.action.workflowType,
    taskQueue: detail.action.taskQueue,
    createdAt: detail.info.createdAt.toISOString(),
    updatedAt: detail.info.lastUpdatedAt?.toISOString() ?? null,
    previousStarts: detail.info.numActionsTaken,
    paused: detail.state.paused,
  };
}

function verifySchedule(detail: Description, expected: ScheduleIdentity, checkStarts = false) {
  const now = identity(detail);
  if (!now || now.workflowType !== expected.workflowType || now.taskQueue !== expected.taskQueue ||
      now.createdAt !== expected.createdAt || now.updatedAt !== expected.updatedAt ||
      now.paused !== expected.paused || (checkStarts && now.previousStarts !== expected.previousStarts)) {
    throw new ConflictException({error: {code: 'RESOURCE_CHANGED', message: '计划已更新，请重新核对后操作'}});
  }
}

interface ScheduleRow {
  id: string;
  workflowType: string;
  taskQueue: string;
  paused: boolean;
  intervalMinutes: number | null;
  overlap: string | null;
  note: string | null;
  expected?: ScheduleIdentity | null;
  retired?: boolean;
  lastRun?: string | null;
  nextRunAt?: string | null;
  unavailable?: boolean;
}

@Injectable()
export class OpsTemporalService {
  private connection: Connection | null = null;
  private client: Client | null = null;

  constructor(@Inject(APP_CONFIG) private readonly config: AppConfig) {}

  private async getClient(): Promise<Client> {
    if (!this.client) {
      this.connection = await Connection.connect({ address: this.config.TEMPORAL_ADDRESS });
      this.client = new Client({ connection: this.connection, namespace: this.config.TEMPORAL_NAMESPACE });
    }
    return this.client;
  }

  private async reset(): Promise<void> {
    this.client = null;
    const connection = this.connection;
    this.connection = null;
    await connection?.close().catch(() => undefined);
  }

  private async withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.getClient());
    } catch (error) {
      if (!shouldReconnect(error)) throw error;
      await this.reset();
      try {
        return await fn(await this.getClient());
      } catch (retryError) {
        throw retryError instanceof Error ? retryError : (error as Error);
      }
    }
  }

  private handle(client: Client, id: string): ScheduleHandle {
    return client.schedule.getHandle(id);
  }

  async listSchedules(withConfirmation = false): Promise<ScheduleRow[]> {
    return this.withClient(async (client) => {
      const out: ScheduleRow[] = [];
      for await (const summary of client.schedule.list()) {
        const id = summary.scheduleId;
        try {
          const detail = await this.handle(client, id).describe();
          const every = detail.spec.intervals?.[0]?.every;
          out.push({
            id,
            workflowType: String(detail.action?.workflowType ?? ''),
            taskQueue: String(detail.action?.taskQueue ?? ''),
            paused: Boolean(detail.state.paused),
            note: detail.state.note ?? null,
            intervalMinutes: every ? Math.round(Number(every) / 60_000) : null,
            overlap: (detail.policies?.overlap as string) ?? null,
            ...(withConfirmation && {
              expected: identity(detail),
              retired: RETIRED_WORKFLOW_TYPES.has(String(detail.action?.workflowType ?? '').trim()),
              lastRun: detail.info?.recentActions?.at(-1)?.action?.workflow?.workflowId ?? null,
              nextRunAt: detail.info?.nextActionTimes?.[0]?.toISOString() ?? null,
            }),
          });
        } catch {
          if (withConfirmation) {
            out.push({id, workflowType: '', taskQueue: '', paused: false, note: null, intervalMinutes: null,
              overlap: null, expected: null, unavailable: true});
          }
        }
      }
      return out;
    });
  }

  // Reconnect while obtaining a client or reading a description. Once a write has
  // been issued, repeating the callback can either change the object twice or
  // make a successful change look like a rejection of the original request.
  private async submitOnce(write: () => Promise<unknown>, trigger = false): Promise<void> {
    try {
      await write();
    } catch (error) {
      if (error instanceof ScheduleAlreadyRunning) {
        throw new ConflictException({error:{code:'DUPLICATE', message:'定时任务编号已存在'}});
      }
      if (!shouldReconnect(error)) throw error;
      await this.reset();
      throw new ServiceUnavailableException({
        error: trigger
          ? {code:'SCHEDULE_TRIGGER_UNCONFIRMED', message:'无法确认是否已触发调度，请先查看执行记录，再决定是否重新触发。'}
          : {code:'SCHEDULE_CHANGE_UNCONFIRMED', message:'无法确认计划变更结果，请先核对计划与操作记录。'},
      });
    }
  }

  async pause(id: string, note?: string, expected?: ScheduleIdentity): Promise<void> {
    await this.withSchedule(id, async handle => {
      if (expected) verifySchedule(await handle.describe(), expected);
      if (expected?.paused) throw new ConflictException({error:{code:'RESOURCE_CHANGED'}});
      await this.submitOnce(() => handle.pause(note));
    });
  }
  async unpause(id: string, expected?: ScheduleIdentity): Promise<void> {
    await this.runScheduleAction(id, 'unpause', expected);
  }
  async trigger(id: string, expected?: ScheduleIdentity): Promise<void> {
    await this.runScheduleAction(id, 'trigger', expected);
  }
  async remove(id: string, expected?: ScheduleIdentity): Promise<void> {
    await this.withSchedule(id, async handle => {
      if (expected) verifySchedule(await handle.describe(), expected);
      await this.submitOnce(() => handle.delete());
    });
  }

  private async withSchedule(id: string, fn: (handle: ScheduleHandle) => Promise<void>): Promise<void> {
    try {
      await this.withClient((client) => fn(this.handle(client, id)));
    } catch (error) {
      if (error instanceof HttpException) throw error;
      if (error instanceof ScheduleNotFoundError) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: `Temporal 调度 ${id} 不存在` } });
      }
      throw new ServiceUnavailableException({
        error: { code: 'TEMPORAL_UNAVAILABLE', message: `操作 Temporal 调度 ${id} 失败` },
      });
    }
  }

  private async runScheduleAction(id: string, action: 'unpause' | 'trigger', expected?: ScheduleIdentity): Promise<void> {
    await this.withSchedule(id, async (handle) => {
      const detail = await handle.describe();
      const workflowType = detail?.action?.workflowType;
      if (typeof workflowType !== 'string' || !workflowType.trim()) {
        throw new ConflictException({
          error: { code: 'SCHEDULE_WORKFLOW_TYPE_UNAVAILABLE', message: `Temporal 调度 ${id} 缺少有效的工作流类型` },
        });
      }
      if (RETIRED_WORKFLOW_TYPES.has(workflowType.trim())) {
        throw new ConflictException({
          error: { code: 'SCHEDULE_WORKFLOW_RETIRED', message: `工作流 ${workflowType} 已退役，无法恢复或触发调度` },
        });
      }
      if (expected) verifySchedule(detail, expected, action === 'trigger');
      if (action === 'unpause') {
        if (expected && !expected.paused) throw new ConflictException({error:{code:'RESOURCE_CHANGED'}});
        await this.submitOnce(() => handle.unpause());
      } else {
        await this.submitOnce(() => handle.trigger(), true);
      }
    });
  }

  async create(input: { scheduleId: string; workflowType: string; intervalMinutes: number; note?: string }): Promise<void> {
    if (!SCHEDULE_WORKFLOW_WHITELIST.some((item) => item.type === input.workflowType)) {
      throw new BadRequestException({
        error: { code: 'VALIDATION', message: 'workflowType 不在调度创建白名单' },
      });
    }
    try {
      await this.withClient(client => this.submitOnce(() => client.schedule.create({
        scheduleId: input.scheduleId,
        spec: { intervals: [{ every: input.intervalMinutes * 60_000 }] },
        policies: { overlap: 'SKIP' },
        action: { type: 'startWorkflow', workflowType: input.workflowType, taskQueue: TASK_QUEUE, args: [] },
        state: { note: input.note ?? 'created by GainOS ops console' },
      })));
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new ServiceUnavailableException({error:{code:'TEMPORAL_UNAVAILABLE', message:'无法连接调度服务'}});
    }
  }

  async listWorkflows(status?: string, limit = 50): Promise<
    Array<{ workflowId: string; runId: string; workflowType: string; status: string; startTime: string | null; closeTime: string | null; executionTime: string | null }>
  > {
    return this.withClient(async (client) => {
      const query = status === 'Running'
        ? "ExecutionStatus = 'Running'"
        : status
          ? `ExecutionStatus = '${status}'`
          : "ExecutionStatus != 'Running'";
      const statusName = (value: unknown): string => {
        if (typeof value === 'string') return value;
        if (value && typeof value === 'object' && typeof (value as { name?: unknown }).name === 'string') {
          return (value as { name: string }).name;
        }
        return value === undefined || value === null ? '—' : String(value);
      };
      const out: Array<{ workflowId: string; runId: string; workflowType: string; status: string; startTime: string | null; closeTime: string | null; executionTime: string | null }> = [];
      for await (const workflow of client.workflow.list({ query })) {
        const workflowType = String(workflow.type ?? '');
        if (!ACQUISITION_WORKFLOW_TYPES.has(workflowType)) continue;
        out.push({
          workflowId: workflow.workflowId,
          runId: workflow.runId,
          workflowType,
          status: statusName(workflow.status),
          startTime: workflow.startTime ? new Date(workflow.startTime).toISOString() : null,
          closeTime: workflow.closeTime ? new Date(workflow.closeTime).toISOString() : null,
          executionTime: workflow.executionTime ? new Date(workflow.executionTime).toISOString() : null,
        });
        if (out.length >= limit) break;
      }
      return out;
    });
  }

  async health(): Promise<boolean> {
    try {
      await this.withClient((client) => client.connection.workflowService.getSystemInfo({}));
      return true;
    } catch {
      return false;
    }
  }
}
