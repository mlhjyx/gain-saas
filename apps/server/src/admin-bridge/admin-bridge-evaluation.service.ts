import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  GatewayTimeoutException,
  HttpException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { z } from 'zod';
import { OpsDatabase } from '../ops/ops-database.service.js';
import {
  OpsEngineClient,
  OpsEngineInvalidResponseError,
  OpsEngineTimeoutError,
  OpsEngineUnavailableError,
  type OpsEngineResult,
} from '../ops/ops-engine.client.js';
import { OpsPlatformCapabilitiesService } from '../ops/ops-platform-capabilities.service.js';
import { OPS_ENGINE_WORKSPACE } from '../service/engine-token.signer.js';
import type { VerifiedBridgeClaims } from '../shared/admin-bridge-protocol.js';
import {
  projectCoverageHistoryItem,
  projectCoverageReport,
  projectEvaluationReport,
  projectEvaluationSetSummary,
  projectEvaluationSetView,
  type CoverageHistoryItemDto,
  type CoverageReportDto,
  type EvaluationReportDto,
  type EvaluationRunOptionDto,
  type EvaluationSetSummaryDto,
  type EvaluationSetViewDto,
} from '../shared/evaluation.dto.js';
import { PrismaService } from '../shared/prisma.service.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const PROVIDER_KEY_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const ENGINE_EVAL_TIMEOUT_MS = 25_000;
export const ADMIN_BRIDGE_EVALUATION_TIMEOUT_MS = Symbol('ADMIN_BRIDGE_EVALUATION_TIMEOUT_MS');

/**
 * Closed-alphabet upstream evaluation error classification:
 * Only contract-defined domain conflict/not-found codes (`EVALUATION_SET_EXISTS` on 409,
 * `EVALUATION_SET_NOT_FOUND` on 404) are preserved; all other upstream errors map into the
 * disjoint `ENGINE_UPSTREAM_*` alphabet so no local admin/bridge/recovery code can ever be spoofed.
 */
function classifyEvaluationEngineErrorCode(result: OpsEngineResult): string {
  if (result.status === 401 || result.status === 403) return 'ENGINE_UPSTREAM_FORBIDDEN';
  if (result.status === 504) return 'ENGINE_UPSTREAM_GATEWAY_TIMEOUT';
  const err = result.body as { error?: { code?: unknown }; code?: unknown } | null;
  const candidate =
    typeof err?.error?.code === 'string'
      ? err.error.code
      : typeof err?.code === 'string'
        ? err.code
        : '';
  if (result.status === 409 && candidate === 'EVALUATION_SET_EXISTS') return 'EVALUATION_SET_EXISTS';
  if (result.status === 404 && candidate === 'EVALUATION_SET_NOT_FOUND') return 'EVALUATION_SET_NOT_FOUND';
  return 'ENGINE_UPSTREAM_ERROR';
}

