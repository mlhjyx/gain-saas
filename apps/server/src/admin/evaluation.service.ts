import {
  BadGatewayException,
  BadRequestException,
  Injectable,
} from '@nestjs/common';
import { z } from 'zod';
import { OPS_ENGINE_WORKSPACE } from '../service/engine-token.signer.js';
import {
  projectCoverageHistoryItem,
  projectCoverageReport,
  projectEvaluationReport,
  projectEvaluationRunOption,
  projectEvaluationSetSummary,
  projectEvaluationSetView,
  type CoverageHistoryItemDto,
  type CoverageReportDto,
  type EvaluationReportDto,
  type EvaluationRunOptionDto,
  type EvaluationSetSummaryDto,
  type EvaluationSetViewDto,
} from '../shared/evaluation.dto.js';
import { AdminAccessService, type AdminActor } from './access.service.js';
import { AdminBridgeClient } from './admin-bridge.client.js';
import { AdminDatabase } from './admin-database.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const BRIDGE_EVAL_READ_TIMEOUT_MS = 20_000;
const BRIDGE_EVAL_WRITE_TIMEOUT_MS = 35_000;

const createSetSchema = z.object({
  name: z.string().trim().min(1, '评估集名称不能为空').max(200),
  version: z.coerce.number().int().min(1).max(1000).optional(),
  icpId: z.string().regex(UUID_RE, 'icpId 必须是 UUID').nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
}).strict();

const labelEntrySchema = z.object({
  canonicalCompanyId: z.string().regex(UUID_RE, 'canonicalCompanyId 必须是 UUID').nullable().optional(),
  domain: z.string().trim().max(253).nullable().optional(),
  name: z.string().trim().max(400).nullable().optional(),
  country: z.string().trim().max(64).nullable().optional(),
  label: z.enum(['POSITIVE', 'NEGATIVE']),
  note: z.string().trim().max(2000).nullable().optional(),
}).strict().refine(
  (entry) => Boolean(entry.canonicalCompanyId || entry.domain || entry.name),
  { message: 'canonicalCompanyId / domain / name 至少填写一项' },
);

const addLabelsSchema = z.object({
  labels: z.array(labelEntrySchema).min(1, '至少提交 1 条标注').max(500, '单次最多 500 条标注'),
}).strict();

const coverageSchema = z.object({
  sourceA: z.string().trim().regex(PROVIDER_KEY_RE, 'sourceA 必须是合法数据源键'),
  sourceB: z.string().trim().regex(PROVIDER_KEY_RE, 'sourceB 必须是合法数据源键'),
  region: z.string().trim().min(1, 'region 必填').max(80),
  category: z.string().trim().min(1, 'category 必填').max(200),
}).strict().refine((v) => v.sourceA !== v.sourceB, {
  message: 'sourceA 与 sourceB 不能相同',
});

@Injectable()
export class AdminEvaluationService {
  constructor(
    private readonly db: AdminDatabase,
    private readonly access: AdminAccessService,
    private readonly bridge: AdminBridgeClient,
  ) {}

  private async authorizeWorkspace(
    actor: AdminActor,
    workspaceIdRaw: string,
    query: Record<string, unknown>,
    body?: unknown,
  ): Promise<string> {
    const trimmed = typeof workspaceIdRaw === 'string' ? workspaceIdRaw.trim().toLowerCase() : '';
    const invalidWorkspace = !UUID_RE.test(trimmed) || trimmed === OPS_ENGINE_WORKSPACE;
    const hasQueryOverride = Object.prototype.hasOwnProperty.call(query, 'workspaceId');
    const hasBodyOverride =
      Boolean(body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'workspaceId'));

