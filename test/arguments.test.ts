import * as fc from "fast-check";
import { expect, test } from "bun:test";
import { argumentsFor } from "../src/arguments.ts";

test("treats dry-run duration as optional without consuming inputs", () => {
  return fc.assert(
    fc.property(
      fc.webUrl(),
      fc.nat(),
      fc.array(
        fc.oneof(
          fc.string(),
          fc.constantFrom("-n", "--dry-run", "status", "--", "--help"),
        ),
      ),
      (url, duration, tail) => {
        for (const flag of ["-n", "--dry-run", "--dry-run=" + duration]) {
          expect(argumentsFor([flag, url, "--", ...tail])).toMatchObject({
            command: "collect",
            inputs: [url, ...tail],
            values: {
              "dry-run": flag.includes("=") ? String(duration) : "1000",
            },
          });
        }
      },
    ),
    { examples: [["https://test.local/", 0, ["-n", "--dry-run", "status"]]] },
  );
});
test("accepts short and long input selectors", () => {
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

test("management commands accept only their own flags in either position", () => {
  return fc.assert(
    fc.property(
      fc.constantFrom("status", "stop", "resume"),
      fc.constantFrom(
        "--watch",
        "--retry-uncertain",
        "--skip-uncertain",
        "--persist",
      ),
      fc.boolean(),
      (command, flag, before) => {
        const parse = () =>
          argumentsFor(before ? [flag, command] : [command, flag]);
        const allowed =
          command === "status"
            ? flag === "--watch"
            : command === "resume" && flag.endsWith("-uncertain");
        if (allowed)
          expect(parse()).toMatchObject({
            command,
            values: { [flag.slice(2)]: true },
          });
        else expect(parse).toThrow("Invalid option for " + command);
      },
    ),
  );
});
