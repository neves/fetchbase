import { test, expect } from "bun:test";
import { join } from "node:path";

function cli(...args: string[]) {
  const preload = Bun.env.FETCHBASE_COVERAGE
    ? ["--preload", join(import.meta.dir, "../scripts/instrument.ts")]
    : [];
  return Bun.spawnSync([
    process.execPath,
    ...preload,
    join(import.meta.dir, "../src/main.ts"),
    ...args,
  ]);
}

test("prints the release version without starting a collection", () => {
  const run = cli("--version");
  expect(run.stdout.toString()).toBe("0.0.1\n");
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
});

test("shows usage without arguments", () => {
  const run = cli();
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toContain("Usage: fetchbase");
});
