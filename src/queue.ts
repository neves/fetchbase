import type { Database } from "bun:sqlite";
import type { Input } from "./inputs.ts";
import { results, type Result } from "./results.ts";

type Entry = Input & { method: string };
type Attempt = Entry & { attempt: number };

export function workQueue(db: Database) {
  const store = results(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS work (
      key TEXT PRIMARY KEY NOT NULL,
      url TEXT NOT NULL,
      method TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'fresh',
      due INTEGER NOT NULL DEFAULT 0,
      attempt INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS work_due ON work(state, due);
    CREATE TEMP TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY) WITHOUT ROWID;
    DELETE FROM seen;
    UPDATE work SET state = CASE
      WHEN method IN ('GET','HEAD','PUT','DELETE','OPTIONS','TRACE') THEN 'retry'
      ELSE 'uncertain' END
    WHERE state = 'active';
  `);
  const remember = db.query("INSERT OR IGNORE INTO seen VALUES (?)");
  const enqueue = db.query(`
    INSERT OR IGNORE INTO work (key,url,method)
    SELECT ?1,?2,?3 WHERE ?4 OR NOT EXISTS (SELECT 1 FROM requests WHERE key=?1)
  `);
  const add = db.transaction(
    ({ key, url, method }: Entry, overwrite: boolean) => {
      if (!remember.run(key).changes) return false;
      return enqueue.run(key, url, method, Number(overwrite)).changes === 1;
    },
  );

  const claim = db.query<Attempt, [string, number]>(`
    UPDATE work SET state='active', attempt=attempt+1
    WHERE rowid = (
      SELECT rowid FROM work WHERE state=? AND due<=?
      ORDER BY due,rowid LIMIT 1
    )
    RETURNING key,url,method,attempt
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
  return {
    add,
    take,
    finish,
    nextRetry: () => next.get()!.due,
    uncertain: () => uncertain.get()!.n,
  };
}
