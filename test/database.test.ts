import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openDatabase, DatabaseBusy } from "../src/database.ts";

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
