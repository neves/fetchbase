import { expect, test, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createS3Server } from "../packages/bun-s3-test-server/src/index.ts";
import { argumentsFor } from "../src/arguments.ts";
import { backupSettings } from "../src/config.ts";
import { openDatabase } from "../src/database.ts";

const dirs: string[] = [];
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "fetchbase-backups-"));
  dirs.push(cwd);
  const s3 = createS3Server();
  const web = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      return new Response(req.url.endsWith("/ip") ? "192.0.2.1" : "ok");
    },
  });
  const config = `[backup]\nurl="s3://bucket/data/v1/"\nendpoint="${s3.endpoint}"\nregion="us-east-1"\ninterval=1\n`;
  async function cli(...args: string[]) {
    const preload = Bun.env.FETCHBASE_COVERAGE
      ? ["--preload", join(import.meta.dir, "../scripts/instrument.ts")]
      : [];
    await using proc = Bun.spawn(
      [
        process.execPath,
        ...preload,
        join(import.meta.dir, "../src/main.ts"),
        ...args,
      ],
      {
        cwd,
        stdin: "ignore",
        stderr: "pipe",
        env: {
          ...Bun.env,
          HOME: cwd,
          PATH: cwd,
          AWS_ACCESS_KEY_ID: "test",
          AWS_SECRET_ACCESS_KEY: "test-secret",
          FETCHBASE_IP_URL: web.url + "ip",
        },
      },
    );
    const [exit, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { exit, out, err };
  }
  return {
    cwd,
    s3,
    config,
    cli,
    url: web.url.href,
    [Symbol.dispose]() {
      web.stop(true);
      s3[Symbol.dispose]();
    },
  };
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

test("validates S3 settings and command boundaries", () => {
  for (const invalid of [
    false,
    { url: "s3://bucket/a", "snapshot-interval": 0 },
    { url: "s3://bucket/a", retention: "0d" },
    { url: "s3://bucket/a", retention: "999999999999999w" },
    { url: "s3://bucket/a", compression: "fake" },
    [],
    { credentials: "oops" },
    { url: "https://bucket/data" },
    { url: "s3://bucket/../key" },
    { url: "s3://bucket/data", interval: 0 },
    { url: "s3://bucket/data", interval: 2147484 },
    ...[
      "!",
      "ftp://host",
      "http://u@host",
      "http://:pwd@host",
      "http://host/path",
      "http://host?a",
      "https://host/#a",
    ].map((endpoint) => ({ url: "s3://bucket/x", endpoint })),
  ])
    expect(() => backupSettings(invalid)).toThrow();
  for (const args of [
    ["backup", "a", "b"],
    ["restore", "-f"],
    ["--at", "x"],
    ["--region", "us"],
    ["--endpoint", "url"],
  ])
    expect(() => argumentsFor(args)).toThrow();
  expect(backupSettings({ url: "s3://bucket/abc" })).toMatchObject({
    interval: 30,
    enabled: true,
  });
});

test("foreground snapshots and increments restore from a URL without a local config", async () => {
  using f = fixture();
  const { cli, s3, cwd, config, url } = f;
  await Bun.write(join(cwd, "a.toml"), config);
  expect((await cli("-o", "a", "--dry-run=0", url)).exit).toBe(0);
  expect(s3.requests).toHaveLength(0);
  const result = await cli("-o", "a", url);
  expect(result.exit, result.err).toBe(0);
  expect(result.err).not.toContain("backup failed");
  const manifest = await s3.objects.get("data/v1/manifest.json")!.json();
  expect(manifest.parts.length).toBeGreaterThan(1);
  expect(manifest.attachment).not.toContain("test-secret");
  const restore = [
    "restore",
    "s3://bucket/data/v1",
    "--endpoint",
    s3.endpoint,
    "--region",
    "us-east-1",
    "-o",
    "b",
  ];
  const recovered = await cli(...restore);
  expect(recovered.exit, recovered.err).toBe(0);
  expect((await cli(...restore)).err).toContain("Refusing");
  using db = new Database(join(cwd, "b.sqlite"), { readonly: true });
  expect(db.query("SELECT status FROM requests").get()).toEqual({
    status: 200,
  });
  expect(
    Bun.TOML.parse(await Bun.file(join(cwd, "b.toml")).text()),
  ).toMatchObject({ backup: { enabled: false } });
});

test("manual backup respects disabled scheduling, locks, credentials and existing configuration", async () => {
  using f = fixture();
  const { cli, cwd, config, s3, url } = f;
  expect((await cli("backup")).err).toContain("backup.url");
  expect((await cli("backup", "s3://bucket/missing")).err).toContain(
    "not found",
  );
  await Bun.write(join(cwd, "fetchbase.toml"), config + "enabled=false\n");
  expect((await cli(url)).exit).toBe(0);
  expect(s3.requests).toHaveLength(0);
  {
    using writer = openDatabase(join(cwd, "fetchbase.sqlite"));
    expect((await cli("backup")).exit).toBe(3);
    writer.db.run("INSERT INTO work(key,method) VALUES('x','POST')");
  }
  const result = await cli("backup");
  expect(result.exit, result.err).toBe(0);
  await Bun.write(join(cwd, "copy.toml"), config);
  const restored = await cli("restore", "-c", "copy.toml");
  expect(restored.exit, restored.err).toBe(0);
  expect(restored.err).toContain("uncertain");
  expect(await Bun.file(join(cwd, "copy.toml")).text()).toBe(config);
  using copy = new Database(join(cwd, "copy.sqlite"));
  expect(copy.query("SELECT state FROM work").get()).toEqual({
    state: "uncertain",
  });
  await Bun.write(
    join(cwd, "fetchbase.toml"),
    config + '[headers]\nAuthorization="secret"',
  );
  expect((await cli("backup")).err).toContain("environment variable");
});

test("S3 failures do not interrupt collection or publish a partial restore", async () => {
  using f = fixture();
  const { cli, cwd, config, url } = f;
  await Bun.write(
    join(cwd, "fetchbase.toml"),
    config.replace("bucket/", "other/"),
  );
  const result = await cli(url);
  expect(result.exit, result.err).toBe(0);
  expect(result.err).toContain("Retrying");
  expect(result.err).toContain("Final S3 backup failed");
  expect((await cli("backup")).exit).toBe(2);
  expect(
    (
      await cli(
        "restore",
        "s3://bucket/none",
        "--endpoint",
        f.s3.endpoint,
        "-o",
        "missing",
      )
    ).exit,
  ).toBe(2);
  expect(await Bun.file(join(cwd, "missing.sqlite")).exists()).toBe(false);
});

test.skipIf(process.platform !== "linux")(
  "persisted file runs publish the final state after dropping file checkpoints",
  async () => {
    using f = fixture();
    const { cli, cwd, config, url, s3 } = f;
    await Bun.write(join(cwd, "a.toml"), config);
    await Bun.write(join(cwd, "values"), "one\ntwo\n");
    await Bun.write(join(cwd, "systemctl"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(cwd, "systemctl"), 0o755);
    const imported = await cli(
      "--persist",
      "-c",
      "a",
      "-i",
      "values",
      url + "{}",
    );
    expect(imported.exit, imported.err).toBe(0);
    const original = await Bun.file(join(cwd, "a.toml")).text();
    await Bun.write(join(cwd, "a.toml"), original.replace("GET", "POST"));
    expect((await cli("backup", "-o", "a")).err).toContain("does not match");
    await Bun.write(join(cwd, "a.toml"), original);
    const result = await cli("--worker", join(cwd, "a"));
    expect(result.exit, result.err).toBe(0);
    expect(result.err).not.toContain("backup failed");
    expect(
      s3.requests.filter(
        (r) => r.method === "PUT" && r.key.endsWith("manifest.json"),
      ).length,
    ).toBeGreaterThanOrEqual(2);
    const restored = await cli(
      "restore",
      "s3://bucket/data/v1",
      "--endpoint",
      s3.endpoint,
      "-o",
      "b",
    );
    expect(restored.exit, restored.err).toBe(0);
    using copy = new Database(join(cwd, "b.sqlite"));
    expect(copy.query("SELECT count(*) FROM requests").values()).toEqual([[2]]);
    expect(copy.query("SELECT * FROM persistent_run").get()).toBeNull();
  },
);

test("restore rejects a corrupt lock and a generic SQLite backup", async () => {
  using f = fixture();
  const { cli, cwd, s3 } = f;
  const args = ["restore", "s3://bucket/data", "--endpoint", s3.endpoint];
  await Bun.write(join(cwd, "fetchbase.sqlite-lock"), "junk".repeat(100));
  expect((await cli(...args)).err).toContain("not a database");
  rmSync(join(cwd, "fetchbase.sqlite-lock"));
  const { createBackup } =
    await import("../packages/bun-sqlite-backup/src/index.ts");
  using db = new Database(":memory:");
  db.run("CREATE TABLE t(v)");
  using backup = createBackup(db, s3.client, "data");
  await backup.flush();
  const key = [...s3.objects.keys()].find((k) => k.endsWith(".sqlite"))!;
  const part = s3.objects.get(key)!;
  s3.objects.set(key, new Blob(["invalid"]));
  expect((await cli(...args)).err).toContain("checksum");
  s3.objects.set(key, part);
  expect((await cli(...args)).err).toContain("Missing Fetchbase configuration");
});

test.skipIf(process.platform !== "linux")(
  "restored unread POST inputs require a decision before dispatch",
  async () => {
    using f = fixture();
    const { cli, cwd, s3, config, url } = f;
    await Bun.write(join(cwd, "a.toml"), 'method="POST"\n' + config);
    await Bun.write(join(cwd, "values"), "one\ntwo\n");
    await Bun.write(join(cwd, "systemctl"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(cwd, "systemctl"), 0o755);
    expect(
      (await cli("--persist", "-o", "a", "-i", "values", url + "{}")).exit,
    ).toBe(0);
    expect((await cli("backup", "-o", "a")).exit).toBe(0);
    for (const choice of ["skip", "retry"]) {
      const restore = await cli(
        "restore",
        "s3://bucket/data/v1",
        "--endpoint",
        s3.endpoint,
        "-o",
        choice,
      );
      expect(restore.err).toContain("Unread file");
      expect((await cli("resume", "-o", choice)).err).toContain("may repeat");
      const result = await cli(
        "resume",
        "-o",
        choice,
        "--" + choice + "-uncertain",
      );
      expect(result.exit, result.err).toBe(0);
      using db = new Database(join(cwd, choice + ".sqlite"));
      expect(db.query("SELECT offset FROM file_input").get()).toEqual({
        offset: choice === "skip" ? 8 : 0,
      });
    }
  },
);

test("during a run the timer captures work before the HTTP response and rotates snapshots", async () => {
  using f = fixture();
  const { cli, cwd, config, s3 } = f;
  using slow = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch() {
      const deadline = performance.now() + 5000;
      while (
        s3.requests.filter((r) => r.key.endsWith("/manifest.json")).length <
          3 &&
        performance.now() < deadline
      )
        await Bun.sleep(20);
      return new Response("ok");
    },
  });
  await Bun.write(
    join(cwd, "fetchbase.toml"),
    config + "snapshot-interval=2\n",
  );
  const result = await cli(slow.url.href);
  expect(result.exit, result.err).toBe(0);
  expect(
    s3.requests.filter((r) => r.key.endsWith("/manifest.json")).length,
  ).toBeGreaterThanOrEqual(4);
  const manifest = await s3.objects.get("data/v1/manifest.json")!.json();
  expect(manifest.parts).toHaveLength(2);
}, 10000);

test("retained CLI checkpoints recover the requested time across rotations", async () => {
  using f = fixture();
  const { cli, s3, cwd, url, config } = f;
  const file = join(cwd, "a.toml");
  const settings = config + 'retention="7d"\n';
  await Bun.write(file, settings);
  const result = await cli("-o", "a", url);
  expect(result.exit, result.err).toBe(0);
  const key = "data/v1/manifest.json";
  const old = await s3.objects.get(key)!.json();
  expect(old.parts.every((part: string) => part.endsWith(".zst"))).toBe(true);
  await Bun.write(file, settings + 'compression="none"\n');
  const second = await cli("-o", "a", url + "next");
  expect(second.exit, second.err).toBe(0);
  const live = await s3.objects.get(key)!.json();
  expect(live.parts.every((part: string) => !part.endsWith(".zst"))).toBe(true);
  const restore = [
    "restore",
    "s3://bucket/data/v1",
    "--endpoint",
    s3.endpoint,
    "--at",
  ];
  for (const [i, time] of [old.times[0], old.savedAt, live.savedAt].entries()) {
    const dest = "state" + i;
    const recovered = await cli(
      ...restore,
      new Date(time).toISOString(),
      "-o",
      dest,
    );
    expect(recovered.exit, recovered.err).toBe(0);
    using db = new Database(join(cwd, dest + ".sqlite"));
    expect(db.query("SELECT count(*) FROM requests").values()).toEqual([[i]]);
  }
  for (const invalid of ["bad", "2025-13-30T00:00:00Z"])
    expect((await cli(...restore, invalid)).err).toContain("ISO");
  expect((await cli(...restore, "2000-01-01T00:00:00Z")).err).toContain(
    "No retained",
  );
  s3.objects.set(
    "data/v1/history/" + "a".repeat(64) + ".json",
    new Blob(["invalid"]),
  );
  const warning = await cli("backup", "-o", "a");
  expect(warning.exit, warning.err).toBe(0);
  expect(warning.err).toContain("Retention cleanup failed");
  expect(s3.requests.some((r) => r.method === "DELETE")).toBe(false);
}, 10000);
