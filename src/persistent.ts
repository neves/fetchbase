import type { Database } from "bun:sqlite";
import { writeSettings, type Settings } from "./config.ts";
import { inputsFor } from "./inputs.ts";
import { requestIdentity, resumeSettings } from "./run-config.ts";
import { ensureSchema } from "./schema.ts";
import { workQueue } from "./queue.ts";

type Snapshot = {
  request_id: string;
  complete: number;
  total: number;
  skipped: number;
};

function snapshot(db: Database) {
  ensureSchema(db);
  return db.query<Snapshot, []>("SELECT * FROM persistent_run").get();
}

export function savedRun(db: Database) {
  const row = snapshot(db);
  if (!row) return null;
  if (!row.complete)
    throw Error("Import incomplete. Replay the original list with --persist");
  return {
    requestId: row.request_id,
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
  const url = args[0]?.trim();
  if (url && /^https?:\/\//i.test(url)) settings = { ...settings, url };
  if (row) {
    const saved = await resumeSettings(settings.output, row.request_id);
    if (requestIdentity(settings) !== row.request_id)
      throw Error("Replay the original request settings");
    settings = saved;
  } else {
    const identity = requestIdentity(settings);
    writeSettings(settings);
    db.run("INSERT INTO persistent_run(id,request_id) VALUES(1,?)", [identity]);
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
