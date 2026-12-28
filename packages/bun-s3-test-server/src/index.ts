/** A loopback-only, path-style S3 fixture. No real credentials are needed. */
export function createS3Server(bucket = "bucket", pageSize = 1000) {
  const objects = new Map<string, Blob>();
  const requests: { method: string; key: string }[] = [];
  const uploads = new Map<string, Map<number, Blob>>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const { method } = request;
      if (!pathname.startsWith("/" + bucket + "/"))
        return new Response(null, { status: 404 });
      const key = decodeURIComponent(pathname.slice(bucket.length + 2));
      requests.push({ method, key });
      if (method === "GET" && searchParams.get("list-type") === "2") {
        const prefix = searchParams.get("prefix") ?? "";
        const start = Number(searchParams.get("continuation-token"));
        const limit = Math.min(
          pageSize,
          Number(searchParams.get("max-keys")) || 1000,
        );
        const keys = [...objects.keys()]
          .filter((k) => k.startsWith(prefix))
          .sort();
        const page = keys.slice(start, start + limit);
        const more = start + limit < keys.length;
        const token = more
          ? `<NextContinuationToken>${start + limit}</NextContinuationToken>`
          : "";
        const contents = page
          .map((k) => `<Contents><Key>${Bun.escapeHTML(k)}</Key></Contents>`)
          .join("");
        return new Response(
          `<ListBucketResult><IsTruncated>${more}</IsTruncated>${token}${contents}</ListBucketResult>`,
          { headers: { "content-type": "application/xml" } },
        );
      }
      if (method === "POST" && searchParams.has("uploads")) {
        const id = crypto.randomUUID();
        uploads.set(key + "/" + id, new Map());
        return new Response(
          `<InitiateMultipartUploadResult><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`,
        );
      }
      const id = searchParams.get("uploadId");
      if (id) {
        const upload = key + "/" + id;
        const parts = uploads.get(upload);
        if (!parts) return new Response(null, { status: 404 });
        if (method === "PUT") {
          const n = Number(searchParams.get("partNumber"));
          parts.set(n, await request.blob());
          return new Response(null, { headers: { etag: '"part-' + n + '"' } });
        }
        uploads.delete(upload);
        if (method === "DELETE") return new Response(null, { status: 204 });
        const ordered = Array.from(
          (await request.text()).matchAll(/<PartNumber>(\d+)<\/PartNumber>/g),
          (m) => parts.get(Number(m[1])),
        );
        if (!ordered.length || ordered.includes(undefined))
          return new Response(null, { status: 400 });
        objects.set(key, new Blob(ordered as Blob[]));
        return new Response(
          '<CompleteMultipartUploadResult><ETag>"test"</ETag></CompleteMultipartUploadResult>',
        );
      }
      if (method === "PUT") {
        objects.set(key, await request.blob());
        return new Response(null, { headers: { etag: '"test"' } });
      }
      if (method === "DELETE") {
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (method !== "GET" && method !== "HEAD")
        return new Response(null, { status: 501 });
      const data = objects.get(key);
      if (!data) return new Response(null, { status: 404 });
      return new Response(method === "HEAD" ? null : data, {
        headers: { "content-length": String(data.size), etag: '"test"' },
      });
    },
  });
  const endpoint = server.url.origin;
  const client = new Bun.S3Client({
    endpoint,
    bucket,
    region: "us-east-1",
    accessKeyId: "test",
    secretAccessKey: "test",
  });
  return {
    client,
    endpoint,
    objects,
    requests,
    [Symbol.dispose]() {
      server.stop(true);
    },
  };
}
