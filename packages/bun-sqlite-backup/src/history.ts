import type { Manifest, Store } from "./index.ts";
import { partKey } from "./parts.ts";

function sha256(text: string) {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function parse(text: string) {
  const manifest: Manifest & { savedAt: number } = JSON.parse(text);
  if (
    manifest.format !== 1 ||
    !Array.isArray(manifest.parts) ||
    !manifest.parts.length ||
    !Number.isSafeInteger(manifest.savedAt)
  )
    throw Error("Invalid historical manifest");
  return manifest;
}

async function* history(client: Bun.S3Client, prefix: string) {
  const folder = prefix + "/history/";
  let continuationToken: string | undefined;
  do {
    const page: Bun.S3ListObjectsResponse = await client.list({
      prefix: folder,
      continuationToken,
    });
    if (page.isTruncated && !page.nextContinuationToken)
      throw Error("Incomplete S3 listing");
    for (const { key } of page.contents ?? []) {
      if (!/^([a-f0-9]{64})\.json$/.test(key.slice(folder.length))) continue;
      const text = await client.file(key).text();
      if (key !== folder + sha256(text) + ".json")
        throw Error("Historical manifest checksum mismatch");
      yield { key, manifest: parse(text) };
    }
    continuationToken = page.nextContinuationToken;
  } while (continuationToken);
}

// Inspect every retained reference before deleting anything. A failed delete
// leaves its expired manifest available for an idempotent retry.
export async function prune(
  client: Bun.S3Client,
  prefix: string,
  cutoff: number,
) {
  const current = parse(await client.file(prefix + "/manifest.json").text());
  const live = new Set(current.parts.map((id) => partKey(prefix, id)));
  const expired = new Map<string, string[]>();
  for await (const { key, manifest } of history(client, prefix)) {
    const keys = manifest.parts.map((id) => partKey(prefix, id));
    if (manifest.savedAt < cutoff) expired.set(key, keys);
    else for (const part of keys) live.add(part);
  }
  for (const [key, parts] of expired) {
    for (const part of parts)
      if (!live.has(part)) {
        await client.delete(part);
        live.add(part);
      }
    await client.delete(key);
  }
}

// A dedicated prefix has one publisher. Archive the previous complete chain
// before a full snapshot replaces it. Incrementals only extend the current one.
export function withRetention(
  client: Bun.S3Client,
  prefix: string,
  ageMs: number,
  onError: (error: unknown) => void,
): Store {
  if (!Number.isSafeInteger(ageMs) || ageMs <= 0)
    throw Error("Invalid retention period");
  return {
    file: (key) => client.file(key),
    async write(key, value) {
      if (
        key !== prefix + "/manifest.json" ||
        typeof value !== "string" ||
        parse(value).parts.length > 1
      )
        return client.write(key, value);
      const prior = client.file(key);
      if (await prior.exists()) {
        const old: Manifest = await prior.json();
        // Legacy manifests have no timestamp. Grant a full retention window.
        old.savedAt ??= Date.now();
        const text = JSON.stringify(old);
        parse(text);
        await client.write(prefix + "/history/" + sha256(text) + ".json", text);
      }
      const written = await client.write(key, value);
      await prune(client, prefix, Date.now() - ageMs).catch(onError);
      return written;
    },
  };
}

// Each archived manifest includes the snapshot and every subsequent delta.
// Select a prefix of one chain, never mix parts from different snapshots.
export async function manifestAt(
  client: Bun.S3Client,
  prefix: string,
  at: number,
) {
  let selected: Manifest | undefined;
  let latest = -Infinity;
  function consider(m: Manifest) {
    const times = m.times ?? [m.savedAt];
    for (let i = times.length - 1; i >= 0; i--) {
      const time = times[i];
      if (time != null && time <= at && time >= latest) {
        latest = time;
        const count = m.times ? i + 1 : m.parts.length;
        selected = {
          ...m,
          savedAt: time,
          parts: m.parts.slice(0, count),
          times: m.times?.slice(0, count),
        };
        break;
      }
    }
  }
  for await (const { manifest } of history(client, prefix)) consider(manifest);
  consider(await client.file(prefix + "/manifest.json").json());
  if (!selected) throw Error("No retained backup at or before this time");
  return selected;
}
