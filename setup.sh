#!/usr/bin/env bash
# Proofly proxy: first-time setup and deploy on Google Cloud Run (hardened).
# Run in Google Cloud Shell, from a checkout of a REVIEWED release tag:
#   git checkout v1.1.0 && bash setup.sh
#
# What it does:
#   - enables the needed APIs
#   - creates a dedicated, least-privilege runtime service account (not the default compute SA)
#   - stores MAILGUN_API_KEY, MAILGUN_INBOX and a fresh SIGNING_SECRET in Secret Manager
#   - grants the runtime SA access to exactly those three secrets
#   - deploys with max-instances 1 (run claims are kept in memory)
# It never prints a secret.
set -euo pipefail

echo "== Proofly proxy: hardened setup + deploy =="

PROJECT_ID="$(gcloud config get-value project 2>/dev/null || true)"
if [ -z "${PROJECT_ID:-}" ] || [ "$PROJECT_ID" = "(unset)" ]; then
  read -rp "GCP project ID (must be a company-owned project): " PROJECT_ID
  gcloud config set project "$PROJECT_ID" >/dev/null
fi
SERVICE="${SERVICE:-mailgun-inspect-proxy}"
RUNTIME_SA_NAME="${RUNTIME_SA_NAME:-proofly-proxy}"
RUNTIME_SA="${RUNTIME_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
echo "Project: $PROJECT_ID   Service: $SERVICE"

gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com >/dev/null

# --- inputs (hidden) ---
KEEP_KEY=0
read -rsp "Mailgun API key (least-privilege role that can read Email Preview; hidden; press Enter to keep the key already stored in Secret Manager): " MG_KEY; echo
if [ -z "${MG_KEY:-}" ]; then
  if gcloud secrets describe MAILGUN_API_KEY >/dev/null 2>&1; then
    MG_KEY="$(gcloud secrets versions access latest --secret=MAILGUN_API_KEY)"; KEEP_KEY=1
    echo "Keeping the stored Mailgun key (not shown). Rotate it soon: the old key was exposed in git history."
  else
    echo "No key entered and none stored yet. Aborting."; exit 1
  fi
fi
read -rsp "Mailgun Inspect inbox address (…@previews.mailgun.net; hidden): " MG_INBOX; echo
[[ "$MG_INBOX" =~ ^[^@[:space:]]+@previews\.mailgun\.net$ ]] || { echo "That is not a previews.mailgun.net address. Aborting."; exit 1; }

# --- detect Mailgun region without putting the key on a command line ---
probe () { printf 'user = "api:%s"\n' "$MG_KEY" | curl -s -o /dev/null -w '%{http_code}' --config - "$1/v2/preview/tests?results=1" || echo 000; }
BASE="https://api.mailgun.net"
if [ "$(probe "$BASE")" != "200" ]; then
  if [ "$(probe https://api.eu.mailgun.net)" = "200" ]; then BASE="https://api.eu.mailgun.net";
  else echo "ERROR: the key could not read /v2/preview in US or EU. Check its role."; exit 1; fi
fi
REGION="us-central1"; [ "$BASE" = "https://api.eu.mailgun.net" ] && REGION="europe-west1"
REGION="${REGION_OVERRIDE:-$REGION}"
echo "Mailgun base: $BASE   Deploy region: $REGION"

# --- secrets ---
put_secret () {
  local name="$1"
  if gcloud secrets describe "$name" >/dev/null 2>&1; then
    gcloud secrets versions add "$name" --data-file=- >/dev/null
  else
    gcloud secrets create "$name" --replication-policy=automatic --data-file=- >/dev/null
  fi
}
[ "$KEEP_KEY" = "1" ] || printf '%s' "$MG_KEY" | put_secret MAILGUN_API_KEY
printf '%s' "$MG_INBOX" | put_secret MAILGUN_INBOX
openssl rand -hex 32 | tr -d '\n' | put_secret SIGNING_SECRET
unset MG_KEY MG_INBOX

# --- dedicated runtime service account with access to these three secrets only ---
gcloud iam service-accounts describe "$RUNTIME_SA" >/dev/null 2>&1 || \
  gcloud iam service-accounts create "$RUNTIME_SA_NAME" --display-name="Proofly proxy runtime" >/dev/null
for S in MAILGUN_API_KEY MAILGUN_INBOX SIGNING_SECRET; do
  gcloud secrets add-iam-policy-binding "$S" --member="serviceAccount:${RUNTIME_SA}" \
    --role="roles/secretmanager.secretAccessor" >/dev/null
done
# The old shared PROXY_TOKEN is no longer used; disable all its versions if it exists.
if gcloud secrets describe PROXY_TOKEN >/dev/null 2>&1; then
  for v in $(gcloud secrets versions list PROXY_TOKEN --filter="state=ENABLED" --format="value(name)"); do
    gcloud secrets versions disable "$v" --secret=PROXY_TOKEN >/dev/null
  done
  echo "Disabled the old PROXY_TOKEN secret versions."
fi

PROJ_NUM="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
PUBLIC_BASE_URL="https://${SERVICE}-${PROJ_NUM}.${REGION}.run.app"

echo "Deploying (build ~2-3 min)..."
gcloud run deploy "$SERVICE" \
  --source . \
  --region "$REGION" \
  --service-account "$RUNTIME_SA" \
  --allow-unauthenticated \
  --ingress all \
  --cpu 1 --memory 256Mi --min-instances 0 --max-instances 1 --concurrency 80 --timeout 60 \
  --set-env-vars "MAILGUN_BASE=${BASE},PUBLIC_BASE_URL=${PUBLIC_BASE_URL},ALLOWED_ORIGINS=https://*.inone.useinsider.com" \
  --set-secrets "MAILGUN_API_KEY=MAILGUN_API_KEY:latest,MAILGUN_INBOX=MAILGUN_INBOX:latest,SIGNING_SECRET=SIGNING_SECRET:latest"
# --set-env-vars and --set-secrets REPLACE the whole set, so the old PROXY_TOKEN secret and
# GITHUB_TOKEN live-pull variables are removed from the service by this deploy.

URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"
echo
echo "Service URL : $URL"
echo "Health      : $(curl -s "$URL/health" || echo unreachable)"
[ "$URL" = "$PUBLIC_BASE_URL" ] || echo "NOTE: set PUBLIC_BASE_URL=$URL with: gcloud run services update $SERVICE --region $REGION --update-env-vars PUBLIC_BASE_URL=$URL"
echo "Install URL : $URL/proofly.user.js"
