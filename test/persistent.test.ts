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
