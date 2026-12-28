import { legacySettings, writeSettings } from "./config.ts";
import { requestIdentity } from "./run-config.ts";
import type { Database } from "bun:sqlite";
import { headerStore, targetStore } from "./metadata.ts";

const schema = `
  CREATE TABLE request_headers (id INTEGER PRIMARY KEY, value TEXT NOT NULL UNIQUE);
  CREATE TABLE response_headers (
    id INTEGER PRIMARY KEY, origin TEXT NOT NULL UNIQUE, headers TEXT NOT NULL
  );
  CREATE TABLE exchanges (
    key TEXT PRIMARY KEY NOT NULL,
    timestamp INTEGER NOT NULL,
    duration_ms INTEGER NOT NULL,
    public_ip TEXT,
    method TEXT NOT NULL,
    url TEXT NOT NULL,
    request_header_id INTEGER NOT NULL REFERENCES request_headers(id),
    request_body BLOB,
    status INTEGER,
    final_url TEXT,
    response_header_id INTEGER REFERENCES response_headers(id),
    response_patch TEXT,
    response_body BLOB,
    error TEXT
  );
  CREATE TABLE IF NOT EXISTS body_chunks (
    key TEXT NOT NULL, part INTEGER NOT NULL, bytes BLOB NOT NULL,
    PRIMARY KEY(key,part)
  ) WITHOUT ROWID;
  CREATE TABLE url_templates (id INTEGER PRIMARY KEY, value TEXT NOT NULL UNIQUE);
  CREATE TABLE work (
    key TEXT PRIMARY KEY NOT NULL,
    url TEXT,
    template_id INTEGER REFERENCES url_templates(id),
    method TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'fresh',
    due INTEGER NOT NULL DEFAULT 0,
    attempt INTEGER NOT NULL DEFAULT 0,
    CHECK (url IS NULL OR template_id IS NULL)
  );
`;

const requestsView = `
  CREATE VIEW requests AS
    SELECT key,timestamp,duration_ms,public_ip,method,url,
      (SELECT value FROM request_headers WHERE id=e.request_header_id) AS request_headers,
      request_body,status,final_url,
      CASE WHEN response_header_id IS NULL THEN response_patch
        ELSE (SELECT CASE WHEN e.response_patch IS NULL THEN headers
                    ELSE json_patch(headers,e.response_patch) END
              FROM response_headers WHERE id=e.response_header_id)
      END AS response_headers,
      CASE WHEN length(CAST(response_body AS BLOB))=0 AND EXISTS
        (SELECT 1 FROM body_chunks WHERE key=e.key)
        THEN CASE WHEN typeof(response_body)='text'
          THEN (SELECT group_concat(bytes,'') FROM
            (SELECT bytes FROM body_chunks WHERE key=e.key ORDER BY part))
          ELSE CAST((SELECT group_concat(bytes,'') FROM
            (SELECT bytes FROM body_chunks WHERE key=e.key ORDER BY part)) AS BLOB)
        END
        ELSE response_body END AS response_body,error
    FROM exchanges e;
`;

function migrateResults(db: Database, source: "requests" | "old_exchanges") {
  const headers = headerStore(db);
  // Leave chunks in place and copy inline bodies within SQLite. Reading
  // through the requests view here would assemble potentially huge bodies.
  const rows = db.query<
    {
      key: string;
      request_headers: string;
      final_url: string | null;
      response_headers: string | null;
    },
    []
  >(
    `SELECT key,request_headers,final_url,response_headers FROM ${source} ORDER BY rowid`,
  );
  const copy = db.query(`
    INSERT INTO exchanges
    SELECT key,timestamp,duration_ms,public_ip,method,url,?1,request_body,
      status,final_url,?2,?3,response_body,error FROM ${source} WHERE key=?4
  `);
  for (const row of rows.iterate()) {
    copy.run(
      headers.request(row.request_headers),
      ...headers.response(row.final_url, row.response_headers),
      row.key,
    );
  }
  db.run(`DROP TABLE ${source}`);
}

function migrateQueue(db: Database) {
  const target = targetStore(db);
  const rows = db.query<{ key: string; url: string }, []>(
    "SELECT key,url FROM old_work ORDER BY rowid",
  );
  const copy = db.query(`
    INSERT INTO work(rowid,key,url,template_id,method,state,due,attempt)
    SELECT rowid,key,?1,?2,method,state,due,attempt FROM old_work WHERE key=?3
  `);
  for (const { key, url } of rows.iterate()) copy.run(...target(key, url), key);
  db.run("DROP TABLE old_work");
}

function migrateRun(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS persistent_run(
    id INTEGER PRIMARY KEY CHECK(id=1),request_id TEXT NOT NULL,
    complete INTEGER NOT NULL DEFAULT 0,total INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0)`);
  if (
    db
      .query(
        "SELECT 1 FROM pragma_table_info('persistent_run') WHERE name='settings'",
      )
      .get()
  ) {
    const row = db
      .query<{ settings: string }, []>("SELECT settings FROM persistent_run")
      .get();
    db.exec(
      "ALTER TABLE persistent_run ADD COLUMN request_id TEXT NOT NULL DEFAULT ''; ALTER TABLE persistent_run DROP COLUMN settings",
    );
    if (row) {
      const settings = legacySettings(
        db.filename.replace(/\.sqlite$/, ""),
        row.settings,
      );
      db.run("UPDATE persistent_run SET request_id=?", [
        requestIdentity(settings),
      ]);
      writeSettings(settings);
    }
  }
  db.run("PRAGMA user_version=2");
}

export function ensureSchema(db: Database) {
  const { user_version } = db
    .query<{ user_version: number }, []>("PRAGMA user_version")
    .get()!;
  if (user_version === 2) return;
  if (user_version === 1) {
    db.transaction(() => migrateRun(db))();
    return;
  }
  if (user_version !== 0)
    throw Error("Unsupported Fetchbase database version " + user_version);

  const upgraded = db.transaction(() => {
    const table = db.query(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
    );
    // Keep requests in place during ALTER TABLE. Otherwise SQLite may
    // rewrite user views to reference a temporary table or reject them.
    const original = table.get("requests");
    const results = table.get("exchanges");
    const work = table.get("work");
    if (results) db.run("ALTER TABLE exchanges RENAME TO old_exchanges");
    if (work) db.run("ALTER TABLE work RENAME TO old_work");
    db.exec(schema);
    if (original) migrateResults(db, "requests");
    if (results) {
      db.run("DROP VIEW IF EXISTS requests");
      migrateResults(db, "old_exchanges");
    }
    if (work) migrateQueue(db);
    db.exec(requestsView);
    db.run("CREATE INDEX work_due ON work(state,due)");
    migrateRun(db);
    return original || results || work;
  })();
  // VACUUM cannot run in the transaction. Return the old pages to disk
  // once, after the schema and all data have committed together.
  if (upgraded) db.run("VACUUM");
}
