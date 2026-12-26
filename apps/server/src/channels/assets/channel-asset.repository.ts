import { Injectable } from '@nestjs/common';
import type { PoolClient } from 'pg';
import { ChannelDatabase } from '../persistence/channel-database.js';
import { CHANNEL_PLATFORM_PROVIDERS } from '../persistence/channel.repository.js';
import { recordAssetCleanupResult, registerAssetCleanup } from '../cleanup/asset-cleanup-receipt.js';
import { assetError, assetNotFound } from './channel-asset-errors.js';
import type { DeclaredAsset, PublishAssetKind, PublishAssetMime, VerifiedAsset } from './publish-asset-media.js';

type AssetStatus = 'pending_upload' | 'uploaded' | 'verified' | 'rejected' | 'deleted';

export type AssetRow = {
  workspace_id: string;
  id: string;
  object_id: string;
  kind: PublishAssetKind;
  declared_mime_type: PublishAssetMime;
  declared_size: string;
  sha256: string;
  actual_mime_type: PublishAssetMime | null;
  actual_size: string | null;
  actual_sha256: string | null;
  width: number | null;
  height: number | null;
  duration_ms: string | null;
  status: AssetStatus;
  resource_version: string;
  upload_claim_id: string | null;
  cleanup_required: boolean;
};

type CleanupClaim = {
  workspace_id: string;
  id: string;
  object_id: string;
  cleanup_claim_id: string;
};

const assetProjection = `workspace_id, id, object_id, kind, declared_mime_type, declared_size, sha256,
  actual_mime_type, actual_size, actual_sha256, width, height, duration_ms, status, resource_version,
  upload_claim_id, cleanup_required`;

export function assetDeclaration(row: AssetRow): DeclaredAsset {
  return {
    kind: row.kind,
    mimeType: row.declared_mime_type,
    byteLength: Number(row.declared_size),
    sha256Hex: row.sha256,
  };
}

export function publicAsset(row: AssetRow) {
  return {
    id: row.id,
    kind: row.kind,
    status: row.status,
    mimeType: row.actual_mime_type ?? row.declared_mime_type,
    byteLength: Number(row.actual_size ?? row.declared_size),
    sha256Hex: row.actual_sha256 ?? row.sha256,
    width: row.width,
    height: row.height,
    durationMs: row.duration_ms === null ? null : Number(row.duration_ms),
    resourceVersion: Number(row.resource_version),
  };
}

@Injectable()
export class ChannelAssetRepository {
  constructor(private readonly database: ChannelDatabase) {}

