import { checkMode } from "./persistent.ts";
import { download, upload, type Compression } from "./parts.ts";
import { Database } from "bun:sqlite";
import { linkSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  capture,
  detach,
  inspect,
  install,
  replay,
  type Schema,
} from "./outbox.ts";

export interface Store {
  file(key: string): Blob;
  write(key: string, value: Blob | string): Promise<number>;
}

export interface Manifest {
  savedAt?: number;
  times?: (number | null)[];
  attachment?: string;
  format: 1;
  schema: Schema;
  parts: string[];
}

function attached<T>(db: Database, path: string, run: () => T) {
  db.run("ATTACH DATABASE ? AS bsb", [path]);
  try {
    return db.transaction(run)();
  } finally {
    db.run("DETACH DATABASE bsb");
  }
}

export function createBackup(
  db: Database,
  store: Store,
  prefix: string,
  {
    compression = "none",
    resume = false,
    attachment,
    standalone,
  }: {
    compression?: Compression;
    resume?: boolean;
    attachment?: string;
    standalone?: { destination: string; snapshotMs: number };
  } = {},
) {
  if (db.inTransaction) throw new Error("Activate outside a transaction");
  const cookie = () =>
    Number(db.query("PRAGMA main.schema_version").values()[0]![0]);
  const persistent = standalone !== undefined;
  const identity = standalone?.destination ?? prefix;
  const recursive = Number(
    db.query("PRAGMA recursive_triggers").values()[0]![0],
  );
  type Point = { id: string; at: number | null };
  const { schema, encoded, installed, history } = db
    .transaction(() => {
      checkMode(db, persistent);
      const schema = inspect(db);
      const encoded = JSON.stringify(schema);
      db.run(
        "CREATE TABLE IF NOT EXISTS main.__bsb_state(prefix TEXT, schema TEXT, parts TEXT, cookie INTEGER)",
      );
      const saved = db
        .query<
          { prefix: string; schema: string; parts: string; cookie: number },
          []
        >("SELECT * FROM main.__bsb_state")
        .get();
      const intact =
        saved && saved.schema === encoded && Number(saved.cookie) === cookie();
      if (saved && !intact) {
        const old: Schema = JSON.parse(saved.schema);
        if (persistent) detach(db, old.tables, true);
        old.tables.forEach((_, i) =>
          db.run(`DROP TABLE IF EXISTS main.__bsb_q${i}`),
        );
      }
      if (!persistent || !intact) install(db, schema.tables, persistent);
      const installed = cookie();
      let history: Point[] = [];
      if ((resume || persistent) && intact && saved.prefix === identity) {
        history = JSON.parse(saved.parts).map((part: Point | string) =>
          typeof part === "string" ? { id: part, at: null } : part,
        );
      } else {
        db.run("DELETE FROM main.__bsb_state");
        db.run("INSERT INTO main.__bsb_state VALUES(?,?,'[]',?)", [
          identity,
          encoded,
          installed,
        ]);
      }
      return { schema, encoded, installed, history };
    })
    .immediate();
  let parts = history;
  db.run("PRAGMA recursive_triggers=ON");
  let active = true;
  let busy = false;
  function ready() {
    if (!active || busy || db.inTransaction)
      throw new Error("Backup closed, busy or inside a transaction");
  }
  function checkSchema() {
    if (cookie() !== installed || JSON.stringify(inspect(db)) !== encoded)
      throw Error("Schema changed. Reopen backup to start a snapshot");
  }
  async function flush({ snapshot = false } = {}) {
    ready();
    const full =
      snapshot ||
      !parts.length ||
      (standalone && Date.now() - parts[0]!.at! >= standalone.snapshotMs);
    checkSchema();
    if (
      !full &&
      !schema.tables.some((_, i) =>
        db.query(`SELECT 1 FROM main.__bsb_q${i} LIMIT 1`).get(),
      )
    )
      return false;
    const dir = mkdtempSync(join(tmpdir(), "bsb-"));
    busy = true;
    try {
      const path = join(dir, "part.sqlite");
      // ATTACH inherits the source connection’s open flags, including no CREATE.
      writeFileSync(path, "", { flag: "wx", mode: 0o600 });
      const savedAt = Date.now();
      const marks = attached(db, path, () => {
        // Pin the schema and captured rows in the same read transaction.
        if (persistent) checkSchema();
        return capture(db, schema.tables, !!full);
      });
      const hash = await upload(store, prefix, path, compression);
      const point = { id: hash, at: savedAt };
      const next = full ? [point] : [...parts, point];
      const manifest: Manifest = {
        savedAt,
        format: 1,
        schema,
        parts: next.map((p) => p.id),
        times: next.map((p) => p.at),
        attachment,
      };
      await store.write(prefix + "/manifest.json", JSON.stringify(manifest));
      // Concurrent writes during either upload have higher sequence numbers.
      // A failure before acknowledgement leaves the entire batch retryable.
      readyToCommit(db);
      db.transaction(() => {
        marks.forEach((mark, i) =>
          db.run(`DELETE FROM main.__bsb_q${i} WHERE seq<=?`, [mark]),
        );
        db.run("UPDATE main.__bsb_state SET parts=?", [JSON.stringify(next)]);
      })();
      parts = next;
      return true;
    } finally {
      busy = false;
      rmSync(dir, { recursive: true, force: true });
    }
  }
  function close() {
    ready();
    if (!persistent) db.transaction(() => detach(db, schema.tables))();
    db.run("PRAGMA recursive_triggers=" + recursive);
    active = false;
  }
  return { flush, close, [Symbol.dispose]: close };
}

function readyToCommit(db: Database) {
  if (db.inTransaction)
    throw new Error("Cannot acknowledge inside a transaction");
}

export async function restore(
  store: Store,
  prefix: string,
  destination: string,
  selected?: Manifest,
) {
  const { format, schema, parts, attachment }: Manifest =
    selected ?? (await store.file(prefix + "/manifest.json").json());
  if (format !== 1 || !parts.length) throw new Error("Invalid backup manifest");
  const dir = mkdtempSync(join(dirname(destination), ".bsb-"));
  const path = join(dir, "restored.sqlite");
  try {
    const db = new Database(path, { create: true });
    try {
      db.run("PRAGMA foreign_keys=OFF");
      const count = schema.tables.length;
      for (const sql of schema.definitions.slice(0, count)) db.run(sql);
      for (const hash of parts) {
        const part = join(dir, "part.sqlite");
        await download(store, prefix, hash, part);
        attached(db, part, () => replay(db, schema.tables));
      }
      for (const sql of schema.definitions.slice(count)) db.run(sql);
      db.run("PRAGMA user_version=" + schema.version);
      db.run("PRAGMA application_id=" + schema.application);
      if (
        db.query("PRAGMA integrity_check").values()[0]![0] !== "ok" ||
        db.query("PRAGMA foreign_key_check").get()
      )
        throw new Error("Invalid restored database");
    } finally {
      db.close(true);
    }
    // Atomic publication without replacing an existing database.
    linkSync(path, destination);
    return attachment;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export { withRetention, prune, manifestAt } from "./history.ts";
