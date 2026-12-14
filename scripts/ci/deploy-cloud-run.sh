#!/usr/bin/env bash
# Release an already-pushed image to Cloud Run: backup → candidate revision (no traffic) → smoke → promote → smoke → auto-rollback.
# Called by .github/workflows/deploy.yml; also usable by hand (docs/deploy/cicd.md "수동 배포 대체 절차").
#
#   scripts/ci/deploy-cloud-run.sh guard     # deploy=true|false (still main HEAD?); exit 1 if main moved without a develop release merge
#   scripts/ci/deploy-cloud-run.sh release   # the full release
#
# Env: PROJECT_ID, SHA (full commit), IMAGE (registry/…:SHA), BACKUP_JOB; optional REGION, SERVICE, REMOTE (default origin).
# Exit codes (release): 0 deployed, 1 not deployed: stale SHA / stopped / rolled back (production unchanged or restored),
#                       2 ROLLBACK FAILED (production may be broken — act now).
set -euo pipefail

REGION="${REGION:-asia-northeast3}"
SERVICE="${SERVICE:-yggdrasil}"
REMOTE="${REMOTE:-origin}"
here="$(cd "$(dirname "$0")" && pwd)"

say() { echo "deploy: $*"; [[ -z "${GITHUB_STEP_SUMMARY:-}" ]] || echo "- $*" >>"$GITHUB_STEP_SUMMARY"; }
die() { say "STOP: $*"; exit "${2:-1}"; }
out() { echo "$1"; [[ -z "${GITHUB_OUTPUT:-}" ]] || echo "$1" >>"$GITHUB_OUTPUT"; }
g() { gcloud --project "$PROJECT_ID" --quiet "$@"; }

# Reverse-order guard: only the commit that is main's HEAD right now may deploy.
# An older run that was queued or re-run sees a newer HEAD and skips instead of overwriting it.
is_head() {
  local head
  head="$(git ls-remote "$REMOTE" refs/heads/main | cut -f1)"
  [[ -n "$head" ]] || die "could not read $REMOTE main"
  [[ "$head" == "$SHA" ]] || { say "skip: $SHA is not main HEAD ($head) — a newer commit deploys instead"; return 1; }
}

# Release lineage, checked after the merge and independent of the PR's own checks: main may only move by a
# two-parent merge whose merged side is this repository's develop. Needs full history (checkout fetch-depth: 0).
is_release() {
  local self first second extra develop
  read -r self first second extra <<<"$(git rev-list --parents -n 1 "$SHA")" || die "commit $SHA not available locally"
  [[ "$self" == "$SHA" && -n "$first" && -n "$second" && -z "$extra" ]] \
    || die "main $SHA is not a two-parent merge commit — only develop → main release PRs may deploy"
  git fetch -q "$REMOTE" refs/heads/develop || die "could not fetch $REMOTE develop"
  develop="$(git rev-parse FETCH_HEAD)"
  git merge-base --is-ancestor "$second" "$develop" \
    || die "main $SHA merged $second, which is not on develop — refusing to deploy"
}

[[ "${SHA:-}" =~ ^[0-9a-f]{40}$ ]] || die "SHA must be a full commit sha"

case "${1:-}" in
  guard)
    if is_head; then is_release; out deploy=true; else out deploy=false; fi
    exit 0 ;;
  release) ;;
  *) die "usage: $0 guard|release" ;;
esac

: "${PROJECT_ID:?}" "${IMAGE:?}" "${BACKUP_JOB:?}"
[[ "$IMAGE" == *":$SHA" ]] || die "IMAGE must be tagged with the commit SHA"
# Inside the production job a stale SHA must not end green: GitHub would record a successful deployment
# (and link it to issues) for a commit that never reached Cloud Run.
is_head || { out deployed=false; die "superseded by a newer main commit — NOT deployed, production unchanged"; }

# 1. Current serving revision = rollback point. Refuse anything but a single revision at 100%.
prev="$(g run services describe "$SERVICE" --region "$REGION" --flatten='status.traffic[]' \
  --filter='status.traffic.percent=100' --format='value(status.traffic.revisionName)')"
[[ -n "$prev" && "$prev" != *$'\n'* ]] || die "expected exactly one revision serving 100% traffic; fix traffic by hand first"
say "rollback point: $prev"

# 2. Backup before anything touches the schema. The job dumps, restore-checks the dump and stores it in GCS.
g run jobs execute "$BACKUP_JOB" --region "$REGION" --wait \
  || die "DB backup failed — no migration started, production unchanged"
say "DB backup ok (job $BACKUP_JOB)"

# 3. Candidate revision without traffic. The container runs db:migrate before listening, so a failed
#    migration means the revision never becomes ready and gcloud fails here — traffic stays on $prev.
#    NOTE: a migration that succeeded stays applied even if later steps fail (see docs/deploy/cicd.md).
tag="c-${SHA:0:12}"
g run deploy "$SERVICE" --region "$REGION" --image "$IMAGE" --no-traffic --tag "$tag" \
  || die "candidate revision failed (migration or startup) — traffic stays on $prev"
new="$(g run services describe "$SERVICE" --region "$REGION" --format='value(status.latestReadyRevisionName)')"
[[ -n "$new" && "$new" != "$prev" ]] || die "no new ready revision — traffic stays on $prev"
candidate_url="$(g run services describe "$SERVICE" --region "$REGION" --flatten='status.traffic[]' \
  --filter="status.traffic.tag=$tag" --format='value(status.traffic.url)')"
[[ -n "$candidate_url" ]] || die "no URL for tag $tag — traffic stays on $prev"
say "candidate: $new ($candidate_url)"

# 4. Smoke the candidate before it gets traffic.
"$here/smoke.sh" "$candidate_url" || die "candidate smoke failed — traffic stays on $prev"

# 5. Promote, then smoke the real URL. Any failure → traffic back to $prev, verified by a second smoke.
url="$(g run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"
if g run services update-traffic "$SERVICE" --region "$REGION" --to-revisions "$new=100" && "$here/smoke.sh" "$url"; then
  g run services update-traffic "$SERVICE" --region "$REGION" --remove-tags "$tag" >/dev/null 2>&1 || true
  say "deployed $new ($SHA) → $url"
  out deployed=true
  out "revision=$new"
  out "url=$url"
  exit 0
fi

say "promotion or live smoke failed — rolling traffic back to $prev"
if g run services update-traffic "$SERVICE" --region "$REGION" --to-revisions "$prev=100" && "$here/smoke.sh" "$url"; then
  die "rolled back to $prev (app only — DB migrations stay applied; see docs/deploy/cicd.md)" 1
fi
die "ROLLBACK FAILED — production may be down. Follow docs/deploy/cicd.md 'Rollback by hand' now" 2
