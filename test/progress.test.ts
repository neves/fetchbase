import * as fc from "fast-check";
import { test, expect } from "bun:test";
import { Progress, formatBytes, line } from "../src/progress.ts";

test("unknown totals, skipped keys, measured attempts and ETA", () => {
  const progress = new Progress(0);
  progress.total = 6;
  progress.skipped = 1;
  progress.completed = 2;
  progress.measure(80);
  progress.measure(120);
  const unknown = progress.snapshot(60000);
  expect(unknown).toMatchObject({
    total: null,
    percentage: null,
    eta_seconds: null,
    eta_human: null,
  });
  expect(line(unknown, 123)).toContain("2/?");
  progress.importing = false;
  const known = progress.snapshot(60000);
  expect(known).toMatchObject({
    total: 6,
    completed: 2,
    skipped: 1,
    pending: 4,
    min_duration_ms: 80,
    max_duration_ms: 120,
    avg_duration_ms: 100,
    elapsed_human: "0h 1m 0s",
    eta_seconds: 240,
    eta_human: "0h 4m 0s",
  });
  expect(line(known, 123)).toContain("33.33%");
  expect(line(known, 123)).toContain("123 B");
  progress.due = 65000;
  expect(line(progress.snapshot(60000), 123)).toContain("5s");
});

test("empty input has no pending work", () => {
  const progress = new Progress();
  progress.importing = false;
  expect(progress.snapshot()).toMatchObject({
    total: 0,
    percentage: 100,
    pending: 0,
  });
});

test("formats SQLite sizes across supported units", () => {
  expect(formatBytes(0)).toBe("0 B");
  expect(formatBytes(1024)).toBe("1.0 KB");
  expect(formatBytes(1024 ** 2)).toBe("1.0 MB");
  expect(formatBytes(1024 ** 3)).toBe("1.0 GB");
  expect(formatBytes(1024 ** 4)).toBe("1.0 TB");
  expect(formatBytes(1024 ** 5)).toBe("1024.0 TB");
});

test("formats elapsed and ETA with days while keeping the time of day", () => {
  const progress = new Progress(0);
  progress.importing = false;
  progress.total = 2;
  progress.completed = 1;
  const output = line(progress.snapshot(500_909_000), 0);
  expect(output.match(/05d19:08:29/g)).toHaveLength(2);
  expect(line(progress.snapshot(3_661_000), 0)).toContain("01:01:01");
});

test("import feedback shows nonblank inputs read and elapsed time before EOF", () => {
  const progress = new Progress(0);
  progress.imported = 1234;
  const snapshot = progress.snapshot(3000, "importing");
  expect(snapshot).toMatchObject({ imported: 1234, total: null });
  expect(line(snapshot, 0)).toContain("Importing: 1234 inputs in 0h 0m 3s");
});

test("progress accounts for each state and measures attempts independently of skips", () => {
  const count = fc.nat(500);
  return fc.assert(
    fc.property(
      fc.record({
        pending: count,
        active: count,
        retrying: count,
        uncertain: count,
        skipped: count,
      }),
      fc.array(fc.nat(60000)),
      fc.nat(500000),
      ({ pending, ...states }, durations, seconds) => {
        const progress = new Progress(0);
        Object.assign(progress, states);
        progress.completed = durations.length + states.skipped;
        progress.total =
          pending +
          states.active +
          states.retrying +
          states.uncertain +
          progress.completed;
        for (const ms of durations) progress.measure(ms);
        expect(progress.snapshot(seconds * 1000).eta_seconds).toBeNull();
        progress.importing = false;
        const stats = progress.snapshot(seconds * 1000);
        expect(stats.pending).toBe(pending);
        expect(stats.rps).toBe(seconds ? durations.length / seconds : 0);
        expect(stats.eta_seconds).toBe(
          durations.length
            ? Math.ceil(
                ((progress.total - progress.completed) * seconds) /
                  durations.length,
              )
            : null,
        );
        expect(stats.min_duration_ms).toBe(
          durations.length ? Math.min(...durations) : null,
        );
        expect(stats.max_duration_ms).toBe(
          durations.length ? Math.max(...durations) : null,
        );
        expect(stats.avg_duration_ms).toBe(
          durations.length
            ? Math.round(
                durations.reduce((a, b) => a + b, 0) / durations.length,
              )
            : null,
        );
      },
    ),
  );
});
