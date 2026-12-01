// AI1 (CEO, 30 Nov 2026): a client box's monthly AI allowance, its OpenRouter key's limit, and top-ups.
//
// - The allowance of a month is each workflow's whole monthly allowance (also in its first month) plus
//   the month's top-ups (boxPlans.monthAllowanceUsdCents); the invoice counts days, the allowance not.
// - Ledger (CEO, 1 Dec 2026): a top-up stays until used, also in the next months; the allowance is used
//   first and does not carry over; at the contract's end the rest lapses to Old School (recorded, no refund).
//   A box on the ledger has a key with no reset at OpenRouter (see ledgerState); a box that cannot show its
//   balance yet keeps the monthly key below and is offered no top-up.
// - The hard stop is OpenRouter's limit on the box's own key (no reset on the ledger; else monthly). The store keeps
//   only the key's hash (registered by an administrator) and sets the limit to the allowance: when a box
//   tops up, and twice a day for every registered box, at 00:17 and 23:47 UTC (the sync also repairs a
//   limit that a failed commit, or a hand at OpenRouter, left different; the evening run stops the key of a
//   contract that ends with the month, before OpenRouter's monthly reset).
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
 * @param {{ tenantId: unknown; instanceId: unknown; keyHash: unknown; label?: unknown; administrator: unknown; now?: Date; openrouter?: any }} input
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
  const previous = await db.query("SELECT key_hash,ledger_since,period_month,usage_snapshot_micro,balance_micro FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [tenantId, instanceId]);
  // a ledger key waiting to be stopped that another box takes along is settled now, with a reading of it
  // (Codex P2, round 4); refused before anything is written
  // (round 5 review) under the row lock: a stop under way by the day's job is waited for, so the checks
  // below see what it wrote
  const waiting = (await db.query("SELECT tenant_id,instance_id,ledger_since,period_month,usage_snapshot_micro,retired_at FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL FOR UPDATE", [hash])).rows[0];
  const otherBoxLedger = (row) => Boolean(row && ledgerRow(row) && (String(row.tenant_id) !== tenantId || String(row.instance_id) !== instanceId));
  // round 8 review: a ledger key taken along by another box, also one not synced there yet
  const takenAlong = (row) => Boolean(row && row.ledger_since && (String(row.tenant_id) !== tenantId || String(row.instance_id) !== instanceId));
  if (otherBoxLedger(waiting) && (!input.openrouter || input.openrouter.configured === false)) throw new OrderError("ai_key_settle_needs_management_key", 409);
  // state table: a key taken along is read before anything is written (a key deleted at OpenRouter is
  // refused here, not after the retirement was claimed)
  if (takenAlong(waiting)) {
    if (!input.openrouter || input.openrouter.configured === false) throw new OrderError("ai_key_settle_needs_management_key", 409);
    await input.openrouter.get(hash);
  }
  // round 4 review: a ledger key waiting to be stopped carries a month that only a box without a key can
  // take on: one with a key of its own would drop it (and its balance, with no record of a lapse)
  const otherKey = previous.rowCount && previous.rows[0].key_hash !== hash;
  if (waiting && waiting.ledger_since && otherKey) throw new OrderError("ai_key_box_has_key", 409);
  // round 4 review: a box whose own ledger key waits to be stopped takes no other key: the new key would
  // start a fresh month while the waiting one's top-ups lapse. Register the waiting key again, then the
  // new one as its replacement (the box's month goes on)
  const ownWaiting = await db.query("SELECT ledger_since,period_month,usage_snapshot_micro FROM company_os_retired_ai_keys WHERE tenant_id=$1 AND instance_id=$2 AND key_hash<>$3 AND stopped_at IS NULL FOR UPDATE", [tenantId, instanceId, hash]);
  // (state table) also a key on the ledger not synced there yet
  if (ownWaiting.rows.some((row) => row.ledger_since)) throw new OrderError("ai_key_waiting_for_this_box", 409);
  // Codex P2 (round 5): a box whose ledger key the day's job stopped in this month has its month closed:
  // its allowance was used and what was left lapsed with a record. A key registered now would start the
  // month afresh and make the lapsed rest spendable again, so the box takes a key from the next month on.
  // Read from the box's own audit lines (round 5 review): a retired key's row is rewritten when another box
  // takes the key, an audit line never is
  const stopped = await db.query("SELECT detail FROM company_os_ai_audit WHERE tenant_id=$1 AND instance_id=$2 AND action='ai_key_stopped'", [tenantId, instanceId]);
  const closed = stopped.rows.some((row) => {
    const detail = typeof row.detail === "string" ? JSON.parse(row.detail) : row.detail;
    return Boolean(detail && detail.ledger && detail.periodMonth === currentMonth(now));
  });
  if (closed) throw new OrderError("ai_key_month_closed", 409);
  // Codex security P2 (round 8): a new key for a box that has one stops the old key at once, on every box
  // the store touches (a monthly one too): that needs the management key, refused before any write
  const marked = await mark(db, tenantId, instanceId);
  if (otherKey && !marked && (!input.openrouter || input.openrouter.configured === false)) throw new OrderError("ai_key_replace_needs_management_key", 409);
  let replaced = null;
  let stopNow = null;
  let oldDeleted = false;
  if (previous.rowCount && previous.rows[0].key_hash !== hash) {
    const old = previous.rows[0];
    // Codex P2 (round 8): also a key the box switched to the ledger but has not synced yet: its first
    // reading counts what it used this month (ledgerState's first-sync step)
    if (old.ledger_since) {
      // Codex P2 (round 2): a new key for a box on the ledger goes on with what the box has left this month:
      // the old key's spend in the period is read and counted against the new key from its first use, so
      // the new key never gets a fresh month (both keys are read; needs the management key)
      if (!input.openrouter || input.openrouter.configured === false) throw new OrderError("ai_key_settle_needs_management_key", 409);
      // an old key deleted at OpenRouter is read from the store's last stored reading (Codex P2, round 6);
      // the new key must then read with the same management key, so a 404 of another account never passes
      const state = await ledgerState(db, old, { tenantId, instanceId, now, openrouter: input.openrouter, deletedOk: true });
      if (state.remote.deleted) oldDeleted = true;
      if (state.lapseMicro > 0) await writeLedger(db, tenantId, instanceId, state, now, admin);
      const spentOld = Math.max(0, state.remote.usageMicro - state.snapshot);
      const fresh = await input.openrouter.get(hash);
      if (fresh.usageMicro === null) throw new OrderError("openrouter_usage_missing", 502);
      replaced = { period: state.period, snapshot: fresh.usageMicro - spentOld, balance: state.hasPlan ? state.balance : 0 };
    }
    // the old key is stopped; the box's balance stays on the box (ledger review 1)
    await retire(db, old.key_hash, tenantId, instanceId, admin, now, { balance: 0, ledgerSince: null });
    // Codex security P2 (round 5): with the management key at hand the old key is stopped at once (last,
    // below), so the box cannot spend its rest on both keys until the day's job; never on a marked box
    if (!marked) stopNow = old.key_hash;
  }
  // the same key registered again (a re-enrolled box taking it along) is no longer one to stop, and brings
  // its box's balance and ledger with it (ledger review 6). Claimed in one step (Codex P2, round 2): only a
  // retirement this registration actually removes is carried, never one the day's job has just stopped
  const carried = (await db.query("DELETE FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL RETURNING tenant_id,instance_id,balance_micro,ledger_since,period_month,usage_snapshot_micro,retired_at", [hash])).rows[0];
  // Codex P2 (round 4): the retired key holds its month as it was (period, snapshot, the balance carried
  // into the period). Back on the same box it goes on with exactly that month: this month's top-ups and
  // allowance are read from the box's lines once, never a second time. Another box (a re-enrolled one)
  // gets what was left of the old box's month, settled now, and starts its period here.
  let carry = { balance: Number(carried?.balance_micro ?? 0), ledgerSince: carried?.ledger_since ?? null, period: carried?.period_month ?? null, snapshot: carried?.usage_snapshot_micro ?? null };
  if (otherBoxLedger(carried)) {
    if (!input.openrouter || input.openrouter.configured === false) throw new OrderError("ai_key_settle_needs_management_key", 409);
    const settled = await settledBalance(db, { ...carried, key_hash: hash }, { tenantId: String(carried.tenant_id), instanceId: String(carried.instance_id), now, openrouter: input.openrouter });
    carry = { balance: settled.balanceMicro, ledgerSince: carried.ledger_since, period: `${settled.period}-01`, snapshot: settled.usageMicro };
    // round 5 review: the old box id's month went along with the key and is closed there, as at a stop
    // (its audit line names the month, so that id takes no new key for it)
    await aiAudit(db, String(carried.tenant_id), String(carried.instance_id), "ai_key_stopped", admin, { ledger: true, periodMonth: monthLabelOf(carried.period_month), movedTo: instanceId }, now);
  } else if (takenAlong(carried)) {
    // round 8 review: a key not synced on the ledger yet moves as it is (the new box's first sync counts
    // this month's use); the old id's month closes all the same, as of the month it was taken off
    await aiAudit(db, String(carried.tenant_id), String(carried.instance_id), "ai_key_stopped", admin, { ledger: true, periodMonth: currentMonth(new Date(carried.retired_at ?? now)), movedTo: instanceId }, now);
  }
  // Codex P2 (round 3): the same key registered again for the same box (a new label) changes only the label
  // and who registered it; its month (period, snapshot, balance, limit) stays as it is
  if (previous.rowCount && previous.rows[0].key_hash === hash) {
    await db.query("UPDATE company_os_box_ai_keys SET label=$3,registered_by=$4,registered_at=$5 WHERE tenant_id=$1 AND instance_id=$2", [tenantId, instanceId, label, admin, now]);
    await aiAudit(db, tenantId, instanceId, "ai_key_registered", admin, { label, sameKey: true }, now);
    return { tenantId, instanceId, label };
  }
  // a key registered (again) starts its own period: the snapshot is taken from it at the next sync
  await db.query(
    "INSERT INTO company_os_box_ai_keys(tenant_id,instance_id,key_hash,label,registered_by,registered_at,balance_micro,ledger_since,period_month,usage_snapshot_micro) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(tenant_id,instance_id) DO UPDATE SET key_hash=EXCLUDED.key_hash,label=EXCLUDED.label,registered_by=EXCLUDED.registered_by,registered_at=EXCLUDED.registered_at,limit_usd_cents=NULL,limit_set_at=NULL,period_month=NULL,usage_snapshot_micro=NULL,limit_micro=NULL",
    // a key taken along by a re-enrolled box goes on from where it stood when it was settled (Codex P2)
    [tenantId, instanceId, hash, label, admin, now, carry.balance, carry.ledgerSince, carry.period, carry.snapshot],
  );
  if (replaced) {
    await db.query("UPDATE company_os_box_ai_keys SET period_month=$3,usage_snapshot_micro=$4,balance_micro=$5 WHERE tenant_id=$1 AND instance_id=$2",
      [tenantId, instanceId, `${replaced.period}-01`, replaced.snapshot, replaced.balance]);
  }
  await aiAudit(db, tenantId, instanceId, "ai_key_registered", admin, oldDeleted ? { label, oldKeyDeletedAtOpenRouter: true, settledFrom: "stored reading" } : { label }, now);
  if (stopNow && oldDeleted) {
    // already gone at OpenRouter: nothing to stop
    await db.query("UPDATE company_os_retired_ai_keys SET stopped_at=$2 WHERE key_hash=$1", [stopNow, now]);
    await aiAudit(db, tenantId, instanceId, "ai_key_stopped", admin, { replaced: true, deletedAtOpenRouter: true }, now);
  } else if (stopNow) {
    // the last step: a refusal at OpenRouter fails the registration (nothing of it is kept); a failure after
    // it leaves the old key stopped while still registered, and the next sync sets its limit again
    await db.query("UPDATE company_os_retired_ai_keys SET stopped_at=$2 WHERE key_hash=$1", [stopNow, now]);
    await aiAudit(db, tenantId, instanceId, "ai_key_stopped", admin, { replaced: true }, now);
    // a key already deleted at OpenRouter (a leaked one, the urgent case) is stopped for good (round 5
    // review), but only when the same management key reads the new key: a 404 from a key of another account
    // or a wrong address never passes for a stop
    try {
      await input.openrouter.setMonthlyLimit(stopNow, 0);
    } catch (error) {
      if (!(error && error.status === 404)) throw error;
      await input.openrouter.get(hash);
    }
  }
  return { tenantId, instanceId, label };
}

