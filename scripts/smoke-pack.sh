#!/usr/bin/env bash
# Pack the package, install the tarball into an empty directory, and use it from there.
# Everything it writes, including the database, stays in a scratch directory that is
# removed on exit. Agent CLIs are replaced by a stub; no real agent is started.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SCRATCH="$(cd "$(mktemp -d "${TMPDIR:-/tmp}/agent-handoff-smoke.XXXXXX")" && pwd -P)"
export TMPDIR="$SCRATCH" npm_config_cache="$SCRATCH/npm-cache"

# Everything long-running is a background job, so that a signal is handled at once and
# cleanup finds it. smoke-pack.test.ts covers this.
cleanup() {
  trap '' HUP INT TERM
  local pids
  pids="$(jobs -p)"
  if [ -n "$pids" ]; then
    kill $pids 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 $pids 2>/dev/null || break
      sleep 0.1
    done
    kill -9 $pids 2>/dev/null || true
    wait 2>/dev/null || true
  fi
  rm -rf "$SCRATCH"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

ok()   { printf '✓ %s\n' "$*"; }
fail() {
  printf '✗ %s\n' "$*" >&2
  [ ! -s "$SCRATCH/server.log" ] || { echo "--- server log" >&2; cat "$SCRATCH/server.log" >&2; }
  exit 1
}

# ── Contents ─────────────────────────────────────────────────
cd "$ROOT"
rm -rf dist   # a leftover file must not hide a missing one
bun run build >/dev/null

npm pack --dry-run --json --ignore-scripts > "$SCRATCH/pack.json"
bun -e '
  const { readdirSync } = require("node:fs");
  const [pack, root] = process.argv.slice(1);
  const packed = new Set(JSON.parse(require("node:fs").readFileSync(pack, "utf8"))[0].files.map((f) => f.path));
  const groups = [
    ["migrations", ".sql", "migrations"],
    ["src/roles", ".yaml", "dist/roles"],
    ["src/roles/prompts", ".md", "dist/roles/prompts"],
  ];
  for (const [from, ext, to] of groups) {
    const files = readdirSync(`${root}/${from}`).filter((f) => f.endsWith(ext));
    const missing = files.filter((f) => !packed.has(`${to}/${f}`));
    if (files.length === 0 || missing.length > 0) {
      console.error(`✗ ${to}: ${missing.length} of ${files.length} ${ext} files not packed: ${missing.join(", ")}`);
      process.exit(1);
    }
    console.log(`✓ packed ${files.length} ${to}/*${ext}`);
  }
' "$SCRATCH/pack.json" "$ROOT"

# ── Install ──────────────────────────────────────────────────
# Re-stamp the version, as a release does, so a hardcoded version cannot pass.
VERSION="9.8.7-smoke.1"
mkdir -p "$SCRATCH/stage" "$SCRATCH/app" "$SCRATCH/home" "$SCRATCH/bin"
npm pack --silent --ignore-scripts --pack-destination "$SCRATCH/stage" >/dev/null
tar -xzf "$SCRATCH"/stage/*.tgz -C "$SCRATCH/stage"
(
  cd "$SCRATCH/stage/package"
  npm version "$VERSION" --no-git-tag-version --allow-same-version >/dev/null
  npm pack --silent --ignore-scripts --pack-destination "$SCRATCH" >/dev/null
)
cd "$SCRATCH/app"
npm install --prefix "$SCRATCH/app" --silent --no-audit --no-fund "$SCRATCH"/*.tgz
ok "installed into an empty directory"

# ── Isolated environment ─────────────────────────────────────
for agent in claude codex gemini copilot opencode cursor gh; do
  printf '#!/bin/sh\necho "stub agent output"\n' > "$SCRATCH/bin/$agent"
  chmod +x "$SCRATCH/bin/$agent"
done
ISOLATED_PATH="$SCRATCH/bin:$SCRATCH/app/node_modules/.bin:$PATH"
# Agent lookup uses a login shell, which may rebuild PATH.
printf 'export PATH="%s"\n' "$ISOLATED_PATH" > "$SCRATCH/home/.bash_profile"

PORT="$(bun -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop();')"
# An array, not a function: a function in the background runs in a subshell, and killing
# that leaves the command itself running.
ISOLATED=(env -i PATH="$ISOLATED_PATH" HOME="$SCRATCH/home" TMPDIR="$SCRATCH"
  DB_PATH="$SCRATCH/agent-handoff.db" PORT="$PORT")

# ── CLI ──────────────────────────────────────────────────────
GOT="$("${ISOLATED[@]}" agent-handoff --version)"
[ "$GOT" = "$VERSION" ] || fail "agent-handoff --version is $GOT, expected $VERSION"
ok "agent-handoff --version is $VERSION"

# ── REST server ──────────────────────────────────────────────
"${ISOLATED[@]}" agent-handoff-server > "$SCRATCH/server.log" 2>&1 &
SERVER_PID=$!
BASE="http://127.0.0.1:$PORT"
for _ in $(seq 1 150); do
  curl -sf -o /dev/null "$BASE/api/health" && break
  kill -0 "$SERVER_PID" 2>/dev/null || fail "agent-handoff-server exited"
  sleep 0.2
done

request() { # expected-status curl-args... ; the response body goes to $SCRATCH/body
  local want="$1" got; shift
  got="$(curl -s --max-time 10 -o "$SCRATCH/body" -w '%{http_code}' "$@")" || true
  [ "$got" = "$want" ] || fail "$* returned $got, expected $want: $(head -c 300 "$SCRATCH/body")"
}

request 200 "$BASE/api/change-sets"
[ "$(cat "$SCRATCH/body")" = "[]" ] || fail "GET /api/change-sets is not []: $(cat "$SCRATCH/body")"
ok "GET /api/change-sets is 200 []"

request 201 -X POST -H "Content-Type: application/json" -d '{"title":"smoke"}' "$BASE/api/change-sets/quick-create"
CHANGE_SET_ID="$(bun -e 'console.log(JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).id)' "$SCRATCH/body")"
ok "POST /api/change-sets/quick-create is 201 ($CHANGE_SET_ID)"

"${ISOLATED[@]}" AGENT_HANDOFF_URL="$BASE" agent-handoff list | grep -q "$CHANGE_SET_ID" || fail "agent-handoff list does not show $CHANGE_SET_ID"
ok "agent-handoff list shows it"

# ── MCP server over stdio ────────────────────────────────────
"${ISOLATED[@]}" bun "$ROOT/scripts/smoke-mcp.ts" agent-handoff-mcp "$VERSION" "$CHANGE_SET_ID" &
wait $!

echo "Smoke test passed."
