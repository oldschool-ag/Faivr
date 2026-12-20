// UR1 (CEO, 16 Nov 2026): update rings for the Truchsess system release.
//
//   - The test ring: at most one box (box 2), set only by an administrator. It gets the newest
//     published release, as every box did before UR1.
//   - The normal ring: every other box, and every new box. It gets the newest release that the
//     test box has run for at least 24 hours with no problem reported by the test box for it.
//
// The store decides the ring from the box's enrolment (the signed tenant and box id), never from
// anything the box sends. What the box sends is only its report: the release it runs (running)
// and a release it left after a failed self-check or a Roll back (problem), inside the signed
// query of its release request. Only the test box's report is kept: it is the only one that counts,
// and no other box can make the store write rows. The strongest signal the box has: the release runs, its self-check passed
// (a failed self-check returns the box to the previous version by itself and is reported as a
// problem), and the box keeps reporting it. A test box that goes quiet blocks the move: the
// 24 hours count only up to its last report.
//
// The normal ring moves by itself only forward (to a release published later than its own), only
// while it is not held, and only to a release with no problem reported by the test box. An
// administrator can hold it, and release a named release now (which ends the hold). Every ring
// change, hold, release and automatic move is written to company_os_release_audit.
//
// Plain JavaScript on purpose: the admin command runs with node and no build step.
import { randomUUID } from "node:crypto";

export const RELEASE_TAG = /^truchsess-iso-[A-Za-z0-9._-]{1,100}$/;
export const TEST_RUN_HOURS = 24;
const TEST_RUN_MS = TEST_RUN_HOURS * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const WAITING_DATED = "A newer version is being tested and comes to this box after {date}.";
export const WAITING_UNDATED = "A newer version is being tested and comes to this box one day after the test box runs it.";
export const WAITING_HELD = "A newer version is being tested. It comes to this box when Old School releases it.";
export const WAITING_SOON = "A newer version has been tested and comes to this box soon.";

export class RingError extends Error {
  /** @param {string} code @param {number} [status] */
  constructor(code, status = 409) {
    super(code);
    this.name = "RingError";
    this.code = code;
    this.status = status;
  }
}

/** @param {unknown} value */
function who(value) {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name || name.length > 200 || /[\r\n\t]/.test(name)) throw new RingError("administrator_required", 400);
  return name;
}

/** @param {unknown} value @param {string} field */
export function releaseTag(value, field = "tag") {
  if (typeof value !== "string" || !RELEASE_TAG.test(value)) throw new RingError(`${field}_invalid`, 400);
  return value;
}

/** @param {unknown} value @param {string} field */
function boxId(value, field) {
  if (typeof value !== "string" || !UUID.test(value)) throw new RingError(`${field}_invalid`, 400);
  return value.toLowerCase();
}

/** @param {unknown} value */
function reason(value) {
  if (value === undefined || value === null || value === "") return null;
  const text = String(value).trim();
  if (text.length > 500 || /[\r\n]/.test(text)) throw new RingError("reason_invalid", 400);
  return text || null;
}

/** @param {unknown} value */
const ms = (value) => (value instanceof Date ? value.getTime() : Date.parse(String(value ?? "")));
/** @param {unknown} value */
const iso = (value) => new Date(ms(value)).toISOString();

/**
 * The box's report in its signed release request: ?running=<tag>&problem=<tag>, both optional.
 * @param {URLSearchParams} params
 */
export function parseReleaseReport(params) {
  const running = params.get("running");
  const problem = params.get("problem");
  if (running !== null && !RELEASE_TAG.test(running)) throw new RingError("release_report_invalid", 400);
  if (problem !== null && !RELEASE_TAG.test(problem)) throw new RingError("release_report_invalid", 400);
  return { running, problem };
}

/**
 * @typedef {{ query: (sql: string, values?: unknown[]) => Promise<{ rows: any[]; rowCount: number | null }> }} Db
 */

