# Proofly

See your InsiderOne email rendered across every real email client, right inside the
InsiderOne panel. One click sends a test through Mailgun Inspect and shows the proofs
(Gmail, Outlook, Apple Mail, Yahoo across every OS and device) in a panel. The Mailgun
API key, the Mailgun inbox address and every other secret stay on a small Cloud Run proxy. The script itself contains no secrets.

## What's in here

- **`proofly.user.js`** - the Tampermonkey userscript (the whole in-panel tool).
- **`server.js`** + `Dockerfile` + `package.json` - the Cloud Run proxy that holds the
  read-only Mailgun key and returns the client screenshots. It also serves the
  userscript at `/proofly.user.js` so the team can install and auto-update from one URL.
- **`setup.sh`** - one-command deploy/setup for the proxy on Google Cloud Run.
- `.github/workflows/security.yml` - secret scanning, tests and audit on every PR.
- `docs/SECURITY.md` - security model. `docs/SECURITY-RUNBOOK.md` - rotation and hardening steps.
- `scripts/` - admin scripts: purge a leaked secret, GitHub branch protection, GCP audit, alerts.
- `test/smoke.js` - proxy security tests (`npm test`).

## Install (team members)

Open this link in a browser with Tampermonkey installed, and click **Install**:

```
https://mailgun-inspect-proxy-624938529985.us-central1.run.app/proofly.user.js
```

That's it. Tampermonkey auto-updates from the same URL whenever a new version ships.
Then open any InsiderOne email (editor or launch screen) and click **Test across email
clients**.

## How it works

```
InsiderOne (editor/launch)  --click-->  Proofly registers a short-lived run with the proxy
                                         (partner, campaign, subject)
Proofly keeps only the Mailgun recipient, ticks "Authorized", clicks Send  -->  InsiderOne sends the test
Proxy  --claims the ONE matching test for this run-->  returns a token for that test only
         (if someone is already testing the same subject, you wait in line for a minute or two)
InsiderOne panel  shows the proofs from short-lived signed image links
```

## Pre-prod

A pre-prod copy ("Proofly (pre-prod)") runs from the `pre-prod` branch on its own Cloud Run service, for testing before `main`. Install it from `https://mailgun-inspect-proxy-preprod-624938529985.us-central1.run.app/proofly.user.js`; deploy it with `PROOFLY_CHANNEL=preprod SECRETS_MODE=plaintext bash setup.sh` and the pre-prod Mailgun inbox address (it has its own inbox). See "Pre-prod environment" in `docs/SECURITY-RUNBOOK.md`.

## Updating the tool for everyone

Releases ship the server and the script together, built by Google Cloud from a GitHub release tag:

1. Open a PR against `pre-prod`. CI runs the secret scan and the tests, and a code owner reviews.
2. Bump `@version` in `proofly.user.js`, then merge to `main`.
3. Publish a release tag on GitHub (for example `v1.2.2`). Cloud Build deploys it in a few minutes.

Merging to `main` alone changes nothing for users. Tampermonkey picks up the new version on its next update check.
One-time setup, checks and rollback: see "Standard release process" in `docs/SECURITY-RUNBOOK.md`.

## Deploying the proxy (first time)

See the deploy steps in `setup.sh` (run it in Google Cloud Shell). It enables the APIs,
takes the Mailgun key (hidden), auto-detects the US/EU region, stores the secrets, and
deploys. The proxy's security model (server-side key, scoped revocable token, signed
image URLs, CORS allowlist, rate limiting) is documented at the top of `server.js`.

## Notes

- **Refresh proof:** on the large preview, click it to make Mailgun re-render that client (for example if a screenshot looks cut off). The tile shows "Re-rendering…" and updates by itself. Mailgun allows about 20 refreshes per test.
- **Public Preview URL:** after the proofs load, click it to open a public page with them (Mailgun's share page), or click the copy icon next to it to copy the link. Anyone with the link can view it.

- The script has no credentials. Access is granted per run and per test by the proxy (see `docs/SECURITY.md`).
- Proofly removes every recipient except the Mailgun test address, then ticks InsiderOne's "Authorized to send" box and sends the test for you. Proofly never emails real people. Your saved recipients are put back after the send and show again the next time the page loads.
- The set of clients Mailgun renders comes from the Mailgun account's client list. Proofly can narrow it with `ALLOWED_CLIENTS`.
