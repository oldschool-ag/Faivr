// AI1 (CEO, 30 Nov 2026): a client box's monthly AI allowance, its OpenRouter key's limit, and top-ups.
//
// - The allowance of a month is each workflow's whole monthly allowance (also in its first month) plus
//   the month's top-ups (boxPlans.monthAllowanceUsdCents); the invoice counts days, the allowance not.
// - The hard stop is OpenRouter's limit on the box's own key (monthly reset at OpenRouter). The store keeps
//   only the key's hash (registered by an administrator) and sets the limit to the allowance: when a box
//   tops up, and once a day for every registered box (the day's sync also repairs a limit that a failed
//   commit, or a hand at OpenRouter, left different).
// - A box's administrator tops up inside the box: an amount the plan offers, at most the plan's cap per
//   month without Old School's yes; the francs go on the month's invoice at the plan's top-up rate. The
//   invoice line, the record and the new limit are one step: if OpenRouter refuses the limit, nothing is
//   recorded (the caller's transaction rolls back).
// - Boxes an administrator marked (test boxes, Old School's own) are never touched: no sync, no top-up.
//   A box with no plan this month keeps its key as it is (an office box before its contract starts).
//
// Plain JavaScript on purpose: the admin command runs it with node and no build step.
import { randomUUID } from "node:crypto";
import { addInvoiceLine, centsList, currentMonth, daysWithin, invoiceLines, monthAllowanceUsdCents, parseMonth } from "./boxPlans.mjs";
import { administrator, OrderError } from "./subscriptionOrders.mjs";
import { keyHash } from "./openrouterKeys.mjs";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** @param {unknown} value @param {string} field */
function boxId(value, field) {
  if (typeof value !== "string" || !UUID.test(value)) throw new OrderError(`${field}_invalid`, 400);
  return value.toLowerCase();
}

/** @typedef {{ query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }} Db */

/** @param {Db} db @param {string} action @param {string} actor @param {Record<string, unknown>} detail @param {Date} at */
async function aiAudit(db, tenantId, instanceId, action, actor, detail, at) {
  await db.query("INSERT INTO company_os_ai_audit(id,tenant_id,instance_id,action,actor,detail,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)",
    [randomUUID(), tenantId, instanceId, action, actor, JSON.stringify(detail), at.toISOString()]);
}

async function mark(db, tenantId, instanceId) {
  const found = await db.query("SELECT mark FROM company_os_box_marks WHERE tenant_id=$1 AND instance_id=$2", [tenantId, instanceId]);
  return found.rows[0]?.mark ?? null;
}

/** The plan a box holds in a month (the one that ran last in it), with its top-up terms. @param {Db} db */
async function planInMonth(db, tenantId, instanceId, month) {
  const held = await db.query(
    "SELECT bp.id,bp.plan_id,bp.top_up_usd_cents_per_chf,bp.starts_at,bp.ends_at,p.top_up_choices_cents,p.top_up_cap_cents FROM company_os_box_plans bp JOIN company_os_plans p ON p.id=bp.plan_id WHERE bp.tenant_id=$1 AND bp.instance_id=$2 ORDER BY bp.starts_at,bp.created_at",
    [tenantId, instanceId],
  );
  // the same rule as the invoice line (addInvoiceLine): a plan runs in a month when it holds a whole day of it
  const running = held.rows.filter((row) => daysWithin(month, row.starts_at, row.ends_at ?? null) > 0);
  return running.at(-1) ?? null;
}

/** Whether the box ever held a plan that started before now (so a month without one means its contract ended). */
async function hadPlan(db, tenantId, instanceId, now) {
  const held = await db.query("SELECT starts_at FROM company_os_box_plans WHERE tenant_id=$1 AND instance_id=$2", [tenantId, instanceId]);
  return held.rows.some((row) => new Date(row.starts_at).getTime() <= now.getTime());
}

/**
 * A box's AI allowance for a month (USD cents) and what decides it.
 * @param {Db} db
 * @param {{ tenantId: string; instanceId: string; month?: string; now?: Date }} input
 */
export async function boxAllowance(db, input) {
  const month = parseMonth(input.month ?? currentMonth(input.now ?? new Date()));
  const plan = await planInMonth(db, input.tenantId, input.instanceId, month);
  const lines = plan ? await invoiceLines(db, { month: month.label, tenantId: input.tenantId, instanceId: input.instanceId, withoutTotals: true }) : [];
  return { month: month.label, hasPlan: Boolean(plan), marked: await mark(db, input.tenantId, input.instanceId), usdCents: plan ? monthAllowanceUsdCents(lines) : 0, plan };
}

