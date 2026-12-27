import type { Settings } from "./config.ts";

export const realClock = {
  now: () => performance.now(),
  sleep: (ms: number) => Bun.sleep(Math.ceil(ms)),
};

type Limits = Pick<Settings, "parallel" | "delay" | "rps">;

export async function schedule<T>(
  source: Iterable<T> | AsyncIterable<T>,
  limits: Limits,
  run: (item: T) => Promise<void>,
  clock = realClock,
  signal?: AbortSignal,
) {
  let nextStart = 0;
  const available: number[] = [];
  let active = 0;
  let completed = Promise.withResolvers<void>();
  let failure: unknown;
  async function start(item: T) {
    active++;
    try {
      await run(item);
    } catch (error) {
      failure = error;
    } finally {
      active--;
      available.push(clock.now() + limits.delay);
      completed.resolve();
      completed = Promise.withResolvers<void>();
    }
  }
  try {
    for await (const item of source) {
      if (active === limits.parallel) await completed.promise;
      const ready =
        active + available.length < limits.parallel ? 0 : available.shift()!;
      const due = Math.max(ready, nextStart);
      while (!signal?.aborted && clock.now() < due)
        await clock.sleep(due - clock.now());
      if (signal?.aborted) break;
      if (failure) throw failure;
      nextStart = clock.now() + (limits.rps ? 1000 / limits.rps : 0);
      void start(item);
    }
  } finally {
    while (active) await completed.promise;
  }
  if (failure) throw failure;
}

export async function simulate(
  base: number,
  random = Math.random,
  sleep = realClock.sleep,
) {
  if (base) await sleep(base * (0.5 + random()));
}
