-- 1.13.0: account option to exclude its balance from net worth / totals.
ALTER TABLE user_accounts ADD COLUMN exclude_from_total INTEGER NOT NULL DEFAULT 0;
