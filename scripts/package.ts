import { mkdtempSync, rmSync, renameSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { Database } from "bun:sqlite";
import { version, packageManager } from "../package.json";

if ("bun@" + Bun.version !== packageManager)
  throw Error("Expected " + packageManager);
const os = process.platform === "win32" ? "windows" : process.platform;
if (
  !["linux", "darwin", "windows"].includes(os) ||
  !["arm64", "x64"].includes(process.arch)
)
  throw Error("Unsupported target");
if (Bun.argv[2] && Bun.argv[2] !== os + "-" + process.arch)
  throw Error("Runner architecture mismatch");
const suffix = os === "windows" ? ".exe" : "";
const name = "fetchbase-" + os + "-" + process.arch + suffix;
const dist = resolve("dist");
mkdirSync(dist, { recursive: true });
const cwd = mkdtempSync(join(dist, "stage-"));
try {
  const executable = join(cwd, name);
  function build(path: string, ...flags: string[]) {
    const result = Bun.spawnSync(
      [
        process.execPath,
        "build",
        "--compile",
        "--aot",
        ...flags,
        "src/main.ts",
        "--outfile",
        path,
      ],
      { stdout: "inherit", stderr: "inherit" },
    );
    if (result.exitCode !== 0) throw Error("Compilation failed");
    return Bun.file(path).size;
  }
  const before = build(join(cwd, "baseline" + suffix));
  const after = build(executable, "--trim");
  console.log(
    name + " | AOT " + before + " bytes | trimmed " + after + " bytes",
  );
  using server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req) =>
      req.url.endsWith("/ip")
        ? new Response("192.0.2.1")
        : Response.json({ value: 42 }),
  });
  async function check(...args: string[]) {
    await using child = Bun.spawn([executable, ...args], {
      cwd,
      env: { ...Bun.env, PATH: cwd, FETCHBASE_IP_URL: server.url + "ip" },
      stderr: "pipe",
      timeout: 15000,
    });
    const [exit, out, err] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    if (exit !== 0) throw Error("Executable failed: " + err);
    return out.trim();
  }
  if ((await check("--version")) !== version)
    throw Error("Unexpected native version");
  const preview = await check(
    "--dry-run=0",
    "-H",
    "Authorization: secret",
    server.url + "{}",
    "a b",
  );
  if (!preview.includes("GET /a%20b HTTP/1.1") || preview.includes("secret"))
    throw Error("Incorrect preview");
  await check(server.url + "data");
  using db = new Database(join(cwd, "fetchbase.sqlite"), { readonly: true });
  const row = db
    .query(
      "SELECT status,public_ip,response_body ->> '$.value' AS value FROM requests",
    )
    .get();
  if (!Bun.deepEquals(row, { status: 200, public_ip: "192.0.2.1", value: 42 }))
    throw Error("Unexpected stored result");
  const digest = new Bun.CryptoHasher("sha256")
    .update(await Bun.file(executable).bytes())
    .digest("hex");
  renameSync(executable, join(dist, name));
  await Bun.write(join(dist, "checksums.txt"), digest + "  " + name + "\n");
  console.log("Verified " + name + " " + digest);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
