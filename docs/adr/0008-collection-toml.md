# Keep settings beside each collection

This revises the configuration decision in [ADR 0003](0003-persistent-runs.md).
The queue still has to finish importing before dispatch. The worker receives
the absolute collection base and reads its TOML on each start. Both `-c` and
`-o` select that base, with an optional `.toml` suffix. There is no shared
configuration lookup.

Persistent imports save the effective settings before queueing inputs. The
TOML contains credential references. SQLite stores the import checkpoint
and a fingerprint of request settings so an edit cannot silently change the
meaning of pending work. Pacing edits apply on the next start.

Schema version 2 exports existing persistent settings to the TOML beside
the database, using the current database location even after a move. The
writer backs up differing contents and renames a temporary file into place
before committing the database change. If the database transaction rolls
back, the old settings remain available for retry. Identical files are
left alone. Back up both files together.
