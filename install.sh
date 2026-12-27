#!/bin/sh
# Fetchbase user installer. Keep the entry point last for curl | sh.
set -eu

fail() { echo "fetchbase: $*" >&2; exit 1; }

verify() {
    if command -v sha256sum >/dev/null 2>&1; then
        actual=$(sha256sum "$1")
    else
        actual=$(shasum -a 256 "$1")
    fi
    [ "${actual%% *}" = "$2" ] || fail "SHA-256 mismatch for $1"
}

install_source() {
    # Bootstrap from a verified snapshot until the first binary release.
    command -v bun >/dev/null 2>&1 || fail "No binary release yet. Install Bun 1.5.0 and retry."
    [ ! -e "$dest/fetchbase" ] || fail "No binary release available. Keeping existing installation."
    revision=f2882e4a3eccf6d6714402157dc606dbe080aa54
    curl -fsSL "https://codeload.github.com/neves/fetchbase/tar.gz/$revision" -o "$tmp/source.tgz"
    verify "$tmp/source.tgz" 5ceca9dcf76c1b06ed0ed392e322355250ce50d8cfb63ce149ecc1f0fd37e5d4
    mkdir "$tmp/source"
    tar -xzf "$tmp/source.tgz" -C "$tmp/source" --strip-components=1
    chmod 755 "$tmp/source/src/main.ts"
    "$tmp/source/src/main.ts" --version
    dir=$(mktemp -d "$dest/.fetchbase-source.XXXXXX")
    mv "$tmp/source" "$dir/app"
    ln -s "${dir##*/}/app/src/main.ts" "$tmp/fetchbase"
}

main() {
    case $(uname -s) in
        Linux) os=linux ;;
        Darwin) os=darwin ;;
        *) fail "Supported operating systems are Linux and macOS" ;;
    esac
    case $(uname -m) in
        x86_64|amd64) cpu=x64 ;;
        arm64|aarch64) cpu=arm64 ;;
        *) fail "Supported architectures are x64 and ARM64" ;;
    esac
    asset=fetchbase-$os-$cpu
    dest=${FETCHBASE_INSTALL_DIR:-"$HOME/.local/bin"}
    mkdir -p "$dest"
    dest=$(cd "$dest" && pwd)
    [ ! -d "$dest/fetchbase" ] || fail "Destination is a directory"
    tmp=$(mktemp -d "$dest/.fetchbase-install.XXXXXX")
    trap 'rm -rf "$tmp"' EXIT
    trap 'exit 1' HUP INT TERM
    url=https://github.com/neves/fetchbase/releases/latest/download
    status=$(curl -sSL -w '%{http_code}' -o "$tmp/checksums.txt" "$url/checksums.txt")
    case "$status" in
        200)
            digest=$(awk -v name="$asset" '$2 == name {print $1}' "$tmp/checksums.txt")
            [ "${#digest}" -eq 64 ] || fail "Missing or ambiguous checksum for $asset"
            curl -fsSL "$url/$asset" -o "$tmp/fetchbase"
            verify "$tmp/fetchbase" "$digest"
            chmod 755 "$tmp/fetchbase"
            "$tmp/fetchbase" --version
            ;;
        404) install_source ;;
        *) fail "Could not fetch checksums (HTTP $status)" ;;
    esac
    mv -f "$tmp/fetchbase" "$dest/fetchbase"
    echo "Installed $dest/fetchbase"
    case ":$PATH:" in
        *":$dest:"*) ;;
        *) echo "Add $dest to PATH to run fetchbase from any directory." ;;
    esac
}

main