/** @param {Db} db @param {{ action: string; tag?: string | null; tenantId?: string | null; instanceId?: string | null; administrator: string; detail?: string | null; now: Date }} entry */
export async function auditRelease(db, entry) {
  await db.query(
    "INSERT INTO company_os_release_audit(id,action,tag,tenant_id,instance_id,administrator,detail,created_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
    [randomUUID(), entry.action, entry.tag ?? null, entry.tenantId ?? null, entry.instanceId ?? null, entry.administrator, entry.detail ?? null, entry.now],
  );
}

/** The box in the test ring, or null. @param {Db} db */
export async function testBox(db) {
  const found = await db.query("SELECT tenant_id,instance_id,set_by,set_at,note FROM company_os_release_test_box WHERE slot='test'");
  return found.rows[0] ?? null;
}

/** "test" or "normal", from the store's own record of the box; nothing the box sends decides it. @param {Db} db @param {{ tenantId: string; instanceId: string }} box */
export async function ringOf(db, box) {
  const found = await db.query("SELECT 1 FROM company_os_release_test_box WHERE slot='test' AND tenant_id=$1 AND instance_id=$2", [box.tenantId, box.instanceId]);
  return found.rowCount ? "test" : "normal";
}

/** The normal ring's row exists (the migration seeds it; this keeps a fresh database working). @param {Db} db */
async function ensureNormalRing(db) {
  await db.query("INSERT INTO company_os_release_ring_state(ring,held) VALUES('normal',false) ON CONFLICT (ring) DO NOTHING");
}

/** The normal ring's release and hold. @param {Db} db */
export async function normalRing(db) {
  const found = await db.query("SELECT tag,set_at,set_by,held,held_at,held_by,hold_reason FROM company_os_release_ring_state WHERE ring='normal'");
  const row = found.rows[0];
  return {
    tag: row?.tag ?? null,
    setAt: row?.set_at ? iso(row.set_at) : null,
    setBy: row?.set_by ?? null,
    held: row?.held === true,
    heldAt: row?.held_at ? iso(row.held_at) : null,
    heldBy: row?.held_by ?? null,
    holdReason: row?.hold_reason ?? null,
  };
}

/**
 * Records what a box reports. Runs in the caller's transaction, under the box's row lock, so two
 * reports of one box never open two runs.
 * @param {Db} db
 * @param {{ tenantId: string; instanceId: string; running: string | null; problem: string | null; now: Date }} input
 */
