-- UR1 (CEO, 16 Nov 2026): update rings. Box 2 gets every new release first (the test ring); every
-- other box gets a release only after it has run on box 2 for 24 hours without a problem (the
-- normal ring). The store decides the ring from the box's enrolment, never from anything the box
-- sends. Additive only: four tables and one seeded row.

-- The test ring: at most one box, set only by an administrator (store-release-admin set-ring).
-- A box without a row here is in the normal ring, the default for every new box.
CREATE TABLE IF NOT EXISTS company_os_release_test_box (
  slot text PRIMARY KEY DEFAULT 'test' CHECK (slot = 'test'),
  tenant_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  set_by text NOT NULL,
  note text,
  set_at timestamptz NOT NULL DEFAULT now()
);

-- What each box reports it runs: one row per continuous run of a release. A box that reports
-- another release ends its open run and starts a new one.
CREATE TABLE IF NOT EXISTS company_os_release_runs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  tag text NOT NULL,
  started_at timestamptz NOT NULL,
  last_seen_at timestamptz NOT NULL,
  ended_at timestamptz
);
CREATE UNIQUE INDEX IF NOT EXISTS company_os_release_runs_open_idx ON company_os_release_runs(tenant_id, instance_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS company_os_release_runs_box_idx ON company_os_release_runs(tenant_id, instance_id, started_at);

-- A release that failed its self-check on a box (the box returned to the previous version by itself).
CREATE TABLE IF NOT EXISTS company_os_release_problems (
  tenant_id uuid NOT NULL,
  instance_id uuid NOT NULL,
  tag text NOT NULL,
  reported_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, instance_id, tag)
);

-- The normal ring's release and its hold. Seeded with the stable pin, if one is set (D1).
CREATE TABLE IF NOT EXISTS company_os_release_ring_state (
  ring text PRIMARY KEY CHECK (ring = 'normal'),
  tag text,
  set_at timestamptz,
  set_by text,
  held boolean NOT NULL DEFAULT false,
  held_at timestamptz,
  held_by text,
  hold_reason text
);
INSERT INTO company_os_release_ring_state(ring, tag, set_at, set_by)
SELECT 'normal', c.pinned_tag, CASE WHEN c.pinned_tag IS NULL THEN NULL ELSE now() END, CASE WHEN c.pinned_tag IS NULL THEN NULL ELSE 'migration (stable pin)' END
FROM (SELECT (SELECT pinned_tag FROM company_os_release_channels WHERE channel = 'stable') AS pinned_tag) c
WHERE NOT EXISTS (SELECT 1 FROM company_os_release_ring_state WHERE ring = 'normal');

-- Every ring change, hold, release, automatic move and stable pin, with who did it.
CREATE TABLE IF NOT EXISTS company_os_release_audit (
  id uuid PRIMARY KEY,
  action text NOT NULL,
  tag text,
  tenant_id uuid,
  instance_id uuid,
  administrator text NOT NULL,
  detail text,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS company_os_release_audit_created_idx ON company_os_release_audit(created_at);
