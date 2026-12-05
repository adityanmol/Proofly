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
- [ ] **Deploy the hardened server.** Run `bash setup.sh` in Cloud Shell (see "Branches, environments and releases").
- [ ] Tell users to update. Tampermonkey > Proofly > Check for updates. The new version asks them to tick "Authorized" themselves.

## Branches, environments and releases (v1.6.0)

Three branches, two live environments. Git decides what users run: each proxy serves `proofly.user.js` straight from its branch.

| Branch | Purpose | Cloud Run service | Tampermonkey script |
| --- | --- | --- | --- |
| `staging` | day-to-day development; not served to anyone | none | none |
| `pre-prod` | testing before release | `mailgun-inspect-proxy-preprod` | "Proofly (pre-prod)", amber button with PRE badge |
| `main` | production | `mailgun-inspect-proxy` | "Proofly", blue button |

Install / update (v1.7.0+): users install from the BlueOne GitHub Pages site, https://triggermail.github.io/BlueOne/tools/proofly/installation/ (`proofly.user.js` for prod, `proofly-preprod.user.js` for pre-prod). A workflow in TriggerMail/BlueOne builds those files from this repo's `main` / `pre-prod` branches every 15 minutes and points each at its proxy's **main and backup addresses** (BlueOne `tools/proofly/installation/channels.json`). If the main address can't be reached, the script retries on the backup. To move a proxy, change `channels.json` and push: installed copies update themselves. The proxies still serve `/proofly.user.js` directly (old installs), but new installs should use the Pages site.

Proxy addresses (Cloud Run hashed URLs, set through `PUBLIC_BASE_URL`; the "<service>-624938529985.us-central1.run.app" form stopped being reachable for users on 2026-12-04 and is kept only as the backup address):
- Prod: `https://mailgun-inspect-proxy-edljlv445q-uc.a.run.app`
- Pre-prod: `https://mailgun-inspect-proxy-preprod-edljlv445q-uc.a.run.app`

**Monitoring.** `scripts/create-uptime-alerts.sh` (run once in Cloud Shell) creates Cloud Monitoring uptime checks every 5 minutes on both proxies' `/health` and on the install site, alerting by email (and Slack, if a Slack channel is passed). A failed install-site build makes the BlueOne Pages workflow fail, which GitHub emails about.

**Where credentials live.** Only in each service's Cloud Run settings, set by `setup.sh` (never in the repo):

| Setting | Prod | Pre-prod |
| --- | --- | --- |
| `MAILGUN_API_KEY` | key that can see the prod inbox's tests | key that can see the pre-prod inbox's tests |
| `MAILGUN_INBOX` | prod inbox | its own pre-prod inbox |
| `SIGNING_SECRET` | generated once, kept across deploys | its own |
| `GITHUB_TOKEN` | fine-grained token, read-only *Contents* on `adityanmol/Proofly` | same token or its own |
| `GITHUB_REF` (not secret) | `main` | `pre-prod` |

The two services never share a value: running `setup.sh` for one channel cannot change the other.

**How the script is served.** On a request for `proofly.user.js` the proxy fetches the file from its branch through the GitHub API with `GITHUB_TOKEN`, keeps it for 60 s (`SCRIPT_CACHE_SEC`), and serves it pointed at its own URL (pre-prod also gets its own name and namespace). A file that does not look like the Proofly userscript is refused. If GitHub fails, the proxy keeps serving the last good copy, or the copy baked into the image. `/health` shows `branch`, `scriptSource` (`github:main`, `github:pre-prod` or `image`), `scriptVersion`, and `gitError` if the last fetch failed.

### When an uptime alert fires
1. Open the failing address's `/health` in a browser, plus the other address of the same proxy (prod: `mailgun-inspect-proxy-edljlv445q-uc.a.run.app` and `mailgun-inspect-proxy-624938529985.us-central1.run.app`; pre-prod: same names with `-preprod`).
2. **Only one address fails** (as on 2026-12-04): users are fine, the script and proof images switch to the other address by themselves. If it stays down for days, make the working address the main one in BlueOne `tools/proofly/installation/channels.json`, set the service's `PUBLIC_BASE_URL` to it (`gcloud run services update <service> --region us-central1 --update-env-vars PUBLIC_BASE_URL=<url>`), push BlueOne and run the Pages workflow. Installed copies update themselves.
3. **Both addresses fail**: the service itself is down. Cloud Run > the service: look at Revisions (latest one failed?) and Logs. A bad deploy: send 100% of traffic to the previous revision. Missing settings or key: re-run `setup.sh` for that channel.
4. **Install site fails**: check github.com/TriggerMail/BlueOne Actions > Pages and githubstatus.com. Installed copies keep working; only new installs and updates wait.
5. Mailgun errors (proofs never arrive, `upstream_error` in logs): check the Mailgun key and the Inspect plan (Mailgun dashboard), not the proxy.

### Releasing a userscript change (no deploy)
1. Work on `staging`. Run `npm test`.
2. Bump `@version` in `proofly.user.js` (Tampermonkey only updates to a higher version). Merge `staging` into `pre-prod` and push.
3. Within about a minute `/health` on pre-prod shows the new `scriptVersion`. In Tampermonkey: disable "Proofly", enable "Proofly (pre-prod)", Check for updates, test.
4. When happy, merge `pre-prod` into `main` and push. Prod serves it within a minute; users get it on Tampermonkey's next update check. Switch back to "Proofly".

### Releasing a server change (deploy needed)
`server.js`, `package*.json` and the `Dockerfile` run inside Cloud Run, so they change only with a deploy. In Cloud Shell, from a checkout of the branch:

- Pre-prod: `git checkout pre-prod && git pull && PROOFLY_CHANNEL=preprod bash setup.sh`
- Prod: `git checkout main && git pull && bash setup.sh`

The script prints the channel, service and branch and asks to continue. Press Enter at each prompt to keep the current key, inbox and token. If a script change needs a new server endpoint, deploy the server FIRST, then push the script, so users never run a script the server does not understand (the cause of the 2026-11-11 outage).

### Rollback
- Script: revert the commit on the branch and push a HIGHER `@version` (Tampermonkey never installs a lower one).
- Server: Cloud Run > the service > Revisions > send 100% of traffic to the previous revision.

### GitHub token
Create a fine-grained personal access token: Repository access = only `adityanmol/Proofly`; Permissions = *Contents: Read-only*; nothing else; set an expiry and a reminder. Rotate by running `setup.sh` for each channel and pasting the new token. `setup.sh` checks the token can read the branch before deploying.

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
