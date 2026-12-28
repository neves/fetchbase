import { resolve } from "node:path";
import { existsSync, statSync, rmSync } from "node:fs";
import type { Arguments } from "./arguments.ts";
import { fileCheckpoint } from "./file-input.ts";
import { resumeSettings } from "./run-config.ts";
import { collectionBase } from "./config.ts";
import { registration } from "./background.ts";
import { DatabaseBusy, openDatabase } from "./database.ts";
import { savedRun } from "./persistent.ts";
import { heading, line } from "./progress.ts";
import { workQueue } from "./queue.ts";

async function show(base: string, watch: boolean) {
  const file = Bun.file(base + ".json");
  if (!watch) {
    console.log(await file.text());
    return;
  }
  let watching = true;
  function close() {
    watching = false;
  }
  process.once("SIGINT", close);
  console.error(heading);
  while (watching) {
    const snapshot = await Bun.file(base + ".json").json();
    process.stderr.write(
      "\r" +
        line(snapshot, statSync(base + ".sqlite").size) +
        " " +
        snapshot.status +
        " uncertain " +
        snapshot.uncertain +
        "\x1b[K",
    );
    await Bun.sleep(1000);
  }
}

export async function manage(args: Arguments) {
  const output = resolve(collectionBase(args.values));
  if (args.command === "status") return show(output, !!args.values.watch);
  const path = output + ".sqlite";
  if (!existsSync(path)) throw Error("No saved run");
  const svc = registration(output);
  if (args.command === "stop") {
    const marker = output + ".stop";
    let requested = false;
    let lock;
    try {
      lock = openDatabase(path);
    } catch (error) {
      if (!(error instanceof DatabaseBusy)) throw error;
      requested = true;
      await Bun.write(marker, "");
      // The worker holds this lock through the final report and service removal.
      lock = openDatabase(path, true);
    }
    using writer = lock;
    if (requested) {
      rmSync(marker, { force: true });
      if (!existsSync(svc.path)) return;
    }
    if (!savedRun(writer.db)) throw Error("No saved run");
    if (existsSync(svc.path)) await svc.remove(true);
    const progress = await Bun.file(output + ".json").json();
    await Bun.write(
      output + ".json",
      JSON.stringify({ ...progress, status: "paused" }, null, 2) + "\n",
    );
    return;
  }
  {
    using writer = openDatabase(path);
    const run = savedRun(writer.db);
    if (!run) throw Error("No saved run");
    const settings = await resumeSettings(output, run.requestId);
    if (settings.input)
      fileCheckpoint(
        writer.db,
        settings.input,
        args.values["retry-uncertain"]
          ? "retry"
          : args.values["skip-uncertain"]
            ? "skip"
            : undefined,
      );
    workQueue(writer.db);
    if (args.values["retry-uncertain"])
      writer.db.run(
        "UPDATE work SET state='retry',due=0 WHERE state='uncertain'",
      );
    if (args.values["skip-uncertain"])
      writer.db.run("DELETE FROM work WHERE state='uncertain'");
  }
  await svc.install();
}
