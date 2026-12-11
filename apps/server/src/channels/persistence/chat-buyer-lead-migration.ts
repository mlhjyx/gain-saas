export const chatBuyerLeadMigration = String.raw`
CREATE TABLE channels.chat_buyer_leads (
  workspace_id text NOT NULL REFERENCES channels.workspace_bindings (workspace_id),
  id uuid NOT NULL DEFAULT gen_random_uuid(),
  buyer_name text NOT NULL CHECK (char_length(buyer_name) BETWEEN 1 AND 120),
  company_name text CHECK (char_length(company_name) BETWEEN 1 AND 160),
  contact_ciphertext text,
  contact_hint text,
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, id)
);
CREATE INDEX chat_buyer_leads_workspace_recent ON channels.chat_buyer_leads (workspace_id, created_at DESC, id);
`;
