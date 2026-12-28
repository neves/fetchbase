import * as fc from "fast-check";
import { chmodSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { test, expect } from "bun:test";
import { join } from "node:path";
import { formatBytes } from "../src/progress.ts";
import { Database } from "bun:sqlite";

function command(...options: string[]) {
  const preload = Bun.env.FETCHBASE_COVERAGE
    ? ["--preload", join(import.meta.dir, "../scripts/instrument.ts")]
    : [];
  return [
    process.execPath,
    ...preload,
    ...options,
    join(import.meta.dir, "../src/main.ts"),
  ];
}

test("--input reads the file and takes precedence over stdin", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "input-file-"));
  const path = join(cwd, "values.txt");
  try {
    await fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom(" a ", "b", " ", "", "é", "a/b", "?", "#", "$&"),
          { minLength: 1, maxLength: 15 },
        ),
        async (lines) => {
          await Bun.write(path, lines.join("\n") + "\n");
          const proc = Bun.spawnSync(
            [
              ...command(),
              "--dry-run=0",
              "-i",
              path,
              "https://example.test/{}",
            ],
            { cwd, stdin: Buffer.from("ignored\n") },
          );
          expect(proc.exitCode, proc.stderr.toString()).toBe(0);
          const keys = new Set(lines.map((s) => s.trim()).filter(Boolean));
          const requests: string[] =
            proc.stdout.toString().match(/^GET .+$/gm) ?? [];
          expect(requests).toEqual(
            [...keys].map(
              (key) => "GET /" + encodeURIComponent(key) + " HTTP/1.1",
            ),
          );
        },
      ),
      { numRuns: 10, examples: [[[" a ", "a", "b"]], [[""]]] },
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "--persist -i registers the absolute file path without importing any rows",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "input-persist-"));
    const path = join(cwd, "values.txt");
    try {
      await Bun.write(path, "a\nb\n");
      const manager = join(cwd, "systemctl");
      await Bun.write(manager, '#!/bin/sh\necho "$@" >> commands\n');
      chmodSync(manager, 0o755);
      const proc = Bun.spawn(
        [
          ...command(),
          "--persist",
          "-o",
          "data",
          "-i",
          "values.txt",
          "https://example.test/{}",
        ],
        {
          cwd,
          env: { ...Bun.env, HOME: cwd, PATH: cwd },
          stdin: "ignore",
          stderr: "pipe",
        },
      );
      expect(await proc.exited).toBe(0);
      expect(await Bun.file(join(cwd, "commands")).text()).toContain(
        "--user enable --now fetchbase-",
      );
      const db = new Database(join(cwd, "data.sqlite"));
      try {
        expect(db.query("select key from work").all()).toEqual([]);
        expect(
          Bun.TOML.parse(await Bun.file(join(cwd, "data.toml")).text()),
        ).toMatchObject({ input: path });
        expect(db.query("select offset,size from file_input").get()).toEqual({
          offset: 0,
          size: 4,
        });
        await Bun.write(path, "changed\n");
        for (const args of [
          ["resume", "-o", "data"],
          ["--worker", join(cwd, "data")],
        ]) {
          const launch = Bun.spawn([...command(), ...args], {
            cwd,
            env: { ...Bun.env, HOME: cwd, PATH: cwd },
            stderr: "pipe",
          });
          expect(await launch.exited).toBe(2);
          expect(await new Response(launch.stderr).text()).toContain(
            "Input file changed",
          );
        }
      } finally {
        db.close();
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test("a file input can collect directly from a fixed URL", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "input-fixed-url-"));
  const path = join(cwd, "values.txt");
  using server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  try {
    await Bun.write(path, `${server.url.href}\n`);
    const proc = Bun.spawn([...command(), "-o", "data", "-i", path], {
      cwd,
      stdin: "ignore",
      stderr: "pipe",
    });
    expect(await proc.exited).toBe(0);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function cli(...args: string[]) {
  return Bun.spawnSync([...command(), ...args]);
}

test("prints the release version without starting a collection", () => {
  const run = cli("--version");
  expect(run.stdout.toString()).toBe("0.0.8\n");
  expect(run.stderr.toString()).toBe("");
  expect(run.exitCode).toBe(0);
});

test("shows usage without arguments", () => {
  const run = cli();
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toContain("Usage: fetchbase");
});

test("rejects invalid options with exit code 2", () => {
  const run = cli("--unknown");
  expect(run.exitCode).toBe(2);
  expect(run.stderr.toString()).toContain("unknown");
});
test("reports unsupported operations without sending requests", () => {
  expect(cli("status").exitCode).toBe(2);
  expect(cli("--upgrade").exitCode).toBe(2);
  expect(cli("--help").stdout.toString()).toContain("Usage:");
}, 15000);

test("validates option values before collecting", () => {
  const run = cli("-p", "0");
  expect(run.exitCode).toBe(2);
  expect(run.stderr.toString()).toContain("parallel");
});

test("dry runs preview each stdin key once without traffic or output files", async () => {
  let hits = 0;
  using server = Bun.serve({
    port: 0,
    fetch() {
      hits++;
      return new Response();
    },
  });
  const cwd = mkdtempSync(join(tmpdir(), "dry-"));
  try {
    const proc = Bun.spawn(
      [
        ...command(),
        "--dry-run=0",
        "--monitor-url",
        server.url + "status",
        "-H",
        "Authorization: secret",
        server.url + "{}",
      ],
      { cwd, stdin: Buffer.from(" a \na\nb\n"), stderr: "pipe" },
    );
    expect(await proc.exited).toBe(0);
    const output = await new Response(proc.stdout).text();
    expect(output.match(/^GET .+$/gm)).toEqual([
      "GET /a HTTP/1.1",
      "GET /b HTTP/1.1",
    ]);
    expect(output).toContain("authorization: [redacted]");
    expect(output).not.toContain("secret");
    expect(hits).toBe(0);
    expect(readdirSync(cwd)).toEqual([]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a nonzero dry run simulates the request and prints its body", () => {
  const run = cli(
    "--dry-run=2",
    "-d",
    "value={}",
    "https://example.test",
    "hello",
  );
  expect(run.exitCode).toBe(0);
  expect(run.stdout.toString()).toContain("value=hello");
});

function launch(cwd: string, ip: string, ...args: string[]) {
  return Bun.spawn([...command(), ...args], {
    cwd,
    env: { ...Bun.env, FETCHBASE_IP_URL: ip },
    stderr: "pipe",
    stdin: "pipe",
  });
}
test("foreground collection logs permanent errors, skips duplicates and saves a final snapshot", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "foreground-"));
  using server = Bun.serve({
    port: 0,
    fetch(req) {
      if (req.url.endsWith("/ip")) return new Response("192.0.2.1");
      return new Response("missing", { status: 404 });
    },
  });
  try {
    const proc = launch(
      cwd,
      server.url + "ip",
      "-H",
      "Authorization: secret",
      "-o",
      "custom",
      server.url.href,
      server.url.href,
      "ftp://bad",
    );
    expect(await proc.exited).toBe(0);
    expect(await new Response(proc.stdout).text()).toBe("");
    expect(await new Response(proc.stderr).text()).toContain("COMPLETED/TOTAL");
    const snapshot = Bun.file(join(cwd, "custom.json"));
    expect((await snapshot.text()).startsWith('{\n  "timestamp"')).toBe(true);
    const status = await snapshot.json();
    expect(status).toMatchObject({
      status: "completed",
      completed: 2,
      total: 2,
      skipped: 0,
      sqlite_size_bytes: expect.any(Number),
      sqlite_size: expect.any(String),
    });
    expect(status.sqlite_size).toBe(formatBytes(status.sqlite_size_bytes));
    const errors = await Bun.file(join(cwd, "custom.errors.jsonl")).text();
    expect(errors).not.toContain("secret");
    const logs = errors
      .trim()
      .split("\n")
      .map((s) => JSON.parse(s));
    expect(logs).toHaveLength(2);
    expect(logs).toContainEqual(
      expect.objectContaining({
        status: 404,
        attempt: 1,
        key: server.url.href,
      }),
    );
    const next = launch(
      cwd,
      server.url + "ip",
      "-o",
      "custom",
      server.url.href,
    );
    expect(await next.exited).toBe(0);
    expect(await snapshot.json()).toMatchObject({
      completed: 1,
      total: 1,
      skipped: 1,
      percentage: 100,
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

function timedCli(cwd: string, ip: string, ...args: string[]) {
  return Bun.spawn(
    [...command("--preload", join(import.meta.dir, "cli-clock.ts")), ...args],
    {
      cwd,
      env: { ...Bun.env, HOME: cwd, PATH: cwd, FETCHBASE_IP_URL: ip },
      stderr: "pipe",
      ipc() {},
    },
  );
}

async function waitForFile(path: string, present = true) {
  const deadline = performance.now() + 3000;
  while ((await Bun.file(path).exists()) !== present) {
    if (performance.now() > deadline)
      throw Error(
        "Timed out waiting for " +
          path +
          (present ? " to appear" : " to disappear"),
      );
    await Bun.sleep(5);
  }
}

test("Ctrl+C cancels waits, reports interrupted and preserves retry work", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "interrupt-"));
  using server = Bun.serve({
    port: 0,
    fetch: (req) =>
      req.url.endsWith("ip")
        ? new Response("192.0.2.1")
        : new Response("later", { status: 503 }),
  });
  await using proc = timedCli(cwd, server.url + "ip", server.url.href);
  try {
    await waitForFile(join(cwd, "fetchbase.errors.jsonl"));
    proc.send("tick");
    const reader = proc.stderr.getReader();
    let output = "";
    while (!output.includes("retry in")) {
      const { done, value } = await reader.read();
      if (done) throw Error(output);
      output += new TextDecoder().decode(value);
    }
    const lock = Bun.spawnSync([...command(), server.url.href], { cwd });
    expect(lock.exitCode).toBe(3);
    const snapshot = Bun.file(join(cwd, "fetchbase.json"));
    expect(await snapshot.json()).toMatchObject({
      status: "waiting",
      retrying: 1,
    });
    proc.kill("SIGINT");
    expect(await proc.exited).toBe(130);
    expect(await snapshot.json()).toMatchObject({
      status: "interrupted",
      retrying: 1,
      completed: 0,
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Ctrl+C drains an active request, a second signal forces exit", async () => {
  for (const force of [false, true]) {
    const cwd = mkdtempSync(join(tmpdir(), "drain-"));
    const active = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    using server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.url.endsWith("ip")) return new Response("192.0.2.1");
        active.resolve();
        await release.promise;
        return new Response("done");
      },
    });
    await using proc = launch(
      cwd,
      server.url + "ip",
      server.url + "{}",
      "a",
      "b",
    );
    try {
      await active.promise;
      proc.kill("SIGINT");
      await Bun.sleep(80);
      if (force) proc.kill("SIGINT");
      else release.resolve();
      expect(await proc.exited).toBe(130);
      if (!force)
        expect(
          await Bun.file(join(cwd, "fetchbase.json")).json(),
        ).toMatchObject({ status: "interrupted", completed: 1, total: 2 });
    } finally {
      release.resolve();
      rmSync(cwd, { recursive: true, force: true });
    }
  }
});

test("with no arguments a pipe supplies URLs and the total stays unknown until EOF", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "pipe-"));
  using server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  await using proc = launch(cwd, server.url + "ip");
  try {
    proc.stdin.write(server.url.href + "\n");
    await proc.stdin.flush();
    const first = await proc.stderr.getReader().read();
    expect(new TextDecoder().decode(first.value)).toContain("COMPLETED/TOTAL");
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
    expect(await Bun.file(join(cwd, "fetchbase.json")).json()).toMatchObject({
      total: 1,
      completed: 1,
    });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.skipIf(process.platform !== "linux")(
  "service handoff releases the writer, waits for credentials and restarts with the saved configuration",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "service-"));
    const base = join(cwd, "data");
    const received: string[] = [];
    using server = Bun.serve({
      port: 0,
      fetch(req) {
        if (req.url.endsWith("ip")) return new Response("192.0.2.1");
        received.push(req.headers.get("Authorization")!);
        return new Response("ok");
      },
    });
    const start = (token: string, ...args: string[]) =>
      Bun.spawn([...command(), ...args], {
        cwd,
        env: {
          ...Bun.env,
          HOME: cwd,
          PATH: cwd,
          FETCHBASE_IP_URL: server.url + "ip",
          MY_TOKEN: token,
        },
        stderr: "pipe",
      });
    try {
      await Bun.write(
        join(cwd, "systemctl"),
        '#!/bin/sh\necho "$@" >> commands\n',
      );
      chmodSync(join(cwd, "systemctl"), 0o755);
      const run = start(
        "never-store-this",
        "--persist",
        "-c",
        "data.toml",
        "-p",
        "4",
        "-H",
        "Authorization: Bearer ${MY_TOKEN}",
        server.url.href,
        "broken",
      );
      expect(await run.exited).toBe(0);
      expect(received).toEqual([]);
      expect(await Bun.file(join(cwd, "commands")).text()).toContain(
        "enable --now",
      );
      await Bun.write(join(cwd, "fetchbase.toml"), "invalid = true");
      const config = await Bun.file(base + ".toml").text();
      expect(Bun.TOML.parse(config)).toMatchObject({
        parallel: 4,
        url: server.url.href,
        headers: { authorization: "Bearer ${MY_TOKEN}" },
      });
      await Bun.write(
        base + ".toml",
        config.replace("parallel = 4", "parallel = 0"),
      );
      expect(await start("", "resume", "-o", "data").exited).toBe(2);
      expect(await start("", "--worker", base).exited).toBe(2);
      await Bun.write(
        base + ".toml",
        config.replace("parallel = 4", "parallel = 2"),
      );
      expect(await start("", "--worker", base).exited).toBe(1);
      expect(await Bun.file(base + ".json").json()).toMatchObject({
        status: "waiting",
      });
      expect(await Bun.file(base + ".errors.jsonl").text()).toContain(
        "MY_TOKEN",
      );
      expect(await start("refreshed", "--worker", base).exited).toBe(0);
      expect(received).toEqual(["Bearer refreshed"]);
      expect(await Bun.file(join(cwd, "commands")).text()).toContain("disable");
      for (const suffix of [".toml", ".json", ".sqlite", ".errors.jsonl"]) {
        const text = await Bun.file(base + suffix).text();
        expect(text).not.toContain("never-store-this");
        expect(text).not.toContain("refreshed");
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "service launch failures preserve work, and interrupting a worker unregisters it",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "worker-"));
    const base = join(cwd, "data");
    const active = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    using server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.url.endsWith("/ip")) return new Response("192.0.2.1");
        active.resolve();
        await release.promise;
        return new Response("ok");
      },
    });
    const start = (...args: string[]) =>
      Bun.spawn([...command(), ...args], {
        cwd,
        env: {
          ...Bun.env,
          HOME: cwd,
          PATH: cwd,
          FETCHBASE_IP_URL: server.url + "ip",
        },
        stderr: "pipe",
      });
    try {
      expect(await start("--worker", base).exited).toBe(2);
      const path = join(cwd, "systemctl");
      await Bun.write(path, "#!/bin/sh\nexit 1\n");
      chmodSync(path, 0o755);
      const failed = start("--persist", "-o", "data", server.url.href);
      expect(await failed.exited).toBe(2);
      expect(await new Response(failed.stderr).text()).toContain(
        "Service command failed: systemctl --user daemon-reload (exit 1)",
      );
      await Bun.write(
        path,
        `#!/bin/sh
if [ "$2" = enable ]; then
  echo "Failed to enable unit: Permission denied" >&2
  exit 5
fi
`,
      );
      const resume = start("resume", "-o", "data");
      expect(await resume.exited).toBe(2);
      const message = await new Response(resume.stderr).text();
      expect(message).toContain("systemctl --user enable --now fetchbase-");
      expect(message).toContain(
        "(exit 5): Failed to enable unit: Permission denied",
      );
      await Bun.write(path, '#!/bin/sh\necho "$@" >> commands\n');
      await using run = start("--worker", base);
      await active.promise;
      run.kill("SIGINT");
      await Bun.sleep(80);
      release.resolve();
      expect(await run.exited).toBe(130);
      expect(await Bun.file(base + ".json").json()).toMatchObject({
        status: "interrupted",
      });
      expect(await Bun.file(join(cwd, "commands")).text()).toContain("disable");
    } finally {
      release.resolve();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
);

