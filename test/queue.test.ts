import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { workQueue } from "../src/queue.ts";
import { inputsFor } from "../src/inputs.ts";
import { renderRequest } from "../src/requests.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function item(key: string, method = "GET") {
  return { key, url: "https://example.test/" + key, method };
}
function result(key: string, status: number) {
  return {
    request: renderRequest(item(key), {
      method: "GET",
      headers: {},
      data: undefined,
    }),
    timestamp: 1,
    duration: 10,
    ip: null,
    error: null,
    response: {
      status,
      url: item(key).url,
      body: Buffer.from(""),
      headers: new Headers(),
    },
  };
}
test("one attempt per key, including when overwriting an existing definitive result", () => {
  using db = new Database(":memory:");
  const queue = workQueue(db);
  expect(queue.add(item("a"), false)).toBe(true);
  expect(queue.add(item("a"), true)).toBe(false);
  expect(queue.take(0)).toMatchObject({ ...item("a"), attempt: 1 });
  queue.finish(result("a", 404), "done");
  expect(queue.add(item("a"), true)).toBe(false);
  expect(queue.take(1)).toBeNull();
  const next = workQueue(db);
  expect(next.add(item("a"), false)).toBe(false);
  const overwrite = workQueue(db);
  expect(overwrite.add(item("a"), true)).toBe(true);
  expect(overwrite.take(10)?.key).toBe("a");
});
test("stores fixed and templated URLs once and restores exact targets on restart", async () => {
  using db = new Database(":memory:");
  const prefix = "https://t.test/" + "x".repeat(4096);
  const q = workQueue(db);
  const keys = Array.from({ length: 100 }, (_, i) => "x /?" + i);
  for (const url of [prefix, prefix + "/{}?k={}"]) {
    const values = url === prefix ? keys : keys.map((k) => "é" + k);
    for await (const input of inputsFor(
      { headers: { "x-key": "{}" }, url },
      [],
      values,
    )) {
      q.add({ ...input, method: "GET" }, false);
    }
  }
  const { bytes } = db
    .query<{ bytes: number }, []>(
      "SELECT page_count*page_size AS bytes FROM pragma_page_count,pragma_page_size",
    )
    .get()!;
  expect(bytes).toBeLessThan(256 * 1024);
  const next = workQueue(db);
  for (let i = 0; i < 100; i++) expect(next.take(0)?.url).toBe(prefix);
  expect(next.take(0)?.url).toBe(
    prefix + "/%C3%A9x%20%2F%3F0?k=%C3%A9x%20%2F%3F0",
  );
});

test("due retries and fresh inputs alternate without blocking new work", () => {
  using db = new Database(":memory:");
  const q = workQueue(db);
  for (const key of ["a", "b"]) {
    q.add(item(key), false);
    expect(q.take(0)?.key).toBe(key);
    q.finish(result(key, 503), 60000);
  }
  expect(q.nextRetry()).toBe(60000);
  expect(q.take(59999)).toBeNull();
  q.add(item("c"), false);
  q.add(item("d"), false);
  expect(q.take(60000)).toMatchObject({ key: "a", attempt: 2 });
  expect(q.take(60000)?.key).toBe("c");
  expect(q.take(60000)?.key).toBe("b");
  expect(q.take(60000)?.key).toBe("d");
  expect(q.nextRetry()).toBeNull();
});
test("restart preserves deadlines, retries safe requests and isolates uncertain submissions", () => {
  const folder = mkdtempSync(join(tmpdir(), "queue-"));
  const path = join(folder, "queue.sqlite");
  try {
    {
      using db = new Database(path);
      const q = workQueue(db);
      q.add(item("retry"), false);
      q.take(0);
      q.finish(result("retry", 500), 1000);
      for (const entry of [item("a"), item("b", "POST"), item("c", "PATCH")]) {
        q.add(entry, false);
        q.take(10);
      }
      q.finish(result("c", 500), "uncertain");
    }
    using db = new Database(path);
    const recovered = workQueue(db);
    expect(recovered.add(item("retry"), false)).toBe(false);
    expect(recovered.take(100)).toMatchObject({ key: "a", attempt: 2 });
    expect(recovered.take(200)).toBeNull();
    expect(recovered.take(1000)).toMatchObject({ key: "retry", attempt: 2 });
    expect(recovered.take(2000)).toBeNull();
    expect(recovered.uncertain()).toBe(2);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});
