import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../src/database.ts";
import { FileBody, readBody } from "../src/body.ts";
import { renderRequest } from "../src/requests.ts";
import { results } from "../src/results.ts";

const cwd = mkdtempSync(join(tmpdir(), "measure-"));
try {
  using writer = openDatabase(join(cwd, "data.sqlite"));
  const store = results(writer.db);
  const url = "http://localhost/";
  const request = renderRequest(
    { key: "large", url },
    { method: "GET", headers: {}, data: undefined },
  );
  const chunk = Buffer.alloc(64 * 1024, 97);
  const size = Number(Bun.argv[2] ?? 64);
  let remaining = size * 16;
  const stream = new ReadableStream({
    pull(c) {
      if (remaining--) c.enqueue(chunk);
      else c.close();
    },
  });
  const start = performance.now();
  const body = await readBody(new Response(stream));
  if (!(body instanceof FileBody)) throw Error("Body did not spill");
  try {
    const rss = process.memoryUsage.rss();
    store.write({
      request,
      timestamp: Date.now(),
      duration: 1,
      error: null,
      ip: null,
      response: { status: 200, url, headers: new Headers(), body },
    });
    const elapsed = performance.now() - start;
    const growth = process.memoryUsage.rss() - rss;
    const stats = writer.db
      .query<{ bytes: number; largest: number }, []>(
        "SELECT sum(length(bytes)) AS bytes,max(length(bytes)) AS largest FROM body_chunks",
      )
      .get()!;
    console.log({ ...stats, elapsed, sqliteRssGrowth: growth });
    if (stats.bytes !== size * 1024 * 1024 || stats.largest > 256 * 1024)
      throw Error("Unexpected ingestion size");
  } finally {
    body.dispose();
  }
  if (await Bun.file(body.path).exists()) throw Error("Leaked temporary file");
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
