# Resume persistent files by byte offset

This revises ADRs 0003 and 0008 for file inputs. A regular file can be
reopened after a restart, so the worker can start dispatching before it
knows the total. Stdin and positional inputs still need a full import.

Save the absolute path in the collection TOML. Check size and modification
time against SQLite on resume and before committing each batch. These checks
avoid a full scan and cannot detect edits that preserve both values.

Commit the byte offset at a line boundary with queued work, counts and a
durable set of seen keys. The set grows with distinct inputs so even an
overwrite run can recognize a completed key after restart. Discard it and
the checkpoint when the run completes without uncertain outcomes.
