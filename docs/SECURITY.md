# Proofly security model (v1.8.0)

## What is protected
Partner email content and its rendered screenshots, the Mailgun account and its credits, and the InsiderOne sessions of the people who install the script.

## Where the secrets live
| Secret | Where |
| --- | --- |
| Mailgun API key | A plain Cloud Run setting on each service (`setup.sh` default; see Accepted risks). Prod and pre-prod each have their own. |
| Mailgun Inspect inbox address | Same as the API key (currently a plain Cloud Run setting). Never in the script or the repo. Sent to the browser only inside a successful run, because InsiderOne has to send the test to it. |
| HMAC signing secret | Same as the API key. Signs run tokens, test tokens and image URLs. Kept across deploys. |
| GitHub token | Same as the API key. Fine-grained, read-only *Contents* on `adityanmol/Proofly`, used only by the proxy to fetch `proofly.user.js` from its branch. Never sent to the browser. |

**The userscript contains no secrets**, so serving it publicly is safe.

## Who can use Proofly in the panel
The script shows the button and runs tests only when InsiderOne marks the user as logged in: `localStorage["ins-loggedinUser"]` exists and its `data` is `1`. If that changes mid-session, the panel closes. This is a check in the browser. It decides who sees and uses Proofly inside InsiderOne, but the proxy can't verify it, so it doesn't stop someone calling the proxy directly (see Known limits).

## How access works
1. On an InsiderOne email page, a logged-in user's script reads the campaign subject using their InsiderOne login, then calls `POST /api/runs` with the partner subdomain, campaign id, variation and subject.
2. The proxy returns a **run token** (valid for 20 minutes) and the inbox address. Any subject is accepted, however short.
3. The user ticks "Authorized" and sends the test from InsiderOne themselves.
4. `GET /api/runs/:id/test` claims **one** Mailgun test for the run. It has to be the first test that:
   - arrived after the run started,
   - matches the run's subject (literal text, in order; merge tags are ignored),
   - hasn't been claimed by another run.

   The proxy returns a **test token**, valid for 8 hours and only for that test (long enough to renew image links for proofs kept open or reopened).
5. `GET /api/tests/:id` and `GET /api/tests/:id/clients` only accept that test's token. Screenshots are served through signed `/img` links that last 5 minutes; the panel asks for fresh links for the same test when they expire (reopening saved proofs, or an image failing to load), never a new test. They're fetched only from allowlisted HTTPS hosts, with redirects re-checked and a 20 MB cap.

There is no endpoint that lists tests, and none that takes an arbitrary test id.

## Several people testing the same email at once
Subject matching alone can't tell apart two emails with the same subject, so the proxy makes sure two of them are never in flight together.
- A new run is refused with `409 busy` while another run with a conflicting subject is open or waiting for delivery. The script waits in line and starts on its own. Two runs conflict when:
  - either subject's fixed text could match the other's (so short subjects like "Hi" conflict with any subject containing "hi");
  - either subject has no fixed text at all (all tags, or empty): it matches any email, so it waits for, and blocks, every other run;
  - either subject is personalised (has tags) and either has under 12 characters of fixed text, because the personalised part could contain anything.
