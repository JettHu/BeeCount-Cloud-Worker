-- Cloud recurring rule storage for the Workers port (1.11/1.12 feature).
CREATE TABLE IF NOT EXISTS mcp_state_records (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  ledger_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  data_json TEXT NOT NULL,
  next_due_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mcp_state_user ON mcp_state_records(user_id);
CREATE INDEX IF NOT EXISTS idx_mcp_state_ledger ON mcp_state_records(ledger_id);
CREATE INDEX IF NOT EXISTS idx_mcp_state_kind ON mcp_state_records(kind);
CREATE INDEX IF NOT EXISTS idx_mcp_state_status ON mcp_state_records(status);
CREATE INDEX IF NOT EXISTS idx_mcp_state_due ON mcp_state_records(next_due_at);

CREATE TABLE IF NOT EXISTS recurring_executions (
  rule_id TEXT NOT NULL,
  due_at TEXT NOT NULL,
  tx_sync_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (rule_id, due_at)
);