/**
 * Whether the store holds this box's key limit this month: a registered key, a plan this month, no mark.
 * @param {Db} db
 * @param {{ tenantId: string; instanceId: string; now?: Date }} input
 */
export async function aiManaged(db, input) {
  const key = await db.query("SELECT 1 FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2", [input.tenantId, input.instanceId]);
  if (!key.rowCount || (await mark(db, input.tenantId, input.instanceId))) return false;
  return Boolean(await planInMonth(db, input.tenantId, input.instanceId, parseMonth(currentMonth(input.now ?? new Date()))));
}

/**
 * Registers the OpenRouter key Old School made for a box (its hash; never the key).
 * @param {Db} db
 * @param {{ tenantId: unknown; instanceId: unknown; keyHash: unknown; label?: unknown; administrator: unknown; now?: Date }} input
 */
export async function registerAiKey(db, input) {
  const tenantId = boxId(input.tenantId, "tenant");
  const instanceId = boxId(input.instanceId, "instance");
  const hash = keyHash(input.keyHash);
  const admin = administrator(input.administrator);
  const label = typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 120) : null;
  // Codex P2 (round 2): the box's enrolment rows are locked first, so two registrations for one box run one
  // after the other and each retires the key it actually replaces (also when the box had no key yet)
  const box = await db.query("SELECT 1 FROM company_os_instance_keys WHERE tenant_id=$1 AND instance_id=$2 AND revoked_at IS NULL FOR UPDATE", [tenantId, instanceId]);
  if (!box.rowCount) throw new OrderError("box_not_enrolled", 404);
  const taken = await db.query("SELECT tenant_id,instance_id FROM company_os_box_ai_keys WHERE key_hash=$1", [hash]);
  if (taken.rowCount && (String(taken.rows[0].tenant_id) !== tenantId || String(taken.rows[0].instance_id) !== instanceId)) throw new OrderError("ai_key_registered_for_another_box", 409);
  const now = input.now ?? new Date();
  const previous = await db.query("SELECT key_hash FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2", [tenantId, instanceId]);
  if (previous.rowCount && previous.rows[0].key_hash !== hash) await retire(db, previous.rows[0].key_hash, tenantId, instanceId, admin, now);
  // the same key registered again (a re-enrolled box taking it along) is no longer one to stop
  await db.query("DELETE FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL", [hash]);
  await db.query(
    "INSERT INTO company_os_box_ai_keys(tenant_id,instance_id,key_hash,label,registered_by,registered_at) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(tenant_id,instance_id) DO UPDATE SET key_hash=EXCLUDED.key_hash,label=EXCLUDED.label,registered_by=EXCLUDED.registered_by,registered_at=EXCLUDED.registered_at,limit_usd_cents=NULL,limit_set_at=NULL",
    [tenantId, instanceId, hash, label, admin, now],
  );
  await aiAudit(db, tenantId, instanceId, "ai_key_registered", admin, { label }, now);
  return { tenantId, instanceId, label };
}

async function retire(db, hash, tenantId, instanceId, admin, now) {
  await db.query("INSERT INTO company_os_retired_ai_keys(key_hash,tenant_id,instance_id,retired_by,retired_at,stopped_at) VALUES($1,$2,$3,$4,$5,NULL) ON CONFLICT(key_hash) DO UPDATE SET tenant_id=EXCLUDED.tenant_id,instance_id=EXCLUDED.instance_id,retired_by=EXCLUDED.retired_by,retired_at=EXCLUDED.retired_at,stopped_at=NULL",
    [hash, tenantId, instanceId, admin, now]);
}

/**
 * Takes a box's key off the store (a re-enrolled box, a box given back). The key is stopped (limit 0)
 * by the day's sync, unless it is registered again first (for the box's new id).
 * @param {Db} db
 * @param {{ tenantId: unknown; instanceId: unknown; administrator: unknown; now?: Date }} input
 */
