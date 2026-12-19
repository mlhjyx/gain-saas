import { Injectable } from '@nestjs/common';
import type { PoolClient, QueryResult, QueryResultRow } from 'pg';
import { ChannelDatabase } from '../persistence/channel-database.js';
import {
  CHANNEL_PLATFORM_PROVIDERS,
  isChannelPlatformProvider,
  type ChannelPlatformProvider,
} from '../persistence/channel.repository.js';
import type { PublishAssetKind, PublishAssetMime } from '../assets/publish-asset-media.js';
import {
  deriveDraftProviders,
  type DraftAccountSnapshot,
  type DraftAssetScope,
  type NormalizedDraftEditorState,
  type NormalizedPublishDraft,
} from './publish-draft.policy.js';

interface QuerySource {
  query<Row extends QueryResultRow>(sql: string, params: unknown[]): Promise<QueryResult<Row>>;
}

interface DraftRow {
  workspace_id: string;
  id: string;
  created_by: string;
  updated_by: string;
  idempotency_key: string | null;
  request_hash: string | null;
  common_text: string;
  editor_state: unknown;
  providers: string[];
  schema_version: number;
  resource_version: string;
  created_at: Date;
  updated_at: Date;
  cursor_updated_at: string;
  assets_json: DraftAssetJoinedRow[] | null;
}

type DraftListRow = {
  total_count: string;
  has_more: boolean;
} & ({ id: null } | DraftRow);

interface DraftAssetJoinedRow {
  scope: DraftAssetScope;
  provider: string;
  position: number;
  asset_id: string;
  file_name: string | null;
  ig_cropped: boolean;
  kind: PublishAssetKind | null;
  status: string | null;
  cleanup_required: boolean | null;
  mime_type: PublishAssetMime | null;
  byte_length: string | number | null;
  width: number | null;
  height: number | null;
  duration_ms: string | number | null;
}

export interface PublicDraftAsset {
  assetId: string;
  available: boolean;
  byteLength: number | null;
  durationMs: number | null;
  fileName: string | null;
  height: number | null;
  igCropped: boolean;
  kind: PublishAssetKind | null;
  mimeType: PublishAssetMime | null;
  position: number;
  previewUrl: string;
  provider: '' | ChannelPlatformProvider;
  scope: DraftAssetScope;
  width: number | null;
}

export interface PublicPublishDraft {
  assets: PublicDraftAsset[];
  commonText: string;
  createdAt: string;
  createdBy: string;
  createdByName: string | null;
  draftId: string;
  editorState: NormalizedDraftEditorState;
  providers: ChannelPlatformProvider[];
  resourceVersion: number;
  schemaVersion: number;
  updatedAt: string;
  updatedBy: string;
  updatedByName: string | null;
}

export interface DraftListCursor {
  id: string;
  updatedAt: string;
}

export interface DraftListFilters {
  actorId: string | null;
  cursor: DraftListCursor | null;
  limit: number;
  provider: ChannelPlatformProvider | null;
  search?: string | null;
}

export interface PreviewableDraftAsset {
  byteLength: number;
  kind: PublishAssetKind;
  mimeType: PublishAssetMime;
  objectId: string;
}

const draftLockColumns = `
  workspace_id, id, created_by, updated_by, idempotency_key, request_hash,
  common_text, editor_state, providers, schema_version, resource_version,
  created_at, updated_at
`;

const draftWithAssetsColumns = `
         draft.workspace_id,
         draft.id,
         draft.created_by,
         draft.updated_by,
         draft.idempotency_key,
         draft.request_hash,
         draft.common_text,
         draft.editor_state,
         draft.providers,
         draft.schema_version,
         draft.resource_version,
         draft.created_at,
         draft.updated_at,
         to_char(draft.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at,
         coalesce(asset_agg.assets_json, '[]'::jsonb) AS assets_json
`;

const draftAssetsLateralJoin = `
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(
        jsonb_build_object(
          'scope', binding.scope,
          'provider', binding.provider,
          'position', binding.position,
          'asset_id', binding.asset_id,
          'file_name', binding.file_name,
          'ig_cropped', binding.ig_cropped,
          'kind', asset.kind,
          'status', asset.status,
          'cleanup_required', asset.cleanup_required,
          'mime_type', coalesce(asset.actual_mime_type, asset.declared_mime_type),
          'byte_length', coalesce(asset.actual_size, asset.declared_size),
          'width', asset.width,
          'height', asset.height,
          'duration_ms', asset.duration_ms
        )
        ORDER BY binding.scope, binding.provider, binding.position
      ) AS assets_json
        FROM channels.publish_draft_assets AS binding
        LEFT JOIN channels.publish_assets AS asset
          ON asset.workspace_id = binding.workspace_id AND asset.id = binding.asset_id
       WHERE binding.workspace_id = draft.workspace_id
         AND binding.draft_id = draft.id
    ) AS asset_agg ON true
`;

