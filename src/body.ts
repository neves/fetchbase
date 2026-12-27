import { closeSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Leave room for the transport chunk and the final copy of a small body.
const inlineLimit = 2 * 1024 * 1024;

export class FileBody {
  private directory = mkdtempSync(join(tmpdir(), "fetchbase-body-"));
  readonly path = join(this.directory, "response");

  dispose() {
    rmSync(this.directory, { recursive: true, force: true });
  }

  // A rolled-back batch may need to read the same file again.
  consume(write: (chunk: Uint8Array) => void) {
    const bytes = Buffer.allocUnsafe(256 * 1024);
    const fd = openSync(this.path, "r");
    try {
      let size;
      while ((size = readSync(fd, bytes))) write(bytes.subarray(0, size));
    } finally {
      closeSync(fd);
    }
  }
}

export async function readBody(response: Response) {
  const chunks: Uint8Array[] = [];
  let length = 0;
  let file: FileBody | undefined;
  let sink: ReturnType<Bun.BunFile["writer"]> | undefined;
  try {
    for await (const chunk of response.body ?? []) {
      length += chunk.length;
      if (!sink && length > inlineLimit) {
        file = new FileBody();
        sink = Bun.file(file.path).writer();
        for (const previous of chunks) sink.write(previous);
        chunks.length = 0;
      }
      if (sink) {
        sink.write(chunk);
        await sink.flush();
      } else chunks.push(chunk);
    }
    await sink?.end();
    return file ?? Buffer.concat(chunks, length);
  } catch (error) {
    try {
      await sink?.end();
    } finally {
      file?.dispose();
    }
    throw error;
  }
}
