#!/usr/bin/env bash
# Log-based metrics for Proofly security events (M7). Attach alert policies/notification
# channels to them in Cloud Monitoring (or extend this script with your channel id).
set -euo pipefail
SERVICE="${1:-mailgun-inspect-proxy}"
mk () { gcloud logging metrics describe "$1" >/dev/null 2>&1 || gcloud logging metrics create "$1" --description="$2" --log-filter="resource.type=cloud_run_revision AND resource.labels.service_name=$SERVICE AND $3"; echo "metric $1"; }
mk proofly_rate_limited  "Proofly requests rejected by rate limits"      'jsonPayload.evt=("rate_limited" OR "run_rate_limited")'
mk proofly_runs_created  "Proofly runs created (Inspect credit usage)"    'jsonPayload.evt="run_created"'
mk proofly_img_blocked   "Screenshot fetch to a non-allowlisted host"    'jsonPayload.evt="img_host_blocked"'
mk proofly_upstream_err  "Mailgun errors (key revoked or role changed?)"  'jsonPayload.evt="upstream_error"'
echo "Suggested alerts: runs_created > 3x weekly baseline per hour; any img_blocked; upstream_err > 5 in 10 min."