export async function unregisterAiKey(db, input) {
  const tenantId = boxId(input.tenantId, "tenant");
  const instanceId = boxId(input.instanceId, "instance");
  const admin = administrator(input.administrator);
  const now = input.now ?? new Date();
  // the same lock as a registration of this box, so the two never cross
  await db.query("SELECT 1 FROM company_os_instance_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [tenantId, instanceId]);
  const key = await db.query("SELECT key_hash FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [tenantId, instanceId]);
  if (!key.rowCount) throw new OrderError("ai_key_not_registered", 404);
  await retire(db, key.rows[0].key_hash, tenantId, instanceId, admin, now);
  await db.query("DELETE FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2", [tenantId, instanceId]);
  await aiAudit(db, tenantId, instanceId, "ai_key_unregistered", admin, {}, now);
  return { tenantId, instanceId, unregistered: true };
}

/** The registered keys with their last limit (never a key). @param {Db} db */
export async function aiKeys(db) {
  const rows = await db.query("SELECT tenant_id,instance_id,label,registered_by,registered_at,limit_usd_cents,limit_set_at FROM company_os_box_ai_keys ORDER BY registered_at");
  // a box can have several enrolled keys over time: the label of a live one, once per box
  const boxes = await db.query("SELECT tenant_id,instance_id,label FROM company_os_instance_keys WHERE revoked_at IS NULL AND label IS NOT NULL");
  const boxLabel = new Map(boxes.rows.map((row) => [`${row.tenant_id}/${row.instance_id}`, row.label]));
  return rows.rows.map((row) => ({ tenantId: row.tenant_id, instanceId: row.instance_id, label: row.label, boxLabel: boxLabel.get(`${row.tenant_id}/${row.instance_id}`) ?? null, registeredBy: row.registered_by,
    registeredAt: new Date(row.registered_at).toISOString(), limitUsdCents: row.limit_usd_cents === null ? null : Number(row.limit_usd_cents), limitSetAt: row.limit_set_at ? new Date(row.limit_set_at).toISOString() : null }));
}

/**
 * Sets one box's key limit to its allowance this month. Nothing for a marked box, a box with no plan
 * this month, or a box without a registered key. Run it in a transaction.
 * @param {Db} db
 * @param {{ tenantId: string; instanceId: string; now?: Date; actor?: string; openrouter: { get: (hash: string) => Promise<{ limitUsdCents: number | null; limitReset: string | null }>; setMonthlyLimit: (hash: string, usdCents: number) => Promise<unknown> } }} input
 */
export async function syncAiLimit(db, input) {
  const now = input.now ?? new Date();
  const key = await db.query("SELECT key_hash,limit_usd_cents FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [input.tenantId, input.instanceId]);
  if (!key.rowCount) return { state: "no_key" };
  const allowance = await boxAllowance(db, { tenantId: input.tenantId, instanceId: input.instanceId, now });
  if (allowance.marked) return { state: "marked" };
  // A box with no plan this month: before its first plan (an office box being prepared) its key stays
  // as Old School made it; after its plan ended, the key stops (limit 0),
  // so a box whose contract ended does not keep spending Old School's credit.
  if (!allowance.hasPlan && !(await hadPlan(db, input.tenantId, input.instanceId, now))) return { state: "no_plan" };
  const target = allowance.hasPlan ? allowance.usdCents : 0;
  const remote = await input.openrouter.get(key.rows[0].key_hash);
  const differs = remote.limitUsdCents !== target || remote.limitReset !== "monthly";
  if (differs) await input.openrouter.setMonthlyLimit(key.rows[0].key_hash, target);
  await db.query("UPDATE company_os_box_ai_keys SET limit_usd_cents=$3,limit_set_at=$4 WHERE tenant_id=$1 AND instance_id=$2", [input.tenantId, input.instanceId, target, now]);
  if (differs)
    await aiAudit(db, input.tenantId, input.instanceId, "ai_limit_set", input.actor ?? "store (daily sync)", { month: allowance.month, limitUsdCents: target, previousUsdCents: remote.limitUsdCents, planEnded: !allowance.hasPlan }, now);
  if (!allowance.hasPlan) return { state: differs ? "stopped" : "unchanged", month: allowance.month, limitUsdCents: 0 };
  return { state: differs ? "set" : "unchanged", month: allowance.month, limitUsdCents: target };
}

/**
 * The day's sync for every registered box, each in its own transaction; one box's failure never stops
 * the others. Returns counts only (no box ids in the cron's answer).
 * @param {{ connect: () => Promise<any> }} pool
 * @param {{ now?: Date; actor?: string; openrouter: any }} input
 */
export async function syncAllAiLimits(pool, input) {
  const client0 = await pool.connect();
  let boxes;
  try {
    boxes = (await client0.query("SELECT tenant_id,instance_id FROM company_os_box_ai_keys ORDER BY registered_at")).rows;
  } finally {
    client0.release();
  }
  const counts = { set: 0, unchanged: 0, stopped: 0, marked: 0, no_plan: 0, no_key: 0, retired: 0, failed: 0 };
  for (const box of boxes) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await syncAiLimit(client, { tenantId: String(box.tenant_id), instanceId: String(box.instance_id), now: input.now, actor: input.actor, openrouter: input.openrouter });
      await client.query("COMMIT");
      counts[/** @type {keyof typeof counts} */ (result.state)] += 1;
    } catch {
      await client.query("ROLLBACK").catch(() => {});
      counts.failed += 1;
    } finally {
      client.release();
    }
  }
  // keys no longer registered: limit 0, once. Each one is checked again under its row lock in its own
  // transaction (Codex P2): a key registered again meanwhile has left the list and is not stopped;
  // registering it again waits for a stop that is under way.
  const listClient = await pool.connect();
  let retired;
  try {
    retired = (await listClient.query("SELECT key_hash FROM company_os_retired_ai_keys WHERE stopped_at IS NULL")).rows;
  } finally {
    listClient.release();
  }
  for (const { key_hash: hash } of retired) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const still = await client.query("SELECT tenant_id,instance_id FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL FOR UPDATE", [hash]);
      if (!still.rowCount) {
        await client.query("COMMIT");
        continue;
      }
      // Codex P2 (round 3): a marked box (test, Old School's own) is never touched, its old keys neither;
      // the key stays on the list and is stopped once the mark is gone
      if (await mark(client, String(still.rows[0].tenant_id), String(still.rows[0].instance_id))) {
        await client.query("COMMIT");
        counts.marked += 1;
        continue;
      }
      await input.openrouter.setMonthlyLimit(hash, 0);
      const now = input.now ?? new Date();
      await client.query("UPDATE company_os_retired_ai_keys SET stopped_at=$2 WHERE key_hash=$1", [hash, now]);
      await aiAudit(client, String(still.rows[0].tenant_id), String(still.rows[0].instance_id), "ai_key_stopped", input.actor ?? "store (daily sync)", {}, now);
      await client.query("COMMIT");
      counts.retired += 1;
    } catch {
      await client.query("ROLLBACK").catch(() => {});
      counts.failed += 1;
    } finally {
      client.release();
    }
  }
  return counts;
}