/** 单条 SQL 原子读取草稿与全部关联素材（同一 MVCC 快照，消除并发覆盖/删除时的跨版本拼装）。 */
const draftWithAssetsSelect = `
  SELECT ${draftWithAssetsColumns}
    FROM channels.publish_drafts AS draft
    ${draftAssetsLateralJoin}
`;

export function encodeDraftCursor(updatedAt: string, id: string): string {
  return Buffer.from(`${updatedAt}|${id}`, 'utf8').toString('base64url');
}

function parseEditorState(raw: unknown): NormalizedDraftEditorState {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const targetAccountIds = Array.isArray(obj.targetAccountIds)
    ? obj.targetAccountIds.filter((v): v is string => typeof v === 'string')
    : [];
  const targetAccountSnapshots =
    obj.targetAccountSnapshots && typeof obj.targetAccountSnapshots === 'object' && !Array.isArray(obj.targetAccountSnapshots)
      ? (obj.targetAccountSnapshots as Record<string, DraftAccountSnapshot>)
      : {};
  const selectedForms =
    obj.selectedForms && typeof obj.selectedForms === 'object' && !Array.isArray(obj.selectedForms)
      ? (obj.selectedForms as Partial<Record<ChannelPlatformProvider, string>>)
      : {};
  const pinnedForms =
    obj.pinnedForms && typeof obj.pinnedForms === 'object' && !Array.isArray(obj.pinnedForms)
      ? (obj.pinnedForms as Partial<Record<ChannelPlatformProvider, boolean>>)
      : {};
  const customText =
    obj.customText && typeof obj.customText === 'object' && !Array.isArray(obj.customText)
      ? (obj.customText as Partial<Record<ChannelPlatformProvider, string>>)
      : {};
  const mediaOverrideProviders = Array.isArray(obj.mediaOverrideProviders)
    ? obj.mediaOverrideProviders.filter((v): v is ChannelPlatformProvider => isChannelPlatformProvider(v))
    : [];
  const providerOptions =
    obj.providerOptions && typeof obj.providerOptions === 'object' && !Array.isArray(obj.providerOptions)
      ? (obj.providerOptions as Partial<Record<ChannelPlatformProvider, Record<string, unknown>>>)
      : {};
  const evidenceDraftId = typeof obj.evidenceDraftId === 'string' && obj.evidenceDraftId.trim()
    ? obj.evidenceDraftId.trim()
    : undefined;
  return {
    customText,
    ...(evidenceDraftId ? { evidenceDraftId } : {}),
    mediaOverrideProviders,
    pinnedForms,
    providerOptions,
    selectedForms,
    targetAccountIds,
    targetAccountSnapshots,
  };
}

function toPublicAsset(draftId: string, row: DraftAssetJoinedRow): PublicDraftAsset {
  const available = row.status === 'verified' && row.cleanup_required === false;
  return {
    assetId: row.asset_id,
    available,
    byteLength: row.byte_length === null ? null : Number(row.byte_length),
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    fileName: row.file_name,
    height: row.height,
    igCropped: row.ig_cropped === true,
    kind: row.kind,
    mimeType: row.mime_type,
    position: row.position,
    previewUrl: `/api/channels/content/drafts/${draftId}/assets/${row.asset_id}/content`,
    provider: isChannelPlatformProvider(row.provider) ? row.provider : '',
    scope: row.scope,
    width: row.width,
  };
}

function toPublicDraft(row: DraftRow): PublicPublishDraft {
  const rawAssets = Array.isArray(row.assets_json) ? row.assets_json : [];
  const assets = rawAssets.map((item) => toPublicAsset(row.id, item));
  return {
    assets,
    commonText: row.common_text,
    createdAt: row.created_at.toISOString(),
    createdBy: row.created_by,
    createdByName: null,
    draftId: row.id,
    editorState: parseEditorState(row.editor_state),
    providers: (row.providers ?? []).filter((p): p is ChannelPlatformProvider => isChannelPlatformProvider(p)),
    resourceVersion: Number(row.resource_version),
    schemaVersion: row.schema_version,
    updatedAt: row.updated_at.toISOString(),
    updatedBy: row.updated_by,
    updatedByName: null,
  };
}

