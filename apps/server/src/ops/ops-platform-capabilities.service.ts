import {
  BadRequestException,
  HttpException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { z } from 'zod';
import { AuditService } from '../shared/audit.service.js';
import { PrismaService } from '../shared/prisma.service.js';
import { OpsDatabase } from './ops-database.service.js';
import { OpsEngineClient, type OpsEngineResult } from './ops-engine.client.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const AGENT_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const PROVIDER_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

const patchAgentStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'DISABLED']),
  reason: z.string().trim().max(500).optional(),
});

const createEvaluationSetSchema = z.object({
  workspaceId: z.string().regex(UUID_RE, 'workspaceId 必须是 UUID'),
  name: z.string().trim().min(1, '评估集名称不能为空').max(200),
  version: z.coerce.number().int().min(1).max(1000).optional(),
  icpId: z.string().regex(UUID_RE, 'icpId 必须是 UUID').nullable().optional(),
  description: z.string().trim().max(4000).nullable().optional(),
});

const evaluationLabelSchema = z
  .object({
    canonicalCompanyId: z.string().regex(UUID_RE, 'canonicalCompanyId 必须是 UUID').nullable().optional(),
    domain: z.string().trim().max(253).nullable().optional(),
    name: z.string().trim().max(400).nullable().optional(),
    country: z.string().trim().max(64).nullable().optional(),
    label: z.enum(['POSITIVE', 'NEGATIVE']),
    note: z.string().trim().max(2000).nullable().optional(),
  })
  .refine(
    (entry) => Boolean(entry.canonicalCompanyId || entry.domain || entry.name),
    { message: 'canonicalCompanyId / domain / name 至少填写一项' },
  );

const addEvaluationLabelsSchema = z.object({
  workspaceId: z.string().regex(UUID_RE, 'workspaceId 必须是 UUID'),
  labels: z.array(evaluationLabelSchema).min(1, '至少提交 1 条标注').max(500, '单次最多 500 条标注'),
});

function validationError(error: z.ZodError): BadRequestException {
  return new BadRequestException({
    error: {
      code: 'VALIDATION',
      message: error.issues
        .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
        .join('; '),
    },
  });
}

function engineError(result: OpsEngineResult): HttpException {
  const err = (result.body as { error?: { code?: string; message?: string }; message?: string } | null);
  return new HttpException(
    {
      error: {
        code: err?.error?.code ?? 'ENGINE_ERROR',
        message: err?.error?.message ?? err?.message ?? `engine responded ${result.status}`,
      },
    },
    result.status >= 400 ? result.status : 502,
  );
}

function engineData(result: OpsEngineResult): unknown {
  const body = result.body as { data?: unknown } | null;
  return body && typeof body === 'object' && 'data' in body ? body.data : body;
}

const SECRET_FIELD_RE = /(api[_-]?key|secret|password|passwd|private[_-]?key|access[_-]?token|refresh[_-]?token|authorization|credential)/i;

/** 纵深防御：递归剥离任何疑似密钥/凭据键，防止下游字段漂移导致密钥泄露到运营台响应或审计。 */
function stripSensitiveKeys(value: unknown, depth = 0): unknown {
  if (depth > 10 || value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => stripSensitiveKeys(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_FIELD_RE.test(k)) continue;
    out[k] = stripSensitiveKeys(v, depth + 1);
  }
  return out;
}

/**
 * Wave 3 运营台剩余断联能力代理服务：
 * - 平台 Agent 注册表与 Kill Switch（GET /api/v1/ops-agents, PATCH /api/v1/ops-agents/:agentKey/status）
 * - 质量评估与双源覆盖估计（POST /api/v1/evaluation/sets, POST /sets/:id/labels, GET /sets/:id/report, GET /coverage）
 */
@Injectable()
export class OpsPlatformCapabilitiesService {
  constructor(
    private readonly engine: OpsEngineClient,
    private readonly audit: AuditService,
    private readonly prisma: PrismaService,
    @Optional() private readonly database?: OpsDatabase,
  ) {}

