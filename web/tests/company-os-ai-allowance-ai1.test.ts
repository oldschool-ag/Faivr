import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({ pool: null as unknown as import("pg").Pool }));
vi.mock("@/lib/postgres", () => ({ getPgPool: () => holder.pool }));

import { addPackageToBundle, issueEnrolmentCode, upsertBundle } from "@/lib/companyOs/privateStore";
import { addInvoiceLine, assignPlan, definePlan, endPlan, invoiceLines, markBox, planList, setBundleKind, setPlanFunction, setVatRate } from "@/lib/companyOs/boxPlans.mjs";
import { aiKeys, monthLabelOf, registerAiKey, syncAiLimit, topUpByBox, unregisterAiKey } from "@/lib/companyOs/aiAllowance.mjs";
import { openRouterKeys } from "@/lib/companyOs/openrouterKeys.mjs";
import { grantSubscriptionByOrder } from "@/lib/companyOs/subscriptionOrders.mjs";
import { enrol, storeAiTopUp, storePlan } from "@/app/api/company-os/v1/storeHandlers";
import { GET as aiAllowanceCron } from "@/app/api/cron/ai-allowance/route";
import { createStoreDb, ed25519Pair, envelope, signedRequest, type Appliance } from "./helpers/companyOsStoreDb";
import { assertSafeMigration } from "../scripts/run-store-migrations.mjs";

/**
 * AI1 (CEO, 30 Nov 2026): a client box's AI allowance is the USD allowance of its plan's workflows
 * (each whole, every month it runs) plus the month's top-ups; the store sets the box's OpenRouter
 * key limit to it (the hard stop), and the box's administrator tops up inside the box at the plan's
 * rate, on the month's invoice, at most the plan's cap without Old School's yes. OpenRouter is a stub
 * here: no request leaves the store.
 */

const ADMIN = "bernd (CEO)";
const PLAN = "truchsess";
const MANAGEMENT_KEY = "sk-or-v1-management-SENTINEL-0123456789abcdef";
const HASH = "box1hash0123456789abcdef";
const CRON = "cron-secret-for-the-test";
const DECEMBER = new Date("2026-12-10T12:00:00.000Z");

type Remote = { limit: number | null; limit_reset: string | null };