/**
 * What the box offers its administrator this month: the amounts, the francs left under the cap, and what
 * each amount buys (USD cents at the plan's rate). Null for a box that cannot top up by itself.
 * @param {Db} db
 * @param {{ tenantId: string; instanceId: string; now?: Date }} input
 */
export async function topUpOffer(db, input) {
  const now = input.now ?? new Date();
  const month = parseMonth(currentMonth(now));
  if (await mark(db, input.tenantId, input.instanceId)) return null;
  const key = await db.query("SELECT 1 FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2", [input.tenantId, input.instanceId]);
  const plan = key.rowCount ? await planInMonth(db, input.tenantId, input.instanceId, month) : null;
  if (!plan || !(Number(plan.top_up_usd_cents_per_chf) > 0)) return null;
  const bought = await db.query("SELECT coalesce(sum(amount_cents),0) AS cents FROM company_os_ai_top_ups WHERE tenant_id=$1 AND instance_id=$2 AND invoice_month=$3", [input.tenantId, input.instanceId, month.start.toISOString().slice(0, 10)]);
  const left = Math.max(0, Number(plan.top_up_cap_cents) - Number(bought.rows[0].cents));
  const rate = Number(plan.top_up_usd_cents_per_chf);
  return {
    month: month.label,
    leftChfCents: left,
    choices: centsList(plan.top_up_choices_cents).filter((cents) => cents > 0).map((cents) => ({ chfCents: cents, usdCents: Math.round((cents * rate) / 100), allowed: cents <= left })),
  };
}

