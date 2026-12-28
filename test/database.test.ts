import * as fc from "fast-check";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase, DatabaseBusy } from "../src/database.ts";
import { workQueue } from "../src/queue.ts";

const folders: string[] = [];
function tempPath() {
  const folder = mkdtempSync(join(tmpdir(), "fetchbase-db-"));
  folders.push(folder);
  return join(folder, "data.sqlite");
}
afterEach(() => {
  for (const cwd of folders.splice(0))
    rmSync(cwd, { recursive: true, force: true });
});

// The unversioned schema shipped in 0.0.1 and 0.0.2.
const legacy = `
  CREATE TABLE exchanges (
    key TEXT PRIMARY KEY NOT NULL, timestamp INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL, public_ip TEXT, method TEXT NOT NULL,
    url TEXT NOT NULL, request_headers TEXT NOT NULL, request_body BLOB,
    status INTEGER, final_url TEXT, response_headers TEXT, response_body BLOB, error TEXT
  );
  CREATE TABLE body_chunks (
    key TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY(key,part)
  ) WITHOUT ROWID;
  CREATE VIEW requests AS SELECT * FROM exchanges;
  CREATE VIEW successful AS SELECT key FROM requests WHERE status=200;
  CREATE TABLE work (
    key TEXT PRIMARY KEY NOT NULL, url TEXT NOT NULL, method TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'fresh', due INTEGER NOT NULL DEFAULT 0,
    attempt INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX work_due ON work(state,due);
`;

test("opening a released database upgrades it once without losing results or resumable work", () => {
  const path = tempPath();
  {
    using db = new Database(path);
    db.exec(legacy);
    db.exec(`
      INSERT INTO exchanges VALUES
        ('01',123,45,'192.0.2.1','POST','https://t/01','{"a":"b"}',x'00ff',
          200,'https://t/01','{"date":"one","content-type":"text/plain"}','',''),
        ('02',124,46,NULL,'GET','https://t/02','{"a":"b"}','',
          200,'https://t/02','{"date":"two","content-type":"text/plain"}',x'',NULL),
        ('03',125,47,NULL,'GET','https://t/03','{}',NULL,NULL,NULL,NULL,NULL,'timeout');
      INSERT INTO body_chunks VALUES ('01',1,x'a9'),('01',0,x'c3'),('02',0,x'00ff');
      INSERT INTO work VALUES
        ('z /','https://t/z%20%2F?q=z%20%2F','GET','fresh',0,0),
        ('a','https://t/fixed','POST','fresh',0,0),
        ('b','https://t/b?literal={}','GET','fresh',0,0),
        ('03','https://t/03','GET','retry',500,2),
        ('https://t/{}','https://t/{}','POST','active',0,1);
      CREATE TABLE persistent_run(id INTEGER PRIMARY KEY,settings TEXT,complete INTEGER,total INTEGER,skipped INTEGER);
      INSERT INTO persistent_run VALUES(1,'{}',1,8,0);
    `);
  }
  {
    using writer = openDatabase(path);
    expect(writer.db.query("PRAGMA user_version").get()).toEqual({
      user_version: 2,
    });
    expect(
      writer.db
        .query("SELECT state FROM work WHERE method='POST' ORDER BY rowid")
        .all(),
    ).toEqual([{ state: "fresh" }, { state: "active" }]);
  }
  using writer = openDatabase(path);
  using reader = new Database(path, { readonly: true });
  expect(reader.query("SELECT key FROM successful ORDER BY key").all()).toEqual(
    [{ key: "01" }, { key: "02" }],
  );
  expect(reader.query("SELECT * FROM requests WHERE key='01'").get()).toEqual({
    key: "01",
    timestamp: 123,
    duration_ms: 45,
    public_ip: "192.0.2.1",
    method: "POST",
    url: "https://t/01",
    request_headers: '{"a":"b"}',
    request_body: Buffer.from([0, 255]),
    status: 200,
    final_url: "https://t/01",
    response_headers: '{"date":"one","content-type":"text/plain"}',
    response_body: "é",
    error: "",
  });
  expect(
    reader
      .query(
        "SELECT response_headers,response_body,error FROM requests WHERE key!='01' ORDER BY key",
      )
      .all(),
  ).toEqual([
    {
      response_headers: '{"date":"two","content-type":"text/plain"}',
      response_body: Buffer.from([0, 255]),
      error: null,
    },
    { response_headers: null, response_body: null, error: "timeout" },
  ]);
  expect(reader.query("SELECT total FROM persistent_run").get()).toEqual({
    total: 8,
  });
  expect(reader.query("PRAGMA integrity_check").get()).toEqual({
    integrity_check: "ok",
  });
  const queue = workQueue(writer.db);
  expect(queue.uncertain()).toBe(1);
  expect(queue.take(0)).toEqual({
    key: "z /",
    url: "https://t/z%20%2F?q=z%20%2F",
    method: "GET",
    attempt: 1,
  });
  expect(queue.take(0)?.url).toBe("https://t/fixed");
  expect(queue.take(0)?.url).toBe("https://t/b?literal={}");
  expect(queue.take(499)).toBeNull();
  expect(queue.take(500)).toMatchObject({
    key: "03",
    attempt: 3,
    url: "https://t/03",
  });
});

