import * as fc from "fast-check";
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

test("JSON string placeholders round-trip any key and leave empty objects intact", () => {
  return fc.assert(
    fc.property(fc.string({ unit: "binary" }), (key) => {
      const profiles: Record<string, string>[] = [
        {},
        { "content-type": "Application/JSON; charset=utf-8" },
      ];
      for (const headers of profiles) {
        const request = renderRequest(
          { key, url },
          { method: "POST", headers, data: '[{},{"key":"{}","pair":"{}:{}"}]' },
        );
        expect(JSON.parse(request.body!)).toEqual([
          {},
          { key, pair: key + ":" + key },
        ]);
      }
      expect(
        renderRequest({ key, url }, { ...settings, data: "key={}" }).body,
      ).toBe("key=" + key);
    }),
    { examples: [[input.key], ["\n\0${TOKEN}{}"]] },
  );
});

test("header values stay literal and credentials stay out of previews", () => {
  return fc.assert(
    fc.property(
      fc.string(),
      fc.string(),
      fc.constantFrom(
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "x-api-key",
      ),
      fc.constantFrom("\r", "\n", "\0"),
      (key, value, name, control) => {
        const config = {
          ...settings,
          headers: {
            [name]: "{}",
            "x-public": "{}",
            "x-private": "Bearer ${TOKEN}",
          },
        };
        const secret = "secret-" + value;
        const req = renderRequest({ key, url }, config, { TOKEN: secret });
        expect(req.headers).toMatchObject({
          [name]: key,
          "x-public": key,
          "x-private": "Bearer " + secret,
        });
        expect(req.safeHeaders).toMatchObject({
          [name]: "[redacted]",
          "x-public": key,
          "x-private": "[redacted]",
        });
        expect(() =>
          renderRequest({ key: key + control, url }, config),
        ).toThrow("Invalid header");
        expect(() =>
          renderRequest({ key, url }, config, { TOKEN: secret + control }),
        ).toThrow("Invalid header");
      },
    ),
  );
});
