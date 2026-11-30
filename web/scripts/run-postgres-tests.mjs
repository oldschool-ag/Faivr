#!/usr/bin/env node
// The store's tests that need a real Postgres, one file after the other, against STORE_TEST_DATABASE_URL
// (a throwaway database; CI starts one in a service container). Each such test skips itself without that
// address, so this runner refuses to start without it and fails when any of them was skipped: a green
// run always means the tests ran.
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** Every test file under `dir` (subfolders too) that uses the test database: by what it reads, not its name. */
export function postgresTestFiles(dir) {
  const found = [];
  const walk = (folder) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const file = path.join(folder, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.test\.ts$/.test(entry.name) && readFileSync(file, "utf8").includes("STORE_TEST_DATABASE_URL")) found.push(file);
    }
  };
  walk(dir);
  return found.sort();
}

/** Green only when vitest passed, wrote its report, and every Postgres test ran (none skipped, at least one). */
export function verdict(status, result) {
  if (!result) return { ok: false, code: status || 1, message: "vitest wrote no report" };
  if (status !== 0) return { ok: false, code: status ?? 1, message: "a Postgres test failed" };
  const skipped = Number(result.numPendingTests ?? 0) + Number(result.numTodoTests ?? 0);
  const passed = Number(result.numPassedTests ?? 0);
  if (skipped > 0 || passed === 0) return { ok: false, code: 1, message: `${skipped} Postgres test(s) were skipped and ${passed} passed: they must all run here` };
  return { ok: true, code: 0, message: `${passed} Postgres tests ran and passed` };
}

function main() {
  if (!process.env.STORE_TEST_DATABASE_URL) {
    console.error("STORE_TEST_DATABASE_URL is not set: give it a throwaway Postgres database, never a real one");
    return 2;
  }
  const files = postgresTestFiles("tests");
  if (!files.length) {
    console.error("no test under tests/ uses STORE_TEST_DATABASE_URL");
    return 2;
  }
  const report = path.join(tmpdir(), `store-postgres-tests-${process.pid}.json`);
  const run = spawnSync("npx", ["vitest", "run", "--no-file-parallelism", "--reporter=default", "--reporter=json", `--outputFile.json=${report}`, ...files], { stdio: "inherit" });
  let result = null;
  try {
    result = JSON.parse(readFileSync(report, "utf8"));
  } catch {
    result = null;
  } finally {
    rmSync(report, { force: true });
  }
  const outcome = verdict(run.status, result);
  (outcome.ok ? console.log : console.error)(`${outcome.message} (${files.length} file(s))`);
  return outcome.code;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main();
