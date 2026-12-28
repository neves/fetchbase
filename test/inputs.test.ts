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
  const raw = ["  " + url + "  ", "", "\r", url + "/a"];
  const expected = [
    { key: url, url },
    { key: url + "/a", url: url + "/a" },
  ];
  expect(await read(raw)).toEqual(expected);
  expect(await read([], raw)).toEqual(expected);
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
    writeFileSync(path, " a\r\nb\nlast ");
    expect(await Array.fromAsync(linesFromFile(path))).toEqual([
      " a",
      "b",
      "last ",
    ]);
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