describe("AI1 store: the box's AI allowance, its key limit and top-ups", () => {
  let appliance: Appliance;
  let tenantId: string;
  let remote: Map<string, Remote>;
  let usage: Map<string, number>;
  let monthly: Map<string, number>;
  let calls: Array<{ method: string; url: string; body: unknown; authorization: string | null }>;
  let openRouterDown: false | "500" | "unreachable" | "patch";

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(DECEMBER);
    holder.pool = createStoreDb().pool;
    remote = new Map();
    usage = new Map();
    monthly = new Map();
    calls = [];
    openRouterDown = false;
    vi.stubEnv("OPENROUTER_MANAGEMENT_KEY", MANAGEMENT_KEY);
    vi.stubEnv("OPENROUTER_API_BASE", "");
    vi.stubEnv("CRON_SECRET", CRON);
    vi.stubGlobal("fetch", vi.fn(async (url: string | URL, init?: RequestInit) => {
      const address = String(url);
      const match = /^https:\/\/openrouter\.ai\/api\/v1\/keys\/([A-Za-z0-9_-]+)$/.exec(address);
      if (!match) throw new Error(`no request may leave the store here: ${address}`);
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url: address, body, authorization: new Headers(init?.headers).get("authorization") });
      if (openRouterDown === "unreachable") throw new TypeError("fetch failed");
      if (openRouterDown === "patch" && method === "PATCH") return new Response("{}", { status: 500 });
      if (openRouterDown === "500") return new Response(JSON.stringify({ error: { message: `bad key ${MANAGEMENT_KEY}` } }), { status: 500 });
      const key = remote.get(match[1]);
      if (!key) return new Response("{}", { status: 404 });
      if (method === "PATCH") Object.assign(key, body);
      return Response.json({ data: { ...key, usage: usage.get(match[1]) ?? 0, usage_monthly: monthly.get(match[1]) ?? 0, disabled: false } });
    }));
    for (const [id, name] of [["customers", "Customers"], ["product-management", "Product management"]]) {
      await upsertBundle({ id, name, description: `${name} workflow.`, stripePriceId: null, polarProductId: null, monthlyPriceCents: 17900 });
      await setBundleKind(holder.pool, { bundleId: id, kind: "workflow", aiAllowanceUsd: "30", administrator: ADMIN });
    }
    await addPackageToBundle("customers", "faivr.agent.penn").catch(() => undefined);
    const issued = await issueEnrolmentCode({ label: "Office box", createdBy: "store-admin" });
    tenantId = issued.tenantId;
    appliance = { tenantId, instanceId: "", keyId: "", keys: ed25519Pair() };
    const response = await enrol(new NextRequest("https://store.faivr.test/api/company-os/v1/enrol", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enrolmentCode: issued.code, appliancePublicKeyPem: appliance.keys.publicPem, label: "Muster AG office" }) }));
    const enrolled = (await response.json()) as Record<string, string>;
    appliance.instanceId = enrolled.instanceId;
    appliance.keyId = enrolled.keyId;
    await setVatRate(holder.pool, { from: "2024-01-01", percent: "8.1", administrator: ADMIN });
    // CEO's answers of 30 Nov: top-ups of CHF 20, 50 or 100, at most CHF 200 per box per month; the rate is his (0.80 here)
    await definePlan(holder.pool, { id: PLAN, name: "Truchsess box", boxChf: "100", earlyBirdCustomers: 0, earlyBirdPercent: "0", earlyBirdNote: null, topUpUsdPerChf: "0.8", topUpChoicesChf: "20,50,100", topUpCapChf: "200", freeMonths: 0, pricesExcludeVat: true, includes: ["Setup in our office"], administrator: ADMIN });
    await setPlanFunction(holder.pool, { planId: PLAN, bundleId: "customers", granted: true, administrator: ADMIN });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await holder.pool.end();
  });

  const assign = (instanceId = appliance.instanceId, extra: Record<string, unknown> = {}) =>
    assignPlan(holder.pool, { tenantId, instanceId, planId: PLAN, startsOn: "2026-12-01", administrator: ADMIN, now: new Date("2026-11-30T12:00:00.000Z"), ...extra });
  const register = (hash = HASH, instanceId = appliance.instanceId) => {
    remote.set(hash, remote.get(hash) ?? { limit: 5, limit_reset: null });
    return registerAiKey(holder.pool, { tenantId, instanceId, keyHash: hash, label: "box 1", administrator: ADMIN });
  };
  const sync = () => syncAiLimit(holder.pool, { tenantId, instanceId: appliance.instanceId, openrouter: openRouterKeys() });
  const bodies = new Map<string, Record<string, unknown>>();
  const topUp = async (amountChfCents: number, idempotencyKey = `ai-top-up-${randomUUID()}`) => {
    // the box sends the same request again under the same key (a retry), body and all
    const body = bodies.get(idempotencyKey) ?? envelope(appliance, { amountChfCents, requestedBy: "Anna Muster (administrator)", idempotencyKey });
    bodies.set(idempotencyKey, body);
    const response = await storeAiTopUp(signedRequest(appliance, "POST", "/api/company-os/v1/store/ai-top-up", body, { idempotencyKey }));
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  // AI1 ledger: the box says it can show its top-up balance (store/plan?ai=ledger)
  const ledger = async () => expect((await storePlan(signedRequest(appliance, "GET", "/api/company-os/v1/store/plan?ai=ledger"))).status).toBe(200);
  const plan = async () => (await (await storePlan(signedRequest(appliance, "GET", "/api/company-os/v1/store/plan"))).json()) as { aiAllowance: Record<string, unknown> };
  const recorded = async () => ({
    lines: (await holder.pool.query("SELECT kind,amount_cents,allowance_usd_cents FROM company_os_invoice_items ORDER BY created_at")).rows,
    topUps: (await holder.pool.query("SELECT amount_cents,usd_cents,usd_cents_per_chf,requested_by,limit_usd_cents_after FROM company_os_ai_top_ups ORDER BY created_at")).rows,
    audit: (await holder.pool.query("SELECT action,actor,detail FROM company_os_ai_audit ORDER BY created_at")).rows,
  });

  it("sets the key limit to the workflows' allowances: Customers USD 30, with a second workflow USD 60, reset monthly", async () => {
    await assign();
    await register();
    expect(await sync()).toEqual({ state: "set", month: "2026-12", limitUsdCents: 3000 });
    expect(remote.get(HASH)).toEqual({ limit: 30, limit_reset: "monthly" });
    await grantSubscriptionByOrder(holder.pool, { tenantId, instanceId: appliance.instanceId, bundleId: "product-management", startsOn: "2026-12-05", administrator: ADMIN, now: DECEMBER });
    expect(await sync()).toMatchObject({ state: "set", limitUsdCents: 6000 });
    expect(remote.get(HASH)).toEqual({ limit: 60, limit_reset: "monthly" });
    // nothing changed: OpenRouter is only read
    calls = [];
    expect(await sync()).toMatchObject({ state: "unchanged", limitUsdCents: 6000 });
    expect(calls.map((call) => call.method)).toEqual(["GET"]);
    expect(calls[0].authorization).toBe(`Bearer ${MANAGEMENT_KEY}`);
    expect((await recorded()).audit.map((row) => [row.action, row.detail.limitUsdCents])).toEqual([["ai_key_registered", undefined], ["ai_limit_set", 3000], ["ai_limit_set", 6000]]);
  });

  it("a CHF 50 top-up at 0.80 gives USD 40: one invoice line this month, the record, and the key's new limit in one step", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const answer = await topUp(5000);
    expect(answer.status, JSON.stringify(answer.body)).toBe(201);
    expect(answer.body).toEqual({ month: "2026-12", amountChfCents: 5000, usdCents: 4000, allowanceUsdCents: 7000, topUpBalanceUsdCents: 0 });
    expect(remote.get(HASH)).toEqual({ limit: 70, limit_reset: null });
    const { lines, topUps, audit } = await recorded();
    expect(lines).toEqual([{ kind: "ai_top_up", amount_cents: 5000, allowance_usd_cents: 4000 }]);
    expect(topUps).toEqual([{ amount_cents: 5000, usd_cents: 4000, usd_cents_per_chf: 80, requested_by: "in the box: Anna Muster (administrator)", limit_usd_cents_after: 7000 }]);
    expect(audit.at(-1)).toMatchObject({ action: "ai_top_up", actor: "in the box: Anna Muster (administrator)" });
    // the December invoice carries it, with VAT, in the month it was bought
    const december = await invoiceLines(holder.pool, { month: "2026-12", tenantId, instanceId: appliance.instanceId });
    expect(december.filter((line) => line.line === "ai_top_up").map((line) => line.amountCents)).toEqual([5000]);
    expect(december.find((line) => line.line === "vat")?.amountCents).toBe(Math.round(((10000 + 17900 + 5000) * 810) / 10000));
  });

  it("a top-up OpenRouter refuses leaves nothing recorded, and the box may try again with the same request", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const key = "ai-top-up-retry-1";
    openRouterDown = "patch";
    const refused = await topUp(2000, key);
    expect(refused.status).toBe(502);
    expect(refused.body).toEqual({ error: "openrouter_answered_500" });
    openRouterDown = "unreachable";
    expect((await topUp(2000, key)).body).toEqual({ error: "openrouter_unreachable" });
    expect(await recorded()).toMatchObject({ lines: [], topUps: [] });
    expect((await recorded()).audit.map((row) => row.action)).not.toContain("ai_top_up");
    expect(remote.get(HASH)?.limit).toBe(30);
    openRouterDown = false;
    const retried = await topUp(2000, key);
    expect(retried.status).toBe(201);
    // the same request again is answered from the first, not bought twice
    expect((await topUp(2000, key)).body).toEqual(retried.body);
    expect((await recorded()).topUps).toHaveLength(1);
  });

  it("offers only the plan's amounts, at most CHF 200 a month; above that the box is told to ask Old School, whose own top-up still goes", async () => {
    await assign();
    await register();
    await ledger();
    expect((await topUp(3000)).body).toEqual({ error: "top_up_amount_not_offered" });
    expect((await topUp(10000)).status).toBe(201);
    expect((await plan()).aiAllowance.topUp).toEqual({ month: "2026-12", leftChfCents: 10000, choices: [{ chfCents: 2000, usdCents: 1600, allowed: true }, { chfCents: 5000, usdCents: 4000, allowed: true }, { chfCents: 10000, usdCents: 8000, allowed: true }] });
    expect((await topUp(10000)).status).toBe(201);
    const capped = await topUp(2000);
    expect(capped).toEqual({ status: 409, body: { error: "top_up_cap_reached_ask_old_school" } });
    expect((await plan()).aiAllowance.topUp).toMatchObject({ leftChfCents: 0, choices: [{ allowed: false }, { allowed: false }, { allowed: false }] });
    // Old School's yes: the administrator adds the line, and the limit follows (ai-limit-sync, or the day's sync)
    await addInvoiceLine(holder.pool, { tenantId, instanceId: appliance.instanceId, month: "2026-12", kind: "ai-top-up", amountChf: "100", administrator: ADMIN });
    expect(await sync()).toMatchObject({ state: "set", limitUsdCents: 3000 + 8000 * 3 });
    // the cap is the plan's, per month: January starts again
    vi.setSystemTime(new Date("2027-01-03T09:00:00.000Z"));
    expect((await plan()).aiAllowance.topUp).toMatchObject({ month: "2027-01", leftChfCents: 20000 });
  });

  it("CEO decision (20:15Z): at the plan's rate of CHF 1 = USD 1, each amount the box offers buys the same in USD, from the plan", async () => {
    await definePlan(holder.pool, { id: PLAN, name: "Truchsess box", boxChf: "100", earlyBirdCustomers: 0, earlyBirdPercent: "0", earlyBirdNote: null, topUpUsdPerChf: "1", freeMonths: 0, pricesExcludeVat: true, includes: ["Setup in our office"], administrator: ADMIN });
    await assign();
    await register();
    await ledger();
    await sync();
    // define-plan without the top-up options keeps the amounts and cap the plan had
    expect((await plan()).aiAllowance.topUp).toEqual({ month: "2026-12", leftChfCents: 20000, choices: [{ chfCents: 2000, usdCents: 2000, allowed: true }, { chfCents: 5000, usdCents: 5000, allowed: true }, { chfCents: 10000, usdCents: 10000, allowed: true }] });
    expect((await topUp(5000)).body).toEqual({ month: "2026-12", amountChfCents: 5000, usdCents: 5000, allowanceUsdCents: 8000, topUpBalanceUsdCents: 0 });
    expect(remote.get(HASH)).toEqual({ limit: 80, limit_reset: null });
  });

  it("never touches Old School's own box or a test box: no limit, no top-up, nothing offered", async () => {
    await markBox(holder.pool, { tenantId, instanceId: appliance.instanceId, as: "old-school", administrator: ADMIN });
    await assign();
    await register();
    calls = [];
    expect(await sync()).toEqual({ state: "marked" });
    expect((await topUp(2000)).body).toEqual({ error: "top_up_not_for_this_box" });
    expect((await plan()).aiAllowance).toMatchObject({ managed: false, topUp: null });
    expect(calls).toEqual([]);
    expect(remote.get(HASH)).toEqual({ limit: 5, limit_reset: null });
    expect((await recorded()).lines).toEqual([]);
  });

  it("leaves an office box's key as Old School made it until its plan starts, and stops the key after its plan ended", async () => {
    vi.setSystemTime(new Date("2026-11-20T10:00:00.000Z"));
    await holder.pool.query("UPDATE company_os_instance_keys SET not_before=$1", [new Date("2026-11-01T00:00:00.000Z")]);
    const assigned = await assign();
    await register();
    expect(await sync()).toEqual({ state: "no_plan" });
    expect((await topUp(2000)).body).toEqual({ error: "top_up_not_for_this_box" });
    expect((await plan()).aiAllowance).toMatchObject({ managed: false, topUp: null });
    vi.setSystemTime(DECEMBER);
    expect(await sync()).toMatchObject({ state: "set", limitUsdCents: 3000 });
    expect((await plan()).aiAllowance).toMatchObject({ managed: true });
    await endPlan(holder.pool, { boxPlanId: assigned.boxPlanId, graceDays: 0, administrator: ADMIN, reason: "contract ends", now: new Date("2026-12-20T00:00:00.000Z") });
    // the month it ended keeps its allowance; the month after, the key stops
    expect(await sync()).toMatchObject({ limitUsdCents: 3000 });
    vi.setSystemTime(new Date("2027-01-02T00:30:00.000Z"));
    expect(await sync()).toEqual({ state: "stopped", month: "2027-01", limitUsdCents: 0 });
    expect(remote.get(HASH)).toEqual({ limit: 0, limit_reset: "monthly" });
  });

  it("registers a key's hash only, for one box; the list never shows a key or a hash", async () => {
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: randomUUID(), keyHash: HASH, administrator: ADMIN })).rejects.toMatchObject({ code: "box_not_enrolled" });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: "sk-or-v1 with spaces", administrator: ADMIN })).rejects.toMatchObject({ code: "ai_key_hash_invalid" });
    await register();
    const other = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem','box 2',now())", [tenantId, other]);
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: other, keyHash: HASH, administrator: ADMIN })).rejects.toMatchObject({ code: "ai_key_registered_for_another_box" });
    const listed = await aiKeys(holder.pool);
    expect(listed).toEqual([expect.objectContaining({ tenantId, instanceId: appliance.instanceId, label: "box 1", boxLabel: "Muster AG office", limitUsdCents: null, ledger: false, topUpBalanceUsdCents: null })]);
    expect(JSON.stringify(listed)).not.toContain(HASH);
  });

  it("the day's job needs the cron secret, syncs every registered box, and answers with counts only", async () => {
    await assign();
    await register();
    const unauthorized = await aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance"));
    expect(unauthorized.status).toBe(401);
    const response = await aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance", { headers: { authorization: `Bearer ${CRON}` } }));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ set: 1, unchanged: 0, stopped: 0, marked: 0, no_plan: 0, no_key: 0, retired: 0, failed: 0 });
    expect(remote.get(HASH)).toEqual({ limit: 30, limit_reset: "monthly" });
    openRouterDown = "500";
    await grantSubscriptionByOrder(holder.pool, { tenantId, instanceId: appliance.instanceId, bundleId: "product-management", startsOn: "2026-12-05", administrator: ADMIN, now: DECEMBER });
    const failed = await aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance", { headers: { authorization: `Bearer ${CRON}` } }));
    expect(await failed.json()).toMatchObject({ failed: 1 });
    vi.stubEnv("OPENROUTER_MANAGEMENT_KEY", "");
    expect((await aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance", { headers: { authorization: `Bearer ${CRON}` } }))).status).toBe(503);
  });

  it("never puts the management key in an answer, a log, the database or an error", async () => {
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) vi.spyOn(console, level).mockImplementation((...args: unknown[]) => { logged.push(args.map(String).join(" ")); });
    await assign();
    await register();
    const answers: unknown[] = [];
    for (const mode of ["500", "unreachable", false] as const) {
      openRouterDown = mode;
      answers.push((await topUp(2000)).body);
      answers.push(await sync().catch((error: Error) => ({ name: error.name, message: error.message, code: (error as Error & { code?: string }).code })));
      answers.push(await (await aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance", { headers: { authorization: `Bearer ${CRON}` } }))).json());
    }
    answers.push(await plan());
    const stored = JSON.stringify([(await recorded()), (await holder.pool.query("SELECT * FROM company_os_idempotency")).rows, (await holder.pool.query("SELECT * FROM company_os_plan_audit")).rows]);
    for (const text of [JSON.stringify(answers), logged.join("\n"), stored]) {
      expect(text).not.toContain("SENTINEL");
      expect(text).not.toContain(HASH);
    }
  });

  it("refuses a top-up request that is not the box's own or not well formed", async () => {
    await assign();
    await register();
    const other = { ...appliance, instanceId: randomUUID() };
    const body = envelope(other, { amountChfCents: 2000, requestedBy: "x" });
    expect((await storeAiTopUp(signedRequest(appliance, "POST", "/api/company-os/v1/store/ai-top-up", body, { idempotencyKey: body.idempotencyKey as string }))).status).toBe(403);
    for (const extra of [{ amountChfCents: 20.5, requestedBy: "x" }, { amountChfCents: 2000, requestedBy: "a\nb" }, { amountChfCents: 2000, requestedBy: "x", limit: 999 }]) {
      const bad = envelope(appliance, extra);
      expect((await storeAiTopUp(signedRequest(appliance, "POST", "/api/company-os/v1/store/ai-top-up", bad, { idempotencyKey: bad.idempotencyKey as string }))).status).toBe(400);
    }
    expect((await recorded()).lines).toEqual([]);
  });

  it("security review: a name the database refuses never leaves the key's limit raised, and control characters are refused", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const nul = envelope(appliance, { amountChfCents: 10000, requestedBy: "x\u0000" });
    expect((await storeAiTopUp(signedRequest(appliance, "POST", "/api/company-os/v1/store/ai-top-up", nul, { idempotencyKey: nul.idempotencyKey as string }))).status).toBe(400);
    expect(remote.get(HASH)?.limit).toBe(30);
    // any failure after OpenRouter took the new limit puts the old one back
    const failing = { ...openRouterKeys(), setMonthlyLimit: openRouterKeys().setMonthlyLimit };
    const client = { query: async (sql: string, values?: unknown[]) => {
      if (/INSERT INTO company_os_invoice_items/.test(sql)) throw new Error("the database refused the line");
      return holder.pool.query(sql, values);
    } };
    await expect(topUpByBox(client, { tenantId, instanceId: appliance.instanceId, amountChfCents: 10000, requestedBy: "Anna", openrouter: failing })).rejects.toThrow("the database refused the line");
    expect(remote.get(HASH)).toEqual({ limit: 30, limit_reset: null });
  });

  it("security review: refuses a key in place of its hash, so no key is ever stored or sent in a path", async () => {
    for (const key of [`sk-or-v1-${"a".repeat(64)}`, MANAGEMENT_KEY]) {
      await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: key, administrator: ADMIN })).rejects.toMatchObject({ code: "ai_key_hash_invalid" });
    }
    expect((await holder.pool.query("SELECT count(*)::int AS n FROM company_os_box_ai_keys")).rows[0].n).toBe(0);
  });

  it("security review: a top-up bought in the box is never recorded as Old School's administrator", async () => {
    await assign();
    await register();
    await ledger();
    expect((await topUp(2000)).status).toBe(201);
    const line = (await holder.pool.query("SELECT created_by FROM company_os_invoice_items")).rows[0];
    const audit = (await holder.pool.query("SELECT administrator FROM company_os_plan_audit WHERE action='invoice_line_added'")).rows[0];
    const record = (await holder.pool.query("SELECT requested_by FROM company_os_ai_top_ups")).rows[0];
    for (const who of [line.created_by, audit.administrator, record.requested_by]) expect(who).toBe("in the box: Anna Muster (administrator)");
  });

  it("review: a replaced key is stopped (limit 0) at once (Codex security P2, round 8), and the new one gets the allowance", async () => {
    await assign();
    await register();
    await sync();
    const NEW = "box1newhash0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, label: "box 1", administrator: ADMIN, openrouter: openRouterKeys() });
    expect(remote.get(HASH)).toEqual({ limit: 0, limit_reset: "monthly" });
    const response = await aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance", { headers: { authorization: `Bearer ${CRON}` } }));
    expect(await response.json()).toMatchObject({ set: 1, retired: 0, failed: 0 });
    expect(remote.get(NEW)).toEqual({ limit: 30, limit_reset: "monthly" });
    // stopped once: the next day's run leaves it alone
    calls = [];
    await aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance", { headers: { authorization: `Bearer ${CRON}` } }));
    expect(calls.filter((call) => call.url.endsWith(HASH))).toEqual([]);
  });

  it("review: a re-enrolled box takes its key along: unregister, then register on the new box id (not stopped)", async () => {
    await assign();
    await register();
    await sync();
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN });
    expect(await aiKeys(holder.pool)).toEqual([]);
    const reEnrolled = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 1 again',now())", [tenantId, reEnrolled]);
    await registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN });
    const response = await aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance", { headers: { authorization: `Bearer ${CRON}` } }));
    expect(await response.json()).toMatchObject({ retired: 0 });
    expect(remote.get(HASH)?.limit).not.toBe(0);
    await expect(unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN })).rejects.toMatchObject({ code: "ai_key_not_registered" });
  });

  it("review: a plan that ends on the 1st at 14:00 runs no day in that month: no top-up offered, and the key stops", async () => {
    const assigned = await assign();
    await register();
    await sync();
    await endPlan(holder.pool, { boxPlanId: assigned.boxPlanId, graceDays: 0, administrator: ADMIN, reason: "contract ends", now: new Date("2027-01-01T14:00:00.000Z") });
    vi.setSystemTime(new Date("2027-01-10T09:00:00.000Z"));
    expect((await plan()).aiAllowance).toMatchObject({ managed: false, topUp: null });
    expect((await topUp(2000)).body).toEqual({ error: "top_up_not_for_this_box" });
    expect(await sync()).toMatchObject({ state: "stopped", limitUsdCents: 0 });
    expect(remote.get(HASH)?.limit).toBe(0);
  });

  it("review: a key registered after the box's plan ended is stopped too (not left as Old School made it)", async () => {
    const assigned = await assign();
    await endPlan(holder.pool, { boxPlanId: assigned.boxPlanId, graceDays: 0, administrator: ADMIN, reason: "contract ends", now: new Date("2026-12-05T00:00:00.000Z") });
    vi.setSystemTime(new Date("2027-01-10T09:00:00.000Z"));
    await register();
    expect(await sync()).toMatchObject({ state: "stopped", limitUsdCents: 0 });
  });

  it("review: a change of plan in the month keeps one allowance per workflow (USD 30, not 60)", async () => {
    await definePlan(holder.pool, { id: "second", name: "Second", boxChf: "100", earlyBirdCustomers: 0, earlyBirdPercent: "0", earlyBirdNote: null, topUpUsdPerChf: "1", freeMonths: 0, pricesExcludeVat: true, includes: ["Support"], administrator: ADMIN });
    await setPlanFunction(holder.pool, { planId: "second", bundleId: "customers", granted: true, administrator: ADMIN });
    const first = await assign();
    await endPlan(holder.pool, { boxPlanId: first.boxPlanId, graceDays: 0, administrator: ADMIN, reason: "change of plan", now: new Date("2026-12-15T00:00:00.000Z") });
    await assignPlan(holder.pool, { tenantId, instanceId: appliance.instanceId, planId: "second", startsOn: "2026-12-15", administrator: ADMIN, now: new Date("2026-12-15T00:00:00.000Z") });
    vi.setSystemTime(new Date("2026-12-20T09:00:00.000Z"));
    await register();
    expect(await sync()).toMatchObject({ state: "set", limitUsdCents: 3000 });
  });

  it("review: a bad hash is a bad hash (400), and a key OpenRouter no longer knows is not found (404), not 'unreachable'", async () => {
    const keys = openRouterKeys();
    await expect(keys.get("sk-or-v1-not-a-hash-at-all")).rejects.toMatchObject({ code: "ai_key_hash_invalid", status: 400 });
    expect(calls).toEqual([]);
    await assign();
    await register();
    await ledger();
    remote.delete(HASH);
    const answer = await topUp(2000);
    expect(answer).toEqual({ status: 404, body: { error: "openrouter_answered_404" } });
  });

  const cron = (authorization?: string) => aiAllowanceCron(new NextRequest("https://store.faivr.test/api/cron/ai-allowance", authorization ? { headers: { authorization } } : {}));
  const keyRow = async () => (await holder.pool.query("SELECT limit_usd_cents FROM company_os_box_ai_keys WHERE instance_id=$1", [appliance.instanceId])).rows[0]?.limit_usd_cents ?? null;

  it("tests review: a limit OpenRouter refuses in the sync is not recorded as set", async () => {
    await assign();
    await register();
    openRouterDown = "patch";
    await expect(sync()).rejects.toMatchObject({ code: "openrouter_answered_500" });
    expect(await keyRow()).toBeNull();
    expect((await recorded()).audit.map((row) => row.action)).not.toContain("ai_limit_set");
  });

  it("tests review: a key with the right amount but no monthly reset is set again", async () => {
    await assign();
    remote.set(HASH, { limit: 30, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    expect(await sync()).toMatchObject({ state: "set", limitUsdCents: 3000 });
    expect(remote.get(HASH)).toEqual({ limit: 30, limit_reset: "monthly" });
  });

  it("tests review: define-plan lists the top-up amounts and cap, keeps them when left out, and refuses wrong ones", async () => {
    expect((await planList(holder.pool)).find((row: { id: string }) => row.id === PLAN)).toMatchObject({ topUpChoicesChfCents: [2000, 5000, 10000], topUpCapChfCents: 20000, topUpUsdCentsPerChf: 80 });
    const base = { id: PLAN, name: "Truchsess box", boxChf: "100", earlyBirdCustomers: 0, earlyBirdPercent: "0", earlyBirdNote: null, topUpUsdPerChf: "0.8", freeMonths: 0, pricesExcludeVat: true, includes: ["Setup in our office"], administrator: ADMIN };
    await definePlan(holder.pool, base);
    expect((await planList(holder.pool)).find((row: { id: string }) => row.id === PLAN)).toMatchObject({ topUpChoicesChfCents: [2000, 5000, 10000], topUpCapChfCents: 20000 });
    for (const choices of ["0", "-20", "1,2,3,4,5,6,7", "abc"]) await expect(definePlan(holder.pool, { ...base, topUpChoicesChf: choices })).rejects.toBeTruthy();
    await expect(definePlan(holder.pool, { ...base, topUpCapChf: "-1" })).rejects.toBeTruthy();
    await definePlan(holder.pool, { ...base, topUpChoicesChf: "50,20,20", topUpCapChf: "150" });
    expect((await planList(holder.pool)).find((row: { id: string }) => row.id === PLAN)).toMatchObject({ topUpChoicesChfCents: [2000, 5000], topUpCapChfCents: 15000 });
  });

  it("tests review: a box keeps the top-up rate it got with its plan (like its box price); amounts and cap follow the plan", async () => {
    await assign();
    await register();
    await ledger();
    await definePlan(holder.pool, { id: PLAN, name: "Truchsess box", boxChf: "100", earlyBirdCustomers: 0, earlyBirdPercent: "0", earlyBirdNote: null, topUpUsdPerChf: "1", topUpChoicesChf: "20", topUpCapChf: "40", freeMonths: 0, pricesExcludeVat: true, includes: ["Setup in our office"], administrator: ADMIN });
    expect((await plan()).aiAllowance.topUp).toEqual({ month: "2026-12", leftChfCents: 4000, choices: [{ chfCents: 2000, usdCents: 1600, allowed: true }] });
  });

  it("tests review: the day's job refuses a wrong secret and any call when no secret is set", async () => {
    await assign();
    await register();
    expect((await cron("Bearer not-the-secret")).status).toBe(401);
    vi.stubEnv("CRON_SECRET", "");
    expect((await cron("Bearer undefined")).status).toBe(401);
    vi.stubEnv("CRON_SECRET", undefined);
    expect(process.env.CRON_SECRET).toBeUndefined();
    expect((await cron("Bearer undefined")).status).toBe(401);
    expect((await cron("Bearer ")).status).toBe(401);
    expect(remote.get(HASH)).toEqual({ limit: 5, limit_reset: null });
  });

  it("tests review: one box's failure never stops the others, and each state is counted", async () => {
    await assign();
    await register("brokenhash0123456789ab");
    remote.delete("brokenhash0123456789ab");
    const boxes: string[] = [];
    for (const [label, hash] of [["good", "goodhash0123456789abcd"], ["marked", "markhash0123456789abcd"], ["no plan", "noplanhash0123456789ab"]]) {
      const instanceId = randomUUID();
      boxes.push(instanceId);
      await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k','pem',$3,now())", [tenantId, instanceId, label]);
      if (label === "marked") await markBox(holder.pool, { tenantId, instanceId, as: "test", administrator: ADMIN });
      if (label !== "no plan") await assign(instanceId);
      await register(hash, instanceId);
    }
    expect(await (await cron(`Bearer ${CRON}`)).json()).toEqual({ set: 1, unchanged: 0, stopped: 0, marked: 1, no_plan: 1, no_key: 0, retired: 0, failed: 1 });
    expect(remote.get("goodhash0123456789abcd")).toEqual({ limit: 30, limit_reset: "monthly" });
    expect(remote.get("markhash0123456789abcd")).toEqual({ limit: 5, limit_reset: null });
  });

  it("tests review: another month's plan answer offers no top-up; the key row keeps the limit after a top-up", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const january = (await (await storePlan(signedRequest(appliance, "GET", "/api/company-os/v1/store/plan?month=2027-01"))).json()) as { aiAllowance: Record<string, unknown> };
    expect(january.aiAllowance).toMatchObject({ managed: true, topUp: null });
    expect((await topUp(2000)).status).toBe(201);
    expect(await keyRow()).toBe(3000 + 1600);
    expect((await aiKeys(holder.pool))[0].limitUsdCents).toBe(4600);
  });

  it("tests review: registering refuses a revoked box; registering the same key again keeps the stored limit (Codex P2, round 3); a test box is not touched", async () => {
    await assign();
    await register();
    await sync();
    expect(await keyRow()).toBe(3000);
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    expect(await keyRow()).toBe(3000);
    const revoked = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at,revoked_at) VALUES($1,$2,'k','pem','gone',now(),now())", [tenantId, revoked]);
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: revoked, keyHash: "otherhash0123456789ab", administrator: ADMIN })).rejects.toMatchObject({ code: "box_not_enrolled" });
    await markBox(holder.pool, { tenantId, instanceId: appliance.instanceId, as: "test", administrator: ADMIN });
    expect(await sync()).toEqual({ state: "marked" });
    expect((await topUp(2000)).body).toEqual({ error: "top_up_not_for_this_box" });
  });

  it("Codex P1: when the request's 'done' note fails after the purchase, the same request again returns the first answer and buys nothing", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const original = holder.pool.query.bind(holder.pool);
    let failed = false;
    const spy = vi.spyOn(holder.pool, "query").mockImplementation(((sql: unknown, values?: unknown) => {
      // only the note idempotent() writes after the purchase (the purchase's own note says status='processing')
      if (!failed && typeof sql === "string" && sql.startsWith("UPDATE company_os_idempotency SET status='completed'") && !sql.includes("status='processing'")) {
        failed = true;
        return Promise.reject(new Error("connection lost"));
      }
      return original(sql as string, values as unknown[]);
    }) as typeof holder.pool.query);
    const key = "ai-top-up-p1";
    const first = await topUp(2000, key);
    spy.mockRestore();
    expect(failed).toBe(true);
    expect(first.status).not.toBe(201);
    const again = await topUp(2000, key);
    expect(again).toEqual({ status: 201, body: { month: "2026-12", amountChfCents: 2000, usdCents: 1600, allowanceUsdCents: 4600, topUpBalanceUsdCents: 0 } });
    expect((await recorded()).topUps).toHaveLength(1);
    expect((await recorded()).lines).toHaveLength(1);
  });

  it("Codex P2: a key registered again while the day's job holds the stale list of retired keys is not stopped", async () => {
    await assign();
    await register();
    await sync();
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN });
    const original = holder.pool.connect.bind(holder.pool);
    let raced = false;
    vi.spyOn(holder.pool, "connect").mockImplementation((async () => {
      const client = await original();
      const query = client.query.bind(client);
      client.query = (async (sql: string, values?: unknown[]) => {
        const result = await query(sql, values);
        if (!raced && /FROM company_os_retired_ai_keys WHERE stopped_at IS NULL/.test(sql)) {
          raced = true;
          await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
        }
        return result;
      }) as typeof client.query;
      return client;
    }) as typeof holder.pool.connect);
    calls = [];
    const counts = await (await cron(`Bearer ${CRON}`)).json();
    expect(raced).toBe(true);
    expect(counts).toMatchObject({ retired: 0 });
    expect(calls.filter((call) => call.method === "PATCH" && (call.body as { limit: number }).limit === 0)).toEqual([]);
  });

  it("Codex P2 (round 3): a marked box's replaced key is never stopped by the day's job; it is stopped once the mark is gone", async () => {
    await markBox(holder.pool, { tenantId, instanceId: appliance.instanceId, as: "old-school", administrator: ADMIN });
    await assign();
    await register();
    await register("box1replacement0123456789");
    calls = [];
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 0, marked: 2 });
    expect(calls.filter((call) => call.method === "PATCH")).toEqual([]);
    expect(remote.get(HASH)).toEqual({ limit: 5, limit_reset: null });
    await markBox(holder.pool, { tenantId, instanceId: appliance.instanceId, as: "client", administrator: ADMIN });
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect(remote.get(HASH)).toEqual({ limit: 0, limit_reset: "monthly" });
  });

  // AI1 ledger (CEO, 1 Dec): top-ups carry over until used; the allowance is used first; at the contract's
  // end the rest lapses to Old School, recorded, never refunded. The stub's key has a lifetime usage.
  const spend = (usd: number) => usage.set(HASH, (usage.get(HASH) ?? 0) + usd);
  const lapses = async () => (await holder.pool.query("SELECT amount_micro,period_month FROM company_os_ai_top_up_lapses")).rows.map((row) => [Number(row.amount_micro), String(new Date(row.period_month).toISOString()).slice(0, 7)]);

  it("ledger: a box that says it can show it switches its key to no monthly reset; the limit is its lifetime usage plus the allowance", async () => {
    await assign();
    await register();
    usage.set(HASH, 12.5);
    expect(await sync()).toMatchObject({ state: "set", limitUsdCents: 3000 });
    expect(remote.get(HASH)).toEqual({ limit: 30, limit_reset: "monthly" });
    expect((await plan()).aiAllowance).toMatchObject({ ledger: false, topUp: null, topUpBalanceUsdCents: null });
    await ledger();
    expect(await sync()).toMatchObject({ state: "set", limitUsdCents: 4250, balanceUsdCents: 0 });
    expect(remote.get(HASH)).toEqual({ limit: 42.5, limit_reset: null });
    expect((await plan()).aiAllowance).toMatchObject({ ledger: true, topUpBalanceUsdCents: 0, topUp: { month: "2026-12" } });
  });

  it("ledger: a top-up bought on the 29th is still there on the 2nd; the allowance is used first; a partly used top-up keeps its rest", async () => {
    await assign();
    await register();
    await ledger();
    vi.setSystemTime(new Date("2026-12-29T10:00:00.000Z"));
    await sync();
    spend(10);
    expect((await topUp(5000)).body).toMatchObject({ month: "2026-12", usdCents: 4000, topUpBalanceUsdCents: 0 });
    expect(remote.get(HASH)).toEqual({ limit: 70, limit_reset: null });
    // 2 Jan: December used USD 10 of its USD 30 allowance, none of the top-up; the USD 40 carry over
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ state: "set", month: "2027-01", balanceUsdCents: 4000 });
    expect(remote.get(HASH)).toEqual({ limit: 10 + 30 + 40, limit_reset: null });
    expect((await plan()).aiAllowance).toMatchObject({ topUpBalanceUsdCents: 4000 });
    // January uses USD 50: USD 30 from the allowance first, USD 20 from the top-up; USD 20 are left
    spend(50);
    vi.setSystemTime(new Date("2027-02-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ month: "2027-02", balanceUsdCents: 2000 });
    expect(remote.get(HASH)).toEqual({ limit: 60 + 30 + 20, limit_reset: null });
  });

  it("ledger: at the contract's end the unused top-up lapses to Old School: recorded with its date, no refund line, the key stops", async () => {
    const assigned = await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(35);
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ balanceUsdCents: 3500 });
    await endPlan(holder.pool, { boxPlanId: assigned.boxPlanId, graceDays: 0, administrator: ADMIN, reason: "contract ends", now: new Date("2027-01-20T00:00:00.000Z") });
    spend(5);
    vi.setSystemTime(new Date("2027-02-02T08:00:00.000Z"));
    expect(await sync()).toEqual({ state: "stopped", month: "2027-02", limitUsdCents: 4000, balanceUsdCents: 0, lapsedUsdCents: 3500 });
    expect(remote.get(HASH)).toEqual({ limit: 40, limit_reset: null });
    expect(await lapses()).toEqual([[35_000_000, "2027-02"]]);
    const lines = (await holder.pool.query("SELECT kind,amount_cents FROM company_os_invoice_items")).rows;
    expect(lines).toEqual([{ kind: "ai_top_up", amount_cents: 5000 }]);
    // the next day's sync records nothing more
    vi.setSystemTime(new Date("2027-02-03T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ state: "unchanged", lapsedUsdCents: 0 });
    expect(await lapses()).toHaveLength(1);
  });

  it("ledger: a refused limit at the month change writes nothing; the next sync rolls over with the same balance", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(10);
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    openRouterDown = "patch";
    await expect(sync()).rejects.toMatchObject({ code: "openrouter_answered_500" });
    const row = (await holder.pool.query("SELECT period_month,balance_micro FROM company_os_box_ai_keys")).rows[0];
    expect([String(new Date(row.period_month).toISOString()).slice(0, 7), Number(row.balance_micro)]).toEqual(["2026-12", 0]);
    expect(remote.get(HASH)).toEqual({ limit: 70, limit_reset: null });
    openRouterDown = false;
    spend(3); // used under December's limit while the sync failed: still December's spend
    vi.setSystemTime(new Date("2027-01-03T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ month: "2027-01", balanceUsdCents: 4000 });
    expect(remote.get(HASH)).toEqual({ limit: 13 + 30 + 40, limit_reset: null });
  });

  it("ledger: an overshoot past the limit (OpenRouter's last request) leaves a balance of 0, never below", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(75);
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ balanceUsdCents: 0 });
    expect(remote.get(HASH)).toEqual({ limit: 75 + 30, limit_reset: null });
  });

  it("ledger: a test box or Old School's box never switches and is never touched", async () => {
    await markBox(holder.pool, { tenantId, instanceId: appliance.instanceId, as: "test", administrator: ADMIN });
    await assign();
    await register();
    await ledger();
    calls = [];
    expect(await sync()).toEqual({ state: "marked" });
    expect(calls).toEqual([]);
    expect((await plan()).aiAllowance).toMatchObject({ ledger: false, topUp: null });
  });

  it("ledger review 1: a new key for a box starts its own snapshot (never the old key's usage as extra limit) and keeps the box's balance", async () => {
    await assign();
    await register();
    // the key had used USD 400 in earlier months before the box switched to the ledger
    usage.set(HASH, 400);
    await ledger();
    await sync();
    expect(remote.get(HASH)).toEqual({ limit: 430, limit_reset: null });
    await topUp(5000);
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ balanceUsdCents: 4000 });
    const NEW = "box1newhash0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await sync()).toMatchObject({ state: "set", balanceUsdCents: 4000 });
    expect(remote.get(NEW)).toEqual({ limit: 0 + 30 + 40, limit_reset: null });
  });

  it("ledger review 2: the first ledger sync in the middle of a month counts what the key already used this month", async () => {
    await assign();
    await register();
    usage.set(HASH, 100);
    monthly.set(HASH, 30);
    await sync();
    await ledger();
    expect(await sync()).toMatchObject({ state: "set", limitUsdCents: 10_000 });
    expect(remote.get(HASH)).toEqual({ limit: 70 + 30, limit_reset: null });
  });

  it("ledger review 3: the period's month reads the same on a machine in Zurich as on Vercel", () => {
    const zone = process.env.TZ;
    process.env.TZ = "Europe/Zurich";
    try {
      expect(monthLabelOf(new Date(2026, 11, 1))).toBe("2026-12");
      expect(monthLabelOf("2026-12-01")).toBe("2026-12");
    } finally {
      process.env.TZ = zone;
    }
  });

  it("ledger review 4: a month with no sync still gives its allowance and its top-ups", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await addInvoiceLine(holder.pool, { tenantId, instanceId: appliance.instanceId, month: "2027-01", kind: "ai-top-up", amountChf: "50", administrator: ADMIN });
    spend(10);
    vi.setSystemTime(new Date("2027-02-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ month: "2027-02", balanceUsdCents: 4000 });
    expect(remote.get(HASH)).toEqual({ limit: 10 + 30 + 40, limit_reset: null });
  });

  it("ledger, accepted: when the sync missed a month change, the months' allowances are added up (in the client's favour)", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    // USD 50 used over December and January together; no sync in January. Counted month by month, December
    // could have used USD 50 (USD 20 of the top-up); added up, USD 60 of allowance cover it: the top-up stays whole
    spend(50);
    vi.setSystemTime(new Date("2027-02-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ month: "2027-02", balanceUsdCents: 4000 });
    expect(remote.get(HASH)).toEqual({ limit: 50 + 30 + 40, limit_reset: null });
  });

  it("ledger review 6: an unregistered key's balance moves with it to the box's new id, or lapses with a record when the key is stopped", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ balanceUsdCents: 4000 });
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    // the box was given back: the day's job stops the key and records the lapse
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect(await lapses()).toEqual([[40_000_000, "2027-01"]]);
  });

  it("ledger review 6b: a re-enrolled box takes its key and its balance along", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    await sync();
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    const reEnrolled = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 1 again',now())", [tenantId, reEnrolled]);
    // the old box's month is settled when the new box takes the key (Codex P2, round 4): with a reading of it
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN })).rejects.toMatchObject({ code: "ai_key_settle_needs_management_key" });
    await registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() });
    const row = (await holder.pool.query("SELECT balance_micro,ledger_since FROM company_os_box_ai_keys WHERE instance_id=$1", [reEnrolled])).rows[0];
    expect([Number(row.balance_micro), Boolean(row.ledger_since)]).toEqual([40_000_000, true]);
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 0 });
    expect(await lapses()).toEqual([]);
  });

  it("Codex P2 (ledger): unregister settles this month first: a top-up bought this month goes along (re-enrolment) or lapses with a record", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(35); // USD 30 from the allowance, USD 5 from this month's top-up: USD 35 are left
    await expect(unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN })).rejects.toMatchObject({ code: "ai_key_settle_needs_management_key" });
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    // the retired key keeps its month as it was (Codex P2, round 4): settled when another box takes it or it stops
    const retired = (await holder.pool.query("SELECT balance_micro,usage_snapshot_micro,period_month FROM company_os_retired_ai_keys WHERE key_hash=$1", [HASH])).rows[0];
    expect([Number(retired.balance_micro), Number(retired.usage_snapshot_micro), monthLabelOf(retired.period_month)]).toEqual([0, 0, "2026-12"]);
    // re-enrolled the same day: the key goes on from where it stood, with its USD 35
    const reEnrolled = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 1 again',now())", [tenantId, reEnrolled]);
    await assign(reEnrolled);
    await registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await syncAiLimit(holder.pool, { tenantId, instanceId: reEnrolled, openrouter: openRouterKeys() })).toMatchObject({ balanceUsdCents: 3500 });
    expect(remote.get(HASH)).toEqual({ limit: 35 + 30 + 35, limit_reset: null });
  });

  it("Codex P2 (round 4): a key unregistered and registered again on the same box goes on with its month as it was (no second top-up, no fresh allowance)", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(10); // USD 30 allowance, CHF 50 buys USD 40, USD 10 used: USD 60 left
    expect(remote.get(HASH)).toEqual({ limit: 0 + 30 + 40, limit_reset: null });
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    await sync();
    expect(remote.get(HASH)).toEqual({ limit: 0 + 30 + 40, limit_reset: null });
    // USD 25 more in December (USD 35 in all: USD 5 from the top-up): USD 35 carry into January
    spend(25);
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ month: "2027-01", balanceUsdCents: 3500 });
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 0 });
    expect(await lapses()).toEqual([]);
  });

  it("Codex P2 (ledger): a key unregistered with a top-up bought this month and then stopped records the lapse of what was left", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect(await lapses()).toEqual([[40_000_000, "2026-12"]]);
  });

  it("Codex P2 (round 4): a key stopped by the day's job counts what it used after it was taken off before the rest lapses", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    spend(35); // used before the day's job stops it: USD 30 from the allowance, USD 5 from the top-up
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect(await lapses()).toEqual([[35_000_000, "2026-12"]]);
  });

  it("round 4 review: a re-enrolled box taking the key counts what it used after it was taken off", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    spend(35); // used before the new box takes it: USD 30 from the allowance, USD 5 from the top-up
    const reEnrolled = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 1 again',now())", [tenantId, reEnrolled]);
    await assign(reEnrolled);
    await registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await syncAiLimit(holder.pool, { tenantId, instanceId: reEnrolled, openrouter: openRouterKeys() })).toMatchObject({ balanceUsdCents: 3500 });
    expect(remote.get(HASH)).toEqual({ limit: 35 + 30 + 35, limit_reset: null });
  });

  it("round 4 review: a key stopped in a later month is settled on its last month only (the months after gave it no limit)", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    spend(50); // December: USD 30 allowance, USD 20 of the top-up; January's allowance never reached this key
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect(await lapses()).toEqual([[20_000_000, "2027-01"]]);
  });

  it("round 4 review: a key taken back by the same box after a month change counts December once", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(10);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    // December: USD 10 used from the allowance, the USD 40 top-up carries over whole
    expect(await sync()).toMatchObject({ month: "2027-01", balanceUsdCents: 4000 });
    expect(remote.get(HASH)).toEqual({ limit: 10 + 30 + 40, limit_reset: null });
  });

  it("round 4 review: a box whose ledger key waits to be stopped takes no other key (register the waiting one again, then replace it)", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(10);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    const NEW = "box1otherkey0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_waiting_for_this_box" });
    expect((await holder.pool.query("SELECT 1 FROM company_os_box_ai_keys")).rowCount).toBe(0);
    expect((await holder.pool.query("SELECT 1 FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL", [HASH])).rowCount).toBe(1);
    // the way: the waiting key back, then the new one as its replacement: the box's month goes on
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    await sync();
    expect(remote.get(NEW)).toEqual({ limit: 30 + 40 - 10, limit_reset: null });
  });

  it("round 4 review: a ledger key waiting to be stopped is not taken by a box that already has a key (its balance would be lost)", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    const reEnrolled = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 1 again',now())", [tenantId, reEnrolled]);
    await register("box2ownkey0123456789abcd", reEnrolled);
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_box_has_key" });
    expect((await holder.pool.query("SELECT 1 FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL", [HASH])).rowCount).toBe(1);
    expect((await holder.pool.query("SELECT key_hash FROM company_os_box_ai_keys WHERE instance_id=$1", [reEnrolled])).rows[0].key_hash).toBe("box2ownkey0123456789abcd");
  });

  it("Codex P2 (round 5): a box whose ledger key was stopped this month (its rest lapsed) takes no key until next month", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(50); // USD 30 allowance, USD 20 of the USD 40 top-up: USD 20 left
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect(await lapses()).toEqual([[20_000_000, "2026-12"]]);
    // neither the same key nor another one gets December again (its USD 20 lapsed, its allowance was used)
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_month_closed" });
    const NEW = "box1laterkey0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_month_closed" });
    expect((await holder.pool.query("SELECT 1 FROM company_os_box_ai_keys")).rowCount).toBe(0);
    // from January the box can have a key again: January's allowance, nothing of December
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    await ledger();
    expect(await sync()).toMatchObject({ month: "2027-01", balanceUsdCents: 0 });
    expect(remote.get(NEW)).toEqual({ limit: 30, limit_reset: null });
  });

  it("round 5 review: the closed month stays closed when the stopped key is moved to another box and taken off there", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(50);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    // the stopped key's row is rewritten by another box (registered there, then taken off)
    const other = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 2',now())", [tenantId, other]);
    await registerAiKey(holder.pool, { tenantId, instanceId: other, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() });
    await unregisterAiKey(holder.pool, { tenantId, instanceId: other, administrator: ADMIN, openrouter: openRouterKeys() });
    const NEW = "box1laterkey0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_month_closed" });
  });

  it("round 5 review: a key taken off in December and stopped on 1 January leaves January open for the box", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    vi.setSystemTime(new Date("2027-01-01T08:00:00.000Z"));
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    const NEW = "box1laterkey0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    await ledger();
    expect(await sync()).toMatchObject({ month: "2027-01" });
    expect(remote.get(NEW)).toEqual({ limit: 30, limit_reset: null });
  });

  it("Codex security P2 (round 5): a replaced ledger key is stopped at once, so the box cannot spend its rest on both keys", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(10);
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(remote.get(HASH)).toMatchObject({ limit: 0 });
    expect((await holder.pool.query("SELECT stopped_at FROM company_os_retired_ai_keys WHERE key_hash=$1", [HASH])).rows[0].stopped_at).not.toBeNull();
    // the day's job has nothing left to stop
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 0 });
    expect(remote.get(NEW)).toEqual({ limit: 30 + 40 - 10, limit_reset: null });
  });

  it("round 5 review: a box whose ledger key another box took along this month takes no new key until next month", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(10);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    const reEnrolled = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 1 again',now())", [tenantId, reEnrolled]);
    await assign(reEnrolled);
    await registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() });
    // the old id's month went along with its key: it is not started a second time there
    const NEW = "box1laterkey0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_month_closed" });
  });

  it("round 5 review: a key already deleted at OpenRouter (a leaked one) is replaced all the same; a marked box's old key is left alone", async () => {
    await assign();
    await register();
    await sync();
    remote.delete(HASH); // Old School deleted the leaked key at OpenRouter
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    expect((await holder.pool.query("SELECT stopped_at FROM company_os_retired_ai_keys WHERE key_hash=$1", [HASH])).rows[0].stopped_at).not.toBeNull();
    // a marked box (Old School's own): its old key keeps its limit, also with the management key at hand
    await markBox(holder.pool, { tenantId, instanceId: appliance.instanceId, as: "old-school", administrator: ADMIN });
    const THIRD = "box1thirdkey0123456789ab";
    remote.set(THIRD, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: THIRD, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(remote.get(NEW)).toEqual({ limit: 5, limit_reset: null });
  });

  it("round 5 review: a 404 from a management key that knows neither key (another account) fails the replacement (the admin command then rolls it back)", async () => {
    await assign();
    await register();
    await sync();
    const NEW = "box1replacekey0123456789";
    // this management key's account knows neither key: both answer 404
    remote.delete(HASH);
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ status: 404 });
  });

  it("Codex security P2 (round 6): a box given back has its key stopped at once (unregister with revoke), with its lapse and a closed month", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(50); // USD 20 of the top-up left
    await expect(unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, revoke: true })).rejects.toMatchObject({ code: "ai_key_revoke_needs_management_key" });
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true });
    expect(remote.get(HASH)).toMatchObject({ limit: 0 });
    expect(await lapses()).toEqual([[20_000_000, "2026-12"]]);
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 0 });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_month_closed" });
  });

  it("round 6 review: --revoke on a marked box says it stopped nothing (a marked box's key is never touched)", async () => {
    await assign();
    await register();
    await markBox(holder.pool, { tenantId, instanceId: appliance.instanceId, as: "test", administrator: ADMIN });
    const before = remote.get(HASH);
    expect(await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true })).toMatchObject({ unregistered: true, stopped: false, reason: "marked" });
    expect(remote.get(HASH)).toEqual(before);
  });

  it("Codex P2 (round 7): what a box spends on the 1st before the month's first sync counts against the new month, not the old one", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000); // USD 40 in December
    spend(30); // December: the allowance, the top-up whole
    // 1 January, 00:10 UTC: USD 10 used before the sync at 00:17
    vi.setSystemTime(new Date("2027-01-01T00:17:00.000Z"));
    spend(10);
    monthly.set(HASH, 10);
    expect(await sync()).toMatchObject({ month: "2027-01", balanceUsdCents: 4000 });
    expect(remote.get(HASH)).toEqual({ limit: 30 + 30 + 40, limit_reset: null });
    // USD 20 more in January (USD 30 in all, January's allowance): the USD 40 carry into February whole
    spend(20);
    monthly.set(HASH, 0);
    vi.setSystemTime(new Date("2027-02-01T00:17:00.000Z"));
    expect(await sync()).toMatchObject({ month: "2027-02", balanceUsdCents: 4000 });
  });

  it("round 7: a contract that ended counts what was used on the 1st before the rest lapses (no new month to carry it)", async () => {
    await assign(appliance.instanceId, { endsOn: "2026-12-31" });
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(30);
    vi.setSystemTime(new Date("2027-01-01T00:17:00.000Z"));
    spend(10); // from the old limit: USD 10 of the top-up
    monthly.set(HASH, 10);
    await sync();
    expect(await lapses()).toEqual([[30_000_000, "2027-01"]]);
  });

  it("round 7 review: a missed month change also leaves what was used on the 1st to the new month", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(30); // December; no sync in January
    vi.setSystemTime(new Date("2027-02-01T00:17:00.000Z"));
    spend(10); // 1 February before the sync
    monthly.set(HASH, 10);
    expect(await sync()).toMatchObject({ month: "2027-02", balanceUsdCents: 4000 });
    expect(remote.get(HASH)).toEqual({ limit: 30 + 30 + 40, limit_reset: null });
  });

  it("round 7 review: a key replaced on the 1st before the sync leaves what it used that day to the new month", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(30);
    vi.setSystemTime(new Date("2027-01-01T00:17:00.000Z"));
    spend(10);
    monthly.set(HASH, 10);
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    // January: USD 30 allowance + USD 40 carried, USD 10 already used on the old key: USD 60 left on the new one
    expect(await sync()).toMatchObject({ month: "2027-01", balanceUsdCents: 4000 });
    expect(remote.get(NEW)).toEqual({ limit: 60, limit_reset: null });
  });

  const auditOf = async (action: string) => (await holder.pool.query("SELECT detail FROM company_os_ai_audit WHERE action=$1 ORDER BY created_at", [action])).rows.map((row) => (typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail));

  it("Codex P2 (round 6): a ledger key deleted at OpenRouter is replaced, settled from the store's last stored reading", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(10); // not seen by the store before the key is deleted
    remote.delete(HASH);
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    // the stored reading: the period's start, nothing used since; USD 30 allowance + USD 40 top-up on the new key
    expect(await sync()).toMatchObject({ state: "set", balanceUsdCents: 0 });
    expect(remote.get(NEW)).toEqual({ limit: 70, limit_reset: null });
    expect((await auditOf("ai_key_registered")).at(-1)).toMatchObject({ oldKeyDeletedAtOpenRouter: true, settledFrom: "stored reading" });
  });

  it("Codex P2 (round 6): a ledger key deleted at OpenRouter is unregistered, and the day's job stops it from the stored reading", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    remote.delete(HASH);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    await otherBox(); // a key that reads fine in the same run: the store's management key works
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1, failed: 0 });
    expect(await lapses()).toEqual([[40_000_000, "2026-12"]]);
    expect((await auditOf("ai_key_stopped")).at(-1)).toMatchObject({ ledger: true, deletedAtOpenRouter: true, settledFrom: "stored reading" });
  });

  it("Codex P2 (round 6): a ledger key deleted at OpenRouter is revoked: taken off at once, stopped by the day's job from the stored reading", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    remote.delete(HASH);
    expect(await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true })).toMatchObject({ unregistered: true, stopped: false, reason: "not_found_at_openrouter" });
    await otherBox();
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1, failed: 0 });
    expect((await auditOf("ai_key_stopped")).at(-1)).toMatchObject({ deletedAtOpenRouter: true });
  });

  it("Codex P2 (round 6): the day's sync of a registered key deleted at OpenRouter still fails loudly (the box needs a new key)", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    remote.delete(HASH);
    await expect(sync()).rejects.toMatchObject({ status: 404 });
  });

  it("state table: a box given back after a plain unregister: its waiting key is registered again, then revoked at once", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    await expect(unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true })).rejects.toMatchObject({ code: "ai_key_not_registered" });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    expect(await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true })).toMatchObject({ stopped: true });
    expect(remote.get(HASH)).toMatchObject({ limit: 0 });
    expect(await lapses()).toEqual([[40_000_000, "2026-12"]]);
  });

  it("state table: a key deleted at OpenRouter is not taken along to a re-enrolled box (404); it is replaced on the old id first", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    remote.delete(HASH);
    const reEnrolled = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 1 again',now())", [tenantId, reEnrolled]);
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ status: 404 });
  });

  it("state table: a ledger key deleted at OpenRouter and replaced after a month change keeps the box's top-up (stored reading)", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    remote.delete(HASH);
    vi.setSystemTime(new Date("2027-01-05T08:00:00.000Z"));
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await sync()).toMatchObject({ month: "2027-01", balanceUsdCents: 4000 });
    expect(remote.get(NEW)).toEqual({ limit: 30 + 40, limit_reset: null });
  });

  it("Codex P2 (round 8): a key replaced after the box switched to the ledger but before its first ledger sync counts this month's use", async () => {
    await assign();
    await register();
    await sync(); // still monthly
    usage.set(HASH, 30);
    monthly.set(HASH, 30); // the month's USD 30 used
    await ledger(); // switched, not yet synced
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    await sync();
    expect(remote.get(NEW)).toEqual({ limit: 0, limit_reset: null });
  });

  it("state table: a key switched to the ledger, never synced there, and deleted at OpenRouter is replaced (no stored reading: nothing counted)", async () => {
    await assign();
    await register();
    await sync();
    await ledger();
    remote.delete(HASH);
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    await sync();
    expect(remote.get(NEW)).toEqual({ limit: 30, limit_reset: null });
  });

  const otherBox = async () => {
    // a second box with a key that reads fine: proof that the management key and address work in this run
    const id = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k9','pem','box 9',now())", [tenantId, id]);
    await assign(id);
    await register("box9livekey0123456789abc", id);
    return id;
  };
  const retiredWaiting = async (hash = HASH) => (await holder.pool.query("SELECT 1 FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL", [hash])).rowCount;
  const enrolAgain = async () => {
    const id = randomUUID();
    await holder.pool.query("INSERT INTO company_os_instance_keys(tenant_id,instance_id,key_id,public_key,label,enrolled_at) VALUES($1,$2,'k2','pem','box 1 again',now())", [tenantId, id]);
    return id;
  };

  it("state table: waiting x contract end: stopped in the next month, settled on its own month, the rest lapses", async () => {
    await assign(appliance.instanceId, { endsOn: "2026-12-31" });
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(35);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect(await lapses()).toEqual([[35_000_000, "2027-01"]]);
    expect(remote.get(HASH)).toMatchObject({ limit: 0 });
  });

  it("state table: deleted x contract end: the replacement records the lapse from the stored reading; the new key gets nothing", async () => {
    await assign(appliance.instanceId, { endsOn: "2026-12-31" });
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    remote.delete(HASH);
    vi.setSystemTime(new Date("2027-01-05T08:00:00.000Z"));
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await lapses()).toEqual([[40_000_000, "2027-01"]]);
    await sync();
    expect(remote.get(NEW)).toEqual({ limit: 0, limit_reset: null });
  });

  it("state table: deleted x re-enrol: refused before anything is written; the way is to replace it on the old id, then take the new key along", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    remote.delete(HASH);
    const reEnrolled = await enrolAgain();
    await assign(reEnrolled);
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ status: 404 });
    expect(await retiredWaiting()).toBe(1);
    // the way: the deleted key back on its own box, a new key in its place, then the new key along
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    await registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await syncAiLimit(holder.pool, { tenantId, instanceId: reEnrolled, openrouter: openRouterKeys() })).toMatchObject({ balanceUsdCents: 4000 });
  });

  it("state table: stopped x re-enrol: the new id may take the stopped key, on the monthly reset with no balance; the lapse stays", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(50);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true });
    await expect(unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_not_registered" });
    const reEnrolled = await enrolAgain();
    await assign(reEnrolled);
    await registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() });
    const row = (await holder.pool.query("SELECT ledger_since,balance_micro FROM company_os_box_ai_keys WHERE instance_id=$1", [reEnrolled])).rows[0];
    expect([row.ledger_since, Number(row.balance_micro)]).toEqual([null, 0]);
    expect(await lapses()).toEqual([[20_000_000, "2026-12"]]);
  });

  it("state table: marked x unregister: the key waits and is never stopped while the box is marked", async () => {
    await assign();
    await register();
    await markBox(holder.pool, { tenantId, instanceId: appliance.instanceId, as: "test", administrator: ADMIN });
    const before = remote.get(HASH);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 0, marked: 1 });
    expect(remote.get(HASH)).toEqual(before);
    expect(await retiredWaiting()).toBe(1);
  });

  it("state table: the day's job takes a 404 as 'deleted' only when another key read fine in the same run", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    remote.delete(HASH);
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 0, failed: 1 });
    expect(await retiredWaiting()).toBe(1);
    await otherBox();
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1, failed: 0 });
  });

  it("state table: a plain unregister that gets a 404 keeps the month raw; the day's job settles it with its own key (no early lapse)", async () => {
    await assign(appliance.instanceId, { endsOn: "2026-12-31" });
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(50); // December: USD 20 of the top-up left
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    const kept = remote.get(HASH)!;
    remote.delete(HASH); // the management key typed at the prompt belongs to another account
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await lapses()).toEqual([]);
    expect((await auditOf("ai_key_unregistered")).at(-1)).toMatchObject({ notFoundAtOpenRouter: true });
    remote.set(HASH, kept); // the day's job, with the store's own key
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect(await lapses()).toEqual([[20_000_000, "2027-01"]]);
  });

  it("state table: --revoke on a key OpenRouter does not know leaves it to the day's job and says so", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    remote.delete(HASH);
    expect(await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true })).toMatchObject({ stopped: false, reason: "not_found_at_openrouter" });
    expect(await retiredWaiting()).toBe(1);
  });

  it("state table: a box on the ledger but not synced yet keeps its month too: no other key while its key waits; a revoke closes the month", async () => {
    await assign();
    await register();
    await sync();
    await ledger(); // not synced on the ledger yet
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    const NEW = "box1otherkey0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_waiting_for_this_box" });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_month_closed" });
  });

  it("Codex security P2 (round 8): every replacement with a new hash needs the management key, so the old key stops at once (monthly box too)", async () => {
    await assign();
    await register();
    await sync(); // a box still on the monthly reset
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN })).rejects.toMatchObject({ code: "ai_key_replace_needs_management_key" });
    expect((await holder.pool.query("SELECT key_hash FROM company_os_box_ai_keys")).rows[0].key_hash).toBe(HASH);
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(remote.get(HASH)).toMatchObject({ limit: 0 });
  });

  it("round 8 review: a deleted waiting key in a store where no other key reads is retried, and cleared by registering it back and replacing it", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    remote.delete(HASH);
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 0, failed: 1 });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: HASH, administrator: ADMIN });
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ failed: 0 });
    expect(remote.get(NEW)).toEqual({ limit: 70, limit_reset: null });
  });

  it("round 8 review: a key on the ledger never synced there, taken off in December and stopped on 1 January, closes December, not January", async () => {
    await assign();
    await register();
    await sync();
    await ledger();
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    vi.setSystemTime(new Date("2027-01-01T08:00:00.000Z"));
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ retired: 1 });
    expect((await auditOf("ai_key_stopped")).at(-1)).toMatchObject({ ledger: true, periodMonth: "2026-12" });
    const NEW = "box1laterkey0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
  });

  it("round 8 review: a key on the ledger never synced there and taken along by another box is read first and closes the old id's month", async () => {
    await assign();
    await register();
    await sync();
    await ledger();
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    const reEnrolled = await enrolAgain();
    await assign(reEnrolled);
    const kept = remote.get(HASH)!;
    remote.delete(HASH);
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ status: 404 });
    expect(await retiredWaiting()).toBe(1);
    remote.set(HASH, kept);
    await registerAiKey(holder.pool, { tenantId, instanceId: reEnrolled, keyHash: HASH, administrator: ADMIN, openrouter: openRouterKeys() });
    const NEW = "box1laterkey0123456789ab";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() })).rejects.toMatchObject({ code: "ai_key_month_closed" });
  });

  it("round 8 review: a clean stop earlier in the day's run proves the management key, so a later 404 is taken as deleted", async () => {
    // a returned box whose key still reads, taken off first; then this box's key, deleted at OpenRouter
    const other = await otherBox();
    await unregisterAiKey(holder.pool, { tenantId, instanceId: other, administrator: ADMIN, openrouter: openRouterKeys() });
    await assign();
    await register();
    await ledger();
    await sync();
    vi.setSystemTime(new Date(Date.now() + 60_000));
    await unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys() });
    remote.delete(HASH);
    expect(await (await cron(`Bearer ${CRON}`)).json()).toMatchObject({ set: 0, unchanged: 0, retired: 2, failed: 0 });
  });

  it("Codex P2 (round 9): when the purchase's own answer cannot be stored (the purchase rolls back), the key's previous limit is put back", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const before = { ...remote.get(HASH)! };
    const original = holder.pool.query.bind(holder.pool);
    let failed = false;
    const spy = vi.spyOn(holder.pool, "query").mockImplementation(((sql: unknown, values?: unknown) => {
      // the answer stored with the purchase, in its own transaction (status='processing')
      if (!failed && typeof sql === "string" && sql.startsWith("UPDATE company_os_idempotency SET status='completed'") && sql.includes("status='processing'")) {
        failed = true;
        return Promise.reject(new Error("connection lost"));
      }
      return original(sql as string, values as unknown[]);
    }) as typeof holder.pool.query);
    const answer = await topUp(2000, "ai-top-up-r9");
    spy.mockRestore();
    expect(failed).toBe(true);
    expect(answer.status).not.toBe(201);
    expect(remote.get(HASH)).toEqual(before);
  });

  it("round 9 review: a COMMIT that fails after the server committed keeps the purchase and its limit (the stored answer shows it)", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const original = holder.pool.query.bind(holder.pool);
    let failed = false;
    const spy = vi.spyOn(holder.pool, "query").mockImplementation(((sql: unknown, values?: unknown) => {
      if (!failed && sql === "COMMIT") {
        failed = true; // pg-mem keeps what was written: as if the server committed and the answer was lost
        return Promise.reject(new Error("connection lost"));
      }
      return original(sql as string, values as unknown[]);
    }) as typeof holder.pool.query);
    const answer = await topUp(2000, "ai-top-up-r9-commit");
    spy.mockRestore();
    expect(failed).toBe(true);
    expect(answer.status).toBe(201);
    expect(remote.get(HASH)).toEqual({ limit: 30 + 16, limit_reset: null });
  });

  it("round 9 review: a revoke whose audit line cannot be written leaves the key untouched at OpenRouter", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const before = { ...remote.get(HASH)! };
    const original = holder.pool.query.bind(holder.pool);
    const spy = vi.spyOn(holder.pool, "query").mockImplementation(((sql: unknown, values?: unknown) => {
      if (typeof sql === "string" && sql.startsWith("INSERT INTO company_os_ai_audit") && Array.isArray(values) && values[3] === "ai_key_stopped") return Promise.reject(new Error("disk full"));
      return original(sql as string, values as unknown[]);
    }) as typeof holder.pool.query);
    await expect(unregisterAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, administrator: ADMIN, openrouter: openRouterKeys(), revoke: true })).rejects.toThrow("disk full");
    spy.mockRestore();
    expect(remote.get(HASH)).toEqual(before);
  });

  it("Codex security P2 (round 10): the evening run before the month change stops the key of a box whose contract ends (monthly key)", async () => {
    await assign(appliance.instanceId, { endsOn: "2026-12-31" });
    await register();
    await sync();
    expect(remote.get(HASH)).toEqual({ limit: 30, limit_reset: "monthly" });
    vi.setSystemTime(new Date("2026-12-31T23:47:00.000Z"));
    expect(await sync()).toMatchObject({ state: "stopped" });
    expect(remote.get(HASH)).toEqual({ limit: 0, limit_reset: "monthly" });
  });

  it("Codex security P2 (round 10): the evening run stops a ledger key at its usage; the lapse is recorded at the month change", async () => {
    await assign(appliance.instanceId, { endsOn: "2026-12-31" });
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    spend(10);
    vi.setSystemTime(new Date("2026-12-31T23:47:00.000Z"));
    expect(await sync()).toMatchObject({ state: "stopped" });
    expect(remote.get(HASH)).toEqual({ limit: 10, limit_reset: null });
    expect(await lapses()).toEqual([]);
    vi.setSystemTime(new Date("2027-01-01T00:17:00.000Z"));
    await sync();
    expect(await lapses()).toEqual([[40_000_000, "2027-01"]]);
    expect(remote.get(HASH)).toEqual({ limit: 10, limit_reset: null });
  });

  it("Codex security P2 (round 10): the evening run leaves a box whose plan goes on untouched", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    const before = { ...remote.get(HASH)! };
    vi.setSystemTime(new Date("2026-12-31T23:47:00.000Z"));
    expect(await sync()).toMatchObject({ state: "unchanged" });
    expect(remote.get(HASH)).toEqual(before);
  });

  it("round 10 review: a box whose contract ends within the half hour is offered no top-up; the stop fires neither at 23:29 nor for a plan followed by a new one", async () => {
    await assign(appliance.instanceId, { endsOn: "2026-12-31" });
    await register();
    await ledger();
    await sync();
    vi.setSystemTime(new Date("2026-12-31T23:29:00.000Z"));
    expect(await sync()).toMatchObject({ state: "unchanged" });
    vi.setSystemTime(new Date("2026-12-31T23:47:00.000Z"));
    expect((await plan()).aiAllowance.topUp).toBeNull();
    expect((await topUp(2000)).status).toBe(409);
    // the same box with a new plan from January: nothing stops
    await assignPlan(holder.pool, { tenantId, instanceId: appliance.instanceId, planId: PLAN, startsOn: "2027-01-01", administrator: ADMIN, now: new Date("2026-12-31T20:00:00.000Z") });
    expect(await sync()).toMatchObject({ state: "unchanged" });
  });

  it("Codex P2 (round 2): a new key for a box on the ledger goes on with what the box has left this month, never a fresh month", async () => {
    await assign();
    await register();
    await ledger();
    await sync();
    await topUp(5000);
    vi.setSystemTime(new Date("2027-01-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ balanceUsdCents: 4000 });
    spend(50); // January: USD 30 allowance + USD 40 balance, USD 50 used: USD 20 left
    const NEW = "box1replacekey0123456789";
    remote.set(NEW, { limit: 5, limit_reset: null });
    await expect(registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN })).rejects.toMatchObject({ code: "ai_key_replace_needs_management_key" });
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, administrator: ADMIN, openrouter: openRouterKeys() });
    await sync();
    expect(remote.get(NEW)).toEqual({ limit: 20, limit_reset: null });
    // Codex P2 (round 3): registering the same key again (a new label) changes nothing of the month
    await registerAiKey(holder.pool, { tenantId, instanceId: appliance.instanceId, keyHash: NEW, label: "box 1, new label", administrator: ADMIN });
    await sync();
    expect(remote.get(NEW)).toEqual({ limit: 20, limit_reset: null });
    expect((await aiKeys(holder.pool))[0]).toMatchObject({ label: "box 1, new label" });
    // what the new key uses next counts on: USD 15 more, USD 5 left
    usage.set(NEW, 15);
    vi.setSystemTime(new Date("2027-02-02T08:00:00.000Z"));
    expect(await sync()).toMatchObject({ month: "2027-02", balanceUsdCents: 500 });
  });

  it("ledger review 7: a top-up that fails after OpenRouter took it puts back a key that was still monthly as monthly", async () => {
    await assign();
    await register();
    usage.set(HASH, 100);
    await sync();
    expect(remote.get(HASH)).toEqual({ limit: 30, limit_reset: "monthly" });
    await ledger();
    const client = { query: async (sql: string, values?: unknown[]) => {
      if (/INSERT INTO company_os_invoice_items/.test(sql)) throw new Error("the database refused the line");
      return holder.pool.query(sql, values);
    } };
    await expect(topUpByBox(client, { tenantId, instanceId: appliance.instanceId, amountChfCents: 5000, requestedBy: "Anna", openrouter: openRouterKeys() })).rejects.toThrow("the database refused the line");
    expect(remote.get(HASH)).toEqual({ limit: 30, limit_reset: "monthly" });
  });

  it("the migration is additive and safe, holds no amounts, and the code names no price", () => {
    const name = "20261204_ai1b_ai_allowance.sql";
    const sql = readFileSync(new URL(`../sql/migrations/${name}`, import.meta.url), "utf8");
    expect(() => assertSafeMigration(name, sql)).not.toThrow();
    expect(sql).not.toMatch(/INSERT INTO|DROP|DELETE|\b(2000|5000|10000|20000)\b/i);
    for (const file of ["../lib/companyOs/aiAllowance.mjs", "../lib/companyOs/openrouterKeys.mjs", "../app/api/cron/ai-allowance/route.ts"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8").split("\n").filter((line) => !line.trim().startsWith("//")).join("\n");
      expect(source, file).not.toMatch(/\b(2000|5000|10000|20000|17900|3000)\b/);
    }
  });
});