- Longer, specific subjects that don't overlap still run in parallel.
- The hold starts when a run is created. While the user is in InsiderOne's dialog, the panel sends a heartbeat every 30 seconds; without one, the hold lapses after 90 seconds (closed tab, crashed browser).
- Closing the panel before sending releases the hold at once (`/cancel`). After the user sends (`/sent`), the hold stays until the email arrives and is claimed, or for up to 10 minutes. If the owner's panel is closed by then, the proxy claims the email for the owner's run, so nobody else can get it.
- If a hold lapsed (for example, the laptop slept), the next heartbeat takes it back when nobody else is in line. If someone else took the subject meanwhile, the panel tells the user to close the dialog without sending. If they send anyway, both overlapping runs are stopped (`409 overlap`, neither can claim), and the stray email is absorbed when it lands, so it can never reach a later run. Proofs are never mixed up; at worst a test has to be rerun.
- An email only counts for a run if it arrived after that run started.
- Your own runs never block you. The script keeps a random browser id in Tampermonkey storage (pages can't read it; the proxy stores only its hash). Clicking again replaces your own unsent run, or picks up your own sent one so its proofs still load. Someone else's browser never gets your run.
- The cost: conflicting runs take turns, about 1 to 2 minutes each, and up to 10 minutes if someone closed the dialog without sending and didn't click Refresh. An all-tag or empty subject makes everyone else wait while it is in flight.
- Residual: an email sent straight to the inbox outside Proofly (by someone who has the address) could be taken by a run whose subject it matches. Rotating the inbox address and the login gate keep this unlikely.

## Known limits (accepted for now)
- The proxy **can't verify an InsiderOne login**. InsiderOne uses HttpOnly session cookies and has no identity API for third parties, and forwarding those cookies would hand the proxy full session power. Someone who isn't logged in to InsiderOne can still create runs. They would get the inbox address and could render their own HTML, which costs credits (limited by rate limits and alerts). What they can't do is see other people's tests unless they know the exact subject and claim it first. The real fix is an identity check from InsiderOne (see the runbook, Phase 2).
- Run claims and subject holds are held in memory, so the service runs with `--max-instances 1`. A restart drops the holds, so anyone mid-test should click Refresh. Scaling out needs a shared store such as Firestore or Memorystore first.
- Rate limits are per IP. Offices behind one NAT address share a limit (300 API calls a minute, 60 new runs an hour); raise `RATE_LIMIT_PER_MIN` and `RUNS_PER_HOUR` if large teams hit it.
- Signed image links are bearer links for 5 minutes. Don't share them.

## Public preview links
- "Public Preview URL" asks the proxy to create Mailgun's own share link for the current test (`https://public.mailgun.com/email-preview/<uuid>`). Anyone with that link can view the proofs without logging in, by design.
- Only the person whose test it is can create the link (it needs that test's token). Each creation is logged (`share_created`, with partner and test id). Links are created on click, never automatically, and reused if one already exists.
- Before returning a link, the proxy loads its public data (`/v1/preview/sharing/public/<uuid>`). Mailgun can create a link for a test its public page can't load (404 "error getting test results"); such links are never handed out.
- Links expire after about 90 days (Mailgun's setting; checked live 2026-11-12). Until then anyone with the link can view the proofs, so share them only with people who may see that partner's email, and never put real customer data in test sends. Mailgun can disable, delete or rotate a link (`/v1/preview/sharing/{test_id}`); Proofly doesn't expose that yet.

## Subject tag and tag guard (v1.4.1 to v1.4.2)
- Each run gets a random tag, appended as ` | IO-a1B2c3D4` (v1.4.4; InsiderOne already prefixes test sends with "Test - ", so the older `[Test IO-…]` wrapper was dropped; the guard still recognises both). The script adds it to the Subject just before the test send and puts the subject back afterwards; the proxy only claims an email carrying that run's tag. An email without it (sent straight to the inbox, or another partner's run) can never be claimed. Runs without a tag (launch screen, or the field couldn't be found or written) refuse to guess. The Subject is found by its label ("Subject", "Subject Line", optional "*"), the Liquid-on CodeMirror editor, or ids/test ids containing "subject" (never the preheader), so it works with Liquid Tags on or off. With Liquid off, InsiderOne's Subject is a `contenteditable="plaintext-only"` editor (`#subject-0-attribute`) over a hidden `textarea#subject-0`; writing to the editor updates the hidden copy (checked live on indemo campaign 40551, 2026-11-17). If it still fails, the console logs a description of the Subject area (no subject text).
- Risk: a tag left in the Subject could reach customers. InsiderOne's test button is "Save and Send", so the tagged subject may be SAVED with the campaign.
- Tag guard: on every campaign screen the script checks the live Subject every 3 s and the saved campaign every 30 s and 2.5 s / 8 s after each send. While either is tagged it shows a red toast (bottom-right, once per campaign and state, again whenever a Save/Launch click is blocked, auto-hides after 10 s; "Remove tag" in the editor) and blocks Launch/Schedule; Save is blocked only while the live field is tagged (saving a clean field fixes the saved copy). Real button labels checked live on 2026-11-17: "Save and Continue" (design), "Save as Draft" / #save-and-next (launch).
- "Test - " at the start of test subjects is added by InsiderOne's test send (saved subject vs subject received by Mailgun, checked 2026-11-17), not by Mailgun. It is the same for every test, so it can't identify a run, and Proofly can't change it.
- Limits: the guard only runs where the userscript is installed; anyone launching from a browser without Proofly isn't protected. Check for "[Test IO-" in subjects before launches until the tag flow is proven.

## Refreshing a proof
- "Refresh proof" (on the large preview) asks Mailgun to re-render that one client (`PUT /v1/preview/tests/{id}/results/reprocess`, JSON `{"clients":[...]}`, checked live 2026-11-12). Mailgun allows about 20 refreshes per test and reports how many are left.
- Only the test's own token can ask, only for clients that belong to that test, at most 10 clients per call and 30 calls per test per hour. Each refresh is logged (`reprocess`).

## Direct preview (v1.8.0)
Proofly no longer sends a test email. On the design screen it reads the editor's current content, asks InsiderOne to render it for one profile (the request behind InsiderOne's "Previewing As"), and posts the rendered HTML to the proxy (`POST /api/previews`). The proxy creates the Mailgun test itself (`POST /v2/preview/tests`) and returns a test token at once.

- **What it removes:** the subject tag, the Test Message dialog automation (removing recipients, ticking "Authorized", clicking Send), the shared inbox, the subject lock and claiming. A test id comes straight from Mailgun, so a user can never be handed someone else's test.
- **Clients and credits:** Mailgun renders only ids from `clients.json` (50 clients; 34 recommended). Users choose from that list in the panel ("Email clients", v1.8.1); light and dark of a client always go together. Adding clients to a preview renders only clients that email does not have yet, so nothing is charged twice (at most 10 additions per preview). The proxy, not the browser, enforces the list. Caps: `RUNS_PER_HOUR` per IP, `MAX_TESTS_PER_DAY` for the whole proxy (default 400) and `MAX_HTML_BYTES` (default 2 MB). A user's saved default is kept in their own browser (Tampermonkey storage).
- **Profile:** a random customer from the campaign's audience (captured on the Recipients step), else InsiderOne's test profile. The panel shows only a masked email.
- **Old servers:** if a proxy has no `/api/previews` yet, the script falls back to the email flow (with the subject tag) so a script release never breaks an old proxy. Remove that path once every proxy runs v1.8.0.

## Accepted risks
| Date | Risk | Decision | Owner | Revisit when |
| --- | --- | --- | --- | --- |
| 2026-11-11 | The Mailgun key, inbox address and signing secret are stored as plain Cloud Run environment variables (`SECRETS_MODE=plaintext`), not in Secret Manager. Anyone who can view the Cloud Run service in `bluecore-qa` (Viewer, Editor, Owner, Cloud Run Viewer) can read them, and every revision keeps a copy. | Accepted: the service is reachable only by the team, and the Secret Manager setup needs an IAM grant that isn't available yet. | Aditya Anmol | A `bluecore-qa` admin can grant the `proofly-proxy` service account access to the 3 secrets; then redeploy without `SECRETS_MODE` and replace the key. |
| 2026-11-12 | Proofly ticks InsiderOne's "Authorized to send to the added email addresses" box and clicks Save and Send automatically (finding H1 reverted). | Accepted: sending test proofs to the Mailgun inbox is the team's legitimate use of that dialog. Guard: Proofly is for previewing, not emailing people, so before sending it removes every recipient except this run's Mailgun address and sends only when that address is the sole recipient (checked again right before clicking Send). If it can't get there, it stops and leaves the send to the user. Recipients are found by InsiderOne's chip test ids, verified live on 2026-11-12. Saved recipients are not lost: Proofly copies InsiderOne's remembered list (`localStorage["rememberEmailsList"]`) and the addresses it removes, and writes them back after the send (addresses typed that session only if "Remember Email Addresses" was ticked). They reappear on the next page load. Retired Mailgun addresses are dropped. If InsiderOne rejects the scripted tick, it falls back to a manual click. | Aditya Anmol | InsiderOne objects to automating the consent box, or the dialog changes. |
| 2026-11-21 | Each proxy serves `proofly.user.js` live from its git branch (`main` for prod, `pre-prod` for pre-prod) instead of only the copy baked into the image (reverses the v1.1.0 "no live pull" control). Whoever can push to those branches changes the script running in every user's InsiderOne session within about a minute, without a deploy. | Accepted: single maintainer, nobody else can push. Guards: a fetched file is served only if it is recognisably the Proofly userscript; the proxy falls back to the last good copy; every script change is logged (`script_updated`, version and hash); the token is read-only and scoped to one repo. | Aditya Anmol | Anyone else gets push access, or Proofly is rolled out beyond the team: protect `main` and `pre-prod` (PR + review) or return to deploy-only releases. |
| 2026-12-07 | Direct previews render the email for a real customer of the campaign's audience, so that customer's personalised email (name, attributes) is sent to Mailgun, kept there for about 90 days, and visible on any Public Preview link someone creates. | Accepted: attribute-driven content must render as customers will see it. Only a masked email is shown in the panel; InsiderOne's test profile is used when no customer is found. | Aditya Anmol | Proofly is used for partners whose data may not leave InsiderOne, or Public Preview links start being shared outside the team. |

## Reporting
Report suspected abuse or leaks to Bluecore security and to the service owner listed in CODEOWNERS.
