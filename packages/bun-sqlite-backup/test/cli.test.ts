import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createS3Server } from "bun-s3-test-server";
import { createBackup } from "../src/index.ts";

const preload = Bun.env.FETCHBASE_COVERAGE
  ? ["--preload", join(import.meta.dir, "../../../scripts/instrument.ts")]
  : [];
const command = Bun.env.BSB_TEST_BINARY
  ? [
      join(
        import.meta.dir,
        "../dist/bun-sqlite-backup" +
          (process.platform === "win32" ? ".exe" : ""),
      ),
    ]
  : [process.execPath, ...preload, join(import.meta.dir, "../src/cli.ts")];
const url = "s3://bucket/main";
const manifest = "main/manifest.json";
function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "bsb-cli-"));
  const s3 = createS3Server();
  const remote = [url, "--endpoint", s3.endpoint, "--region", "us-east-1"];
  const path = join(cwd, "source.sqlite");
  const db = new Database(path, { create: true });
  function spawn(...args: string[]) {
    return Bun.spawn([...command, ...args], {
      cwd,
      stdin: "ignore",
      stderr: "pipe",
      timeout: 10000,
      env: {
        ...Bun.env,
        PATH: cwd,
        AWS_ACCESS_KEY_ID: "test",
        AWS_SECRET_ACCESS_KEY: "test",
      },
    });
  }
  async function cli(...args: string[]) {
    await using p = spawn(...args);
    const [exit, out, err] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    return { exit, out, err };
  }
  async function run(...args: string[]) {
    const result = await cli(...args);
    expect(result.exit, result.err).toBe(0);
    return result.out;
  }
  return {
    s3,
    path,
    db,
    cwd,
    remote,
    spawn,
    cli,
    run,
    [Symbol.dispose]() {
      db.close();
      s3[Symbol.dispose]();
      rmSync(cwd, { recursive: true, force: true });
    },
  };
}

test("separate invocations capture writes made between processes with recursive triggers off", async () => {
  using f = fixture();
  const { db, path, s3, remote, run, cwd } = f;
  db.exec(`PRAGMA journal_mode=WAL;PRAGMA recursive_triggers=OFF;
 CREATE TABLE app(id INTEGER PRIMARY KEY,name TEXT COLLATE NOCASE UNIQUE);
 CREATE TABLE kv(k TEXT,n INTEGER,v BLOB,PRIMARY KEY(k,n)) WITHOUT ROWID;
 INSERT INTO app VALUES(1,'first'),(2,'second'),(3,'third');
 INSERT INTO kv VALUES('a',1,x'ff00')`);
  const writes = db.query("INSERT OR REPLACE INTO app VALUES(?,?)");
  await run("backup", path, ...remote, "--retention", "1d");
  expect(() => createBackup(db, s3.client, "other")).toThrow("Standalone");
  const before = await s3.objects.get(manifest)!.json();
  db.exec("BEGIN; DELETE FROM app; ROLLBACK");
  expect(await run("backup", path, ...remote)).toBe("");
  writes.run(4, "FIRST");
  db.exec(
    "UPDATE OR REPLACE app SET name='SECOND' WHERE id=3; UPDATE kv SET k='x'; INSERT INTO kv VALUES('b',2,zeroblob(100));",
  );
  await run("backup", path, ...remote, "--compression", "none");
  const after = await s3.objects.get(manifest)!.json();
  expect(after.parts).toHaveLength(2);
  expect(after.parts[0]).toBe(before.parts[0]);
  await run("restore", ...remote, "new.sqlite");
  using copy = new Database(join(cwd, "new.sqlite"));
  for (const sql of [
    "SELECT * FROM app ORDER BY id",
    "SELECT * FROM kv ORDER BY k",
  ])
    expect(copy.query(sql).all()).toEqual(db.query(sql).all());
  expect(
    copy
      .query("SELECT name FROM sqlite_schema WHERE name GLOB '__bsb_*'")
      .get(),
  ).toBeNull();
  await run("backup", path, ...remote, "--snapshot", "--retention", "7d");
  await run(
    "restore",
    ...remote,
    "before.sqlite",
    "--at",
    new Date(before.savedAt).toISOString(),
  );
  using old = new Database(join(cwd, "before.sqlite"));
  expect(old.query("SELECT name FROM app WHERE id=1").get()).toEqual({
    name: "first",
  });
  await run("detach", path);
  expect(
    db.query("SELECT name FROM sqlite_schema WHERE name GLOB '__bsb_*'").get(),
  ).toBeNull();
  writes.run(8, "after");
  expect(db.query("SELECT name FROM app WHERE id=8").get()).toEqual({
    name: "after",
  });
}, 15000);

