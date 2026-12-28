import { createS3Server } from "bun-s3-test-server";
import { test, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBackup, restore, type Store } from "../src/index.ts";

const directories: string[] = [];
function target() {
  const dir = mkdtempSync(join(tmpdir(), "backup-test-"));
  directories.push(dir);
  return join(dir, "db.sqlite");
}
afterEach(() => {
  for (const dir of directories.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

class Memory implements Store {
  objects = new Map<string, Blob>();
  beforeWrite?: (key: string) => void;
  file(key: string) {
    return this.objects.get(key)!;
  }
  async write(key: string, value: Blob | string) {
    this.beforeWrite?.(key);
    const blob = new Blob([
      typeof value === "string" ? value : await value.arrayBuffer(),
    ]);
    this.objects.set(key, blob);
    return blob.size;
  }
}

test("snapshot and deltas preserve rowids, composite keys, types, sequences and schema", async () => {
  using db = new Database(":memory:", { strict: true, safeIntegers: true });
  db.exec(`PRAGMA user_version=9; PRAGMA application_id=17;
 CREATE TABLE parent(id INTEGER PRIMARY KEY AUTOINCREMENT,v TEXT UNIQUE);
 CREATE TABLE "a""b"(k TEXT,n INTEGER,data BLOB,PRIMARY KEY(k,n)) WITHOUT ROWID;
 CREATE TABLE other(v REFERENCES parent(id));
 CREATE INDEX ix ON other(v);
 CREATE VIEW items AS SELECT * FROM parent;
 CREATE TRIGGER audit AFTER INSERT ON parent BEGIN INSERT INTO other VALUES(new.id); END;
 INSERT INTO parent VALUES(1,'a'),(2,'b');
 INSERT INTO "a""b" VALUES('x',1,x'00ff'),('y',1,NULL);
 INSERT INTO other(rowid,v) VALUES(9007199254740993,NULL)`);
  const store = new Memory();
  using backup = createBackup(db, store, "data");
  expect(await backup.flush()).toBe(true);
  db.exec(`BEGIN; DELETE FROM parent; ROLLBACK;`);
  expect(await backup.flush()).toBe(false);
  db.exec(`UPDATE "a""b" SET k='z',data=x'ffff' WHERE k='x';
 DELETE FROM "a""b" WHERE k='y';
 INSERT OR REPLACE INTO parent VALUES(7,'a');
 DELETE FROM other WHERE v=1;
 INSERT INTO parent VALUES(19,'gone'); DELETE FROM parent WHERE id=19;
 DELETE FROM other WHERE v=19;`);
  await backup.flush();
  db.exec("UPDATE parent SET v='again' WHERE id=2");
  await backup.flush();
  expect((await store.file("data/manifest.json").json()).parts).toHaveLength(3);
  const out = target();
  await restore(store, "data", out);
  using copy = new Database(out, { safeIntegers: true });
  for (const sql of [
    'SELECT * FROM "a""b"',
    "SELECT * FROM items ORDER BY id",
    "SELECT rowid,* FROM other ORDER BY rowid",
    "PRAGMA user_version",
    "PRAGMA application_id",
    "SELECT * FROM sqlite_sequence",
  ]) {
    expect(copy.query(sql).all()).toEqual(db.query(sql).all());
  }
  expect(
    copy
      .query("SELECT name FROM sqlite_schema WHERE name GLOB '__bsb_*'")
      .all(),
  ).toEqual([]);
  copy.exec("INSERT INTO parent(v) VALUES('next')");
  expect(copy.query("SELECT max(v) AS n FROM other").get()).toEqual({ n: 20n });
  await expect(restore(store, "data", out)).rejects.toThrow("EEXIST");
});

test("failed publication survives restart and writes during upload remain pending", async () => {
  const source = target();
  const store = new Memory();
  {
    using db = new Database(source, { create: true });
    db.exec("CREATE TABLE t(v); INSERT INTO t VALUES(1)");
    using backup = createBackup(db, store, "p");
    await backup.flush();
    db.run("UPDATE t SET v=2");
    store.beforeWrite = (key) => {
      if (key.endsWith("json")) throw Error("offline");
    };
    await expect(backup.flush()).rejects.toThrow("offline");
  }
  using db = new Database(source);
  using backup = createBackup(db, store, "p", { resume: true });
  store.beforeWrite = (key) => {
    if (key.endsWith("sqlite")) db.run("UPDATE t SET v=3");
  };
  const flush = backup.flush();
  await expect(backup.flush()).rejects.toThrow("busy");
  await flush;
  const first = target();
  await restore(store, "p", first);
  using copy = new Database(first);
  expect(copy.query("SELECT v FROM t").get()).toEqual({ v: 2 });
  store.beforeWrite = undefined;
  await backup.flush();
  const latest = target();
  await restore(store, "p", latest);
  using last = new Database(latest);
  expect(last.query("SELECT v FROM t").get()).toEqual({ v: 3 });
  expect((await store.file("p/manifest.json").json()).parts).toHaveLength(3);
  await backup.flush({ snapshot: true });
  expect((await store.file("p/manifest.json").json()).parts).toHaveLength(1);
});

test("activation is optional, scoped to the writer and safe across untracked intervals", async () => {
  using db = new Database(":memory:");
  db.exec("PRAGMA recursive_triggers=OFF; CREATE TABLE t(v);BEGIN");
  const store = new Memory();
  expect(() => createBackup(db, store, "p")).toThrow("transaction");
  db.run("ROLLBACK");
  const backup = createBackup(db, store, "p");
  await backup.flush();
  backup.close();
  db.run("INSERT INTO t VALUES(7)");
  expect(db.query("SELECT * FROM __bsb_q0").all()).toEqual([]);
  expect(db.query("PRAGMA recursive_triggers").values()).toEqual([[0]]);
  await expect(backup.flush()).rejects.toThrow("closed");
  const again = createBackup(db, store, "p");
  await again.flush();
  expect((await store.file("p/manifest.json").json()).parts).toHaveLength(1);
  db.run("ALTER TABLE t ADD COLUMN b");
  await expect(again.flush()).rejects.toThrow("Schema changed");
  again.close();
  using fresh = createBackup(db, store, "p", { resume: true });
  await fresh.flush();
  const path = target();
  await restore(store, "p", path);
  using copy = new Database(path);
  expect(copy.query("SELECT * FROM t").get()).toEqual({ v: 7, b: null });
});

test("failed acknowledgement cannot discard writes", async () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE t(v)");
  const store = new Memory();
  using backup = createBackup(db, store, "p");
  store.beforeWrite = (k) => {
    if (k.endsWith("json")) db.run("BEGIN");
  };
  await expect(backup.flush()).rejects.toThrow("acknowledge");
  db.run("ROLLBACK");
  store.beforeWrite = undefined;
  expect(await backup.flush()).toBe(true);
});

test("reject unsupported tables and invalid, corrupt or inconsistent backups", async () => {
  using db = new Database(":memory:");
  const store = new Memory();
  db.run("CREATE TABLE bad(rowid)");
  expect(() => createBackup(db, store, "p")).toThrow("Unsupported");
  db.exec(
    "DROP TABLE bad;PRAGMA foreign_keys=OFF; CREATE TABLE x(k INTEGER PRIMARY KEY); CREATE TABLE y(k REFERENCES x); INSERT INTO y VALUES(1)",
  );
  using backup = createBackup(db, store, "p");
  await backup.flush();
  const path = target();
  await expect(restore(store, "p", path)).rejects.toThrow("Invalid restored");
  const manifest = await store.file("p/manifest.json").json();
  await store.write("p/" + manifest.parts[0] + ".sqlite", "broken");
  await expect(restore(store, "p", path)).rejects.toThrow("checksum");
  await store.write("p/manifest.json", '{"format":1,"parts":[]}');
  await expect(restore(store, "p", path)).rejects.toThrow("manifest");
  expect(await Bun.file(path).exists()).toBe(false);
});

test("Bun S3Client round trip over HTTP", async () => {
  using server = createS3Server();
  const store = server.client;
  using db = new Database(":memory:");
  db.exec(
    "CREATE TABLE t(k INTEGER PRIMARY KEY,v); INSERT INTO t VALUES(1,'a')",
  );
  using backup = createBackup(db, store, "p");
  await backup.flush();
  db.run("UPDATE t SET v='b'");
  await backup.flush();
  expect(server.objects.has("p/manifest.json")).toBe(true);
  const path = target();
  await restore(store, "p", path);
  using copy = new Database(path);
  expect(copy.query("SELECT v FROM t").get()).toEqual({ v: "b" });
});

test("recreating the same table invalidates the capture even with identical SQL", async () => {
  using db = new Database(":memory:");
  const store = new Memory();
  db.run("CREATE TABLE t(v)");
  const backup = createBackup(db, store, "p");
  await backup.flush();
  db.exec("DROP TABLE t; CREATE TABLE t(v); INSERT INTO t VALUES(11)");
  await expect(backup.flush()).rejects.toThrow("Schema changed");
  backup.close();
  using next = createBackup(db, store, "p", { resume: true });
  expect(await next.flush()).toBe(true);
  const path = target();
  await restore(store, "p", path);
  using copy = new Database(path);
  expect(copy.query("SELECT * FROM t").get()).toEqual({ v: 11 });
});

test("resumes legacy uncompressed parts and verifies compressed bytes before decoding", async () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE t(v);INSERT INTO t VALUES(5)");
  const store = new Memory();
  {
    using original = createBackup(db, store, "p");
    await original.flush();
  }
  const old = await store.file("p/manifest.json").json();
  db.run("UPDATE __bsb_state SET parts=?", [JSON.stringify(old.parts)]);
  using next = createBackup(db, store, "p", {
    compression: "zstd",
    resume: true,
  });
  db.run("UPDATE t SET v=10");
  await next.flush();
  const out = target();
  await restore(store, "p", out);
  using copy = new Database(out);
  expect(copy.query("SELECT v FROM t").get()).toEqual({ v: 10 });
  const key = [...store.objects.keys()].find((k) => k.endsWith(".sqlite.zst"))!;
  await store.write(key, "corrupt");
  await expect(restore(store, "p", target())).rejects.toThrow("checksum");
});
