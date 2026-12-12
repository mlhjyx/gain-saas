/** Independent worker liveness information for release and shutdown diagnostics. */
export const channelRuntimeBaseline = String.raw`
CREATE TABLE channels.worker_heartbeats (
  worker_id uuid PRIMARY KEY,
  last_seen_at timestamptz NOT NULL,
  stopped_at timestamptz
);

CREATE INDEX worker_heartbeats_active_idx
  ON channels.worker_heartbeats (last_seen_at DESC) WHERE stopped_at IS NULL;
`;
