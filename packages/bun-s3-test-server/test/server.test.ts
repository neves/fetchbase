import { expect, test } from "bun:test";
import { createS3Server } from "../src/index.ts";

test("the real client can put, head, read and delete binary objects", async () => {
  using s = createS3Server("photos");
  const key = "data/hello world";
  const file = s.client.file(key);
  expect(await file.exists()).toBe(false);
  await file.write(new Uint8Array([0, 255]));
  expect(await file.exists()).toBe(true);
  expect(await file.bytes()).toEqual(new Uint8Array([0, 255]));
  expect(s.objects.get(key)?.size).toBe(2);
  await file.delete();
  expect(s.objects.size).toBe(0);
  expect(s.requests.map((r) => r.method)).toEqual([
    "HEAD",
    "PUT",
    "HEAD",
    "GET",
    "DELETE",
  ]);
  expect((await fetch(s.endpoint + "/other/key")).status).toBe(404);
  expect(
    (await fetch(s.endpoint + "/photos/key", { method: "POST" })).status,
  ).toBe(501);
});

test("multipart uploads remain invisible until completed", async () => {
  using s = createS3Server();
  const file = s.client.file("large");
  const writer = file.writer({ partSize: 5 * 1024 * 1024 });
  writer.write(new Uint8Array(6 * 1024 * 1024).fill(7));
  writer.write("end");
  await writer.end();
  expect(s.requests.filter((r) => r.method === "PUT")).toHaveLength(2);
  const bytes = await file.bytes();
  expect(bytes.length).toBe(6 * 1024 * 1024 + 3);
  expect(bytes[0]).toBe(7);
  expect(bytes.slice(-3)).toEqual(new TextEncoder().encode("end"));
});

test("invalid and aborted multipart uploads publish nothing", async () => {
  using s = createS3Server();
  const url = s.endpoint + "/bucket/key";
  for (const method of ["POST", "DELETE"]) {
    const xml = await (
      await fetch(url + "?uploads", { method: "POST" })
    ).text();
    const upload =
      url + "?uploadId=" + xml.split("<UploadId>")[1]!.split("<")[0];
    expect((await fetch(upload, { method })).status).toBe(
      method === "POST" ? 400 : 204,
    );
    expect((await fetch(upload, { method })).status).toBe(404);
  }
  expect(s.objects.size).toBe(0);
});

test("lists matching keys in order and continues across pages", async () => {
  using s = createS3Server();
  for (const k of ["other", "p/b", "p/a"]) s.objects.set(k, new Blob(["x"]));
  const one = await s.client.list({ prefix: "p/", maxKeys: 1 });
  expect(one.contents?.map((c) => c.key)).toEqual(["p/a"]);
  expect(one.isTruncated).toBe(true);
  const two = await s.client.list({
    prefix: "p/",
    continuationToken: one.nextContinuationToken,
  });
  expect(two.contents?.map((c) => c.key)).toEqual(["p/b"]);
  expect(two.isTruncated).toBe(false);
  expect((await s.client.list()).contents).toHaveLength(3);
});
