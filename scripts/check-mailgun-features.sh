#!/usr/bin/env bash
# One-time check of the Mailgun Inspect features Proofly wants to use, with YOUR key.
# Run in Cloud Shell:  bash scripts/check-mailgun-features.sh
# Set SKIP_SHARE=1 to check only the "refresh a proof" (reprocess) call.
# Steps that change anything ask first (a public link; re-rendering ONE client).
set -uo pipefail
BASE="${MAILGUN_BASE:-https://api.mailgun.net}"
read -rsp "Mailgun API key (hidden): " K; echo
cfg () { printf 'user = "api:%s"\n' "$K"; }
call () { # method path [json]
  local m="$1" p="$2" d="${3:-}"
  if [ -n "$d" ]; then cfg | curl -s --config - -X "$m" -H 'Content-Type: application/json' -d "$d" -w '\n  HTTP %{http_code}\n' "$BASE$p"
  else cfg | curl -s --config - -X "$m" -w '\n  HTTP %{http_code}\n' "$BASE$p"; fi | cut -c1-700
}
echo "== Recent tests the API can see (id | date | subject):"
cfg | curl -s --config - "$BASE/v2/preview/tests?results=8" | python3 -c '
import json,sys,datetime
d=json.load(sys.stdin); d=d if isinstance(d,list) else d.get("items",[])
for t in d: print(" ", t.get("id"), "|", datetime.datetime.fromtimestamp(int(t.get("date",0))).strftime("%Y-%m-%d %H:%M"), "|", (t.get("subject") or "")[:45], "|", len(t.get("completed") or []), "done")' 2>/dev/null || echo "  (could not list)"
read -rp "Test id to use (pick one above that has done > 0): " T
echo "== 1. Read the test (v2)"; call GET "/v2/preview/tests/$T" | tail -3
C="$(cfg | curl -s --config - "$BASE/v2/preview/tests/$T" | python3 -c 'import json,sys; d=json.load(sys.stdin); print((d.get("completed") or [""])[0])' 2>/dev/null)"
if [ -z "$C" ]; then
  echo "   v2 can't see it; trying the v1 results call"
  C="$(cfg | curl -s --config - "$BASE/v1/preview/tests/$T/results" | python3 -c '
import json,sys
d=json.load(sys.stdin)
if isinstance(d,dict): print(next(iter(d.keys()),""))
elif isinstance(d,list) and d: print(d[0].get("id") or d[0].get("client") or "")' 2>/dev/null)"
fi
echo "Client to use: ${C:-none}"
if [ "${SKIP_SHARE:-0}" != "1" ]; then
  echo "== 2. Existing public share";               call GET "/v1/preview/sharing/$T"
  read -rp "Create a public share link for this test? (y/N) " A
  [ "$A" = "y" ] && { call POST "/v1/preview/sharing" "{\"test_id\":\"$T\"}"; call GET "/v1/preview/sharing/$T"; }
  U="$(cfg | curl -s --config - "$BASE/v1/preview/sharing/$T" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("url_uuid",""))' 2>/dev/null)"
  if [ -n "$U" ]; then
    echo "== 2b. Does the PUBLIC page load the proofs? (what the link shows; no key used)"
    curl -s -w '\n  HTTP %{http_code}\n' "$BASE/v1/preview/sharing/public/$U" | cut -c1-200
    echo "   200 with results = the link works. 404 'error getting test results' = the link opens but shows an error."
  fi
fi
if [ -n "$C" ]; then
  echo "== 3. Screenshot info BEFORE (first 300 chars)"; call GET "/v2/preview/tests/$T/results/$C" | cut -c1-300
  read -rp "Re-render ONLY client '$C' to test 'refresh'? May use credits. (y/N) " B
  if [ "$B" = "y" ]; then
    echo "== 4. Reprocess with JSON {\"clients\":[...]}"; call PUT "/v1/preview/tests/$T/results/reprocess" "{\"clients\":[\"$C\"]}"
    echo "== 5. Same call with a form body (in case JSON was rejected)"
    cfg | curl -s --config - -X PUT --data-urlencode "clients[]=$C" -w '\n  HTTP %{http_code}\n' "$BASE/v1/preview/tests/$T/results/reprocess" | cut -c1-500
    echo "== 6. Status right after (first 300 chars)"; call GET "/v2/preview/tests/$T/results/$C" | cut -c1-300
    echo "   Waiting 60 s, then checking again..."; sleep 60
    echo "== 7. Status after 60 s (first 300 chars)";  call GET "/v2/preview/tests/$T/results/$C" | cut -c1-300
  fi
else
  echo "No client found for this test, so the refresh check was skipped. Pick an id from the list with done > 0."
fi
unset K
echo "Done. Paste the output (it contains no secrets) back to Claude."
