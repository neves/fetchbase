import * as fc from "fast-check";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argumentsFor } from "../src/arguments.ts";
import { loadSettings } from "../src/config.ts";

async function configured(toml: string | null, ...argv: string[]) {
  const cwd = mkdtempSync(join(tmpdir(), "fetchbase-"));
  try {
    if (toml !== null) await Bun.write(join(cwd, "fetchbase.toml"), toml);
    return await loadSettings(argumentsFor(argv), cwd);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}
test("defaults to sequential GET with no rate limit", async () => {
  expect(await configured(null)).toMatchObject({
    method: "GET",
    output: "fetchbase",
    parallel: 1,
    rps: undefined,
    delay: 0,
    overwrite: false,
    persist: false,
  });
});

test("the sample TOML uses supported settings and defaults documented by help", async () => {
  const samplePath = join(import.meta.dir, "../docs/fetchbase.toml.example");
  const sample = Bun.TOML.parse(await Bun.file(samplePath).text());
  const optionForSetting: Record<string, string> = {
    method: "--method",
    parallel: "--parallel",
    delay: "--delay",
    persist: "--persist",
    overwrite: "--overwrite",
    headers: "--header",
  };
  expect(Object.keys(sample).sort()).toEqual(
    Object.keys(optionForSetting).sort(),
  );
  const help = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "../src/main.ts"),
    "--help",
  ]).stdout.toString();
  for (const option of Object.values(optionForSetting))
    expect(help).toContain(option);

  const settings = await configured(await Bun.file(samplePath).text());
  expect(settings).toMatchObject({
    output: "fetchbase",
    method: "GET",
    parallel: 1,
    delay: 0,
    persist: false,
    overwrite: false,
    headers: {},
  });
});
test("CLI overrides TOML values and individual headers case-insensitively", async () => {
  const settings = await configured(
    `
    url="https://example.com/{}"
    parallel=15
    rps=5
    delay=60
    overwrite=true
    data="hello"
    [headers]
    Accept="text/html"
    Authorization="Bearer \${MY_TOKEN}"
  `,
    "-p",
    "3",
    "-D",
    "0",
    "-H",
    "accept: application/json",
    "-H",
    "X-Tag: a: b",
  );
  expect(settings).toMatchObject({
    url: "https://example.com/{}",
    parallel: 3,
    delay: 0,
    rps: 5,
    output: "fetchbase",
    overwrite: true,
    method: "POST",
    headers: {
      accept: "application/json",
      authorization: "Bearer ${MY_TOKEN}",
      "x-tag": "a: b",
    },
  });
});
test("explicit configuration, CLI controls and intentional zeroes", async () => {
  expect(
    await configured(
      'method="PUT"\npersist=true',
      "-c",
      "fetchbase.toml",
      "-o",
      "fetchbase",
      "-r",
      "2.5",
      "-d",
      "x",
      "-f",
    ),
  ).toMatchObject({
    method: "PUT",
    output: "fetchbase",
    rps: 2.5,
    overwrite: true,
    persist: true,
  });
  expect(
    await configured(
      'method="POST"\n"dry-run"=500',
      "-X",
      "patch",
      "--dry-run=0",
    ),
  ).toMatchObject({ method: "PATCH", dryRun: 0 });
});
for (const [file, args] of [
  [null, ["-c", "a.toml", "-o", "b"]],
  [null, ["-o", ".toml"]],
  ["[invalid", []],
  ["typo=1", []],
  ["parallel=0", []],
  ['rps="1"', []],
  ["overwrite=1", []],
  ["url=false", []],
  ['output=""', []],
  ["headers=1", []],
  ["headers=[]", []],
  ["headers.Bad=3", []],
  ["persist=true", ["-n"]],
  [null, ["-D", "1.5"]],
  [null, ["-p", "10foo"]],
  [null, ["-r", "0"]],
  [null, ["--dry-run="]],
  [null, ["-H", "bad"]],
  [null, ["-H", "a: one\ntwo"]],
  [null, ["-X", "bad method"]],
  [null, ["-X", "GET", "-d", "body"]],
] satisfies [string | null, string[]][])
  test(`rejects ${file} ${args.join(" ")}`, async () => {
    await expect(configured(file, ...args)).rejects.toThrow();
  });

