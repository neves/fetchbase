import * as fc from "fast-check";
import { afterEach, test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/database.ts";
import { resumeSettings } from "../src/run-config.ts";
import { loadSettings } from "../src/config.ts";
import { argumentsFor } from "../src/arguments.ts";
import { importRun, savedRun } from "../src/persistent.ts";
import { workQueue } from "../src/queue.ts";
import { Database } from "bun:sqlite";
import { collect } from "../src/collect.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});
function temporarySettings(flags: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "fetch-run-"));
  dirs.push(dir);
  return loadSettings(argumentsFor(["-o", join(dir, "data"), ...flags]));
}

test("a partial import requires replay and resumes the saved request configuration after reopening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "persistent-"));
  const path = join(dir, "data.sqlite");
  try {
    const config = join(dir, "data.toml");
    await Bun.write(
      config,
      'url="https://before.test/{}"\nparallel=4\n[headers]\nAuthorization="Bearer ${TOKEN}"',
    );
    const args = argumentsFor(["--persist", "-o", join(dir, "data")]);
    const settings = await loadSettings(args, dir);
    async function* interrupted() {
      yield "a";
      throw Error("interrupted");
    }
    {
      using writer = openDatabase(path);
      expect(savedRun(writer.db)).toBeNull();
      await expect(
        importRun(writer.db, settings, [], interrupted()),
      ).rejects.toThrow("interrupted");
      expect(() => savedRun(writer.db)).toThrow("incomplete");
      expect(writer.db.query("select key from work").all()).toEqual([
        { key: "a" },
      ]);
    }
    const original = await Bun.file(config).text();
    await Bun.write(config, original.replace("parallel = 4", "parallel = 5"));
    {
      using writer = openDatabase(path);
      const edited = await loadSettings(args, dir);
      await expect(
        importRun(writer.db, edited, ["https://after.test/{}"], []),
      ).rejects.toThrow("Replay");
      await importRun(writer.db, edited, [], ["a", "b", "a"]);
    }
    using writer = openDatabase(path);
    const snapshot = savedRun(writer.db)!;
    expect(
      await resumeSettings(settings.output, snapshot.requestId),
    ).toMatchObject({
      parallel: 5,
      url: "https://before.test/{}",
      headers: { authorization: "Bearer ${TOKEN}" },
    });
    expect(snapshot.total).toBe(2);
    const queue = workQueue(writer.db);
    expect(queue.take(0)?.url).toBe("https://before.test/a");
    expect(queue.take(0)?.url).toBe("https://before.test/b");
    expect(queue.take(0)).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persistent imports never snapshot literal credentials or accept replacement after completion", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings([
    "--persist",
    "-H",
    "Authorization: Bearer secret",
  ]);
  await expect(importRun(db, settings, [], [])).rejects.toThrow("reference");
  expect(savedRun(db)).toBeNull();
  settings.headers.authorization = "Bearer ${MY_TOKEN}";
  await importRun(db, settings, ["https://example.test/{}", "a"], []);
  expect(
    (await resumeSettings(settings.output, savedRun(db)!.requestId)).url,
  ).toBe("https://example.test/{}");
  await expect(importRun(db, settings, [], [])).rejects.toThrow("resume");
});

test("an interrupted import cannot dispatch through an ordinary collection", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings(["--persist"]);
  async function* interrupted() {
    yield "https://example.test/a";
    throw Error("interrupted");
  }
  await expect(importRun(db, settings, [], interrupted())).rejects.toThrow(
    "interrupted",
  );
  await expect(
    collect(db, { ...settings, persist: false }, [], {
      send: async () => {
        throw Error("dispatched");
      },
    }),
  ).rejects.toThrow("incomplete");
});

test("starting another run with identical settings leaves the TOML in place", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings(["--persist"]);
  await importRun(db, settings, [], []);
  db.run("DELETE FROM persistent_run");
  await importRun(db, settings, [], []);
  expect(
    Array.from(new Bun.Glob(settings.output + ".toml.*.bak").scanSync()),
  ).toHaveLength(0);
});

