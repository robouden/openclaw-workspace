#!/usr/bin/env bash
set -euo pipefail

BIN=/root/.local/bin/anytype
REPO=anyproto/anytype-cli
WORKDIR=$(mktemp -d)
trap 'rm -rf "$WORKDIR"' EXIT

log() { echo "[$(date -Iseconds)] $*"; }

current=$("$BIN" --version | awk 'NR==1{print $2}')   # e.g. v0.5.4
release=$(curl -sfL "https://api.github.com/repos/$REPO/releases/latest")
latest=$(grep -oP '"tag_name":\s*"\K[^"]+' <<<"$release" | head -1)

if [[ -z "$latest" ]]; then log "could not determine latest release"; exit 1; fi
if [[ "$current" == "$latest" ]]; then
    log "anytype-cli already up to date ($current)"
    exit 0
fi

log "updating anytype-cli $current -> $latest"
asset="anytype-cli-${latest}-linux-amd64.tar.gz"
cd "$WORKDIR"
curl -sfL -o "$asset" "https://github.com/$REPO/releases/download/$latest/$asset"

# GitHub publishes a sha256 digest per asset in the release API
expected=$(python3 -c '
import sys,json
r=json.load(sys.stdin)
for a in r["assets"]:
    if a["name"]==sys.argv[1]: print((a.get("digest") or "").removeprefix("sha256:"))
' "$asset" <<<"$release")
if [[ -z "$expected" ]]; then log "no published digest, aborting update"; exit 1; fi
if ! echo "$expected  $asset" | sha256sum -c -; then
    log "checksum FAILED, aborting update"; exit 1
fi

tar xzf "$asset" anytype
chmod +x anytype
"$WORKDIR/anytype" --version | grep -q "$latest" || { log "downloaded binary version mismatch, aborting"; exit 1; }

backup="${BIN}.${current}.bak"
cp -p "$BIN" "$backup"

healthy() {
    systemctl is-active --quiet anytype-cli.service || return 1
    for _ in $(seq 1 30); do
        ss -tln | grep -q ':31012 ' && return 0
        sleep 2
    done
    return 1
}

systemctl stop anytype-cli.service
install -m 0755 anytype "$BIN"
systemctl start anytype-cli.service

if healthy && "$BIN" --version | grep -q "$latest"; then
    log "anytype-cli update to $latest succeeded"
else
    log "anytype-cli update FAILED health check, rolling back to $current"
    systemctl stop anytype-cli.service || true
    install -m 0755 "$backup" "$BIN"
    systemctl start anytype-cli.service
    log "rolled back to $current"
    exit 1
fi