@Injectable()
export class PublishDraftRepository {
  constructor(private readonly database: ChannelDatabase) {}

  async isReady(): Promise<boolean> {
    if (!this.database.configured) return false;
    return this.database.hasMigration(30);
  }

  async list(workspaceId: string, filters: DraftListFilters): Promise<{
    items: PublicPublishDraft[];
    nextCursor: string | null;
    total: number;
  }> {
    if (!(await this.isReady())) return { items: [], nextCursor: null, total: 0 };
    const conditions: string[] = ['draft.workspace_id = $1'];
    const params: unknown[] = [workspaceId];
    const addParam = (val: unknown) => {
      params.push(val);
      return `$${params.length}`;
    };

    if (filters.actorId) conditions.push(`draft.created_by = ${addParam(filters.actorId)}`);
    if (filters.provider) conditions.push(`draft.providers @> ARRAY[${addParam(filters.provider)}]::text[]`);
    if (filters.search) {
      const searchParam = addParam(filters.search);
      const providersParam = addParam([...CHANNEL_PLATFORM_PROVIDERS]);
      conditions.push(`(
        strpos(lower(draft.common_text), lower(${searchParam}::text)) > 0
        OR EXISTS (
          SELECT 1
            FROM jsonb_each(
              CASE
                WHEN jsonb_typeof(draft.editor_state->'customText') = 'object'
                  THEN draft.editor_state->'customText'
                ELSE '{}'::jsonb
              END
            ) AS custom_entry(provider_key, text_val)
           WHERE custom_entry.provider_key = ANY(${providersParam}::text[])
             AND jsonb_typeof(custom_entry.text_val) = 'string'
             AND strpos(lower(custom_entry.text_val #>> '{}'), lower(${searchParam}::text)) > 0
        )
        OR EXISTS (
          SELECT 1
            FROM (
              SELECT elem.val #>> '{}' AS account_id
                FROM jsonb_array_elements(
                  CASE
                    WHEN jsonb_typeof(draft.editor_state->'targetAccountIds') = 'array'
                      THEN draft.editor_state->'targetAccountIds'
                    ELSE '[]'::jsonb
                  END
                ) AS elem(val)
               WHERE jsonb_typeof(elem.val) = 'string'
            ) AS target
            LEFT JOIN LATERAL (
              SELECT CASE
                       WHEN jsonb_typeof(draft.editor_state->'targetAccountSnapshots') = 'object'
                         THEN coalesce(
                           draft.editor_state->'targetAccountSnapshots'->target.account_id,
                           draft.editor_state->'targetAccountSnapshots'->lower(target.account_id)
                         )
                     END AS entry
            ) AS snap ON true
            LEFT JOIN channels.channel_accounts AS account
              ON account.workspace_id = $1
             AND account.unbound_at IS NULL
             AND account.provider = ANY(${providersParam}::text[])
             AND account.id = CASE
                   WHEN target.account_id ~* '^[0-9a-f]{8}-([0-9a-f]{4}-){3}[0-9a-f]{12}$'
                     THEN target.account_id::uuid
                 END
           WHERE (
             jsonb_typeof(snap.entry) = 'object'
             AND jsonb_typeof(snap.entry->'displayName') = 'string'
             AND strpos(lower(snap.entry->>'displayName'), lower(${searchParam}::text)) > 0
           )
           OR (
             account.id IS NOT NULL
             AND strpos(lower(account.display_name), lower(${searchParam}::text)) > 0
           )
        )
      )`);
    }

    let cursorCondition = '';
    if (filters.cursor) {
      const updatedAtParam = addParam(filters.cursor.updatedAt);
      const idParam = addParam(filters.cursor.id);
      cursorCondition = `WHERE (draft.updated_at, draft.id) < (${updatedAtParam}::timestamptz, ${idParam}::uuid)`;
    }

    const limitParam = `${addParam(filters.limit)}::int`;
    // 同一 MVCC 快照内先按筛选条件计算准确总数，仅对当前页草稿聚合关联素材。
    const { rows } = await this.database.query<DraftListRow>(`
      WITH filtered_drafts AS (
        SELECT draft.workspace_id, draft.id, draft.updated_at
          FROM channels.publish_drafts AS draft
         WHERE ${conditions.join(' AND ')}
      ),
      total_count AS (
        SELECT count(*)::bigint AS total
          FROM filtered_drafts
      ),
      page_candidates AS (
        SELECT draft.workspace_id, draft.id, draft.updated_at
          FROM filtered_drafts AS draft
         ${cursorCondition}
         ORDER BY draft.updated_at DESC, draft.id DESC
         LIMIT (${limitParam} + 1)
      ),
      page_ids AS (
        SELECT workspace_id, id, updated_at
          FROM page_candidates
         ORDER BY updated_at DESC, id DESC
         LIMIT ${limitParam}
      ),
      page_rows AS (
        SELECT ${draftWithAssetsColumns}
          FROM page_ids AS page_id
          JOIN channels.publish_drafts AS draft
            ON draft.workspace_id = $1
           AND draft.id = page_id.id
          ${draftAssetsLateralJoin}
      )
      SELECT page_rows.*,
             total_count.total AS total_count,
             ((SELECT count(*) FROM page_candidates) > ${limitParam}) AS has_more
        FROM total_count
        LEFT JOIN page_rows ON true
       ORDER BY page_rows.updated_at DESC, page_rows.id DESC
    `, params);

    const metadata = rows[0];
    const total = metadata ? Number(metadata.total_count) : 0;
    const pageRows = rows.filter(
      (row): row is DraftRow & { total_count: string; has_more: boolean } => row.id !== null,
    );
    const items = pageRows.map((row) => toPublicDraft(row));
    const lastRow = metadata?.has_more ? pageRows.at(-1) : undefined;
    const nextCursor = lastRow ? encodeDraftCursor(lastRow.cursor_updated_at, lastRow.id) : null;
    return { items, nextCursor, total };
  }

