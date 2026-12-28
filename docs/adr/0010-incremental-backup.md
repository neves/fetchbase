# Track changed SQLite keys in a transactional outbox

Keep the backup engine independent of Fetchbase. An application opts in on
its single Bun SQLite writer. Temporary triggers enqueue changed row identifiers
in persistent tables in the same transaction as each write. Rollbacks leave
nothing to send. Closing the writer removes its triggers. An ordinary run
without activation pays no per-write cost and needs no S3 configuration.

Capture the current rows for those keys in one consistent transaction. Publish
the object before its manifest and acknowledge only captured queue entries
after both writes succeed. A fresh activation starts a snapshot because the
writer may have run without triggers. Explicit resume requires uninterrupted
capture. Schema changes also require a fresh snapshot.

This decision covers SQLite only. The Fetchbase CLI coordinates
the collection TOML with the database and leaves external input files to the operator (ADRs 0008
and 0009). It preserves uncertain outcomes (ADR 0004) and schedules fresh
snapshots around dynamic table creation.
Keep scheduling, retry policy, retention and credentials outside the engine.

## Experiment to revisit SQLite Session Extension

In a local smoke test with Bun 1.5.0 and SQLite 3.54.1, ENABLE_SESSION was
enabled. Bun's built-in node:sqlite exposed DatabaseSync.createSession(),
session.changeset() and applyChangeset(). Applying a changeset to another
database reproduced a BLOB in a composite-key WITHOUT ROWID table and a
deletion, excluding a rolled-back insert. See the
[SQLite session documentation](https://sqlite.org/sessionintro.html).

Sessions consolidate repeated changes and can omit a row inserted and
deleted during one session. They observe only the connection they belong
to. The current bun:sqlite writer has no equivalent session API. Opening a
second connection cannot capture its writes. The JavaScript changeset API
also materializes a buffer, and unexported session state is lost on crash.

For a future comparison, use the same collection workload with an adapted
node:sqlite writer. Give file_input and file_total explicit primary keys,
preserve work queue ordering explicitly, and force snapshots for DDL.
Include large chunked bodies, replacements, retries, rollback and a killed
writer between commit and export. Compare peak RSS, commit latency, throughput,
bytes transferred and restore time. Verify restored rows, BLOBs, order,
foreign keys and import checkpoints. Require a durable gap detection strategy
or a fresh snapshot after an unclean stop before enabling incremental resume.

## Standalone SQLite publishers

The standalone command cannot install temporary triggers on the application's
writer connections. It opts into persistent triggers that record writes even
while the command is stopped. A separate SQLite lock serializes local publishers.
Install triggers under an immediate transaction, compare the schema cookie on
each sync, and start a snapshot if the schema or destination changes. Recheck
the schema inside the capture transaction to avoid mixing different layouts.

REPLACE can delete a conflicting row without firing its DELETE trigger when
recursive triggers are disabled on another connection. Before INSERT and
UPDATE, record conflicting keys using the columns and collations of unique
indexes. Reject unique expression indexes during installation. The extra
lookups and persistent outbox writes are costs of standalone capture. Keep
the original temporary triggers for embedded Fetchbase collections.
