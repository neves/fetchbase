import type { Database } from "bun:sqlite";
import { recovery } from "./recovery.ts";
import { expandUrl, type Input } from "./inputs.ts";
import { targetStore } from "./metadata.ts";
import { results, type Result } from "./results.ts";

type Entry = Input & { method: string };
type Attempt = Entry & { attempt: number };

export function workQueue(db: Database, fileBacked = false) {
  const store = results(db);
  const target = targetStore(db);
  const policy = recovery();
  db.function("available_at", policy.available);
  db.function("expand_url", expandUrl);
  const urlSql = `CASE WHEN template_id IS NULL THEN coalesce(url,key)
    ELSE expand_url((SELECT value FROM url_templates WHERE id=work.template_id),key) END`;
  db.exec(`
    ${
      fileBacked
        ? ""
        : `CREATE TEMP TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY) WITHOUT ROWID;
    DELETE FROM seen;
    INSERT INTO seen SELECT key FROM work;`
    }
    UPDATE work SET state = CASE
      WHEN method IN ('GET','HEAD','PUT','DELETE','OPTIONS','TRACE') THEN 'retry'
      ELSE 'uncertain' END
    WHERE state = 'active';
  `);
  const remember = db.query(
    `INSERT OR IGNORE INTO ${fileBacked ? "file_seen" : "seen"} VALUES (?)`,
  );
  const enqueue = db.query(`
    INSERT OR IGNORE INTO work (key,url,template_id,method)
    SELECT ?1,?2,?3,?4 WHERE ?5 OR NOT EXISTS (SELECT 1 FROM requests WHERE key=?1)
  `);
  const admitInTransaction = (
    { key, url, template, method }: Entry,
    overwrite: boolean,
  ) => {
    if (!remember.run(key).changes) return "duplicate";
    const parsed = URL.parse(url);
    if (
      !parsed ||
      !["http:", "https:"].includes(parsed.protocol) ||
      parsed.username ||
      parsed.password
    )
      return "invalid";
    return enqueue.run(
      key,
      ...target(key, url, template),
      method,
      Number(overwrite),
    ).changes
      ? "added"
      : "skipped";
  };
  const admit = db.transaction(admitInTransaction);

  const claim = db.query<Attempt, [string, number]>(`
    UPDATE work SET state='active', attempt=attempt+1
    WHERE rowid = (
      SELECT rowid FROM work WHERE state=?1 AND due<=?2 AND available_at(${urlSql})<=?2
      ORDER BY due,rowid LIMIT 1
    )
    RETURNING key,${urlSql} AS url,method,attempt
  `);
  let preferRetry = true;
  function take(now: number) {
    const job = claim.get(preferRetry ? "retry" : "fresh", now);
    if (job) {
      preferRetry = !preferRetry;
      return job;
    }
    return claim.get(preferRetry ? "fresh" : "retry", now);
  }

  const remove = db.query("DELETE FROM work WHERE key=?");
  const defer = db.query("UPDATE work SET state=?,due=? WHERE key=?");
  // Commit the HTTP result and the disposition of its input together.
  const finish = db.transaction(
    (result: Result, outcome: "done" | "uncertain" | number) => {
      store.write(result);
      const key = result.request.key;
      if (outcome === "done") remove.run(key);
      else if (outcome === "uncertain") defer.run("uncertain", 0, key);
      else defer.run("retry", outcome, key);
    },
  );
  const next = db.query<{ due: number | null }, []>(
    "SELECT min(due) AS due FROM work WHERE state='retry'",
  );
  const uncertain = db.query<{ n: number }, []>(
    "SELECT count(*) AS n FROM work WHERE state='uncertain'",
  );
  const ready = db.query(
    `SELECT 1 FROM work WHERE state IN ('fresh','retry') AND due<=?1 AND available_at(${urlSql})<=?1 LIMIT 1`,
  );
  const due = db.query<{ due: number | null }, []>(
    `SELECT min(max(due,available_at(${urlSql}))) as due FROM work WHERE state IN ('fresh','retry')`,
  );
  return {
    policy,
    ready: (now: number) => !!ready.get(now),
    due: () => due.get()!.due,
    admit,
    admitInTransaction,
    add: (entry: Entry, overwrite: boolean) =>
      admit(entry, overwrite) === "added",
    take,
    finish,
    nextRetry: () => next.get()!.due,
    uncertain: () => uncertain.get()!.n,
  };
}