  async get(workspaceId: string, draftId: string, client?: PoolClient): Promise<PublicPublishDraft | null> {
    if (!client && !(await this.isReady())) return null;
    const query: QuerySource = client ?? this.database;
    const { rows: [row] } = await query.query<DraftRow>(`
      ${draftWithAssetsSelect}
       WHERE draft.workspace_id = $1 AND draft.id = $2::uuid
    `, [workspaceId, draftId]);
    if (!row) return null;
    return toPublicDraft(row);
  }

  async findByIdempotencyKey(
    workspaceId: string,
    keyHash: string,
    client?: PoolClient,
  ): Promise<{ draft: PublicPublishDraft; requestHash: string | null } | null> {
    if (!client && !(await this.isReady())) return null;
    const query: QuerySource = client ?? this.database;
    const { rows: [row] } = await query.query<DraftRow>(`
      ${draftWithAssetsSelect}
       WHERE draft.workspace_id = $1 AND draft.idempotency_key = $2
    `, [workspaceId, keyHash]);
    if (!row) return null;
    return { draft: toPublicDraft(row), requestHash: row.request_hash };
  }

  /** 锁定并校验所有待保存素材属于当前工作空间且为 verified 可用状态（FOR SHARE 防止与孤立回收并发冲突）。 */
  async lockVerifiedAssets(client: PoolClient, workspaceId: string, assetIds: readonly string[]): Promise<Set<string>> {
    if (!assetIds.length) return new Set();
    const unique = [...new Set(assetIds)];
    const { rows } = await client.query<{ id: string }>(`
      SELECT id
        FROM channels.publish_assets
       WHERE workspace_id = $1
         AND id = ANY($2::uuid[])
         AND status = 'verified'
         AND NOT cleanup_required
       FOR SHARE
    `, [workspaceId, unique]);
    return new Set(rows.map((r) => r.id));
  }

  /** 查询当前空间内已登记的账号快照（用于核验空间归属并补充最新显示名与平台）。 */
  async loadWorkspaceAccountSnapshots(
    client: PoolClient,
    workspaceId: string,
    accountIds: readonly string[],
  ): Promise<Map<string, DraftAccountSnapshot>> {
    if (!accountIds.length) return new Map();
    const unique = [...new Set(accountIds)];
    const { rows } = await client.query<{ id: string; provider: string; display_name: string }>(`
      SELECT id, provider, display_name
        FROM channels.channel_accounts
       WHERE workspace_id = $1 AND id = ANY($2::uuid[])
    `, [workspaceId, unique]);
    const map = new Map<string, DraftAccountSnapshot>();
    for (const row of rows) {
      if (isChannelPlatformProvider(row.provider)) {
        map.set(row.id, { displayName: row.display_name, provider: row.provider });
      }
    }
    return map;
  }