test("a failed upgrade rolls back results, work and version and can be retried", () => {
  const path = tempPath();
  {
    using db = new Database(path);
    db.exec(legacy);
    db.exec(`
      INSERT INTO exchanges VALUES('a',1,2,NULL,'GET','https://t/','{}',NULL,200,'https://t/','{}','ok',NULL);
      INSERT INTO work(key,url,method) VALUES('b','https://t/b','GET');
      DROP INDEX work_due;
      CREATE TABLE unrelated(id TEXT);
      CREATE INDEX work_due ON unrelated(id);
    `);
  }
  expect(() => openDatabase(path)).toThrow("work_due");
  {
    using db = new Database(path);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 0 });
    expect(db.query("SELECT response_body FROM requests").get()).toEqual({
      response_body: "ok",
    });
    expect(db.query("SELECT url FROM work").get()).toEqual({
      url: "https://t/b",
    });
    db.run("DROP INDEX work_due");
  }
  using writer = openDatabase(path);
  expect(workQueue(writer.db).take(0)?.url).toBe("https://t/b");
});

test("a newer format cannot be silently opened by an older writer", () => {
  const path = tempPath();
  {
    using db = new Database(path);
    db.exec("PRAGMA user_version=3");
  }
  expect(() => openDatabase(path)).toThrow(
    "Unsupported Fetchbase database version 3",
  );
  using db = new Database(path);
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 3 });
});

test("opens a tuned SQLite database while allowing readers and independent writers", () => {
  const path = tempPath();
  using writer = openDatabase(path);
  using reader = new Database(path, { readonly: true });
  expect(reader.query("PRAGMA journal_mode").get()).toEqual({
    journal_mode: "wal",
  });
  for (const [name, setting] of Object.entries({
    synchronous: 1,
    temp_store: 2,
    cache_size: -65536,
    mmap_size: 268435456,
  })) {
    expect(writer.db.query("PRAGMA " + name).get()).toEqual({
      [name]: setting,
    });
  }
  expect(() => openDatabase(path)).toThrow(DatabaseBusy);
  using other = openDatabase(tempPath());
  expect(other.db.filename).not.toBe(writer.db.filename);
});
test("a crashed writer cannot leave a stale lock", async () => {
  const path = tempPath();
  const script = `import {openDatabase} from "${new URL("../src/database.ts", import.meta.url).href}";
    const db=openDatabase(${JSON.stringify(path)});
    console.log("ready");
    await Bun.sleep(60000);`;
  await using child = Bun.spawn([process.execPath, "-e", script], {
    stdout: "pipe",
  });
  const first = await child.stdout.getReader().read();
  expect(new TextDecoder().decode(first.value)).toContain("ready");
  expect(() => openDatabase(path)).toThrow(DatabaseBusy);
  child.kill("SIGKILL");
  await child.exited;
  using next = openDatabase(path);
  expect(next.db.query("SELECT 1").get()).toBeDefined();
});
test("reports invalid database files and releases the lock after failed setup", async () => {
  const path = tempPath();
  await Bun.write(path, "not a database");
  expect(() => openDatabase(path)).toThrow("not a database");
  await Bun.file(path).delete();
  using db = openDatabase(path);
  expect(db.db.filename).toBe(path);
});

