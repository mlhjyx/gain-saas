import type { components, operations } from '@gain-saas/engine-client';
import {
  projectVerticalPackItem,
  projectVerticalPackList,
  projectVerticalPackSnapshot,
  type VerticalPackArchetypeMode,
  type VerticalPackItem,
  type VerticalPackListPayload,
  type VerticalPackSnapshot,
} from '@gain-saas/shared';
import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { z } from 'zod';
import type { TenantRequestContext } from '../tenant/tenant.guard.js';

const uuidSchema = z.uuid();

// 直接绑定 @gain-saas/engine-client 生成契约类型。
export type EngineVerticalPacksData =
  operations['IcpController_listVerticalPacks_v1']['responses'][200]['content']['application/json']['data'];
export type EngineGenerateQueryPlanBody = NonNullable<
  operations['IcpController_generateQueryPlan_v1']['requestBody']
>['content']['application/json'];
export type EngineConfirmationVerticalPackSnapshot = NonNullable<
  components['schemas']['ConfirmationSummaryDto']['verticalPackSnapshot']
>;
export type EngineQueryPlanVerticalPackSnapshot =
  components['schemas']['QueryPlanDto']['verticalPackSnapshot'];

export type ArchetypeModeContract = VerticalPackArchetypeMode;
export type VerticalPackSnapshotContract = VerticalPackSnapshot & EngineConfirmationVerticalPackSnapshot;
export type VerticalPackItemContract = VerticalPackItem & EngineVerticalPacksData['items'][number];
export type VerticalPacksPayloadContract = VerticalPackListPayload & EngineVerticalPacksData;

export type VerticalPackTenantActor = Pick<
  TenantRequestContext,
  'workspaceId' | 'userId' | 'role' | 'identityOnly'
>;

export interface WorkspaceBoundaryHints {
  readonly queryWorkspaceId?: unknown;
  readonly headerWorkspaceId?: unknown;
  readonly bodyWorkspaceId?: unknown;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function forbidden(code: 'FORBIDDEN' | 'COMPANY_ACCESS_PENDING' = 'FORBIDDEN'): ForbiddenException {
  return new ForbiddenException({ error: { code } });
}

function badRequest(): BadRequestException {
  return new BadRequestException({ error: { code: 'VALIDATION_ERROR' } });
}

function isUuidString(value: unknown): value is string {
  return typeof value === 'string' && uuidSchema.safeParse(value).success;
}

function matchesWorkspace(candidate: unknown, tenantWorkspaceId: string): boolean {
  return isUuidString(candidate) && candidate.toLowerCase() === tenantWorkspaceId.toLowerCase();
}

export function assertVerticalPackTenantAccess(
  tenant: Partial<VerticalPackTenantActor> | null | undefined,
  hints: WorkspaceBoundaryHints = {},
): asserts tenant is VerticalPackTenantActor {
  if (
    !tenant ||
    !isUuidString(tenant.workspaceId) ||
    !isUuidString(tenant.userId) ||
    (tenant.role !== 'admin' && tenant.role !== 'member')
  ) {
    throw forbidden('FORBIDDEN');
  }
  if (tenant.identityOnly) {
    throw forbidden('COMPANY_ACCESS_PENDING');
  }
  for (const candidate of [hints.queryWorkspaceId, hints.headerWorkspaceId, hints.bodyWorkspaceId]) {
    if (candidate !== undefined && !matchesWorkspace(candidate, tenant.workspaceId)) {
      throw forbidden('FORBIDDEN');
    }
  }
}

export function parseVerticalPackListQuery(
  query: Record<string, string>,
  tenant: Partial<VerticalPackTenantActor> | null | undefined,
  headerWorkspaceId?: string,
): Record<string, never> {
  assertVerticalPackTenantAccess(tenant, {
    queryWorkspaceId: query.workspaceId,
    headerWorkspaceId,
  });
  for (const key of Object.keys(query)) {
    if (key !== 'workspaceId') throw badRequest();
  }
  return {};
}

/**
 * 仅在创建查询计划携带 verticalPackSnapshot 或 workspaceId 时做单源增量校验，保留原有旧请求透传兼容性。
 */
export function validateQueryPlanVerticalPackBody(
  body: unknown,
  tenant: Partial<VerticalPackTenantActor> | null | undefined,
  hints: Omit<WorkspaceBoundaryHints, 'bodyWorkspaceId'> = {},
): unknown {
  if (!isPlainRecord(body)) {
    if (hints.queryWorkspaceId !== undefined || hints.headerWorkspaceId !== undefined) {
      assertVerticalPackTenantAccess(tenant, hints);
    }
    return body;
  }
  const hasPackField = Object.hasOwn(body, 'verticalPackSnapshot');
  const hasWorkspaceHint =
    Object.hasOwn(body, 'workspaceId') ||
    hints.queryWorkspaceId !== undefined ||
    hints.headerWorkspaceId !== undefined;
  if (!hasPackField && !hasWorkspaceHint) return body;

  assertVerticalPackTenantAccess(tenant, {
    ...hints,
    bodyWorkspaceId: body.workspaceId,
  });

  let normalizedSnapshot: EngineGenerateQueryPlanBody['verticalPackSnapshot'];
  if (hasPackField && body.verticalPackSnapshot !== undefined) {
    const projected = projectVerticalPackSnapshot(body.verticalPackSnapshot);
    if (!projected) throw badRequest();
    normalizedSnapshot = projected;
  }

  const next: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(body)) {
    if (key === 'workspaceId' || key === 'verticalPackSnapshot') continue;
    next[key] = val;
  }
  if (normalizedSnapshot !== undefined) {
    next.verticalPackSnapshot = normalizedSnapshot;
  }
  return next;
}

function assertUpstreamWorkspaceMatch(record: Record<string, unknown>, tenantWorkspaceId: string): void {
  const ws = record.workspaceId ?? record.workspace_id;
  if (ws !== undefined && !matchesWorkspace(ws, tenantWorkspaceId)) {
    throw forbidden('FORBIDDEN');
  }
}

export function projectVerticalPacksResponse(
  upstreamBody: unknown,
  tenantWorkspaceId: string,
): { readonly data: VerticalPacksPayloadContract } | null {
  if (!isPlainRecord(upstreamBody) || 'error' in upstreamBody || !('data' in upstreamBody)) return null;
  assertUpstreamWorkspaceMatch(upstreamBody, tenantWorkspaceId);
  if (isPlainRecord(upstreamBody.meta)) {
    assertUpstreamWorkspaceMatch(upstreamBody.meta, tenantWorkspaceId);
  }
  const candidate = upstreamBody.data;
  if (!isPlainRecord(candidate)) return null;
  assertUpstreamWorkspaceMatch(candidate, tenantWorkspaceId);

  const projected = projectVerticalPackList(candidate);
  if (!projected) return null;
  return { data: projected satisfies EngineVerticalPacksData };
}

export { projectVerticalPackItem, projectVerticalPackSnapshot };
