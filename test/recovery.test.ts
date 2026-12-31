import * as fc from "fast-check";
import { jest, test, expect } from "bun:test";
import { recovery } from "../src/recovery.ts";
import { renderRequest } from "../src/requests.ts";
import { Database } from "bun:sqlite";
import { collect } from "../src/collect.ts";
import { loadSettings } from "../src/config.ts";
import { argumentsFor } from "../src/arguments.ts";
import { capture } from "../src/http.ts";

function attempt(
  method: string,
  status: number | string,
  headers: Record<string, string> = {},
) {
  const url = "https://example.test/a";
  return {
    timestamp: 0,
    duration: 10,
    ip: null,
    request: renderRequest(
      { key: url, url },
      { method, headers: {}, data: undefined },
    ),
    error: typeof status === "string" ? status : null,
    response:
      typeof status === "number"
        ? { url, status, headers: new Headers(headers), body: Buffer.alloc(0) }
        : null,
  };
}

test("pre-send failures retry indefinitely, but lost submissions are uncertain", () => {
  const policy = recovery();
  for (const method of ["POST", "PATCH"]) {
    for (const error of ["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"])
      expect(policy.finish(attempt(method, error), 100)).toBe(60100);
    for (const error of ["Timeout", "ECONNRESET"])
      expect(policy.finish(attempt(method, error), 100)).toBe("uncertain");
  }
  for (const error of ["Timeout", "ECONNRESET", 500, 502]) {
    expect(policy.finish(attempt("GET", error), 100)).toBe(60100);
  }
  for (const status of [200, 403, 404])
    expect(policy.finish(attempt("GET", status), 100)).toBe("done");
});

test("pauses one origin, serializes probes and ignores late successes from before the pause", () => {
  const p = recovery();
  const url = "https://example.test/a";
  const old = attempt("GET", 200);
  p.start(old.request, 0);
  expect(p.finish(attempt("GET", 429, { "Retry-After": "120" }), 100)).toBe(
    120100,
  );
  p.finish(old, 200);
  expect(p.available(url)).toBe(120100);
  expect(p.available("http://example.test/b")).toBe(0);
  const probe = attempt("GET", 503);
  p.start(probe.request, 0);
  expect(p.available(url)).toBe(Infinity);
  expect(p.finish(probe, 120200)).toBe(180200);
  const lost = attempt("GET", "Timeout");
  p.start(lost.request, 0);
  p.finish(lost, 180300);
  expect(p.available(url)).toBe(240300);
  const ok = attempt("GET", 200);
  p.start(ok.request, 0);
  p.finish(ok, 240400);
  expect(p.available(url)).toBe(0);
});

test("honors HTTP dates, relative resets and Unix reset timestamps before exhaustion", () => {
  const p = recovery();
  const url = "https://example.test/a";
  const now = 1700000000000;
  expect(
    p.finish(
      attempt("GET", 429, {
        "retry-after": new Date(now + 90000).toUTCString(),
      }),
      now,
    ),
  ).toBe(now + 90000);

  return fc.assert(
    fc.property(
      fc.integer({ min: 1, max: 86400 }),
      fc.nat(1000),
      (seconds, remaining) => {
        const spacing = Math.ceil((seconds * 1000) / Math.max(1, remaining));
        for (const prefix of ["", "X-"]) {
          for (const reset of [seconds, now / 1000 + seconds]) {
            const q = recovery();
            const r = attempt("GET", 200, {
              [prefix + "RateLimit-Remaining"]: String(remaining),
              [prefix + "RateLimit-Reset"]: String(reset),
            });
            expect(q.finish(r, now)).toBe("done");
            expect(q.available(url)).toBe(now + spacing);
            q.start(r.request, now + spacing);
            expect(q.available(url)).toBe(now + 2 * spacing);
          }
        }
      },
    ),
    {
      examples: [
        [10, 2],
        [1, 0],
      ],
    },
  );
});

