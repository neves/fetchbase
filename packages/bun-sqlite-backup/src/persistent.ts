import type { Database } from "bun:sqlite";
import { detach, type Schema } from "./outbox.ts";

const marker =
  "CREATE TABLE __bsb_standalone(version INTEGER CHECK(version=1))";

function owned(db: Database) {
  return db
    .query(
      "SELECT 1 FROM sqlite_schema WHERE name='__bsb_standalone' AND sql=?",
    )
    .get(marker);
}

export function checkMode(db: Database, persistent: boolean) {
  if (owned(db)) {
    if (!persistent) throw Error("Standalone backup already installed");
  } else if (persistent) {
    if (
      db
        .query("SELECT 1 FROM sqlite_schema WHERE lower(name) GLOB '__bsb_*'")
        .get()
    )
      throw Error("Reserved __bsb_ objects already exist");
    db.run(marker);
  }
}

export function uninstall(db: Database) {
  db.transaction(() => {
    if (!owned(db)) throw Error("Standalone backup is not installed");
    const { schema } = db
      .query<{ schema: string }, []>("SELECT schema FROM __bsb_state")
      .get()!;
    const { tables }: Schema = JSON.parse(schema);
    detach(db, tables, true);
    tables.forEach((_, i) => db.run(`DROP TABLE IF EXISTS main.__bsb_q${i}`));
    db.exec("DROP TABLE main.__bsb_state; DROP TABLE main.__bsb_standalone");
  }).immediate();
}
