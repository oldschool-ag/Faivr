-- AI1 (CEO, 30 Nov 2026): every client box has a monthly AI allowance in USD (its workflows' allowances
-- plus the month's top-ups); OpenRouter's key limit is the hard stop, set by the store; a box's
-- administrator tops up inside the box, at the plan's top-up rate, on the next invoice.
-- Additive only: two plan columns, two tables.

-- What a box may top up by itself: the amounts it offers and how much per month without Old School's yes.
-- Data like every price: none until the CEO sets them with define-plan (no top-up in the box before that).
ALTER TABLE company_os_plans ADD COLUMN IF NOT EXISTS top_up_choices_cents integer[] NOT NULL DEFAULT '{}';
ALTER TABLE company_os_plans ADD COLUMN IF NOT EXISTS top_up_cap_cents integer NOT NULL DEFAULT 0;

-- The OpenRouter key Old School made for a box (openrouter_appliance_keys.py create): its hash only,
-- never the key. The limit the store last set on it, and when.
CREATE TABLE IF NOT EXISTS company_os_box_ai_keys (
  tenant_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  key_hash text NOT NULL,
  label text,
  registered_by text NOT NULL,
  registered_at timestamptz NOT NULL DEFAULT now(),
  limit_usd_cents integer,
  limit_set_at timestamptz,
  PRIMARY KEY (tenant_id, instance_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS company_os_box_ai_keys_hash_idx ON company_os_box_ai_keys(key_hash);

-- A top-up a box's administrator bought: its invoice line, the francs, the dollars at the plan's rate,
-- who asked, and the key's limit after it
CREATE TABLE IF NOT EXISTS company_os_ai_top_ups (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  invoice_item_id uuid NOT NULL REFERENCES company_os_invoice_items(id),
  invoice_month date NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  usd_cents integer NOT NULL CHECK (usd_cents >= 0),
  usd_cents_per_chf integer NOT NULL,
  requested_by text NOT NULL,
  limit_usd_cents_after integer NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS company_os_ai_top_ups_box_month_idx ON company_os_ai_top_ups(tenant_id, instance_id, invoice_month);

-- Who registered a key, when the store set a key's limit, and each top-up (its own audit, so the
-- plan audit's list of actions stays as it is)
CREATE TABLE IF NOT EXISTS company_os_ai_audit (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN ('ai_key_registered', 'ai_key_unregistered', 'ai_limit_set', 'ai_key_stopped', 'ai_top_up')),
  actor text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS company_os_ai_audit_box_idx ON company_os_ai_audit(tenant_id, instance_id, created_at);

-- A key no longer registered for a box (replaced by a new key, or the box was re-enrolled): the day's
-- sync sets its limit to 0 once, so it cannot spend Old School's credit again on the 1st of a month.
-- Registering the same hash again (a re-enrolled box taking its key along) takes it off this list.
CREATE TABLE IF NOT EXISTS company_os_retired_ai_keys (
  key_hash text PRIMARY KEY,
  tenant_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  retired_by text NOT NULL,
  retired_at timestamptz NOT NULL DEFAULT now(),
  stopped_at timestamptz
);
