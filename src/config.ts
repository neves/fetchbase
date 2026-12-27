import { resolve } from "node:path";
import type { Arguments } from "./arguments.ts";

const keys = new Set([
  "url",
  "output",
  "method",
  "data",
  "headers",
  "parallel",
  "delay",
  "rps",
  "dry-run",
  "persist",
  "overwrite",
]);
const token = /^[!#$%&'*+.^_`|~0-9a-z-]+$/i;

async function readConfig(
  cwd: string,
  path?: string,
): Promise<Record<string, unknown>> {
  const file = Bun.file(resolve(cwd, path ?? "fetchbase.toml"));
  if (path === undefined && !(await file.exists())) return {};
  let settings: Record<string, unknown>;
  try {
    settings = { ...Bun.TOML.parse(await file.text()) };
  } catch {
    throw new Error("Could not read or parse TOML configuration");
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

export async function loadSettings({ values }: Arguments, cwd = process.cwd()) {
  const file = await readConfig(cwd, values.config);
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
    url: text("url", file.url),
    output: text("output", values.output ?? file.output) ?? "fetchbase",
    method,
    data,
    headers: headersFrom(file.headers ?? {}, values.header ?? []),
    parallel: quantity("parallel", values.parallel, file.parallel) ?? 1,
    rps: quantity("rps", values.rps, file.rps),
    delay: quantity("delay", values.delay, file.delay) ?? 0,
    overwrite: flag(values.overwrite ?? file.overwrite ?? false),
    dryRun,
    persist,
  };
}

export type Settings = Awaited<ReturnType<typeof loadSettings>>;
