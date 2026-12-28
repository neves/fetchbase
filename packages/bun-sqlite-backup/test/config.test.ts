import { test, expect } from "bun:test";
import { resolve } from "node:path";
import { parseConfig } from "../src/config.ts";

const one = '[[dbs]]\npath="local.db"\n[dbs.replica]\nurl="s3://bucket/test"';
test("replica and CLI override global defaults, with config-relative paths", () => {
  const raw = `region="us-east-1"
endpoint="https://storage.example.com"
sync-interval="1s"
access-key-id="$BSB_TEST_KEY"
secret-access-key="\${BSB_TEST_SECRET}"
session-token="test-session"
[snapshot]
interval="24h"
retention="7d"
[[dbs]]
path="foo/a.db"
[dbs.replica]
url="s3://bucket/a"
sync-interval="500ms"
[[dbs]]
path="b.db"
[dbs.snapshot]
interval=60
[dbs.replica]
type="s3"
bucket="bucket"
path="b"
compression="none"
region="us-east-2"`;
  Bun.env.BSB_TEST_KEY = "test-id";
  Bun.env.BSB_TEST_SECRET = "secret";
  try {
    const [a, b] = parseConfig(raw, "data");
    expect(a).toMatchObject({
      path: resolve("data/foo/a.db"),
      prefix: "a",
      interval: 500,
      snapshotMs: 86400000,
      retention: 604800000,
      s3: {
        bucket: "bucket",
        region: "us-east-1",
        accessKeyId: "test-id",
        secretAccessKey: "secret",
        sessionToken: "test-session",
      },
    });
    expect(b).toMatchObject({
      path: resolve("data/b.db"),
      interval: 1000,
      snapshotMs: 60000,
      compression: "none",
      s3: { region: "us-east-2" },
    });
    const overrides = parseConfig(raw, ".", {
      region: "auto",
      endpoint: "http://localhost:9000",
      "sync-interval": "2m",
    });
    expect(overrides[1]).toMatchObject({
      interval: 120000,
      s3: { region: "auto", endpoint: "http://localhost:9000" },
    });
  } finally {
    delete Bun.env.BSB_TEST_KEY;
    delete Bun.env.BSB_TEST_SECRET;
  }
});

test("expands references once and supports defaults and literal values", () => {
  const raw = one.replace("local.db", "${BSB_MISSING:-default.db}");
  expect(parseConfig(raw, ".")[0]?.path).toBe(resolve("default.db"));
  expect(parseConfig(raw, ".", { "no-expand-env": true })[0]?.path).toBe(
    resolve("${BSB_MISSING:-default.db}"),
  );
  expect(() =>
    parseConfig(one.replace("local.db", "$BSB_MISSING"), "."),
  ).toThrow("BSB_MISSING");
});

test("rejects invalid configuration before opening any databases", () => {
  for (const raw of [
    "[broken",
    "",
    "dbs=[]",
    "dbs=3",
    "bad=true",
    "dbs=[1]",
    "[[dbs]]\npath='a'",
    "[[dbs]]\npath='a'\nreplica=[]",
    one.replace('"local.db"', '" "'),
    one.replace('"local.db"', "true"),
    one + "\nwrong=1",
    one + '\ntype="file"',
    one + '\nbucket="test"',
    one + '\npath="test"',
    one + "\n" + one,
    one + "\n" + one.replace("local.db", "other.db"),
    one + '\nsync-interval="9999999999999999w"',
    one + "\nregion=5",
    one + '\ncompression="oops"',
    one + "\nsync-interval=0",
    one + "\nsecret-access-key=2",
    one + '\n[dbs.snapshot]\nretention="0w"',
  ]) {
    expect(() => parseConfig(raw, "."), raw).toThrow();
  }
});

test("retention safety switch and custom S3 addressing", () => {
  const config =
    'force-path-style=true\n[snapshot]\nretention="24h"\n[retention]\nenabled=false\n' +
    one;
  expect(parseConfig(config, ".")[0]?.retention).toBeUndefined();
  const [item] = parseConfig(
    config.replace("enabled=false", "enabled=true"),
    ".",
  );
  expect(item?.retention).toBe(86400000);
  expect(item?.s3.virtualHostedStyle).toBe(false);
  for (const invalid of [
    "force-path-style=1",
    'retention.enabled="false"',
    "retention.enabled=true",
    'endpoint="https://localhost:99999"',
  ]) {
    expect(() => parseConfig(invalid + "\n" + one, ".")).toThrow();
  }
});
