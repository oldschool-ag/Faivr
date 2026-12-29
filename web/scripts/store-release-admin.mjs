#!/usr/bin/env node
import { parseArgs } from "node:util";
import pg from "pg";

const { positionals, values } = parseArgs({ allowPositionals: true, options: { help: { type: "boolean" } } });
const [command, tag, commit, digest, reference] = positionals;
const usage = "Use set-stable TAG COMMIT sha256:MANIFEST_HASH BEN_COMMENT_URL or clear (stop offers)";
if (values.help || !command) {
  console.log(usage);
  process.exit(0);
}
const clear = command === "clear" && positionals.length === 1;
if (!clear && (command !== "set-stable" || positionals.length !== 5 ||
    !/^truchsess-iso-[A-Za-z0-9._-]+$/.test(tag) || !/^[0-9a-f]{40}$/.test(commit) ||
    !/^sha256:[0-9a-f]{64}$/.test(digest) ||
    !/^https:\/\/github\.com\/oldschool-ag\/truchsess\/issues\/860#issuecomment-[1-9][0-9]*$/.test(reference)))
  throw new Error(usage);
if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL must be provided by the store-admin environment");
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, ssl: { rejectUnauthorized: true }, max: 1 });
try {
  const result = await pool.query(`
    INSERT INTO company_os_release_channels(channel,pinned_tag,approved_tag,approved_commit,manifest_digest,approval_ref)
    VALUES ('stable',$1,$1,$2,$3,$4)
    ON CONFLICT (channel) DO UPDATE SET pinned_tag=EXCLUDED.pinned_tag, approved_tag=EXCLUDED.approved_tag,
      approved_commit=EXCLUDED.approved_commit, manifest_digest=EXCLUDED.manifest_digest,
      approval_ref=EXCLUDED.approval_ref, updated_at=now()
    RETURNING channel, pinned_tag, approved_commit, manifest_digest, approval_ref, updated_at`,
    clear ? [null, null, null, null] : [tag, commit, digest, reference]);
  console.log(JSON.stringify(result.rows[0]));
} finally { await pool.end(); }
