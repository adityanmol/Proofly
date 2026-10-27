#!/usr/bin/env bash
# One-shot setup + deploy for the Mailgun Inspect proxy on Google Cloud Run.
# Run this inside Google Cloud Shell (already signed in, all tools present):
#   1) Upload the zip, unzip it
#   2) cd mailgun-inspect-proxy
#   3) bash setup.sh
#
# It will: enable APIs, take your Mailgun key (hidden input), auto-detect US vs EU,
# create the three secrets, deploy to Cloud Run, and print your Service URL + token.
set -euo pipefail

echo "== Mailgun Inspect proxy: setup + deploy =="

# --- project ---
PROJECT_ID="$(gcloud config get-value project 2>/dev/null || true)"
if [ -z "${PROJECT_ID:-}" ] || [ "$PROJECT_ID" = "(unset)" ]; then
  read -rp "Enter your GCP project ID: " PROJECT_ID
  gcloud config set project "$PROJECT_ID"
fi
echo "Project: $PROJECT_ID"
SERVICE="${SERVICE:-mailgun-inspect-proxy}"

# --- APIs ---
echo "Enabling required APIs (first run can take a minute)..."
gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com >/dev/null

# --- Mailgun key (hidden) ---
read -rsp "Paste your READ-ONLY Mailgun API key (input hidden): " MG_KEY; echo
if [ -z "${MG_KEY:-}" ]; then echo "No key entered. Aborting."; exit 1; fi

# --- detect region by probing the key ---
echo "Detecting Mailgun region (US vs EU)..."
BASE="https://api.mailgun.net"
us=$(curl -s -o /dev/null -w '%{http_code}' -u "api:$MG_KEY" "https://api.mailgun.net/v2/preview/tests?results=1" || echo 000)
if [ "$us" != "200" ]; then
  eu=$(curl -s -o /dev/null -w '%{http_code}' -u "api:$MG_KEY" "https://api.eu.mailgun.net/v2/preview/tests?results=1" || echo 000)
  if [ "$eu" = "200" ]; then BASE="https://api.eu.mailgun.net";
  else echo "WARNING: key returned US=$us EU=$eu (neither 200). Continuing with US; recheck the key if the test later fails."; fi
fi
REGION="us-central1"; [ "$BASE" = "https://api.eu.mailgun.net" ] && REGION="europe-west1"
REGION="${REGION_OVERRIDE:-$REGION}"
echo "Mailgun base: $BASE   |   Deploy region: $REGION"

# --- secrets ---
PROXY_TOKEN="$(openssl rand -hex 24)"
SIGNING_SECRET="$(openssl rand -hex 32)"
put_secret () {
  local name="$1" val="$2"
  if gcloud secrets describe "$name" >/dev/null 2>&1; then
    printf '%s' "$val" | gcloud secrets versions add "$name" --data-file=- >/dev/null
  else
    printf '%s' "$val" | gcloud secrets create "$name" --replication-policy=automatic --data-file=- >/dev/null
  fi
}
put_secret MAILGUN_API_KEY "$MG_KEY"
put_secret PROXY_TOKEN     "$PROXY_TOKEN"
put_secret SIGNING_SECRET  "$SIGNING_SECRET"
unset MG_KEY

# --- let the Cloud Run runtime service account read the secrets ---
PROJ_NUM="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
SA="${PROJ_NUM}-compute@developer.gserviceaccount.com"
for S in MAILGUN_API_KEY PROXY_TOKEN SIGNING_SECRET; do
  gcloud secrets add-iam-policy-binding "$S" \
    --member="serviceAccount:${SA}" --role="roles/secretmanager.secretAccessor" >/dev/null 2>&1 || true
done

# --- deploy (builds the container from source) ---
echo "Deploying to Cloud Run (first build ~2-3 min)..."
gcloud run deploy "$SERVICE" \
  --source . \
  --region "$REGION" \
  --allow-unauthenticated \
  --cpu 1 --memory 256Mi --max-instances 3 --timeout 120 \
  --set-env-vars "MAILGUN_BASE=${BASE},ALLOWED_ORIGINS=https://*.inone.useinsider.com" \
  --set-secrets "MAILGUN_API_KEY=MAILGUN_API_KEY:latest,PROXY_TOKEN=PROXY_TOKEN:latest,SIGNING_SECRET=SIGNING_SECRET:latest"

URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"

echo
echo "===================== DONE ====================="
echo "Service URL : $URL"
echo "Proxy token : $PROXY_TOKEN"
echo "Health      : $(curl -s "$URL/healthz" || echo 'unreachable')"
echo
echo "Next: in Tampermonkey, open the script's menu -> 'Set Mailgun proxy', and enter:"
echo "  URL   = $URL"
echo "  token = $PROXY_TOKEN"
echo "================================================"
