import * as fc from "fast-check";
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
  await fc.assert(
    fc.property(
      fc.nat(60000),
      fc.double({ min: 0, max: 1, noNaN: true }),
      async (base, random) => {
        const waits: number[] = [];
        await simulate(
          base,
          () => random,
          async (ms) => {
            waits.push(ms);
          },
        );
        if (base) {
          expect(waits).toHaveLength(1);
          expect(waits[0]).toBeCloseTo(base / 2 + base * random, 8);
        } else expect(waits).toEqual([]);
      },
    ),
    {
      examples: [
        [1000, 0],
        [1000, 1],
        [0, 1],
      ],
    },
  );
});

test("dispatch respects both per-worker availability and global spacing", () => {
  return fc.assert(
    fc.property(
      fc.nat(30),
      fc.integer({ min: 1, max: 6 }),
      fc.nat(500),
      fc.constantFrom(undefined, 1, 2, 5, 10, 100),
      async (count, parallel, delay, rps) => {
        let now = 0;
        const starts: number[] = [];
        const items = Array.from({ length: count }, (_, i) => i);
        await schedule(
          items,
          { parallel, delay, rps },
          async (i) => {
            expect(i).toBe(starts.length);
            const workerReady =
              i < parallel ? 0 : starts[i - parallel]! + delay;
            const rateReady = i && rps ? starts[i - 1]! + 1000 / rps : 0;
            expect(now).toBe(
              Math.max(workerReady, rateReady, starts.at(-1) ?? 0),
            );
            starts.push(now);
          },
          {
            now: () => now,
            sleep: async (ms) => {
              now += ms;
            },
          },
        );
        expect(starts).toHaveLength(count);
      },
    ),
  );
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
