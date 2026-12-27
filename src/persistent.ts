import type { Database } from "bun:sqlite";
import type { Settings } from "./config.ts";
import { inputsFor } from "./inputs.ts";
import { sensitive } from "./requests.ts";
import { workQueue } from "./queue.ts";

type Snapshot = {
  settings: string;
  complete: number;
  total: number;
  skipped: number;
};

function snapshot(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS persistent_run(
   id INTEGER PRIMARY KEY CHECK(id=1),settings TEXT NOT NULL,
   complete INTEGER NOT NULL DEFAULT 0,total INTEGER NOT NULL DEFAULT 0,
   skipped INTEGER NOT NULL DEFAULT 0)`);
  return db.query<Snapshot, []>("SELECT * FROM persistent_run").get();
}

export function savedRun(db: Database) {
  const row = snapshot(db);
  if (!row) return null;
  if (!row.complete)
    throw Error("Import incomplete. Replay the original list with --persist");
  return {
    settings: JSON.parse(row.settings) as Settings,
    total: row.total,
    skipped: row.skipped,
  };
}

export async function importRun(
  db: Database,
  settings: Settings,
  args: string[],
  stdin: AsyncIterable<string> | Iterable<string>,
  invalid?: (key: string) => void,
) {
  const row = snapshot(db);
  if (row?.complete) throw Error("Run already imported. Use resume");
  if (row) settings = JSON.parse(row.settings);
  else {
    for (const [name, value] of Object.entries(settings.headers)) {
      if (
        sensitive.has(name) &&
        !/^(?:(?:Bearer|Basic) )?\$\{[A-Za-z_][A-Za-z0-9_]*\}$/i.test(value)
      )
        throw Error("Use an environment variable reference for " + name);
    }
    const url = args[0]?.trim();
    if (url && /^https?:\/\//i.test(url)) settings = { ...settings, url };
    const target = URL.parse(settings.url ?? "");
    if (target?.username || target?.password) throw Error("Invalid HTTP URL");
    db.run("INSERT INTO persistent_run(id,settings) VALUES(1,?)", [
      JSON.stringify(settings),
    ]);
  }
  const queue = workQueue(db);
  db.run(
    "CREATE TABLE IF NOT EXISTS imported(key TEXT PRIMARY KEY,skipped INTEGER NOT NULL) WITHOUT ROWID",
  );
  const remember = db.query("INSERT OR IGNORE INTO imported VALUES(?,?)");
  const save = db.transaction((input: { key: string; url: string }) => {
    const state = queue.admit(
      { ...input, method: settings.method },
      settings.overwrite,
    );
    if (state === "invalid") invalid?.(input.key);
    remember.run(input.key, Number(state === "skipped"));
  });
  for await (const input of inputsFor(settings, args, stdin)) save(input);
  db.transaction(() => {
    db.run(
      "UPDATE persistent_run SET complete=1,total=(SELECT count(*) FROM imported),skipped=(SELECT count(*) FROM imported WHERE skipped=1)",
    );
    db.run("DROP TABLE imported");
  })();
}