const createSetBodySchema = z.object({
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

const addLabelsBodySchema = z.object({
  labels: z.array(labelEntrySchema).min(1, '至少提交 1 条标注').max(500, '单次最多 500 条标注'),
}).strict();

const coverageBodySchema = z.object({
  sourceA: z.string().trim().regex(PROVIDER_KEY_RE, 'sourceA 必须是合法数据源键'),
  sourceB: z.string().trim().regex(PROVIDER_KEY_RE, 'sourceB 必须是合法数据源键'),
  region: z.string().trim().min(1, 'region 必填').max(80),
  category: z.string().trim().min(1, 'category 必填').max(200),
}).strict().refine((v) => v.sourceA !== v.sourceB, {
  message: 'sourceA 与 sourceB 不能相同',
});

function validationFail(message: string): BadRequestException {
  return new BadRequestException({ error: { code: 'VALIDATION_FAILED', message } });
}

function extractEngineData(result: OpsEngineResult): unknown {
  const body = result.body as { data?: unknown } | null;
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  return 'data' in body ? body.data : body;
}

@Injectable()
export class AdminBridgeEvaluationService {
  private readonly engineTimeoutMs: number;

  constructor(
    private readonly opsCapabilities: OpsPlatformCapabilitiesService,
    private readonly engine: OpsEngineClient,
    private readonly prisma: PrismaService,
    @Optional() private readonly opsDb?: OpsDatabase,
    @Optional() @Inject(ADMIN_BRIDGE_EVALUATION_TIMEOUT_MS) engineTimeoutMs?: number,
  ) {
    this.engineTimeoutMs = engineTimeoutMs ?? ENGINE_EVAL_TIMEOUT_MS;
  }

  assertWorkspacePath(raw: string): string {
    const trimmed = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!UUID_RE.test(trimmed) || trimmed === OPS_ENGINE_WORKSPACE) {
      throw validationFail('workspaceId 必须是有效的非哨兵 UUID');
    }
    return trimmed;
  }

  assertUuidParam(raw: string, field: string): string {
    const trimmed = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
    if (!UUID_RE.test(trimmed)) {
      throw validationFail(`${field} 必须是合法 UUID`);
    }
    return trimmed;
  }

  rejectWorkspaceOverride(query: Record<string, unknown>, body?: unknown): void {
    if (Object.prototype.hasOwnProperty.call(query, 'workspaceId')) {
      throw validationFail('workspaceId 只能来自路径参数');
    }
    if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'workspaceId')) {
      throw validationFail('workspaceId 只能来自路径参数');
    }
  }

  private async assertWorkspaceExists(workspaceId: string): Promise<void> {
    const ws = await this.prisma.workspace.findUnique({
      where: { id: workspaceId },
      select: { id: true },
    });
    if (!ws) {
      throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND', message: '指定的工作空间不存在' } });
    }
  }

  private requireEngineReadDb() {
    if (!this.opsDb) {
      throw new ServiceUnavailableException({
        error: { code: 'EVALUATION_DB_UNAVAILABLE', message: '评估数据库连接未配置' },
      });
    }
    try {
      return this.opsDb.db;
    } catch {
      throw new ServiceUnavailableException({
        error: { code: 'EVALUATION_DB_UNAVAILABLE', message: '评估数据库连接不可用' },
      });
    }
  }

  private async assertEvaluationSetBelongsToWorkspace(workspaceId: string, setId: string): Promise<void> {
    const db = this.requireEngineReadDb();
    let found = false;
    try {
      found = await db.withWorkspace(workspaceId, async (client) => {
        const res = await client.query<{ ok: number }>(
          `SELECT 1 AS ok FROM evaluation_set WHERE id = $1::uuid AND workspace_id = $2::uuid LIMIT 1`,
          [setId, workspaceId],
        );
        return res.rows.length > 0;
      });
    } catch {
      throw new ServiceUnavailableException({
        error: { code: 'EVALUATION_DB_UNAVAILABLE', message: '评估数据库查询失败' },
      });
    }
    if (!found) {
      throw new NotFoundException({
        error: { code: 'EVALUATION_SET_NOT_FOUND', message: '评估样本集不存在' },
      });
    }
  }

  private async assertIcpBelongsToWorkspace(workspaceId: string, icpId: string): Promise<void> {
    const db = this.requireEngineReadDb();
    let found = false;
    try {
      found = await db.withWorkspace(workspaceId, async (client) => {
        const res = await client.query<{ ok: number }>(
          `SELECT 1 AS ok FROM icp_definition WHERE id = $1::uuid AND workspace_id = $2::uuid LIMIT 1`,
          [icpId, workspaceId],
        );
        return res.rows.length > 0;
      });
    } catch {
      throw new ServiceUnavailableException({
        error: { code: 'EVALUATION_DB_UNAVAILABLE', message: '评估数据库查询失败' },
      });
    }
    if (!found) {
      throw new NotFoundException({
        error: { code: 'EVALUATION_ICP_NOT_FOUND', message: '目标 ICP 不存在' },
      });
    }
  }

  private async assertCompaniesBelongToWorkspace(workspaceId: string, companyIds: string[]): Promise<void> {
    if (!companyIds.length) return;
    const uniqueIds = [...new Set(companyIds.map((id) => id.toLowerCase()))];
    const db = this.requireEngineReadDb();
    let matchedCount = 0;
    try {
      matchedCount = await db.withWorkspace(workspaceId, async (client) => {
        const res = await client.query<{ id: string }>(
          `SELECT id::text AS id FROM canonical_company WHERE workspace_id = $1::uuid AND id = ANY($2::uuid[])`,
          [workspaceId, uniqueIds],
        );
        return res.rows.length;
      });
    } catch {
      throw new ServiceUnavailableException({
        error: { code: 'EVALUATION_DB_UNAVAILABLE', message: '评估数据库查询失败' },
      });
    }
    if (matchedCount !== uniqueIds.length) {
      throw new NotFoundException({
        error: { code: 'EVALUATION_COMPANY_NOT_FOUND', message: '目标公司记录不存在' },
      });
    }
  }

  private async callEngineStrict(
    requestId: string,
    actorId: string,
    workspaceId: string,
    method: 'GET' | 'POST',
    enginePath: string,
    body?: unknown,
  ): Promise<OpsEngineResult> {
    try {
      return await this.engine.callForWorkspaceStrict(actorId, workspaceId, method, enginePath, {
        ...(body !== undefined ? { body } : {}),
        timeoutMs: this.engineTimeoutMs,
      });
    } catch (error) {
      if (error instanceof OpsEngineTimeoutError) {
        throw new GatewayTimeoutException({
          error: { code: 'EVALUATION_ENGINE_TIMEOUT', message: '引擎评估接口超时' },
          meta: { requestId },
        });
      }
      if (error instanceof OpsEngineInvalidResponseError) {
        throw new BadGatewayException({
          error: { code: 'EVALUATION_INVALID_RESPONSE', message: '引擎返回了无效或截断的评估响应' },
          meta: { requestId },
        });
      }
      if (error instanceof OpsEngineUnavailableError) {
        throw new ServiceUnavailableException({
          error: { code: 'ENGINE_UNAVAILABLE', message: '无法连接引擎评估接口' },
          meta: { requestId },
        });
      }
      throw error;
    }
  }

  private mapEngineFailure(result: OpsEngineResult, requestId: string): never {
    const code = classifyEvaluationEngineErrorCode(result);
    if (result.status === 401 || result.status === 403) {
      throw new BadGatewayException({
        error: { code, message: '上游引擎拒绝服务调用' },
        meta: { requestId },
      });
    }
    if (result.status === 409) {
      throw new ConflictException({
        error: { code, message: '评估资源已存在或冲突' },
        meta: { requestId },
      });
    }
    if (result.status === 404) {
      throw new NotFoundException({
        error: { code, message: '目标评估资源不存在' },
        meta: { requestId },
      });
    }
    if (result.status === 504) {
      throw new GatewayTimeoutException({
        error: { code, message: '上游引擎评估网关超时（HTTP 504）' },
        meta: { requestId },
      });
    }
    // Preserve closed ENGINE_UPSTREAM_ERROR across AdminBridgeClient: statuses outside the
    // bridge client's explicit passthrough set (e.g. 500, 413) normalize to 502 Bad Gateway.
    const passthroughStatus =
      result.status === 400 ||
      result.status === 422 ||
      result.status === 429 ||
      result.status === 502 ||
      result.status === 503
        ? result.status
        : 502;
    throw new HttpException(
      { error: { code, message: `引擎评估接口返回 HTTP ${result.status}` }, meta: { requestId } },
      passthroughStatus,
    );
  }

  private async callEngineWriteWithAudit(
    claims: VerifiedBridgeClaims,
    workspaceId: string,
    action: string,
    target: string,
    auditBase: Record<string, string | number | boolean | null>,
    method: 'GET' | 'POST',
    enginePath: string,
    body?: unknown,
  ): Promise<OpsEngineResult> {
    try {
      return await this.callEngineStrict(claims.jti, claims.actorId, workspaceId, method, enginePath, body);
    } catch (error) {
      const outcome = error instanceof GatewayTimeoutException ? 'UNKNOWN' : 'FAILED';
      const reason =
        error instanceof GatewayTimeoutException
          ? 'ENGINE_TIMEOUT'
          : error instanceof BadGatewayException
            ? 'ENGINE_INVALID_RESPONSE'
            : error instanceof ServiceUnavailableException
              ? 'ENGINE_UNAVAILABLE'
              : 'UNEXPECTED_ERROR';
      await this.recordAudit(claims.jti, claims.actorId, workspaceId, action, target, {
        ...auditBase,
        requestId: claims.jti,
        outcome,
        reason,
      });
      throw error;
    }
  }

  async listSets(workspaceId: string): Promise<{
    workspaceId: string;
    sets: EvaluationSetSummaryDto[];
    coverageHistory: CoverageHistoryItemDto[];
  }> {
    await this.assertWorkspaceExists(workspaceId);
    const result = await this.opsCapabilities.listEvaluationSets(workspaceId);
    if (!result.dbAvailable) {
      throw new ServiceUnavailableException({
        error: { code: 'EVALUATION_DB_UNAVAILABLE', message: '评估数据库连接不可用' },
      });
    }
    return {
      workspaceId,
      sets: result.sets.map(projectEvaluationSetSummary),
      coverageHistory: result.coverageHistory.map(projectCoverageHistoryItem),
    };
  }

  async listRuns(workspaceId: string): Promise<{
    workspaceId: string;
    runs: EvaluationRunOptionDto[];
  }> {
    await this.assertWorkspaceExists(workspaceId);
    const rows = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.taskRun.findMany({
        where: { workspaceId, engineRunId: { not: null } },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: 50,
        select: {
          engineRunId: true,
          status: true,
          createdAt: true,
          finishedAt: true,
        },
      }),
    );
    return {
      workspaceId,
      runs: rows.map((row) => ({
        runId: row.engineRunId!.toLowerCase(),
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
      })),
    };
  }

  async createSet(
    claims: VerifiedBridgeClaims,
    workspaceId: string,
    rawBody: unknown,
  ): Promise<{ data: EvaluationSetViewDto; meta: { requestId: string } }> {
    const parsed = createSetBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw validationFail(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    }
    await this.assertWorkspaceExists(workspaceId);
    if (parsed.data.icpId) {
      await this.assertIcpBelongsToWorkspace(workspaceId, parsed.data.icpId.toLowerCase());
    }
    const payload = {
      name: parsed.data.name,
      ...(parsed.data.version !== undefined ? { version: parsed.data.version } : {}),
      ...(parsed.data.icpId !== undefined ? { icpId: parsed.data.icpId?.toLowerCase() ?? null } : {}),
      ...(parsed.data.description !== undefined ? { description: parsed.data.description } : {}),
      createdBy: `ops:${claims.actorId}`,
    };
    const auditBase = {
      name: parsed.data.name,
      version: parsed.data.version ?? 1,
    };
    const result = await this.callEngineWriteWithAudit(
      claims,
      workspaceId,
      'evaluation.set.create',
      parsed.data.name,
      auditBase,
      'POST',
      '/evaluation/sets',
      payload,
    );
    if (result.status >= 300) {
      await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.set.create', parsed.data.name, {
        ...auditBase,
        requestId: claims.jti,
        outcome: 'FAILED',
        engineStatus: result.status,
        errorCode: classifyEvaluationEngineErrorCode(result),
      });
      this.mapEngineFailure(result, claims.jti);
    }
    let projected: EvaluationSetViewDto;
    try {
      projected = projectEvaluationSetView(extractEngineData(result), {
        name: parsed.data.name,
        version: parsed.data.version ?? 1,
        icpId: parsed.data.icpId?.toLowerCase() ?? null,
      });
    } catch {
      await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.set.create', parsed.data.name, {
        ...auditBase,
        requestId: claims.jti,
        outcome: 'FAILED',
        engineStatus: result.status,
        reason: 'INVALID_RESPONSE',
      });
      throw new BadGatewayException({
        error: { code: 'EVALUATION_INVALID_RESPONSE', message: '引擎返回了无效的样本集响应' },
        meta: { requestId: claims.jti },
      });
    }
    await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.set.create', projected.id, {
      requestId: claims.jti,
      outcome: 'SUCCEEDED',
      name: projected.name,
      version: projected.version,
      engineStatus: result.status,
    });
    return { data: projected, meta: { requestId: claims.jti } };
  }

  async addLabels(
    claims: VerifiedBridgeClaims,
    workspaceId: string,
    setId: string,
    rawBody: unknown,
  ): Promise<{ data: { setId: string; upserted: number }; meta: { requestId: string } }> {
    const parsed = addLabelsBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw validationFail(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    }
    await this.assertWorkspaceExists(workspaceId);
    await this.assertEvaluationSetBelongsToWorkspace(workspaceId, setId);
    const companyIds = parsed.data.labels
      .map((item) => item.canonicalCompanyId)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    await this.assertCompaniesBelongToWorkspace(workspaceId, companyIds);

    const labels = parsed.data.labels.map((item) => ({
      ...item,
      ...(item.canonicalCompanyId ? { canonicalCompanyId: item.canonicalCompanyId.toLowerCase() } : {}),
      labeledBy: `ops:${claims.actorId}`,
    }));
    const result = await this.callEngineWriteWithAudit(
      claims,
      workspaceId,
      'evaluation.labels.upsert',
      setId,
      { count: labels.length },
      'POST',
      `/evaluation/sets/${setId}/labels`,
      { labels },
    );
    if (result.status >= 300) {
      await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.labels.upsert', setId, {
        requestId: claims.jti,
        outcome: 'FAILED',
        count: labels.length,
        engineStatus: result.status,
        errorCode: classifyEvaluationEngineErrorCode(result),
      });
      this.mapEngineFailure(result, claims.jti);
    }
    const data = extractEngineData(result) as { setId?: unknown; upserted?: unknown } | null;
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
      data.upserted !== labels.length
    ) {
      await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.labels.upsert', setId, {
        requestId: claims.jti,
        outcome: 'FAILED',
        count: labels.length,
        engineStatus: result.status,
        reason: 'INVALID_RESPONSE',
      });
      throw new BadGatewayException({
        error: { code: 'EVALUATION_INVALID_RESPONSE', message: '引擎返回了无效的标注响应' },
        meta: { requestId: claims.jti },
      });
    }
    await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.labels.upsert', setId, {
      requestId: claims.jti,
      outcome: 'SUCCEEDED',
      count: labels.length,
      upserted: data.upserted,
      engineStatus: result.status,
    });
    return { data: { setId, upserted: data.upserted }, meta: { requestId: claims.jti } };
  }

  async report(
    claims: VerifiedBridgeClaims,
    workspaceId: string,
    setId: string,
    query: Record<string, unknown>,
  ): Promise<{ data: EvaluationReportDto; meta: { requestId: string } }> {
    const rawRunId = typeof query.runId === 'string' ? query.runId.trim().toLowerCase() : '';
    if (!UUID_RE.test(rawRunId)) {
      throw validationFail('runId 必须是合法 UUID');
    }
    let providerKey: string | undefined;
    if (Object.prototype.hasOwnProperty.call(query, 'providerKey')) {
      if (typeof query.providerKey !== 'string') throw validationFail('providerKey 必须是字符串');
      const trimmed = query.providerKey.trim();
      if (trimmed) {
        if (!PROVIDER_KEY_RE.test(trimmed)) throw validationFail('providerKey 格式非法');
        providerKey = trimmed;
      }
    }
    let k: number | undefined;
    if (Object.prototype.hasOwnProperty.call(query, 'k') && query.k !== '') {
      if (typeof query.k !== 'string') throw validationFail('k 必须是 1..50 的整数');
      const parsedK = Number(query.k);
      if (!Number.isInteger(parsedK) || parsedK < 1 || parsedK > 50) {
        throw validationFail('k 必须是 1..50 的整数');
      }
      k = parsedK;
    }

    await this.assertWorkspaceExists(workspaceId);
    await this.assertEvaluationSetBelongsToWorkspace(workspaceId, setId);

    // Pre-verify runId belongs to this workspace's SaaS task_run.engine_run_id (rejects cross-workspace
    // runs AND accidentally passing SaaS task_run.id with unified 404 and zero engine HTTP calls).
    const ownedRun = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.taskRun.findFirst({
        where: { workspaceId, engineRunId: rawRunId },
        select: { id: true },
      }),
    );
    if (!ownedRun) {
      throw new NotFoundException({
        error: { code: 'EVALUATION_RUN_NOT_FOUND', message: '目标运行记录不存在' },
      });
    }

    const params = new URLSearchParams({ runId: rawRunId });
    if (providerKey) params.set('providerKey', providerKey);
    if (k !== undefined) params.set('k', String(k));

    const result = await this.callEngineStrict(
      claims.jti,
      claims.actorId,
      workspaceId,
      'GET',
      `/evaluation/sets/${setId}/report?${params.toString()}`,
    );
    if (result.status >= 300) this.mapEngineFailure(result, claims.jti);
    try {
      return {
        data: projectEvaluationReport(extractEngineData(result), setId, rawRunId, {
          k: k ?? 10,
          providerKey: providerKey ?? null,
        }),
        meta: { requestId: claims.jti },
      };
    } catch {
      throw new BadGatewayException({
        error: { code: 'EVALUATION_INVALID_RESPONSE', message: '引擎返回了无效的评估报告响应' },
        meta: { requestId: claims.jti },
      });
    }
  }

  async computeCoverage(
    claims: VerifiedBridgeClaims,
    workspaceId: string,
    rawBody: unknown,
  ): Promise<{ data: CoverageReportDto; meta: { requestId: string } }> {
    const parsed = coverageBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      throw validationFail(parsed.error.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; '));
    }
    await this.assertWorkspaceExists(workspaceId);
    const params = new URLSearchParams({
      sourceA: parsed.data.sourceA,
      sourceB: parsed.data.sourceB,
      region: parsed.data.region,
      category: parsed.data.category,
    });
    const covTarget = `${parsed.data.sourceA}:${parsed.data.sourceB}`;
    const auditBase = {
      sourceA: parsed.data.sourceA,
      sourceB: parsed.data.sourceB,
      region: parsed.data.region,
      category: parsed.data.category,
    };
    // Admin & bridge routes strictly expose POST so admin GETs have zero side-effect writes;
    // single-repo contract forwards to existing Backend GET /evaluation/coverage.
    const result = await this.callEngineWriteWithAudit(
      claims,
      workspaceId,
      'evaluation.coverage.compute',
      covTarget,
      auditBase,
      'GET',
      `/evaluation/coverage?${params.toString()}`,
    );
    if (result.status >= 300) {
      await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.coverage.compute', covTarget, {
        ...auditBase,
        requestId: claims.jti,
        outcome: 'FAILED',
        engineStatus: result.status,
        errorCode: classifyEvaluationEngineErrorCode(result),
      });
      this.mapEngineFailure(result, claims.jti);
    }
    let projected: CoverageReportDto;
    try {
      projected = projectCoverageReport(extractEngineData(result), {
        sourceA: parsed.data.sourceA,
        sourceB: parsed.data.sourceB,
        region: parsed.data.region,
        category: parsed.data.category,
      });
    } catch {
      await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.coverage.compute', covTarget, {
        ...auditBase,
        requestId: claims.jti,
        outcome: 'FAILED',
        engineStatus: result.status,
        reason: 'INVALID_RESPONSE',
      });
      throw new BadGatewayException({
        error: { code: 'EVALUATION_INVALID_RESPONSE', message: '引擎返回了无效的覆盖率响应' },
        meta: { requestId: claims.jti },
      });
    }
    await this.recordAudit(claims.jti, claims.actorId, workspaceId, 'evaluation.coverage.compute', `${projected.sourceA}:${projected.sourceB}`, {
      requestId: claims.jti,
      outcome: 'SUCCEEDED',
      sourceA: projected.sourceA,
      sourceB: projected.sourceB,
      region: projected.region,
      category: projected.category,
      countA: projected.countA,
      countB: projected.countB,
      overlap: projected.overlap,
      estimable: projected.estimable,
      engineStatus: result.status,
    });
    return { data: projected, meta: { requestId: claims.jti } };
  }

  private async recordAudit(
    requestId: string,
    actorId: string,
    workspaceId: string,
    action: string,
    target: string,
    detail: Record<string, string | number | boolean | null>,
  ): Promise<void> {
    try {
      await this.prisma.auditLog.create({
        data: {
          realm: 'ops',
          actorId,
          workspaceId,
          action,
          target,
          detail,
        },
      });
    } catch {
      throw new ServiceUnavailableException({
        error: {
          code: 'EVALUATION_AUDIT_INCOMPLETE',
          message: '评估操作审计落库失败，请凭请求号核对',
        },
        meta: { requestId },
      });
    }
  }
}
