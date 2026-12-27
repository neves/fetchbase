# Native package verification

Run `bun install --frozen-lockfile` with Bun 1.5.0. On Linux x64, run
`bun run package` to verify coverage, install a local tarball, run the
installed command and `bunx` with only Bun on PATH, and build the native
executable. The build compares AOT with and without trimming and exercises
the trimmed executable with a local HTTP server and SQLite. Only the
tested binary and its SHA-256 entry move into the output set.

The manual [Native compatibility workflow](../.github/workflows/native-check.yml)
runs coverage and package checks on Linux before allowing any build. Each
native job checks the actual OS and CPU, builds both variants, and tests
the final executable with no runtime on PATH. Manual runs retain tested binaries as artifacts. On version tags, each successful matrix job publishes its binary and matching .sha256 file immediately. The first successful upload makes the draft public. The combined checksums.txt follows when all six jobs pass.

Bun 1.5.0 AOT cannot cross-compile. The six candidate targets below need
independent native checks. A missing runner or toolchain is an unverified
target. A failed build or smoke test excludes that target from distribution.
See [ADR 0005](adr/0005-runtime.md).

| Host | Asset | [GitHub Actions verification](https://github.com/neves/fetchbase/actions/runs/52165294300) |
| --- | --- | --- |
| Linux x64 | `fetchbase-linux-x64` | Built and tested |
| Linux ARM64 | `fetchbase-linux-arm64` | Built and tested |
| macOS x64 | `fetchbase-darwin-x64` | Built and tested |
| macOS ARM64 | `fetchbase-darwin-arm64` | Built and tested |
| Windows x64 | `fetchbase-windows-x64.exe` | Built and tested |
| Windows ARM64 | `fetchbase-windows-arm64.exe` | Built and tested |

Each native build writes its own `dist/checksums.txt` with the stable asset
name. On Linux, run `cd dist && sha256sum -c checksums.txt` to verify it.
