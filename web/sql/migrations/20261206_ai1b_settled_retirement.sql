-- AI1 ledger (Codex P2 on #104): a key taken off a box settles the box's current period first (this
-- month's top-ups and spend), and keeps where the key stood: a re-enrolled box goes on from there with the
-- settled balance; a key stopped by the day's job records the settled balance as lapsed. Additive only.
ALTER TABLE company_os_retired_ai_keys ADD COLUMN IF NOT EXISTS period_month date;
ALTER TABLE company_os_retired_ai_keys ADD COLUMN IF NOT EXISTS usage_snapshot_micro bigint;
