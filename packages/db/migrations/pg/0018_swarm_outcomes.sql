-- SPDX-License-Identifier: GPL-3.0-or-later
-- Transactional signed swarm.outcome.v1 event feed and deployment-local signing key public metadata (0018).

-- DR: Private signing keys are NEVER stored in PostgreSQL. Supply them externally via
-- OUTCOME_SIGNING_PRIVATE_KEY_PEM or OUTCOME_SIGNING_KEY_FILE (mode 0600), and back up the
-- external key separately for disaster recovery and historical signature continuity.

CREATE TABLE IF NOT EXISTS outcome_signing_keys (
  key_id TEXT PRIMARY KEY,
  workspace_id TEXT REFERENCES workspaces(id),
  algorithm TEXT NOT NULL DEFAULT 'Ed25519',
  public_key_pem TEXT NOT NULL,
  public_key_base64 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'rotated', 'revoked')),
  created_at TIMESTAMPTZ NOT NULL,
  rotated_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS outcome_signing_keys_status ON outcome_signing_keys(status, created_at);

CREATE TABLE IF NOT EXISTS outcome_events (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  task_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  schema_version TEXT NOT NULL DEFAULT 'swarm.outcome.v1',
  ledger_event_id TEXT NOT NULL REFERENCES events(id),
  ledger_event_hash TEXT NOT NULL,
  key_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  signature TEXT NOT NULL,
  signed_at TIMESTAMPTZ NOT NULL,
  payload_json JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS outcome_events_ws_seq ON outcome_events(workspace_id, seq);
CREATE INDEX IF NOT EXISTS outcome_events_ws_task_seq ON outcome_events(workspace_id, task_id, seq);
CREATE INDEX IF NOT EXISTS outcome_events_ws_type_seq ON outcome_events(workspace_id, event_type, seq);