test.skipIf(process.platform !== "linux")(
  "a viewer can exit independently, stop drains, and resume preserves pending work",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "control-"));
    const base = join(cwd, "custom");
    const active = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const hits: string[] = [];
    using server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.url.endsWith("/ip")) return new Response("192.0.2.1");
        hits.push(req.url);
        active.resolve();
        await release.promise;
        return new Response("ok");
      },
    });
    const start = (...args: string[]) =>
      Bun.spawn([...command(), ...args], {
        cwd,
        env: {
          ...Bun.env,
          HOME: cwd,
          PATH: cwd,
          FETCHBASE_IP_URL: server.url + "ip",
        },
        stderr: "pipe",
      });
    try {
      await Bun.write(join(cwd, "systemctl"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(cwd, "systemctl"), 0o755);
      expect(
        await start("--persist", "-o", "custom", server.url + "{}", "a", "b")
          .exited,
      ).toBe(0);
      await using run = timedCli(cwd, server.url + "ip", "--worker", base);
      await active.promise;
      await using viewer = timedCli(
        cwd,
        server.url + "ip",
        "status",
        "--watch",
        "-o",
        "custom",
      );
      const reader = viewer.stderr.getReader();
      let output = "";
      while (!output.includes(" uncertain ")) {
        const part = await reader.read();
        if (part.done) throw Error(output);
        output += new TextDecoder().decode(part.value);
      }
      expect(output).toContain("COMPLETED/TOTAL");
      viewer.kill("SIGINT");
      expect(await viewer.exited).toBe(0);
      expect(run.exitCode).toBeNull();
      await using stop = start("stop", "-o", "custom");
      await waitForFile(base + ".stop");
      run.send("tick");
      // Once the worker consumes the marker it must drain the active request.
      await waitForFile(base + ".stop", false);
      expect(stop.exitCode).toBeNull();
      release.resolve();
      expect(await stop.exited).toBe(0);
      expect(await run.exited).toBe(0);
      expect(hits).toHaveLength(1);
      const status = start("status", "-c", "custom.toml");
      expect(await status.exited).toBe(0);
      expect(await new Response(status.stdout).json()).toMatchObject({
        status: "paused",
        completed: 1,
        pending: 1,
      });
      expect(await start("resume", "-c", "custom.toml").exited).toBe(0);
      expect(await start("--worker", base).exited).toBe(0);
      expect(hits).toEqual([server.url + "a", server.url + "b"]);
    } finally {
      release.resolve();
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  10000,
);

test.skipIf(process.platform !== "linux")(
  "plain resume preserves uncertain POSTs, retry and skip require explicit choices",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "uncertain-"));
    const base = join(cwd, "custom");
    const start = (...args: string[]) =>
      Bun.spawn([...command(), ...args], {
        cwd,
        env: { ...Bun.env, HOME: cwd, PATH: cwd },
        stderr: "pipe",
      });
    try {
      await Bun.write(join(cwd, "systemctl"), "#!/bin/sh\nexit 0\n");
      chmodSync(join(cwd, "systemctl"), 0o755);
      expect(await start("resume", "-o", base).exited).toBe(2);
      expect(
        await start(
          "--persist",
          "-X",
          "POST",
          "-o",
          base,
          "https://example.test",
        ).exited,
      ).toBe(0);
      using db = new Database(base + ".sqlite");
      db.run("UPDATE work SET state='active'");
      const state = () => db.query("select state from work").get();
      // A worker can exit for a scheduled restart before consuming the marker.
      using lock = new Database(base + ".sqlite-lock");
      lock.run("BEGIN EXCLUSIVE");
      await using stopping = start("stop", "-o", base);
      await waitForFile(base + ".stop");
      lock.run("ROLLBACK");
      expect(await stopping.exited).toBe(0);
      expect(await Bun.file(base + ".stop").exists()).toBe(false);
      expect(await start("stop", "-o", base).exited).toBe(0);
      expect(await start("stop", "-o", base).exited).toBe(0);
      expect(await start("resume", "-o", base).exited).toBe(0);
      expect(state()).toEqual({ state: "uncertain" });
      expect(
        await start("resume", "-o", base, "--retry-uncertain").exited,
      ).toBe(0);
      expect(state()).toEqual({ state: "retry" });
      db.run("UPDATE work SET state='uncertain'");
      expect(await start("resume", "-o", base, "--skip-uncertain").exited).toBe(
        0,
      );
      expect(state()).toBeNull();
      db.run("DELETE FROM persistent_run");
      expect(await start("resume", "-o", base).exited).toBe(2);
      expect(await start("stop", "-o", base).exited).toBe(2);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  },
  15000,
);

