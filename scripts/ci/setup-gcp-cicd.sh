#!/usr/bin/env bash
# One-time GCP setup for the GitHub Actions deploy (.github/workflows/deploy.yml). Idempotent: re-running converges.
# Runbook and what each grant is for: docs/deploy/cicd.md ("활성화").
#
#   DRY_RUN=1 scripts/ci/setup-gcp-cicd.sh <PROJECT_ID>                                 # print the plan, call nothing
#   CLOUDSDK_ACTIVE_CONFIG_NAME=personal scripts/ci/setup-gcp-cicd.sh <PROJECT_ID>      # apply (owner, after approval)
#
# Creates: Workload Identity pool/provider (only borobong2/yggdrasil, refs/heads/main, environment production),
# deploy SA with run.developer (service only) + jobsExecutor/viewer (backup job only) + artifactregistry.writer (repo)
# + serviceAccountUser (runtime SA only),
# backup bucket + backup SA + Cloud Run Job running scripts/backup/cloud-run-backup.sh.
# Prereq: scripts/deploy.sh has run once (service, AR repo, runtime SA, DATABASE_URL secret exist).
set -euo pipefail

REGION=asia-northeast3
SERVICE=yggdrasil
REPO=yggdrasil
RUN_SA=yggdrasil-run
GITHUB_REPO="${GITHUB_REPO:-borobong2/yggdrasil}"
POOL=github
PROVIDER=yggdrasil-main
DEPLOY_SA=yggdrasil-deploy
BACKUP_SA=yggdrasil-backup
BACKUP_JOB=yggdrasil-backup
BACKUP_IMAGE=postgres:17-alpine
BACKUP_KEEP_DAYS=30

die() { echo "setup: $*" >&2; exit 1; }
PROJECT_ID="${1:-}"
[[ -n "$PROJECT_ID" ]] || die "usage: $0 <PROJECT_ID>"
BUCKET="${BACKUP_BUCKET:-$PROJECT_ID-db-backups}"
here="$(cd "$(dirname "$0")" && pwd)"

if [[ "${DRY_RUN:-}" == 1 ]]; then
  # Plan mode: print every mutating call; pretend nothing exists yet so the full plan shows.
  g() { case "$*" in *" describe "*|*" describe") return 1 ;; esac; printf '+ gcloud --project %s %s\n' "$PROJECT_ID" "$*" >&2; }
  number='<PROJECT_NUMBER>'
else
  # Same guard as scripts/deploy.sh: this machine's default gcloud config is a company account.
  account="$(gcloud config get-value account 2>/dev/null || true)"
  [[ -n "$account" && "$account" != *@creatived.kr && "$PROJECT_ID" != sokind-ai ]] || die "refusing: activate the personal gcloud config"
  g() { gcloud --project "$PROJECT_ID" --quiet "$@"; }
  number="$(g projects describe "$PROJECT_ID" --format='value(projectNumber)')"
  g run services describe "$SERVICE" --region "$REGION" >/dev/null || die "service $SERVICE missing: run scripts/deploy.sh first"
fi
deploy_sa="$DEPLOY_SA@$PROJECT_ID.iam.gserviceaccount.com"
backup_sa="$BACKUP_SA@$PROJECT_ID.iam.gserviceaccount.com"
run_sa="$RUN_SA@$PROJECT_ID.iam.gserviceaccount.com"
pool_path="projects/$number/locations/global/workloadIdentityPools/$POOL"

g services enable iam.googleapis.com iamcredentials.googleapis.com sts.googleapis.com run.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com storage.googleapis.com

# --- Workload Identity Federation: GitHub OIDC, this repo's main branch in environment production only ---
condition="assertion.repository=='$GITHUB_REPO' && assertion.ref=='refs/heads/main' && assertion.environment=='production'"
mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.ref=assertion.ref,attribute.environment=assertion.environment"
g iam workload-identity-pools describe "$POOL" --location global >/dev/null 2>&1 \
  || g iam workload-identity-pools create "$POOL" --location global --display-name "GitHub Actions"
if g iam workload-identity-pools providers describe "$PROVIDER" --location global --workload-identity-pool "$POOL" >/dev/null 2>&1; then
  g iam workload-identity-pools providers update-oidc "$PROVIDER" --location global --workload-identity-pool "$POOL" \
    --attribute-mapping "$mapping" --attribute-condition "$condition"
else
  g iam workload-identity-pools providers create-oidc "$PROVIDER" --location global --workload-identity-pool "$POOL" \
    --issuer-uri https://token.actions.githubusercontent.com --attribute-mapping "$mapping" --attribute-condition "$condition"
