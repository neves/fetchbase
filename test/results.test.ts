import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { renderRequest } from "../src/requests.ts";
import { results, type Result } from "../src/results.ts";

export function sample(key: string): Result {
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
test("respects media type, preserves empty bodies, malformed UTF-8, BOM and binary bytes", () => {
  using db = new Database(":memory:");
  const store = results(db);
  for (const [type, bytes, storage] of [
    ["application/xml", Buffer.from("<x/>"), "text"],
    ["text/plain", Buffer.from([0xef, 0xbb, 0xbf, 65]), "text"],
    ["text/plain", Buffer.from([0xc3, 0x28]), "blob"],
    ["text/html", Buffer.from([0x61, 0, 0x62]), "text"],
    ["image/png", Buffer.from("abc"), "blob"],
    ["", Buffer.from([]), "blob"],
    ["text/plain", Buffer.from(""), "text"],
  ] satisfies [string, Buffer, string][]) {
    const final = sample("input");
    final.response!.body = bytes;
    final.response!.headers = new Headers();
    if (type) final.response!.headers.set("Content-Type", type);
    store.write(final);
    expect(
      db
        .query(
          "SELECT typeof(response_body) AS storage,hex(response_body) AS bytes FROM requests",
        )
        .get(),
    ).toEqual({ storage, bytes: bytes.toString("hex").toUpperCase() });
  }
});
