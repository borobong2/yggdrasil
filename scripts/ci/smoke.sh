#!/usr/bin/env bash
# Post-deploy smoke test without credentials. Exit 0 only if every check passes; each request is tried once
# (no retries: a flaky candidate must not turn green).
#
#   scripts/ci/smoke.sh <BASE_URL>
#   SMOKE_SHARE_TOKEN=<token of a shared smoke page> scripts/ci/smoke.sh <URL>      # + a real DB read returning 200
#   SMOKE_BEARER=$(gcloud auth print-identity-token) scripts/ci/smoke.sh <URL>      # service closed to allUsers (DB restore)
#
# Prints only status codes and check names, never response bodies (/api/config carries the anon key).
set -euo pipefail

base="${1:?usage: smoke.sh <BASE_URL>}"
base="${base%/}"
auth=()
[[ -z "${SMOKE_BEARER:-}" ]] || auth=(-H "Authorization: Bearer $SMOKE_BEARER")
body="$(mktemp)"
trap 'rm -f "$body"' EXIT
failed=0

# check <name> <path> <expected status> [extended regex the body must match]
check() {
  local name="$1" path="$2" want="$3" needle="${4:-}" code rc=0 shown="$2"
  [[ -z "${SMOKE_SHARE_TOKEN:-}" ]] || shown="${path//"$SMOKE_SHARE_TOKEN"/<token>}"   # logs of a public repo are public
  : >"$body"
  code="$(curl -sS -o "$body" -w '%{http_code}' --max-time 20 ${auth[@]+"${auth[@]}"} "$base$path" 2>/dev/null)" || rc=$?
  # A transfer error after the status line (e.g. curl exit 18, partial body) is a failure even if the code matched.
  if [[ $rc -ne 0 ]]; then
    echo "smoke: FAIL $name ($shown) status=${code:-000} curl exit $rc"; failed=1; return 0
  fi
  if [[ "$code" != "$want" ]]; then
    echo "smoke: FAIL $name ($shown) status=$code want=$want"; failed=1; return 0
  fi
  if [[ -n "$needle" ]] && ! grep -qE -- "$needle" "$body"; then
    echo "smoke: FAIL $name ($shown) status=$code body does not match the expected marker"; failed=1; return 0
  fi
  echo "smoke: ok   $name ($shown) status=$code"
}

check health          /api/health                               200 '"ok":true'
check spa-shell       /                                         200 'id="root"'
# Both browser values must be bound (empty strings mean the secrets did not reach the revision).
check config          /api/config                               200 '"supabaseUrl":"https://[^"]+","supabaseAnonKey":"[^"]+"'
check auth-required   /api/todos/today                          401
# Unknown share token in the valid format (32 of [A-Za-z0-9_-], src/server/share.ts) so the route really queries
# the documents table: 404 (not 500) proves the DB answers. A malformed token would return before the query.
token="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
[[ "$token" =~ ^[0-9a-f]{32}$ ]] || { echo "smoke: FAIL could not make a token"; exit 1; }
check db-share-lookup "/api/share/$token"                       404 '"error":"Not found"'
# Optional: a page shared on purpose for smoke tests — a DB read that must return the page.
if [[ -n "${SMOKE_SHARE_TOKEN:-}" ]]; then
  check db-share-page "/api/share/$SMOKE_SHARE_TOKEN"           200 '"id":"[0-9a-f-]{36}".*"title":'
fi

exit "$failed"
