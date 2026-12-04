#!/usr/bin/env bash
# Proofly proxy: deploy one environment to Google Cloud Run. Run in Google Cloud Shell from a
# checkout of the branch you are deploying:
#
#   prod     (branch main):      git checkout main     && bash setup.sh
#   pre-prod (branch pre-prod):  git checkout pre-prod && PROOFLY_CHANNEL=preprod bash setup.sh
#
# Each environment is its own Cloud Run service with its OWN settings:
#   prod     -> mailgun-inspect-proxy          serves proofly.user.js from branch main
#   pre-prod -> mailgun-inspect-proxy-preprod  serves proofly.user.js from branch pre-prod
#
# Credentials live only in the service's Cloud Run settings (SECRETS_MODE=plaintext, the
# default; accepted risk in docs/SECURITY.md): Mailgun API key, Mailgun inbox address,
# signing secret and a read-only GitHub token. Press Enter at any prompt to keep the value
# the service already has. Nothing is printed and nothing is written to the repo.
#
# After this, a push to the branch updates the userscript for everyone (about a minute,
# then Tampermonkey's next update check). Redeploy only when server.js / package files change.
#
# SECRETS_MODE=secretmanager stores the values in Secret Manager instead (needs IAM rights);
# pre-prod then uses its own secret names (suffix _PREPROD) so it never overwrites prod's.
set -euo pipefail
SECRETS_MODE="${SECRETS_MODE:-plaintext}"

PROJECT_ID="$(gcloud config get-value project 2>/dev/null || true)"
if [ -z "${PROJECT_ID:-}" ] || [ "$PROJECT_ID" = "(unset)" ]; then
  read -rp "GCP project ID: " PROJECT_ID
  gcloud config set project "$PROJECT_ID" >/dev/null
fi
case "${PROOFLY_CHANNEL:-prod}" in
  preprod|pre-prod) PROOFLY_CHANNEL=preprod; DEFAULT_SERVICE=mailgun-inspect-proxy-preprod; DEFAULT_REF=pre-prod; SFX=_PREPROD ;;
  *)                PROOFLY_CHANNEL=prod;    DEFAULT_SERVICE=mailgun-inspect-proxy;         DEFAULT_REF=main;     SFX= ;;
esac
SERVICE="${SERVICE:-$DEFAULT_SERVICE}"
GITHUB_REPO="${GITHUB_REPO:-adityanmol/Proofly}"
GITHUB_REF="${GITHUB_REF:-$DEFAULT_REF}"
REGION="${REGION_OVERRIDE:-us-central1}"

echo "=================================================================="
echo " Proofly deploy"
echo "   Channel : $PROOFLY_CHANNEL"
echo "   Service : $SERVICE   (project $PROJECT_ID, $REGION)"
echo "   Script  : $GITHUB_REPO @ branch $GITHUB_REF"
echo "   Secrets : $SECRETS_MODE"
echo "=================================================================="
CUR_BRANCH="$(git rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
if [ -n "$CUR_BRANCH" ] && [ "$CUR_BRANCH" != "$GITHUB_REF" ]; then
  echo "NOTE: this folder is on branch '$CUR_BRANCH', not '$GITHUB_REF'. The server code deployed"
  echo "      comes from this folder; the userscript is served from '$GITHUB_REF'."
fi
read -rp "Continue? [y/N] " OK; [ "$OK" = "y" ] || [ "$OK" = "Y" ] || { echo "Aborted."; exit 1; }

gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com >/dev/null 2>&1 || \
  echo "Note: could not (re)enable APIs; they are most likely already on. Continuing."

# --- current values on THIS service (used when you press Enter) ---
CUR_JSON="$(gcloud run services describe "$SERVICE" --region "$REGION" --format=json 2>/dev/null || true)"
cur () { printf '%s' "$CUR_JSON" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin); env=d["spec"]["template"]["spec"]["containers"][0].get("env",[])
  print(next((e.get("value","") for e in env if e.get("name")==sys.argv[1] and "value" in e),""), end="")
