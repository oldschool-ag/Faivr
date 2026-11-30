#!/usr/bin/env node
// The Truchsess system release, administered in the store (docs/truchsess-release-admin.md).
// Every command runs in one transaction and writes one line to company_os_release_audit.
// The database address comes from DATABASE_URL, which the administrator sets at a hidden prompt
// (read -s); it is never typed on this command line.
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { auditRelease, holdNormalRing, releaseNow, releaseTag, RingError, ringsOverview, setRing } from "../lib/companyOs/releaseRings.mjs";

export const USAGE = `Use the configured store-admin environment (DATABASE_URL, typed at a hidden prompt), from the repository root:
  node web/scripts/store-release-admin.mjs rings
      what the test box runs, the normal ring's release, a hold, the stable pin, the last log lines
  node web/scripts/store-release-admin.mjs set-ring --tenant <tenant id> --instance <box id> --ring test|normal --by "<your name>" [--note "box 2"]
      the test ring is at most one box (box 2); every other box, and every new box, is in the normal ring
  node web/scripts/store-release-admin.mjs hold --by "<your name>" [--reason "..."]
      the normal ring keeps its release; nothing moves to it by itself until release-now
  node web/scripts/store-release-admin.mjs release-now truchsess-iso-... --by "<your name>" [--reason "..."] [--hold] [--unreported]
      the normal ring gets that release now, and a hold ends (--hold: it stays held on it, e.g. to go back
      to an older release). The tag must be one the test box reported running; --unreported gives
      another one after you checked it exists on GitHub
  node web/scripts/store-release-admin.mjs set-stable truchsess-iso-... [--by "<your name>"]
      emergency pin: every box, in both rings, gets exactly that release
  node web/scripts/store-release-admin.mjs clear [--by "<your name>"]
      ends the emergency pin`;

const COMMANDS = { rings: 1, "set-ring": 1, hold: 1, "release-now": 2, "set-stable": 2, clear: 1 };

/**
 * One command against an open client, in one transaction. Returns the exit code and what to print.
 * @param {string[]} argv
 * @param {{ query: (sql: string, values?: unknown[]) => Promise<any> }} client
 * @param {{ now?: Date; user?: string }} [context]
 */
export async function runReleaseAdmin(argv, client, context = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: { help: { type: "boolean" }, tenant: { type: "string" }, instance: { type: "string" }, ring: { type: "string" }, by: { type: "string" },
        note: { type: "string" }, reason: { type: "string" }, hold: { type: "boolean" }, unreported: { type: "boolean" } },
    });
  } catch (error) {
    return { code: 2, out: "", err: `${error instanceof Error ? error.message : String(error)}\n${USAGE}` };
  }
  const { positionals, values } = parsed;
  const [command, tag] = positionals;
  if (values.help || !command) return { code: 0, out: USAGE, err: "" };
  if (!(command in COMMANDS) || positionals.length !== COMMANDS[/** @type {keyof typeof COMMANDS} */ (command)]) return { code: 2, out: "", err: USAGE };
  const now = context.now ?? new Date();
  try {
    await client.query("BEGIN");
    let result;
    if (command === "rings") {
      result = await ringsOverview(client, { now });
    } else if (command === "set-ring") {
      result = { ring: await setRing(client, { tenantId: values.tenant, instanceId: values.instance, ring: values.ring, administrator: values.by, note: values.note, now }) };
    } else if (command === "hold") {
      result = { normalRing: await holdNormalRing(client, { administrator: values.by, reason: values.reason, now }) };
    } else if (command === "release-now") {
      result = { normalRing: await releaseNow(client, { tag, administrator: values.by, reason: values.reason, hold: values.hold === true, unreported: values.unreported === true, now }) };
    } else {
      const pinnedTag = command === "clear" ? null : releaseTag(tag, "stable_tag");
      await client.query("INSERT INTO company_os_release_channels(channel,pinned_tag,updated_at) VALUES('stable',$1,$2) ON CONFLICT(channel) DO UPDATE SET pinned_tag=EXCLUDED.pinned_tag,updated_at=EXCLUDED.updated_at", [pinnedTag, now]);
      await auditRelease(client, { action: command === "clear" ? "stable-cleared" : "stable-pinned", tag: pinnedTag, administrator: values.by?.trim() || context.user || "store-admin", now });
      result = { channel: "stable", pinnedTag };
    }
    await client.query("COMMIT");
    return { code: 0, out: JSON.stringify(result, null, command === "rings" ? 2 : 0), err: "" };
  } catch (error) {
    await client.query("ROLLBACK");
    return { code: 1, out: "", err: error instanceof RingError ? error.code : error instanceof Error ? error.message : String(error) };
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const quick = argv.length === 0 || argv.includes("--help");
  if (!quick && !process.env.DATABASE_URL) {
    console.error("DATABASE_URL must be set first, at a hidden prompt: printf 'Database address: '; read -s DATABASE_URL; echo; export DATABASE_URL");
    process.exit(2);
  }
  const pool = quick ? null : new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true }, max: 1 });
  const client = pool ? await pool.connect() : { query: async () => ({ rows: [], rowCount: 0 }) };
  try {
    const { code, out, err } = await runReleaseAdmin(argv, client, { user: process.env.USER });
    if (out) console.log(out);
    if (err) console.error(err);
    process.exitCode = code;
  } finally {
    if (pool) {
      /** @type {pg.PoolClient} */ (client).release();
      await pool.end();
    }
  }
}