test("both selectors read only the chosen collection and derive its output stem", async () => {
  const dir = mkdtempSync(join(tmpdir(), "collections-"));
  try {
    await Bun.write(join(dir, "fetchbase.toml"), "invalid = true");
    await Bun.write(join(dir, "cities.toml"), "parallel=7");
    for (const args of [
      ["-c", "cities.toml"],
      ["-o", "cities"],
      ["-c", "cities"],
      ["-o", "cities.toml"],
      ["-c", "./cities.toml", "-o", "cities"],
    ]) {
      expect(await loadSettings(argumentsFor(args), dir)).toMatchObject({
        output: "cities",
        parallel: 7,
      });
    }
    expect(
      await loadSettings(argumentsFor(["-c", "other.toml"]), dir),
    ).toMatchObject({ output: "other", parallel: 1 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("monitoring is opt-in and defaults to POST every minute", async () => {
  expect((await configured(null)).monitor).toBeUndefined();
  const url = "https://example.org/status";
  expect((await configured(null, "--monitor-url", url)).monitor).toEqual({
    url,
    method: "POST",
    interval: 60,
  });
});

test("monitor settings are independent of collection requests and CLI overrides TOML", async () => {
  const file =
    'monitor-url="http://localhost/status"\nmonitor-method="put"\nmonitor-interval=10';
  expect((await configured(file)).monitor).toMatchObject({
    method: "PUT",
    interval: 10,
  });
  expect(
    await configured(
      file,
      "--monitor-method",
      "PATCH",
      "--monitor-interval",
      "3",
    ),
  ).toMatchObject({ method: "GET", monitor: { method: "PATCH", interval: 3 } });
});

for (const option of [
  'monitor-url="invalid"',
  'monitor-url="file:///tmp"',
  'monitor-url="http://:b@example.org"',
  'monitor-url="http://a@example.org"',
  'monitor-method="GET"',
  "monitor-interval=0",
  "monitor-interval=1.5",
  'monitor-method="PUT"',
  "monitor-interval=3",
]) {
  test(
    "rejects invalid or incomplete monitoring settings: " + option,
    async () => {
      await expect(configured(option)).rejects.toThrow("monitor");
    },
  );
}

test("CLI limits and headers override only matching TOML settings", () => {
  const limits = fc.record({
    parallel: fc.integer({ min: 1, max: 500 }),
    delay: fc.nat(60000),
    rps: fc.integer({ min: 1, max: 10000 }).map((n) => n / 10),
  });
  return fc.assert(
    fc.property(
      limits,
      limits,
      fc.subarray(["parallel", "delay", "rps"] as const),
      fc.string(),
      async (file, cli, names, tag) => {
        const expected = { ...file };
        for (const name of names) expected[name] = cli[name];
        const settings = await configured(
          Bun.TOML.stringify({
            ...file,
            headers: { "X-Tag": "old", Accept: "text/plain" },
          }),
          ...names.map((name) => "--" + name + "=" + cli[name]),
          "--header=x-TAG: " + tag,
        );
        expect(settings).toMatchObject({
          ...expected,
          headers: { "x-tag": tag.trim(), accept: "text/plain" },
        });
      },
    ),
    { numRuns: 40 },
  );
});

test("invalid numeric overrides cannot fall back to a valid file value", () => {
  return fc.assert(
    fc.property(
      fc.constantFrom(
        "parallel",
        "delay",
        "rps",
        "dry-run",
        "monitor-interval",
      ),
      fc.integer({ min: -100000, max: -1 }),
      async (name, n) => {
        await expect(
          configured(name + "=1", "--" + name + "=" + n),
        ).rejects.toThrow("Invalid value for " + name);
      },
    ),
    { numRuns: 30 },
  );
});
