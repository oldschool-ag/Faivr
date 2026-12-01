-- AI1 (CEO, 1 Dec 2026): a top-up stays on the box until it is used, also in the following months; each
-- month the box uses its included allowance first (it does not carry over), then its top-up balance. When
-- the contract ends, the unused balance lapses to Old School: recorded (amount, date), never refunded.
--
-- The store keeps a ledger per registered key, in micro-dollars (OpenRouter counts below the cent): the
-- key's lifetime usage at the start of the box's period, the top-up balance carried into it, and the
-- period's month. The key then has no monthly reset at OpenRouter; its limit is the snapshot plus this
-- period's allowance, balance and top-ups. A box switches to the ledger once it says it can show it
-- (ledger_since); until then its key keeps the monthly reset and it is offered no top-up. Additive only.
ALTER TABLE company_os_box_ai_keys ADD COLUMN IF NOT EXISTS ledger_since timestamptz;
ALTER TABLE company_os_box_ai_keys ADD COLUMN IF NOT EXISTS period_month date;
ALTER TABLE company_os_box_ai_keys ADD COLUMN IF NOT EXISTS usage_snapshot_micro bigint;
ALTER TABLE company_os_box_ai_keys ADD COLUMN IF NOT EXISTS balance_micro bigint NOT NULL DEFAULT 0 CHECK (balance_micro >= 0);
ALTER TABLE company_os_box_ai_keys ADD COLUMN IF NOT EXISTS limit_micro bigint;

-- The unused top-up balance of a box whose contract ended: lapsed to Old School, for the books. Never an
-- invoice or refund line.
CREATE TABLE IF NOT EXISTS company_os_ai_top_up_lapses (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  amount_micro bigint NOT NULL CHECK (amount_micro > 0),
  period_month date NOT NULL,
  lapsed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS company_os_ai_top_up_lapses_box_idx ON company_os_ai_top_up_lapses(tenant_id, instance_id, lapsed_at);

-- A key taken off a box (unregister-ai-key) keeps the box's top-up balance: it moves along when the key is
-- registered again (a re-enrolled box), and lapses with a record when the day's job stops the key.
ALTER TABLE company_os_retired_ai_keys ADD COLUMN IF NOT EXISTS balance_micro bigint NOT NULL DEFAULT 0 CHECK (balance_micro >= 0);
ALTER TABLE company_os_retired_ai_keys ADD COLUMN IF NOT EXISTS ledger_since timestamptz;
