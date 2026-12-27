import { expect, test, jest } from "bun:test";
import { schedule, simulate } from "../src/scheduler.ts";

test("worker delay follows completion and starts respect the global rate", async () => {
  jest.useFakeTimers();
  try {
    const start = Date.now();
    const timeline: number[] = [];
    const clock = {
      now: Date.now,
      sleep: (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
    };
    const run = schedule(
      [300, 100, 50, 10],
      { parallel: 2, rps: 10, delay: 200 },
      async (ms) => {
        timeline.push(Date.now() - start);
        await clock.sleep(ms);
      },
      clock,
    );
    await jest.advanceTimersByTimeAsync(1000);
    await run;
    expect(timeline).toEqual([0, 100, 400, 500]);
  } finally {
    jest.useRealTimers();
  }
});

test("simulation ranges from half to one and a half times the base and zero is immediate", async () => {
  const waits: number[] = [];
  const sleep = async (ms: number) => {
    waits.push(ms);
  };
  await simulate(1000, () => 0, sleep);
  await simulate(1000, () => 1, sleep);
  await simulate(0, () => 1, sleep);
  expect(waits).toEqual([500, 1500]);
});

test("a worker failure stops dispatch and drains other workers", async () => {
  for (const items of [
    [1, 2, 3],
    [1, 2],
  ]) {
    const seen: number[] = [];
    await expect(
      schedule(items, { parallel: 2, rps: undefined, delay: 0 }, async (n) => {
        seen.push(n);
        if (n === 1) throw Error("failed");
      }),
    ).rejects.toThrow("failed");
    expect(seen).toEqual([1]);
  }
  await expect(
    schedule([1], { parallel: 1, rps: undefined, delay: 0 }, async () => {
      throw Error("last");
    }),
  ).rejects.toThrow("last");
});
