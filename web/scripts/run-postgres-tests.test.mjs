import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { postgresTestFiles, verdict } from "./run-postgres-tests.mjs";

test("picks every test that needs the test database, in subfolders too, by what it uses, not by its name", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "pg-files-"));
  try {
    mkdirSync(path.join(dir, "store"));
    writeFileSync(path.join(dir, "a-postgres.test.ts"), "describe.skipIf(!process.env.STORE_TEST_DATABASE_URL)");
    writeFileSync(path.join(dir, "store", "locks-pg.test.ts"), "const url = process.env.STORE_TEST_DATABASE_URL;");
    writeFileSync(path.join(dir, "plain.test.ts"), "it('runs', () => {})");
    writeFileSync(path.join(dir, "helper.ts"), "process.env.STORE_TEST_DATABASE_URL");
    assert.deepEqual(postgresTestFiles(dir), [path.join(dir, "a-postgres.test.ts"), path.join(dir, "store", "locks-pg.test.ts")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a green run means every Postgres test ran: a skipped one, none at all, a failure or no report is red", () => {
  assert.deepEqual(verdict(0, { numPassedTests: 8, numPendingTests: 0, numTodoTests: 0 }), { ok: true, code: 0, message: "8 Postgres tests ran and passed" });
  assert.equal(verdict(0, { numPassedTests: 9, numPendingTests: 1, numTodoTests: 0 }).ok, false);
  assert.equal(verdict(0, { numPassedTests: 0, numPendingTests: 0, numTodoTests: 0 }).ok, false);
  assert.deepEqual(verdict(1, { numPassedTests: 7, numPendingTests: 0, numTodoTests: 0 }).code, 1);
  assert.deepEqual(verdict(0, null), { ok: false, code: 1, message: "vitest wrote no report" });
});

test("refuses to start without a throwaway database address", () => {
  const env = { ...process.env };
  delete env.STORE_TEST_DATABASE_URL;
  const run = spawnSync(process.execPath, [path.resolve("scripts/run-postgres-tests.mjs")], { env, encoding: "utf8" });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /STORE_TEST_DATABASE_URL is not set/);
});