  async find(workspaceId: string, id: string): Promise<AssetRow | undefined> {
    if (!this.database.configured) return undefined;
    const { rows: [asset] } = await this.database.query<AssetRow>(`
      SELECT ${assetProjection} FROM channels.publish_assets WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, id]);
    return asset;
  }

  declare(workspaceId: string, declared: DeclaredAsset): Promise<AssetRow> {
    return this.withPublishing(workspaceId, async (client) => {
      const { rows: [asset] } = await client.query<AssetRow>(`
        INSERT INTO channels.publish_assets (workspace_id, kind, declared_mime_type, declared_size, sha256)
        VALUES ($1, $2, $3, $4, $5)
        RETURNING ${assetProjection}
      `, [workspaceId, declared.kind, declared.mimeType, declared.byteLength, declared.sha256Hex]);
      return asset;
    });
  }

  claim(workspaceId: string, asset: AssetRow) {
    return this.withPublishing(workspaceId, async (client) => {
      const { rows: [claimed] } = await client.query<AssetRow>(`
        UPDATE channels.publish_assets
           SET status = 'uploaded', upload_claim_id = gen_random_uuid(),
               upload_claim_until = clock_timestamp() + interval '90 seconds',
               cleanup_required = true, cleanup_claim_id = NULL, cleanup_retry_at = NULL,
               cleanup_error_code = NULL, resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND resource_version = $3 AND status = 'pending_upload'
         RETURNING ${assetProjection}
      `, [workspaceId, asset.id, asset.resource_version]);
      return claimed;
    });
  }

  markVerified(workspaceId: string, id: string, claimId: string, media: VerifiedAsset) {
    return this.withPublishing(workspaceId, async (client) => {
      const { rows: [verified] } = await client.query<AssetRow>(`
        UPDATE channels.publish_assets
           SET status = 'verified', actual_mime_type = $4, actual_size = $5, actual_sha256 = $6,
               width = $7, height = $8, duration_ms = $9, upload_claim_id = NULL, upload_claim_until = NULL,
               cleanup_required = false, cleanup_error_code = NULL,
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND upload_claim_id = $3 AND status = 'uploaded'
           AND upload_claim_until > clock_timestamp()
         RETURNING ${assetProjection}
      `, [workspaceId, id, claimId, media.mimeType, media.byteLength, media.sha256Hex,
        media.width ?? null, media.height ?? null, media.durationMs ?? null]);
      return verified;
    });
  }

  async markRejected(workspaceId: string, id: string, claimId: string, acknowledgedPut: boolean) {
    // A lost database response may already have committed a verified row. Only the original active claim can be rejected.
    await this.database.query(`
      UPDATE channels.publish_assets
         SET status = CASE WHEN status = 'deleted' THEN status ELSE 'rejected' END,
             upload_claim_id = CASE WHEN $4 THEN NULL ELSE upload_claim_id END,
             upload_claim_until = CASE WHEN $4 THEN NULL ELSE upload_claim_until END,
             resource_version = resource_version + 1, updated_at = now()
       WHERE workspace_id = $1 AND id = $2 AND upload_claim_id = $3
         AND status IN ('uploaded', 'deleted') AND cleanup_required
    `, [workspaceId, id, claimId, acknowledgedPut]);
  }

  async cancel(workspaceId: string, id: string, userId: string): Promise<AssetRow> {
    if (!this.database.configured) throw assetNotFound();
    return this.database.transaction(async (client) => {
      await client.query('SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR KEY SHARE', [workspaceId]);
      const { rows: [asset] } = await client.query<AssetRow>(`
        SELECT ${assetProjection} FROM channels.publish_assets WHERE workspace_id = $1 AND id = $2 FOR UPDATE
      `, [workspaceId, id]);
      if (!asset) throw assetNotFound();
      if (asset.status === 'verified') throw assetError(409, 'ASSET_STATE_INVALID', '已校验素材不能通过取消上传删除');

      const result = asset.status === 'deleted' ? asset : (await client.query<AssetRow>(`
        UPDATE channels.publish_assets SET status = 'deleted', resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 RETURNING ${assetProjection}
      `, [workspaceId, id])).rows[0];

      await registerAssetCleanup(client, workspaceId, id, userId, result.cleanup_required);
      return result;
    });
  }

  async claimCleanup(): Promise<CleanupClaim | undefined> {
    const { rows: [claim] } = await this.database.query<CleanupClaim>(`
      WITH eligible AS (
        SELECT workspace_id, id FROM channels.publish_assets
         WHERE cleanup_required AND status IN ('uploaded', 'rejected', 'deleted')
           AND (upload_claim_until IS NULL OR upload_claim_until <= clock_timestamp())
           AND (cleanup_retry_at IS NULL OR cleanup_retry_at <= clock_timestamp())
         ORDER BY updated_at, workspace_id, id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE channels.publish_assets AS asset
         SET status = CASE WHEN asset.status = 'deleted' THEN asset.status ELSE 'rejected' END,
             upload_claim_id = NULL, upload_claim_until = NULL,
             cleanup_claim_id = gen_random_uuid(), cleanup_retry_at = now() + interval '60 seconds',
             resource_version = resource_version + 1, updated_at = now()
        FROM eligible
       WHERE asset.workspace_id = eligible.workspace_id AND asset.id = eligible.id
       RETURNING asset.workspace_id, asset.id, asset.object_id, asset.cleanup_claim_id
    `);
    return claim;
  }

  /**
   * 延迟回收无任何草稿或发布任务引用的孤立 verified 素材：
   * - 必须在 v30 迁移就绪后执行，防止旧结构漏查草稿关联；
   * - 仅选择超过宽限期（默认 24 小时，优先使用显式 retained_until）的对象；
   * - 取得行排他锁（FOR UPDATE SKIP LOCKED）后再次核验无引用，避免与并发保存草稿/受理发布产生竞态；
   * - 仅原子切换为 deleted + cleanup_required=true，由既有 ChannelAssetCleanup 完成安全对象删除与审计。
   */
  async markOrphanVerifiedForCleanup(graceHours = 24): Promise<boolean> {
    if (!this.database.configured) return false;
    if (!(await this.database.hasMigration(30))) return false;
    const hours = Number.isInteger(graceHours) && graceHours >= 1 ? graceHours : 24;
    return this.database.transaction(async (client) => {
      const { rows: [candidate] } = await client.query<{ workspace_id: string; id: string }>(`
        SELECT asset.workspace_id, asset.id
          FROM channels.publish_assets AS asset
          JOIN channels.workspace_bindings AS binding
            ON binding.workspace_id = asset.workspace_id AND binding.status = 'active'
         WHERE asset.status = 'verified'
           AND NOT asset.cleanup_required
           AND coalesce(asset.retained_until, asset.updated_at + make_interval(hours => $1)) <= clock_timestamp()
           AND NOT EXISTS (
             SELECT 1 FROM channels.publish_draft_assets AS da
              WHERE da.workspace_id = asset.workspace_id AND da.asset_id = asset.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM channels.publish_task_assets AS ta
              WHERE ta.workspace_id = asset.workspace_id AND ta.asset_id = asset.id
           )
         ORDER BY asset.updated_at, asset.workspace_id, asset.id
         LIMIT 1
         FOR UPDATE OF asset SKIP LOCKED
      `, [hours]);
      if (!candidate) return false;
      const { rowCount } = await client.query(`
        UPDATE channels.publish_assets AS asset
           SET status = 'deleted',
               cleanup_required = true,
               cleanup_claim_id = NULL,
               cleanup_retry_at = NULL,
               cleanup_error_code = NULL,
               resource_version = resource_version + 1,
               updated_at = now()
         WHERE asset.workspace_id = $1
           AND asset.id = $2
           AND asset.status = 'verified'
           AND NOT asset.cleanup_required
           AND NOT EXISTS (
             SELECT 1 FROM channels.publish_draft_assets AS da
              WHERE da.workspace_id = asset.workspace_id AND da.asset_id = asset.id
           )
           AND NOT EXISTS (
             SELECT 1 FROM channels.publish_task_assets AS ta
              WHERE ta.workspace_id = asset.workspace_id AND ta.asset_id = asset.id
           )
      `, [candidate.workspace_id, candidate.id]);
      return rowCount === 1;
    });
  }

  async recordCleanupFailure(claim: CleanupClaim, code: string): Promise<void> {
    await this.database.transaction(async (client) => {
      const { rowCount } = await client.query(`
        UPDATE channels.publish_assets SET cleanup_claim_id = NULL, cleanup_error_code = $4, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND cleanup_claim_id = $3 AND cleanup_required
      `, [claim.workspace_id, claim.id, claim.cleanup_claim_id, code]);
      if (rowCount === 1) await recordAssetCleanupResult(client, claim.workspace_id, claim.id, code);
    });
  }

  async completeCleanup(claim: CleanupClaim): Promise<void> {
    await this.database.transaction(async (client) => {
      await client.query('SELECT workspace_id FROM channels.workspace_bindings WHERE workspace_id = $1 FOR KEY SHARE', [claim.workspace_id]);
      const { rowCount } = await client.query(`
        UPDATE channels.publish_assets
           SET object_id = CASE WHEN status = 'deleted' THEN object_id ELSE gen_random_uuid() END,
               status = CASE WHEN status = 'deleted' THEN status ELSE 'pending_upload' END,
               cleanup_required = false, cleanup_claim_id = NULL, cleanup_retry_at = NULL, cleanup_error_code = NULL,
               resource_version = resource_version + 1, updated_at = now()
         WHERE workspace_id = $1 AND id = $2 AND cleanup_claim_id = $3 AND cleanup_required
      `, [claim.workspace_id, claim.id, claim.cleanup_claim_id]);
      if (rowCount !== 1) return;
      await recordAssetCleanupResult(client, claim.workspace_id, claim.id, null);
      await client.query(`
        INSERT INTO channels.audit_log (workspace_id, actor_id, action, target_id, result_code)
        VALUES ($1, 'channel_asset_cleanup', 'publish_asset.cleanup_completed', $2, 'OK')
      `, [claim.workspace_id, claim.id]);
    });
  }

  private async withPublishing<T>(workspaceId: string, operation: (client: PoolClient) => Promise<T>): Promise<T> {
    const publishingDisabled = () => assetError(409, 'CHANNEL_PLATFORM_DISABLED', '当前工作空间未启用内容分发');
    if (!this.database.configured) throw publishingDisabled();
    return this.database.transaction(async (client) => {
      const { rows: [binding] } = await client.query<{ status: string; publishing_enabled: boolean }>(`
        SELECT status, publishing_enabled FROM channels.workspace_bindings WHERE workspace_id = $1 FOR SHARE
      `, [workspaceId]);
      if (binding?.status !== 'active' || !binding.publishing_enabled) throw publishingDisabled();
      // 素材属于整个发布域：任一已开放的发布平台启用即可上传；具体形态仍由发布受理合同按平台限制。
      const { rows: [flag] } = await client.query<{ enabled: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM channels.platform_flags
           WHERE workspace_id = $1 AND enabled
             AND provider = ANY($2::text[])
        ) AS enabled
      `, [workspaceId, CHANNEL_PLATFORM_PROVIDERS]);
      if (!flag?.enabled) throw publishingDisabled();
      return operation(client);
    });
  }
}
