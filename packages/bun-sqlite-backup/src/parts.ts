import type { Store } from "./index.ts";

// lib.dom narrows Bun's supported stream formats to the browser subset.
type Codec = new (format: Bun.CompressionFormat) => CompressionStream;

export type Compression = "none" | "zstd";

async function digest(file: Bun.BunFile) {
  const hash = new Bun.CryptoHasher("sha256");
  for await (const chunk of file.stream()) hash.update(chunk);
  return hash.digest("hex");
}

// Legacy parts have a bare SHA-256 id. Keep the codec on each part so
// changing the setting on a resumed writer cannot mislabel earlier parts.
export function partKey(prefix: string, id: string) {
  const match = /^([0-9a-f]{64})(\.zst)?$/.exec(id);
  if (!match) throw Error("Invalid backup part");
  return prefix + "/" + match[1] + ".sqlite" + (match[2] ?? "");
}

export async function upload(
  store: Store,
  prefix: string,
  path: string,
  compression: Compression,
) {
  let file = Bun.file(path);
  const compressed = compression === "zstd";
  if (compressed) {
    const stream = file
      .stream()
      .pipeThrough(new (CompressionStream as Codec)("zstd"));
    await Bun.write(path + ".zst", new Response(stream));
    file = Bun.file(path + ".zst");
  }
  const id = (await digest(file)) + (compressed ? ".zst" : "");
  await store.write(partKey(prefix, id), file);
  return id;
}

export async function download(
  store: Store,
  prefix: string,
  id: string,
  path: string,
) {
  const compressed = id.endsWith(".zst");
  const file = Bun.file(compressed ? path + ".zst" : path);
  await Bun.write(file, store.file(partKey(prefix, id)));
  if ((await digest(file)) !== id.slice(0, 64))
    throw Error("Backup checksum mismatch");
  if (compressed) {
    const stream = file
      .stream()
      .pipeThrough(new (DecompressionStream as Codec)("zstd"));
    await Bun.write(path, new Response(stream));
  }
}
