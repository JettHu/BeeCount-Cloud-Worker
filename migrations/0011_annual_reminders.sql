-- 1.13.0: account-scoped annual report invitation reminder state.
CREATE TABLE IF NOT EXISTS annual_reminders (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  muted INTEGER NOT NULL DEFAULT 0,
  shown_year INTEGER NOT NULL DEFAULT 0,
  shown_at INTEGER NOT NULL DEFAULT 0,
  viewed_year INTEGER NOT NULL DEFAULT 0,
  hidden_year INTEGER NOT NULL DEFAULT 0
);
