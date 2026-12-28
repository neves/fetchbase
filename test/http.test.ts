import * as fc from "fast-check";
import { Database } from "bun:sqlite";
import { results } from "../src/results.ts";
import { FileBody, readBody } from "../src/body.ts";
import { expect, test } from "bun:test";
import { capture, publicAddress } from "../src/http.ts";
import { renderRequest } from "../src/requests.ts";

function request(url: string, method = "GET") {
  return renderRequest(
    { url, key: url },
    { method, headers: {}, data: undefined },
  );
}
test("follows redirects, rotates profiles and decodes compressed binary bytes", async () => {
  const agents = new Set<string>();
  const payload = Buffer.from([0, 1, 2, 255]);
  using server = Bun.serve({
    port: 0,
    fetch(req) {
      const format = new URL(req.url).pathname.slice(1);
      if (!format) return Response.redirect("/gzip");
      agents.add(req.headers.get("user-agent")!);
      const stream = new Blob([payload])
        .stream()
        .pipeThrough(new CompressionStream(format as CompressionFormat));
      return new Response(stream, {
        headers: {
          "Content-Encoding": format === "brotli" ? "br" : format,
          "X-Test": "final",
        },
      });
    },
  });
  for (const path of ["", "deflate", "brotli"]) {
    const r = await capture(request(server.url + path), "192.0.2.1");
    expect(r.error).toBeNull();
    expect(r.response?.url).toBe(server.url + (path || "gzip"));
    expect(r.response?.headers.get("x-test")).toBe("final");
    expect(r.response?.body).toEqual(payload);
    expect(r.ip).toBe("192.0.2.1");
  }
  expect(agents.size).toBe(3);
});

test("an expired attempt reports a timeout without a response", async () => {
  using server = Bun.serve({
    port: 0,
    async fetch() {
      await Bun.sleep(50);
      return new Response("slow");
    },
  });
  const result = await capture(request(server.url.href), null, 5);
  expect(result.error).toContain("Timeout");
  expect(result.response).toBeNull();
});

test("refreshes the public address every five minutes, tolerating failed lookups", async () => {
  let hits = 0;
  using server = Bun.serve({
    port: 0,
    fetch() {
      return ++hits === 1
        ? new Response("192.0.2.10\n")
        : new Response("offline", { status: 503 });
    },
  });
  let now = 0;
  const address = publicAddress(server.url.href, () => now);
  expect(await address()).toBe("192.0.2.10");
  now = 299999;
  expect(await address()).toBe("192.0.2.10");
  now++;
  expect(await Promise.all([address(), address()])).toEqual([null, null]);
  expect(hits).toBe(2);
  server.stop(true);
  now += 300000;
  expect(await address()).toBeNull();
});

test("large bodies spill to disk and remain lossless and queryable through SQLite", async () => {
  const block = Buffer.alloc(1024 * 1024, 97);
  using server = Bun.serve({
    port: 0,
    fetch(req) {
      const binary = req.url.endsWith("binary");
      return new Response(
        new ReadableStream({
          start(c) {
            for (let i = 0; i < 9; i++) c.enqueue(block);
            c.enqueue(binary ? Buffer.from([0, 255]) : Buffer.from("é"));
            c.close();
          },
        }),
        { headers: { "content-type": "text/plain" } },
      );
    },
  });
  using db = new Database(":memory:");
  const store = results(db);
  for (const format of ["text", "binary"]) {
    const r = await capture(request(server.url + format), null);
    const body = r.response!.body;
    expect(body).toBeInstanceOf(FileBody);
    if (!(body instanceof FileBody)) throw Error("missing spill");
    try {
      expect(Bun.file(body.path).size).toBe(9437186);
      store.write(r);
      expect(
        db
          .query(
            "select typeof(response_body) as type, length(cast(response_body as blob)) as bytes, hex(substr(cast(response_body as blob),-2)) as tail from requests where key=?",
          )
          .get(r.request.key),
      ).toEqual({
        type: format === "text" ? "text" : "blob",
        bytes: 9437186,
        tail: format === "text" ? "C3A9" : "00FF",
      });
      store.write({ ...r, response: null, error: "lost" });
      expect(
        db
          .query("select response_body from requests where key=?")
          .get(r.request.key),
      ).toEqual({ response_body: null });
    } finally {
      body.dispose();
    }
    expect(await Bun.file(body.path).exists()).toBe(false);
  }
});

