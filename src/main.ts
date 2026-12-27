import { version } from "../package.json";
import { argumentsFor } from "./arguments.ts";
import { loadSettings } from "./config.ts";

const usage = `Usage: fetchbase [options] [URL ...]
       fetchbase [options] 'https://example.com/{}' [VALUE ...]

Read one input per line from stdin when no values are given.

  -c, --config FILE    Read settings from FILE (default: fetchbase.toml)
  -o, --output NAME    Base name for data and logs (default: fetchbase)
  -H, --header K:V     Set a request header, repeatable
  -d, --data BODY      Set request body and default to POST
  -X, --method METHOD  Override the HTTP method
  -p, --parallel N     Concurrent requests (default: 1)
  -r, --rps N          Global request starts per second
  -D, --delay MS       Per-worker wait after each request
  -f, --overwrite      Replace existing results
  -n, --dry-run[=MS]   Preview without sending requests (default: 1000 ms)
  -h, --help           Show this help
  -v, --version        Print the version`;

try {
  const args = argumentsFor(Bun.argv.slice(2));
  if (args.command === "version") console.log(version);
  else if (
    args.command === "help" ||
    (args.command === "collect" && Bun.argv.length === 2)
  )
    console.log(usage);
  else {
    await loadSettings(args);
    throw new Error(
      `${args.command} is not available in this development build`,
    );
  }
} catch (error) {
  console.error("fetchbase:", (error as Error).message);
  process.exitCode = 2;
}
