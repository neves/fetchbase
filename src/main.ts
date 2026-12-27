import { version } from "../package.json";

const args = Bun.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) {
  console.log(version);
} else {
  console.log("Usage: fetchbase [--version]");
}
