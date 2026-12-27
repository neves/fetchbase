import { FileBody } from "./body.ts";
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
    body: Uint8Array | FileBody;
  } | null;
};

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function textual(type: string | null | undefined) {
  return /^(?:text\/[^;]+|application\/(?:json|xml))\s*(?:;|$)/i.test(
    type ?? "",
  );
}

function storedBody(
  body: string | Uint8Array | undefined,
  type: string | null | undefined,
) {
  if (body === undefined) return null;
  const bytes = typeof body === "string" ? Buffer.from(body) : body;
  if (!textual(type)) return bytes;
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
  if (
    db
      .query(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='requests'",
      )
      .get()
  ) {
    db.run("ALTER TABLE requests RENAME TO exchanges");
  }
  db.exec(`CREATE TABLE IF NOT EXISTS exchanges (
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
  );
  CREATE TABLE IF NOT EXISTS body_chunks (
    key TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY(key,part)
  ) WITHOUT ROWID;
  CREATE VIEW IF NOT EXISTS requests AS
    SELECT key,timestamp,duration_ms,public_ip,method,url,request_headers,request_body,
      status,final_url,response_headers,
      CASE WHEN length(CAST(response_body AS BLOB))=0 AND EXISTS
        (SELECT 1 FROM body_chunks WHERE key=e.key)
        THEN CASE WHEN typeof(response_body)='text'
          THEN (SELECT group_concat(bytes,'') FROM
            (SELECT bytes FROM body_chunks WHERE key=e.key ORDER BY part))
          ELSE CAST((SELECT group_concat(bytes,'') FROM
            (SELECT bytes FROM body_chunks WHERE key=e.key ORDER BY part)) AS BLOB)
        END
        ELSE response_body END AS response_body,error
    FROM exchanges e;`);
  const clear = db.query("DELETE FROM body_chunks WHERE key=?");
  const append = db.query("INSERT INTO body_chunks VALUES(?,?,?)");
  function saveBody(key: string, response: Result["response"]) {
    clear.run(key);
    const type = response?.headers.get("content-type");
    const body = response?.body;
    if (!(body instanceof FileBody)) return storedBody(body, type);
    let part = 0;
    let utf8 = textual(type)
      ? new TextDecoder("utf-8", { fatal: true })
      : undefined;
    body.consume((chunk) => {
      append.run(key, part++, chunk);
      try {
        utf8?.decode(chunk, { stream: true });
      } catch {
        utf8 = undefined;
      }
    });
    try {
      utf8?.decode();
    } catch {
      utf8 = undefined;
    }
    return utf8 ? "" : Buffer.alloc(0);
  }
  const save = db.query(`INSERT OR REPLACE INTO exchanges (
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
      saveBody(request.key, response),
      error,
    );
  }
  return { write: db.transaction(write) };
}
