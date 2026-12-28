import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";

type Table = Record<string, unknown>;
type Overrides = {
  endpoint?: string;
  region?: string;
  compression?: string;
  "sync-interval"?: string;
  "snapshot-interval"?: string;
  retention?: string;
  "no-expand-env"?: boolean;
  config?: string;
};
const shared = [
  "endpoint",
  "region",
  "access-key-id",
  "secret-access-key",
  "session-token",
  "force-path-style",
  "sync-interval",
  "compression",
];
const snapshotKeys = ["interval", "retention"];

function table(value: unknown, name: string, keys: string[]): Table {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Expected a " + name + " table");
  for (const k of Object.keys(value))
    if (!keys.includes(k)) throw Error("Unknown " + name + " option: " + k);
  return value as Table;
}

function expand(s: string) {
  return s.replace(
    /\$([A-Za-z_][A-Za-z0-9_]*)|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_, plain, braced, fallback) => {
      const name = plain ?? braced;
      const value = Bun.env[name] || fallback;
      if (value === undefined)
        throw Error("Missing environment variable: " + name);
      return value;
    },
  );
}

function text(value: unknown, key: string) {
  if (typeof value !== "string" || !value.trim())
    throw Error("Expected a nonempty string for " + key);
  return value;
}

const units = {
  ms: 1,
  s: 1000,
  m: 60000,
  h: 3600000,
  d: 86400000,
  w: 604800000,
};
function duration(value: unknown, retention = false) {
  const raw =
    typeof value === "number" ? String(value) : text(value, "duration");
  const match = /^([0-9]+)(ms|[smhdw])?$/.exec(raw);
  if (!match || (retention && !/^[1-9][0-9]*[hdw]$/.test(raw)))
    throw Error("Invalid duration: use 30s, 5m, 24h or 7d");
  const ms = Number(match[1]) * units[(match[2] ?? "s") as keyof typeof units];
  if (!Number.isSafeInteger(ms) || ms < 1 || (!retention && ms > 2147483647))
    throw Error("Duration outside supported range");
  return ms;
}

function replicaURL(replica: Table) {
  if (replica.type !== undefined && replica.type !== "s3")
    throw Error("Only S3 replicas are supported");
  if (replica.url !== undefined) {
    if (replica.bucket !== undefined || replica.path !== undefined)
      throw Error("Use replica.url or bucket and path");
    return text(replica.url, "replica.url");
  }
  return (
    "s3://" +
    text(replica.bucket, "replica.bucket") +
    "/" +
    text(replica.path, "replica.path")
  );
}

export function job(path: string, url: string, options: Table) {
  const match =
    /^s3:\/\/([a-z0-9][a-z0-9.-]*?)(?:\.localhost:([0-9]+))?\/([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)\/?$/.exec(
      url,
    );
  if (!match || /\/\.{1,2}(?:\/|$)/.test(url))
    throw Error("Expected s3://BUCKET/PREFIX");
  const [, bucket, port, prefix] = match;
  const origin =
    options.endpoint ?? (port ? "http://localhost:" + port : undefined);
  let endpoint: string | undefined;
  if (origin !== undefined) {
    const parsed = URL.parse(text(origin, "endpoint"));
    if (!parsed || !/^https?:\/\/[^/?#@\\\s]+\/?$/.test(String(origin)))
      throw Error("Expected an HTTP(S) endpoint origin");
    endpoint = parsed.origin;
  }
  const pathStyle = options["force-path-style"];
  if (pathStyle !== undefined && typeof pathStyle !== "boolean")
    throw Error("Expected boolean force-path-style");
  const compression = options.compression ?? "zstd";
  if (compression !== "none" && compression !== "zstd")
    throw Error("Expected --compression zstd or none");
  function optional(key: string) {
    if (options[key] !== undefined) return text(options[key], key);
  }
  const destination = JSON.stringify([
    endpoint ?? Bun.env.S3_ENDPOINT,
    bucket,
    prefix,
  ]);
  return {
    path: resolve(path),
    prefix: prefix!,
    destination,
    s3: {
      bucket,
      endpoint,
      virtualHostedStyle: pathStyle === false,
      region: optional("region"),
      accessKeyId:
        optional("access-key-id") ?? Bun.env.LITESTREAM_ACCESS_KEY_ID,
      secretAccessKey:
        optional("secret-access-key") ?? Bun.env.LITESTREAM_SECRET_ACCESS_KEY,
      sessionToken: optional("session-token"),
    },
    compression: compression as "none" | "zstd",
    interval: duration(options["sync-interval"] ?? 30),
    snapshotMs: duration(options["snapshot-interval"] ?? 86400),
    retention:
      options.retention === undefined
        ? undefined
        : duration(options.retention, true),
  };
}
export type Job = ReturnType<typeof job>;

export function parseConfig(raw: string, base: string, flags: Overrides = {}) {
  let parsed: object;
  try {
    parsed = Bun.TOML.parse(raw);
  } catch {
    throw Error("Invalid TOML configuration");
  }
  const root = table(parsed, "global", [
    "dbs",
    "snapshot",
    "retention",
    ...shared,
  ]);
  if (!Array.isArray(root.dbs) || !root.dbs.length)
    throw Error("Expected at least one [[dbs]] entry");
  const snapshot = table(root.snapshot ?? {}, "snapshot", snapshotKeys);
  const { enabled } = table(root.retention ?? {}, "retention", ["enabled"]);
  if (enabled !== undefined && typeof enabled !== "boolean")
    throw Error("Expected boolean retention.enabled");
  const paths = new Set<string>();
  const destinations = new Set<string>();
  return root.dbs.map((entry) => {
    const db = table(entry, "database", [
      "path",
      "replica",
      "snapshot",
      "sync-interval",
      "compression",
    ]);
    const replica = table(db.replica, "replica", [
      "type",
      "url",
      "path",
      "bucket",
      ...shared,
    ]);
    const timing = {
      ...snapshot,
      ...table(db.snapshot ?? {}, "snapshot", snapshotKeys),
    };
    const options: Table = {
      "snapshot-interval": timing.interval,
      retention: enabled === false ? undefined : timing.retention,
    };
    for (const key of shared)
      options[key] = replica[key] ?? db[key] ?? root[key];
    const rawPath = text(db.path, "dbs.path");
    const url = replicaURL(replica);
    const interpolate = flags["no-expand-env"] ? (s: string) => s : expand;
    for (const [key, value] of Object.entries(options))
      if (typeof value === "string") options[key] = interpolate(value);
    const path = resolve(base, text(interpolate(rawPath), "dbs.path"));
    const item = job(path, interpolate(url), { ...options, ...flags });
    if (enabled === true && !item.retention)
      throw Error("Set snapshot.retention when retention is enabled");
    if (paths.has(path) || destinations.has(item.destination))
      throw Error("Duplicate database or replica destination");
    paths.add(path);
    destinations.add(item.destination);
    return item;
  });
}

export async function loadConfig(flags: Overrides) {
  const file =
    flags.config ??
    Bun.env.BUN_SQLITE_BACKUP_CONFIG ??
    (existsSync("bun-sqlite-backup.toml")
      ? "bun-sqlite-backup.toml"
      : "/etc/bun-sqlite-backup.toml");
  if (file === "-")
    return parseConfig(await Bun.stdin.text(), process.cwd(), flags);
  return parseConfig(
    await Bun.file(file).text(),
    dirname(resolve(file)),
    flags,
  );
}
