#!/usr/bin/env bash
# One-time check of the two Mailgun Inspect features Proofly wants to use, with YOUR key.
# Run in Cloud Shell:  bash scripts/check-mailgun-features.sh
# It asks for the key (hidden) and one recent test id (from Proofly logs or Mailgun Inspect).
# Steps that change anything ask first:
#   - creating a public share link for that test
#   - re-rendering ONE client for that test (may use Inspect credits)
set -uo pipefail
BASE="${MAILGUN_BASE:-https://api.mailgun.net}"
read -rsp "Mailgun API key (hidden): " K; echo
read -rp  "A recent test id: " T
cfg () { printf 'user = "api:%s"\n' "$K"; }
call () { # method path [json]
  local m="$1" p="$2" d="${3:-}"
  if [ -n "$d" ]; then cfg | curl -s --config - -X "$m" -H 'Content-Type: application/json' -d "$d" -w '\n  HTTP %{http_code}\n' "$BASE$p"
  else cfg | curl -s --config - -X "$m" -w '\n  HTTP %{http_code}\n' "$BASE$p"; fi | cut -c1-600
}
echo "== 1. Can the key read this test?";            call GET "/v2/preview/tests/$T" | tail -3
echo "== 2. Existing public share for it?";           call GET "/v1/preview/sharing/$T"
read -rp "Create a public share link for this test? (y/N) " A
if [ "$A" = "y" ]; then
  echo "== 3. Create share";                          call POST "/v1/preview/sharing" "{\"test_id\":\"$T\"}"
  echo "== 4. Read it back (url, enabled, expires_at)"; call GET "/v1/preview/sharing/$T"
fi
C="$(cfg | curl -s --config - "$BASE/v2/preview/tests/$T" | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("completed") or [""])[0])' 2>/dev/null)"
echo "First completed client: ${C:-none}"
read -rp "Re-render ONLY that one client to test 'refresh'? May use credits. (y/N) " B
if [ "$B" = "y" ] && [ -n "$C" ]; then
  echo "== 5. Reprocess (JSON body {\"clients\":[...]})"; call PUT "/v1/preview/tests/$T/results/reprocess" "{\"clients\":[\"$C\"]}"
  echo "   (If that was 400, trying a form body)";       cfg | curl -s --config - -X PUT --data-urlencode "clients=$C" -w '\n  HTTP %{http_code}\n' "$BASE/v1/preview/tests/$T/results/reprocess" | cut -c1-600
  echo "== 6. Client status right after";               call GET "/v2/preview/tests/$T/results/$C" | cut -c1-300
fi
unset K
echo "Done. Paste the output (it contains no secrets) back to Claude."
