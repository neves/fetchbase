import * as fc from "fast-check";
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { renderRequest } from "../src/requests.ts";
import { results, type Result } from "../src/results.ts";

function sample(key: string): Result {
  const request = renderRequest(
    { key, url: "https://example.com/old" },
    {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        authorization: "secret",
        "x-secret": "${TOKEN}",
      },
      data: "abc",
    },
    { TOKEN: "secret" },
  );
  return {
    request,
    timestamp: 1700000000123,
    duration: 250,
    ip: "192.0.2.1",
    error: null,
    response: {
      status: 200,
      url: "https://example.com/new",
      headers: new Headers({
        "content-type": "Application/JSON; charset=UTF-8",
        "Set-Cookie": "secret",
      }),
      body: Buffer.from(' {"city":"São Paulo"} '),
    },
  };
}

test("keeps HTTP metadata and SQL-queryable JSON without serializing credentials", () => {
  using db = new Database(":memory:");
  const store = results(db);
  store.write(sample("01"));
  const row = db
    .query("SELECT *, response_body ->> '$.city' AS city FROM requests")
    .get();
  expect(row).toMatchObject({
    key: "01",
    method: "POST",
    url: "https://example.com/old",
    final_url: "https://example.com/new",
    status: 200,
    timestamp: 1700000000123,
    duration_ms: 250,
    public_ip: "192.0.2.1",
    request_body: "abc",
    response_body: ' {"city":"São Paulo"} ',
    city: "São Paulo",
  });
  const headers = db
    .query(
      `SELECT json_extract(request_headers,'$.authorization') as auth, json_extract(request_headers,'$."x-secret"') as custom, json_extract(response_headers,'$."set-cookie"') as cookie FROM requests`,
    )
    .get();
  expect(headers).toEqual({
    auth: "[redacted]",
    custom: "[redacted]",
    cookie: "[redacted]",
  });
});

test("repeated headers stay compact and changing headers remain exact through the requests view", () => {
  using db = new Database(":memory:");
  const store = results(db);
  const common = "x".repeat(4096);
  const entry = sample("0");
  entry.request.safeHeaders = { accept: common };
  const expected = [];
  for (let i = 0; i < 100; i++) {
    const key = String(i);
    const response = entry.response!;
    response.headers = new Headers({
      "x-common": common,
      "x-counter": String(i),
    });
    if (i === 0) response.headers.set("x-optional", "base");
    if (i === 99) response.headers.set("a-first", 'new "value"');
    store.write({ ...entry, request: { ...entry.request, key } });
    expected.push({
      key,
      request_headers: JSON.stringify({ accept: common }),
      response_headers: JSON.stringify(Object.fromEntries(response.headers)),
    });
  }
  expect(
    db
      .query(
        "SELECT key,request_headers,response_headers FROM requests ORDER BY CAST(key AS INTEGER)",
      )
      .all(),
  ).toEqual(expected);
  // The unshared header strings alone would take more than 800 KiB.
  const { bytes } = db
    .query<{ bytes: number }, []>(
      "SELECT page_count*page_size AS bytes FROM pragma_page_count,pragma_page_size",
    )
    .get()!;
  expect(bytes).toBeLessThan(256 * 1024);
});

test("a response with no final URL still stores its exact headers", () => {
  using db = new Database(":memory:");
  const entry = sample("key");
  entry.response!.url = "";
  entry.response!.headers = new Headers({ "x-result": "value" });
  results(db).write(entry);
  expect(
    db.query("SELECT final_url,response_headers FROM requests").get(),
  ).toEqual({
    final_url: "",
    response_headers: '{"x-result":"value"}',
  });
});

test("same key replaces the previous response, including a network failure", () => {
  using db = new Database(":memory:");
  const store = results(db);
  const first = sample("01");
  store.write(first);
  store.write({
    ...first,
    request: renderRequest(
      { key: "01", url: "http://test/" },
      { method: "GET", headers: {}, data: undefined },
    ),
    ip: null,
    response: null,
    error: "timeout",
  });
  expect(
    db
      .query(
        "SELECT key, status, request_body, response_body, response_headers, error, public_ip FROM requests",
      )
      .all(),
  ).toEqual([
    {
      key: "01",
      status: null,
      request_body: null,
      response_body: null,
      response_headers: null,
      error: "timeout",
      public_ip: null,
    },
  ]);
});
test("respects media type, preserves empty bodies, malformed UTF-8, BOM and binary bytes", async () => {
  using db = new Database(":memory:");
  const store = results(db);

  const bytes = fc.oneof(
    fc.uint8Array(),
    fc.string({ unit: "binary" }).map((s) => Buffer.from(s)),
  );
  const query = db.query(
    "SELECT typeof(response_body) AS storage,hex(response_body) AS bytes FROM requests",
  );
  await fc.assert(
    fc.property(
      fc.constantFrom(
        "application/xml",
        "application/json",
        "text/plain",
        "text/html",
        "image/png",
        "",
      ),
      bytes,
      (type, body) => {
        const final = sample("input");
        final.response!.body = body;
        final.response!.headers = new Headers();
        if (type) final.response!.headers.set("Content-Type", type);
        store.write(final);
        const buffer = Buffer.from(body);
        const valid = Buffer.from(buffer.toString("utf8")).equals(buffer);
        const text = type !== "" && type !== "image/png" && valid;
        expect(query.get()).toEqual({
          storage: text ? "text" : "blob",
          bytes: buffer.toString("hex").toUpperCase(),
        });
      },
    ),
    {
      examples: [
        ["application/xml", Buffer.from("<x/>")],
        ["text/plain", Buffer.from([0xef, 0xbb, 0xbf, 65])],
        ["text/plain", Buffer.from([0xc3, 0x28])],
        ["text/html", Buffer.from([0x61, 0, 0x62])],
        ["image/png", Buffer.from("abc")],
        ["", Buffer.from([])],
        ["text/plain", Buffer.from("")],
      ],
    },
  );
});
