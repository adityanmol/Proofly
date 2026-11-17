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

# SECRETS_MODE=plaintext (accepted risk, 2026-11-11): pass the Mailgun key, inbox address and
# signing secret as plain Cloud Run environment variables instead of Secret Manager references.
# Needs no Secret Manager or IAM permissions, but anyone who can VIEW the Cloud Run service in
# this project (Viewer/Editor/Owner, run.viewer) can read the values, and every revision keeps
# a copy. Default is "secretmanager". See docs/SECURITY.md "Accepted risks".
SECRETS_MODE="${SECRETS_MODE:-secretmanager}"

echo "== Proofly proxy: hardened setup + deploy =="

PROJECT_ID="$(gcloud config get-value project 2>/dev/null || true)"
if [ -z "${PROJECT_ID:-}" ] || [ "$PROJECT_ID" = "(unset)" ]; then
  read -rp "GCP project ID (must be a company-owned project): " PROJECT_ID
  gcloud config set project "$PROJECT_ID" >/dev/null
fi
# PROOFLY_CHANNEL=preprod deploys a separate pre-prod copy (service mailgun-inspect-proxy-preprod)
# that serves "Proofly (pre-prod)" pointed at its own URL. Default: prod.
case "${PROOFLY_CHANNEL:-prod}" in
  preprod|pre-prod) PROOFLY_CHANNEL=preprod; DEFAULT_SERVICE=mailgun-inspect-proxy-preprod ;;
  *)                PROOFLY_CHANNEL=prod;    DEFAULT_SERVICE=mailgun-inspect-proxy ;;
esac
SERVICE="${SERVICE:-$DEFAULT_SERVICE}"
echo "Channel: $PROOFLY_CHANNEL"
RUNTIME_SA_NAME="${RUNTIME_SA_NAME:-proofly-proxy}"
RUNTIME_SA="${RUNTIME_SA_NAME}@${PROJECT_ID}.iam.gserviceaccount.com"
echo "Project: $PROJECT_ID   Service: $SERVICE"

gcloud services enable run.googleapis.com cloudbuild.googleapis.com \
  artifactregistry.googleapis.com secretmanager.googleapis.com >/dev/null 2>&1 || \
  echo "Note: could not (re)enable APIs; they are most likely already on. Continuing."

# --- inputs (hidden) ---
KEEP_KEY=0
read -rsp "Mailgun API key (least-privilege role that can read Email Preview; hidden; press Enter to keep the key already stored in Secret Manager): " MG_KEY; echo
if [ -z "${MG_KEY:-}" ] && [ "$SECRETS_MODE" = "plaintext" ]; then
  echo "SECRETS_MODE=plaintext needs the key typed in. Aborting."; exit 1
fi
if [ -z "${MG_KEY:-}" ]; then
  if gcloud secrets describe MAILGUN_API_KEY >/dev/null 2>&1; then
    KEEP_KEY=1
    # Reading the value is optional (many accounts are not allowed to, which is good);
    # it is only used to auto-detect US vs EU. The proxy reads the secret itself at runtime.
    MG_KEY="$(gcloud secrets versions access latest --secret=MAILGUN_API_KEY 2>/dev/null || true)"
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
CUR_BASE="$(gcloud run services describe "$SERVICE" --region "${REGION_OVERRIDE:-us-central1}" --format=json 2>/dev/null | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin); print(next((e.get("value","") for e in d["spec"]["template"]["spec"]["containers"][0].get("env",[]) if e.get("name")=="MAILGUN_BASE"),""))
except Exception: print("")' || true)"
if [ -z "${MG_KEY:-}" ]; then
  BASE="${CUR_BASE:-$BASE}"
  echo "Could not read the stored key, so skipping the US/EU check and using $BASE (from the current service)."
elif [ "$(probe "$BASE")" != "200" ]; then
  if [ "$(probe https://api.eu.mailgun.net)" = "200" ]; then BASE="https://api.eu.mailgun.net";
  else echo "ERROR: the key could not read /v2/preview in US or EU. Check its role."; exit 1; fi
fi
REGION="us-central1"; [ "$BASE" = "https://api.eu.mailgun.net" ] && REGION="europe-west1"
REGION="${REGION_OVERRIDE:-$REGION}"
echo "Mailgun base: $BASE   Deploy region: $REGION"

PROJ_NUM="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
PUBLIC_BASE_URL="https://${SERVICE}-${PROJ_NUM}.${REGION}.run.app"

