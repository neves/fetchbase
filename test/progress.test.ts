import { test, expect } from "bun:test";
import { Progress, line } from "../src/progress.ts";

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
  expect(line(unknown)).toContain("2/?");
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
  expect(line(known)).toContain("33.33%");
  progress.due = 65000;
  expect(line(progress.snapshot(60000))).toContain("5s");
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
