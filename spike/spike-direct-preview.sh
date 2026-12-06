#!/usr/bin/env bash
# SPIKE (direct-preview): can Proofly create Mailgun tests straight from HTML?
# Run in Cloud Shell next to preview.html and preview-subject.txt (from capture-preview.js):
#   bash spike-direct-preview.sh
# 1. Lists the email clients this Mailgun account can render (saved to clients.txt).
# 2. Creates ONE test from preview.html for the 3 clients you pick (uses ~3 previews).
# 3. Waits for the screenshots, makes a public link to compare with a normal Proofly run.
# It never prints the key. Paste the output back to Claude (it contains no secrets).
set -uo pipefail
BASE="${MAILGUN_BASE:-https://api.mailgun.net}"
HTML_FILE="${HTML_FILE:-preview.html}"
[ -f "$HTML_FILE" ] || { echo "Missing $HTML_FILE (run capture-preview.js on the design screen, then upload it here)."; exit 1; }
SUBJECT="$(head -1 preview-subject.txt 2>/dev/null || true)"; SUBJECT="${SUBJECT:-Proofly direct preview spike}"
read -rsp "Mailgun API key (the proxy's key; hidden): " K; echo
cfg () { printf 'user = "api:%s"\n' "$K"; }

echo "== 1. Clients this account can render"
cfg | curl -s --config - "$BASE/v1/preview/tests/clients" -o clients.json -w '  HTTP %{http_code}\n'
python3 - <<'PY'
import json
try: d=json.load(open("clients.json"))
except Exception as e: print("  could not parse clients.json:", e); raise SystemExit
items = d if isinstance(d,list) else (d.get("clients") or d.get("items") or d)
rows=[]
if isinstance(items,dict):
  for k,v in items.items(): rows.append((k, (v or {}).get("client") or (v or {}).get("name") or "", (v or {}).get("os") or "", (v or {}).get("category") or "", (v or {}).get("default")))
else:
  for v in items: rows.append((v.get("id") or v.get("client_id") or "", v.get("client") or v.get("name") or "", v.get("os") or "", v.get("category") or "", v.get("default")))
with open("clients.txt","w") as f:
  for r in rows: f.write(" | ".join(str(x) for x in r)+"\n")
print(f"  {len(rows)} clients (id | name | os | category | default) saved to clients.txt. First 15:")
for r in rows[:15]: print("   ", " | ".join(str(x) for x in r))
PY
read -rp "Client ids to render, comma separated (pick 3 you also see in Proofly today): " CL
CLIENTS_JSON="$(python3 -c 'import json,sys; print(json.dumps([c.strip() for c in sys.argv[1].split(",") if c.strip()]))' "$CL")"

echo "== 2. Create a test from $HTML_FILE ($(wc -c < "$HTML_FILE") bytes), subject: $SUBJECT"
python3 -c 'import json,sys; print(json.dumps({"subject":sys.argv[1],"html":open(sys.argv[2],encoding="utf-8").read(),"clients":json.loads(sys.argv[3])}))' \
  "$SUBJECT" "$HTML_FILE" "$CLIENTS_JSON" > /tmp/spike-body.json
cfg | curl -s --config - -X POST -H 'Content-Type: application/json' --data-binary @/tmp/spike-body.json "$BASE/v2/preview/tests" -o /tmp/spike-create.json -w '  HTTP %{http_code}\n'
rm -f /tmp/spike-body.json
head -c 600 /tmp/spike-create.json; echo
T="$(python3 -c 'import json; print(json.load(open("/tmp/spike-create.json")).get("id",""))' 2>/dev/null)"
[ -n "$T" ] || { echo "No test id returned: the key may not be allowed to create tests (see the response above)."; unset K; exit 1; }
echo "  Test id: $T"

echo "== 3. Waiting for screenshots (up to 5 min)"
for i in $(seq 1 30); do
  S="$(cfg | curl -s --config - "$BASE/v2/preview/tests/$T" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(len(d.get("completed") or []), len(d.get("processing") or []), len(d.get("bounced") or []))' 2>/dev/null)"
  echo "  completed / processing / bounced: $S"
  set -- $S; [ "${2:-1}" = "0" ] && [ "${1:-0}" != "0" ] && break; sleep 10
done

echo "== 4. Public link (to compare side by side with a normal Proofly run's Public Preview URL)"
cfg | curl -s --config - -X POST -H 'Content-Type: application/json' -d "{\"test_id\":\"$T\"}" "$BASE/v1/preview/sharing" -o /dev/null -w '  create share HTTP %{http_code}\n'
U="$(cfg | curl -s --config - "$BASE/v1/preview/sharing/$T" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("url_uuid",""))' 2>/dev/null)"
[ -n "$U" ] && echo "  https://public.mailgun.com/email-preview/$U" || echo "  (no share link)"
unset K
echo "Done. Paste everything above back to Claude (no secrets in it). Keep clients.txt; we'll use it for the client list."
