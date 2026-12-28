# bun-s3-test-server

In-memory HTTP fixture for tests using the real Bun S3Client. Each instance
listens on a random loopback port and uses disposable test credentials.

```ts
import { expect, test } from "bun:test";
import { createS3Server } from "bun-s3-test-server";

test("upload", async () => {
  using s3 = createS3Server("photos");
  await s3.client.write("album/name", "summer");
  expect(await s3.objects.get("album/name")?.text()).toBe("summer");
});
```

Use endpoint to configure another path-style client. Inspect requests for
method and key, or seed objects with Blob values. The default bucket is
named bucket. ListObjectsV2 supports prefix filtering, maxKeys and continuation
tokens. Pass a page size as the second argument to force pagination in tests.
The server handles PUT, GET, HEAD, DELETE and the multipart
upload flow used by Bun, including abort. Disposal stops the server.

Use small fixtures. Objects and multipart data live in memory. This is a
subset of S3 without signature or IAM validation, range requests,
versioning or production ETag semantics. Run `bun run verify` here to test.
