import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assignPlan, definePlan, planList, setPlanFunction, setVatRate } from "@/lib/companyOs/boxPlans.mjs";
import { registerAiKey, topUpByBox, topUpOffer } from "@/lib/companyOs/aiAllowance.mjs";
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
  const openrouter = (refuse = false) => ({
    setMonthlyLimit: async (_hash: string, usdCents: number) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      if (refuse) throw Object.assign(new Error("openrouter_answered_500"), { code: "openrouter_answered_500" });
      limits.push(usdCents);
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
  });

  afterAll(async () => {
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
});
