# Proofly

See your InsiderOne email rendered across every real email client, right inside the
InsiderOne panel. One click sends a test through Mailgun Inspect and shows the proofs
(Gmail, Outlook, Apple Mail, Yahoo across every OS and device) in a panel. The Mailgun
API key never touches the browser: a small Cloud Run proxy holds it server-side.

## What's in here

- **`proofly.user.js`** - the Tampermonkey userscript (the whole in-panel tool).
- **`server.js`** + `Dockerfile` + `package.json` - the Cloud Run proxy that holds the
  read-only Mailgun key and returns the client screenshots. It also serves the
  userscript at `/proofly.user.js` so the team can install and auto-update from one URL.
- **`setup.sh`** - one-command deploy/setup for the proxy on Google Cloud Run.
- `.github/workflows/deploy.yml` - optional deploy-on-push to Cloud Run.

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
InsiderOne (editor/launch)  --one click-->  sends a test to the Mailgun previews address
                                                   |
Cloud Run proxy  --reads with the read-only key-->  returns each client's screenshot
   (key stays server-side; screenshots come back as short-lived signed URLs)
                                                   |
InsiderOne panel  shows the real proofs in a grid; click one for full resolution
```

## Updating the tool for everyone

1. Edit `proofly.user.js` and bump the `@version` line (e.g. `0.23.0` -> `0.24.0`).
2. Commit and push.
3. Redeploy the proxy so it serves the new script:
   ```
   gcloud run deploy mailgun-inspect-proxy --source . --region us-central1
   ```
   (No env flags, so the Mailgun key, proxy token, and signing secret are preserved.)

Every installed user's Tampermonkey picks up the new version automatically on its next
update check (usually within a day; they can also "Check for userscript updates" to get
it immediately).

## Deploying the proxy (first time)

See the deploy steps in `setup.sh` (run it in Google Cloud Shell). It enables the APIs,
takes the Mailgun key (hidden), auto-detects the US/EU region, stores the secrets, and
deploys. The proxy's security model (server-side key, scoped revocable token, signed
image URLs, CORS allowlist, rate limiting) is documented at the top of `server.js`.

## Notes

- The only credential in the userscript is the **scoped, read-only, revocable proxy
  token**, never the Mailgun key. If it ever leaks, rotate it on the proxy and bump the
  one `PROXY_TOKEN` line in the script.
- The set of clients Mailgun renders is controlled by the Mailgun account's client list;
  Proofly filters the display to the major clients (configurable via `ALLOWED_CLIENTS`).