if [ "$SECRETS_MODE" = "plaintext" ]; then
  echo "SECRETS_MODE=plaintext: values go into the Cloud Run service settings (readable by project viewers)."
  SIGNING="$(openssl rand -hex 32)"
  # Cloud Run refuses to turn a Secret Manager reference into a plain value in one step, so
  # drop any references first. This may report a failed revision (the code cannot start
  # without the key); that is expected and harmless: traffic stays on the current revision.
  if gcloud run services describe "$SERVICE" --region "$REGION" --format=json 2>/dev/null | grep -q '"secretKeyRef"'; then
    echo "Removing Secret Manager references left on the service (a 'failed' message here is expected)..."
    gcloud run services update "$SERVICE" --region "$REGION" --clear-secrets --quiet >/dev/null 2>&1 || true
  fi
  echo "Deploying (build ~2-3 min)..."
  # "^|^" makes | the separator, because the inbox address contains "@" and keys may contain ",".
  # --clear-secrets drops any Secret Manager references left by an earlier attempt.
  gcloud run deploy "$SERVICE" \
    --source . \
    --region "$REGION" \
    --allow-unauthenticated \
    --ingress all \
    --cpu 1 --memory 256Mi --min-instances 0 --max-instances 1 --concurrency 80 --timeout 60 \
    --clear-secrets \
    --set-env-vars "^|^MAILGUN_BASE=${BASE}|PUBLIC_BASE_URL=${PUBLIC_BASE_URL}|ALLOWED_ORIGINS=https://*.inone.useinsider.com|PROOFLY_CHANNEL=${PROOFLY_CHANNEL}|MAILGUN_API_KEY=${MG_KEY}|MAILGUN_INBOX=${MG_INBOX}|SIGNING_SECRET=${SIGNING}"
  unset MG_KEY MG_INBOX SIGNING
  URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"
  echo
  echo "Service URL : $URL"
  echo "Health      : $(curl -s "$URL/health" || echo unreachable)"
  echo "Install URL : $URL/proofly.user.js"
  exit 0
fi

# --- secrets ---
put_secret () {
  local name="$1"
  trap 'echo "ERROR: could not save secret $name. Your account needs Secret Manager write access on bluecore-qa (ask a project admin)."' ERR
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
# If your account may not create service accounts or change secret access, fall back to
# the service account the proxy runs as today, and say so (fix later with an admin).
SA_OK=1
if ! gcloud iam service-accounts describe "$RUNTIME_SA" >/dev/null 2>&1; then
  gcloud iam service-accounts create "$RUNTIME_SA_NAME" --display-name="Proofly proxy runtime" >/dev/null 2>&1 || SA_OK=0
fi
if [ "$SA_OK" = "1" ]; then
  for S in MAILGUN_API_KEY MAILGUN_INBOX SIGNING_SECRET; do
    gcloud secrets add-iam-policy-binding "$S" --member="serviceAccount:${RUNTIME_SA}" \
      --role="roles/secretmanager.secretAccessor" >/dev/null 2>&1 || SA_OK=0
  done
fi
if [ "$SA_OK" != "1" ]; then
  CUR_SA="$(gcloud run services describe "$SERVICE" --region "${REGION_OVERRIDE:-us-central1}" --format='value(spec.template.spec.serviceAccountName)' 2>/dev/null || true)"
  PN="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
  RUNTIME_SA="${CUR_SA:-${PN}-compute@developer.gserviceaccount.com}"
  echo "WARNING: could not set up the dedicated 'proofly-proxy' service account (missing IAM permissions)."
  echo "         Deploying with the current one: ${RUNTIME_SA:-default compute}. Ask a project admin to finish H4."
  for S in MAILGUN_INBOX SIGNING_SECRET; do
    [ -n "$RUNTIME_SA" ] && gcloud secrets add-iam-policy-binding "$S" --member="serviceAccount:${RUNTIME_SA}" \
      --role="roles/secretmanager.secretAccessor" >/dev/null 2>&1 || echo "WARNING: could not grant $S to the runtime account; the deploy may fail to start."
  done
fi
# The old shared PROXY_TOKEN is no longer used; disable all its versions if it exists.
if gcloud secrets describe PROXY_TOKEN >/dev/null 2>&1; then
  for v in $(gcloud secrets versions list PROXY_TOKEN --filter="state=ENABLED" --format="value(name)" 2>/dev/null); do
    gcloud secrets versions disable "$v" --secret=PROXY_TOKEN >/dev/null 2>&1 || echo "Note: could not disable PROXY_TOKEN version $v (do it later; the new server ignores it)."
  done
fi


echo "Deploying (build ~2-3 min)..."
gcloud run deploy "$SERVICE" \
  --source . \
  --region "$REGION" \
  --service-account "$RUNTIME_SA" \
  --allow-unauthenticated \
  --ingress all \
  --cpu 1 --memory 256Mi --min-instances 0 --max-instances 1 --concurrency 80 --timeout 60 \
  --set-env-vars "MAILGUN_BASE=${BASE},PUBLIC_BASE_URL=${PUBLIC_BASE_URL},ALLOWED_ORIGINS=https://*.inone.useinsider.com,PROOFLY_CHANNEL=${PROOFLY_CHANNEL}" \
  --set-secrets "MAILGUN_API_KEY=MAILGUN_API_KEY:latest,MAILGUN_INBOX=MAILGUN_INBOX:latest,SIGNING_SECRET=SIGNING_SECRET:latest"
# --set-env-vars and --set-secrets REPLACE the whole set, so the old PROXY_TOKEN secret and
# GITHUB_TOKEN live-pull variables are removed from the service by this deploy.

URL="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(status.url)')"
echo
echo "Service URL : $URL"
echo "Health      : $(curl -s "$URL/health" || echo unreachable)"
[ "$URL" = "$PUBLIC_BASE_URL" ] || echo "NOTE: set PUBLIC_BASE_URL=$URL with: gcloud run services update $SERVICE --region $REGION --update-env-vars PUBLIC_BASE_URL=$URL"
echo "Install URL : $URL/proofly.user.js"
