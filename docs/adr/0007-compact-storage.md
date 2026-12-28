# Share repeated HTTP metadata and upgrade existing collections

Store each distinct redacted request header dictionary once. Use the first
redacted response headers from each final origin as a shared base. For later
responses, store a JSON merge patch only if it is smaller and SQLite can
reproduce the exact header JSON. Otherwise keep the full value. The
[`requests` view](0006-large-bodies.md) reconstructs headers using built-in
SQLite functions so existing readers can keep querying it.

For a full URL input, the collection key already contains the target. For a
template, store its ID and expand the original key with the same URL encoding
used at ingestion. Legacy queues only have expanded URLs. Use an inferred
template only when expansion reproduces the stored URL exactly. Use that
same reconstructed URL for scheduling and dispatch.

The first writer upgrades unversioned databases under the existing writer
lock. Move results and queued work in a transaction with `PRAGMA user_version=1`.
Preserve queue order and recovery state, leave body chunks and persistent run
settings in place, and copy inline bodies inside SQLite. If conversion fails,
the next open can retry the original database. Reject unknown schema versions.

Run `VACUUM` after committing the upgrade to reclaim the old pages. This costs
time and temporary disk space on the first open. If compaction is interrupted,
the upgraded data is already committed and the unused pages remain available
for reuse.
