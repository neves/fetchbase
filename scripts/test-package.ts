import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { version } from "../package.json";

const cwd = mkdtempSync(join(tmpdir(), "fetchbase-pack-"));
try {
  const bun = process.execPath;
  const environment = {
    ...Bun.env,
    HOME: cwd,
    PATH: cwd,
    BUN_INSTALL: cwd,
    BUN_INSTALL_CACHE_DIR: join(cwd, "cache"),
  };
  symlinkSync(bun, join(cwd, "bun"));
  const archive = join(cwd, "fetchbase.tgz");
  const pack = Bun.spawnSync([
    bun,
    "pm",
    "pack",
    "--filename",
    archive,
    "--ignore-scripts",
  ]);
  if (pack.exitCode) throw Error(pack.stderr.toString());
  await Bun.write(
    join(cwd, "package.json"),
    JSON.stringify({
      private: true,
      dependencies: { fetchbase: "file:" + archive },
    }),
  );
  function run(command: string[]) {
    const result = Bun.spawnSync(command, { cwd, env: environment });
    if (result.exitCode !== 0) throw Error(result.stderr.toString());
    return result.stdout.toString().trim();
  }
  run([bun, "install", "--ignore-scripts"]);
  const installed = resolve(cwd, "node_modules/.bin/fetchbase");
  for (const command of [
    [installed],
    [bun, "x", "--no-install", "fetchbase"],
  ]) {
    if (run([...command, "--version"]) !== version)
      throw Error("Incorrect installed version");
    const preview = run([
      ...command,
      "--dry-run=0",
      "https://example.test/{}",
      "a b",
    ]);
    if (!preview.includes("GET /a%20b HTTP/1.1")) throw Error("Dry run failed");
  }
  console.log("Installed package and bunx passed with only Bun on PATH");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
