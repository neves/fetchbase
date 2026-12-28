import { resolve } from "node:path";
import { existsSync, statSync } from "node:fs";
import type { Arguments } from "./arguments.ts";
import { loadSettings } from "./config.ts";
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
  const output = resolve(
    args.values.output ?? (await loadSettings(args)).output,
  );
  if (args.command === "status") return show(output, !!args.values.watch);
  const path = output + ".sqlite";
  if (!existsSync(path)) throw Error("No saved run");
  const svc = registration(output);
  if (args.command === "stop") {
    try {
      using writer = openDatabase(path);
      if (!savedRun(writer.db)) throw Error("No saved run");
      if (existsSync(svc.path)) await svc.remove();
      const progress = await Bun.file(output + ".json").json();
      await Bun.write(
        output + ".json",
        JSON.stringify({ ...progress, status: "paused" }, null, 2) + "\n",
      );
    } catch (error) {
      if (!(error instanceof DatabaseBusy)) throw error;
      await Bun.write(output + ".stop", "");
    }
    return;
  }
  {
    using writer = openDatabase(path);
    if (!savedRun(writer.db)) throw Error("No saved run");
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
