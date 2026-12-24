import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { promoteNormalRing, recordReleaseReport, releaseNow, ringsOverview, setRing } from "@/lib/companyOs/releaseRings.mjs";
import { applyStoreMigrations, readMigrations } from "../scripts/run-store-migrations.mjs";

/**
 * UR1 on a real Postgres (pg-mem has no row locks and no partial indexes). Runs only with
 * STORE_TEST_DATABASE_URL set, in a fresh database of its own that it drops afterwards (the
 * migration runner looks for the pre-runner tables in the public schema, so a schema is not enough).
 */
const url = process.env.STORE_TEST_DATABASE_URL;
const PINNED = "truchsess-iso-20261120-ccccccc";
const OLDER = "truchsess-iso-20261128-aaaaaaa";
const NEWER = "truchsess-iso-20261130-bbbbbbb";
const T0 = new Date("2026-12-01T03:00:00.000Z");
const at = (hours: number) => new Date(T0.getTime() + hours * 3_600_000);

describe.skipIf(!url)("UR1 update rings on Postgres", () => {
  const database = `ur1_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const databaseUrl = () => { const target = new URL(url as string); target.pathname = `/${database}`; return target.toString(); };
  const connect = async () => {
    const client = new pg.Client({ connectionString: databaseUrl() });
    await client.connect();
    return client;
  };
  let server: pg.Client;
  const tenantId = randomUUID();
  const box2 = randomUUID();
  let admin: pg.Client;

  beforeAll(async () => {
    server = new pg.Client({ connectionString: url });
    await server.connect();
    await server.query(`CREATE DATABASE ${database}`);
    admin = await connect();
    await admin.query(readFileSync(new URL("../sql/company-os-marketplace.sql", import.meta.url), "utf8"));
    const migrations = await readMigrations(path.resolve(path.dirname(new URL(import.meta.url).pathname), "../sql/migrations"));
    const ur1 = migrations.findIndex(item => item.filename === "20261203_ur1_release_rings.sql");
    expect(ur1).toBeGreaterThan(0);
    // Model current main, including migrations dated after UR1, with a stable pin.
    await applyStoreMigrations({ client: admin, migrations: migrations.filter((_, index) => index !== ur1), log: () => {} });
    await admin.query("INSERT INTO company_os_release_channels(channel,pinned_tag) VALUES('stable',$1) ON CONFLICT(channel) DO UPDATE SET pinned_tag=EXCLUDED.pinned_tag", [PINNED]);
    const applied: string[] = [];
    await applyStoreMigrations({ client: admin, migrations, log: line => applied.push(line) });
    expect(applied).toEqual(["Applied store migration 20261203_ur1_release_rings.sql"]);
    await admin.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem','box 2',now())", [tenantId, box2]);
  });

  afterAll(async () => {
    await admin?.end();
    if (!server) return;
    await server.query(`DROP DATABASE IF EXISTS ${database}`);
    await server.end();
  });

  it("starts the normal ring on the stable pin set before the deploy (D1)", async () => {
    const state = (await admin.query("SELECT tag,set_by,held FROM company_os_release_ring_state WHERE ring='normal'")).rows;
    expect(state).toEqual([{ tag: PINNED, set_by: "migration (stable pin)", held: false }]);
  });

  it("refuses a second test box in the database itself, whatever the code does", async () => {
    await setRing(admin, { tenantId, instanceId: box2, ring: "test", administrator: "the CEO", note: "box 2", now: T0 });
    await expect(admin.query("INSERT INTO company_os_release_test_box(tenant_id,instance_id,set_by) VALUES($1,$2,'someone')", [tenantId, randomUUID()])).rejects.toThrow(/duplicate key/);
  });

  it("opens one run when box 2 sends two different reports at the same moment", async () => {
    const [a, b] = [await connect(), await connect()];
    try {
      await a.query("BEGIN");
      await b.query("BEGIN");
      await recordReleaseReport(a, { tenantId, instanceId: box2, running: OLDER, problem: null, now: T0 });
      // b waits for a's box lock, then sees a's run and ends it
      const second = recordReleaseReport(b, { tenantId, instanceId: box2, running: NEWER, problem: null, now: T0 });
      await new Promise(resolve => setTimeout(resolve, 100));
      await a.query("COMMIT");
      await second;
      await b.query("COMMIT");
    } finally {
      await a.end();
      await b.end();
    }
    const open = (await admin.query("SELECT tag FROM company_os_release_runs WHERE instance_id=$1 AND ended_at IS NULL", [box2])).rows;
    expect(open).toEqual([{ tag: NEWER }]);
    await expect(admin.query("INSERT INTO company_os_release_runs(id,tenant_id,instance_id,tag,started_at,last_seen_at) VALUES($1,$2,$3,$4,now(),now())", [randomUUID(), tenantId, box2, OLDER])).rejects.toThrow(/duplicate key/);
  });

  it("moves the normal ring once when two boxes ask at the same moment", async () => {
    await admin.query("UPDATE company_os_release_channels SET pinned_tag=NULL WHERE channel='stable'");
    await releaseNow(admin, { tag: OLDER, administrator: "the CEO", now: T0 });
    await recordReleaseReport(admin, { tenantId, instanceId: box2, running: NEWER, problem: null, now: at(24.5) });
    const published: Record<string, number> = { [OLDER]: Date.parse("2026-11-28T10:00:00Z"), [NEWER]: Date.parse("2026-11-30T10:00:00Z") };
    const clients = [await connect(), await connect()];
    try {
      const results = await Promise.all(clients.map(async client => {
        await client.query("BEGIN");
        const state = await promoteNormalRing(client, { now: at(25), publishedAt: async tag => published[tag] ?? null });
        await client.query("COMMIT");
        return state.tag;
      }));
      expect(results).toEqual([NEWER, NEWER]);
    } finally {
      for (const client of clients) await client.end();
    }
    const promoted = (await admin.query("SELECT tag,administrator FROM company_os_release_audit WHERE action='promoted'")).rows;
    expect(promoted).toEqual([{ tag: NEWER, administrator: "store" }]);
    const overview = await ringsOverview(admin, { now: at(25) });
    expect([overview.testRing?.label, overview.testRing?.runs[0]?.tag, overview.testRing?.runs[0]?.hoursRun, overview.normalRing.tag]).toEqual(["box 2", NEWER, 24, NEWER]);
  });
  it("does not promote a release box 2 reports a problem with while the promotion waits for GitHub (Codex P1)", async () => {
    const PROBLEM = "truchsess-iso-20261129-ddddddd";
    // its own setup: box 2 is the test box, no stable pin (the test also runs alone)
    await admin.query("UPDATE company_os_release_channels SET pinned_tag=NULL WHERE channel='stable'");
    if (!(await admin.query("SELECT 1 FROM company_os_release_test_box WHERE instance_id=$1", [box2])).rowCount)
      await setRing(admin, { tenantId, instanceId: box2, ring: "test", administrator: "the CEO", note: "box 2", now: T0 });
    await releaseNow(admin, { tag: OLDER, administrator: "the CEO", unreported: true, now: T0 });
    await recordReleaseReport(admin, { tenantId, instanceId: box2, running: PROBLEM, problem: null, now: at(1) });
    await recordReleaseReport(admin, { tenantId, instanceId: box2, running: PROBLEM, problem: null, now: at(25.5) });
    const [promoter, reporter] = [await connect(), await connect()];
    try {
      // box 2's problem report is written but not yet committed (it holds box 2's lock) when the promotion rechecks:
      // only the lock makes the promotion wait for it and see it
      let asked = 0;
      await reporter.query("BEGIN");
      await recordReleaseReport(reporter, { tenantId, instanceId: box2, running: OLDER, problem: PROBLEM, now: at(26) });
      await promoter.query("BEGIN");
      const promotion = promoteNormalRing(promoter, {
        now: at(26),
        publishedAt: async tag => { asked += 1; return tag === PROBLEM ? Date.parse("2026-11-29T10:00:00Z") : Date.parse("2026-11-28T10:00:00Z"); },
      });
      await new Promise(resolve => setTimeout(resolve, 300));
      await reporter.query("COMMIT");
      const state = await promotion;
      await promoter.query("COMMIT");
      expect(asked, "the promotion got as far as the publish dates: the case was really tried").toBeGreaterThan(0);
      expect(state.tag).toBe(OLDER);
    } finally {
      await promoter.end();
      await reporter.end();
    }
    expect((await admin.query("SELECT tag FROM company_os_release_ring_state WHERE ring='normal'")).rows).toEqual([{ tag: OLDER }]);
  });
});
