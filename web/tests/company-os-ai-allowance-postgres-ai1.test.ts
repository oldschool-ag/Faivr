import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ pool: null as unknown as import("pg").Pool }));
vi.mock("@/lib/postgres", () => ({ getPgPool: () => holder.pool }));
import { assignPlan, definePlan, planList, setPlanFunction, setVatRate } from "@/lib/companyOs/boxPlans.mjs";
import { enableLedger, registerAiKey, topUpByBox, topUpOffer } from "@/lib/companyOs/aiAllowance.mjs";
import { topUpForAppliance } from "@/lib/companyOs/privateStore";
import { applyStoreMigrations, readMigrations } from "../scripts/run-store-migrations.mjs";

/**
 * AI1 top-ups on a real Postgres (pg-mem has no row locks and no rollback). Runs only with
 * STORE_TEST_DATABASE_URL set, in a schema of its own that it drops afterwards. Each top-up runs
 * in one BEGIN/COMMIT, as the store route runs it. OpenRouter is a stub.
 */
const url = process.env.STORE_TEST_DATABASE_URL;
const ADMIN = "bernd (CEO)";
const NOW = new Date("2026-12-10T12:00:00.000Z");
const PLAN = "truchsess";

describe.skipIf(!url)("AI1 top-ups on Postgres", () => {
  const schema = `ai1_test_${randomUUID().replace(/-/g, "").slice(0, 12)}`;
  const connect = async () => {
    const client = new pg.Client({ connectionString: url, options: `-c search_path=${schema}` });
    await client.connect();
    return client;
  };
  let admin: pg.Client;
  const tenantId = randomUUID();
  const box = randomUUID();
  const limits: number[] = [];

  /** OpenRouter, slow enough that a second top-up arrives while the first is still asking. */
  // AI1 ledger: the key's lifetime usage stays 0 here, so its limit is the box's allowance this month
  let remoteLimitMicro: number | null = null;
  const openrouter = (refuse = false) => ({
    get: async () => ({ limitMicro: remoteLimitMicro, usageMicro: 0, limitReset: null }),
    setMonthlyLimit: async () => undefined,
    setLedgerLimit: async (_hash: string, micro: number) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (refuse) throw Object.assign(new Error("openrouter_answered_500"), { code: "openrouter_answered_500" });
      remoteLimitMicro = micro;
      limits.push(micro / 10_000);
    },
  });

  async function inTransaction<T>(client: pg.Client, work: () => Promise<T>) {
    await client.query("BEGIN");
    try {
      const result = await work();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  }

  beforeAll(async () => {
    admin = await connect();
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.query(readFileSync(new URL("../sql/company-os-marketplace.sql", import.meta.url), "utf8"));
    await applyStoreMigrations({ client: admin, migrations: await readMigrations(path.resolve(path.dirname(new URL(import.meta.url).pathname), "../sql/migrations")), log: () => {} });
    await admin.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem','box',now())", [tenantId, box]);
    await admin.query("INSERT INTO company_os_function_bundles(id,name,description,monthly_price_cents,kind,ai_allowance_usd_cents) VALUES('customers','Customers','CRM',17900,'workflow',3000)");
    await setVatRate(admin, { from: "2024-01-01", percent: "8.1", administrator: ADMIN });
    await definePlan(admin, { id: PLAN, name: "Truchsess box", boxChf: "100", earlyBirdCustomers: 0, earlyBirdPercent: "0", earlyBirdNote: null, topUpUsdPerChf: "0.8", topUpChoicesChf: "20,50,100", topUpCapChf: "200", freeMonths: 0, pricesExcludeVat: true, includes: ["Support"], administrator: ADMIN });
    await setPlanFunction(admin, { planId: PLAN, bundleId: "customers", granted: true, administrator: ADMIN });
    await assignPlan(admin, { tenantId, instanceId: box, planId: PLAN, startsOn: "2026-12-01", administrator: ADMIN, now: new Date("2026-11-30T12:00:00.000Z") });
    await registerAiKey(admin, { tenantId, instanceId: box, keyHash: "box1hash0123456789abcdef", administrator: ADMIN });
    await enableLedger(admin, { tenantId, instanceId: box });
  });

  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    if (holder.pool) await holder.pool.end();
    if (!admin) return;
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  it("keeps the plan's top-up amounts and cap as data (an integer array on Postgres)", async () => {
    const plans = await planList(admin);
    expect(plans.find((plan: { id: string }) => plan.id === PLAN)).toMatchObject({ topUpChoicesChfCents: [2000, 5000, 10000], topUpCapChfCents: 20000, topUpUsdCentsPerChf: 80 });
    // a new plan offers nothing until the CEO sets it
    await definePlan(admin, { id: "bare", name: "Bare", boxChf: "100", earlyBirdCustomers: 0, earlyBirdPercent: "0", earlyBirdNote: null, topUpUsdPerChf: "1", freeMonths: 0, pricesExcludeVat: true, includes: ["Support"], administrator: ADMIN });
    expect((await planList(admin)).find((plan: { id: string }) => plan.id === "bare")).toMatchObject({ topUpChoicesChfCents: [], topUpCapChfCents: 0 });
  });

  it("a refused limit leaves no invoice line, no record and no audit line", async () => {
    const client = await connect();
    try {
      await expect(inTransaction(client, () => topUpByBox(client, { tenantId, instanceId: box, amountChfCents: 2000, requestedBy: "Anna", now: NOW, openrouter: openrouter(true) }))).rejects.toMatchObject({ code: "openrouter_answered_500" });
    } finally {
      await client.end();
    }
    const counts = await admin.query("SELECT (SELECT count(*) FROM company_os_invoice_items)::int AS lines,(SELECT count(*) FROM company_os_ai_top_ups)::int AS top_ups,(SELECT count(*) FROM company_os_ai_audit WHERE action='ai_top_up')::int AS audit");
    expect(counts.rows[0]).toEqual({ lines: 0, top_ups: 0, audit: 0 });
  });

  it("two CHF 100 top-ups at the same time after one of CHF 100: only one passes the CHF 200 cap", async () => {
    const first = await connect();
    try {
      await inTransaction(first, () => topUpByBox(first, { tenantId, instanceId: box, amountChfCents: 10000, requestedBy: "Anna", now: NOW, openrouter: openrouter() }));
    } finally {
      await first.end();
    }
    const [a, b] = [await connect(), await connect()];
    try {
      const results = await Promise.allSettled([a, b].map((client) => inTransaction(client, () => topUpByBox(client, { tenantId, instanceId: box, amountChfCents: 10000, requestedBy: "Anna", now: NOW, openrouter: openrouter() }))));
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "top_up_cap_reached_ask_old_school" });
    } finally {
      await a.end();
      await b.end();
    }
    const bought = await admin.query("SELECT amount_cents,limit_usd_cents_after FROM company_os_ai_top_ups ORDER BY created_at,limit_usd_cents_after");
    expect(bought.rows).toEqual([{ amount_cents: 10000, limit_usd_cents_after: 11000 }, { amount_cents: 10000, limit_usd_cents_after: 19000 }]);
    // the limits OpenRouter was given rise one after the other, never from the same starting point
    expect(limits).toEqual([11000, 19000]);
    expect(await topUpOffer(admin, { tenantId, instanceId: box, now: NOW })).toMatchObject({ leftChfCents: 0 });
  });

  it("the store route's own transaction holds the lock: two simultaneous top-ups through it never pass the cap", async () => {
    const other = randomUUID();
    await admin.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem','box 2',now())", [tenantId, other]);
    await assignPlan(admin, { tenantId, instanceId: other, planId: PLAN, startsOn: "2026-12-01", administrator: ADMIN, now: new Date("2026-11-30T12:00:00.000Z") });
    await registerAiKey(admin, { tenantId, instanceId: other, keyHash: "box2hash0123456789abcdef", administrator: ADMIN });
    await enableLedger(admin, { tenantId, instanceId: other });
    holder.pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}`, max: 4 });
    vi.stubEnv("OPENROUTER_MANAGEMENT_KEY", "management-key-for-the-test");
    vi.stubEnv("OPENROUTER_API_BASE", "");
    const patched: number[] = [];
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: RequestInit) => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      if (init?.method === "PATCH") patched.push(Math.round(JSON.parse(String(init?.body)).limit * 100));
      return Response.json({ data: { usage: 0, limit_reset: null } });
    }));
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    try {
      const first = () => topUpForAppliance({ tenantId, instanceId: other, amountChfCents: 10000, requestedBy: "Anna" });
      const results = await Promise.allSettled([first(), first(), first()]);
      expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "fulfilled", "rejected"]);
      expect((results.find((result) => result.status === "rejected") as PromiseRejectedResult).reason).toMatchObject({ code: "top_up_cap_reached_ask_old_school" });
    } finally {
      vi.useRealTimers();
    }
    expect(patched).toEqual([3000 + 8000, 3000 + 16000]);
    const bought = await admin.query("SELECT sum(amount_cents)::int AS chf FROM company_os_ai_top_ups WHERE instance_id=$1", [other]);
    expect(bought.rows[0].chf).toBe(20000);
  });

  it("the admin commands register, list, sync and unregister a key; ai-limit-sync refuses without the management key", async () => {
    const box3 = randomUUID();
    await admin.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem','box 3',now())", [tenantId, box3]);
    const database = new URL(url as string);
    database.searchParams.set("options", `-c search_path=${schema}`);
    const run = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
      const env = { ...process.env, DATABASE_URL: database.toString() } as Record<string, string | undefined>;
      delete env.OPENROUTER_MANAGEMENT_KEY;
      execFile(process.execPath, [path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../scripts/company-os-store-admin.mjs"), ...args], { env: env as NodeJS.ProcessEnv }, (error, out, err) =>
        resolve({ code: error ? Number((error as { code?: number }).code ?? 1) : 0, out, err }));
    });
    const hash = "box3hash0123456789abcdef";
    const registered = await run("register-ai-key", "--tenant", tenantId, "--instance", box3, "--hash", hash, "--label", "box 3", "--by", ADMIN);
    expect(registered.code, registered.err).toBe(0);
    expect(JSON.parse(registered.out)).toEqual({ aiKey: { tenantId, instanceId: box3, label: "box 3" } });
    const listed = await run("ai-keys");
    expect(listed.code, listed.err).toBe(0);
    expect(JSON.parse(listed.out).aiKeys).toEqual(expect.arrayContaining([expect.objectContaining({ instanceId: box3, label: "box 3", boxLabel: "box 3", limitUsdCents: null })]));
    expect(listed.out).not.toContain(hash);
    const refused = await run("ai-limit-sync", "--tenant", tenantId, "--instance", box3, "--by", ADMIN);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("type the OpenRouter management key at a hidden prompt first");
    expect((await run("register-ai-key", "--tenant", tenantId, "--instance", box3, "--hash", `sk-or-v1-${"a".repeat(64)}`, "--by", ADMIN)).code).not.toBe(0);
    const removed = await run("unregister-ai-key", "--tenant", tenantId, "--instance", box3, "--by", ADMIN);
    expect(removed.code, removed.err).toBe(0);
    const retired = await admin.query("SELECT key_hash,stopped_at FROM company_os_retired_ai_keys WHERE instance_id=$1", [box3]);
    expect(retired.rows).toEqual([{ key_hash: hash, stopped_at: null }]);
  });

  it("Codex P2 (round 2): two registrations for one box at the same time each retire the key they replace", async () => {
    const box4 = randomUUID();
    await admin.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem','box 4',now())", [tenantId, box4]);
    await registerAiKey(admin, { tenantId, instanceId: box4, keyHash: "box4first0123456789abcd", administrator: ADMIN });
    // a replacement needs the management key (Codex security P2, round 8): a stand-in that stops keys
    const openrouter = { configured: true, get: async () => ({ limitMicro: null, usageMicro: 0, usageMonthlyMicro: 0, limitReset: "monthly" }), setMonthlyLimit: async () => ({}), setLedgerLimit: async () => ({}) };
    const [a, b] = [await connect(), await connect()];
    try {
      // A registers a new key and holds its transaction open; B registers another one meanwhile
      await a.query("BEGIN");
      await registerAiKey(a, { tenantId, instanceId: box4, keyHash: "box4seconda123456789ab", administrator: ADMIN, openrouter });
      const second = inTransaction(b, () => registerAiKey(b, { tenantId, instanceId: box4, keyHash: "box4thirdb0123456789ab", administrator: ADMIN, openrouter }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await a.query("COMMIT");
      await second;
    } finally {
      await a.end();
      await b.end();
    }
    const registered = await admin.query("SELECT key_hash FROM company_os_box_ai_keys WHERE instance_id=$1", [box4]);
    expect(registered.rows).toEqual([{ key_hash: "box4thirdb0123456789ab" }]);
    const retired = await admin.query("SELECT key_hash FROM company_os_retired_ai_keys WHERE instance_id=$1 ORDER BY key_hash", [box4]);
    // both keys that were replaced are on the list to be stopped; none is lost
    expect(retired.rows).toEqual([{ key_hash: "box4first0123456789abcd" }, { key_hash: "box4seconda123456789ab" }]);
  });

  it("Codex P2 (round 2): a key registered again while the day's job is stopping it never brings back the balance that job records as lapsed", async () => {
    const box5 = randomUUID();
    const box6 = randomUUID();
    for (const [box, label] of [[box5, "box 5"], [box6, "box 6"]]) await admin.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem',$3,now())", [tenantId, box, label]);
    const hash = "box5hash0123456789abcdef";
    await admin.query("INSERT INTO company_os_retired_ai_keys(key_hash,tenant_id,instance_id,retired_by,balance_micro,ledger_since) VALUES($1,$2,$3,'test',40000000,now())", [hash, tenantId, box5]);
    const [worker, registrar] = [await connect(), await connect()];
    try {
      // the day's job holds the retired key and stops it; a registration of the same key arrives meanwhile
      await worker.query("BEGIN");
      await worker.query("SELECT 1 FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL FOR UPDATE", [hash]);
      await worker.query("UPDATE company_os_retired_ai_keys SET stopped_at=now() WHERE key_hash=$1", [hash]);
      const registering = inTransaction(registrar, () => registerAiKey(registrar, { tenantId, instanceId: box6, keyHash: hash, administrator: ADMIN }));
      await new Promise((resolve) => setTimeout(resolve, 300));
      await worker.query("COMMIT");
      await registering;
    } finally {
      await worker.end();
      await registrar.end();
    }
    const row = (await admin.query("SELECT balance_micro FROM company_os_box_ai_keys WHERE instance_id=$1", [box6])).rows[0];
    expect(Number(row.balance_micro)).toBe(0);
  });

  it("round 5 review: the same box registering its key while the day's job stops it finds its month closed", async () => {
    const box7 = randomUUID();
    await admin.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem','box 7',now())", [tenantId, box7]);
    const hash = "box7hash0123456789abcdef";
    const now = new Date();
    const month = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
    await admin.query("INSERT INTO company_os_retired_ai_keys(key_hash,tenant_id,instance_id,retired_by,balance_micro,ledger_since,period_month,usage_snapshot_micro) VALUES($1,$2,$3,'test',0,now(),$4,0)", [hash, tenantId, box7, `${month}-01`]);
    const [worker, registrar] = [await connect(), await connect()];
    let outcome;
    try {
      // the day's job holds the box's retired key, stops it and writes its line; the box registers it meanwhile
      await worker.query("BEGIN");
      await worker.query("SELECT 1 FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL FOR UPDATE", [hash]);
      await worker.query("UPDATE company_os_retired_ai_keys SET stopped_at=now() WHERE key_hash=$1", [hash]);
      await worker.query("INSERT INTO company_os_ai_audit(id,tenant_id,instance_id,action,actor,detail) VALUES($1,$2,$3,'ai_key_stopped','test',$4)", [randomUUID(), tenantId, box7, JSON.stringify({ ledger: true, periodMonth: month })]);
      const registering = inTransaction(registrar, () => registerAiKey(registrar, { tenantId, instanceId: box7, keyHash: hash, administrator: ADMIN, now })).then(() => "registered", (error) => error.code);
      await new Promise((resolve) => setTimeout(resolve, 300));
      await worker.query("COMMIT");
      outcome = await registering;
    } finally {
      await worker.end();
      await registrar.end();
    }
    expect(outcome).toBe("ai_key_month_closed");
    expect((await admin.query("SELECT 1 FROM company_os_box_ai_keys WHERE instance_id=$1", [box7])).rowCount).toBe(0);
  });
});
