import type { Database } from "bun:sqlite";
import type { Settings } from "./config.ts";
import type { Input } from "./inputs.ts";
import type { Result } from "./results.ts";
import { fileSource, countFile } from "./file-input.ts";
import { workQueue } from "./queue.ts";
import { batchWriter } from "./batch.ts";
import { FileBody } from "./body.ts";
import { resumeSettings } from "./run-config.ts";
import { savedRun } from "./persistent.ts";
import { Progress } from "./progress.ts";
import { schedule } from "./scheduler.ts";
import { renderRequest } from "./requests.ts";

type Outcome = "done" | "uncertain" | number;
type Entry = { result: Result; outcome: Outcome };
export type LogEntry = {
  timestamp: string;
  key: string;
  status: number | null;
  duration_ms: number;
  attempt: number;
  error: string;
};
type Options = {
  progress?: Progress;
  log?: (entry: LogEntry) => void;
  signal?: AbortSignal;
  send: (request: Result["request"]) => Promise<Result>;
};

export async function collect(
  db: Database,
  settings: Settings,
  source: Iterable<Input> | AsyncIterable<Input>,
  options: Options,
) {
  const saved = savedRun(db);
  if (saved) {
    if (!settings.persist)
      throw Error("Use resume for a persistent collection");

    settings = await resumeSettings(settings.output, saved.requestId);
    source = [];
  }
  const streaming = !!(saved && settings.input);
  const queue = workQueue(db, streaming);
  const progress = options.progress ?? new Progress();
  const counts = db
    .query<{ total: number; retrying: number }, []>(
      "SELECT count(*) AS total,count(*) FILTER (WHERE state='retry') AS retrying FROM work",
    )
    .get()!;
  progress.total = saved?.total ?? counts.total;
  progress.completed = progress.total - counts.total;
  progress.skipped = saved?.skipped ?? 0;
  progress.retrying = counts.retrying;
  progress.uncertain = queue.uncertain();
  let wake: (() => void) | undefined;
  let failure: unknown;
  async function ingest() {
    try {
      for await (const input of source) {
        if (options.signal?.aborted) break;
        const state = queue.admit(
          { ...input, method: settings.method },
          settings.overwrite,
        );
        if (state === "duplicate") continue;
        progress.total++;
        if (state !== "added") {
          progress.completed++;
          if (state === "skipped") progress.skipped++;
          else invalid(input.key);
        }
        wake?.();
      }
    } catch (error) {
      failure = error;
    } finally {
      progress.importing = false;
      wake?.();
    }
  }
  function invalid(key: string) {
    options.log?.({
      key,
      timestamp: new Date().toISOString(),
      duration_ms: 0,
      status: null,
      attempt: 0,
      error: "Invalid HTTP URL",
    });
  }
  const file = streaming
    ? fileSource(db, settings, queue, progress, invalid)
    : undefined;
  await using _counter = file
    ? countFile(db, settings.input!, progress)
    : undefined;
  const imported = file ? undefined : ingest();
  options.signal?.addEventListener("abort", () => wake?.(), { once: true });
  await using writer = batchWriter<Entry>(
    db,
    ({ result, outcome }) => queue.finish(result, outcome),
    () => console.error("Database write failed, retrying in 60 seconds"),
    ({ result }) => {
      const body = result.response?.body;
      if (body instanceof FileBody) body.dispose();
    },
  );
  async function* dispatch() {
    while (!options.signal?.aborted) {
      if (file?.needsBatch()) {
        await file.refill();
        continue;
      }
      if (queue.ready(Date.now())) {
        yield;
        continue;
      }
      if (!progress.active) await writer.flush();
      if (failure) throw failure;
      const due = queue.due();
      if (!progress.active && !progress.importing && due === null) return;
      if (!progress.active) progress.due = due;
      await new Promise<void>((resolve) => {
        const timer =
          due !== null && Number.isFinite(due)
            ? setTimeout(resolve, Math.max(0, due - Date.now()))
            : undefined;
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      wake = undefined;
      progress.due = null;
    }
  }
  await schedule(
    dispatch(),
    settings,
    async () => {
      const job = queue.take(Date.now());
      if (!job) return;
      progress.active++;
      if (job.attempt > 1) progress.retrying--;
      try {
        const request = renderRequest(
          job,
          { ...settings, method: job.method },
          Bun.env,
        );
        queue.policy.start(request, Date.now());
        const result = await options.send(request);
        const outcome = queue.policy.finish(result, Date.now());
        progress.measure(result.duration);
        if (outcome === "done") progress.completed++;
        else if (outcome === "uncertain") progress.uncertain++;
        else progress.retrying++;
        const status = result.response?.status ?? null;
        if (status === null || status >= 400)
          options.log?.({
            key: job.key,
            timestamp: new Date(result.timestamp).toISOString(),
            duration_ms: result.duration,
            status,
            attempt: job.attempt,
            error: result.error ?? "HTTP " + status,
          });
        await writer.push({ result, outcome });
      } finally {
        progress.active--;
        wake?.();
      }
    },
    {
      now: Date.now,
      sleep: (ms) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, Math.ceil(ms));
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        }),
    },
    options.signal,
  );
  if (!options.signal?.aborted) await imported;
}