test("only throttling responses pause the origin and retries honor the longer deadline", () => {
  const now = 1700000000000;
  return fc.assert(
    fc.property(
      fc.oneof(fc.integer({ min: 200, max: 599 }), fc.constantFrom(429, 503)),
      fc.nat(300),
      (status, seconds) => {
        const paused = status === 429 || status === 503;
        const deadline = now + 1000 * Math.max(60, seconds);
        for (const value of [
          String(seconds),
          new Date(now + seconds * 1000).toUTCString(),
        ]) {
          const policy = recovery();
          const response = attempt("GET", status, { "Retry-After": value });
          expect(policy.finish(response, now)).toBe(
            paused || status >= 500 ? deadline : "done",
          );
          expect(policy.available(response.request.target.href)).toBe(
            paused ? deadline : 0,
          );
        }
      },
    ),
    {
      examples: [
        [429, 1],
        [503, 120],
        [500, 90],
        [404, 80],
      ],
    },
  );
});

test("a failed commit and a lost POST never resend the submission, other keys still finish", async () => {
  using db = new Database(":memory:");
  const settings = await loadSettings(argumentsFor(["-X", "POST"]));
  const inputs = ["lost", "ok"].map((key) => ({
    key,
    url: "https://example.test/" + key,
  }));
  const sent: string[] = [];
  let fails = 0;
  db.function("fail_once", () => {
    if (!fails++) throw Error("disk full");
    return 1;
  });
  const send = async (request: ReturnType<typeof renderRequest>) => {
    db.run(
      "CREATE TRIGGER IF NOT EXISTS fail BEFORE INSERT ON exchanges BEGIN SELECT fail_once(); END",
    );
    sent.push(request.key);
    return {
      ...attempt("POST", request.key === "lost" ? "ECONNRESET" : 200),
      request,
    };
  };
  jest.useFakeTimers();
  try {
    const run = collect(db, settings, inputs, { send });
    await jest.advanceTimersByTimeAsync(61000);
    await run;
    expect(fails).toBe(3);
    await collect(db, settings, inputs, { send });
    expect(sent).toEqual(["lost", "ok"]);
    expect(db.query("select key,state from work").all()).toEqual([
      { key: "lost", state: "uncertain" },
    ]);
    expect(
      db.query("select status from requests where key='ok'").get(),
    ).toEqual({ status: 200 });
  } finally {
    jest.useRealTimers();
  }
});

test("due retries use the same pacing as fresh inputs and a blocked host does not stall another", async () => {
  using db = new Database(":memory:");
  const settings = await loadSettings(argumentsFor(["-p", "2", "-r", "10"]));
  const inputs = ["a", "b", "c", "other"].map((key) => ({
    key,
    url: "https://" + (key === "other" ? "other" : "example") + ".test/" + key,
  }));
  jest.useFakeTimers();
  try {
    const start = Date.now();
    const sent: [string, number][] = [];
    const run = collect(db, settings, inputs, {
      async send(request) {
        sent.push([request.key, Date.now() - start]);
        if (sent.length === 1) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          return {
            ...attempt("GET", 503, { "retry-after": "invalid" }),
            request,
          };
        }
        if (sent.length === 3)
          await new Promise((resolve) => setTimeout(resolve, 300));
        return { ...attempt("GET", 200), request };
      },
    });
    await jest.advanceTimersByTimeAsync(65000);
    await run;
    expect(sent).toEqual([
      ["a", 0],
      ["other", 100],
      ["a", 60020],
      ["b", 60320],
      ["c", 60420],
    ]);
  } finally {
    jest.useRealTimers();
  }
});

test("reports a broken input stream", async () => {
  using db = new Database(":memory:");
  const settings = await loadSettings(argumentsFor([]));
  function broken() {
    return new ReadableStream<never>({
      start(controller) {
        controller.error(Error("broken input"));
      },
    });
  }
  await expect(
    collect(db, settings, broken(), { send: async () => attempt("GET", 200) }),
  ).rejects.toThrow("broken input");
});

