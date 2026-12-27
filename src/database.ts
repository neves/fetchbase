import { Database, SQLiteError } from "bun:sqlite";

export class DatabaseBusy extends Error {}

export function openDatabase(path: string) {
  // A separate SQLite transaction owns the OS lock for the entire run.
  // Committing a results batch must never release it or block status readers.
  const lock = new Database(path + "-lock");
  let database: Database | undefined;
  try {
    lock.run("BEGIN EXCLUSIVE");
    const db = (database = new Database(path, { create: true, strict: true }));
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA synchronous=NORMAL;
      PRAGMA temp_store=MEMORY;
      PRAGMA cache_size=-65536;
      PRAGMA mmap_size=268435456;
    `);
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
    if (error instanceof SQLiteError && error.code === "SQLITE_BUSY")
      throw new DatabaseBusy("Database already in use");
    throw error;
  }
}
