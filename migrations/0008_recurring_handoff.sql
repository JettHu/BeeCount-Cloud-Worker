-- Cloud recurring rule handoff (App 4.2 migration) support.
-- Source references remember which local history entries / Cloud occurrences
-- already belong to a recurring rule, so retries and second devices reconcile
-- without duplicating transactions.
CREATE TABLE IF NOT EXISTS mcp_source_references (
  ledger_id TEXT NOT NULL,
  source_system TEXT NOT NULL,
  source_id TEXT NOT NULL,
  tx_sync_id TEXT NOT NULL,
  created_by_user_id TEXT,
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (ledger_id, source_system, source_id)
);
CREATE INDEX IF NOT EXISTS idx_mcp_source_tx ON mcp_source_references(ledger_id, tx_sync_id);
CREATE INDEX IF NOT EXISTS idx_mcp_source_system ON mcp_source_references(ledger_id, source_system);
