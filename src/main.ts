import { version } from "../package.json";
import { argumentsFor } from "./arguments.ts";

try {
  const { command, inputs } = argumentsFor(Bun.argv.slice(2));
  if (command === "version") console.log(version);
  else if (
    command === "help" ||
    (command === "collect" && inputs.length === 0)
  ) {
    console.log("Usage: fetchbase [--version]");
  } else
    throw new Error(`${command} is not available in this development build`);
} catch (error) {
  console.error("fetchbase:", (error as Error).message);
  process.exitCode = 2;
}
