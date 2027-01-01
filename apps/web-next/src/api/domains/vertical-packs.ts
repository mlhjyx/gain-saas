import {
  extractVerticalPackSnapshot,
  projectVerticalPackList,
  projectVerticalPackSnapshot,
  sameVerticalPackSnapshot,
  verticalPackOptionKey,
  type VerticalPackArchetypeMode,
  type VerticalPackItem,
  type VerticalPackListPayload,
  type VerticalPackSnapshot,
} from '../../../../../packages/shared/src/vertical-pack';
import { ApiError, httpGet } from '../http';

export {
  sameVerticalPackSnapshot,
  verticalPackOptionKey,
  type VerticalPackArchetypeMode,
  type VerticalPackItem,
  type VerticalPackSnapshot,
};
export type VerticalPackListResponse = VerticalPackListPayload;

function invalidPayloadError(message: string): ApiError {
  return new ApiError({ status: 502, code: 'INVALID_UPSTREAM_PAYLOAD', message });
}

/** 严格剥离展示字段（title/archetypeMode），仅生成创建计划契约允许的四字段载荷。 */
export function toVerticalPackSnapshot(
  item: Pick<VerticalPackItem, 'packKey' | 'version' | 'digest' | 'profileId'>,
): VerticalPackSnapshot {
  const projected = extractVerticalPackSnapshot(item);
  if (!projected) {
    throw new ApiError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'Invalid verticalPackSnapshot',
    });
  }
  return projected;
}

export function parseVerticalPackSnapshotEcho(value: unknown): VerticalPackSnapshot | null {
  if (value === null || value === undefined) return null;
  const projected = projectVerticalPackSnapshot(value);
  if (!projected) throw invalidPayloadError('Invalid verticalPackSnapshot echo');
  return projected;
}

export interface PlanPackGuardInput {
  readonly hasPlans: boolean;
  readonly selectedPlanSnapshot: VerticalPackSnapshot | null | undefined;
  readonly desiredSnapshot: VerticalPackSnapshot | null | undefined;
  readonly generatingPlan: boolean;
}

export interface PlanPackGuardState {
  readonly hasPendingPackChange: boolean;
  readonly blocksOldPlanConfirmation: boolean;
  readonly canGenerateNewPlan: boolean;
}

/**
 * 纯函数守卫：已有旧计划时切换行业包（含切回通用无包或切换新版本/摘要），
 * 立即阻断确认并启动旧计划，要求先生成新计划或显式还原为当前计划快照。
 */
export function evaluatePlanPackGuard(input: PlanPackGuardInput): PlanPackGuardState {
  const hasPendingPackChange =
    input.hasPlans && !sameVerticalPackSnapshot(input.selectedPlanSnapshot, input.desiredSnapshot);
  return {
    hasPendingPackChange,
    blocksOldPlanConfirmation: !input.hasPlans || input.generatingPlan || hasPendingPackChange,
    canGenerateNewPlan: !input.generatingPlan,
  };
}

export interface ResolvedVerticalPackEcho {
  readonly snapshot: VerticalPackSnapshot;
  readonly matchedItem: VerticalPackItem | null;
  readonly catalogUpdated: boolean;
}

export function resolveVerticalPackEcho(
  snapshot: VerticalPackSnapshot | null | undefined,
  catalog: readonly VerticalPackItem[] = [],
): ResolvedVerticalPackEcho | null {
  if (!snapshot) return null;
  const matchedItem = catalog.find((item) => sameVerticalPackSnapshot(item, snapshot)) ?? null;
  const catalogUpdated =
    !matchedItem &&
    catalog.some(
      (item) =>
        item.packKey === snapshot.packKey &&
        item.profileId === snapshot.profileId &&
        (item.version !== snapshot.version || item.digest !== snapshot.digest),
    );
  return { snapshot, matchedItem, catalogUpdated };
}

export const verticalPacksApi = {
  async list(signal?: AbortSignal): Promise<VerticalPackListResponse> {
    const raw = await httpGet<unknown>('/vertical-packs', { signal, noStore: true });
    const projected = projectVerticalPackList(raw);
    if (!projected) throw invalidPayloadError('Invalid vertical-packs response');
    return projected;
  },
};
