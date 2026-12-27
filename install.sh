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
    curl -fsSL "$url/$asset.sha256" -o "$tmp/checksums.txt" ||
        fail "No verified binary available for $asset yet"
    digest=$(awk -v name="$asset" '$2 == name {print $1}' "$tmp/checksums.txt")
    [ "${#digest}" -eq 64 ] || fail "Missing or ambiguous checksum for $asset"
    curl -fsSL "$url/$asset" -o "$tmp/fetchbase"
    verify "$tmp/fetchbase" "$digest"
    chmod 755 "$tmp/fetchbase"
    "$tmp/fetchbase" --version
    mv -f "$tmp/fetchbase" "$dest/fetchbase"
    echo "Installed $dest/fetchbase"
    case ":$PATH:" in
        *":$dest:"*) ;;
        *) echo "Add $dest to PATH to run fetchbase from any directory." ;;
    esac
}

main