test("schema changes and a new destination force a fresh snapshot", async () => {
  using f = fixture();
  const { db, path, s3, run, remote } = f;
  db.exec("CREATE TABLE z(v)");
  await run("backup", path, ...remote);
  db.exec("CREATE TABLE a(v);INSERT INTO a VALUES(1);DROP TABLE z");
  await run("backup", path, ...remote);
  expect((await s3.objects.get(manifest)!.json()).parts).toHaveLength(1);
  db.exec("DROP TRIGGER __bsb_q0_INSERT; INSERT INTO a VALUES(2)");
  await run("backup", path, ...remote);
  db.exec("INSERT INTO a VALUES(3)");
  await run("backup", path, ...remote);
  expect((await s3.objects.get(manifest)!.json()).parts).toHaveLength(2);
  await run("backup", path, "s3://bucket/new", "--endpoint", s3.endpoint);
  expect(
    (await s3.objects.get("new/manifest.json")!.json()).parts,
  ).toHaveLength(1);
  await run("restore", "s3://bucket/new", "copy", "--endpoint", s3.endpoint);
  using copy = new Database(join(f.cwd, "copy"));
  expect(copy.query("SELECT v FROM a ORDER BY v").values()).toEqual([
    [1],
    [2],
    [3],
  ]);
}, 10000);

test("watch retries errors, excludes other publishers and flushes at SIGTERM", async () => {
  using f = fixture();
  const { db, path, spawn, cli, run, s3, remote } = f;
  db.exec("CREATE TABLE t(v);CREATE UNIQUE INDEX expr ON t(lower(v))");
  await using child = spawn("watch", path, ...remote, "--interval", "1");
  const err = child.stderr.getReader();
  const warning = await err.read();
  expect(new TextDecoder().decode(warning.value)).toContain(
    "Unsupported unique expression",
  );
  expect(
    db.query("SELECT 1 FROM sqlite_schema WHERE name GLOB '__bsb_*'").get(),
  ).toBeNull();
  expect((await cli("detach", path)).err).toContain("lock");
  db.exec("DROP INDEX expr;INSERT INTO t VALUES(1)");
  const out = child.stdout.getReader();
  expect(new TextDecoder().decode((await out.read()).value)).toContain(
    "Backed up",
  );
  db.run("UPDATE t SET v=2");
  expect(new TextDecoder().decode((await out.read()).value)).toContain(
    "Backed up",
  );
  db.run("UPDATE t SET v=3");
  child.kill("SIGTERM");
  expect(await child.exited).toBe(0);
  expect((await s3.objects.get(manifest)!.json()).parts).toHaveLength(3);
  await run("restore", ...remote, "copy");
  using copy = new Database(join(f.cwd, "copy"));
  expect(copy.query("SELECT * FROM t").get()).toEqual({ v: 3 });
}, 15000);

test("rejects bad options, reserved names and existing restore paths safely", async () => {
  using f = fixture();
  const { cli, path, db } = f;
  expect((await cli("--help")).out).toContain("watch");
  const backup = ["backup", path, url];
  for (const args of [
    ["unknown"],
    ["backup"],
    ["detach", path, "--region", "test"],
    ["backup", path, "http://example.org"],
    ["backup", path, "s3://bucket/../x"],
    [...backup, "--endpoint", "file:///tmp"],
    [...backup, "--compression", "zip"],
    [...backup, "--snapshot-interval", "0"],
    [...backup, "--snapshot-interval", "999999999"],
    [...backup, "--snapshot-interval", "1.5"],
    [...backup, "--retention", "1s"],
    ["restore", url, path],
    ["restore", url, "db", "--at", "bad"],
    ["restore", url, "db", "--at", "2025-13-10T00:00:00Z"],
    ["detach", path],
    ["backup", "missing", url],
  ]) {
    const result = await cli(...args);
    expect(result.exit, args.join(" ")).toBe(1);
  }
  db.exec(
    "CREATE TABLE __bsb_state(data); INSERT INTO __bsb_state VALUES('keep')",
  );
  expect((await cli(...backup)).err).toContain("Reserved");
  expect(db.query("SELECT * FROM __bsb_state").get()).toEqual({ data: "keep" });
}, 15000);

