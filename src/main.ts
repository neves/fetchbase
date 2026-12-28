#!/usr/bin/env bun
import { manage } from "./manage.ts";
import { persist, worker } from "./background.ts";
import { fstatSync } from "node:fs";
import { foreground } from "./foreground.ts";
import { DatabaseBusy } from "./database.ts";
import { version } from "../package.json";
import { argumentsFor } from "./arguments.ts";
import { loadSettings } from "./config.ts";

import { inputsFor, linesFromFile } from "./inputs.ts";
import { renderRequest, preview } from "./requests.ts";
import { schedule, simulate } from "./scheduler.ts";

const usage = `Usage: fetchbase [options] [URL ...]
       fetchbase [options] 'https://example.com/{}' [VALUE ...]

       fetchbase backup [s3://BUCKET/PREFIX] [-o NAME] [--endpoint URL] [--region REGION]
       fetchbase restore [s3://BUCKET/PREFIX] [--at ISO-TIME] [-o NAME] [--endpoint URL] [--region REGION]
       fetchbase status [--watch] [-o NAME]
       fetchbase stop [-o NAME]
       fetchbase resume [--retry-uncertain | --skip-uncertain] [-o NAME]

Read one input per line from stdin when no values are given.
Use -i, --input FILE to read values from a file instead of stdin.

  -c, --config FILE    Same as -o, with optional .toml suffix
  -o, --output NAME    Collection name or TOML path (default: fetchbase)
  -i, --input FILE     Read one input per line from FILE
  -H, --header K:V     Set a request header, repeatable
  -d, --data BODY      Set request body and default to POST
  -X, --method METHOD  Override the HTTP method
  -p, --parallel N     Concurrent requests (default: 1)
  -r, --rps N          Global request starts per second
  -D, --delay MS       Per-worker wait after each request
      --monitor-url URL     Send JSON progress to this HTTP(S) URL
      --monitor-interval S  Seconds between updates (default: 60)
      --monitor-method VERB POST (default), PUT or PATCH
  -f, --overwrite      Replace existing results
      --persist        Run in background, streaming -i files or saving stdin
  -n, --dry-run[=MS]   Preview without sending requests (default: 1000 ms)
  -h, --help           Show this help
  -v, --version        Print the version`;

try {
  if (Bun.argv[2] === "--worker") process.exit(await worker(Bun.argv[3]!));
  const args = argumentsFor(Bun.argv.slice(2));
  if (args.command === "version") console.log(version);
  else if (
    args.command === "help" ||
    (args.command === "collect" &&
      Bun.argv.length === 2 &&
      fstatSync(0).isCharacterDevice())
  )
    console.log(usage);
  else if (args.command === "backup" || args.command === "restore") {
    const { backupCommand } = await import("./backup.ts");
    await backupCommand(args);
  } else if (
    args.command === "status" ||
    args.command === "stop" ||
    args.command === "resume"
  )
    await manage(args);
  else {
    const settings = await loadSettings(args);
    const { dryRun } = settings;
    if (args.command === "collect" && dryRun !== undefined) {
      const seen = new Set<string>();
      async function* unique() {
        for await (const input of inputsFor(
          settings,
          args.inputs,
          settings.input ? linesFromFile(settings.input) : console,
        )) {
          if (seen.has(input.key)) continue;
          seen.add(input.key);
          yield input;
        }
      }
      await schedule(unique(), settings, async (input) => {
        console.log(preview(renderRequest(input, settings)));
        await simulate(dryRun);
      });
    } else if (args.command === "collect" && settings.persist) {
      await persist(settings, args.inputs, console);
    } else if (args.command === "collect") {
      if (
        await foreground(
          settings,
          inputsFor(
            settings,
            args.inputs,
            settings.input ? linesFromFile(settings.input) : console,
          ),
        )
      )
        process.exit(130);
    } else
      throw new Error(
        `${args.command} is not available in this development build`,
      );
  }
} catch (error) {
  console.error("fetchbase:", (error as Error).message);
  process.exitCode = error instanceof DatabaseBusy ? 3 : 2;
}
