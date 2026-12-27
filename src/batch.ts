import type { Database } from "bun:sqlite";

export function batchWriter<T>(
  db: Database,
  write: (entry: T) => void,
  onError: (error: unknown) => void,
) {
  const pending: T[] = [];
  const commit = db.transaction(() => {
    for (const entry of pending) write(entry);
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retry: Promise<void> | undefined;

  async function flush(): Promise<void> {
    if (retry || !pending.length) return retry;
    clearTimeout(timer);
    try {
      commit();
      pending.length = 0;
    } catch (error) {
      onError(error);
      retry = new Promise<void>((resolve) => setTimeout(resolve, 60_000)).then(
        () => {
          retry = undefined;
          return flush();
        },
      );
      return retry;
    }
  }
  async function push(entry: T) {
    while (retry) await retry;
    pending.push(entry);
    if (pending.length === 1) timer = setTimeout(flush, 1000);
    if (pending.length >= 100) await flush();
  }
  return { push, flush, [Symbol.asyncDispose]: flush };
}
