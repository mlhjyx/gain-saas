/**
 * CH-19：个人 WhatsApp 渠道目录、设备会话/连接世代与私有桥接身份。
 * 只新增目录、列、表；二维码与设备凭据不落库。
 */
export const personalWhatsappMigration = String.raw`
INSERT INTO channels.channel_provider_catalog (provider) VALUES ('whatsapp')
  ON CONFLICT (provider) DO NOTHING;

INSERT INTO channels.publish_execution_contracts (provider, execution_adapter, capability_version)
VALUES ('whatsapp', 'personal_bridge', 'whatsapp-chat-v1')
  ON CONFLICT (provider, execution_adapter, capability_version) DO NOTHING;

ALTER TABLE channels.channel_accounts
  ADD COLUMN IF NOT EXISTS connection_generation bigint NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS external_identifier text;

ALTER TABLE channels.channel_accounts
  DROP CONSTRAINT IF EXISTS channel_accounts_connection_generation_check;
ALTER TABLE channels.channel_accounts
  ADD CONSTRAINT channel_accounts_connection_generation_check CHECK (connection_generation >= 0);

CREATE TABLE IF NOT EXISTS channels.channel_device_sessions (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  channel_account_id uuid NOT NULL,
  generation bigint NOT NULL CHECK (generation > 0),
  bridge_session_id text,
  status text NOT NULL DEFAULT 'starting'
    CHECK (status IN ('starting', 'awaiting_qr', 'connected', 'disconnected', 'error', 'closed')),
  qr_expires_at timestamptz,
  connected_at timestamptz,
  disconnected_at timestamptz,
  revoked_at timestamptz,
  close_reason text
    CHECK (close_reason IS NULL OR close_reason IN ('rescan', 'logout', 'unbind', 'occupied', 'platform_disable', 'bridge_restart')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, channel_account_id, generation),
  FOREIGN KEY (workspace_id, channel_account_id)
    REFERENCES channels.channel_accounts (workspace_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS channel_device_sessions_open_uniq
  ON channels.channel_device_sessions (workspace_id, channel_account_id)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS channel_device_sessions_status_idx
  ON channels.channel_device_sessions (status, updated_at);
CREATE INDEX IF NOT EXISTS channel_device_sessions_account_idx
  ON channels.channel_device_sessions (workspace_id, channel_account_id, generation DESC);

ALTER TABLE channels.webhook_receipts
  ADD COLUMN IF NOT EXISTS connection_generation bigint;
`;
