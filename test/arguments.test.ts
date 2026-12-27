import { expect, test } from "bun:test";
import { argumentsFor } from "../src/arguments.ts";

test("treats dry-run duration as optional without consuming inputs", () => {
  const url = "https://test.local/";
  expect(argumentsFor(["--dry-run", url])).toMatchObject({
    command: "collect",
    inputs: [url],
    values: { "dry-run": "1000" },
  });
  expect(argumentsFor(["-n", url]).values["dry-run"]).toBe("1000");
  expect(argumentsFor(["--dry-run=0", url, "--", "-n"]).inputs).toEqual([
    url,
    "-n",
  ]);
  expect(argumentsFor(["--dry-run=0"]).values["dry-run"]).toBe("0");
  expect(argumentsFor(["-i", "values.txt"]).values.input).toBe("values.txt");
  expect(argumentsFor(["--input=values.txt"]).values.input).toBe("values.txt");
});
test("applies flags only to their supported commands", () => {
  expect(argumentsFor(["-h"]).command).toBe("help");
  expect(argumentsFor(["-v"]).command).toBe("version");
  expect(argumentsFor(["--upgrade"]).command).toBe("upgrade");
  expect(argumentsFor(["status", "-o", "a", "--watch"]).command).toBe("status");
  expect(argumentsFor(["stop"]).command).toBe("stop");
  expect(argumentsFor(["resume", "--retry-uncertain"]).command).toBe("resume");
  expect(argumentsFor(["resume", "--skip-uncertain"]).command).toBe("resume");
  expect(argumentsFor(["-H", "a: b", "-H", "c: d"]).values.header).toEqual([
    "a: b",
    "c: d",
  ]);
  expect(argumentsFor(["--", "status"]).inputs).toEqual(["status"]);
});
for (const args of [
  ["--unknown"],
  ["-o"],
  ["--watch"],
  ["--skip-uncertain"],
  ["stop", "--watch"],
  ["status", "url"],
  ["resume", "--retry-uncertain", "--skip-uncertain"],
  ["--persist", "--dry-run"],
  ["resume", "-p", "3"],
  ["--upgrade", "url"],
  ["-i", "values.txt", "first", "second"],
])
  test(`rejects ${args.join(" ")}`, () => {
    expect(() => argumentsFor(args)).toThrow();
  });
