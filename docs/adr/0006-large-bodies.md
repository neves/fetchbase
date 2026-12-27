# Store large responses as ordered chunks

Bun 1.5.0 exposes no incremental SQLite BLOB writer. Binding an entire
temporary file would defeat the per-response buffer limit. Keep the
non-STRICT table from [ADR 0002](0002-body-storage.md) as `exchanges` and
expose the original columns through the read-only `requests` view. Rename
the old table on first open. Consumers that wrote directly to `requests`
must use the Fetchbase writer to preserve chunk consistency.

Spill above 2 MiB to leave room for transport and decoding. Write 256 KiB
chunks in the result transaction. For a chunked body, the empty TEXT or
BLOB in `exchanges` identifies the storage class after streaming UTF-8
validation. No chunks means the inline value is the actual body.
Only queries selecting the body assemble the bytes and pay the full
memory cost, subject to SQLite's single-value length limit.
