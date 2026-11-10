# Proofly security runbook

Steps that need your Mailgun, GitHub or GCP admin access. Do them in order. Check each box when you're done.
The finding IDs (C1, H4 and so on) match the Proofly Security Review doc.

## Phase 0: contain (today)

- [ ] **C1: Revoke the leaked Mailgun key.** It's in TriggerMail/Proofly `.env.example` (commit 704b940, on main and pre-prod).
  1. Mailgun > Account settings > API security. Revoke the key that starts with `12659fc8`.
  2. Create a new key with the **lowest role that can read Email Preview** (try Analyst first, then go up only if `/v2/preview/tests` returns 401). Never use an Admin key.
  3. Put the new key only into Secret Manager (`setup.sh` does this). Don't put it in any file, chat or ticket.
- [ ] **C1: Check what happened while the key was exposed.** Look at Mailgun API logs, Inspect credit usage and Inspect tests since 2026-10-27. Look for unfamiliar IPs and tests you don't recognise. If you find anything, report it to Bluecore security.
- [ ] **C1: Remove the key from git history.** Run `bash scripts/purge-leaked-key.sh TriggerMail/Proofly` (it asks for the value; it never stores it). Then ask GitHub Support to purge cached views. Then have collaborators re-clone.
- [ ] **C2/H2: Rotate the Mailgun Inspect inbox address.** Two old addresses are in git history and in every installed v1.0.x script: the current one (`qa-Ftk7...`) and an older one (`qa-ywQ4...`). In Mailgun Inspect, create a new email-in address and retire BOTH old ones. `setup.sh` stores the new one only as the `MAILGUN_INBOX` secret.
- [ ] **Purge the old addresses and the old proxy token from history** in both repos: `bash scripts/purge-leaked-key.sh adityanmol/Proofly` and `bash scripts/purge-leaked-key.sh TriggerMail/Proofly`, pasting the key, both addresses and the old token. Rotation matters more than the purge: once rotated, the old values are useless.
- [ ] **Retire the shared proxy token.** Deploying v1.1.0 with `setup.sh` removes `PROXY_TOKEN` from the service and disables its secret versions. Older script versions stop working at that point, which is intended.
- [ ] **Deploy v1.1.0.** After review: merge `security-hardening` into pre-prod, test it, merge to main, tag `v1.1.0`, then run `bash setup.sh` from that tag in Cloud Shell.
- [ ] Tell users to update. Tampermonkey > Proofly > Check for updates. The new version asks them to tick "Authorized" themselves.

## Phase 1: harden (weeks 1-2)

- [ ] **C3/H6: Move ownership off personal accounts.** Transfer `adityanmol/Proofly` to a Bluecore (or InsiderOne) GitHub org. Archive `TriggerMail/Proofly`, or make it the single source of truth, so only one copy exists. Name a second owner.
- [ ] **C3: Lock down GitHub.** Run `bash scripts/harden-github.sh <org>/Proofly`. This sets required review, code owners, required checks and no force-push. Add a second person to `.github/CODEOWNERS`.
- [ ] **C3: Release only from reviewed tags.** The proxy no longer pulls the script from GitHub at runtime, so every release now needs a merge and a deploy.
- [ ] **H6: Confirm the GCP project is company-owned.** Run `bash scripts/audit-gcp.sh`. The project should sit under the Bluecore organization, with owners that are groups rather than individuals. If it's personal, recreate the service in a company project and repoint the script's `PROXY_URL`.
- [ ] **H4: Use the dedicated runtime service account.** `setup.sh` creates `proofly-proxy@…` with access to only the 3 secrets. `audit-gcp.sh` should report "OK: runtime SA" and no project roles for it.
- [ ] **M4: Pin the base image digest** in the Dockerfile. Keep Dependabot on.
- [ ] **Optional: allow only your partners.** Set `ALLOWED_PARTNERS=partnerA,partnerB` to restrict which InsiderOne subdomains can create runs.

## Phase 2: govern (weeks 2-4)

- [ ] **H1: Get sign-off from InsiderOne product** on Proofly automating their Test Message dialog. The script fills in the recipient; a person still ticks "Authorized" and clicks Send.
- [ ] **H5: Ask InsiderOne for a real identity check.** An OAuth app, signed short-lived user tokens or a "verify this session" API would let the proxy confirm who the InsiderOne user is. Today the proxy logs the InsiderOne user id the script reports, but it can't verify it.
- [ ] **M6: Vendor and privacy review** of Mailgun/Sinch and Email on Acid (DPA, sub-processors, EU data residency, screenshot retention). Send tests using synthetic test profiles only, never real customer data.
- [ ] **M7: Set up monitoring.** Run `bash scripts/create-alerts.sh` and attach notification channels. Keep logs for at least 90 days.
- [ ] Write down the owner, on-call contact and rotation steps: who rotates `SIGNING_SECRET` (this signs everyone out of their runs, which is harmless), `MAILGUN_API_KEY` and `MAILGUN_INBOX`, and how.

## Phase 3: scale

- [ ] Roll out to InsiderOne teams in waves. Review the logs between waves.
- [ ] Get an external pen test before company-wide use. Review access every quarter.
- [ ] Longer term: package Proofly as a managed Chrome extension (enterprise policy) instead of a Tampermonkey script.

## Rotation quick reference

| Secret | How to rotate | Effect |
| --- | --- | --- |
| `MAILGUN_API_KEY` | New key in Mailgun, then `printf %s "$KEY" \| gcloud secrets versions add MAILGUN_API_KEY --data-file=-`, then redeploy | None for users |
| `MAILGUN_INBOX` | New email-in address in Mailgun Inspect, then add a new secret version, then redeploy | Users remove the old address chip once in InsiderOne |
| `SIGNING_SECRET` | `openssl rand -hex 32 \| tr -d '\n' \| gcloud secrets versions add SIGNING_SECRET --data-file=-`, then redeploy | Runs in progress need a Refresh |
