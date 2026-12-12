/**
 * CH-R04：签名回调的耐久回执。保存最小事件载荷、处理租约与退避，进程退出后可由 Worker 恢复。
 * 载荷按空间加密，投影完成后清理。
 */
export const chatWebhookRecoveryMigration = String.raw`
ALTER TABLE channels.webhook_receipts
  DROP CONSTRAINT IF EXISTS webhook_receipts_status_check;

ALTER TABLE channels.webhook_receipts
  ADD COLUMN IF NOT EXISTS payload_ciphertext text,
  ADD COLUMN IF NOT EXISTS event_kind text,
  ADD COLUMN IF NOT EXISTS next_attempt_at timestamptz,
  ADD COLUMN IF NOT EXISTS lease_owner text,
  ADD COLUMN IF NOT EXISTS lease_expires_at timestamptz,
  ADD COLUMN IF NOT EXISTS processed_at timestamptz;

UPDATE channels.webhook_receipts
   SET status = 'pending'
 WHERE status = 'accepted';

ALTER TABLE channels.webhook_receipts
  ADD CONSTRAINT webhook_receipts_status_check
  CHECK (status IN ('pending', 'processing', 'projected', 'ignored', 'failed'));

CREATE INDEX IF NOT EXISTS webhook_receipts_recovery_idx
  ON channels.webhook_receipts (status, next_attempt_at, lease_expires_at);
`;
