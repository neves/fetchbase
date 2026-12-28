import type { Database } from "bun:sqlite";
import { expandUrl } from "./inputs.ts";

// Look up IDs inside the caller's transaction. A failed batch can roll back
// the dictionary rows as well as the results that refer to them.
function dictionary(db: Database, table: "request_headers" | "url_templates") {
  const find = db.query<{ id: number }, [string]>(
    `SELECT id FROM ${table} WHERE value=?`,
  );
  const insert = db.query<{ id: number }, [string]>(
    `INSERT INTO ${table}(value) VALUES (?) RETURNING id`,
  );
  return (value: string) => (find.get(value) ?? insert.get(value)!).id;
}

export function headerStore(db: Database) {
  const request = dictionary(db, "request_headers");
  const find = db.query<{ id: number; headers: string }, [string]>(
    "SELECT id,headers FROM response_headers WHERE origin=?",
  );
  const insert = db.query<{ id: number }, [string, string]>(
    "INSERT INTO response_headers(origin,headers) VALUES (?,?) RETURNING id",
  );
  // HTTP header dictionaries contain strings. A null in a merge patch
  // deletes a field. Fall back to the original JSON if e.g. key order
  // would change, or if the patch would be as large as the whole value.
  const diff = db.query<{ patch: string }, [string, string]>(`
    WITH base AS (SELECT key,value FROM json_each(?1)),
         current AS (SELECT key,value FROM json_each(?2)),
         delta AS (
           SELECT * FROM current EXCEPT SELECT * FROM base
           UNION ALL
           SELECT key,NULL FROM base WHERE key NOT IN (SELECT key FROM current)
         ),
         changes AS (SELECT json_group_object(key,value) AS patch FROM delta)
    SELECT patch FROM changes
    WHERE length(patch)<length(?2) AND json_patch(?1,patch)=?2
  `);
  function response(
    url: string | null,
    headers: string | null,
  ): [number | null, string | null] {
    const origin = URL.parse(url ?? "")?.origin;
    if (!origin || headers === null) return [null, headers];
    const base = find.get(origin);
    if (!base) return [insert.get(origin, headers)!.id, null];
    if (base.headers === headers) return [base.id, null];
    const change = diff.get(base.headers, headers);
    return change ? [base.id, change.patch] : [null, headers];
  }
  return { request, response };
}

export function targetStore(db: Database) {
  const remember = dictionary(db, "url_templates");
  return (
    key: string,
    url: string,
    template?: string,
  ): [string | null, number | null] => {
    if (key === url) return [null, null];
    // Older queues have only the expanded URL. Infer a template only
    // when expansion reproduces the exact string, including escaping.
    const pattern = template ?? url.replaceAll(encodeURIComponent(key), "{}");
    if (expandUrl(pattern, key) === url) return [null, remember(pattern)];
    return [url, null];
  };
}
