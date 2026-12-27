import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("coverage requires both branches even on a fully executed line", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "coverage-example-"));
  try {
    const run = () =>
      Bun.spawnSync(
        [process.execPath, join(import.meta.dir, "../scripts/coverage.ts")],
        { cwd },
      );
    await Bun.write(
      join(cwd, "src/sample.ts"),
      "export const sample = (b: boolean) => b ? 1 : 2;",
    );
    const check = join(cwd, "sample.test.ts");
    const suite =
      'import {test} from "bun:test"; import {sample} from "./src/sample";';
    await Bun.write(check, suite + 'test("first", () => { sample(true) });');
    const partial = run();
    expect(partial.exitCode).toBe(1);
    expect(partial.stdout.toString()).toContain(
      "100% lines, 100% functions, 50% branches",
    );
    await Bun.write(
      check,
      suite + 'test("both", () => { sample(true); sample(false) });',
    );
    expect(run().exitCode).toBe(0);
    await Bun.write(
      join(cwd, "src/unloaded.ts"),
      "export const neverImported = true",
    );
    const missing = run();
    expect(missing.exitCode).toBe(1);
    expect(missing.stderr.toString()).toContain("Missing coverage for");
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);