export async function recordReleaseReport(db, input) {
  await db.query("SELECT 1 FROM company_os_instance_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [input.tenantId, input.instanceId]);
  if (input.problem)
    await db.query(
      "INSERT INTO company_os_release_problems(tenant_id,instance_id,tag,reported_at) VALUES($1,$2,$3,$4) ON CONFLICT (tenant_id,instance_id,tag) DO UPDATE SET reported_at=EXCLUDED.reported_at",
      [input.tenantId, input.instanceId, input.problem, input.now],
    );
  if (!input.running) {
    // A problem alone ends only the affected run. A retry must earn a new full day.
    if (input.problem) await db.query(
      "UPDATE company_os_release_runs SET ended_at=$4 WHERE tenant_id=$1 AND instance_id=$2 AND tag=$3 AND ended_at IS NULL",
      [input.tenantId, input.instanceId, input.problem, input.now],
    );
    return;
  }
  const open = await db.query("SELECT id,tag,last_seen_at FROM company_os_release_runs WHERE tenant_id=$1 AND instance_id=$2 AND ended_at IS NULL", [input.tenantId, input.instanceId]);
  const run = open.rows[0];
  if (run && run.tag === input.running) {
    if (input.now.getTime() > ms(run.last_seen_at)) await db.query("UPDATE company_os_release_runs SET last_seen_at=$2 WHERE id=$1", [run.id, input.now]);
    return;
  }
  if (run) await db.query("UPDATE company_os_release_runs SET ended_at=$2 WHERE id=$1", [run.id, input.now]);
  await db.query(
    "INSERT INTO company_os_release_runs(id,tenant_id,instance_id,tag,started_at,last_seen_at) VALUES($1,$2,$3,$4,$5,$5)",
    [randomUUID(), input.tenantId, input.instanceId, input.running, input.now],
  );
}

/** The last time the test box reported each release as a problem. @param {Db} db @param {{ tenant_id: string; instance_id: string }} box */
async function problemTimes(db, box) {
  const problems = await db.query("SELECT tag,reported_at FROM company_os_release_problems WHERE tenant_id=$1 AND instance_id=$2", [box.tenant_id, box.instance_id]);
  return new Map(problems.rows.map((row) => [String(row.tag), ms(row.reported_at)]));
}

/**
 * The test box's runs that count, newest start first: the test box reported the release at least
 * 24 hours after it first reported it, and reported no problem with that release since that run
 * began (a problem before it, from an earlier try that went back, does not count against a later
 * run that held for a day).
 * @param {Db} db
 */
export async function qualifiedTestRuns(db) {
  const box = await testBox(db);
  if (!box) return [];
  const runs = await db.query("SELECT tag,started_at,last_seen_at FROM company_os_release_runs WHERE tenant_id=$1 AND instance_id=$2 ORDER BY started_at DESC", [box.tenant_id, box.instance_id]);
  const failed = await problemTimes(db, box);
  return runs.rows
    .filter((row) => !((failed.get(String(row.tag)) ?? -Infinity) >= ms(row.started_at)) && ms(row.last_seen_at) - ms(row.started_at) >= TEST_RUN_MS)
    .map((row) => ({ tag: String(row.tag), startedAt: iso(row.started_at), lastSeenAt: iso(row.last_seen_at) }));
}

/**
 * The automatic move of the normal ring: to the test box's newest qualified release, when the ring
 * is not held and that release was published after the ring's own. A compare-and-set, so two
 * requests at once move it once and log it once. Run it in a transaction.
 * @param {Db} db
 * @param {{ now: Date; publishedAt: (tag: string) => Promise<number | null> }} input
 */
export async function promoteNormalRing(db, input) {
  await ensureNormalRing(db);
  const state = await normalRing(db);
  if (state.held) return state;
  const [candidate] = await qualifiedTestRuns(db);
  if (!candidate || candidate.tag === state.tag) return state;
  // only a published release, even for the ring's first one (box 2 may run a build from a USB stick)
  const candidateAt = await input.publishedAt(candidate.tag);
  if (candidateAt === null) return state;
  if (state.tag) {
    const currentAt = await input.publishedAt(state.tag);
    if (currentAt === null || candidateAt <= currentAt) return state;
  }
  // Codex P1: a problem report may have landed while the store asked GitHub. Take the test box's lock
  // (the one recordReleaseReport takes), held to the caller's commit, and ask again under it.
  const box = await testBox(db);
  if (!box) return normalRing(db);
  await db.query("SELECT 1 FROM company_os_instance_keys WHERE tenant_id=$1 AND instance_id=$2 FOR UPDATE", [box.tenant_id, box.instance_id]);
  const [still] = await qualifiedTestRuns(db);
  if (!still || still.tag !== candidate.tag) return normalRing(db);
  const moved = await db.query(
    "UPDATE company_os_release_ring_state SET tag=$1,set_at=$2,set_by='store' WHERE ring='normal' AND held=false AND coalesce(tag,'')=$3 RETURNING tag",
    [candidate.tag, input.now, state.tag ?? ""],
  );
  if (moved.rowCount)
    await auditRelease(db, {
      action: "promoted", tag: candidate.tag, administrator: "store", now: input.now,
      detail: `ran on the test box from ${candidate.startedAt} to at least ${candidate.lastSeenAt} with no problem reported; before: ${state.tag ?? "none"}`,
    });
  return normalRing(db);
}

/** @param {string} isoTime */
export function waitingDate(isoTime) {
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Zurich", day: "numeric", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(new Date(isoTime));
}

/**
 * What a normal-ring box is told while a newer release than its own waits.
 * @param {Db} db
 * @param {{ newestTag: string; now: Date }} input
 */
export async function waitingFor(db, input) {
  const state = await normalRing(db);
  const box = await testBox(db);
  const held = { tag: input.newestTag, after: null, line: WAITING_HELD };
  if (state.held || !box) return held;
  const problem = (await problemTimes(db, box)).get(input.newestTag);
  const open = await db.query("SELECT tag,started_at FROM company_os_release_runs WHERE tenant_id=$1 AND instance_id=$2 AND ended_at IS NULL", [box.tenant_id, box.instance_id]);
  const run = open.rows[0]?.tag === input.newestTag ? open.rows[0] : null;
  if (problem !== undefined && (!run || problem >= ms(run.started_at))) return held;
  if (run) {
    const after = new Date(ms(run.started_at) + TEST_RUN_MS).toISOString();
    if (ms(after) > input.now.getTime()) return { tag: input.newestTag, after, line: WAITING_DATED.replace("{date}", waitingDate(after)) };
    // the day has passed; the ring moves once the test box confirms it at its next report
    return { tag: input.newestTag, after: null, line: WAITING_SOON };
  }
  return { tag: input.newestTag, after: null, line: WAITING_UNDATED };
}

// --- administrator actions (store-release-admin.mjs); each in the command's one transaction ---

/**
 * Puts a box in the test ring or back in the normal ring. At most one test box.
 * @param {Db} db
 * @param {{ tenantId: unknown; instanceId: unknown; ring: unknown; administrator: unknown; note?: unknown; now: Date }} input
 */
export async function setRing(db, input) {
  const tenantId = boxId(input.tenantId, "tenant");
  const instanceId = boxId(input.instanceId, "instance");
  const admin = who(input.administrator);
  const note = reason(input.note);
  if (input.ring !== "test" && input.ring !== "normal") throw new RingError("ring_invalid", 400);
  const current = await db.query("SELECT tenant_id,instance_id FROM company_os_release_test_box WHERE slot='test' FOR UPDATE");
  const holder = current.rows[0];
  const isHolder = holder && String(holder.tenant_id) === tenantId && String(holder.instance_id) === instanceId;
  if (input.ring === "normal") {
    if (!isHolder) throw new RingError("box_not_in_test_ring", 409);
    await db.query("DELETE FROM company_os_release_test_box WHERE slot='test'");
  } else {
    if (holder && !isHolder) throw new RingError(`test_ring_taken:${holder.instance_id}`, 409);
    const box = await db.query("SELECT 1 FROM company_os_instance_keys WHERE tenant_id=$1 AND instance_id=$2 AND revoked_at IS NULL", [tenantId, instanceId]);
    if (!box.rowCount) throw new RingError("box_not_enrolled", 404);
    if (isHolder) throw new RingError("box_already_in_test_ring", 409);
    await db.query("INSERT INTO company_os_release_test_box(slot,tenant_id,instance_id,set_by,note,set_at) VALUES('test',$1,$2,$3,$4,$5)", [tenantId, instanceId, admin, note, input.now]);
  }
  await auditRelease(db, { action: `ring-${input.ring}`, tenantId, instanceId, administrator: admin, detail: note, now: input.now });
  return { tenantId, instanceId, ring: input.ring };
}

/**
 * Keeps the normal ring on its release: nothing moves by itself until release-now.
 * @param {Db} db
 * @param {{ administrator: unknown; reason?: unknown; now: Date }} input
 */
export async function holdNormalRing(db, input) {
  const admin = who(input.administrator);
  const why = reason(input.reason);
  await ensureNormalRing(db);
  const state = await normalRing(db);
  if (state.held) throw new RingError("normal_ring_already_held", 409);
  await db.query("UPDATE company_os_release_ring_state SET held=true,held_at=$1,held_by=$2,hold_reason=$3 WHERE ring='normal'", [input.now, admin, why]);
  await auditRelease(db, { action: "hold", tag: state.tag, administrator: admin, detail: why, now: input.now });
  return normalRing(db);
}

/**
 * Gives the normal ring the named release now and ends a hold, or, with ``hold``, keeps the ring
 * held on it (to take the ring back to an older release: without the hold it would move forward
 * again to box 2's newest tested release). A mistyped tag would make every normal-ring box's check
 * fail (and an update tool from before UR1 then asks GitHub), so the tag must be one the test box
 * reported running, the ring's own, or the stable pin, unless ``unreported`` says the
 * administrator checked it (the store has no GitHub token here).
 * @param {Db} db
 * @param {{ tag: unknown; administrator: unknown; reason?: unknown; hold?: boolean; unreported?: boolean; now: Date }} input
 */
export async function releaseNow(db, input) {
  const tag = releaseTag(input.tag);
  const admin = who(input.administrator);
  const why = reason(input.reason);
  await ensureNormalRing(db);
  const state = await normalRing(db);
  if (!input.unreported && tag !== state.tag) {
    const box = await testBox(db);
    const ran = box ? await db.query("SELECT 1 FROM company_os_release_runs WHERE tenant_id=$1 AND instance_id=$2 AND tag=$3 LIMIT 1", [box.tenant_id, box.instance_id, tag]) : { rowCount: 0 };
    const pin = await db.query("SELECT 1 FROM company_os_release_channels WHERE channel='stable' AND pinned_tag=$1", [tag]);
    if (!ran.rowCount && !pin.rowCount) throw new RingError(`release_not_reported_by_test_box:${tag}`, 409);
  }
  const hold = input.hold === true;
  await db.query(
    "UPDATE company_os_release_ring_state SET tag=$1,set_at=$2,set_by=$3,held=$4,held_at=$5,held_by=$6,hold_reason=$7 WHERE ring='normal'",
    [tag, input.now, admin, hold, hold ? input.now : null, hold ? admin : null, hold ? why : null],
  );
  await auditRelease(db, {
    action: "release-now", tag, administrator: admin, now: input.now,
    detail: [`before: ${state.tag ?? "none"}`, hold ? "held on it" : state.held ? "the hold ended" : null, input.unreported ? "not reported by the test box" : null, why].filter(Boolean).join("; "),
  });
  return normalRing(db);
}

/**
 * What the administrator sees: the test box and what it runs, the normal ring, the stable pin,
 * the last log lines.
 * @param {Db} db
 * @param {{ now: Date }} input
 */
export async function ringsOverview(db, input) {
  const box = await testBox(db);
  let test = null;
  if (box) {
    const label = await db.query("SELECT label,last_contact_at FROM company_os_instance_keys WHERE tenant_id=$1 AND instance_id=$2 ORDER BY enrolled_at DESC NULLS LAST LIMIT 1", [box.tenant_id, box.instance_id]);
    const runs = await db.query("SELECT tag,started_at,last_seen_at,ended_at FROM company_os_release_runs WHERE tenant_id=$1 AND instance_id=$2 ORDER BY started_at DESC LIMIT 5", [box.tenant_id, box.instance_id]);
    const problems = await db.query("SELECT tag,reported_at FROM company_os_release_problems WHERE tenant_id=$1 AND instance_id=$2 ORDER BY reported_at DESC LIMIT 5", [box.tenant_id, box.instance_id]);
    test = {
      tenantId: box.tenant_id, instanceId: box.instance_id, label: label.rows[0]?.label ?? null, lastContactAt: label.rows[0]?.last_contact_at ? iso(label.rows[0].last_contact_at) : null,
      setBy: box.set_by, setAt: iso(box.set_at), note: box.note,
      runs: runs.rows.map((row) => ({ tag: row.tag, startedAt: iso(row.started_at), lastSeenAt: iso(row.last_seen_at), endedAt: row.ended_at ? iso(row.ended_at) : null, hoursRun: Math.floor((ms(row.last_seen_at) - ms(row.started_at)) / 3_600_000) })),
      problems: problems.rows.map((row) => ({ tag: row.tag, reportedAt: iso(row.reported_at) })),
    };
  }
  const pin = await db.query("SELECT pinned_tag FROM company_os_release_channels WHERE channel='stable'");
  const audit = await db.query("SELECT action,tag,instance_id,administrator,detail,created_at FROM company_os_release_audit ORDER BY created_at DESC LIMIT 20");
  return {
    now: input.now.toISOString(),
    stablePin: pin.rows[0]?.pinned_tag ?? null,
    testRing: test,
    normalRing: await normalRing(db),
    qualified: await qualifiedTestRuns(db),
    log: audit.rows.map((row) => ({ ...row, created_at: iso(row.created_at) })),
  };
}
