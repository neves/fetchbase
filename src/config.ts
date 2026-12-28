import {
  existsSync,
  readFileSync,
  writeFileSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, resolve } from "node:path";
import type { Arguments } from "./arguments.ts";

const keys = new Set([
  "backup",
  "input",
  "url",
  "method",
  "data",
  "headers",
  "parallel",
  "delay",
  "rps",
  "monitor-url",
  "monitor-method",
  "monitor-interval",
  "dry-run",
  "persist",
  "overwrite",
]);
const token = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;

export function collectionBase(
  { output, config }: Arguments["values"],
  cwd = process.cwd(),
) {
  const stem = (name: string) =>
    text("collection name", name.replace(/\.toml$/, ""))!;
  if (
    output !== undefined &&
    config !== undefined &&
    resolve(cwd, stem(output)) !== resolve(cwd, stem(config))
  )
    throw Error("-c and -o must name the same collection");
  return stem(output ?? config ?? "fetchbase");
}

export async function readConfig(
  path: string,
  required: boolean,
): Promise<Record<string, unknown>> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    if (required) throw Error("Missing collection configuration: " + path);
    return {};
  }
  let settings: Record<string, unknown>;
  try {
    settings = { ...Bun.TOML.parse(await file.text()) };
  } catch {
    throw new Error("Could not read or parse TOML configuration: " + path);
  }
  for (const key of Object.keys(settings)) {
    if (!keys.has(key)) throw new Error(`Unknown configuration key: ${key}`);
  }
  return settings;
}

function quantity(name: string, cli: string | undefined, configured: unknown) {
  const value = cli === undefined ? configured : Number(cli);
  if (value === undefined) return;
  if (
    cli?.trim() === "" ||
    typeof value !== "number" ||
    !Number.isFinite(value) ||
    (name !== "rps" && !Number.isSafeInteger(value)) ||
    value < (name === "parallel" ? 1 : 0) ||
    (name === "rps" && value === 0)
  )
    throw new Error(`Invalid value for ${name}`);
  return value;
}

function flag(value: unknown) {
  if (typeof value !== "boolean") throw new Error("Expected a boolean option");
  return value;
}

function text(name: string, value: unknown) {
  if (value === undefined) return;
  if (typeof value !== "string" || (name !== "data" && !value.trim()))
    throw new Error(`Invalid ${name}`);
  return value;
}

function headersFrom(table: unknown, entries: string[]) {
  if (!table || typeof table !== "object" || Array.isArray(table))
    throw new Error("Expected a headers table");
  const headers: Record<string, string> = Object.create(null);
  function add(name: string, value: unknown) {
    if (
      !token.test(name) ||
      typeof value !== "string" ||
      /[\0\r\n]/.test(value)
    )
      throw new Error("Invalid header");
    headers[name.toLowerCase()] = value.trim();
  }
  for (const [name, value] of Object.entries(table)) add(name, value);
  for (const item of entries) {
    const colon = item.indexOf(":");
    if (colon < 1) throw new Error("Expected -H 'Name: value'");
    add(item.slice(0, colon), item.slice(colon + 1));
  }
  return headers;
}

