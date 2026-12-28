import { Database } from "bun:sqlite";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  createBackup,
  restore,
  withRetention,
  manifestAt,
} from "../packages/bun-sqlite-backup/src/index.ts";
import {
  backupSettings,
  collectionBase,
  parseSettings,
  readConfig,
  retentionMs,
  type Settings,
} from "./config.ts";
import { lockDatabase, openDatabase } from "./database.ts";
import { requestIdentity } from "./run-config.ts";
import type { Arguments } from "./arguments.ts";

type Target = NonNullable<Settings["backup"]>;

function destination({ url, endpoint, region }: Target) {
  const path = new URL(url);
  const store = new Bun.S3Client({ bucket: path.hostname, endpoint, region });
  return { store, prefix: path.pathname.slice(1) };
}

async function publisher(db: Database, output: string, target: Target) {
  const file = await readConfig(output + ".toml", false);
  // Validate credential references before publishing configuration. Never
  // copy CLI overrides, environment values or comments from the TOML.
  const identity = requestIdentity(parseSettings(output, file, {}));
  const run = db
    .query<{ request_id: string }, []>("SELECT request_id FROM persistent_run")
    .get();
  if (run && run.request_id !== identity)
    throw Error("Collection TOML does not match the saved run");
  const attachment = Bun.TOML.stringify({
    ...file,
    backup: { ...target, enabled: false },
  });
  const { store, prefix } = destination(target);
  const storage = target.retention
    ? withRetention(store, prefix, retentionMs(target.retention), () =>
        console.warn(
          "S3 backup published. Retention cleanup failed and will retry on the next snapshot.",
        ),
      )
    : store;
  return () =>
    createBackup(db, storage, prefix, {
      attachment,
      compression: target.compression,
    });
}

export async function automaticBackup(db: Database, settings: Settings) {
  const target = settings.backup!;
  const open = await publisher(db, settings.output, target);
  // The file counter normally creates this table when collection starts.
  if (settings.persist && settings.input)
    db.run("CREATE TABLE IF NOT EXISTS file_total(total INTEGER NOT NULL)");
  const backup = open();
  const version = () => db.query("PRAGMA schema_version").values()[0]![0];
  const initial = version();
  let pending: Promise<void> | undefined;
  let lastSnapshot = -Infinity;
  async function sync() {
    const start = performance.now();
    const snapshot =
      (start - lastSnapshot) / 1000 >= target["snapshot-interval"];
    await backup.flush({ snapshot });
    if (snapshot) lastSnapshot = start;
  }
  function tick() {
    pending ??= sync()
      .catch(() =>
        console.warn("S3 backup failed. Retrying at the next interval."),
      )
      .finally(() => {
        pending = undefined;
      });
  }
  tick();
  const timer = setInterval(tick, target.interval * 1000);
  return {
    async [Symbol.asyncDispose]() {
      clearInterval(timer);
      await pending;
      try {
        // Successful file runs drop their checkpoint tables at shutdown.
        const changed = version() !== initial;
        if (changed) backup.close();
        using final = changed ? open() : backup;
        await final.flush();
      } catch {
        console.warn("Final S3 backup failed. Run fetchbase backup to retry.");
      }
    },
  };
}

async function recover(output: string, target: Target, at?: string) {
  if (
    at !== undefined &&
    (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      at,
    ) ||
      !Number.isFinite(Date.parse(at)))
  )
    throw Error("Expected --at with an ISO timestamp and time zone");
  const path = output + ".sqlite";
  using _lock = lockDatabase(path);
  if (
    ["", "-wal", "-shm", "-journal"].some((suffix) => existsSync(path + suffix))
  )
    throw Error("Refusing to replace an existing database or SQLite sidecar");
  const { store, prefix } = destination(target);
  const dir = mkdtempSync(join(dirname(path), ".fetchbase-"));
  const stage = join(dir, "collection.sqlite");
  try {
    const selected = at
      ? await manifestAt(store, prefix, Date.parse(at))
      : undefined;
    const attachment = await restore(store, prefix, stage, selected);
    if (!attachment) throw Error("Missing Fetchbase configuration in backup");
    {
      using db = new Database(stage);
      // A request marked fresh in an older snapshot may already have run.
      const { changes } = db.run(
        "UPDATE work SET state='uncertain' WHERE method NOT IN ('GET','HEAD','PUT','DELETE','OPTIONS','TRACE')",
      );
      const settings = parseSettings(
        output,
        Bun.TOML.parse(attachment) as Record<string, unknown>,
        {},
      );
      if (
        settings.input &&
        !["GET", "HEAD", "PUT", "DELETE", "OPTIONS", "TRACE"].includes(
          settings.method,
        ) &&
        db.query("SELECT 1 FROM sqlite_schema WHERE name='file_input'").get() &&
        db.query("SELECT 1 FROM file_input WHERE offset<size").get()
      ) {
        db.run(
          "CREATE TABLE IF NOT EXISTS restored_unread_file(pending INTEGER)",
        );
        console.warn(
          "Unread file inputs may already have been sent. Use resume --retry-uncertain to send them or --skip-uncertain to discard them.",
        );
      }
      if (changes)
        console.warn(
          "Restored non-idempotent requests marked uncertain. Review before retrying.",
        );
    }
    const config = output + ".toml";
    if (!existsSync(config))
      writeFileSync(config, attachment, { flag: "wx", mode: 0o600 });
    linkSync(stage, path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function backupCommand({ command, values, inputs }: Arguments) {
  const output = resolve(collectionBase(values));
  const file = await readConfig(output + ".toml", false);
  const target = backupSettings(file.backup, {
    url: inputs[0],
    endpoint: values.endpoint,
    region: values.region,
  })!;
  if (command === "restore") {
    await recover(output, target, values.at);
    console.log("Restored", output + ".sqlite");
    return;
  }
  if (!existsSync(output + ".sqlite"))
    throw Error("Collection database not found");
  using writer = openDatabase(output + ".sqlite");
  const open = await publisher(writer.db, output, target);
  using backup = open();
  await backup.flush();
  console.log("Backed up", output + ".sqlite", "to", target.url);
}