  private assertUuid(value: string | undefined, field: string): string {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!UUID_RE.test(trimmed)) {
      throw new BadRequestException({
        error: { code: 'VALIDATION', message: `${field} 必须是合法 UUID` },
      });
    }
    return trimmed;
  }

  private async assertWorkspaceExists(workspaceId: string): Promise<string> {
    const valid = this.assertUuid(workspaceId, 'workspaceId');
    const ws = await this.prisma.workspace.findUnique({
      where: { id: valid },
      select: { id: true },
    });
    if (!ws) {
      throw new NotFoundException({
        error: { code: 'WORKSPACE_NOT_FOUND', message: '指定的工作空间不存在' },
      });
    }
    return ws.id;
  }

  /** GET /api/v1/ops/provider-health（受 OpsGuard + saas-ops 保护，零密钥透出） */
  async getProviderHealth(actorId: string, workspaceIdRaw?: string): Promise<unknown> {
    const cleanWs = typeof workspaceIdRaw === 'string' ? workspaceIdRaw.trim() : '';
    const workspaceId = cleanWs ? await this.assertWorkspaceExists(cleanWs) : undefined;
    const path = workspaceId
      ? `/ops/provider-health?workspaceId=${encodeURIComponent(workspaceId)}`
      : '/ops/provider-health';
    const result = await this.engine.call(actorId, 'GET', path, { timeoutMs: 15_000 });
    if (result.status >= 300) throw engineError(result);
    return stripSensitiveKeys(engineData(result));
  }

  /** POST /api/v1/ops/provider-health/refresh（立即触发有界外部供应商巡检并写 ops 审计） */
  async refreshProviderHealth(actorId: string, workspaceIdRaw?: string): Promise<unknown> {
    const cleanWs = typeof workspaceIdRaw === 'string' ? workspaceIdRaw.trim() : '';
    const workspaceId = cleanWs ? await this.assertWorkspaceExists(cleanWs) : undefined;
    const path = workspaceId
      ? `/ops/provider-health/refresh?workspaceId=${encodeURIComponent(workspaceId)}`
      : '/ops/provider-health/refresh';
    const result = await this.engine.call(actorId, 'POST', path, {
      body: {},
      timeoutMs: 25_000,
    });
    const sanitized = result.status < 300 ? stripSensitiveKeys(engineData(result)) : null;
    const summary =
      sanitized && typeof sanitized === 'object' && 'summary' in sanitized
        ? (sanitized as { summary?: Record<string, unknown> }).summary
        : null;
    await this.audit.record({
      realm: 'ops',
      actorId,
      ...(workspaceId ? { workspaceId } : {}),
      action: 'ops.provider_health.refresh',
      target: workspaceId ?? 'platform',
      detail: {
        engineStatus: result.status,
        overallSeverity: summary?.overallSeverity ?? null,
        greenCount: summary?.greenCount ?? null,
        warnCount: summary?.warnCount ?? null,
        redCount: summary?.redCount ?? null,
      },
    });
    if (result.status >= 300) throw engineError(result);
    return sanitized;
  }

  /** GET /api/v1/ops-agents */
  async listOpsAgents(actorId: string): Promise<unknown> {
    const result = await this.engine.call(actorId, 'GET', '/ops-agents');
    if (result.status >= 300) throw engineError(result);
    return engineData(result);
  }

  /** PATCH /api/v1/ops-agents/:agentKey/status */
  async setOpsAgentStatus(actorId: string, agentKey: string, body: unknown): Promise<unknown> {
    const cleanKey = typeof agentKey === 'string' ? agentKey.trim() : '';
    if (!AGENT_KEY_RE.test(cleanKey)) {
      throw new BadRequestException({
        error: { code: 'VALIDATION', message: 'agentKey 格式非法' },
      });
    }
    const parsed = patchAgentStatusSchema.safeParse(body ?? {});
    if (!parsed.success) throw validationError(parsed.error);

    const result = await this.engine.call(
      actorId,
      'PATCH',
      `/ops-agents/${encodeURIComponent(cleanKey)}/status`,
      { body: parsed.data },
    );
    const engineCode =
      (result.body as { error?: { code?: string } } | null)?.error?.code ?? null;
    await this.audit.record({
      realm: 'ops',
      actorId,
      action: 'ops_agent.status',
      target: cleanKey,
      detail: {
        status: parsed.data.status,
        reason: parsed.data.reason ?? null,
        engineStatus: result.status,
        engineCode,
      },
    });
    if (result.status >= 300) throw engineError(result);
    return engineData(result);
  }

  /** 列出工作空间已登记评估集与历史双源覆盖估计（直接经 OpsDatabase RLS 只读查询，未配时安全降级）。 */
  async listEvaluationSets(workspaceIdRaw: string): Promise<{
    sets: Array<{
      id: string;
      name: string;
      version: number;
      icpId: string | null;
      description: string | null;
      createdBy: string | null;
      createdAt: string;
      labelCount: number;
      positiveCount: number;
      negativeCount: number;
    }>;
    coverageHistory: Array<{
      id: string;
      region: string;
      category: string;
      sourceA: string;
      sourceB: string;
      countA: number;
      countB: number;
      overlap: number;
      estimate: number | null;
      ciLow: number | null;
      ciHigh: number | null;
      estimator: string;
      computedAt: string;
    }>;
    dbAvailable: boolean;
  }> {
    const workspaceId = await this.assertWorkspaceExists(workspaceIdRaw);
    if (!this.database) {
      return { sets: [], coverageHistory: [], dbAvailable: false };
    }
    let db;
    try {
      db = this.database.db;
    } catch {
      return { sets: [], coverageHistory: [], dbAvailable: false };
    }

    try {
      const { sets, coverageHistory } = await db.withWorkspace(workspaceId, async (client) => {
        const setsRes = await client.query<{
          id: string;
          name: string;
          version: number;
          icp_id: string | null;
          description: string | null;
          created_by: string | null;
          created_at: Date | string;
          label_count: number;
          positive_count: number;
          negative_count: number;
        }>(
          `SELECT s.id::text AS id,
                  s.name,
                  s.version,
                  s.icp_id::text AS icp_id,
                  s.description,
                  s.created_by,
                  s.created_at,
                  COUNT(l.id)::int AS label_count,
                  COUNT(l.id) FILTER (WHERE l.label = 'POSITIVE')::int AS positive_count,
                  COUNT(l.id) FILTER (WHERE l.label = 'NEGATIVE')::int AS negative_count
           FROM evaluation_set s
           LEFT JOIN evaluation_label l ON l.set_id = s.id AND l.workspace_id = s.workspace_id
           WHERE s.workspace_id = $1::uuid
           GROUP BY s.id
           ORDER BY s.created_at DESC
           LIMIT 100`,
          [workspaceId],
        );

        const covRes = await client.query<{
          id: string;
          region: string;
          category: string;
          source_a: string;
          source_b: string;
          count_a: number;
          count_b: number;
          overlap_count: number;
          estimate: string | number | null;
          ci_low: string | number | null;
          ci_high: string | number | null;
          estimator: string;
          computed_at: Date | string;
        }>(
          `SELECT id::text AS id,
                  region,
                  category,
                  source_a,
                  source_b,
                  count_a,
                  count_b,
                  overlap_count,
                  estimate,
                  ci_low,
                  ci_high,
                  estimator,
                  computed_at
           FROM coverage_estimate
           WHERE workspace_id = $1::uuid
           ORDER BY computed_at DESC
           LIMIT 30`,
          [workspaceId],
        );

        return {
          sets: setsRes.rows.map((r) => ({
            id: r.id,
            name: r.name,
            version: Number(r.version),
            icpId: r.icp_id,
            description: r.description,
            createdBy: r.created_by,
            createdAt: new Date(r.created_at).toISOString(),
            labelCount: Number(r.label_count ?? 0),
            positiveCount: Number(r.positive_count ?? 0),
            negativeCount: Number(r.negative_count ?? 0),
          })),
          coverageHistory: covRes.rows.map((r) => ({
            id: r.id,
            region: r.region,
            category: r.category,
            sourceA: r.source_a,
            sourceB: r.source_b,
            countA: Number(r.count_a ?? 0),
            countB: Number(r.count_b ?? 0),
            overlap: Number(r.overlap_count ?? 0),
            estimate: r.estimate === null ? null : Number(r.estimate),
            ciLow: r.ci_low === null ? null : Number(r.ci_low),
            ciHigh: r.ci_high === null ? null : Number(r.ci_high),
            estimator: r.estimator,
            computedAt: new Date(r.computed_at).toISOString(),
          })),
        };
      });
      return { sets, coverageHistory, dbAvailable: true };
    } catch {
      return { sets: [], coverageHistory: [], dbAvailable: false };
    }
  }

  /** POST /api/v1/evaluation/sets */
  async createEvaluationSet(actorId: string, body: unknown): Promise<unknown> {
    const parsed = createEvaluationSetSchema.safeParse(body ?? {});
    if (!parsed.success) throw validationError(parsed.error);
    const workspaceId = await this.assertWorkspaceExists(parsed.data.workspaceId);

    const payload = {
      name: parsed.data.name,
      ...(parsed.data.version !== undefined ? { version: parsed.data.version } : {}),
      ...(parsed.data.icpId !== undefined ? { icpId: parsed.data.icpId } : {}),
      ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
      createdBy: `ops:${actorId}`,
    };

    const result = await this.engine.callForWorkspace(
      actorId,
      workspaceId,
      'POST',
      '/evaluation/sets',
      { body: payload },
    );
    const created = engineData(result) as { id?: string } | null;
    await this.audit.record({
      realm: 'ops',
      actorId,
      workspaceId,
      action: 'evaluation.set.create',
      target: created?.id ?? parsed.data.name,
      detail: {
        name: parsed.data.name,
        version: parsed.data.version ?? 1,
        engineStatus: result.status,
      },
    });
    if (result.status >= 300) throw engineError(result);
    return engineData(result);
  }

  /** POST /api/v1/evaluation/sets/:id/labels */
  async addEvaluationLabels(actorId: string, setIdRaw: string, body: unknown): Promise<unknown> {
    const setId = this.assertUuid(setIdRaw, 'setId');
    const parsed = addEvaluationLabelsSchema.safeParse(body ?? {});
    if (!parsed.success) throw validationError(parsed.error);
    const workspaceId = await this.assertWorkspaceExists(parsed.data.workspaceId);

    const labels = parsed.data.labels.map((item) => ({
      ...item,
      labeledBy: `ops:${actorId}`,
    }));

    const result = await this.engine.callForWorkspace(
      actorId,
      workspaceId,
      'POST',
      `/evaluation/sets/${setId}/labels`,
      { body: { labels } },
    );
    await this.audit.record({
      realm: 'ops',
      actorId,
      workspaceId,
      action: 'evaluation.labels.upsert',
      target: setId,
      detail: {
        count: labels.length,
        engineStatus: result.status,
      },
    });
    if (result.status >= 300) throw engineError(result);
    return engineData(result);
  }

  /** GET /api/v1/evaluation/sets/:id/report */
  async evaluationReport(
    actorId: string,
    setIdRaw: string,
    query: { workspaceId?: string; runId?: string; providerKey?: string; k?: string },
  ): Promise<unknown> {
    const setId = this.assertUuid(setIdRaw, 'setId');
    const workspaceId = await this.assertWorkspaceExists(query.workspaceId ?? '');
    const runId = this.assertUuid(query.runId, 'runId');

    const params = new URLSearchParams({ runId });
    if (typeof query.providerKey === 'string' && query.providerKey.trim()) {
      const pk = query.providerKey.trim();
      if (!PROVIDER_KEY_RE.test(pk)) {
        throw new BadRequestException({
          error: { code: 'VALIDATION', message: 'providerKey 格式非法' },
        });
      }
      params.set('providerKey', pk);
    }
    if (query.k !== undefined && query.k !== '') {
      const parsedK = Number(query.k);
      if (!Number.isInteger(parsedK) || parsedK < 1 || parsedK > 50) {
        throw new BadRequestException({
          error: { code: 'VALIDATION', message: 'k 必须是 1..50 的整数' },
        });
      }
      params.set('k', String(parsedK));
    }

    const result = await this.engine.callForWorkspace(
      actorId,
      workspaceId,
      'GET',
      `/evaluation/sets/${setId}/report?${params.toString()}`,
    );
    if (result.status >= 300) throw engineError(result);
    return engineData(result);
  }

  /** GET /api/v1/evaluation/coverage */
  async evaluationCoverage(
    actorId: string,
    query: {
      workspaceId?: string;
      sourceA?: string;
      sourceB?: string;
      region?: string;
      category?: string;
    },
  ): Promise<unknown> {
    const workspaceId = await this.assertWorkspaceExists(query.workspaceId ?? '');
    const sourceA = typeof query.sourceA === 'string' ? query.sourceA.trim() : '';
    const sourceB = typeof query.sourceB === 'string' ? query.sourceB.trim() : '';
    const region = typeof query.region === 'string' ? query.region.trim() : '';
    const category = typeof query.category === 'string' ? query.category.trim() : '';

    if (!PROVIDER_KEY_RE.test(sourceA) || !PROVIDER_KEY_RE.test(sourceB)) {
      throw new BadRequestException({
        error: { code: 'VALIDATION', message: 'sourceA 与 sourceB 必须是合法数据源键' },
      });
    }
    if (sourceA === sourceB) {
      throw new BadRequestException({
        error: { code: 'VALIDATION', message: 'sourceA 与 sourceB 不能相同' },
      });
    }
    if (!region || region.length > 80 || !category || category.length > 200) {
      throw new BadRequestException({
        error: { code: 'VALIDATION', message: 'region（1..80）与 category（1..200）必填' },
      });
    }

    const params = new URLSearchParams({ sourceA, sourceB, region, category });
    const result = await this.engine.callForWorkspace(
      actorId,
      workspaceId,
      'GET',
      `/evaluation/coverage?${params.toString()}`,
    );
    if (result.status >= 300) throw engineError(result);
    return engineData(result);
  }
}