test("a missing credential fails before a foreground POST can be claimed", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "preflight-"));
  try {
    const run = launch(
      cwd,
      "http://127.0.0.1:1",
      "-X",
      "POST",
      "-H",
      "Authorization: Bearer ${FETCHBASE_NOT_SET_TEST}",
      "https://example.test/",
    );
    expect(await run.exited).toBe(2);
    expect(await new Response(run.stderr).text()).toContain(
      "FETCHBASE_NOT_SET_TEST",
    );
    expect(readdirSync(cwd)).toEqual([]);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("sends progress and final status without collection credentials even after monitor failures", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "monitor-"));
  const active = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const deliveries: {
    method: string;
    auth: string | null;
    type: string | null;
    body: unknown;
  }[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      if (path === "/status") {
        deliveries.push({
          method: req.method,
          auth: req.headers.get("authorization"),
          type: req.headers.get("content-type"),
          body: await req.json(),
        });
        release.resolve();
        return deliveries.length === 1
          ? new Response("", { status: 503 })
          : new Response(null, { status: 204 });
      }
      if (path === "/data") {
        active.resolve();
        await release.promise;
      }
      return new Response("ok");
    },
  });
  try {
    await using proc = timedCli(
      cwd,
      server.url + "ip",
      "--monitor-url",
      server.url + "status",
      "--monitor-interval",
      "1",
      "--monitor-method",
      "PATCH",
      "-H",
      "Authorization: Bearer private",
      server.url + "data",
    );
    await active.promise;
    proc.send("tick");
    expect(await proc.exited).toBe(0);
    expect(deliveries).toEqual([
      {
        method: "PATCH",
        auth: null,
        type: "application/json",
        body: expect.objectContaining({ status: "running", active: 1 }),
      },
      {
        method: "PATCH",
        auth: null,
        type: "application/json",
        body: await Bun.file(join(cwd, "fetchbase.json")).json(),
      },
    ]);
  } finally {
    release.resolve();
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("a short run posts its final status and tolerates a rejected redirect", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "monitor-"));
  const methods: string[] = [];
  using server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname === "/status") {
        methods.push(req.method);
        return Response.redirect(new URL("/other", req.url), 307);
      }
      return new Response("ok");
    },
  });
  try {
    const proc = Bun.spawn(
      [
        ...command(),
        "--monitor-url",
        server.url + "status",
        server.url + "data",
      ],
      {
        cwd,
        env: { ...Bun.env, FETCHBASE_IP_URL: server.url + "ip" },
        stderr: "pipe",
      },
    );
    expect(await proc.exited).toBe(0);
    expect(methods).toEqual(["POST"]);
    expect(await new Response(proc.stderr).text()).toContain(
      "Could not send status to monitor",
    );
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("stop interrupts a foreground run during a long worker delay", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "stop-"));
  const active = Promise.withResolvers<void>();
  using server = Bun.serve({
    port: 0,
    fetch(req) {
      if (req.url.endsWith("/data")) active.resolve();
      return new Response("ok");
    },
  });
  try {
    await using run = timedCli(
      cwd,
      server.url + "ip",
      "--delay",
      "60000",
      server.url + "data",
      server.url + "next",
    );
    await active.promise;
    await using stop = launch(cwd, server.url + "ip", "stop");
    await waitForFile(join(cwd, "fetchbase.stop"));
    run.send("tick");
    expect(await stop.exited).toBe(0);
    expect(
      await Promise.race([
        run.exited,
        Bun.sleep(1600).then(() => "still running"),
      ]),
    ).toBe(130);
    expect(await Bun.file(join(cwd, "fetchbase.json")).json()).toMatchObject({
      status: "interrupted",
      completed: 1,
      pending: 1,
    });
    expect(await Bun.file(join(cwd, "fetchbase.stop")).exists()).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("stop reports a corrupt database without signaling a worker", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "stop-invalid-"));
  try {
    await Bun.write(join(cwd, "fetchbase.sqlite"), "invalid database content");
    const stop = launch(cwd, "http://127.0.0.1:1", "stop");
    expect(await stop.exited).toBe(2);
    expect(await Bun.file(join(cwd, "fetchbase.stop")).exists()).toBe(false);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
