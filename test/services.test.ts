import { test, expect } from "bun:test";
import { service } from "../src/service.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registration } from "../src/background.ts";

test("per-user service definitions restart after failure and remove themselves on completion", async () => {
  const home = mkdtempSync(join(tmpdir(), "services-"));
  try {
    for (const platform of ["linux", "darwin", "win32"] as const) {
      const calls: string[][] = [];
      const svc = service(
        join(home, "data $price & report"),
        [process.execPath, "/tmp/path with space/main.ts"],
        platform,
        home,
        (args) => {
          calls.push(args);
        },
      );
      await svc.install();
      const definition = await Bun.file(svc.path).text();
      expect(definition).toContain("--worker");
      expect(definition).toContain("path with space");
      if (platform === "linux") {
        expect(definition).toContain("RestartSec=60");
        expect(calls.flat()).toContain("--user");
        if (process.platform === "linux" && Bun.which("systemd-analyze")) {
          const check = Bun.spawnSync([
            "systemd-analyze",
            "--user",
            "verify",
            svc.path,
          ]);
          expect(check.exitCode, check.stderr.toString()).toBe(0);
        }
      } else if (platform === "darwin") {
        expect(definition).toContain("SuccessfulExit");
        expect(definition).toContain("&amp;");
        expect(calls.flat()).toContain("bootstrap");
      } else {
        expect(definition).toContain("LeastPrivilege");
        expect(definition).toContain("PT1M");
        expect(calls.flat()).toContain("/Run");
      }
      await svc.remove();
      expect(await Bun.file(svc.path).exists()).toBe(false);
      expect(calls.flat()).toContain(
        platform === "linux"
          ? "disable"
          : platform === "darwin"
            ? "bootout"
            : "/Delete",
      );
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("unknown platforms are rejected", () => {
  expect(() => service("x", ["test"], "freebsd")).toThrow("Unsupported");
});

test("standalone workers use the same service identity", () => {
  expect(registration("a", "/$bunfs/root/app").path).toBe(
    registration("a", "/tmp/main.ts").path,
  );
});
