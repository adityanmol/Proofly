# Proofly security model (v1.2.1)

## What is protected
Partner email content and its rendered screenshots, the Mailgun account and its credits, and the InsiderOne sessions of the people who install the script.

## Where the secrets live
| Secret | Where |
| --- | --- |
| Mailgun API key | Secret Manager by default. Currently a plain Cloud Run setting (see Accepted risks). |
| Mailgun Inspect inbox address | Same as the API key (currently a plain Cloud Run setting). Never in the script or the repo. Sent to the browser only inside a successful run, because InsiderOne has to send the test to it. |
| HMAC signing secret | Same as the API key. Signs run tokens, test tokens and image URLs. |

**The userscript contains no secrets**, so serving it publicly is safe.

## Who can use Proofly in the panel
The script shows the button and runs tests only when InsiderOne marks the user as logged in: `localStorage["ins-loggedinUser"]` exists and its `data` is `1`. If that changes mid-session, the panel closes. This is a check in the browser. It decides who sees and uses Proofly inside InsiderOne, but the proxy can't verify it, so it doesn't stop someone calling the proxy directly (see Known limits).

## How access works
1. On an InsiderOne email page, a logged-in user's script reads the campaign subject using their InsiderOne login, then calls `POST /api/runs` with the partner subdomain, campaign id, variation and subject.
2. The proxy returns a **run token** (valid for 20 minutes) and the inbox address. A subject needs at least 6 characters of fixed text, so it can be matched safely.
3. The user ticks "Authorized" and sends the test from InsiderOne themselves.
4. `GET /api/runs/:id/test` claims **one** Mailgun test for the run. It has to be the first test that:
   - arrived after the run started,
   - matches the run's subject (literal text, in order; merge tags are ignored),
   - hasn't been claimed by another run.

   The proxy returns a **test token**, valid for one hour and only for that test.
5. `GET /api/tests/:id` and `GET /api/tests/:id/clients` only accept that test's token. Screenshots are served through signed `/img` links that last 5 minutes. They're fetched only from allowlisted HTTPS hosts, with redirects re-checked and a 20 MB cap.

There is no endpoint that lists tests, and none that takes an arbitrary test id.

## Several people testing the same email at once
Subject matching alone can't tell apart two emails with the same subject, so the proxy makes sure two of them are never in flight together.
- A new run is refused with `409 busy` while another run with a conflicting subject is open or waiting for delivery. "Conflicting" means either subject's fixed text could match the other's email. The script waits in line and starts on its own.
- The hold starts when a run is created. While the user is in InsiderOne's dialog, the panel sends a heartbeat every 30 seconds; without one, the hold lapses after 90 seconds (closed tab, crashed browser).
- Closing the panel before sending releases the hold at once (`/cancel`). After the user sends (`/sent`), the hold stays until the email arrives and is claimed, or for up to 10 minutes. If the owner's panel is closed by then, the proxy claims the email for the owner's run, so nobody else can get it.
- If a hold lapsed (for example, the laptop slept) and someone else took the subject, the late send is refused with `409 overlap`, and that run can never claim anything. The user clicks Refresh. Proofs are never mixed up; at worst a test has to be rerun.
- The cost: when two people test the same subject at the same moment, the second waits about 1 to 2 minutes, and up to 10 minutes if the first person closed the dialog without sending and didn't click Refresh.

## Known limits (accepted for now)
- The proxy **can't verify an InsiderOne login**. InsiderOne uses HttpOnly session cookies and has no identity API for third parties, and forwarding those cookies would hand the proxy full session power. Someone who isn't logged in to InsiderOne can still create runs. They would get the inbox address and could render their own HTML, which costs credits (limited by rate limits and alerts). What they can't do is see other people's tests unless they know the exact subject and claim it first. The real fix is an identity check from InsiderOne (see the runbook, Phase 2).
- Run claims and subject holds are held in memory, so the service runs with `--max-instances 1`. A restart drops the holds, so anyone mid-test should click Refresh. Scaling out needs a shared store such as Firestore or Memorystore first.
- Rate limits are per IP. Offices behind one NAT address share a limit (300 API calls a minute, 60 new runs an hour); raise `RATE_LIMIT_PER_MIN` and `RUNS_PER_HOUR` if large teams hit it.
- Signed image links are bearer links for 5 minutes. Don't share them.

## Accepted risks
| Date | Risk | Decision | Owner | Revisit when |
| --- | --- | --- | --- | --- |
| 2026-11-11 | The Mailgun key, inbox address and signing secret are stored as plain Cloud Run environment variables (`SECRETS_MODE=plaintext`), not in Secret Manager. Anyone who can view the Cloud Run service in `bluecore-qa` (Viewer, Editor, Owner, Cloud Run Viewer) can read them, and every revision keeps a copy. | Accepted: the service is reachable only by the team, and the Secret Manager setup needs an IAM grant that isn't available yet. | Aditya Anmol | A `bluecore-qa` admin can grant the `proofly-proxy` service account access to the 3 secrets; then redeploy without `SECRETS_MODE` and replace the key. |

## Reporting
Report suspected abuse or leaks to Bluecore security and to the service owner listed in CODEOWNERS.