test("failed S3 publication keeps committed changes for the next process", async () => {
  using f = fixture();
  const { db, path, remote, s3, run, cli, cwd } = f;
  db.run("CREATE TABLE source(v)");
  await run("backup", path, ...remote);
  db.run("INSERT INTO source VALUES(1)");
  const { endpoint } = s3;
  // Block the manifest archive to simulate a failed rotation at the same URL.
  const previous = s3.objects.get(manifest)!;
  s3.objects.set(manifest, new Blob(["broken"]));
  const failed = await cli(
    "backup",
    path,
    url,
    "--endpoint",
    endpoint,
    "--snapshot",
    "--retention",
    "1w",
  );
  expect(failed.exit).toBe(1);
  expect(db.query("SELECT count(*) FROM __bsb_q0").values()).toEqual([[1]]);
  s3.objects.set(manifest, previous);
  db.run("INSERT INTO source VALUES(2)");
  await run("backup", path, ...remote);
  expect((await s3.objects.get(manifest)!.json()).parts).toHaveLength(2);
  await run("restore", ...remote, "copy");
  using copy = new Database(join(cwd, "copy"));
  expect(copy.query("SELECT v FROM source ORDER BY v").values()).toEqual([
    [1],
    [2],
  ]);
});

test("snapshot interval starts a new chain even when there are no new writes", async () => {
  using f = fixture();
  const { db, path, remote, s3, run } = f;
  db.run("CREATE TABLE t(v)");
  await run("backup", path, ...remote);
  db.run("INSERT INTO t VALUES(1)");
  await run("backup", path, ...remote);
  db.run("UPDATE __bsb_state SET parts=json_set(parts,'$[0].at',1)");
  await run("backup", path, ...remote, "--snapshot-interval", "60");
  expect((await s3.objects.get(manifest)!.json()).parts).toHaveLength(1);
});

test("TOML manages multiple databases and restores selected checkpoints", async () => {
  using f = fixture();
  const { db, run, cli, path, cwd, s3 } = f;
  db.exec("CREATE TABLE t(v); INSERT INTO t VALUES(1)");
  const other = join(cwd, "second.db");
  {
    using second = new Database(other, { create: true });
    second.exec("CREATE TABLE u(v); INSERT INTO u VALUES(2)");
  }
  const config = join(cwd, "bun-sqlite-backup.toml");
  await Bun.write(
    config,
    `endpoint="${s3.endpoint}"
sync-interval="100ms"
[snapshot]
interval="24h"
retention="7d"

[[dbs]]
path="source.sqlite"
[dbs.replica]
url="s3://bucket/main"

[[dbs]]
path="second.db"
[dbs.replica]
type="s3"
bucket="bucket"
path="other"
compression="none"`,
  );
  expect(await run("databases")).toContain("second.db");
  expect(
    JSON.parse(await run("databases", "-json", "-config", config)),
  ).toEqual([
    { path, replica: "s3" },
    { path: other, replica: "s3" },
  ]);
  expect(s3.requests).toHaveLength(0);
  await run("replicate", "-once");
  expect(s3.objects.has("other/manifest.json")).toBe(true);
  const initial = await s3.objects.get(manifest)!.json();
  db.exec("INSERT INTO t VALUES(3)");
  await run(
    "replicate",
    "--config=" + config,
    "-once",
    "-force-snapshot",
    path,
  );
  await run("replicate", "-once", "-enforce-retention", "source.sqlite");
  await run(
    "restore",
    "-config",
    config,
    "-timestamp",
    new Date(initial.savedAt).toISOString(),
    "-o",
    "before.db",
    path,
  );
  using before = new Database(join(cwd, "before.db"));
  expect(before.query("SELECT * FROM t").values()).toEqual([[1]]);
  await run("restore", "-if-db-not-exists", path);
  rmSync(other);
  await run("restore", "-c", config, "second.db");
  {
    using restored = new Database(other);
    expect(restored.query("SELECT v FROM u").get()).toEqual({ v: 2 });
  }
  rmSync(other);
  await run("replicate", "-once", "-restore-if-db-not-exists", other);
  expect(await Bun.file(other).exists()).toBe(true);
  expect((await cli("restore", "unknown.db")).err).toContain("not configured");
}, 15000);

