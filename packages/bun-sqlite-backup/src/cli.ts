#!/usr/bin/env bun
import { Database } from "bun:sqlite";
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  createBackup,
  manifestAt,
  prune,
  restore,
  withRetention,
} from "./index.ts";
import { uninstall } from "./persistent.ts";
import { job, loadConfig, type Job } from "./config.ts";

const usage = `Usage: bun-sqlite-backup replicate [-config FILE] [-once] [DB [s3://BUCKET/PREFIX]]
       bun-sqlite-backup restore [-config FILE] [-o NEW_DB] [-timestamp ISO-TIME] DB|REPLICA_URL
       bun-sqlite-backup databases [-config FILE] [-json]
       bun-sqlite-backup detach DB

Replication installs persistent SQLite triggers. They continue tracking
writes until detach discards the outbox. Sync before detaching.

  -config FILE                  TOML file or - for stdin
  -no-expand-env                Treat environment references literally
  -once                         Sync once and exit
  -force-snapshot               Force a full backup with -once
  -enforce-retention            Prune expired history with -once
  -restore-if-db-not-exists     Recover a missing source before replicating
  -if-db-not-exists             Skip restore if the destination exists
  -if-replica-exists            Skip restore if no manifest exists
  -endpoint URL                 Custom S3 origin
  -region REGION                S3 region
  -compression zstd|none        Default zstd
  -snapshot-interval DURATION   Default 24h
  -retention DURATION           Optional, e.g. 7d, 24h or 4w
  -sync-interval DURATION       Default 30s

Aliases: watch = replicate, backup = replicate -once,
--interval = -sync-interval, --snapshot = -force-snapshot, --at = -timestamp.
The previous restore REPLICA_URL NEW_DB form is also supported.`;

const config = ["config", "no-expand-env"];
const remote = [...config, "region", "endpoint"];
const allowed = {
  replicate: [
    ...remote,
    "compression",
    "snapshot-interval",
    "retention",
    "sync-interval",
    "once",
    "force-snapshot",
    "enforce-retention",
    "restore-if-db-not-exists",
  ],
  restore: [
    ...remote,
    "output",
    "timestamp",
    "if-db-not-exists",
    "if-replica-exists",
  ],
  databases: [...config, "json"],
  detach: [] as string[],
};
const aliases: Record<string, string> = {
  interval: "sync-interval",
  snapshot: "force-snapshot",
  at: "timestamp",
};
function argumentsFor(argv: string[]) {
  const end = argv.indexOf("--");
  const args = argv.map((arg, i) =>
    end >= 0 && i >= end
      ? arg
      : arg.replace(
          /^--?([a-z][a-z-]+)(?==|$)/,
          (_, key: string) =>
            "--" + (Object.hasOwn(aliases, key) ? aliases[key] : key),
        ),
  );
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      config: { type: "string", short: "c" },
      output: { type: "string", short: "o" },
      once: { type: "boolean" },
      "force-snapshot": { type: "boolean" },
      "enforce-retention": { type: "boolean" },
      "restore-if-db-not-exists": { type: "boolean" },
      "if-db-not-exists": { type: "boolean" },
      "if-replica-exists": { type: "boolean" },
      json: { type: "boolean" },
      "no-expand-env": { type: "boolean" },
      "sync-interval": { type: "string" },
      "snapshot-interval": { type: "string" },
      retention: { type: "string" },
      compression: { type: "string" },
      endpoint: { type: "string" },
      region: { type: "string" },
      timestamp: { type: "string" },
    },
  });
  const [name, ...inputs] = positionals;
  if (values.help || !name) return;
  if (name === "backup") values.once = true;
  const cmd = name === "watch" || name === "backup" ? "replicate" : name;
  if (!Object.hasOwn(allowed, cmd)) throw Error(usage);
  for (const flag of Object.keys(values))
    if (!allowed[cmd as keyof typeof allowed].includes(flag))
      throw Error("Invalid option for " + cmd + ": -" + flag);
  if (!values.once && (values["force-snapshot"] || values["enforce-retention"]))
    throw Error("Use -once with -force-snapshot or -enforce-retention");
  return { cmd, inputs, values };
}
type Flags = NonNullable<ReturnType<typeof argumentsFor>>["values"];

async function watch(sync: () => Promise<void>, interval: number) {
  let stopped = false;
  let wake = Promise.withResolvers<void>();
  function stop() {
    stopped = true;
    wake.resolve();
  }
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    while (!stopped) {
      try {
        await sync();
      } catch (error) {
        console.error("Backup failed, retrying:", (error as Error).message);
      }
      const timer = setTimeout(wake.resolve, interval);
      await wake.promise;
      clearTimeout(timer);
      wake = Promise.withResolvers<void>();
    }
    await sync();
  } finally {
    process.off("SIGINT", stop);
    process.off("SIGTERM", stop);
  }
}