test("empty responses, refused connections and invalid fetch options", async () => {
  expect(await readBody(new Response(null))).toEqual(Buffer.alloc(0));
  using server = Bun.serve({ port: 0, fetch: () => new Response() });
  const url = server.url.href;
  expect(
    (await capture({ ...request(url), headers: { x: "bad\nvalue" } }, null))
      .error,
  ).toBe("Network error");
  server.stop(true);
  expect(await publicAddress(url)()).toBeNull();
  expect((await capture(request(url), null)).error).toBe("ECONNREFUSED");
});

test("a broken stream is rejected after spilling", async () => {
  let sent = false;
  const stream = new ReadableStream({
    pull(c) {
      if (sent) c.error(new Error("broken"));
      else c.enqueue(Buffer.alloc(3 * 1024 * 1024));
      sent = true;
    },
  });
  await expect(readBody(new Response(stream))).rejects.toThrow("broken");
});

test("incomplete UTF-8 and unknown media types remain BLOBs after a schema migration", async () => {
  using db = new Database(":memory:");
  const url = "https://example.test/";
  const result = {
    request: request(url),
    ip: null,
    timestamp: 1,
    duration: 0,
    error: null,
    response: {
      url,
      status: 200,
      headers: new Headers(),
      body: Buffer.from("a"),
    },
  };
  // Reproduce the original table before chunking introduced the view.
  db.exec(`CREATE TABLE requests AS SELECT
    'https://example.test/' AS key,1 AS timestamp,0 AS duration_ms,NULL AS public_ip,'GET' AS method,
    'https://example.test/' AS url,'{}' AS request_headers,NULL AS request_body,
    200 AS status,'https://example.test/' AS final_url,'{}' AS response_headers,
    x'61' AS response_body,NULL AS error;
    CREATE VIEW payloads AS SELECT hex(response_body) AS value FROM requests`);
  const store = results(db);
  expect(db.query("SELECT value FROM payloads").get()).toEqual({ value: "61" });
  const body = new FileBody();
  try {
    await Bun.write(body.path, Buffer.from([195]));
    for (const headers of [
      new Headers(),
      new Headers({ "content-type": "text/plain" }),
    ]) {
      store.write({
        ...result,
        response: { ...result.response, headers, body },
      });
      expect(
        db
          .query(
            "select typeof(response_body) as type,hex(response_body) as value from requests",
          )
          .get(),
      ).toEqual({ type: "blob", value: "C3" });
    }
  } finally {
    body.dispose();
  }
});

test("capture preserves UTF-8 POST payloads and HTTP error responses", async () => {
  using server = Bun.serve({
    port: 0,
    async fetch(req) {
      return new Response(await req.bytes(), {
        status: Number(new URL(req.url).pathname.slice(1)),
      });
    },
  });
  await fc.assert(
    fc.property(
      fc.string({ unit: "binary" }),
      fc.constantFrom(200, 201, 400, 429, 500, 503),
      async (value, status) => {
        const target = server.url + String(status);
        const rendered = renderRequest(
          { key: value, url: target },
          { method: "POST", headers: {}, data: "key={}" },
        );
        const result = await capture(rendered, null);
        expect(result.error).toBeNull();
        expect(result.response?.status).toBe(status);
        expect(result.response?.body).toEqual(Buffer.from("key=" + value));
      },
    ),
    { numRuns: 30 },
  );
});
