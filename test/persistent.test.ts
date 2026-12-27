import { test, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/database.ts";
import { loadSettings } from "../src/config.ts";
import { argumentsFor } from "../src/arguments.ts";
import { importRun, savedRun } from "../src/persistent.ts";
import { workQueue } from "../src/queue.ts";
import { Database } from "bun:sqlite";
import { collect } from "../src/collect.ts";

test("a partial import requires replay and resumes the saved request configuration after reopening", async () => {
  const dir = mkdtempSync(join(tmpdir(), "persistent-"));
  const path = join(dir, "data.sqlite");
  try {
    const config = join(dir, "fetchbase.toml");
    await Bun.write(
      config,
      'url="https://before.test/{}"\nparallel=4\n[headers]\nAuthorization="Bearer ${TOKEN}"',
    );
    const args = argumentsFor(["--persist", "-o", "data"]);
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
    await Bun.write(config, 'url="https://after.test/{}"\nparallel=5');
    {
      using writer = openDatabase(path);
      const edited = await loadSettings(args, dir);
      await importRun(writer.db, edited, [], ["a", "b", "a"]);
    }
    using writer = openDatabase(path);
    const snapshot = savedRun(writer.db)!;
    expect(snapshot.settings).toMatchObject({
      parallel: 4,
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
  const settings = await loadSettings(
    argumentsFor(["--persist", "-H", "Authorization: Bearer secret"]),
  );
  await expect(importRun(db, settings, [], [])).rejects.toThrow("reference");
  expect(savedRun(db)).toBeNull();
  settings.headers.authorization = "Bearer ${MY_TOKEN}";
  await importRun(db, settings, ["https://example.test/{}", "a"], []);
  expect(savedRun(db)?.settings.url).toBe("https://example.test/{}");
  await expect(importRun(db, settings, [], [])).rejects.toThrow("resume");
});

test("an interrupted import cannot dispatch through an ordinary collection", async () => {
  using db = new Database(":memory:");
  const settings = await loadSettings(argumentsFor(["--persist"]));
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

test("a completed import dispatches saved work only, without reading stdin or later settings", async () => {
  using db = new Database(":memory:");
  const settings = await loadSettings(
    argumentsFor(["--persist", "-X", "POST", "-d", "body={}"]),
  );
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
  const settings = await loadSettings(argumentsFor(["--persist"]));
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
