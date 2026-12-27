import { afterEach, test, expect, jest } from "bun:test";
import { Database } from "bun:sqlite";
import { batchWriter } from "../src/batch.ts";

afterEach(() => {
  jest.useRealTimers();
});
test("commits on 100 items, one second or graceful shutdown", async () => {
  jest.useFakeTimers();
  using db = new Database(":memory:");
  db.run("CREATE TABLE queue (n INTEGER)");
  const insert = db.query("INSERT INTO queue VALUES (?)");
  const count = () => db.query("SELECT count(*) AS n FROM queue").get();
  {
    await using writer = batchWriter<number>(
      db,
      (n) => insert.run(n),
      () => {},
    );
    for (let i = 1; i < 100; i++) await writer.push(i);
    expect(count()).toEqual({ n: 0 });
    await writer.push(100);
    expect(count()).toEqual({ n: 100 });
    await writer.push(101);
    jest.advanceTimersByTime(999);
    expect(count()).toEqual({ n: 100 });
    jest.advanceTimersByTime(1);
    expect(count()).toEqual({ n: 101 });
    await writer.push(102);
  }
  expect(count()).toEqual({ n: 102 });
});
test("keeps a failed transaction and applies backpressure until retry", async () => {
  jest.useFakeTimers();
  using db = new Database(":memory:");
  db.run("CREATE TABLE records (n INTEGER)");
  let failed = false;
  const failures: unknown[] = [];
  await using writer = batchWriter<number>(
    db,
    (n) => {
      db.run("INSERT INTO records VALUES (?)", [n]);
      if (n === 2 && !failed) {
        failed = true;
        throw Error("disk full");
      }
    },
    (e) => failures.push(e),
  );
  await writer.push(1);
  await writer.push(2);
  jest.advanceTimersByTime(1000);
  expect(failures).toHaveLength(1);
  expect(db.query("SELECT * FROM records").all()).toEqual([]);
  const more = writer.push(3);
  jest.advanceTimersByTime(60000);
  await more;
  await writer.flush();
  expect(db.query("SELECT * FROM records").all()).toEqual([
    { n: 1 },
    { n: 2 },
    { n: 3 },
  ]);
});