export async function loadSettings(
  { values, inputs }: Arguments,
  cwd = process.cwd(),
) {
  const output = collectionBase(values, cwd);
  const settings = parseSettings(
    output,
    await readConfig(resolve(cwd, output + ".toml"), false),
    values,
    cwd,
  );
  if (
    settings.input &&
    (inputs.length > 1 ||
      (inputs.length === 1 && !/^https?:\/\//i.test(inputs[0]!)))
  )
    throw Error("--input cannot be combined with positional values");
  return settings;
}

function monitorSettings(
  file: Record<string, unknown>,
  values: Arguments["values"],
) {
  const url = text("monitor-url", values["monitor-url"] ?? file["monitor-url"]);
  const method = text(
    "monitor-method",
    values["monitor-method"] ?? file["monitor-method"],
  )?.toUpperCase();
  const interval = quantity(
    "monitor-interval",
    values["monitor-interval"],
    file["monitor-interval"],
  );
  if (method && !["POST", "PUT", "PATCH"].includes(method))
    throw Error("Expected POST, PUT or PATCH for monitor-method");
  if (interval === 0) throw Error("monitor-interval must be positive");
  if (!url) {
    if (method || interval) throw Error("Missing monitor-url");
    return;
  }
  const target = URL.parse(url);
  if (
    !target ||
    !["http:", "https:"].includes(target.protocol) ||
    target.username ||
    target.password
  )
    throw Error("Invalid HTTP monitor-url");
  return { url, method: method ?? "POST", interval: interval ?? 60 };
}

export function retentionMs(value: string) {
  const units = { h: 3600000, d: 86400000, w: 604800000 };
  const match = /^([1-9][0-9]*)([hdw])$/.exec(value);
  if (!match) throw Error("Expected backup.retention such as 24h, 7d or 4w");
  const duration = Number(match[1]) * units[match[2] as keyof typeof units];
  if (!Number.isSafeInteger(duration)) throw Error("Invalid backup.retention");
  return duration;
}

export function backupSettings(
  value: unknown,
  override?: { url?: string; endpoint?: string; region?: string },
) {
  if (value === undefined && !override) return;
  if (
    value !== undefined &&
    (!value || typeof value !== "object" || Array.isArray(value))
  )
    throw Error("Expected a backup table");
  const table = (value ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(table))
    if (
      ![
        "url",
        "endpoint",
        "region",
        "interval",
        "snapshot-interval",
        "compression",
        "retention",
        "enabled",
      ].includes(key)
    )
      throw Error("Unknown backup key: " + key);
  const url = text("backup.url", override?.url ?? table.url);
  if (
    !url ||
    !/^s3:\/\/[a-z0-9][a-z0-9.-]*\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\/?$/.test(
      url,
    ) ||
    /\/\.{1,2}(?:\/|$)/.test(url)
  )
    throw Error("Expected backup.url = s3://BUCKET/PREFIX");
  const endpoint = text(
    "backup.endpoint",
    override?.endpoint ?? table.endpoint,
  );
  if (endpoint) {
    const parsed = URL.parse(endpoint);
    if (
      !parsed ||
      !["https:", "http:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== "/" ||
      parsed.search ||
      parsed.hash
    )
      throw Error("Invalid backup.endpoint");
  }
  const interval = quantity("backup.interval", undefined, table.interval) ?? 30;
  if (!interval || interval > 2147483)
    throw Error("Invalid backup.interval in seconds");
  const snapshots =
    quantity(
      "backup.snapshot-interval",
      undefined,
      table["snapshot-interval"],
    ) ?? 86400;
  if (!snapshots) throw Error("Invalid backup.snapshot-interval in seconds");
  const compression = table.compression ?? "zstd";
  if (compression !== "zstd" && compression !== "none")
    throw Error("Expected backup.compression = zstd or none");
  const retention = text("backup.retention", table.retention);
  if (retention !== undefined) retentionMs(retention);
  return {
    compression: compression as "zstd" | "none",
    retention,
    "snapshot-interval": snapshots,
    url: url.replace(/[/]$/, ""),
    endpoint,
    region: text("backup.region", override?.region ?? table.region),
    interval,
    enabled: flag(table.enabled ?? true),
  };
}

export function parseSettings(
  output: string,
  file: Record<string, unknown>,
  values: Arguments["values"],
  cwd = process.cwd(),
) {
  const input = text("input", values.input ?? file.input);
  const data = text("data", values.data ?? file.data);
  const method = (
    text("method", values.method ?? file.method) ??
    (data === undefined ? "GET" : "POST")
  ).toUpperCase();
  if (
    !token.test(method) ||
    (data !== undefined && ["GET", "HEAD"].includes(method))
  )
    throw new Error("Invalid HTTP method or body for method");

  const persist = flag(values.persist ?? file.persist ?? false);
  const dryRun = quantity("dry-run", values["dry-run"], file["dry-run"]);
  if (persist && dryRun !== undefined)
    throw new Error("Cannot persist a dry run");
  return {
    input: input && resolve(cwd, values.input ? "." : dirname(output), input),
    url: text("url", file.url),
    output,
    method,
    data,
    headers: headersFrom(file.headers ?? {}, values.header ?? []),
    parallel: quantity("parallel", values.parallel, file.parallel) ?? 1,
    rps: quantity("rps", values.rps, file.rps),
    delay: quantity("delay", values.delay, file.delay) ?? 0,
    overwrite: flag(values.overwrite ?? file.overwrite ?? false),
    backup: backupSettings(file.backup),
    monitor: monitorSettings(file, values),
    dryRun,
    persist,
  };
}

export type Settings = Awaited<ReturnType<typeof loadSettings>>;

export function legacySettings(output: string, json: string) {
  return parseSettings(output, JSON.parse(json), { persist: true });
}

export async function persistentSettings(output: string) {
  return parseSettings(output, await readConfig(output + ".toml", true), {
    persist: true,
  });
}

export function writeSettings(settings: Settings) {
  const { output, dryRun, monitor, ...config } = settings;
  const path = output + ".toml";
  const contents = Bun.TOML.stringify({
    ...config,
    "monitor-url": monitor?.url,
    "monitor-method": monitor?.method,
    "monitor-interval": monitor?.interval,
  });
  const previous = existsSync(path) ? readFileSync(path) : undefined;
  if (previous?.toString() === contents) return;
  const tmp = path + "." + Bun.randomUUIDv7() + ".tmp";
  try {
    writeFileSync(tmp, contents, { flag: "wx", mode: 0o600 });
    if (previous)
      writeFileSync(path + "." + Bun.randomUUIDv7() + ".bak", previous, {
        flag: "wx",
        mode: 0o600,
      });
    renameSync(tmp, path);
  } finally {
    rmSync(tmp, { force: true });
  }
}
