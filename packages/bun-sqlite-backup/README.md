# bun-sqlite-backup

Incremental S3 backups for SQLite. Use the standalone executable to track
writes from other processes, or import the library in a Bun application.

## Standalone executable

Build for the current operating system and CPU from this package directory.
The resulting executable includes Bun and SQLite. Copy it to a machine with
the same platform. No separate runtime or SQLite CLI is required.

```sh
bun run build
./dist/bun-sqlite-backup --help
bun run test:binary
```

The command names and TOML keys follow the
[Litestream getting started guide](https://litestream.io/getting-started/).
This tool uses its own SQLite outbox and manifest format. It cannot restore
Litestream LTX files or read Litestream YAML. Use a separate storage prefix.

Set `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the environment, plus
`AWS_SESSION_TOKEN` for temporary credentials. The MinIO examples also work
with `LITESTREAM_ACCESS_KEY_ID` and `LITESTREAM_SECRET_ACCESS_KEY`. Use a
unique, trusted private prefix for each database and a single publisher.

### Quick start

With MinIO already running on localhost and bucket `mybkt` created, run
the following commands in separate terminals.

```sh
bun-sqlite-backup replicate fruits.db s3://mybkt.localhost:9000/fruits.db
bun-sqlite-backup restore -o fruits2.db s3://mybkt.localhost:9000/fruits.db
```

For AWS, use `s3://mybkt/fruits.db`. For a remote S3-compatible service,
add `-endpoint https://storage.example.com` and `-region us-east-1`.

### TOML configuration

Copy [the example](bun-sqlite-backup.toml.example) to
`bun-sqlite-backup.toml`. Add one `[[dbs]]` entry per database and one
S3 replica per entry. Use an existing SQLite file for each source.

```toml
region = "us-east-1"
sync-interval = "30s"
compression = "zstd"

[snapshot]
interval = "24h"
retention = "7d"

[[dbs]]
path = "fruits.db"
[dbs.replica]
url = "s3://mybkt/fruits.db"

[[dbs]]
path = "orders.db"
[dbs.replica]
type = "s3"
bucket = "mybkt"
path = "orders.db"
sync-interval = "1s"
```

```sh
bun-sqlite-backup databases -config bun-sqlite-backup.toml -json
bun-sqlite-backup replicate -config bun-sqlite-backup.toml
# Stop continuous replication before running a one-off backup.
bun-sqlite-backup replicate -once -force-snapshot
bun-sqlite-backup replicate -once -enforce-retention fruits.db
bun-sqlite-backup restore -o earlier.db -timestamp 2026-12-25T14:30:00Z fruits.db
bun-sqlite-backup detach fruits.db
```

- Config lookup checks `-config FILE` (also `-c`), `BUN_SQLITE_BACKUP_CONFIG`,
  the local `bun-sqlite-backup.toml`, then `/etc/bun-sqlite-backup.toml`.
  Use `-config -` for stdin. Paths in TOML resolve relative to the file.
  Command-line paths and stdin configuration use the working directory.
- Omit the database argument to replicate every configured database.
  Pass a configured database path to select one. Direct S3 URLs bypass
  configuration and cannot be combined with `-config`.
- CLI options override per-replica settings, then database settings, then
  global defaults. Set `sync-interval` and `compression` at any of those
  TOML levels. Use `[dbs.snapshot]` to override `[snapshot]` for one database.
  Intervals accept integer seconds or a positive integer with ms, s, m, h,
  d or w. The maximum interval is 2147483647 milliseconds.
- Set `region`, `endpoint`, `force-path-style`, `access-key-id`,
  `secret-access-key` and `session-token` globally or in `[dbs.replica]`.
  Prefer environment credentials. TOML strings expand `$VAR`, `${VAR}`
  and `${VAR:-default}` once. Missing variables without a default fail
  validation. Use `-no-expand-env` to keep references literal.
- Retention is off until `snapshot.retention` is set. Use a positive
  integer with h, d or w. Set `enabled = false` in `[retention]` to disable
  the configured window. `-enforce-retention` runs cleanup even on an idle
  one-off sync. `-force-snapshot` and `-enforce-retention` require `-once`.
- Restore uses the configured source path unless you pass `-o`. Direct
  URL restores require a destination. Use `-if-db-not-exists` to skip an
  existing destination or `-if-replica-exists` to skip a missing manifest.
  Use `replicate -restore-if-db-not-exists` to recover a missing source before
  syncing. This requires an existing backup.
- Single and double dashes work. The original `watch`, `backup`, `--interval`,
  `--snapshot`, `--at` and `restore URL NEW_DB` forms remain available.

### Capture and recovery

**Replication modifies the source schema.** It requires write access
to the database and its directory. The first sync installs persistent
triggers and `__bsb_` tables in one transaction, then takes a full snapshot.
Every normal SQLite connection records changed keys, including connections
opened before installation. Triggers remain active between invocations, even
if the initial upload fails. Monitor free space while backups are offline.
The adjacent `-bsb-lock` file prevents competing local backup processes.
Keep the same database path and avoid hard-link aliases.

Subsequent syncs upload pending changes or do nothing when idle. Continuous replication
retries errors after the interval and attempts a final sync on SIGINT or
SIGTERM. Replication starts a fresh chain on a schema or destination change
or after the snapshot interval. Use `backup --snapshot` to force a full
upload after changing remote storage. Reuse the same flags on scheduled
invocations. The CLI defaults to Zstandard, a 30-second watch interval and
a daily snapshot. Use `--compression none` for raw parts. Set `--retention`
explicitly to archive previous chains and enable cleanup.

Stop replication and sync pending changes before detach. Detach removes tracking
objects and discards pending changes, leaving application tables and remote
backups intact. Restores exclude tracking objects and refuse existing
database files and SQLite sidecars. A restored database needs a new initial
backup. Use SQLite files only, with ordinary SQL writes. Writes that bypass
SQLite triggers, including direct incremental BLOB writes, are outside the
capture contract. WAL is recommended to limit contention during snapshots.

The standalone triggers look up potential conflicts on ordinary unique
indexes before INSERT and UPDATE, so REPLACE works with recursive triggers
disabled. Unique expression indexes are unsupported. Reserve `__bsb_` for
the tool. Do not combine embedded and standalone capture on the same file.
The standalone command handles SQLite only. Use Fetchbase's own CLI for
collection TOML and application-specific recovery.

## Embedded library

The caller controls activation, flush timing and retries.

```ts
import { Database } from "bun:sqlite";
import { createBackup, restore } from "bun-sqlite-backup";

using db = new Database("app.sqlite");
const store = new Bun.S3Client({ bucket: "backups" });
using backup = createBackup(db, store, "app/primary");
await backup.flush(); // publish a snapshot
// Commit normal application writes on db.
await backup.flush(); // publish a delta, or return false when idle
await restore(store, "app/primary", "recovered.sqlite");
```

Skip createBackup entirely when disabled. The writer needs no wrappers or
commit callbacks. Activation installs temporary triggers and enables recursive
triggers to observe REPLACE deletions. close() removes them and restores the
previous setting. Closing the connection also removes temporary triggers.
Local outbox tables remain on disk. Closing does not flush.

Pass an optional string as `{ attachment }` in the fourth argument of
`createBackup` to include small application metadata in the manifest.
`restore` returns the attachment after publishing the database. The attachment
is stored in plaintext.

## Compression and S3 retention

The library defaults to raw SQLite parts. Pass `compression: "zstd"` for
streaming Zstandard. Restore verifies the checksum before decoding and
supports mixed raw and compressed chains. Allow temporary disk space for
both representations.

```ts
import {
  createBackup,
  manifestAt,
  restore,
  withRetention,
} from "bun-sqlite-backup";

const prefix = "app/primary";
const client = new Bun.S3Client({ bucket: "backups" });
const store = withRetention(client, prefix, 7 * 86400000, console.warn);
using backup = createBackup(db, store, prefix, { compression: "zstd" });
await backup.flush();
// After normal writes, flush deltas and rotate periodically.
await backup.flush({ snapshot: true });
const point = await manifestAt(client, prefix, Date.now());
await restore(client, prefix, "copy.sqlite", point);
```

Use an exclusive prefix with one publisher and strongly consistent listing.
The wrapper archives the previous manifest before publishing a new snapshot.
After publication it prunes expired chains, preserving current and shared
parts. A cleanup failure invokes the error callback and is retried on the
next snapshot. The age argument is milliseconds. The standalone
`prune(client, prefix, cutoff)` takes an absolute Unix millisecond cutoff.
Serialize it with the publisher. The client needs list, read, write and
delete access. Objects without known manifests are never collected.
`manifestAt` selects a retained capture at or before a Unix millisecond time.

## Recovery contract

- Embedded capture requires one writer connection and one backup instance.
  Leave recursive triggers enabled during capture. Reserve the __bsb_ name
  prefix and the bsb attached database alias. Use ordinary SQLite tables.
  Virtual tables, generated columns and columns named rowid are unsupported.
- Call flush outside transactions. Await it before another flush or close.
  SQLite stages each part synchronously on local disk. Network I/O is async.
  Writes during upload are queued for the next flush. Failed uploads leave
  entries pending. Monitor disk usage during extended outages.
- Each activation defaults to a new snapshot. Pass { resume: true } only
  when all writes since the last backup were captured and the same remote
  objects remain available. After schema changes or VACUUM, close and reopen
  the backup for a fresh snapshot. Use flush({ snapshot: true }) to shorten
  the restore chain. Without retention, old objects remain in the store.
- Use a trusted private store. The manifest contains executable schema SQL.
  SHA-256 detects damaged parts but does not authenticate the manifest.
  Each part is a SQLite file holding rows and changed keys. The manifest
  lists the snapshot followed by ordered deltas. Keep all referenced parts.
- Restore into a new path without SQLite sidecars. Restore replays parts
  locally, checks integrity and foreign keys, then creates a hard link to
  publish without replacing an existing file. The filesystem must support
  hard links. Only the main database is backed up. External files, extensions,
  custom SQL functions and application configuration are outside the format.

Run `bun run verify` in this package after installing workspace dependencies.
