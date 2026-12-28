import type { Database } from "bun:sqlite";

export interface Table {
  name: string;
  keys: string[];
  columns: string[];
}
export interface Schema {
  tables: Table[];
  definitions: string[];
  version: number;
  application: number;
}

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const list = (columns: string[]) => columns.map(quote).join(",");
const slots = (columns: string[]) => columns.map((_, i) => "k" + i).join(",");

export function inspect(db: Database): Schema {
  const tables = db
    .query<{ name: string; wr: number; type: string }, []>(
      `SELECT name,wr,type FROM pragma_table_list
     WHERE schema='main' AND type!='view' AND name NOT GLOB 'sqlite_*'
       AND name NOT GLOB '__bsb_*' ORDER BY name`,
    )
    .all()
    .map(({ name, wr, type }) => {
      const info = db
        .query<{ name: string; pk: number; hidden: number }, [string]>(
          "SELECT name,pk,hidden FROM pragma_table_xinfo(?, 'main')",
        )
        .all(name);
      const columns = info.map((c) => c.name);
      if (
        type !== "table" ||
        info.some((c) => c.hidden || c.name.toLowerCase() === "rowid")
      )
        throw new Error("Unsupported table: " + name);
      const keys = wr ? info.filter((c) => c.pk).map((c) => c.name) : ["rowid"];
      if (!wr) columns.unshift("rowid");
      return { name, keys, columns };
    });
  const definitions = db
    .query<{ sql: string }, []>(
      `SELECT sql FROM main.sqlite_schema WHERE sql IS NOT NULL
      AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '__bsb_*'
      ORDER BY type!='table',rowid`,
    )
    .all()
    .map((row) => row.sql);
  return {
    tables,
    definitions,
    version: Number(db.query("PRAGMA main.user_version").values()[0]![0]),
    application: Number(db.query("PRAGMA main.application_id").values()[0]![0]),
  };
}

// REPLACE can delete a conflicting row without invoking DELETE triggers on
// other connections. Remember its key before SQLite resolves the conflict.
function conflicts(db: Database, { name, keys }: Table, queue: string) {
  const unique = db
    .query<{ name: string }, [string]>(
      `SELECT name FROM pragma_index_list(?, 'main') WHERE "unique"=1`,
    )
    .all(name);
  return unique
    .map((index) => {
      const terms = db
        .query<{ name: string | null; coll: string }, [string]>(
          "SELECT name,coll FROM pragma_index_xinfo(?, 'main') WHERE key=1",
        )
        .all(index.name)
        .map((column) => {
          if (column.name === null)
            throw Error("Unsupported unique expression index: " + index.name);
          const c = quote(column.name);
          return `existing.${c} = NEW.${c} COLLATE ${quote(column.coll)}`;
        });
      return `INSERT INTO ${queue} SELECT NULL,${list(keys)} FROM ${quote(name)} AS existing WHERE ${terms.join(" AND ")};`;
    })
    .join("");
}

export function install(db: Database, tables: Table[], persistent: boolean) {
  tables.forEach(({ name, keys }, i) => {
    const queue = "__bsb_q" + i;
    db.run(
      `CREATE TABLE IF NOT EXISTS main.${queue}(seq INTEGER PRIMARY KEY,${slots(keys)})`,
    );
    function record(side: string) {
      return `INSERT INTO ${queue} VALUES(NULL,${keys.map((k) => side + "." + quote(k)).join(",")});`;
    }
    if (persistent) {
      const before = conflicts(db, tables[i]!, queue);
      if (before)
        for (const event of ["INSERT", "UPDATE"])
          db.run(
            `CREATE TRIGGER ${queue}_before_${event} BEFORE ${event} ON main.${quote(name)} BEGIN ${before} END`,
          );
    }
    for (const [event, body] of [
      ["INSERT", record("NEW")],
      ["DELETE", record("OLD")],
      ["UPDATE", record("OLD") + record("NEW")],
    ]) {
      db.run(
        `CREATE ${persistent ? "" : "TEMP "}TRIGGER ${queue}_${event} AFTER ${event} ON main.${quote(name)} BEGIN ${body} END`,
      );
    }
  });
}

export function detach(db: Database, tables: Table[], persistent = false) {
  tables.forEach((_, i) => {
    for (const event of [
      "INSERT",
      "DELETE",
      "UPDATE",
      "before_INSERT",
      "before_UPDATE",
    ])
      db.run(
        `DROP TRIGGER IF EXISTS ${persistent ? "main" : "temp"}.__bsb_q${i}_${event}`,
      );
  });
}

// Keep values inside SQLite, including signed 64-bit integers and binary keys.
// The read transaction fixes the same boundary for every queue and source table.
export function capture(db: Database, tables: Table[], full: boolean) {
  const marks = tables.map(({ name, keys, columns }, i) => {
    const queue = "__bsb_q" + i;
    const mark = db
      .query<{ n: string }, []>(
        `SELECT CAST(coalesce(max(seq),0) AS TEXT) n FROM main.${queue}`,
      )
      .get()!.n;
    const keySlots = slots(keys);
    db.run(`CREATE TABLE bsb.keys${i}(${keySlots})`);
    if (!full)
      db.run(
        `INSERT INTO bsb.keys${i} SELECT DISTINCT ${keySlots} FROM main.${queue}`,
      );
    db.run(`CREATE TABLE bsb.rows${i}(${slots(columns)})`);
    const filter = full
      ? ""
      : `WHERE (${list(keys)}) IN (SELECT * FROM bsb.keys${i})`;
    db.run(
      `INSERT INTO bsb.rows${i} SELECT ${list(columns)} FROM main.${quote(name)} ${filter}`,
    );
    return mark;
  });
  if (
    db
      .query("SELECT 1 FROM main.sqlite_schema WHERE name='sqlite_sequence'")
      .get()
  )
    db.run("CREATE TABLE bsb.sequences AS SELECT * FROM main.sqlite_sequence");
  return marks;
}

export function replay(db: Database, tables: Table[]) {
  tables.forEach(({ name, keys, columns }, i) => {
    db.run(
      `DELETE FROM main.${quote(name)} WHERE (${list(keys)}) IN (SELECT * FROM bsb.keys${i})`,
    );
    db.run(
      `INSERT INTO main.${quote(name)}(${list(columns)}) SELECT * FROM bsb.rows${i}`,
    );
  });
  if (
    db
      .query("SELECT 1 FROM main.sqlite_schema WHERE name='sqlite_sequence'")
      .get()
  )
    db.exec(
      "DELETE FROM main.sqlite_sequence; INSERT INTO main.sqlite_sequence SELECT * FROM bsb.sequences",
    );
}
