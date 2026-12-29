-- 1.13.0: shared ledger invite preview/accept rate limiting and lockouts.
CREATE TABLE IF NOT EXISTS invite_rate_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  kind TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invite_rate_events_lookup ON invite_rate_events(scope, key, kind, at);
CREATE TABLE IF NOT EXISTS invite_rate_lockouts (
  scope TEXT NOT NULL,
  key TEXT NOT NULL,
  until INTEGER NOT NULL,
  PRIMARY KEY (scope, key)
);