test("a completed import dispatches saved work only, without reading stdin or later settings", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings([
    "--persist",
    "-X",
    "POST",
    "-d",
    "body={}",
  ]);
  await expect(
    importRun(
      db,
      { ...settings, url: "https://user:pass@example.test/" },
      [],
      [],
    ),
  ).rejects.toThrow("Invalid HTTP URL");
  await importRun(db, settings, ["https://example.test/{}", "a", "b"], []);
  const sent: string[] = [];
  function unread() {
    return {
      [Symbol.asyncIterator](): never {
        throw Error("read input");
      },
    };
  }
  const options = {
    send: async (request: import("../src/results.ts").Result["request"]) => {
      sent.push(request.method + " " + request.body);
      return {
        request,
        ip: null,
        error: null,
        timestamp: 0,
        duration: 0,
        response: {
          url: request.target.href,
          status: 200,
          headers: new Headers(),
          body: Buffer.alloc(0),
        },
      };
    },
  };
  await expect(
    collect(db, { ...settings, persist: false }, [], options),
  ).rejects.toThrow("resume");
  await collect(db, { ...settings, data: "edited" }, unread(), options);
  expect(sent).toEqual(["POST body=a", "POST body=b"]);
});

test("invalid inputs are logged once and excluded from dispatch", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings(["--persist"]);
  const errors: string[] = [];
  await importRun(
    db,
    settings,
    [],
    ["ftp://bad", "ftp://bad", "https://good.test/"],
    (key) => errors.push(key),
  );
  expect(errors).toEqual(["ftp://bad"]);
  expect(savedRun(db)?.total).toBe(2);
  expect(db.query("select key from work").all()).toEqual([
    { key: "https://good.test/" },
  ]);
});

test("resume reads pacing edits, rejects a changed request and requires TOML", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings([
    "--persist",
    "-p",
    "4",
    "-r",
    "2.5",
    "-D",
    "10",
    "-d",
    '{"key":"{}"}',
    "--header",
    "X-Key: ${TOKEN}",
  ]);
  await importRun(db, settings, ["https://example.test/{}", "a"], []);
  const path = settings.output + ".toml";
  const file = await Bun.file(path).text();
  expect(Bun.TOML.parse(file)).toMatchObject({
    parallel: 4,
    rps: 2.5,
    delay: 10,
    data: '{"key":"{}"}',
    headers: { "x-key": "${TOKEN}" },
  });
  const load = () => resumeSettings(settings.output, savedRun(db)!.requestId);
  await Bun.write(
    path,
    file
      .replace("parallel = 4", "parallel = 8")
      .replace("rps = 2.5", "rps = 3")
      .replace("delay = 10", "delay = 15"),
  );
  expect(await load()).toMatchObject({ parallel: 8, rps: 3, delay: 15 });
  await Bun.write(path, file.replace("example.test", "other.test"));
  await expect(load()).rejects.toThrow("Request settings changed");
  await Bun.file(path).delete();
  await expect(load()).rejects.toThrow("Missing collection configuration");
});

import { Progress } from "../src/progress.ts";
import { fileSource, countFile } from "../src/file-input.ts";

