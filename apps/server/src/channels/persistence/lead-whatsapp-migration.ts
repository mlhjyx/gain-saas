/** A lead-originated conversation is a business association, never a grant of marketing consent. */
export const leadWhatsappMigration = String.raw`
CREATE TABLE channels.lead_whatsapp_origins (
  workspace_id text NOT NULL,
  conversation_id uuid NOT NULL,
  channel_account_id uuid NOT NULL,
  generation integer NOT NULL CHECK (generation > 0),
  lead_id uuid NOT NULL,
  qualified_lead_id uuid NOT NULL,
  user_id uuid NOT NULL,
  request_id uuid NOT NULL,
  contact_id uuid,
  contact_point_id uuid,
  phone_fingerprint text NOT NULL,
  target_id text NOT NULL,
  digest text NOT NULL,
  confirmed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, conversation_id),
  UNIQUE (workspace_id, request_id),
  FOREIGN KEY (workspace_id, conversation_id) REFERENCES channels.chat_conversations(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX lead_whatsapp_origins_lead ON channels.lead_whatsapp_origins(workspace_id, lead_id);
CREATE TABLE channels.whatsapp_peer_stops (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings(workspace_id),
  phone_fingerprint text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, phone_fingerprint)
);
`;
