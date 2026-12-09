#!/usr/bin/env bash
# Regenerate API types from the *installed* opencode binary and pin the extension to that version.
# Usage: npm run gen:api   (then review the type errors from `npm run typecheck`)
set -euo pipefail
cd "$(dirname "$0")/.."
OC="${OPENCODE_BIN:-$(command -v opencode || echo "$HOME/.opencode/bin/opencode")}"
VER="$("$OC" --version | grep -oE '[0-9]+\.[0-9]+\.[0-9]+')"
PORT=$((40000 + RANDOM % 20000)); PW="$(head -c 24 /dev/urandom | base64 | tr -dc A-Za-z0-9)"
TMP="$(mktemp -d)"
( cd "$TMP" && OPENCODE_SERVER_PASSWORD="$PW" "$OC" serve --hostname 127.0.0.1 --port "$PORT" >/dev/null 2>&1 ) &
SPID=$!; trap 'kill $SPID 2>/dev/null || true; rm -rf "$TMP"' EXIT
for _ in $(seq 1 40); do curl -sf -o /dev/null -u "opencode:$PW" "http://127.0.0.1:$PORT/api/info" && break; sleep 0.25; done
OUT="schema/opencode-$VER.openapi.json"
curl -sf -u "opencode:$PW" "http://127.0.0.1:$PORT/openapi.json" > "$OUT"
npx openapi-typescript "$OUT" -o src/gen/opencode-api.ts
node -e '
const fs=require("fs");const p=JSON.parse(fs.readFileSync("package.json"));const v=process.argv[1];
const [a,b]=v.split(".");p.opencode={version:v,range:`~${a}.${b}.0`,schema:process.argv[2]};
fs.writeFileSync("package.json",JSON.stringify(p,null,2)+"\n");' "$VER" "$OUT"
echo "Pinned to opencode $VER ($OUT). Run: npm run typecheck"
