import { fileCheckpoint } from "./file-input.ts";
import { resumeSettings } from "./run-config.ts";
import { missingCredential } from "./requests.ts";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { openDatabase } from "./database.ts";
import { service } from "./service.ts";
import { importRun, savedRun } from "./persistent.ts";
import { Progress } from "./progress.ts";
import { runCollection, report } from "./foreground.ts";
import type { Settings } from "./config.ts";

export function registration(output: string, entry = Bun.main) {
  const command = [process.execPath];
  if (!/\$bunfs|~BUN[\\/]/.test(entry)) command.push(entry);
  return service(output, command);
}

export async function persist(
  settings: Settings,
  args: string[],
  stdin: AsyncIterable<string> | Iterable<string>,
) {
  const output = resolve(settings.output);
  {
    using writer = openDatabase(output + ".sqlite");
    const progress = new Progress();

    function update() {
      report(output, progress, "importing");
    }
    update();
    const timer = setInterval(update, 1000);
    try {
      await importRun(
        writer.db,
        { ...settings, output },
        args,
        stdin,
        (key) => {
          appendFileSync(
            output + ".errors.jsonl",
            JSON.stringify({
              key,
              timestamp: new Date().toISOString(),
              duration_ms: 0,
              status: null,
              attempt: 0,
              error: "Invalid HTTP URL",
            }) + "\n",
          );
        },
        (count) => {
          progress.imported = count;
        },
      );
      update();
    } finally {
      clearInterval(timer);
    }
  }
  await registration(output).install();
}

export async function worker(output: string) {
  using writer = openDatabase(output + ".sqlite");
  const run = savedRun(writer.db);
  if (!run) throw Error("No saved run");
  const progress = new Progress();
  const settings = await resumeSettings(output, run.requestId);
  if (settings.input) fileCheckpoint(writer.db, settings.input);
  const name = missingCredential(settings.headers);
  if (name) {
    progress.due = Date.now() + 60000;
    report(output, progress, "waiting");
    appendFileSync(
      output + ".errors.jsonl",
      JSON.stringify({
        timestamp: new Date().toISOString(),
        error: "Missing environment variable: " + name,
      }) + "\n",
    );
    // Let the service manager restart with a fresh environment in one minute.
    return 1;
  }
  await using _backup = settings.backup?.enabled
    ? await (await import("./backup.ts")).automaticBackup(writer.db, settings)
    : undefined;
  const status = await runCollection(writer.db, settings, [], progress);
  await registration(output).remove();
  if (status === "completed" && !progress.uncertain)
    writer.db.transaction(() =>
      writer.db.exec(
        "DELETE FROM persistent_run; DROP TABLE IF EXISTS file_input; DROP TABLE IF EXISTS file_seen; DROP TABLE IF EXISTS file_total;",
      ),
    )();
  return status === "interrupted" ? 130 : 0;
}
