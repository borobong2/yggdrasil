#!/usr/bin/env bash
# Post-deploy smoke test without credentials. Exit 0 only if every check passes.
#
#   scripts/ci/smoke.sh <BASE_URL>
#
# Prints only status codes and check names, never response bodies (/api/config carries the anon key).
set -uo pipefail

base="${1:?usage: smoke.sh <BASE_URL>}"
base="${base%/}"
body="$(mktemp)"
trap 'rm -f "$body"' EXIT
failed=0

# check <name> <path> <expected status> [fixed string the body must contain]
check() {
  local name="$1" path="$2" want="$3" needle="${4:-}" code
  code="$(curl -sS -o "$body" -w '%{http_code}' --max-time 20 --retry 3 --retry-delay 2 --retry-all-errors "$base$path" 2>/dev/null)" || code="${code:-000}"
  if [[ "$code" != "$want" ]]; then
    echo "smoke: FAIL $name ($path) status=$code want=$want"; failed=1; return
  fi
  if [[ -n "$needle" ]] && ! grep -qF -- "$needle" "$body"; then
    echo "smoke: FAIL $name ($path) status=$code body does not contain the expected marker"; failed=1; return
  fi
  echo "smoke: ok   $name ($path) status=$code"
}

check health          /api/health                               200 '"ok":true'
check spa-shell       /                                         200 'id="root"'
check config          /api/config                               200 '"supabaseUrl":"https://'
check auth-required   /api/todos/today                          401
# Unknown share token: the route queries the DB, so 404 (not 500) proves the DB answers.
check db-share-lookup "/api/share/smoke-$(date +%s)-$RANDOM"    404 '"error":"Not found"'

exit "$failed"