test("a socket closed after POST is uncertain and a large successful response commits", async () => {
  using db = new Database(":memory:");
  const settings = await loadSettings(argumentsFor(["-d", "posted"]));
  let hits = 0;
  const broken = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket) {
        hits++;
        socket.end();
      },
    },
  });
  using good = Bun.serve({
    port: 0,
    fetch: () => new Response(Buffer.alloc(3 * 1024 * 1024)),
  });
  const inputs = [
    { key: "lost", url: "http://127.0.0.1:" + broken.port },
    { key: "ok", url: good.url.href },
  ];
  try {
    await collect(db, settings, inputs, { send: (r) => capture(r, null) });
    expect(hits).toBe(1);
    expect(db.query("select key,state from work").all()).toEqual([
      { key: "lost", state: "uncertain" },
    ]);
    expect(
      db
        .query(
          "select length(response_body) as bytes from requests where key='ok'",
        )
        .get(),
    ).toEqual({ bytes: 3145728 });
  } finally {
    broken.stop(true);
  }
});

test("a newly paused origin is checked again after waiting for a rate slot", async () => {
  using db = new Database(":memory:");
  const settings = await loadSettings(argumentsFor(["-p", "2", "-r", "10"]));
  const inputs = ["a", "b"].map((key) => ({
    key,
    url: "https://example.test/" + key,
  }));
  jest.useFakeTimers();
  try {
    const times: number[] = [];
    const run = collect(db, settings, inputs, {
      async send(request) {
        times.push(Date.now());
        if (times.length === 1)
          await new Promise((resolve) => setTimeout(resolve, 10));
        return { ...attempt("GET", times.length === 1 ? 429 : 200), request };
      },
    });
    await jest.advanceTimersByTimeAsync(65000);
    await run;
    expect(times.map((t) => t - times[0]!)).toEqual([0, 60010, 60110]);
  } finally {
    jest.useRealTimers();
  }
});

test("an interrupted input stream cannot add more work", async () => {
  using db = new Database(":memory:");
  const stop = new AbortController();
  const settings = await loadSettings(argumentsFor([]));
  async function* inputs() {
    stop.abort();
    yield { key: "late", url: "https://example.test/late" };
  }
  await collect(db, settings, inputs(), {
    signal: stop.signal,
    send: async () => attempt("GET", 200),
  });
  expect(db.query("select * from work").all()).toEqual([]);
});

test("connectivity failures pause only the affected origin for 60 seconds per failed probe", () => {
  for (const error of [
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ENOTFOUND",
    "EAI_AGAIN",
    "ECONNREFUSED",
  ]) {
    const p = recovery();
    const url = "https://example.test/b";
    expect(p.finish(attempt("GET", error), 100)).toBe(60100);
    expect(p.available(url)).toBe(60100);
    expect(p.available("https://other.test/a")).toBe(0);
    p.finish(attempt("GET", error), 500);
    expect(p.available(url)).toBe(60100);
    const failed = attempt("GET", error);
    p.start(failed.request, 60100);
    expect(p.available(url)).toBe(Infinity);
    p.finish(failed, 60200);
    expect(p.available(url)).toBe(120200);
    const ok = attempt("GET", 200);
    p.start(ok.request, 120200);
    p.finish(ok, 120300);
    expect(p.available(url)).toBe(0);
  }
});

test("request failures stay local and unreachable submissions remain uncertain", () => {
  const p = recovery();
  const url = "https://example.test/b";
  p.finish(attempt("GET", "ECONNRESET"), 0);
  expect(p.available(url)).toBe(0);
  expect(p.finish(attempt("POST", "EHOSTUNREACH"), 10)).toBe("uncertain");
  expect(p.available(url)).toBe(60010);
});