/**
 * A top-up a box's administrator bought inside the box. Run it in a transaction: the invoice line, the
 * record and the key's new limit stand together, or none of them.
 * @param {Db} db
 * @param {{ tenantId: string; instanceId: string; amountChfCents: unknown; requestedBy: unknown; now?: Date; openrouter: { setMonthlyLimit: (hash: string, usdCents: number) => Promise<unknown> } }} input
 */
export async function topUpByBox(db, input) {
  const now = input.now ?? new Date();
  // the box's own administrator, by the name the box gives: never read as Old School's administrator
  const requestedBy = `in the box: ${administrator(input.requestedBy)}`.slice(0, 200);
  const amount = Number(input.amountChfCents);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new OrderError("top_up_amount_invalid", 400);
  // one top-up of a box at a time (the box's key row, the one syncAiLimit locks)
  const key = await db.query("SELECT key_hash FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [input.tenantId, input.instanceId]);
  if (!key.rowCount) throw new OrderError("ai_key_not_registered_ask_old_school", 409);
  if (await mark(db, input.tenantId, input.instanceId)) throw new OrderError("top_up_not_for_this_box", 409);
  const offer = await topUpOffer(db, { tenantId: input.tenantId, instanceId: input.instanceId, now });
  if (!offer) throw new OrderError("top_up_not_for_this_box", 409);
  const choice = offer.choices.find((item) => item.chfCents === amount);
  if (!choice) throw new OrderError("top_up_amount_not_offered", 400);
  if (!choice.allowed) throw new OrderError("top_up_cap_reached_ask_old_school", 409);
  // The hard stop first, and nothing written before OpenRouter took it: the new limit is this month's
  // allowance plus what this top-up buys (the same rounding as the invoice line). If OpenRouter
  // refuses, no invoice line, record or audit exists. If writing fails after it, the transaction
  // rolls back and the day's sync brings the limit back to the allowance.
  const before = await boxAllowance(db, { tenantId: input.tenantId, instanceId: input.instanceId, now });
  const target = before.usdCents + choice.usdCents;
  try {
    // inside the guard: a timeout after OpenRouter took the limit is put back too
    await input.openrouter.setMonthlyLimit(key.rows[0].key_hash, target);
    return await recordTopUp(db, { ...input, now, requestedBy, amount, offer, choice, target });
  } catch (error) {
    // nothing was written: the key goes back to the allowance it had (the day's sync repairs it if this fails too)
    await input.openrouter.setMonthlyLimit(key.rows[0].key_hash, before.usdCents).catch(() => {});
    throw error;
  }
}

/** The writes of a top-up OpenRouter took: the invoice line, the record, the key's limit, the audit line. */
async function recordTopUp(db, { tenantId, instanceId, now, requestedBy, amount, offer, choice, target }) {
  const input = { tenantId, instanceId };
  const line = await addInvoiceLine(db, { tenantId: input.tenantId, instanceId: input.instanceId, month: offer.month, kind: "ai-top-up",
    amountChf: (amount / 100).toFixed(2), administrator: requestedBy, description: "AI top-up (bought in the box)", now });
  const allowance = await boxAllowance(db, { tenantId: input.tenantId, instanceId: input.instanceId, now });
  if (allowance.usdCents !== target || line.allowanceUsdCents !== choice.usdCents) throw new OrderError("top_up_allowance_mismatch", 500);
  const month = parseMonth(offer.month);
  await db.query(
    "INSERT INTO company_os_ai_top_ups(id,tenant_id,instance_id,invoice_item_id,invoice_month,amount_cents,usd_cents,usd_cents_per_chf,requested_by,limit_usd_cents_after,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [randomUUID(), input.tenantId, input.instanceId, line.invoiceLineId, month.start.toISOString().slice(0, 10), amount, line.allowanceUsdCents, Number(allowance.plan.top_up_usd_cents_per_chf), requestedBy, allowance.usdCents, now.toISOString()],
  );
  await db.query("UPDATE company_os_box_ai_keys SET limit_usd_cents=$3,limit_set_at=$4 WHERE tenant_id=$1 AND instance_id=$2", [input.tenantId, input.instanceId, allowance.usdCents, now]);
  await aiAudit(db, input.tenantId, input.instanceId, "ai_top_up", requestedBy, { month: offer.month, amountChfCents: amount, usdCents: line.allowanceUsdCents, limitUsdCents: allowance.usdCents }, now);
  return { month: offer.month, amountChfCents: amount, usdCents: line.allowanceUsdCents, allowanceUsdCents: allowance.usdCents };
}