except Exception: pass' "$1"; }
ask () { # ask NAME "prompt" -> sets $NAME, Enter keeps the service's current value
  local name="$1" prompt="$2" val old; old="$(cur "$name")"
  if [ -n "$old" ]; then read -rsp "$prompt (hidden; Enter keeps the current one): " val; else read -rsp "$prompt (hidden): " val; fi; echo
  if [ -z "$val" ]; then val="$old"; [ -n "$old" ] && echo "  kept current $name"; fi
  printf -v "$name" '%s' "$val"
}

ask MAILGUN_API_KEY "Mailgun API key for $PROOFLY_CHANNEL"
[ -n "$MAILGUN_API_KEY" ] || { echo "A Mailgun API key is required. Aborting."; exit 1; }
ask MAILGUN_INBOX "Mailgun Inspect inbox for $PROOFLY_CHANNEL (...@previews.mailgun.net)"
[[ "$MAILGUN_INBOX" =~ ^[^@[:space:]]+@previews\.mailgun\.net$ ]] || { echo "That is not a previews.mailgun.net address. Aborting."; exit 1; }
ask GITHUB_TOKEN "GitHub token, read-only Contents on $GITHUB_REPO (leave empty to serve the image copy)"
SIGNING_SECRET="$(cur SIGNING_SECRET)"; [ "${#SIGNING_SECRET}" -ge 32 ] || SIGNING_SECRET="$(openssl rand -hex 32)"

# --- checks, without putting secrets on a command line ---
probe () { printf 'user = "api:%s"\n' "$MAILGUN_API_KEY" | curl -s -o /dev/null -w '%{http_code}' --config - "$1/v2/preview/tests?results=1" || echo 000; }
BASE="https://api.mailgun.net"
if [ "$(probe "$BASE")" != "200" ]; then
  if [ "$(probe https://api.eu.mailgun.net)" = "200" ]; then BASE="https://api.eu.mailgun.net"
  else echo "ERROR: the Mailgun key could not read /v2/preview (US or EU). Check the key and its role."; exit 1; fi
fi
if [ -n "$GITHUB_TOKEN" ]; then
  GH_CODE="$(printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_TOKEN" | curl -s -o /tmp/proofly-gh.$$ -w '%{http_code}' --config - \
    -H 'Accept: application/vnd.github.raw+json' -H 'User-Agent: proofly-setup' \
    "https://api.github.com/repos/${GITHUB_REPO}/contents/proofly.user.js?ref=${GITHUB_REF}" || echo 000)"
  GH_VER="$(grep -m1 -E '^// @version' /tmp/proofly-gh.$$ 2>/dev/null | awk '{print $3}' || true)"; rm -f /tmp/proofly-gh.$$
  if [ "$GH_CODE" = "200" ] && [ -n "$GH_VER" ]; then echo "GitHub OK: branch $GITHUB_REF has Proofly v$GH_VER"
  else echo "ERROR: the GitHub token cannot read proofly.user.js on $GITHUB_REPO@$GITHUB_REF (HTTP $GH_CODE)."; exit 1; fi
fi