test("file runs resume by byte offset and deduplicate across batches with overwrite", async () => {
  const settings = await temporarySettings(["--persist", "-f", "-i", "unused"]);
  const path = (settings.input = settings.output + ".txt");
  const prefix = " ".repeat(65535) + "é\r\nb\n" + "\n".repeat(62);
  await Bun.write(path, prefix + "é\nc");
  const sent: string[] = [];
  const stop = new AbortController();
  const progress = new Progress();
  const send = async (
    request: import("../src/results.ts").Result["request"],
  ) => {
    sent.push(request.key);
    if (sent.length === 1) {
      for (let i = 0; i < 100 && progress.snapshot().total === null; i++)
        await Bun.sleep(5);
      expect(progress.snapshot()).toMatchObject({ total: 3, pending: 2 });
    }
    stop.abort();
    return {
      request,
      ip: null,
      error: null,
      timestamp: 0,
      duration: 0,
      response: {
        url: request.target.href,
        status: 200,
        headers: new Headers(),
        body: Buffer.alloc(0),
      },
    };
  };
  {
    using writer = openDatabase(settings.output + ".sqlite");
    await importRun(writer.db, settings, ["https://example.test/{}"], []);
    await collect(writer.db, settings, [], {
      progress,
      send,
      signal: stop.signal,
    });
    expect(progress.snapshot()).toMatchObject({
      total: 3,
      percentage: 100 / 3,
    });
    expect(sent).toEqual(["é"]);
  }
  using writer = openDatabase(settings.output + ".sqlite");
  await collect(writer.db, settings, [], { send, progress });
  expect(sent).toEqual(["é", "b", "c"]);
  expect(progress.snapshot()).toMatchObject({
    total: 3,
    completed: 3,
    percentage: 100,
  });
});

test("file registration validates paths and queues raw URLs, skips cached results and logs invalid lines", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings(["--persist"]);
  const path = (settings.input = settings.output + ".txt");
  await expect(importRun(db, settings, [], [])).rejects.toThrow(
    "Could not read",
  );
  expect(savedRun(db)).toBeNull();
  await Bun.write(path, "bad\nhttps://good.test/");
  const send = async (
    request: import("../src/results.ts").Result["request"],
  ) => ({
    request,
    ip: null,
    error: null,
    timestamp: 0,
    duration: 0,
    response: {
      url: request.target.href,
      status: 200,
      headers: new Headers(),
      body: Buffer.alloc(0),
    },
  });
  await collect(
    db,
    settings,
    [{ key: "https://good.test/", url: "https://good.test/" }],
    { send },
  );
  await importRun(db, settings, [], []);
  const errors: string[] = [];
  await collect(db, settings, [], { send, log: (e) => errors.push(e.key) });
  expect(errors).toEqual(["bad"]);
  expect(savedRun(db)).toMatchObject({ total: 2, skipped: 1 });
  await expect(
    loadSettings(argumentsFor(["-o", settings.output, "extra"])),
  ).rejects.toThrow("positional");
  db.run("UPDATE file_input SET offset=0");
  const source = fileSource(
    db,
    settings,
    workQueue(db, true),
    new Progress(),
    () => {},
  );
  await Bun.write(path, "");
  await expect(source.refill()).rejects.toThrow("changed");
});

test("a fixed URL without placeholders remains a single request", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings(["--persist", "-i", "unused"]);
  await importRun(db, settings, ["https://example.test/"], []);
  expect(savedRun(db)?.total).toBe(1);
  expect(workQueue(db).take(0)?.key).toBe("https://example.test/");
});

test("failed checkpoint commits roll back both work and deduplication keys", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings(["--persist"]);
  settings.input = settings.output + ".txt";
  await Bun.write(settings.input, "https://example.test/\n");
  await importRun(db, settings, [], []);
  db.exec(
    "CREATE TRIGGER fail BEFORE UPDATE ON file_input BEGIN SELECT RAISE(ABORT,'checkpoint failed'); END",
  );
  const source = fileSource(
    db,
    settings,
    workQueue(db, true),
    new Progress(),
    () => {},
  );
  await expect(source.refill()).rejects.toThrow("checkpoint failed");
  expect(db.query("select offset from file_input").get()).toEqual({
    offset: 0,
  });
  expect(db.query("select * from work").all()).toEqual([]);
  expect(db.query("select * from file_seen").all()).toEqual([]);
});

