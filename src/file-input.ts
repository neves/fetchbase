import { statSync } from "node:fs";
import type { Database } from "bun:sqlite";
import type { Settings } from "./config.ts";
import { isTemplate, expandUrl } from "./inputs.ts";
import type { Progress } from "./progress.ts";
import type { workQueue } from "./queue.ts";

type Checkpoint = { size: number; modified: string; offset: number };

function metadata(path: string) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isFile()) throw Error("Could not read input file: " + path);
  return { size: Number(stat.size), modified: String(stat.mtimeNs) };
}

export function startFile(db: Database, path: string) {
  const { size, modified } = metadata(path);
  db.exec(`
    CREATE TABLE file_input(size INTEGER NOT NULL, modified TEXT NOT NULL, offset INTEGER NOT NULL);
    CREATE TABLE file_seen(key TEXT PRIMARY KEY) WITHOUT ROWID;
    INSERT INTO file_seen SELECT key FROM work;
    UPDATE persistent_run SET complete=1,total=(SELECT count(*) FROM work);
  `);
  db.run("INSERT INTO file_input VALUES(?,?,0)", [size, modified]);
}

function validate(path: string, checkpoint: Checkpoint) {
  const { size, modified } = metadata(path);
  if (size !== checkpoint.size || modified !== checkpoint.modified)
    throw Error("Input file changed since registration: " + path);
}

export function fileCheckpoint(db: Database, path: string) {
  const checkpoint = db
    .query<Checkpoint, []>("SELECT * FROM file_input")
    .get()!;
  validate(path, checkpoint);
  return checkpoint;
}

// Count bytes before decoding so CRLF, split UTF-8 and a final unterminated
// line all leave a seekable checkpoint at the next line boundary.
function batchReader(path: string, { offset, size }: Checkpoint) {
  let bytes: Uint8Array = new Uint8Array();
  let pos = 0;
  const decoder = new TextDecoder();
  return async () => {
    const lines: string[] = [];
    let pending = "";
    while (offset < size && lines.length < 64) {
      if (pos === bytes.length) {
        bytes = await Bun.file(path)
          .slice(offset, Math.min(offset + 65536, size))
          .bytes();
        pos = 0;
        if (!bytes.length)
          throw Error("Input file changed while reading: " + path);
      }
      const lf = bytes.indexOf(10, pos);
      const end = lf < 0 ? bytes.length : lf + 1;
      offset += end - pos;
      const partial = lf < 0 && offset < size;
      pending += decoder.decode(bytes.subarray(pos, end), { stream: partial });
      pos = end;
      if (!partial) {
        lines.push(pending.trim());
        pending = "";
      }
    }
    return { lines, offset };
  };
}

export function fileSource(
  db: Database,
  settings: Settings,
  queue: ReturnType<typeof workQueue>,
  progress: Progress,
  invalid: (key: string) => void,
) {
  const path = settings.input!;
  const template = isTemplate(settings, settings.url)
    ? settings.url
    : undefined;
  const checkpoint = fileCheckpoint(db, path);
  progress.file = checkpoint;
  progress.importing = checkpoint.offset < checkpoint.size;
  const read = batchReader(path, checkpoint);
  const fresh = db.query("SELECT 1 FROM work WHERE state='fresh' LIMIT 1");
  const advance = db.query("UPDATE file_input SET offset=?");
  const counts = db.query(
    "UPDATE persistent_run SET total=total+?, skipped=skipped+?",
  );
  const commit = db.transaction(
    ({ lines, offset }: Awaited<ReturnType<typeof read>>) => {
      let total = 0,
        skipped = 0;
      const errors: string[] = [];
      for (const key of lines) {
        if (!key) continue;
        const state = queue.admitInTransaction(
          {
            key,
            template,
            url: template ? expandUrl(template, key) : key,
            method: settings.method,
          },
          settings.overwrite,
        );
        if (state === "duplicate") continue;
        total++;
        if (state === "skipped") skipped++;
        if (state === "invalid") errors.push(key);
      }
      advance.run(offset);
      counts.run(total, skipped);
      return { total, skipped, errors };
    },
  );
  return {
    needsBatch: () => progress.importing && !fresh.get(),
    async refill() {
      const batch = await read();
      validate(path, checkpoint);
      const { total, skipped, errors } = commit(batch);
      checkpoint.offset = batch.offset;
      progress.importing = batch.offset < checkpoint.size;
      progress.total += total;
      progress.skipped += skipped;
      progress.completed += skipped + errors.length;
      for (const key of errors) invalid(key);
    },
  };
}
