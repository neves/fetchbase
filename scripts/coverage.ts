import { createInstrumenter } from "istanbul-lib-instrument";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { createCoverageMap } from "istanbul-lib-coverage";

const directory = mkdtempSync(join(tmpdir(), "fetchbase-coverage-"));
try {
  const sources = ["src/**/*.ts", "packages/*/src/**/*.ts"].flatMap((pattern) =>
    Array.from(new Bun.Glob(pattern).scanSync({ absolute: true })),
  );
  if (!sources.length) throw new Error("No source files found");
  // Prepare sources once for all CLI subprocesses and the test runner.
  const instrument = createInstrumenter({
    esModules: true,
    parserPlugins: ["typescript"],
  });
  const code: Record<string, string> = {};
  for (const file of sources)
    code[file] = instrument.instrumentSync(await Bun.file(file).text(), file);
  await Bun.write(join(directory, "instrumented"), JSON.stringify(code));
  const run = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "--preload",
      join(import.meta.dir, "test-preload.ts"),
    ],
    {
      env: { ...Bun.env, FETCHBASE_COVERAGE: directory },
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  if (run.exitCode !== 0) throw new Error("Test run failed");

  const map = createCoverageMap({});
  for (const file of new Bun.Glob("*.json").scanSync({
    cwd: directory,
    absolute: true,
  })) {
    map.merge(await Bun.file(file).json());
  }
  for (const file of sources) {
    const name = relative(process.cwd(), file);
    if (!map.data[file]) throw new Error(`Missing coverage for ${name}`);
    const coverage = map.fileCoverageFor(file);
    const summary = coverage.toSummary();
    for (const metric of ["lines", "functions", "branches"] as const) {
      const { covered, total } = summary[metric];
      if (covered !== total) {
        console.error(`${name}: ${metric} ${covered}/${total}`);
        process.exitCode = 1;
      }
    }
    const missing = new Set(coverage.getUncoveredLines());
    for (const [id, counts] of Object.entries(coverage.b)) {
      if (counts.includes(0)) missing.add(coverage.branchMap[id]!.line);
    }
    if (missing.size) console.error("Check lines", [...missing].join(", "));
  }
  const { lines, functions, branches } = map.getCoverageSummary();
  console.log(
    `Coverage: ${lines.pct}% lines, ${functions.pct}% functions, ${branches.pct}% branches`,
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
