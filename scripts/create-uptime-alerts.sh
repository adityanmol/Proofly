#!/usr/bin/env bash
# Proofly uptime monitoring: Google Cloud Monitoring checks every 5 minutes, from several
# regions, and alerts by email (and Slack, if connected) when one fails.
#
#   bash scripts/create-uptime-alerts.sh                      # email only
#   SLACK_CHANNEL=projects/.../notificationChannels/123 bash scripts/create-uptime-alerts.sh
#
# Checks (each must answer HTTP 200 and contain the text shown):
#   Proofly prod proxy       <prod>/health        "ok":true
#   Proofly pre-prod proxy   <pre-prod>/health    "ok":true
#   Proofly install site     <pages>/proofly.meta.js   @version
# Safe to run again: existing checks, channels and policies are reused, not duplicated.
# Needs the "Monitoring Editor" role on the project. Run it in Cloud Shell.
set -euo pipefail
PROJECT_ID="${PROJECT_ID:-$(gcloud config get-value project 2>/dev/null)}"
EMAIL="${ALERT_EMAIL:-aditya.anmol@bluecore.com}"
PROD_HOST="${PROD_HOST:-mailgun-inspect-proxy-edljlv445q-uc.a.run.app}"
PRE_HOST="${PRE_HOST:-mailgun-inspect-proxy-preprod-edljlv445q-uc.a.run.app}"
PAGES_HOST="${PAGES_HOST:-triggermail.github.io}"
PAGES_PATH="${PAGES_PATH:-/BlueOne/tools/proofly/installation/proofly.meta.js}"
echo "Project: $PROJECT_ID   Alerts to: $EMAIL ${SLACK_CHANNEL:+and Slack}"
gcloud services enable monitoring.googleapis.com >/dev/null 2>&1 || true

# --- email notification channel (reused if it already exists) ---
CH_EMAIL="$(gcloud beta monitoring channels list --filter="type=\"email\" AND labels.email_address=\"$EMAIL\"" --format='value(name)' 2>/dev/null | head -1)"
if [ -z "$CH_EMAIL" ]; then
  CH_EMAIL="$(gcloud beta monitoring channels create --display-name="Proofly alerts ($EMAIL)" --type=email \
    --channel-labels=email_address="$EMAIL" --format='value(name)')"
fi
echo "Email channel: $CH_EMAIL"
CHANNELS="\"$CH_EMAIL\""; [ -n "${SLACK_CHANNEL:-}" ] && CHANNELS="$CHANNELS, \"$SLACK_CHANNEL\""

# --- uptime check + alert policy ---
check () { # check "Display name" host path "must contain"
  local name="$1" host="$2" path="$3" match="$4" id
  id="$(gcloud monitoring uptime list-configs --filter="displayName=\"$name\"" --format='value(name)' 2>/dev/null | head -1)"
  if [ -z "$id" ]; then
    gcloud monitoring uptime create "$name" --resource-type=uptime-url \
      --resource-labels="host=$host,project_id=$PROJECT_ID" --protocol=https --path="$path" \
      --period=5 --timeout=10 --matcher-content="$match" --matcher-type=contains-string >/dev/null
    id="$(gcloud monitoring uptime list-configs --filter="displayName=\"$name\"" --format='value(name)' | head -1)"
  fi
  local check_id="${id##*/}"
  echo "Uptime check: $name ($check_id)"
  if gcloud monitoring policies list --filter="displayName=\"$name is down\"" --format='value(name)' 2>/dev/null | grep -q .; then
    echo "  alert policy already exists"; return
  fi
  local f; f="$(mktemp)"
  cat > "$f" <<JSON
{
  "displayName": "$name is down",
  "combiner": "OR",
  "documentation": { "mimeType": "text/markdown",
    "content": "**$name** at https://$host$path is failing its uptime check from several regions.\n\nProofly users may see \"proxy unreachable\" or be unable to install/update. Check Cloud Run (bluecore-qa) or the GitHub Pages site, and docs/SECURITY-RUNBOOK.md in adityanmol/Proofly." },
  "conditions": [{
    "displayName": "$name failing",
    "conditionThreshold": {
      "filter": "metric.type=\"monitoring.googleapis.com/uptime_check/check_passed\" AND metric.label.check_id=\"$check_id\" AND resource.type=\"uptime_url\"",
      "aggregations": [{ "alignmentPeriod": "600s", "perSeriesAligner": "ALIGN_NEXT_OLDER",
                         "crossSeriesReducer": "REDUCE_COUNT_FALSE", "groupByFields": ["resource.label.*"] }],
      "comparison": "COMPARISON_GT", "thresholdValue": 1, "duration": "300s",
      "trigger": { "count": 1 }
    }
  }],
  "alertStrategy": { "autoClose": "1800s" },
  "notificationChannels": [ $CHANNELS ]
}
JSON
  gcloud monitoring policies create --policy-from-file="$f" >/dev/null && echo "  alert policy created"
  rm -f "$f"
}
check "Proofly prod proxy"     "$PROD_HOST"  "/health"     '"ok":true'
check "Proofly pre-prod proxy" "$PRE_HOST"   "/health"     '"ok":true'
check "Proofly install site"   "$PAGES_HOST" "$PAGES_PATH" '@version'
echo
echo "Done. A failure must persist ~5 minutes and be seen from 2+ regions before you are alerted;"
echo "you also get a message when it recovers. Google sends a confirmation email to new channels."