fi

# --- Deploy SA: least privilege ---
g iam service-accounts describe "$deploy_sa" >/dev/null 2>&1 \
  || g iam service-accounts create "$DEPLOY_SA" --display-name "Yggdrasil GitHub deploy"
g iam service-accounts add-iam-policy-binding "$deploy_sa" --role roles/iam.workloadIdentityUser \
  --member "principalSet://iam.googleapis.com/$pool_path/attribute.repository/$GITHUB_REPO" >/dev/null
# Deploy revisions and move traffic on this one service (not project-wide).
g run services add-iam-policy-binding "$SERVICE" --region "$REGION" --member "serviceAccount:$deploy_sa" --role roles/run.developer >/dev/null
# Push images to this one repository.
g artifacts repositories add-iam-policy-binding "$REPO" --location "$REGION" --member "serviceAccount:$deploy_sa" \
  --role roles/artifactregistry.writer >/dev/null
# Act as the runtime SA, and nothing else.
g iam service-accounts add-iam-policy-binding "$run_sa" --member "serviceAccount:$deploy_sa" --role roles/iam.serviceAccountUser >/dev/null

# --- Pre-deploy backup: private bucket, create-only SA, Cloud Run Job ---
if ! g storage buckets describe "gs://$BUCKET" >/dev/null 2>&1; then
  g storage buckets create "gs://$BUCKET" --location "$REGION" --uniform-bucket-level-access --public-access-prevention
fi
lifecycle="$(mktemp)"
trap 'rm -f "$lifecycle"' EXIT
printf '{"rule":[{"action":{"type":"Delete"},"condition":{"age":%d}}]}\n' "$BACKUP_KEEP_DAYS" >"$lifecycle"
g storage buckets update "gs://$BUCKET" --lifecycle-file "$lifecycle"
g iam service-accounts describe "$backup_sa" >/dev/null 2>&1 \
  || g iam service-accounts create "$BACKUP_SA" --display-name "Yggdrasil pre-deploy DB backup"
g secrets add-iam-policy-binding DATABASE_URL --member "serviceAccount:$backup_sa" --role roles/secretmanager.secretAccessor >/dev/null
# Write and read back, never delete or overwrite: a broken job cannot destroy older backups.
for role in roles/storage.objectCreator roles/storage.objectViewer; do
  g storage buckets add-iam-policy-binding "gs://$BUCKET" --member "serviceAccount:$backup_sa" --role "$role" >/dev/null
done
# The job script travels base64-encoded so gcloud's comma-separated --args cannot split it.
script="$(base64 <"$here/../backup/cloud-run-backup.sh" | tr -d '\n')"
job_args=(--image "$BACKUP_IMAGE" --command sh --args="-c,echo $script | base64 -d | sh")
if g run jobs describe "$BACKUP_JOB" --region "$REGION" >/dev/null 2>&1; then
  g run jobs update "$BACKUP_JOB" --region "$REGION" "${job_args[@]}"
else
  g run jobs create "$BACKUP_JOB" --region "$REGION" "${job_args[@]}" --service-account "$backup_sa" \
    --set-secrets DATABASE_URL=DATABASE_URL:latest --set-env-vars BACKUP_DIR=/backup \
    --add-volume "name=backup,type=cloud-storage,bucket=$BUCKET" --add-volume-mount volume=backup,mount-path=/backup \
    --max-retries 0 --task-timeout 900s --cpu 1 --memory 1Gi
fi
# Deploy SA may only start the backup job and watch its execution (jobsExecutor lacks run.executions.get for --wait).
for role in roles/run.jobsExecutor roles/run.viewer; do
  g run jobs add-iam-policy-binding "$BACKUP_JOB" --region "$REGION" --member "serviceAccount:$deploy_sa" --role "$role" >/dev/null
done

cat <<EOF

setup: done. Verify the backup job once (writes one restore-checked dump to gs://$BUCKET):
  gcloud --project $PROJECT_ID run jobs execute $BACKUP_JOB --region $REGION --wait

GitHub repository variables (not secrets; set DEPLOY_ENABLED last — docs/deploy/cicd.md):
  GCP_PROJECT_ID=$PROJECT_ID
  GCP_WIF_PROVIDER=$pool_path/providers/$PROVIDER
  GCP_DEPLOY_SA=$deploy_sa
  GCP_BACKUP_JOB=$BACKUP_JOB
  DEPLOY_ENABLED=true
EOF