    if (invalidWorkspace) {
      await this.db.$transaction((tx) => this.access.session(tx, actor));
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'workspaceId 必须是有效的非哨兵 UUID' });
    }

    // Enforce live session + workspace diagnose BEFORE rejecting query/body overrides so unauthorized
    // actors (finance, cross-workspace, platform-only) always get 403/401 with zero leaks.
    await this.db.$transaction((tx) => this.access.require(tx, actor, trimmed, 'diagnose'));

    if (hasQueryOverride || hasBodyOverride) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'workspaceId 只能来自路径参数' });
    }
    return trimmed;
  }

  private assertUuid(raw: string, field: string): string {
    const trimmed = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!UUID_RE.test(trimmed)) {
      throw new BadRequestException({ code: 'VALIDATION_FAILED', message: `${field} 必须是合法 UUID` });
    }
    return trimmed;
  }

  private extractMetaRequestId(upstream: { meta?: unknown }): string | undefined {
    const meta = upstream.meta;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return undefined;
    const reqId = (meta as { requestId?: unknown }).requestId;
    return typeof reqId === 'string' && reqId.trim().length > 0 ? reqId.trim() : undefined;
  }

  async listSets(
    actor: AdminActor,
    workspaceIdRaw: string,
    query: Record<string, unknown>,
    rawBody?: unknown,
  ): Promise<{
    workspaceId: string;
    sets: EvaluationSetSummaryDto[];
    coverageHistory: CoverageHistoryItemDto[];
  }> {
    const workspaceId = await this.authorizeWorkspace(actor, workspaceIdRaw, query, rawBody);
    const upstream = await this.bridge.request<{
      workspaceId?: unknown;
      sets?: unknown;
      coverageHistory?: unknown;
    }>({
      actorId: actor.opsUserId,
      action: 'evaluation.sets.list',
      method: 'GET',
      path: `/api/internal/admin-bridge/support/${workspaceId}/evaluation/sets`,
      timeoutMs: BRIDGE_EVAL_READ_TIMEOUT_MS,
    });
    if (
      typeof upstream.workspaceId !== 'string' ||
      upstream.workspaceId.toLowerCase() !== workspaceId ||
      !Array.isArray(upstream.sets) ||
      !Array.isArray(upstream.coverageHistory)
    ) {
      throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    }
    return {
      workspaceId,
      sets: upstream.sets.map(projectEvaluationSetSummary),
      coverageHistory: upstream.coverageHistory.map(projectCoverageHistoryItem),
    };
  }

  async listRuns(
    actor: AdminActor,
    workspaceIdRaw: string,
    query: Record<string, unknown>,
    rawBody?: unknown,
  ): Promise<{ workspaceId: string; runs: EvaluationRunOptionDto[] }> {
    const workspaceId = await this.authorizeWorkspace(actor, workspaceIdRaw, query, rawBody);
    const upstream = await this.bridge.request<{ workspaceId?: unknown; runs?: unknown }>({
      actorId: actor.opsUserId,
      action: 'evaluation.runs.list',
      method: 'GET',
      path: `/api/internal/admin-bridge/support/${workspaceId}/evaluation/runs`,
      timeoutMs: BRIDGE_EVAL_READ_TIMEOUT_MS,
    });
    if (
      typeof upstream.workspaceId !== 'string' ||
      upstream.workspaceId.toLowerCase() !== workspaceId ||
      !Array.isArray(upstream.runs)
    ) {
      throw new BadGatewayException({ code: 'ADMIN_BRIDGE_INVALID_RESPONSE' });
    }
    return {
      workspaceId,
      runs: upstream.runs.map(projectEvaluationRunOption),
    };
  }

  async createSet(
    actor: AdminActor,
    workspaceIdRaw: string,
    query: Record<string, unknown>,
    rawBody: unknown,
  ): Promise<{ data: EvaluationSetViewDto }> {
    const workspaceId = await this.authorizeWorkspace(actor, workspaceIdRaw, query, rawBody);
    const parsed = createSetSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      });
    }
    const body: Record<string, unknown> = {
      name: parsed.data.name,
      ...(parsed.data.version !== undefined ? { version: parsed.data.version } : {}),
      ...(parsed.data.icpId !== undefined ? { icpId: parsed.data.icpId?.toLowerCase() ?? null } : {}),
      ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
    };
    const upstream = await this.bridge.request<{ data?: unknown; meta?: unknown }>({
      actorId: actor.opsUserId,
      action: 'evaluation.set.create',
      method: 'POST',
      path: `/api/internal/admin-bridge/support/${workspaceId}/evaluation/sets`,
      body,
      timeoutMs: BRIDGE_EVAL_WRITE_TIMEOUT_MS,
    });
    return {
      data: projectEvaluationSetView(
        upstream.data,
        {
          name: parsed.data.name,
          version: parsed.data.version ?? 1,
          icpId: parsed.data.icpId?.toLowerCase() ?? null,
        },
        this.extractMetaRequestId(upstream),
      ),
    };
  }

  async addLabels(
    actor: AdminActor,
    workspaceIdRaw: string,
    setIdRaw: string,
    query: Record<string, unknown>,
    rawBody: unknown,
  ): Promise<{ data: { setId: string; upserted: number } }> {
    const workspaceId = await this.authorizeWorkspace(actor, workspaceIdRaw, query, rawBody);
    const setId = this.assertUuid(setIdRaw, 'setId');
    const parsed = addLabelsSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      });
    }
    const upstream = await this.bridge.request<{ data?: { setId?: unknown; upserted?: unknown }; meta?: unknown }>({
      actorId: actor.opsUserId,
      action: 'evaluation.labels.upsert',
      method: 'POST',
      path: `/api/internal/admin-bridge/support/${workspaceId}/evaluation/sets/${setId}/labels`,
      body: { labels: parsed.data.labels },
      timeoutMs: BRIDGE_EVAL_WRITE_TIMEOUT_MS,
    });
    const data = upstream.data;
    const requestId = this.extractMetaRequestId(upstream);
    if (
      !data ||
      typeof data !== 'object' ||
      Array.isArray(data) ||
      !Object.prototype.hasOwnProperty.call(data, 'setId') ||
      !Object.prototype.hasOwnProperty.call(data, 'upserted') ||
      typeof data.setId !== 'string' ||
      data.setId.toLowerCase() !== setId ||
      typeof data.upserted !== 'number' ||
      !Number.isInteger(data.upserted) ||
      data.upserted !== parsed.data.labels.length
    ) {
      throw new BadGatewayException({
        code: 'ADMIN_BRIDGE_INVALID_RESPONSE',
        ...(requestId ? { requestId } : {}),
      });
    }
    return { data: { setId, upserted: data.upserted } };
  }

  async report(
    actor: AdminActor,
    workspaceIdRaw: string,
    setIdRaw: string,
    query: Record<string, unknown>,
    rawBody?: unknown,
  ): Promise<{ data: EvaluationReportDto }> {
    const workspaceId = await this.authorizeWorkspace(actor, workspaceIdRaw, query, rawBody);
    const setId = this.assertUuid(setIdRaw, 'setId');
    const runId = this.assertUuid(typeof query.runId === 'string' ? query.runId : '', 'runId');
    const params = new URLSearchParams({ runId });
    let expectedProviderKey: string | null = null;
    if (Object.prototype.hasOwnProperty.call(query, 'providerKey')) {
      if (typeof query.providerKey !== 'string') {
        throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'providerKey 必须是字符串' });
      }
      const pk = query.providerKey.trim();
      if (pk) {
        if (!PROVIDER_KEY_RE.test(pk)) {
          throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'providerKey 格式非法' });
        }
        expectedProviderKey = pk;
        params.set('providerKey', pk);
      }
    }
    let expectedK = 10;
    if (Object.prototype.hasOwnProperty.call(query, 'k') && query.k !== '') {
      if (typeof query.k !== 'string') {
        throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'k 必须是 1..50 的整数' });
      }
      const parsedK = Number(query.k);
      if (!Number.isInteger(parsedK) || parsedK < 1 || parsedK > 50) {
        throw new BadRequestException({ code: 'VALIDATION_FAILED', message: 'k 必须是 1..50 的整数' });
      }
      expectedK = parsedK;
      params.set('k', String(parsedK));
    }
    const upstream = await this.bridge.request<{ data?: unknown; meta?: unknown }>({
      actorId: actor.opsUserId,
      action: 'evaluation.report.read',
      method: 'GET',
      path: `/api/internal/admin-bridge/support/${workspaceId}/evaluation/sets/${setId}/report?${params.toString()}`,
      timeoutMs: BRIDGE_EVAL_WRITE_TIMEOUT_MS,
    });
    return {
      data: projectEvaluationReport(
        upstream.data,
        setId,
        runId,
        {
          k: expectedK,
          providerKey: expectedProviderKey,
        },
        this.extractMetaRequestId(upstream),
      ),
    };
  }

  async computeCoverage(
    actor: AdminActor,
    workspaceIdRaw: string,
    query: Record<string, unknown>,
    rawBody: unknown,
  ): Promise<{ data: CoverageReportDto }> {
    const workspaceId = await this.authorizeWorkspace(actor, workspaceIdRaw, query, rawBody);
    const parsed = coverageSchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw new BadRequestException({
        code: 'VALIDATION_FAILED',
        message: parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '),
      });
    }
    const upstream = await this.bridge.request<{ data?: unknown; meta?: unknown }>({
      actorId: actor.opsUserId,
      action: 'evaluation.coverage.compute',
      method: 'POST',
      path: `/api/internal/admin-bridge/support/${workspaceId}/evaluation/coverage`,
      body: parsed.data,
      timeoutMs: BRIDGE_EVAL_WRITE_TIMEOUT_MS,
    });
    return {
      data: projectCoverageReport(
        upstream.data,
        {
          sourceA: parsed.data.sourceA,
          sourceB: parsed.data.sourceB,
          region: parsed.data.region,
          category: parsed.data.category,
        },
        this.extractMetaRequestId(upstream),
      ),
    };
  }
}