test("a v1 run exports its settings beside the moved database, keeps an existing TOML backup and never reexports", async () => {
  const path = tempPath();
  const output = path.slice(0, -7);
  const file = output + ".toml";
  await Bun.write(file, "# old file\nparallel=2");
  {
    using db = new Database(path);
    db.exec(`PRAGMA user_version=1;
    CREATE TABLE persistent_run(id INTEGER PRIMARY KEY,settings TEXT NOT NULL,complete INTEGER,total INTEGER,skipped INTEGER);
    INSERT INTO persistent_run VALUES(1,'{"output":"/obsolete/name","headers":{"authorization":"Bearer \${TOKEN}"},"method":"GET","parallel":4,"delay":10,"persist":true,"overwrite":false}',1,42,3);`);
  }
  {
    using writer = openDatabase(path);
    expect(
      writer.db
        .query("SELECT complete,total,skipped FROM persistent_run")
        .get(),
    ).toEqual({ complete: 1, total: 42, skipped: 3 });
    expect(
      writer.db
        .query(
          "SELECT name FROM pragma_table_info('persistent_run') WHERE name='settings'",
        )
        .get(),
    ).toBeNull();
    const config = Bun.TOML.parse(await Bun.file(file).text());
    expect(config).toMatchObject({
      parallel: 4,
      headers: { authorization: "Bearer ${TOKEN}" },
    });
    expect(config).not.toHaveProperty("output");
    const backups = Array.from(
      new Bun.Glob("data.toml.*.bak").scanSync({
        cwd: join(output, ".."),
        absolute: true,
      }),
    );
    expect(backups).toHaveLength(1);
    expect(await Bun.file(backups[0]!).text()).toBe("# old file\nparallel=2");
  }
  await Bun.write(file, "parallel=9");
  using again = openDatabase(path);
  expect(again.db.query("PRAGMA user_version").get()).toEqual({
    user_version: 2,
  });
  expect(await Bun.file(file).text()).toBe("parallel=9");
});

test("empty v1 run metadata needs no configuration file", async () => {
  const path = tempPath();
  {
    using db = new Database(path);
    db.exec(
      "PRAGMA user_version=1; CREATE TABLE persistent_run(id INTEGER PRIMARY KEY,settings TEXT NOT NULL,complete INTEGER,total INTEGER,skipped INTEGER)",
    );
  }
  using writer = openDatabase(path);
  expect(
    writer.db.query("SELECT request_id FROM persistent_run").get(),
  ).toBeNull();
  expect(await Bun.file(path.replace(".sqlite", ".toml")).exists()).toBe(false);
});

test("a failed TOML export leaves the old settings and import checkpoint available for retry", async () => {
  const path = tempPath();
  const file = path.replace(".sqlite", ".toml");
  {
    using db = new Database(path);
    db.exec(`PRAGMA user_version=1;
      CREATE TABLE persistent_run(id INTEGER PRIMARY KEY, settings TEXT, complete INTEGER, total INTEGER, skipped INTEGER);
      INSERT INTO persistent_run VALUES(1,'{"parallel":7}',0,0,0)`);
  }
  mkdirSync(file);
  expect(() => openDatabase(path)).toThrow();
  {
    using db = new Database(path);
    expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 1 });
    expect(
      db.query("SELECT settings,complete FROM persistent_run").get(),
    ).toEqual({ settings: '{"parallel":7}', complete: 0 });
  }
  rmSync(file, { recursive: true });
  using writer = openDatabase(path);
  expect(writer.db.query("SELECT complete FROM persistent_run").get()).toEqual({
    complete: 0,
  });
  expect(Bun.TOML.parse(await Bun.file(file).text())).toMatchObject({
    parallel: 7,
  });
});

test("legacy work targets survive migration and subsequent opens byte for byte", () => {
  const key = fc
    .string({ unit: "binary" })
    .map((value) => "k" + value.replaceAll("\0", ""));
  return fc.assert(
    fc.property(
      fc.uniqueArray(key, { minLength: 1, maxLength: 12 }),
      (keys) => {
        const path = tempPath();
        const jobs = keys.map((key, i) => {
          const encoded = encodeURIComponent(key);
          const url = [
            "https://test/" + encoded + "?q=" + encoded,
            "https://test/fixed",
            "https://test/{}?q=" + encoded,
          ][i % 3]!;
          return { key, url };
        });
        {
          using db = new Database(path);
          db.exec(legacy);
          const add = db.query(
            "INSERT INTO work(key,url,method) VALUES (?,?,'GET')",
          );
          for (const job of jobs) add.run(job.key, job.url);
        }
        for (const attempt of [1, 2]) {
          using writer = openDatabase(path);
          const queue = workQueue(writer.db);
          for (const job of jobs)
            expect(queue.take(0)).toMatchObject({ ...job, attempt });
          expect(queue.take(0)).toBeNull();
        }
      },
    ),
    { numRuns: 15, examples: [[["a/b", "é", "{}"]]] },
  );
});
