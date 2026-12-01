-- BeeCount Cloud 1.11.0 compatibility tables.
--
-- Upstream 1.11.0 migrations 0022..0027 add cross-ledger move receipts,
-- notification read receipts, device sync health, per-operation sync receipts
-- and attachment GC columns. This Worker port implements the first four; the
-- attachment-GC columns and recurring-rule tables are documented as not ported.

-- 0022 transaction ledger moves
CREATE TABLE IF NOT EXISTS transaction_move_receipts (
  user_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  PRIMARY KEY (user_id, operation_id)
);

CREATE TABLE IF NOT EXISTS transaction_move_retirements (
  ledger_id TEXT NOT NULL,
  sync_id TEXT NOT NULL,
  PRIMARY KEY (ledger_id, sync_id)
);

-- 0023 personal notification read receipts
CREATE TABLE IF NOT EXISTS user_notification_reads (
  user_id TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  PRIMARY KEY (user_id, notification_id)
);

-- 0024 device sync failure streaks
CREATE TABLE IF NOT EXISTS device_sync_failures (
  device_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  incident_id TEXT NOT NULL,
  failure_count INTEGER NOT NULL,
  reason TEXT NOT NULL,
  first_failed_at TEXT NOT NULL,
  last_failed_at TEXT NOT NULL,
  PRIMARY KEY (device_id, direction)
);

-- 0025 durable per-operation sync receipts
CREATE TABLE IF NOT EXISTS sync_operation_receipts (
  device_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  change_id INTEGER NOT NULL,
  ledger_id TEXT,
  entity_type TEXT NOT NULL,
  entity_sync_id TEXT NOT NULL,
  action TEXT NOT NULL,
  PRIMARY KEY (device_id, operation_id)
);

CREATE INDEX IF NOT EXISTS idx_move_retirements_sync ON transaction_move_retirements(sync_id);
CREATE INDEX IF NOT EXISTS idx_sync_operation_change ON sync_operation_receipts(change_id);
