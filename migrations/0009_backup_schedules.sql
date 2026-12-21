-- Backup schedules and runs backed by the built-in Cloudflare R2 bucket.
-- Artifacts reuse the existing `backups/<ledger>/<id>.json` layout so
-- `/admin/backups/restore` restores them without any new format.
CREATE TABLE IF NOT EXISTS backup_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  name TEXT NOT NULL,
  cron_expr TEXT NOT NULL,
  retention_days INTEGER NOT NULL DEFAULT 30,
  include_attachments INTEGER NOT NULL DEFAULT 1,
  enabled INTEGER NOT NULL DEFAULT 1,
  remote_ids_json TEXT NOT NULL DEFAULT '[1]',
  cron_effective_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_backup_schedules_user ON backup_schedules(user_id);

CREATE TABLE IF NOT EXISTS backup_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  schedule_id INTEGER,
  user_id TEXT NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'schedule',
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  backup_filename TEXT,
  bytes_total INTEGER,
  error_message TEXT,
  log_text TEXT,
  targets_json TEXT NOT NULL DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_schedule ON backup_runs(schedule_id, started_at);
CREATE INDEX IF NOT EXISTS idx_backup_runs_user ON backup_runs(user_id, started_at);
