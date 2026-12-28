import type { Database } from "bun:sqlite";
import { writeSettings, type Settings } from "./config.ts";
import { startFile } from "./file-input.ts";
import { type Input, inputsFor, isTemplate } from "./inputs.ts";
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
  onImport?: (count: number) => void,
) {
  const row = snapshot(db);
  if (row?.complete) throw Error("Run already imported. Use resume");
  const url = args[0]?.trim();
  if (url && /^https?:\/\//i.test(url)) settings = { ...settings, url };
  // A standalone URL without placeholders is itself the only input.
  if (settings.input && settings.url && !isTemplate(settings, settings.url))
    settings = { ...settings, input: undefined };
  if (row) {
    const saved = await resumeSettings(settings.output, row.request_id);
    if (requestIdentity(settings) !== row.request_id)
      throw Error("Replay the original request settings");
    settings = saved;
  } else {
    const identity = requestIdentity(settings);
    db.transaction(() => {
      db.run("INSERT INTO persistent_run(id,request_id) VALUES(1,?)", [
        identity,
      ]);
      if (settings.input) startFile(db, settings.input);
      writeSettings(settings);
    })();
    if (settings.input) return;
  }
  const queue = workQueue(db);
  db.run(
    "CREATE TABLE IF NOT EXISTS imported(key TEXT PRIMARY KEY,skipped INTEGER NOT NULL) WITHOUT ROWID",
  );
  const remember = db.query("INSERT OR IGNORE INTO imported VALUES(?,?)");
  const batch: Input[] = [];
  const save = db.transaction(() => {
    for (const input of batch) {
      const state = queue.admitInTransaction(
        { ...input, method: settings.method },
        settings.overwrite,
      );
      if (state === "invalid") invalid?.(input.key);
      remember.run(input.key, Number(state === "skipped"));
    }
  });
  let count = 0;
  function flush() {
    try {
      save();
    } finally {
      batch.length = 0;
    }
  }
  try {
    for await (const input of inputsFor(settings, args, stdin)) {
      batch.push(input);
      count++;
      onImport?.(count);
      if (batch.length === 1000) {
        flush();
        // Let progress timers run even when stdin is already buffered.
        await Bun.sleep(0);
      }
    }
  } finally {
    if (batch.length) flush();
  }
  db.transaction(() => {
    db.run(
      "UPDATE persistent_run SET complete=1,total=(SELECT count(*) FROM imported),skipped=(SELECT count(*) FROM imported WHERE skipped=1)",
    );
    db.run("DROP TABLE imported");
  })();
}
