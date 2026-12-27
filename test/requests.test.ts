import { expect, test } from "bun:test";
import { renderRequest, preview } from "../src/requests.ts";

const url = "https://example.com:8443/a?q=1#ignore";
const input = { key: 'a"$&\\xy', url };
const settings = { method: "GET", headers: {}, data: undefined };

test("produces an HTTP preview with automatic profiles and no fragment", () => {
  const rendered = renderRequest(input, settings);
  expect(preview(rendered)).toContain(
    "GET /a?q=1 HTTP/1.1\nHost: example.com:8443",
  );
  expect(preview(rendered)).not.toContain("ignore");
  const agents = new Set(
    Array.from(
      { length: 40 },
      () => renderRequest(input, settings).headers["user-agent"],
    ),
  );
  expect(agents.size).toBeGreaterThanOrEqual(32);
});
test("preserves literal dollar signs and uses JSON escapes only in JSON strings", () => {
  const req = renderRequest(input, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-id": "ID-{}",
      "user-agent": "custom",
    },
    data: '{"value":"{}","empty":{}}',
  });
  expect(JSON.parse(req.body!)).toEqual({ value: input.key, empty: {} });
  expect(req.headers["x-id"]).toBe('ID-a"$&\\xy');
  expect(preview(req)).toContain("user-agent: custom");
  expect(preview(req)).toContain(req.body!);
  expect(renderRequest(input, { ...settings, data: "key={}" }).body).toBe(
    'key=a"$&\\xy',
  );
});
test("redacts credentials and environment references even in custom headers", () => {
  const config = {
    ...settings,
    headers: {
      authorization: "secret",
      cookie: "secret",
      "set-cookie": "secret",
      "x-key": "${TOKEN}",
      "x-a": "{}",
    },
  };
  expect(preview(renderRequest(input, config))).not.toContain("secret");
  expect(preview(renderRequest(input, config))).not.toContain("TOKEN");
  const live = renderRequest({ ...input, key: "${TOKEN}" }, config, {
    TOKEN: "secret",
  });
  expect(live.headers["x-key"]).toBe("secret");
  expect(live.headers["x-a"]).toBe("${TOKEN}");
  expect(preview(live)).not.toContain("secret");
  expect(() => renderRequest(input, config, {})).toThrow("TOKEN");
});
test("rejects invalid targets and header injection without revealing values", () => {
  for (const target of [
    "invalid",
    "ftp://example.com",
    "http://user:secret@example.com",
  ]) {
    expect(() => renderRequest({ ...input, url: target }, settings)).toThrow(
      "Invalid HTTP URL",
    );
  }
  expect(() =>
    renderRequest(
      { ...input, key: "a\nb" },
      { ...settings, headers: { accept: "{}" } },
    ),
  ).toThrow("Invalid header");
});
test("escapes fields in a JSON body even without an explicit media type", () => {
  const request = renderRequest(input, {
    ...settings,
    method: "POST",
    data: '{"key":"{}"}',
  });
  expect(JSON.parse(request.body!)).toEqual({ key: input.key });
});