test("guide-style MinIO URL and restore flags work without a configuration file", async () => {
  using f = fixture();
  const { db, path, s3, run, cwd } = f;
  db.run("CREATE TABLE fruit(name)");
  const host = "s3://bucket.localhost:" + new URL(s3.endpoint).port;
  await run("replicate", "-once", path, host + "/fruit");
  await run("restore", "-if-replica-exists", "-o", "copy.db", host + "/fruit");
  expect(await Bun.file(join(cwd, "copy.db")).exists()).toBe(true);
  await run(
    "restore",
    "-if-replica-exists",
    "-o",
    "absent.db",
    host + "/absent",
  );
  expect(await Bun.file(join(cwd, "absent.db")).exists()).toBe(false);
});

test("stdin config, environment config and literal paths", async () => {
  using f = fixture();
  const raw =
    '[[dbs]]\npath="$BSB_NAME"\n[dbs.replica]\nurl="s3://bucket/data"';
  const file = join(f.cwd, "alternative.toml");
  await Bun.write(file, raw);
  for (const args of [["-config", "-", "-no-expand-env"], []]) {
    await using p = Bun.spawn([...command, "databases", "-json", ...args], {
      cwd: f.cwd,
      stdin: Buffer.from(raw),
      env: { ...Bun.env, BSB_NAME: "a.db", BUN_SQLITE_BACKUP_CONFIG: file },
    });
    const rows = await new Response(p.stdout).json();
    expect(rows[0].path).toBe(join(f.cwd, args.length ? "$BSB_NAME" : "a.db"));
    expect(await p.exited).toBe(0);
  }
});

test("replicate validates flags, config selectors and output combinations", async () => {
  using f = fixture();
  expect((await f.run()).includes("replicate")).toBe(true);
  for (const args of [
    ["replicate", "-force-snapshot"],
    ["replicate", "-enforce-retention"],
    ["replicate", "-once", "-enforce-retention", f.path, url],
    ["detach"],
    ["databases", "a"],
    ["restore"],
    ["restore", "a", "b"],
    ["restore", url, "b", "-o", "c"],
    ["restore", url],
    ["replicate", "-config", "foo", "db", url],
    ["replicate", "a", "b", "c"],
    ["databases", "-config", "not-found.toml"],
  ]) {
    const result = await f.cli(...args);
    expect(result.exit, args.join(" ")).toBe(1);
  }
}, 10000);

test("replicate watches all TOML databases and flushes each on shutdown", async () => {
  using f = fixture();
  const { cwd, db, s3, spawn, cli } = f;
  db.exec("CREATE TABLE t(v)");
  using other = new Database(join(cwd, "other.db"), { create: true });
  other.exec("CREATE TABLE t(v)");
  const file = join(cwd, "test.toml");
  const config = `endpoint="${s3.endpoint}"
sync-interval="30s"
[[dbs]]
path="source.sqlite"
replica.url="s3://bucket/first"
[[dbs]]
path="other.db"
replica.url="s3://bucket/second"`;
  await Bun.write(file, config + '\nreplica.unknown="bad"');
  expect((await cli("replicate", "-config", file, "-once")).exit).toBe(1);
  expect(
    db.query("SELECT 1 FROM sqlite_schema WHERE name GLOB '__bsb_*'").get(),
  ).toBeNull();
  expect((await cli("replicate", "-once", "--", cwd, url)).err).toContain(
    "SQLite file",
  );
  await Bun.write(file, config);
  await using p = spawn("replicate", "-config", file);
  const reader = p.stdout.getReader();
  let output = "";
  while (output.split("Backed up").length < 3) {
    const { done, value } = await reader.read();
    if (done) throw Error("replicate stopped early");
    output += new TextDecoder().decode(value);
  }
  db.run("INSERT INTO t VALUES(1)");
  other.run("INSERT INTO t VALUES(2)");
  p.kill("SIGTERM");
  expect(await p.exited).toBe(0);
  for (const name of ["first", "second"]) {
    expect(
      (await s3.objects.get(name + "/manifest.json")!.json()).parts,
    ).toHaveLength(2);
  }
}, 12000);