async function retire(db, hash, tenantId, instanceId, admin, now, carry) {
  await db.query("INSERT INTO company_os_retired_ai_keys(key_hash,tenant_id,instance_id,retired_by,retired_at,stopped_at,balance_micro,ledger_since,period_month,usage_snapshot_micro) VALUES($1,$2,$3,$4,$5,NULL,$6,$7,$8,$9) ON CONFLICT(key_hash) DO UPDATE SET tenant_id=EXCLUDED.tenant_id,instance_id=EXCLUDED.instance_id,retired_by=EXCLUDED.retired_by,retired_at=EXCLUDED.retired_at,stopped_at=NULL,balance_micro=EXCLUDED.balance_micro,ledger_since=EXCLUDED.ledger_since,period_month=EXCLUDED.period_month,usage_snapshot_micro=EXCLUDED.usage_snapshot_micro",
    [hash, tenantId, instanceId, admin, now, carry.balance, carry.ledgerSince, carry.period ? `${carry.period}-01` : null, carry.snapshot ?? null]);
}

/**
 * Takes a box's key off the store (a re-enrolled box, a box given back). The key is stopped (limit 0)
 * by the day's sync, unless it is registered again first (for the box's new id).
 * @param {Db} db
 * @param {{ tenantId: unknown; instanceId: unknown; administrator: unknown; now?: Date; openrouter?: any; revoke?: boolean }} input
 */
