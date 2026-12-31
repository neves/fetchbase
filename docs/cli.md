# Fetchbase 0.0.9

This specification covers the CLI and collection configuration.

## Installation and execution

The planned public commands are `bun install -g fetchbase` and `bunx fetchbase`. The latter uses Bun’s cache without requiring a global installation. Use only Bun APIs and no third-party runtime libraries. Node.js compatibility is out of scope. npm is acceptable only if it directly executes the native binary.

Use English for code, comments, documentation, CLI output and commits. License the project under MIT.

### Standalone installation

Download the executable for your operating system and CPU from [GitHub Releases](https://github.com/neves/fetchbase/releases). No package manager, Bun or Node.js installation is required.

1. Compare the file's SHA-256 digest against the checksum published with the same release. Use `sha256sum FILE` on Linux, `shasum -a 256 FILE` on macOS or `Get-FileHash FILE -Algorithm SHA256` in PowerShell. Stop if the values differ.
2. On Linux or macOS, rename the file to `fetchbase`, run `chmod +x fetchbase` and verify with `./fetchbase --version`. On Windows, rename it to `fetchbase.exe` and run `.\fetchbase.exe --version` in PowerShell.
3. To run it from any directory, move the executable into a directory on your PATH.

### Standalone installers and upgrades

Planned Linux and macOS installer:

```sh
curl -fsSL https://raw.githubusercontent.com/neves/fetchbase/main/install.sh | sh
```

Planned Windows installer:

```powershell
irm https://raw.githubusercontent.com/neves/fetchbase/main/install.ps1 | iex
```

Both installers detect the OS and CPU, select the corresponding release asset, verify its SHA-256 digest and install it for the current user without administrator privileges.

For standalone installations, `fetchbase --upgrade` explicitly checks GitHub Releases for a newer version. Verify the downloaded binary against the checksum from the same release before replacing the installed executable. Leave the current executable intact on verification failure. Never check for updates during normal execution.

## Usage

```sh
fetchbase https://example.com
fetchbase 'https://viacep.com.br/ws/{}/json/' 01001000 02002000
fetchbase 'https://viacep.com.br/ws/{}/json/' < ceps.txt
fetchbase --parallel 5 --rps 10 --delay 200 < urls.txt
fetchbase --dry-run 'https://viacep.com.br/ws/{}/json/' 01001000
```

With no arguments and an interactive stdin, show help without creating files or making requests. Otherwise read inputs from positional arguments, a file selected with `-i FILE`, or stdin. `--input` reads one input per line, takes precedence over stdin, and cannot be combined with positional values. A URL positional may still specify the request URL or template. Trim surrounding whitespace and ignore empty inputs.

Each input is a complete URL or a value substituted for `{}` in the URL, headers or body. The URL can be fixed when only headers or the body contain placeholders. Apply `encodeURIComponent` to URL substitutions and JSON string escaping to substitutions inside JSON strings.

Use the trimmed input before substitution as the primary key. Schedule each key only once per run, even with `--overwrite`. Retries belong to the same scheduled input. Different URL templates share the same key space in a database. Use separate output names such as `-o viacep` and `-o brasilapi` to store independent results for the same input.

Default to GET. Supplying a body with `-d` implies POST unless `-X` specifies a method. Use `-H` for headers.

Write results to `fetchbase.sqlite`, progress to `fetchbase.json` and errors to `fetchbase.errors.jsonl` in the current directory. Change the shared base name with `-o`. Skip definitive results by default. Replace them with `--overwrite`.

| Option        | Alias |
| ------------- | ----- |
| `--output`    | `-o`  |
| `--input`     | `-i`  |
| `--parallel`  | `-p`  |
| `--rps`       | `-r`  |
| `--delay`     | `-D`  |
| `--overwrite` | `-f`  |
| `--header`    | `-H`  |
| `--data`      | `-d`  |
| `--method`    | `-X`  |
| `--dry-run`   | `-n`  |
| `--help`      | `-h`  |
| `--version`   | `-v`  |
| `--upgrade`   | —     |
| `--config`    | `-c`  |
| `--persist`   | —     |
| `--monitor-url` | — |
| `--monitor-interval` | — |
| `--monitor-method` | — |

## Configuration

Each collection reads only its own TOML file. The default collection uses
`fetchbase.toml`. Both `-c` and `-o` accept a collection path with or without
the final `.toml`. If supplied together they must select the same collection.
For example, `-c data/viacep.toml` and `-o data/viacep` both use
`data/viacep.toml` and write `data/viacep.sqlite`, `data/viacep.json` and
`data/viacep.errors.jsonl`. Remove the old `output` key and name the file
after the collection instead.

For a new collection the file is optional. Explicit CLI values override TOML
values and the remaining options use built-in defaults. See
[`fetchbase.toml.example`](fetchbase.toml.example) for the supported settings.

```toml
url = "https://viacep.com.br/ws/{}/json/"
parallel = 10
rps = 20
delay = 100
overwrite = false

[headers]
Accept = "application/json"
```

Support environment variable references such as `Authorization = "Bearer ${API_TOKEN}"` in TOML. Persist only credential references. Never write resolved secrets to stored configuration, results, logs or previews.

Validate arguments and configuration before starting a run. Reject unknown options, unknown configuration keys and invalid values immediately with an explanatory message. This validation is separate from operational retries.

## S3 backup and restore

Add a table to the collection TOML to enable automatic backups.

```toml
[backup]
url = "s3://my-bucket/fetchbase/cities"
enabled = true
interval = 30
snapshot-interval = 86400
compression = "zstd"
# retention = "7d"
region = "us-east-1"
# endpoint = "https://storage.example.com"
```

Use a dedicated bucket prefix per collection with a single publisher.
Supply AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and, when needed,
AWS_SESSION_TOKEN in the writer's environment. A background service needs
its own environment. Keep secrets out of TOML. Use a trusted private bucket
and an HTTPS endpoint outside local tests. Restore executes the saved SQLite
schema and reads the saved TOML. Checksums detect damaged parts but do not
authenticate the manifest.

Only url is required. Prefix components accept letters, numbers, periods,
underscores and hyphens. The optional endpoint is an HTTP(S) origin for an
S3-compatible service. Set enabled to false for manual use only. Omitting
the table disables automatic backups. Dry runs never access S3.

Both intervals are positive integer seconds. A foreground run or persistent
worker starts a full snapshot when collection starts, after persistent import
and credential checks. Every interval (default 30), it uploads changed rows
and deletions since the previous publication. Idle intervals skip the upload.
The first sync due after snapshot-interval (default 86400) starts a new chain.
A graceful stop waits for outstanding uploads and performs one final sync.
Completing a persistent file run drops checkpoint tables and requires a new
snapshot. Staging a part uses local disk and synchronous SQLite work. Uploads
run asynchronously. Failed uploads warn and retry at the next interval.
A final failure leaves local results intact and prints a warning.

```sh
fetchbase backup -c cities.toml
fetchbase backup s3://my-bucket/fetchbase/cities -o cities --region us-east-1
fetchbase restore s3://my-bucket/fetchbase/cities -o recovered
fetchbase restore -c cities.toml --endpoint https://storage.example.com
fetchbase restore s3://my-bucket/fetchbase/cities --at 2026-12-25T14:30:00Z -o earlier
```

The optional positional URL, --endpoint and --region override the TOML for
these commands. A manual backup takes the collection lock and writes a full
snapshot of an existing database. Stop a running writer first. The manifest
includes the collection TOML settings, excluding comments and transient CLI
overrides. Use environment references for sensitive headers. Treat response
data, URLs, bodies and other configuration values as private. External input
files, progress JSON and error logs are excluded. Keep the original input
file separately with its absolute path, size and modification time intact.

Restore checks each part, SQLite integrity and foreign keys before publishing
a new database. It refuses existing databases and SQLite sidecars. The target
filesystem must support hard links. A missing TOML is created with automatic
backup disabled to protect the source prefix. An existing TOML is preserved
and must match the saved request settings before resume. Review the target
prefix before enabling backups. Restore never starts HTTP collection.

Pending non-idempotent requests
become uncertain because a later attempt may already have reached the remote
service. For a restored non-idempotent file run, resume requires an explicit
choice if unread input remains. Use --retry-uncertain to send those inputs
and retry uncertain work, or --skip-uncertain to discard both.

### Compression, history and retention

The CLI streams each snapshot and incremental part through Zstandard by
default. Set `compression = "none"` to keep new parts uncompressed. Restore
detects the codec per part and verifies the stored bytes before decoding.
Existing uncompressed backups remain readable. Provide temporary disk space
for both the raw and compressed part. The manifest and TOML remain plaintext.

Automatic deletion is off by default. Set `retention = "7d"` to archive the
previous manifest under `history/` on each full snapshot, including manual
backups. Use a positive integer followed by h, d or w for hours, days or
weeks. Grant the publisher read, write, list and delete access restricted
to this collection. Keep a single publisher and use a strongly consistent
object store. Avoid independent lifecycle rules on referenced objects.

After publishing a full snapshot, Fetchbase removes archived chains whose
last capture is older than the window. It preserves every part referenced
by the current or any retained chain. Failed cleanup warns and retries on
the next full snapshot. There is no separate cleanup daemon. Expired chains
can remain longer when a collection is idle. Removing retention stops future
archiving and cleanup. Objects with no known manifest, including orphaned
uploads, are left alone. Versioned buckets may retain older object versions.

Restore defaults to the latest published state. With `--at`, supply an ISO
timestamp including seconds and a time zone. Fetchbase lists the history
and restores the most recent available capture at or before that time. It
fails if no qualifying capture exists. Recovery granularity follows the
actual snapshots and increments. A legacy manifest without timestamps is
dated when first archived. Earlier capture times cannot be reconstructed.

## Exit codes

| Code | Meaning                                               |
| ---- | ----------------------------------------------------- |
| 0    | Successful completion, including recorded HTTP errors |
| 1    | Unrecoverable internal error                          |
| 2    | Invalid arguments or configuration                    |
| 3    | Database already in use by another writer             |
| 130  | Manual interruption                                   |

## Scheduling

Apply all three limits together, including on retries.

| Option         | Default   | Behavior                                           |
| -------------- | --------- | -------------------------------------------------- |
| `--parallel N` | 1         | Allow up to N simultaneous requests.               |
| `--rps N`      | Unlimited | Space starts globally by at least 1000/N ms.       |
| `--delay M`    | 0         | Each worker waits M ms after its request finishes. |

With `-p 5 -r 10 -D 200`, starts are at least 100 ms apart. Each worker waits 200 ms after its response while the others can continue.

## Dry run

Print planned requests in HTTP format with credentials redacted. Send no traffic, including public IP lookups. Write neither SQLite data nor progress files. With `--dry-run[=ms]`, each simulated request occupies a worker for a random duration between 50% and 150% of the base time. The default is 1000 ms (500–1500 ms). Zero makes simulated requests instantaneous. All scheduling limits apply, with worker delay starting after simulation.

## HTTP and recovery

Accept only HTTP and HTTPS URLs. Log malformed URLs and unsupported schemes as permanent input errors, skip retries and continue with other inputs.

Accept gzip, deflate and Brotli. Store the decompressed body and apply the hybrid storage rules to those bytes. Buffer at most 8 MiB of body data per response in memory. Spill larger responses to temporary files and avoid loading the full body back into memory during persistence.

Follow redirects and rotate through dozens of User-Agent profiles. Look up the public IP at startup and every five minutes. On lookup failure, store NULL and continue.

Use Retry-After, RateLimit-* and X-RateLimit-* headers to slow down before exhausting the quota. On 429 or 503, pause only the affected origin for 60 seconds or the server's requested wait, whichever is longer. Send a single probe, repeat the wait if still blocked and resume concurrency on success.

For EHOSTUNREACH, ENETUNREACH, ENOTFOUND, EAI_AGAIN and ECONNREFUSED, pause the affected origin for 60 seconds. Allow one queued request through as a probe. Wait another 60 seconds after each failed connection and resume concurrency when connectivity returns.

Limit each attempt to 15 seconds. Retry DNS failures, timeouts, connection failures and other 5xx responses every 60 seconds indefinitely. Release the worker while waiting. Schedule new inputs and due retries fairly. Other 4xx responses are definitive, including 403 and 404.

Append one JSON line for every HTTP status of 400 or higher and every network error, including retries. Record timestamp, key, status, duration in ms, attempt number and error message. Persist the latest HTTP response even on error. Without a response, store NULL status and an error message. Retry transient failures on restart.

Operational failures must not terminate the process. Retry failed local operations every minute. On write failure, retain the response in a bounded memory queue and retry only the write.

On the first Ctrl+C, stop dispatching, cancel retry waits, let active requests finish, flush results and write the final interrupted status. A second Ctrl+C forces immediate exit.

## Restart recovery

Automatic startup is off by default. With `--persist`, stream stdin and positional inputs into a durable SQLite queue before sending the first request. Once import completes, the run can resume after reboot without the original stdin. A pipe cannot recover unread input after a reboot during import.

Register the run with systemd on Linux, launchd on macOS or Task Scheduler on Windows. Prefer user services. Start before login where supported and authorized. Retain the registration across unexpected failures, shutdowns and reboots. Remove it on completion or deliberate Ctrl+C interruption.

For every run using SQLite, acquire an exclusive OS-managed lock for the database before processing. Reject concurrent Fetchbase writers for the same database. The OS must release the lock when the process exits.

During stdin import, stderr and the progress JSON update every second. The `imported` count includes nonblank inputs read before deduplication. SQLite commits batches of 1,000 inputs and the remaining batch at EOF.

With `--persist -i values.txt`, Fetchbase saves the absolute file path as
`input` in the collection TOML and starts the service without scanning the file.
A relative `input` in TOML resolves beside that TOML. Keep the file readable
and unchanged until completion. Resume checks its size and modification time
and seeks to the last committed byte offset. A fixed URL with no placeholders
still represents one request and ignores the file.

The worker queues up to 64 lines at a time. SQLite commits each batch with
its offset and keeps one key per distinct input until completion, including
with `--overwrite`. Pending retries and uncertain requests also use SQLite.

Before starting, `--persist` writes the effective settings to the collection
TOML, including CLI overrides and credential references. A different existing
file is backed up as `NAME.toml.<unique-id>.bak` before replacement. Keep the
TOML alongside the database when moving a collection. The worker reads it
at startup, including after a reboot. Stop the collection before editing
`parallel`, `rps` or `delay`, then resume to apply the changes.

SQLite stores progress and a fingerprint of the URL, method, body, headers
input path and overwrite policy. Changing those fields during a persistent run requires
a new collection. Restore a missing or damaged TOML before resuming.
If import is interrupted, replay the original input list with `--persist`.
Fetchbase skips already imported keys and cannot dispatch a partial import.

After file registration or successful import, hand the run to the background service and return control of the terminal to the caller. The service owns the writer lock during collection.

On restart, requeue in-flight idempotent requests. For non-idempotent requests such as POST and PATCH, mark the outcome as uncertain and require an explicit decision before replay. Apply the same protection to timeouts and connection losses when the request may already have been sent. This rule overrides automatic retries. Continue processing unrelated inputs. An uncertain outcome is a per-input condition, not a reason to stop the whole run.

If a required credential is missing after restart, enter `waiting`, log only the variable name and check again every 60 seconds. Resume when it becomes available. A running process cannot see changes to its parent shell environment. Recovery must reload the service environment or restart the worker with updated credentials.

### Managing persistent runs

```sh
fetchbase status
fetchbase status -o viacep
fetchbase status --watch
fetchbase stop
fetchbase resume
fetchbase resume --retry-uncertain
fetchbase resume --skip-uncertain
```

Use `-o` or `-c` to select a collection for any management command. `status` reads progress without taking the writer lock. With `--watch`, refresh the fixed-width terminal display every second. Ctrl+C exits only the viewer.

`stop` asks the active collection to stop dispatching requests and waits for
the writer to release its lock (up to 45 seconds). Active requests finish
and results are flushed first. A persistent worker pauses and disables
automatic startup while preserving its queue and configuration. A foreground
run exits as interrupted, just as it would on Ctrl+C. `resume` re-enables automatic startup and continues the saved queue in the background without requiring the original input after a completed import.

Use `resume --retry-uncertain` to explicitly requeue uncertain inputs or `resume --skip-uncertain` to skip them without resending. Reject both flags together. Plain `resume` preserves unresolved entries and continues other work. Keep unresolved entries visible in status and exclude them from completed results until resolved.

## Remote monitoring

Set `--monitor-url` to send the same JSON shown by `fetchbase status` to an
HTTP or HTTPS endpoint. By default Fetchbase sends a POST every 60 seconds.
Use a positive whole number of seconds for `--monitor-interval` and POST,
PUT or PATCH for `--monitor-method`.

```sh
fetchbase --monitor-url https://monitor.example.com/status \
  --monitor-interval 15 --monitor-method PATCH -i urls.txt
```

The equivalent collection settings go before `[headers]` in the TOML file.

```toml
monitor-url = "https://monitor.example.com/status"
monitor-interval = 15
monitor-method = "PATCH"
```

The first update goes out after one interval during collection. Fetchbase
also sends a final update on completion, pause or graceful interruption,
even for short runs. Persistent workers read these settings on each start.
Dry runs and the initial persistent import send no updates.

Monitoring uses `Content-Type: application/json` and does not forward collection
headers or follow redirects. Keep secrets out of the URL because persistent
runs save it in TOML. Delivery failures produce a warning and collection
continues. Each delivery times out after five seconds or one interval,
whichever is shorter.

## Progress

Refresh a single stderr line every second. Reserve stdout for data and dry runs. Use fixed widths except for the final column.

```text
DATE/TIME            ELAPSED        PROGRESS    REQ/S     AVG   RETRY          ETA  COMPLETED/TOTAL
2026-12-27 15:30:00  05d19:08:29       42.00%     9.8   320ms      45   06d03:12:00  42000/100000
```

Update JSON every second and at shutdown. States are `importing`, `running`, `waiting`, `paused`, `interrupted` and `completed`. Use `importing` while loading persistent inputs and `paused` after a requested stop. Terminal elapsed and ETA clocks use `DDdHH:MM:SS` after 24 hours; shorter durations remain `HH:MM:SS`.
The JSON snapshot includes `sqlite_size_bytes`, the current size of the main SQLite database file in bytes, and `sqlite_size`, the same size formatted for display.

When only delayed retries remain, stay in `waiting` and display a countdown to the next attempt in the terminal. Do not mark the run complete while retries remain.

```json
{
  "status": "running",
  "total": 100000,
  "completed": 42000,
  "percentage": 42,
  "skipped": 1000,
  "pending": 57950,
  "retrying": 45,
  "active": 5,
  "rps": 9.8,
  "min_duration_ms": 80,
  "avg_duration_ms": 320,
  "max_duration_ms": 920,
  "elapsed_seconds": 4200,
  "elapsed_human": "1h 10m 0s",
  "sqlite_size_bytes": 5242880,
  "sqlite_size": "5.0 MB",
  "eta_seconds": 5918,
  "eta_human": "1h 38m 38s"
}
```

For persistent files, a background scan counts distinct nonblank inputs while requests run. Until the scan finishes, `percentage` measures bytes queued as a fraction of file size and total and ETA remain unknown. The worker caches the count for resume. Once the total is known, calculate `percentage` as `100 * completed / total`. While stdin has an unknown total, set total, percentage and both ETA fields to null. Completed includes skipped entries. Do not count them twice.

## SQLite

Fetchbase automatically upgrades older databases the first time it opens them
for writing. For a saved run, Fetchbase exports the settings beside the
database before committing removal of the SQLite settings column. The
upgrade from the original unversioned schema also runs `VACUUM` once.
Allow temporary disk space for that rebuild.
Keep a backup before upgrading if you need to use an older Fetchbase binary.
Reading the progress file with `status` leaves the database untouched.

Continue to query `requests` with SQLite. It exposes complete headers and
bodies even when Fetchbase stores repeated headers and queued URL templates
only once. Header reconstruction uses SQLite's built-in JSON functions.

Stream stdin and persist the retry queue in SQLite for bounded memory and recovery after restart. Use one writer and reuse prepared statements. Commit every 100 records or one second, whichever comes first. Flush pending records on graceful shutdown. Measure throughput and memory under representative workloads.

Use `journal_mode=WAL`, `synchronous=NORMAL`, `temp_store=MEMORY`, `cache_size=-65536` (64 MiB) and `mmap_size=268435456` (256 MiB). Power loss can discard recent transactions.

Store the original key, method, full requested URL, final URL, final status, duration in ms, request timestamp, public IP, request and final response headers as separate JSON dictionaries, and both bodies. Redact Authorization, Cookie and Set-Cookie by default in storage, logs and previews. Use Unix milliseconds in SQLite and ISO 8601 UTC in JSON and JSONL.

Declare `request_body` and `response_body` as BLOB in a non-STRICT table. Evaluate each body's Content-Type independently, ignoring case and media type parameters. For `text/*`, `application/json` and `application/xml`, bind TEXT only if UTF-8 decoding is valid and re-encoding reproduces the original bytes exactly. Otherwise bind the original bytes as BLOB, including binary, unknown and missing media types. Preserve the original JSON serialization.

```sql
SELECT key, response_body ->> '$.logradouro' AS logradouro
FROM requests
WHERE typeof(response_body) = 'text' AND json_valid(response_body);
```

## Releases

Current version: `0.0.9`. Increment only the patch until the maintainer explicitly requests a minor release. Roadmap entries do not authorize version bumps.

Require 100% line, function and branch coverage before distribution builds. Use deterministic tests with local HTTP servers, temporary SQLite databases and simulated clocks.

Use Bun 1.5.0 with `bun build --compile --aot --trim` to minimize standalone executable size. Both AOT and trim are experimental. Trigger GitHub Actions on `v*` tags. Test each final executable and publish binaries and SHA-256 checksums on GitHub Releases for Linux, macOS and Windows on x64 and ARM64 where Bun AOT supports them.

Keep asset names independent of version so that `https://github.com/neves/fetchbase/releases/latest/download/<asset>` remains stable. Publish only supported builds and list their SHA-256 digests in `checksums.txt`.

```text
fetchbase-linux-x64
fetchbase-linux-arm64
fetchbase-darwin-x64
fetchbase-darwin-arm64
fetchbase-windows-x64.exe
fetchbase-windows-arm64.exe
checksums.txt
```
