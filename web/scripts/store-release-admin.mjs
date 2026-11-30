#!/usr/bin/env node
// The Truchsess system release, administered in the store (docs/truchsess-release-admin.md).
// Every command runs in one transaction and writes one line to company_os_release_audit.
import { parseArgs } from "node:util";
import pg from "pg";
import { auditRelease, holdNormalRing, releaseNow, releaseTag, RingError, ringsOverview, setRing } from "../lib/companyOs/releaseRings.mjs";

const USAGE = `Use the configured store-admin environment (DATABASE_URL), from the repository root:
  node web/scripts/store-release-admin.mjs rings
      what the test box runs, the normal ring's release, a hold, the stable pin, the last log lines
  node web/scripts/store-release-admin.mjs set-ring --tenant <tenant id> --instance <box id> --ring test|normal --by "<your name>" [--note "box 2"]
      the test ring is at most one box (box 2); every other box, and every new box, is in the normal ring
  node web/scripts/store-release-admin.mjs hold --by "<your name>" [--reason "..."]
      the normal ring keeps its release; nothing moves to it by itself until release-now
  node web/scripts/store-release-admin.mjs release-now truchsess-iso-... --by "<your name>" [--reason "..."]
      the normal ring gets that release now, and a hold ends
  node web/scripts/store-release-admin.mjs set-stable truchsess-iso-... [--by "<your name>"]
      emergency pin: every box, in both rings, gets exactly that release
  node web/scripts/store-release-admin.mjs clear [--by "<your name>"]
      ends the emergency pin`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { help: { type: "boolean" }, tenant: { type: "string" }, instance: { type: "string" }, ring: { type: "string" }, by: { type: "string" }, note: { type: "string" }, reason: { type: "string" } },
});
const [command, tag] = positionals;
if (values.help || !command) {
  console.log(USAGE);
  process.exit(0);
}
const commands = { rings: 1, "set-ring": 1, hold: 1, "release-now": 2, "set-stable": 2, clear: 1 };
if (!(command in commands) || positionals.length !== commands[command]) {
  console.error(USAGE);
  process.exit(2);
}
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be provided by the store-admin environment");

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true }, max: 1 });
const client = await pool.connect();
const now = new Date();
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
    result = { normalRing: await releaseNow(client, { tag, administrator: values.by, reason: values.reason, now }) };
  } else {
    const pinnedTag = command === "clear" ? null : releaseTag(tag, "stable_tag");
    await client.query("INSERT INTO company_os_release_channels(channel,pinned_tag,updated_at) VALUES('stable',$1,now()) ON CONFLICT(channel) DO UPDATE SET pinned_tag=EXCLUDED.pinned_tag,updated_at=now()", [pinnedTag]);
    await auditRelease(client, { action: command === "clear" ? "stable-cleared" : "stable-pinned", tag: pinnedTag, administrator: values.by?.trim() || process.env.USER || "store-admin", now });
    result = { channel: "stable", pinnedTag };
  }
  await client.query("COMMIT");
  console.log(JSON.stringify(result, null, command === "rings" ? 2 : 0));
} catch (error) {
  await client.query("ROLLBACK");
  console.error(error instanceof RingError ? error.code : error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  client.release();
  await pool.end();
}
