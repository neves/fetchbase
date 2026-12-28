import { missingCredential } from "./requests.ts";
import {
  existsSync,
  unlinkSync,
  appendFileSync,
  renameSync,
  writeFileSync,
  statSync,
} from "node:fs";
import type { Database } from "bun:sqlite";
import type { Settings } from "./config.ts";
import type { Input } from "./inputs.ts";
import { openDatabase } from "./database.ts";
import { capture, publicAddress } from "./http.ts";
import { collect } from "./collect.ts";
import { Progress, formatBytes, heading, line } from "./progress.ts";

const ipEndpoint = Bun.env.FETCHBASE_IP_URL ?? "https://api.ipify.org";

export async function foreground(
  settings: Settings,
  source: AsyncIterable<Input>,
) {
  const missing = missingCredential(settings.headers);
  if (missing) throw Error("Missing environment variable: " + missing);
  using writer = openDatabase(settings.output + ".sqlite");
  return (
    (await runCollection(writer.db, settings, source, new Progress())) ===
    "interrupted"
  );
}

export function report(
  output: string,
  progress: Progress,
  status?: Parameters<Progress["snapshot"]>[1],
) {
  const databaseSize = statSync(output + ".sqlite").size;
  const snapshot = {
    ...progress.snapshot(Date.now(), status),
    sqlite_size_bytes: databaseSize,
    sqlite_size: formatBytes(databaseSize),
  };
  writeFileSync(output + ".json.tmp", JSON.stringify(snapshot, null, 2) + "\n");
  renameSync(output + ".json.tmp", output + ".json");
  process.stderr.write(
    "\r" + line(snapshot, databaseSize) + "\x1b[K" + (status ? "\n" : ""),
  );
}

export async function runCollection(
  db: Database,
  settings: Settings,
  source: AsyncIterable<Input> | Iterable<Input>,
  progress: Progress,
) {
  const output = settings.output;
  const address = publicAddress(ipEndpoint);

  const stop = new AbortController();
  function interrupt() {
    if (stop.signal.aborted) process.exit(130);
    stop.abort();
  }
  process.on("SIGINT", interrupt);
  let ip = await address();
  console.error(heading);
  const timer = setInterval(async () => {
    if (settings.persist && existsSync(output + ".stop")) {
      unlinkSync(output + ".stop");
      stop.abort("paused");
    }
    report(output, progress);
    ip = await address();
  }, 1000);
  try {
    await collect(db, settings, source, {
      progress,
      signal: stop.signal,
      send: (request) => capture(request, ip),
      log: (entry) =>
        appendFileSync(output + ".errors.jsonl", JSON.stringify(entry) + "\n"),
    });
    const status =
      stop.signal.reason === "paused"
        ? "paused"
        : stop.signal.aborted
          ? "interrupted"
          : "completed";
    report(output, progress, status);
    return status;
  } finally {
    clearInterval(timer);
    process.off("SIGINT", interrupt);
  }
}
