import type { Database } from "bun:sqlite";
import { sensitive, type renderRequest } from "./requests.ts";

export type Result = {
  request: ReturnType<typeof renderRequest>;
  timestamp: number;
  duration: number;
  ip: string | null;
  error: string | null;
  response: {
    status: number;
    url: string;
    headers: Headers;
    body: Uint8Array;
  } | null;
};

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function storedBody(
  body: string | Uint8Array | undefined,
  type: string | null | undefined,
) {
  if (body === undefined) return null;
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  if (!/^(?:text\/[^;]+|application\/(?:json|xml))\s*(?:;|$)/i.test(type ?? ""))
    return bytes;
  try {
    // Strict UTF-8 has a unique encoding. Keep a leading BOM as a character.
    return decoder.decode(bytes);
  } catch {
    return bytes;
  }
}

function responseHeaders(headers: Headers) {
  const safe: Record<string, string> = Object.create(null);
  for (const [name, value] of headers) {
    safe[name] = sensitive.has(name) ? "[redacted]" : value;
  }
  return JSON.stringify(safe);
}

export function results(db: Database) {
  db.run(`CREATE TABLE IF NOT EXISTS requests (
    key TEXT PRIMARY KEY NOT NULL,
    timestamp INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    public_ip TEXT,
    method TEXT NOT NULL,
    url TEXT NOT NULL,
    request_headers TEXT NOT NULL,
    request_body BLOB,
    status INTEGER,
    final_url TEXT,
    response_headers TEXT,
    response_body BLOB,
    error TEXT
  )`);
  const save = db.query(`INSERT OR REPLACE INTO requests (
    key, timestamp, duration_ms, public_ip, method, url, request_headers, request_body,
    status, final_url, response_headers, response_body, error
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`);
  function write({
    request,
    response,
    timestamp,
    duration,
    ip,
    error,
  }: Result) {
    save.run(
      request.key,
      timestamp,
      duration,
      ip,
      request.method,
      request.target.href,
      JSON.stringify(request.safeHeaders),
      storedBody(request.body, request.headers["content-type"]),
      response?.status ?? null,
      response?.url ?? null,
      response ? responseHeaders(response.headers) : null,
      storedBody(response?.body, response?.headers.get("content-type")),
      error,
    );
  }
  return { write };
}
