// Only loaded by CLI tests that drive the one-second progress timer over IPC.
// Keep request deadlines, retry delays and SQLite timeouts on the real clock.
globalThis.setInterval = new Proxy(setInterval, {
  apply(target, self, args) {
    const [tick, delay] = args;
    if (delay !== 1000) return Reflect.apply(target, self, args);
    process.once("message", tick);
    process.channel!.unref();
    return Reflect.apply(target, self, [tick, 60_000]);
  },
});

// Let status --watch observe SIGINT without sleeping for a full second.
Bun.sleep = new Proxy(Bun.sleep, {
  apply(target, self, args) {
    return Reflect.apply(target, self, args[0] === 1000 ? [10] : args);
  },
});