export async function unregisterAiKey(db, input) {
  const tenantId = boxId(input.tenantId, "tenant");
  const instanceId = boxId(input.instanceId, "instance");
  const admin = administrator(input.administrator);
  const now = input.now ?? new Date();
  // the same lock as a registration of this box, so the two never cross
  await db.query("SELECT 1 FROM company_os_instance_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [tenantId, instanceId]);
  const key = await db.query("SELECT key_hash,balance_micro,ledger_since,period_month,usage_snapshot_micro FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [tenantId, instanceId]);
  if (!key.rowCount) throw new OrderError("ai_key_not_registered", 404);
  // Codex security P2 (round 6): a box given back (revoke) has its key stopped now, not at the day's job
  const revoke = input.revoke === true;
  if (revoke && (!input.openrouter || input.openrouter.configured === false)) throw new OrderError("ai_key_revoke_needs_management_key", 409);
  const row = key.rows[0];
  let carry = { balance: Number(row.balance_micro ?? 0), ledgerSince: row.ledger_since ?? null, period: null, snapshot: null };
  let unregisteredDeleted = false;
  if (ledgerRow(row)) {
    // Codex P2: the box's period is brought up to this month first, with a reading of the key (a month
    // change the sync has not seen yet). Codex P2 (round 4): the key keeps that month as it is (period,
    // snapshot, balance carried in); it is settled (this month's top-ups and spend) only when another box
    // takes it along or the day's job stops it, so the same box taking it back counts nothing twice
    if (!input.openrouter || input.openrouter.configured === false) throw new OrderError("ai_key_settle_needs_management_key", 409);
    // a key OpenRouter does not know (deleted there, or a management key of another account typed at the
    // prompt) is taken off with its month as stored, unsettled: the day's job settles it with the store's own
    // key, from the stored reading if it is really gone (Codex P2 round 6; state table)
    try {
      const state = await ledgerState(db, row, { tenantId, instanceId, now, openrouter: input.openrouter });
      if (state.lapseMicro > 0) await writeLedger(db, tenantId, instanceId, state, now, admin);
      carry = { balance: state.balance, ledgerSince: row.ledger_since, period: state.period, snapshot: state.snapshot };
    } catch (error) {
      if (!(error && error.status === 404)) throw error;
      unregisteredDeleted = true;
      carry = { balance: Number(row.balance_micro ?? 0), ledgerSince: row.ledger_since, period: monthLabelOf(row.period_month), snapshot: row.usage_snapshot_micro };
    }
  }
  // the box's balance goes with the key (ledger review 6): back onto the box if the key is registered again,
  // a lapse with a record if the day's job stops it
  await retire(db, row.key_hash, tenantId, instanceId, admin, now, carry);
  await db.query("DELETE FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2", [tenantId, instanceId]);
  await aiAudit(db, tenantId, instanceId, "ai_key_unregistered", admin, { ...(revoke ? { revoke: true } : {}), ...(unregisteredDeleted ? { notFoundAtOpenRouter: true, settledBy: "the day's job" } : {}) }, now);
  // a marked box (test, Old School's own) is never touched; its key waits on the list as before
  if (revoke) {
    // round 6 review: said plainly when nothing was stopped
    if (await mark(db, tenantId, instanceId)) return { tenantId, instanceId, unregistered: true, stopped: false, reason: "marked" };
    // a key OpenRouter does not know is left to the day's job, which reads it with the store's own key
    if (!unregisteredDeleted) {
      try {
        await input.openrouter.get(row.key_hash);
      } catch (error) {
        if (!(error && error.status === 404)) throw error;
        unregisteredDeleted = true;
      }
    }
    if (unregisteredDeleted) return { tenantId, instanceId, unregistered: true, stopped: false, reason: "not_found_at_openrouter" };
    const kept = (await db.query("SELECT tenant_id,instance_id,balance_micro,ledger_since,period_month,usage_snapshot_micro,retired_at FROM company_os_retired_ai_keys WHERE key_hash=$1 FOR UPDATE", [row.key_hash])).rows[0];
    await stopRetired(db, row.key_hash, kept, { now, actor: admin, openrouter: input.openrouter });
    return { tenantId, instanceId, unregistered: true, stopped: true };
  }
  return { tenantId, instanceId, unregistered: true };
}

/**
 * Stops a retired key (limit 0) and records what its box had left: a ledger key's month is settled first,
 * read just before the key stops (Codex P2, round 4), and its line names the month it closes for its box
 * (Codex P2, round 5); the rest lapses to Old School (recorded, never refunded). OpenRouter is called
 * last, so a refusal there leaves nothing written. Run it in a transaction, with the retired row locked.
 * @param {Db} db
 */
async function stopRetired(db, hash, kept, { now, actor, openrouter, deletedOk }) {
  const tenantId = String(kept.tenant_id);
  const instanceId = String(kept.instance_id);
  const settled = ledgerRow(kept) ? await settledBalance(db, { ...kept, key_hash: hash }, { tenantId, instanceId, now, openrouter, deletedOk }) : null;
  const lapsed = settled ? settled.balanceMicro : Number(kept.balance_micro ?? 0);
  await db.query("UPDATE company_os_retired_ai_keys SET stopped_at=$2 WHERE key_hash=$1", [hash, now]);
  if (lapsed > 0) {
    await db.query("INSERT INTO company_os_ai_top_up_lapses(id,tenant_id,instance_id,amount_micro,period_month,lapsed_at) VALUES($1,$2,$3,$4,$5,$6)",
      [randomUUID(), tenantId, instanceId, lapsed, `${currentMonth(now)}-01`, now.toISOString()]);
  }
  // a key OpenRouter no longer knows is already stopped for good (Codex P2, round 6)
  const gone = (deleted) => (deleted ? { deletedAtOpenRouter: true, settledFrom: "stored reading" } : {});
  // a key on the ledger closes its box's month, also one not synced there yet (state table)
  // (round 8 review) one never synced there closes the month it was taken off, not the month of the stop
  const line = (deleted) => (kept.ledger_since ? { ledger: true, periodMonth: monthLabelOf(kept.period_month) ?? currentMonth(new Date(kept.retired_at ?? now)), lapsedMicro: lapsed, ...gone(deleted) } : gone(deleted));
  // round 9 review: every write first, OpenRouter last, so a failed write never leaves a key stopped there
  // while the store still holds it (a revoke the next sync would undo)
  if (settled?.deleted) {
    await aiAudit(db, tenantId, instanceId, "ai_key_stopped", actor, line(true), now);
    return;
  }
  await aiAudit(db, tenantId, instanceId, "ai_key_stopped", actor, line(false), now);
  try {
    await openrouter.setMonthlyLimit(hash, 0);
  } catch (error) {
    if (!(deletedOk && error && error.status === 404)) throw error;
    // already gone at OpenRouter: recorded as such
    await aiAudit(db, tenantId, instanceId, "ai_key_stopped", actor, line(true), now);
  }
}

/** The registered keys with their last limit (never a key). @param {Db} db */
export async function aiKeys(db) {
  const rows = await db.query("SELECT tenant_id,instance_id,label,registered_by,registered_at,limit_usd_cents,limit_set_at,ledger_since,balance_micro FROM company_os_box_ai_keys ORDER BY registered_at");
  // a box can have several enrolled keys over time: the label of a live one, once per box
  const boxes = await db.query("SELECT tenant_id,instance_id,label FROM company_os_instance_keys WHERE revoked_at IS NULL AND label IS NOT NULL");
  const boxLabel = new Map(boxes.rows.map((row) => [`${row.tenant_id}/${row.instance_id}`, row.label]));
  return rows.rows.map((row) => ({ tenantId: row.tenant_id, instanceId: row.instance_id, label: row.label, boxLabel: boxLabel.get(`${row.tenant_id}/${row.instance_id}`) ?? null, registeredBy: row.registered_by,
    registeredAt: new Date(row.registered_at).toISOString(), limitUsdCents: row.limit_usd_cents === null ? null : Number(row.limit_usd_cents), limitSetAt: row.limit_set_at ? new Date(row.limit_set_at).toISOString() : null,
    // AI1 ledger: a key on the ledger has no monthly reset; its limit counts its lifetime usage, and the
    // top-up balance carried into this period is shown beside it
    ledger: Boolean(row.ledger_since), topUpBalanceUsdCents: row.ledger_since ? Math.floor(Number(row.balance_micro ?? 0) / MICRO_PER_CENT) : null }));
}

const MICRO_PER_CENT = 10_000;
/** How close to a month change the evening run stops the keys of contracts that end with it. */
const ENDING_WINDOW_MS = 30 * 60 * 1000;

/** Whether the next month starts within the window and the box's plan holds no day of it (Codex security P2, round 10). */
async function endingSoon(db, tenantId, instanceId, now) {
  const soon = currentMonth(new Date(now.getTime() + ENDING_WINDOW_MS));
  if (soon === currentMonth(now)) return false;
  return !(await planInMonth(db, tenantId, instanceId, parseMonth(soon)));
}

/**
 * AI1 ledger: what a month gives a box, in micro-dollars: its workflows' allowance (each whole; it does not
 * carry over) and the month's top-ups (they carry over until used). Nothing for a month without a plan.
 * @param {Db} db
 */
async function monthParts(db, tenantId, instanceId, monthLabel) {
  const month = parseMonth(monthLabel);
  const plan = await planInMonth(db, tenantId, instanceId, month);
  if (!plan) return { plan: null, allowanceMicro: 0, topUpMicro: 0 };
  const lines = await invoiceLines(db, { month: month.label, tenantId, instanceId, withoutTotals: true });
  const topUpCents = lines.filter((line) => line.line === "ai_top_up").reduce((sum, line) => sum + Number(line.monthAllowanceUsdCents ?? 0), 0);
  const allCents = monthAllowanceUsdCents(lines);
  return { plan, allowanceMicro: (allCents - topUpCents) * MICRO_PER_CENT, topUpMicro: topUpCents * MICRO_PER_CENT };
}

/**
 * A period's month as "YYYY-MM". The Postgres driver reads a DATE as local midnight, so a Date is read in
 * local time (ledger review 3: on a machine in Zurich, toISOString() gives the month before).
 * @param {string | Date | null} value
 */
export function monthLabelOf(value) {
  if (!value) return null;
  if (value instanceof Date) return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}`;
  return String(value).slice(0, 7);
}

/** The months from `from` up to, not including, `until` ("YYYY-MM"). */
function monthsBetween(from, until) {
  const months = [];
  let [year, month] = from.split("-").map(Number);
  while (`${year}-${String(month).padStart(2, "0")}` < until && months.length < 120) {
    months.push(`${year}-${String(month).padStart(2, "0")}`);
    month += 1;
    if (month > 12) { month = 1; year += 1; }
  }
  return months;
}

/**
 * Reads a key at OpenRouter. With `stored` (supervisor, 1 Dec: Codex P2 round 6), a key OpenRouter no
 * longer knows (404: deleted there, a leaked key) is read as the store last stored it, its usage at the
 * period's start, nothing used since: so it can still be replaced, taken off and stopped. Recorded as such.
 */
async function readKey(openrouter, hash, stored) {
  try {
    return { ...(await openrouter.get(hash)), deleted: false };
  } catch (error) {
    if (!stored || !(error && error.status === 404)) throw error;
    // without a stored reading (never synced on the ledger) nothing is counted as used this month
    return { limitMicro: null, usageMicro: stored.usageMicro, usageMonthlyMicro: stored.usageMicro === 0 ? 0 : null, limitReset: null, deleted: true };
  }
}

/** A key row on the ledger with its period started. */
function ledgerRow(row) {
  return Boolean(row.ledger_since && row.period_month && row.usage_snapshot_micro !== null && row.usage_snapshot_micro !== undefined);
}

/**
 * What a retired ledger key's box has left now (Codex P2, round 4): the key's spend since its period
 * started, paid from that period's allowance first, then from the balance carried in plus that month's
 * top-ups. Only the period's own month counts (round 4 review): a retired key's limit is never raised
 * again, so a later month's allowance never reached it. Reads the key.
 * @param {Db} db
 */
async function settledBalance(db, key, input) {
  const remote = await readKey(input.openrouter, key.key_hash, input.deletedOk ? { usageMicro: Number(key.usage_snapshot_micro) } : null);
  if (remote.usageMicro === null) throw new OrderError("openrouter_usage_missing", 502);
  const current = currentMonth(input.now);
  const { allowanceMicro, topUpMicro } = await monthParts(db, input.tenantId, input.instanceId, monthLabelOf(key.period_month) ?? current);
  const spent = Math.max(0, remote.usageMicro - Number(key.usage_snapshot_micro));
  const balanceMicro = Math.max(0, Number(key.balance_micro ?? 0) + topUpMicro - Math.max(0, spent - allowanceMicro));
  return { balanceMicro, usageMicro: remote.usageMicro, period: current, deleted: remote.deleted };
}

/**
 * AI1 ledger (CEO, 1 Dec 2026): the key's limit against its lifetime usage, never reset at OpenRouter.
 * The box's period starts at the store's first sync in a month (so nothing must be read at an exact
 * moment): at that sync the spend of the period that ended is the lifetime usage now minus the snapshot
 * taken at its start; it is paid from that month's allowance first, then from the top-up balance carried
 * in plus that month's top-ups; the rest carries into the new period. A box with no plan in the new
 * period (its contract ended) has its rest lapse to Old School (recorded, never refunded) and its key
 * stops at its usage. The limit is always: snapshot + this period's allowance + balance + this month's
 * top-ups (+ a top-up being bought). Nothing is written here: the caller sets the limit first, then writes.
 * @param {Db} db
 * @param {{ key_hash: string; period_month: string | Date | null; usage_snapshot_micro: unknown; balance_micro: unknown }} key
 * @param {{ tenantId: string; instanceId: string; now: Date; extraMicro?: number; openrouter: { get: (hash: string) => Promise<{ limitMicro: number | null; usageMicro: number | null; usageMonthlyMicro?: number | null; limitReset: string | null }> } }} input
 */
async function ledgerState(db, key, input) {
  const current = currentMonth(input.now);
  const remote = await readKey(input.openrouter, key.key_hash, input.deletedOk ? { usageMicro: ledgerRow(key) ? Number(key.usage_snapshot_micro) : 0 } : null);
  if (remote.usageMicro === null) throw new OrderError("openrouter_usage_missing", 502);
  let period = monthLabelOf(key.period_month);
  let snapshot = key.usage_snapshot_micro === null || key.usage_snapshot_micro === undefined ? null : Number(key.usage_snapshot_micro);
  let balance = Number(key.balance_micro ?? 0);
  let lapseMicro = 0;
  let rolled = false;
  const now = await monthParts(db, input.tenantId, input.instanceId, current);
  if (period === null || snapshot === null) {
    // The first ledger sync of this key (the box switched, or a new key replaced the old one): its period
    // is this month, starting where the key stood on the 1st, so what it already used this month counts
    // against this month's allowance (ledger review 2: no second allowance for a switch mid-month). The
    // box's balance stays (ledger review 1: a new key keeps the box's top-ups, never the old key's usage).
    period = current;
    snapshot = Math.max(0, remote.usageMicro - Math.min(remote.usageMicro, remote.usageMonthlyMicro ?? 0));
    rolled = true;
  } else if (period !== current) {
    // every month since the period started counts, also one the sync missed (ledger review 4): its
    // allowance and its top-ups; the spend since the snapshot is paid from the allowances first.
    // Accepted (supervisor, 1 Dec): when the sync missed more than one month change, the allowances of
    // those months are added up, so a month's unused allowance can cover a later month's spend, in the
    // client's favour; OpenRouter gives no usage per past month to split it.
    let allowanceMicro = 0;
    let topUpMicro = 0;
    for (const month of monthsBetween(period, current)) {
      const parts = await monthParts(db, input.tenantId, input.instanceId, month);
      allowanceMicro += parts.allowanceMicro;
      topUpMicro += parts.topUpMicro;
    }
    // Codex P2 (round 7): what the key used since the 1st (OpenRouter's monthly count) belongs to the new
    // month, never to the period that ended: that one is settled at where the key stood on the 1st, and the
    // new period starts there. Without a monthly count, or with no plan in the new month (the key spent
    // on the old limit; nothing carries on), at the usage now
    const monthStart = !now.plan || remote.usageMonthlyMicro === null || remote.usageMonthlyMicro === undefined
      ? remote.usageMicro
      : Math.max(snapshot, remote.usageMicro - Math.min(remote.usageMicro, remote.usageMonthlyMicro));
    const spent = Math.max(0, monthStart - snapshot);
    const fromTopUps = Math.max(0, spent - allowanceMicro);
    // an overshoot (OpenRouter's last request past the limit) never makes the balance negative
    balance = Math.max(0, balance + topUpMicro - fromTopUps);
    if (!now.plan) {
      lapseMicro = balance;
      balance = 0;
    }
    period = current;
    snapshot = monthStart;
    rolled = true;
  }
  const target = Math.max(0, now.plan ? snapshot + now.allowanceMicro + balance + now.topUpMicro + (input.extraMicro ?? 0) : snapshot);
  return { remote, period, snapshot, balance, lapseMicro, rolled, target, hasPlan: Boolean(now.plan), allowanceMicro: now.allowanceMicro, topUpMicro: now.topUpMicro };
}

/** Writes a ledger state OpenRouter took. @param {Db} db */
async function writeLedger(db, tenantId, instanceId, state, now, actor) {
  await db.query("UPDATE company_os_box_ai_keys SET period_month=$3,usage_snapshot_micro=$4,balance_micro=$5,limit_micro=$6,limit_usd_cents=$7,limit_set_at=$8 WHERE tenant_id=$1 AND instance_id=$2",
    [tenantId, instanceId, `${state.period}-01`, state.snapshot, state.balance, state.target, Math.floor(state.target / MICRO_PER_CENT), now]);
  if (state.lapseMicro > 0) {
    await db.query("INSERT INTO company_os_ai_top_up_lapses(id,tenant_id,instance_id,amount_micro,period_month,lapsed_at) VALUES($1,$2,$3,$4,$5,$6)",
      [randomUUID(), tenantId, instanceId, state.lapseMicro, `${state.period}-01`, now.toISOString()]);
    await aiAudit(db, tenantId, instanceId, "ai_limit_set", actor, { lapsedTopUpMicro: state.lapseMicro, reason: "contract ended; the unused top-up balance lapses to Old School (no refund)" }, now);
  }
}

/**
 * A box says it can show the ledger (its AI page reads the store's plan answer); from then on the store
 * keeps its key without the monthly reset and offers it top-ups that carry over. Nothing for a box
 * without a registered key or a marked one. @param {Db} db
 */
export async function enableLedger(db, input) {
  if (await mark(db, input.tenantId, input.instanceId)) return false;
  const now = input.now ?? new Date();
  const updated = await db.query("UPDATE company_os_box_ai_keys SET ledger_since=$3 WHERE tenant_id=$1 AND instance_id=$2 AND ledger_since IS NULL", [input.tenantId, input.instanceId, now]);
  return Boolean(updated.rowCount);
}

/** The box's ledger as the store last set it (no OpenRouter call), for its plan answer. @param {Db} db */
export async function ledgerView(db, input) {
  const row = (await db.query("SELECT ledger_since,period_month,balance_micro FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2", [input.tenantId, input.instanceId])).rows[0];
  if (!row || !row.ledger_since) return { ledger: false, topUpBalanceUsdCents: null };
  return { ledger: true, periodMonth: monthLabelOf(row.period_month), topUpBalanceUsdCents: Math.floor(Number(row.balance_micro ?? 0) / MICRO_PER_CENT) };
}

/**
 * Sets one box's key limit to its allowance this month. Nothing for a marked box, a box with no plan
 * this month, or a box without a registered key. Run it in a transaction.
 * @param {Db} db
 * @param {{ tenantId: string; instanceId: string; now?: Date; actor?: string; openrouter: any }} input
 */
export async function syncAiLimit(db, input) {
  const now = input.now ?? new Date();
  const key = await db.query("SELECT key_hash,limit_usd_cents,ledger_since,period_month,usage_snapshot_micro,balance_micro FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [input.tenantId, input.instanceId]);
  if (!key.rowCount) return { state: "no_key" };
  const allowance = await boxAllowance(db, { tenantId: input.tenantId, instanceId: input.instanceId, now });
  if (allowance.marked) return { state: "marked" };
  // A box with no plan this month: before its first plan (an office box being prepared) its key stays
  // as Old School made it; after its plan ended, the key stops (limit 0),
  // so a box whose contract ended does not keep spending Old School's credit.
  if (!allowance.hasPlan && !(await hadPlan(db, input.tenantId, input.instanceId, now))) return { state: "no_plan" };
  // Codex security P2 (round 10): in the last half hour of a month (the evening run, 23:47 UTC), a box whose
  // plan holds no day of the next month has its key stopped now, before OpenRouter's monthly reset at 00:00
  // gives a monthly key a fresh month: a monthly key to 0, a ledger key at its usage. The month change's sync
  // then settles the ledger and records the lapse as before
  if (allowance.hasPlan && (await endingSoon(db, input.tenantId, input.instanceId, now))) {
    const hash = key.rows[0].key_hash;
    const remote = await input.openrouter.get(hash);
    const ledgerKey = Boolean(key.rows[0].ledger_since);
    if (ledgerKey && remote.usageMicro === null) throw new OrderError("openrouter_usage_missing", 502);
    const differs = ledgerKey ? remote.limitMicro !== remote.usageMicro || remote.limitReset !== null : remote.limitUsdCents !== 0 || remote.limitReset !== "monthly";
    if (differs) {
      if (ledgerKey) await input.openrouter.setLedgerLimit(hash, remote.usageMicro);
      else await input.openrouter.setMonthlyLimit(hash, 0);
      await aiAudit(db, input.tenantId, input.instanceId, "ai_limit_set", input.actor ?? "store (daily sync)", { month: allowance.month, planEnds: true, reason: "the contract ends at the month change", ...(ledgerKey ? { limitMicro: remote.usageMicro } : { limitUsdCents: 0 }) }, now);
    }
    return { state: differs ? "stopped" : "unchanged", month: allowance.month, limitUsdCents: ledgerKey ? Math.floor(Number(remote.usageMicro) / MICRO_PER_CENT) : 0, ending: true };
  }
  if (key.rows[0].ledger_since) {
    // AI1 ledger: OpenRouter takes the limit first; the ledger is written only once it did
    const state = await ledgerState(db, key.rows[0], { tenantId: input.tenantId, instanceId: input.instanceId, now, openrouter: input.openrouter });
    const differs = state.remote.limitMicro !== state.target || state.remote.limitReset !== null;
    if (differs) await input.openrouter.setLedgerLimit(key.rows[0].key_hash, state.target);
    await writeLedger(db, input.tenantId, input.instanceId, state, now, input.actor ?? "store (daily sync)");
    if (differs)
      await aiAudit(db, input.tenantId, input.instanceId, "ai_limit_set", input.actor ?? "store (daily sync)", { month: state.period, limitMicro: state.target, previousMicro: state.remote.limitMicro, balanceMicro: state.balance, rolled: state.rolled, planEnded: !state.hasPlan }, now);
    const limitUsdCents = Math.floor(state.target / MICRO_PER_CENT);
    if (!state.hasPlan) return { state: differs ? "stopped" : "unchanged", month: state.period, limitUsdCents, balanceUsdCents: 0, lapsedUsdCents: Math.floor(state.lapseMicro / MICRO_PER_CENT) };
    return { state: differs ? "set" : "unchanged", month: state.period, limitUsdCents, balanceUsdCents: Math.floor(state.balance / MICRO_PER_CENT) };
  }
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
    retired = (await listClient.query("SELECT key_hash FROM company_os_retired_ai_keys WHERE stopped_at IS NULL ORDER BY retired_at, key_hash")).rows;
  } finally {
    listClient.release();
  }
  for (const { key_hash: hash } of retired) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const still = await client.query("SELECT tenant_id,instance_id,balance_micro,ledger_since,period_month,usage_snapshot_micro,retired_at FROM company_os_retired_ai_keys WHERE key_hash=$1 AND stopped_at IS NULL FOR UPDATE", [hash]);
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
      // a 404 is taken as "deleted at OpenRouter" only once another key read fine in this run: the store's
      // management key and address work (state table)
      await stopRetired(client, hash, still.rows[0], { now: input.now ?? new Date(), actor: input.actor ?? "store (daily sync)", openrouter: input.openrouter, deletedOk: counts.set + counts.unchanged + counts.stopped + counts.retired > 0 });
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
  // AI1 ledger: top-ups carry over, so only a box on the ledger is offered one (a box that cannot show its
  // balance yet keeps today's monthly key and buys no top-up by itself; Old School's own top-up still goes)
  const key = await db.query("SELECT 1 FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2 AND ledger_since IS NOT NULL", [input.tenantId, input.instanceId]);
  const plan = key.rowCount ? await planInMonth(db, input.tenantId, input.instanceId, month) : null;
  if (!plan || !(Number(plan.top_up_usd_cents_per_chf) > 0)) return null;
  // round 10 review: no top-up in the last half hour of a contract (the evening run has stopped the key; it
  // would lapse minutes later)
  if (await endingSoon(db, input.tenantId, input.instanceId, now)) return null;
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
 * @param {{ tenantId: string; instanceId: string; amountChfCents: unknown; requestedBy: unknown; now?: Date; finish?: (result: any) => Promise<void>; openrouter: { get: (hash: string) => Promise<{ limitMicro: number | null; usageMicro: number | null; limitReset: string | null }>; setLedgerLimit: (hash: string, micro: number) => Promise<unknown>; setMonthlyLimit: (hash: string, usdCents: number) => Promise<unknown> } }} input
 */
export async function topUpByBox(db, input) {
  const now = input.now ?? new Date();
  // the box's own administrator, by the name the box gives: never read as Old School's administrator
  const requestedBy = `in the box: ${administrator(input.requestedBy)}`.slice(0, 200);
  const amount = Number(input.amountChfCents);
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new OrderError("top_up_amount_invalid", 400);
  // one top-up of a box at a time (the box's key row, the one syncAiLimit locks)
  const key = await db.query("SELECT key_hash,ledger_since,period_month,usage_snapshot_micro,balance_micro FROM company_os_box_ai_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [input.tenantId, input.instanceId]);
  if (!key.rowCount) throw new OrderError("ai_key_not_registered_ask_old_school", 409);
  if (await mark(db, input.tenantId, input.instanceId)) throw new OrderError("top_up_not_for_this_box", 409);
  const offer = await topUpOffer(db, { tenantId: input.tenantId, instanceId: input.instanceId, now });
  if (!offer) throw new OrderError("top_up_not_for_this_box", 409);
  const choice = offer.choices.find((item) => item.chfCents === amount);
  if (!choice) throw new OrderError("top_up_amount_not_offered", 400);
  if (!choice.allowed) throw new OrderError("top_up_cap_reached_ask_old_school", 409);
  // The hard stop first, and nothing written before OpenRouter took it: the new limit is the ledger's
  // (snapshot + this period's allowance + balance + this month's top-ups) plus what this top-up buys (the
  // same rounding as the invoice line). If OpenRouter refuses, no invoice line, record, ledger change or
  // audit exists; any failure after it puts the key's previous limit back.
  const state = await ledgerState(db, key.rows[0], { tenantId: input.tenantId, instanceId: input.instanceId, now, extraMicro: choice.usdCents * MICRO_PER_CENT, openrouter: input.openrouter });
  try {
    // inside the guard: a timeout after OpenRouter took the limit is put back too
    await input.openrouter.setLedgerLimit(key.rows[0].key_hash, state.target);
    const result = await recordTopUp(db, { ...input, now, requestedBy, amount, offer, choice, state });
    // Codex P2 (round 9): the caller's last steps (the request's stored answer, the COMMIT) run inside this
    // guard too, so a purchase that rolls back after OpenRouter took the limit puts the previous limit back
    if (input.finish) await input.finish(result);
    return result;
  } catch (error) {
    // the key's previous limit, with its previous reset (ledger review 7: a key still on the monthly reset
    // must not come back as a lifetime limit, which would stop the box)
    if (state.remote.limitMicro !== null) {
      const back = state.remote.limitReset === "monthly"
        ? input.openrouter.setMonthlyLimit(key.rows[0].key_hash, Math.round(state.remote.limitMicro / MICRO_PER_CENT))
        : input.openrouter.setLedgerLimit(key.rows[0].key_hash, state.remote.limitMicro);
      await Promise.resolve(back).catch(() => {});
    }
    throw error;
  }
}

/** The writes of a top-up OpenRouter took: the invoice line, the record, the ledger, the audit line. */
async function recordTopUp(db, { tenantId, instanceId, now, requestedBy, amount, offer, choice, state }) {
  const line = await addInvoiceLine(db, { tenantId, instanceId, month: offer.month, kind: "ai-top-up",
    amountChf: (amount / 100).toFixed(2), administrator: requestedBy, description: "AI top-up (bought in the box)", now });
  if (line.allowanceUsdCents !== choice.usdCents) throw new OrderError("top_up_allowance_mismatch", 500);
  const parts = await monthParts(db, tenantId, instanceId, offer.month);
  if (state.snapshot + parts.allowanceMicro + state.balance + parts.topUpMicro !== state.target) throw new OrderError("top_up_allowance_mismatch", 500);
  const month = parseMonth(offer.month);
  const plan = await planInMonth(db, tenantId, instanceId, month);
  await db.query(
    "INSERT INTO company_os_ai_top_ups(id,tenant_id,instance_id,invoice_item_id,invoice_month,amount_cents,usd_cents,usd_cents_per_chf,requested_by,limit_usd_cents_after,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [randomUUID(), tenantId, instanceId, line.invoiceLineId, month.start.toISOString().slice(0, 10), amount, line.allowanceUsdCents, Number(plan.top_up_usd_cents_per_chf), requestedBy, Math.floor(state.target / MICRO_PER_CENT), now.toISOString()],
  );
  await writeLedger(db, tenantId, instanceId, state, now, requestedBy);
  await aiAudit(db, tenantId, instanceId, "ai_top_up", requestedBy, { month: offer.month, amountChfCents: amount, usdCents: line.allowanceUsdCents, limitMicro: state.target, balanceMicro: state.balance }, now);
  return { month: offer.month, amountChfCents: amount, usdCents: line.allowanceUsdCents, allowanceUsdCents: Math.floor((parts.allowanceMicro + parts.topUpMicro) / MICRO_PER_CENT), topUpBalanceUsdCents: Math.floor(state.balance / MICRO_PER_CENT) };
}