  async lockDraftForUpdate(client: PoolClient, workspaceId: string, draftId: string): Promise<Omit<DraftRow, 'cursor_updated_at' | 'assets_json'> | null> {
    const { rows: [row] } = await client.query<Omit<DraftRow, 'cursor_updated_at' | 'assets_json'>>(`
      SELECT ${draftLockColumns}
        FROM channels.publish_drafts
       WHERE workspace_id = $1 AND id = $2::uuid
       FOR UPDATE
    `, [workspaceId, draftId]);
    return row ?? null;
  }

  async create(
    client: PoolClient,
    workspaceId: string,
    input: {
      actorId: string;
      draft: NormalizedPublishDraft;
      keyHash: string | null;
      requestHash: string;
      resolvedSnapshots: Map<string, DraftAccountSnapshot>;
    },
  ): Promise<PublicPublishDraft> {
    const mergedSnapshots: Record<string, DraftAccountSnapshot> = { ...input.draft.editorState.targetAccountSnapshots };
    const providerByAccount = new Map<string, ChannelPlatformProvider>();
    for (const [id, snap] of input.resolvedSnapshots) {
      mergedSnapshots[id] = snap;
      providerByAccount.set(id, snap.provider);
    }
    const editorState: NormalizedDraftEditorState = {
      ...input.draft.editorState,
      targetAccountSnapshots: mergedSnapshots,
    };
    const providers = deriveDraftProviders(editorState, input.draft.assets, providerByAccount);

    const { rows: [created] } = await client.query<{ id: string }>(`
      INSERT INTO channels.publish_drafts
        (workspace_id, created_by, updated_by, idempotency_key, request_hash, common_text, editor_state, providers)
      VALUES ($1, $2, $2, $3, $4, $5, $6::jsonb, $7::text[])
      RETURNING id
    `, [
      workspaceId,
      input.actorId,
      input.keyHash,
      input.requestHash,
      input.draft.commonText,
      JSON.stringify(editorState),
      providers,
    ]);

    await this.insertDraftAssets(client, workspaceId, created!.id, input.draft.assets);
    // 清除此前可能打上的孤立宽限标记（该素材已重新被草稿引用）
    await this.clearAssetRetentionMarks(client, workspaceId, input.draft.assets.map((a) => a.assetId));

    return (await this.get(workspaceId, created!.id, client))!;
  }

  async update(
    client: PoolClient,
    workspaceId: string,
    draftId: string,
    input: {
      actorId: string;
      draft: NormalizedPublishDraft;
      expectedResourceVersion: number;
      resolvedSnapshots: Map<string, DraftAccountSnapshot>;
    },
  ): Promise<PublicPublishDraft | null> {
    const { rows: oldAssets } = await client.query<{ asset_id: string }>(`
      SELECT DISTINCT asset_id FROM channels.publish_draft_assets
       WHERE workspace_id = $1 AND draft_id = $2::uuid
    `, [workspaceId, draftId]);

    const mergedSnapshots: Record<string, DraftAccountSnapshot> = { ...input.draft.editorState.targetAccountSnapshots };
    const providerByAccount = new Map<string, ChannelPlatformProvider>();
    for (const [id, snap] of input.resolvedSnapshots) {
      mergedSnapshots[id] = snap;
      providerByAccount.set(id, snap.provider);
    }
    const editorState: NormalizedDraftEditorState = {
      ...input.draft.editorState,
      targetAccountSnapshots: mergedSnapshots,
    };
    const providers = deriveDraftProviders(editorState, input.draft.assets, providerByAccount);

    const { rows: [updated] } = await client.query<{ id: string }>(`
      UPDATE channels.publish_drafts
         SET common_text = $3,
             editor_state = $4::jsonb,
             providers = $5::text[],
             updated_by = $6,
             resource_version = resource_version + 1,
             updated_at = now()
       WHERE workspace_id = $1
         AND id = $2::uuid
         AND resource_version = $7
       RETURNING id
    `, [
      workspaceId,
      draftId,
      input.draft.commonText,
      JSON.stringify(editorState),
      providers,
      input.actorId,
      input.expectedResourceVersion,
    ]);
    if (!updated) return null;

    await client.query(`
      DELETE FROM channels.publish_draft_assets WHERE workspace_id = $1 AND draft_id = $2::uuid
    `, [workspaceId, draftId]);
    await this.insertDraftAssets(client, workspaceId, draftId, input.draft.assets);

    const nextIds = new Set(input.draft.assets.map((a) => a.assetId));
    await this.clearAssetRetentionMarks(client, workspaceId, [...nextIds]);
    const detachedIds = oldAssets.map((r) => r.asset_id).filter((id) => !nextIds.has(id));
    await this.markDetachedAssetsRetention(client, workspaceId, detachedIds);

    return this.get(workspaceId, draftId, client);
  }

