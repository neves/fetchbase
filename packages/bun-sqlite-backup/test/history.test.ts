import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createS3Server } from "bun-s3-test-server";
import {
  createBackup,
  prune,
  withRetention,
  manifestAt,
} from "../src/index.ts";

const current = "p/manifest.json";
function archive(objects: Map<string, Blob>, savedAt: number, parts: string[]) {
  const text = JSON.stringify({ format: 1, savedAt, parts });
  const key =
    "p/history/" +
    new Bun.CryptoHasher("sha256").update(text).digest("hex") +
    ".json";
  objects.set(key, new Blob([text]));
  return key;
}

test("full snapshots archive complete chains, including legacy snapshots", async () => {
  using s = createS3Server();
  const errors: unknown[] = [];
  const store = withRetention(s.client, "p", 86400000, (e) => errors.push(e));
  using db = new Database(":memory:");
  db.run("CREATE TABLE t(data BLOB)");
  db.run("INSERT INTO t VALUES(zeroblob(3000000))");
  using writer = createBackup(db, store, "p", { compression: "zstd" });
  await writer.flush();
  db.run("INSERT INTO t VALUES(zeroblob(1000000))");
  await writer.flush();
  const previous = await store.file(current).json();
  expect(previous.parts).toHaveLength(2);
  for (const [key, file] of s.objects) {
    if (key === current) continue;
    expect(key.endsWith(".sqlite.zst")).toBe(true);
    expect(file.size).toBeLessThan(10000);
  }
  delete previous.savedAt;
  s.objects.set(current, new Blob([JSON.stringify(previous)]));
  await writer.flush({ snapshot: true });
  expect(errors).toEqual([]);
  const key = [...s.objects.keys()].find((k) => k.startsWith("p/history/"))!;
  expect(await store.file(key).json()).toMatchObject(previous);
  expect((await store.file(current).json()).parts).toHaveLength(1);
});

test("retention scans every page and protects current and shared parts at the cutoff", async () => {
  using s = createS3Server("bucket", 1);
  const old = "a".repeat(64),
    live = "b".repeat(64),
    shared = "c".repeat(64) + ".zst";
  const { objects, client } = s;
  objects.set(
    current,
    new Blob([JSON.stringify({ format: 1, savedAt: 1, parts: [live] })]),
  );
  const expired = archive(objects, 1, [old, shared, live, old]);
  const retained = archive(objects, 2, [shared]);
  for (const key of [
    "p/" + old + ".sqlite",
    "p/" + live + ".sqlite",
    "p/" + "c".repeat(64) + ".sqlite.zst",
    "p/history/other.json",
    "other/" + old + ".sqlite",
  ])
    objects.set(key, new Blob(["untouched"]));
  const before = new Set(objects.keys());
  await prune(client, "p", 2);
  before.delete(expired);
  before.delete("p/" + old + ".sqlite");
  expect(new Set(objects.keys())).toEqual(before);
  expect(objects.has(retained)).toBe(true);
  expect(s.requests.filter((r) => r.method === "DELETE")).toHaveLength(2);
});

test("invalid history and incomplete listings prevent all cleanup", async () => {
  using s = createS3Server();
  const { client, objects } = s;
  expect(() => withRetention(client, "p", 0, () => {})).toThrow("period");
  for (const value of [
    {},
    { format: 1 },
    { format: 1, parts: [] },
    { format: 1, parts: ["a"] },
    { format: 1, parts: ["../other"], savedAt: 1 },
  ]) {
    objects.set(current, new Blob([JSON.stringify(value)]));
    await expect(prune(client, "p", 5)).rejects.toThrow("Invalid");
  }
  objects.set(
    current,
    new Blob([
      JSON.stringify({ format: 1, savedAt: 1, parts: ["a".repeat(64)] }),
    ]),
  );
  archive(objects, 2, ["b".repeat(64)]);
  objects.set("p/history/" + "f".repeat(64) + ".json", new Blob(["damaged"]));
  await expect(prune(client, "p", 5)).rejects.toThrow("checksum");
  const list = client.list;
  client.list = async () => ({ isTruncated: true });
  await expect(prune(client, "p", 5)).rejects.toThrow("Incomplete");
  client.list = list;
  expect(s.requests.some((r) => r.method === "DELETE")).toBe(false);
});

test("legacy chains with no per-part times are selected as a whole", async () => {
  using s = createS3Server();
  archive(s.objects, 5, ["a", "b"]);
  s.objects.set(
    current,
    new Blob([JSON.stringify({ parts: ["c"], times: [null] })]),
  );
  expect((await manifestAt(s.client, "p", 10)).parts).toEqual(["a", "b"]);
});

test("rotation retries interrupted cleanup after publishing, preserving the current chain", async () => {
  using s = createS3Server();
  const errors: unknown[] = [];
  const store = withRetention(s.client, "p", 86400000, (e) => errors.push(e));
  const key = "p/" + "a".repeat(64) + ".sqlite";
  s.objects.set(key, new Blob(["expired"]));
  s.objects.set(
    current,
    new Blob([
      JSON.stringify({ format: 1, savedAt: 1, parts: ["a".repeat(64)] }),
    ]),
  );
  const remove = s.client.delete;
  s.client.delete = async () => {
    throw Error("denied");
  };
  using db = new Database(":memory:");
  db.run("CREATE TABLE t(v)");
  using backup = createBackup(db, store, "p");
  expect(await backup.flush()).toBe(true);
  expect(errors).toHaveLength(1);
  expect(s.objects.has(key)).toBe(true);
  const latest = await store.file(current).json();
  s.client.delete = remove;
  db.run("INSERT INTO t VALUES(1)");
  await backup.flush({ snapshot: true });
  expect(errors).toHaveLength(1);
  expect(s.objects.has(key)).toBe(false);
  expect(s.objects.has("p/" + latest.parts[0] + ".sqlite")).toBe(true);
});