# The service's public URL. Use Cloud Run's hashed URL (https://<service>-<hash>-uc.a.run.app):
# the newer "<service>-<project number>.<region>.run.app" form stopped being reachable for
# users on 2026-12-04, while the hashed one kept working. A brand-new service has no URL
# yet, so it gets a placeholder and is corrected right after the deploy.
svc_url () { printf '%s' "$1" | python3 -c 'import json,sys
try:
  d=json.load(sys.stdin); urls=json.loads(d["metadata"].get("annotations",{}).get("run.googleapis.com/urls","[]") or "[]")
  urls+= [d.get("status",{}).get("url","")]
  print(next((u for u in urls if u.endswith(".a.run.app")), ""), end="")
except Exception: pass'; }
PROJ_NUM="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
PUBLIC_BASE_URL="$(svc_url "$CUR_JSON")"
[ -n "$PUBLIC_BASE_URL" ] || PUBLIC_BASE_URL="https://${SERVICE}-${PROJ_NUM}.${REGION}.run.app"
echo "Public URL  : $PUBLIC_BASE_URL"
PLAIN="MAILGUN_BASE=${BASE}|PUBLIC_BASE_URL=${PUBLIC_BASE_URL}|ALLOWED_ORIGINS=https://*.inone.useinsider.com|PROOFLY_CHANNEL=${PROOFLY_CHANNEL}|GITHUB_REPO=${GITHUB_REPO}|GITHUB_REF=${GITHUB_REF}"
COMMON=(--source . --region "$REGION" --allow-unauthenticated --ingress all
        --cpu 1 --memory 256Mi --min-instances 0 --max-instances 1 --concurrency 80 --timeout 60)

if [ "$SECRETS_MODE" = "plaintext" ]; then
  # Cloud Run refuses to turn a Secret Manager reference into a plain value in one step.
  if printf '%s' "$CUR_JSON" | grep -q '"secretKeyRef"'; then
    echo "Removing old Secret Manager references (a 'failed' message here is expected)..."
    gcloud run services update "$SERVICE" --region "$REGION" --clear-secrets --quiet >/dev/null 2>&1 || true
  fi
  echo "Deploying (build ~2-3 min)..."
  # "^|^" makes | the separator, because the inbox contains "@" and keys may contain ",".
  gcloud run deploy "$SERVICE" "${COMMON[@]}" --clear-secrets \
    --set-env-vars "^|^${PLAIN}|MAILGUN_API_KEY=${MAILGUN_API_KEY}|MAILGUN_INBOX=${MAILGUN_INBOX}|SIGNING_SECRET=${SIGNING_SECRET}|GITHUB_TOKEN=${GITHUB_TOKEN}"
else
  put_secret () { # put_secret NAME (value on stdin)
    if gcloud secrets describe "$1" >/dev/null 2>&1; then gcloud secrets versions add "$1" --data-file=- >/dev/null
    else gcloud secrets create "$1" --replication-policy=automatic --data-file=- >/dev/null; fi; }
  printf '%s' "$MAILGUN_API_KEY" | put_secret "MAILGUN_API_KEY$SFX"
  printf '%s' "$MAILGUN_INBOX"   | put_secret "MAILGUN_INBOX$SFX"
  printf '%s' "$SIGNING_SECRET"  | put_secret "SIGNING_SECRET$SFX"
  SECRETS="MAILGUN_API_KEY=MAILGUN_API_KEY$SFX:latest,MAILGUN_INBOX=MAILGUN_INBOX$SFX:latest,SIGNING_SECRET=SIGNING_SECRET$SFX:latest"
  if [ -n "$GITHUB_TOKEN" ]; then printf '%s' "$GITHUB_TOKEN" | put_secret "GITHUB_TOKEN$SFX"; SECRETS="$SECRETS,GITHUB_TOKEN=GITHUB_TOKEN$SFX:latest"; fi
  echo "Deploying (build ~2-3 min)..."
  gcloud run deploy "$SERVICE" "${COMMON[@]}" --set-env-vars "^|^${PLAIN}" --set-secrets "$SECRETS"
fi
unset MAILGUN_API_KEY MAILGUN_INBOX SIGNING_SECRET GITHUB_TOKEN

URL="$(svc_url "$(gcloud run services describe "$SERVICE" --region "$REGION" --format=json)")"
URL="${URL:-$PUBLIC_BASE_URL}"
if [ "$URL" != "$PUBLIC_BASE_URL" ]; then
  echo "Pointing the service at its own URL ($URL)..."
  gcloud run services update "$SERVICE" --region "$REGION" --update-env-vars "PUBLIC_BASE_URL=$URL" --quiet >/dev/null
fi
echo
echo "Service URL : $URL"
echo "Health      : $(curl -s "$URL/health" || echo unreachable)"
echo "Install URL : $URL/proofly.user.js"
