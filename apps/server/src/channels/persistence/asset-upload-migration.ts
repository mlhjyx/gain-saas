/** Keep a recoverable cleanup claim before streaming a private object. */
export const assetUploadMigration = String.raw`
ALTER TABLE channels.publish_assets
  ADD COLUMN upload_claim_id uuid,
  ADD COLUMN upload_claim_until timestamptz,
  ADD COLUMN cleanup_claim_id uuid,
  ADD COLUMN cleanup_retry_at timestamptz;

CREATE INDEX publish_assets_cleanup_idx
  ON channels.publish_assets (updated_at, workspace_id, id)
  WHERE cleanup_required;
`;