test("stdin commits full batches before EOF and reports the final partial batch", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings(["--persist"]);
  const counts: number[] = [];
  async function* values() {
    for (let i = 0; i < 1000; i++) yield String(i);
    expect(db.query("select count(*) as n from work").get()).toEqual({
      n: 1000,
    });
    yield "0";
  }
  await importRun(
    db,
    settings,
    ["https://example.test/{}"],
    values(),
    undefined,
    (n) => counts.push(n),
  );
  expect(counts.slice(-2)).toEqual([1000, 1001]);
  expect(savedRun(db)?.total).toBe(1000);
});

test("counting can stop early and a failed count leaves byte progress available", async () => {
  using db = new Database(":memory:");
  const settings = await temporarySettings(["--persist"]);
  const path = (settings.input = settings.output + ".txt");
  await Bun.write(path, "a\n".repeat(4100));
  await importRun(db, settings, ["https://example.test/{}"], []);
  const progress = new Progress();
  fileSource(db, settings, workQueue(db, true), progress, () => {});
  const counter = countFile(db, path, progress)!;
  await counter[Symbol.asyncDispose]();
  expect(progress.snapshot().total).toBeNull();
  db.exec("ATTACH '' AS counting");
  const failed = countFile(db, path, progress)!;
  await failed[Symbol.asyncDispose]();
  expect(progress.snapshot().total).toBeNull();
  db.exec("DETACH counting");
  const retry = countFile(db, path, progress)!;
  for (let i = 0; i < 200 && progress.fileTotal === null; i++)
    await Bun.sleep(5);
  await retry[Symbol.asyncDispose]();
  expect(progress.snapshot().total).toBe(1);
});

test("a worker reloads monitoring options from the collection TOML", async () => {
  const settings = await temporarySettings([
    "--persist",
    "--monitor-url",
    "https://example.org/status",
    "--monitor-method",
    "PUT",
    "--monitor-interval",
    "2",
  ]);
  using writer = openDatabase(settings.output + ".sqlite");
  await importRun(writer.db, settings, ["https://example.org"], []);
  expect(
    (await resumeSettings(settings.output, savedRun(writer.db)!.requestId))
      .monitor,
  ).toEqual(settings.monitor);
});

test("file imports collect each distinct trimmed key once across checkpoints", () => {
  const key = fc.constantFrom(
    "",
    " ",
    "a",
    " é ",
    "a/b",
    "x?y",
    "💾",
    "{}",
    "$&",
  );
  return fc.assert(
    fc.property(
      fc.array(key, { minLength: 65, maxLength: 150 }),
      fc.constantFrom("\n", "\r\n"),
      fc.integer({ min: 1, max: 4 }),
      async (lines, separator, parallel) => {
        using db = new Database(":memory:");
        const settings = await temporarySettings([
          "--persist",
          "-p",
          String(parallel),
        ]);
        settings.input = settings.output + ".txt";
        const contents = lines.join(separator);
        await Bun.write(settings.input, contents);
        await importRun(db, settings, ["https://example.test/{}"], []);
        const expected = new Set(lines.map((s) => s.trim()).filter(Boolean));
        const sent: string[] = [];
        const progress = new Progress();
        await collect(db, settings, [], {
          progress,
          send: async (request) => {
            sent.push(request.key);
            expect(decodeURIComponent(request.target.pathname.slice(1))).toBe(
              request.key,
            );
            return {
              request,
              ip: null,
              timestamp: 0,
              duration: 1,
              error: null,
              response: {
                url: request.target.href,
                status: 200,
                body: Buffer.alloc(0),
                headers: new Headers(),
              },
            };
          },
        });
        expect(sent.sort()).toEqual([...expected].sort());
        expect(progress.snapshot()).toMatchObject({
          total: expected.size,
          completed: expected.size,
          pending: 0,
        });
        expect(db.query("SELECT offset FROM file_input").get()).toEqual({
          offset: Buffer.byteLength(contents),
        });
      },
    ),
    { numRuns: 15 },
  );
});
