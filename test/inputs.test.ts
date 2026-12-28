import * as fc from "fast-check";
import { test, expect } from "bun:test";
import { inputsFor } from "../src/inputs.ts";
import { linesFromFile } from "../src/inputs.ts";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const settings = { headers: {} };
const url = "https://example.com";
const template = url + "/{}";
async function read(
  args: string[],
  lines: string[] = [],
  options: Parameters<typeof inputsFor>[0] = settings,
) {
  return await Array.fromAsync(inputsFor(options, args, lines));
}

test("streams arguments and stdin as trimmed keys, discarding blank lines", async () => {
  await fc.assert(
    fc.property(
      fc.array(
        fc.oneof(fc.string({ unit: "binary" }), fc.constantFrom(" ", "\r", "")),
      ),
      async (values) => {
        const raw = ["  " + url + "  ", ...values];
        const expected = raw
          .map((value) => value.trim())
          .filter(Boolean)
          .map((key) => ({ key, url: key }));
        expect(await read(raw, ["ignored"])).toEqual(expected);
        expect(await read([], raw)).toEqual(expected);
      },
    ),
    { examples: [[["", "\r", url + "/a"]]] },
  );
});
test("repeated URL placeholders round-trip Unicode keys from arguments and stdin", () => {
  const target = template + "?id={}";
  return fc.assert(
    fc.property(fc.string({ unit: "binary" }), async (value) => {
      const key = "k" + value + "!";
      const rows = await read([target, key]);
      expect(rows).toEqual(await read([target], [key]));
      expect(rows).toHaveLength(1);
      const parsed = new URL(rows[0]!.url);
      expect(rows[0]!.key).toBe(key);
      expect(decodeURIComponent(parsed.pathname.slice(1))).toBe(key);
      expect(parsed.searchParams.get("id")).toBe(key);
    }),
    { examples: [["São Paulo/a?b=1&x+#%{}"]] },
  );
});

test("keeps the unencoded key and escapes values only in URL placeholders", async () => {
  const value = "São Paulo/a?b=1&x";
  const expected = [
    { key: value, url: url + "/S%C3%A3o%20Paulo%2Fa%3Fb%3D1%26x", template },
  ];
  expect(await read([template, value])).toEqual(expected);
  expect(await read([template], [value])).toEqual(expected);
  expect(await read([value], [], { ...settings, url: template })).toEqual(
    expected,
  );
  expect(await read([url], [], { ...settings, url: template })).toEqual([
    { key: url, url },
  ]);
  expect(
    await read([template, "a"], [], { ...settings, url: "https://other/{}" }),
  ).toEqual([{ key: "a", url: url + "/a", template }]);
});
test("fixed URL supports a templated body or header and direct single collection", async () => {
  expect(await read([url], ["a"], { headers: { "x-id": "{}" } })).toEqual([
    { key: "a", url, template: url },
  ]);
  expect(
    await read([url, "b"], [], { ...settings, data: '{"name":"{}"}' }),
  ).toEqual([{ key: "b", url, template: url }]);
  expect(await read([], [], { ...settings, url })).toEqual([{ key: url, url }]);
  expect(await read([], ["a"], { ...settings, url, data: "{}" })).toEqual([
    { key: "a", url, template: url },
  ]);
});
test("an empty JSON object alone is not an input template", async () => {
  expect(
    await read([url], [], {
      headers: { "content-type": "application/json" },
      data: "{}",
    }),
  ).toEqual([{ key: url, url }]);
});

test("reads file inputs as streamed lines and handles CRLF and a final line", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inputs-"));
  const path = join(dir, "values.txt");
  try {
    const line = fc
      .string({ unit: "binary" })
      .map((s) => " " + s.replace(/[\r\n]/g, ""));
    const record = fc.tuple(line, fc.constantFrom("\n", "\r\n"));
    await fc.assert(
      fc.property(
        fc.array(record),
        fc.option(line, { nil: undefined }),
        async (records, last) => {
          const contents = records.map(([text, eol]) => text + eol).join("");
          const expected = records.map(([text]) => text);
          if (last !== undefined) expected.push(last);
          writeFileSync(path, contents + (last ?? ""));
          expect(await Array.fromAsync(linesFromFile(path))).toEqual(expected);
        },
      ),
      {
        examples: [
          [
            [
              [" a", "\r\n"],
              ["b", "\n"],
            ],
            "last ",
          ],
          [[["", "\n"]], undefined],
        ],
        numRuns: 40,
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reports an unreadable input file", async () => {
  await expect(
    Array.fromAsync(linesFromFile(join(tmpdir(), "missing-fetchbase-input"))),
  ).rejects.toThrow("Could not read input file");
});

test("can stop reading a file before EOF", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inputs-"));
  const path = join(dir, "values.txt");
  try {
    writeFileSync(path, "first\nsecond\n");
    for await (const line of linesFromFile(path)) {
      expect(line).toBe("first");
      break;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
