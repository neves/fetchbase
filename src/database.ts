import { Database, SQLiteError } from "bun:sqlite";
import { ensureSchema } from "./schema.ts";

export class DatabaseBusy extends Error {}

export function lockDatabase(path: string, waitForShutdown = false) {
  // A separate SQLite transaction owns the OS lock for the entire run.
  // Committing a results batch must never release it or block status readers.
  const lock = new Database(path + "-lock");

  try {
    if (waitForShutdown) lock.run("PRAGMA busy_timeout=45000");
    lock.run("BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close(true);
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY")
      throw new DatabaseBusy("Database already in use");
    throw error;
  }
}
export function openDatabase(path: string, waitForShutdown = false) {
  const lock = lockDatabase(path, waitForShutdown);
  let database: Database | undefined;
  try {
    const db = (database = new Database(path, { create: true, strict: true }));
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA foreign_keys=ON;
      PRAGMA synchronous=NORMAL;
      PRAGMA cache_size=-65536;
      PRAGMA mmap_size=268435456;
    `);
    ensureSchema(db);
    // Let SQLite spill migration sorts and the VACUUM copy to disk.
    db.run("PRAGMA temp_store=MEMORY");
    return {
      db,
      [Symbol.dispose]() {
        db.close(true);
        lock.close(true);
      },
    };
  } catch (error) {
    database?.close(true);
    lock.close(true);
    throw error;
  }
}