  async delete(client: PoolClient, workspaceId: string, draftId: string): Promise<string[]> {
    const { rows: oldAssets } = await client.query<{ asset_id: string }>(`
      SELECT DISTINCT asset_id FROM channels.publish_draft_assets
       WHERE workspace_id = $1 AND draft_id = $2::uuid
    `, [workspaceId, draftId]);
    await client.query(`
      DELETE FROM channels.publish_drafts WHERE workspace_id = $1 AND id = $2::uuid
    `, [workspaceId, draftId]);
    const detachedIds = oldAssets.map((r) => r.asset_id);
    await this.markDetachedAssetsRetention(client, workspaceId, detachedIds);
    return detachedIds;
  }

  async findPreviewAsset(
    workspaceId: string,
    draftId: string,
    assetId: string,
  ): Promise<PreviewableDraftAsset | null> {
    if (!(await this.isReady())) return null;
    const { rows: [row] } = await this.database.query<{
      object_id: string;
      kind: PublishAssetKind;
      mime_type: PublishAssetMime;
      byte_length: string;
    }>(`
      SELECT asset.object_id,
             asset.kind,
             coalesce(asset.actual_mime_type, asset.declared_mime_type) AS mime_type,
             coalesce(asset.actual_size, asset.declared_size) AS byte_length
        FROM channels.publish_draft_assets AS binding
        JOIN channels.publish_assets AS asset
          ON asset.workspace_id = binding.workspace_id AND asset.id = binding.asset_id
       WHERE binding.workspace_id = $1
         AND binding.draft_id = $2::uuid
         AND binding.asset_id = $3::uuid
         AND asset.status = 'verified'
         AND NOT asset.cleanup_required
       LIMIT 1
    `, [workspaceId, draftId, assetId]);
    if (!row) return null;
    return {
      byteLength: Number(row.byte_length),
      kind: row.kind,
      mimeType: row.mime_type,
      objectId: row.object_id,
    };
  }

  private async insertDraftAssets(
    client: PoolClient,
    workspaceId: string,
    draftId: string,
    assets: NormalizedPublishDraft['assets'],
  ): Promise<void> {
    if (!assets.length) return;
    for (const item of assets) {
      await client.query(`
        INSERT INTO channels.publish_draft_assets
          (workspace_id, draft_id, scope, provider, position, asset_id, file_name, ig_cropped)
        VALUES ($1, $2::uuid, $3, $4, $5, $6::uuid, $7, $8)
      `, [
        workspaceId,
        draftId,
        item.scope,
        item.provider,
        item.position,
        item.assetId,
        item.fileName ?? null,
        item.igCropped,
      ]);
    }
  }

  private async clearAssetRetentionMarks(client: PoolClient, workspaceId: string, assetIds: readonly string[]): Promise<void> {
    if (!assetIds.length) return;
    await client.query(`
      UPDATE channels.publish_assets
         SET retained_until = NULL
       WHERE workspace_id = $1 AND id = ANY($2::uuid[]) AND retained_until IS NOT NULL
    `, [workspaceId, [...new Set(assetIds)]]);
  }

  private async markDetachedAssetsRetention(client: PoolClient, workspaceId: string, assetIds: readonly string[]): Promise<void> {
    if (!assetIds.length) return;
    // 解绑的素材打上 24 小时宽限期；只有真正无草稿和无任务引用且过宽限期才会被后台 GC 回收。
    await client.query(`
      UPDATE channels.publish_assets
         SET retained_until = now() + interval '24 hours'
       WHERE workspace_id = $1
         AND id = ANY($2::uuid[])
         AND status = 'verified'
         AND NOT cleanup_required
    `, [workspaceId, [...new Set(assetIds)]]);
  }
}