async function recover(item: Job, values: Flags) {
  const path = item.path;
  if (values["if-db-not-exists"] && existsSync(path)) return;
  if (
    ["", "-wal", "-shm", "-journal"].some((suffix) => existsSync(path + suffix))
  )
    throw Error("Refusing to replace an existing database or sidecar");
  const at = values.timestamp;
  if (
    at !== undefined &&
    (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      at,
    ) ||
      !Number.isFinite(Date.parse(at)))
  )
    throw Error("Expected -timestamp with an ISO timestamp and time zone");
  const client = new Bun.S3Client(item.s3);
  if (
    values["if-replica-exists"] &&
    !(await client.file(item.prefix + "/manifest.json").exists())
  )
    return;
  const point = at
    ? await manifestAt(client, item.prefix, Date.parse(at))
    : undefined;
  await restore(client, item.prefix, path, point);
  console.log("Restored", path);
}

function publisher(item: Job, flags: Flags) {
  const { path, prefix, retention, compression, destination, snapshotMs } =
    item;
  const client = new Bun.S3Client(item.s3);
  const store = retention
    ? withRetention(client, prefix, retention, console.warn)
    : client;
  return async () => {
    using db = source(path);
    using backup = createBackup(db, store, prefix, {
      compression,
      standalone: { destination, snapshotMs },
    });
    if (await backup.flush({ snapshot: flags["force-snapshot"] }))
      console.log("Backed up", path);
    if (flags["enforce-retention"])
      await prune(client, prefix, Date.now() - retention!);
  };
}

async function main() {
  const args = argumentsFor(Bun.argv.slice(2));
  if (!args) {
    console.log(usage);
    return;
  }
  const { cmd, inputs, values } = args;
  const [first, second] = inputs;
  if (cmd === "detach") {
    if (inputs.length !== 1) throw Error(usage);
    const path = realpathSync(first!);
    using _lock = lock(path);
    using db = source(path);
    uninstall(db);
    console.log("Detached", path);
    return;
  }
  if (cmd === "databases") {
    if (inputs.length) throw Error(usage);
    const rows = (await loadConfig(values)).map(({ path }) => ({
      path,
      replica: "s3",
    }));
    if (values.json) console.log(JSON.stringify(rows));
    else {
      console.log("path\treplica");
      for (const row of rows) console.log(row.path + "\t" + row.replica);
    }
    return;
  }
  if (inputs.length > 2) throw Error(usage);
  const restoring = cmd === "restore";
  const direct = restoring ? first?.startsWith("s3://") : second !== undefined;
  let jobs: Job[];
  if (direct) {
    if (values.config !== undefined)
      throw Error("Choose a config file or a replica URL");
    if (restoring) {
      if (second && values.output) throw Error("Choose one restore output");
      const output = values.output ?? second;
      if (!output) throw Error("Use -o PATH when restoring a replica URL");
      jobs = [job(output, first!, values)];
    } else jobs = [job(first!, second!, values)];
  } else {
    if (second !== undefined || (restoring && !first)) throw Error(usage);
    jobs = await loadConfig(values);
    if (first) {
      const selected = jobs.find((item) => item.path === resolve(first));
      if (!selected) throw Error("Database is not configured: " + first);
      jobs = [selected];
    }
  }
  if (restoring) {
    const item = jobs[0]!;
    if (values.output) item.path = resolve(values.output);
    return recover(item, values);
  }
  if (values["enforce-retention"] && jobs.some((j) => !j.retention))
    throw Error("Configure retention before enforcing it");
  using locks = new DisposableStack();
  for (const item of jobs) {
    if (values["restore-if-db-not-exists"] && !existsSync(item.path))
      await recover(item, values);
    item.path = realpathSync(item.path);
    if (!statSync(item.path).isFile())
      throw Error("Expected a SQLite file: " + item.path);
    locks.use(lock(item.path));
  }
  const publishers = jobs.map((item) => ({
    sync: publisher(item, values),
    interval: item.interval,
  }));
  const results = await Promise.allSettled(
    publishers.map(({ sync, interval }) =>
      values.once ? sync() : watch(sync, interval),
    ),
  );
  for (const result of results)
    if (result.status === "rejected") throw result.reason;
}

function lock(path: string) {
  const guard = new Database(path + "-bsb-lock");
  try {
    guard.run("BEGIN EXCLUSIVE");
    return guard;
  } catch {
    guard.close();
    throw Error("Cannot acquire backup lock for " + path);
  }
}

function source(path: string) {
  const db = new Database(path, { readwrite: true });
  db.run("PRAGMA busy_timeout=5000");
  return db;
}

try {
  await main();
} catch (error) {
  console.error("bun-sqlite-backup:", (error as Error).message);
  process.exitCode = 1;
}
