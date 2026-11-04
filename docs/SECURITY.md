# Proofly security model (v1.1.0)

## What is protected
Partner email content and its rendered screenshots, the Mailgun account and its credits, and the InsiderOne sessions of the people who install the script.

## Where the secrets live
| Secret | Where |
| --- | --- |
| Mailgun API key | Secret Manager only. Read by the dedicated runtime service account. |
| Mailgun Inspect inbox address | Secret Manager. Given out only for a single run. |
| HMAC signing secret | Secret Manager. Signs run tokens, test tokens and image URLs. |

**The userscript contains no secrets**, so serving it publicly is safe.

## How access works
1. On an InsiderOne email page, the script reads the campaign subject using the user's own InsiderOne login, then calls `POST /api/runs`. It sends the partner subdomain, campaign id, variation, subject, and the InsiderOne user id (that id is for the logs only and isn't verified).
2. The proxy returns a **run token** (valid for 20 minutes) and the inbox address. A subject needs at least 6 characters of fixed text, so it can be matched safely.
3. The user ticks "Authorized" and sends the test from InsiderOne themselves.
4. `GET /api/runs/:id/test` claims **one** Mailgun test for the run. It has to be the first test that:
   - arrived after the run started,
   - matches the run's subject (literal text, in order; merge tags are ignored),
   - hasn't been claimed by another run.

   The proxy returns a **test token**, valid for one hour and only for that test.
5. `GET /api/tests/:id` and `GET /api/tests/:id/clients` only accept that test's token. Screenshots are served through signed `/img` links that last 5 minutes. They're fetched only from allowlisted HTTPS hosts, with redirects re-checked and a 20 MB cap.

There is no endpoint that lists tests, and none that takes an arbitrary test id.

## Known limits (accepted for now)
- The proxy **can't verify an InsiderOne login**. InsiderOne uses HttpOnly session cookies and has no identity API for third parties, and forwarding those cookies would hand the proxy full session power. Someone who isn't logged in to InsiderOne can still create runs. They would get the inbox address and could render their own HTML, which costs credits (limited by rate limits and alerts). What they can't do is see other people's tests unless they know the exact subject and claim it first. The real fix is an identity check from InsiderOne (see the runbook, Phase 2).
- Run claims are held in memory, so the service runs with `--max-instances 1`. A restart makes the user click Refresh.
- Signed image links are bearer links for 5 minutes. Don't share them.

## Reporting
Report suspected abuse or leaks to Bluecore security and to the service owner listed in CODEOWNERS.
