#!/bin/sh
set -eu
root=$(mktemp -d)
trap 'rm -rf "$root"' EXIT
export HOME="$root" PATH="$root:$PATH"
cat > "$root/curl" <<'CURL'
#!/bin/sh
while [ "$#" -gt 0 ]; do
    case "$1" in
        -o) shift; output=$1 ;;
        https://*) file=${1##*/} ;;
    esac
    shift
done
cp "$HOME/$file" "$output"
if [ "$file" = checksums.txt ]; then printf 200; fi
CURL
chmod +x "$root/curl"
for os in Linux Darwin; do
    for cpu in x86_64 arm64; do
        # The generated uname script reads its own first argument.
        # shellcheck disable=SC2016
        printf '#!/bin/sh\ncase "$1" in -s) echo %s ;; -m) echo %s ;; esac\n' "$os" "$cpu" > "$root/uname"
        chmod +x "$root/uname"
        name=$(echo "$os" | tr '[:upper:]' '[:lower:]')
        asset=fetchbase-$name-$(echo "$cpu" | sed s/x86_64/x64/)
        printf '#!/bin/sh\necho "%s"\n' "$asset" > "$root/$asset"
        (cd "$root" && sha256sum "$asset" > checksums.txt)
        sh < install.sh
        [ "$("$HOME/.local/bin/fetchbase" --version)" = "$asset" ]
        echo tampered >> "$root/$asset"
        if sh < install.sh; then exit 1; fi
        [ "$("$HOME/.local/bin/fetchbase" --version)" = "$asset" ]
    done
done
