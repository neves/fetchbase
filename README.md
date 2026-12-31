# Fetchbase

Fetchbase collects HTTP responses in SQLite. Give it URLs or a URL template
and a list of values. It keeps one result per trimmed input and skips
finished inputs when you run the same collection again.

## Quick install for Linux and macOS

```sh
curl -fsSL https://raw.githubusercontent.com/neves/fetchbase/main/install.sh | sh
```

The installer detects x64 or ARM64, downloads the standalone executable
from [GitHub Releases](https://github.com/neves/fetchbase/releases/latest),
and verifies its SHA-256 checksum before installing it in `~/.local/bin`.
You do not need Bun or Node.js.

```sh
export PATH="$HOME/.local/bin:$PATH"
fetchbase --version
```

To choose another directory, set `FETCHBASE_INSTALL_DIR` on the `sh` side
of the pipe. No administrator privileges are required.

## Install with mise

With [mise](https://mise.jdx.dev/) activated in your shell, install the
standalone executable globally from GitHub Releases.

```sh
mise use -g github:neves/fetchbase@0.0.9
fetchbase --version
```

Use `@latest` instead of `@0.0.9` to select the newest release allowed by
your mise settings.

## Install with Homebrew

On macOS or Linux, add this repository as a [Homebrew](https://brew.sh/) tap
and install the binary for your CPU.

```sh
brew tap neves/fetchbase https://github.com/neves/fetchbase.git
brew install neves/fetchbase/fetchbase
fetchbase --version
```

## Windows

Download the matching `fetchbase-windows-x64.exe` or `fetchbase-windows-arm64.exe`
and its matching `.exe.sha256` file from [GitHub Releases](https://github.com/neves/fetchbase/releases/latest).
Use `Get-FileHash -Algorithm SHA256` to check the executable against its entry.
If it matches, rename it to `fetchbase.exe` and move it to a directory on PATH.

## Install from source

Use [Bun 1.5.0](https://bun.com/docs/installation) and Git. No Node.js
installation is required.

```sh
git clone https://github.com/neves/fetchbase.git
cd fetchbase
bun --version
bun install --frozen-lockfile
bun src/main.ts --version
```

The last command should print `0.0.9`. To install the command for your user,
pack the local checkout and install the resulting archive.

```sh
bun pm pack --filename fetchbase.tgz
bun install -g ./fetchbase.tgz
fetchbase --version
```

If your shell cannot find `fetchbase`, add the directory printed by
`bun pm bin -g` to your PATH. You can also skip the global install and
replace `fetchbase` with `bun src/main.ts` in the examples below.

## Try a collection

Preview two requests without sending traffic or writing files.

```sh
fetchbase --dry-run=0 'https://example.com/{}' first second
fetchbase --dry-run=0 --input values.txt 'https://example.com/{}'
```

Then make one real GET request and check the saved progress.

```sh
fetchbase -o demo https://example.com
fetchbase status -o demo
```

The first command creates `demo.sqlite` and `demo.json` in the current
directory. HTTP and network errors go to `demo.errors.jsonl`. To inspect
the response with the optional SQLite CLI, run the following command.

```sh
sqlite3 demo.sqlite 'SELECT key, status, duration_ms, final_url FROM requests;'
```

Repeat the GET with `-f` to replace the saved result. Use a different
`-o` name for a separate collection. The key is the input before template
substitution, so two templates using the same values share keys.

Fetchbase also looks up your public IP using api.ipify.org during real
collections. Network failures and transient HTTP errors can retry
indefinitely. If DNS resolution fails, a connection is refused, or a host or
network is unreachable, Fetchbase pauses that origin for 60 seconds. It then
tries one queued request. Each failed connection attempt starts another
60-second pause. Other origins can continue. Press Ctrl+C once to finish
active requests and save progress.

## Collection settings

Each collection has its own optional TOML file. Both `-o cities` and
`-c cities.toml` select `cities.toml`, `cities.sqlite` and `cities.json`.
Only the default collection reads `fetchbase.toml`. To migrate an old
configuration with `output = "cities"`, rename it to `cities.toml` and
remove the `output` line.

```sh
fetchbase --persist -o cities -p 5 'https://example.com/{}' -i values.txt
fetchbase stop -c cities.toml
# Edit parallel, rps or delay in cities.toml before resuming.
fetchbase resume -o cities
```

`--persist` saves the effective settings, including command-line overrides,
beside the database. Keep both files together. The worker reads the TOML
on every start. Older persistent runs export their settings on first
writable open. Fetchbase backs up a differing TOML before replacing it.

## Back up a collection to S3

Set AWS credentials in the writer's environment and add this table to
`cities.toml` for automatic backups during collection.

```toml
[backup]
url = "s3://my-bucket/fetchbase/cities"
interval = 30
```

To take a manual snapshot of a stopped collection and restore it under a
new name, run the following commands.

```sh
fetchbase backup -c cities.toml
fetchbase restore s3://my-bucket/fetchbase/cities -o recovered
```

Backups use Zstandard compression by default. Add `retention = "7d"` to
keep a week of recovery history and enable automatic cleanup. Restore a
specific point with `--at 2026-12-25T14:30:00Z`.

Use a trusted private bucket. Keep external input files separately. See
[backup and restore](docs/cli.md#s3-backup-and-restore) for custom endpoints,
snapshot rotation and precautions before resuming a restored collection.

## Build a standalone executable on Linux x64

From the checkout, run the tests, package checks and native build.

```sh
bun run package
(cd dist && sha256sum -c checksums.txt)
```

After the checksum passes, install the executable in a directory on your PATH.

```sh
install -Dm755 dist/fetchbase-linux-x64 "$HOME/.local/bin/fetchbase"
"$HOME/.local/bin/fetchbase" --version
```

The standalone executable runs without Bun. See [native checks](docs/native-checks.md)
for other targets and the [CLI guide](docs/cli.md) for stdin, request
templates, rate limits, credentials and persistent collections.

## License

[MIT](LICENSE)
