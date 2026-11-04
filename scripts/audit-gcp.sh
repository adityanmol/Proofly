#!/usr/bin/env bash
# Read-only checks of the Proofly Cloud Run deployment (H4, H6, M7, scrutiny plan item 6).
# Usage: bash scripts/audit-gcp.sh [SERVICE] [REGION]
set -uo pipefail
SERVICE="${1:-mailgun-inspect-proxy}"; REGION="${2:-us-central1}"
P="$(gcloud config get-value project 2>/dev/null)"
echo "== Project $P"; gcloud projects describe "$P" --format="table(projectId,projectNumber,parent.type,parent.id)"
echo "== Who owns the project (should be company groups, not individuals)"
gcloud projects get-iam-policy "$P" --flatten="bindings[].members" --filter="bindings.role:(roles/owner OR roles/editor)" --format="table(bindings.role,bindings.members)"
echo "== Cloud Run service"
gcloud run services describe "$SERVICE" --region "$REGION" --format="yaml(spec.template.spec.serviceAccountName,spec.template.metadata.annotations,spec.template.spec.containers[0].env)"
SA="$(gcloud run services describe "$SERVICE" --region "$REGION" --format='value(spec.template.spec.serviceAccountName)')"
case "$SA" in *-compute@developer.gserviceaccount.com|"") echo "FAIL: running as the default compute service account";; *) echo "OK: runtime SA $SA";; esac
echo "== Project roles held by the runtime SA (should be none)"
gcloud projects get-iam-policy "$P" --flatten="bindings[].members" --filter="bindings.members:serviceAccount:$SA" --format="value(bindings.role)"
echo "== Secrets and who can read them"
for S in MAILGUN_API_KEY MAILGUN_INBOX SIGNING_SECRET PROXY_TOKEN GITHUB_TOKEN; do
  gcloud secrets describe "$S" >/dev/null 2>&1 || continue
  echo "-- $S"; gcloud secrets get-iam-policy "$S" --format="table(bindings.role,bindings.members)"
  gcloud secrets versions list "$S" --format="table(name,state,createTime)" | head -5
done
echo "== Recent security events (last 24h)"
gcloud logging read "resource.type=cloud_run_revision AND resource.labels.service_name=$SERVICE AND jsonPayload.evt=(\"rate_limited\" OR \"run_rate_limited\" OR \"partner_not_allowed\" OR \"img_host_blocked\" OR \"upstream_error\")" --freshness=1d --limit=50 --format="table(timestamp,jsonPayload.evt,jsonPayload.ip,jsonPayload.partner)"
