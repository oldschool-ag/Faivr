#!/usr/bin/env node
// The store's tests that need a real Postgres, one file after the other, against STORE_TEST_DATABASE_URL
// (a throwaway database; CI starts one in a service container). Each file skips itself without that
// address, so this runner refuses to start without it and fails when any of them was skipped: a green
// run always means the tests ran.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

if (!process.env.STORE_TEST_DATABASE_URL) {
  console.error("STORE_TEST_DATABASE_URL is not set: give it a throwaway Postgres database, never a real one");
  process.exit(2);
}
const files = readdirSync("tests").filter((name) => /postgres.*\.test\.ts$/.test(name)).map((name) => path.join("tests", name)).sort();
if (!files.length) {
  console.error("no Postgres test files found under tests/");
  process.exit(2);
}
const report = path.join(tmpdir(), `store-postgres-tests-${process.pid}.json`);
const run = spawnSync("npx", ["vitest", "run", "--no-file-parallelism", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`, ...files], { stdio: "inherit" });
let result;
try {
  result = JSON.parse(readFileSync(report, "utf8"));
} catch {
  console.error("vitest wrote no report");
  process.exit(run.status || 1);
} finally {
  rmSync(report, { force: true });
}
const skipped = result.numPendingTests + result.numTodoTests;
if (run.status !== 0) process.exit(run.status ?? 1);
if (skipped > 0 || result.numPassedTests === 0) {
  console.error(`${skipped} Postgres test(s) were skipped and ${result.numPassedTests} passed: they must all run here`);
  process.exit(1);
}
console.log(`${result.numPassedTests} Postgres tests ran and passed in ${files.length} file(s)`);
