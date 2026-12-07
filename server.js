/**
 * Proofly proxy (Mailgun Inspect read-only bridge) - security-hardened build.
 *
 * Trust model (see SECURITY.md for the full threat model):
 *   - The Mailgun API key, the Mailgun Inspect inbox address and the signing secret live
 *     ONLY on this server (Secret Manager). The userscript carries NO secret.
 *   - Access is bound to a "run": the userscript, running inside a logged-in InsiderOne
 *     session, registers a run (partner, campaign, subject) BEFORE it sends the test
 *     email from InsiderOne. The proxy then hands that run exactly ONE Mailgun test: one
 *     that arrived after the run started, whose subject matches the run's subject, and
 *     that no other run has claimed. A caller can never list, browse or pick test ids.
 *   - Every token is a short-lived HMAC token scoped to one run or one test.
 *   - Screenshot bytes are streamed through /img via short-lived signed URLs, fetched
 *     only from an allowlist of image hosts, with size and time limits.
 *   - Structured audit log for every run, claim and read (Cloud Logging).
 *
 *   - Same-subject lock: while one run's email (or any email whose subject could match
 *     it) is in flight, a second conflicting run is refused with 409 "busy" and the
 *     userscript waits and retries. Two same-subject emails are therefore never in
 *     flight together, so concurrent users can never receive each other's proofs.
 *
 * Claims and locks are kept in memory, so deploy with --max-instances 1 (setup.sh does this).
 *
 * Env vars:
 *   MAILGUN_API_KEY      (required) Mailgun key with the minimum role that can read /v2/preview
 *   SIGNING_SECRET       (required) >= 32 random bytes, HMAC secret for all tokens
 *   MAILGUN_INBOX        (required) the Mailgun Inspect email-in address (never in the script)
 *   PUBLIC_BASE_URL      (required) https URL of this service, used for signed /img links
 *   MAILGUN_BASE         (optional) https://api.mailgun.net (default) or https://api.eu.mailgun.net
 *   ALLOWED_ORIGINS      (optional) browser origins allowed via CORS, default https://*.inone.useinsider.com
 *   ALLOWED_PARTNERS     (optional) comma list of InsiderOne partner subdomains; empty = any
 *   IMG_HOSTS            (optional) comma list of allowed screenshot host suffixes
 *   ALLOWED_CLIENTS      (optional) comma list of client-name substrings to show, "*" = all
 *   RUN_TTL_SEC          (optional) run lifetime, default 1200
 *   LOCK_OPEN_SEC        (optional) open-run hold without a heartbeat from the panel, default 90
 *   LOCK_SENT_SEC        (optional) how long a sent run holds its subject waiting for delivery, default 600
 *   TEST_TTL_SEC         (optional) test-read token lifetime, default 28800 (8 h: lets the
 *                                   panel renew image links for proofs kept open or reopened)
 *   IMG_URL_TTL_SEC      (optional) signed image URL lifetime, default 300
 *   RATE_LIMIT_PER_MIN   (optional) API requests per IP per minute, default 300 (offices share one IP)
 *   RUNS_PER_HOUR        (optional) runs / direct previews created per IP per hour, default 60
 *   MAX_TESTS_PER_DAY    (optional) Mailgun tests this proxy may create in 24 h (all users), default 400
 *   MAX_HTML_BYTES       (optional) largest email HTML accepted for a direct preview, default 2000000
 *   PROOFLY_CHANNEL      (optional) "prod" (default) or "preprod". The pre-prod service serves the
 *                        script as "Proofly (pre-prod)", pointed at ITS OWN URL, so both can be installed.
 *   PORT                 (set by Cloud Run, default 8080)
 */
"use strict";

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

/* ------------------------------------------------------------------ config */

function env(name, def) { const v = process.env[name]; return v == null || v === "" ? def : v; }
function intEnv(name, def) { const n = parseInt(env(name, String(def)), 10); return Number.isFinite(n) && n > 0 ? n : def; }
function list(name, def) { return env(name, def).split(",").map((s) => s.trim()).filter(Boolean); }

const CFG = {
  key: env("MAILGUN_API_KEY", ""),
  signing: env("SIGNING_SECRET", ""),
  inbox: env("MAILGUN_INBOX", ""),
  publicBase: env("PUBLIC_BASE_URL", "").replace(/\/+$/, ""),
  base: env("MAILGUN_BASE", "https://api.mailgun.net").replace(/\/+$/, ""),
  origins: list("ALLOWED_ORIGINS", "https://*.inone.useinsider.com"),
  partners: list("ALLOWED_PARTNERS", "").map((s) => s.toLowerCase()),
  imgHosts: list("IMG_HOSTS", "images.emailonacid.com,.emailonacid.com,.mailgun.net,.mailgun.com").map((s) => s.toLowerCase()),
  clients: list("ALLOWED_CLIENTS", "*").map((s) => s.toLowerCase()),
  runTtl: intEnv("RUN_TTL_SEC", 1200),
  lockOpen: intEnv("LOCK_OPEN_SEC", 90),
  lockSent: intEnv("LOCK_SENT_SEC", 600),
  testTtl: intEnv("TEST_TTL_SEC", 28800),
  imgTtl: intEnv("IMG_URL_TTL_SEC", 300),
  rateLimit: intEnv("RATE_LIMIT_PER_MIN", 300),
  runsPerHour: intEnv("RUNS_PER_HOUR", 60),
  testsPerDay: intEnv("MAX_TESTS_PER_DAY", 400),
  maxHtmlBytes: intEnv("MAX_HTML_BYTES", 2000000),
};

const problems = [];
if (!CFG.key) problems.push("MAILGUN_API_KEY");
if (CFG.signing.length < 32) problems.push("SIGNING_SECRET (>= 32 chars)");
if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(CFG.inbox)) problems.push("MAILGUN_INBOX");
if (!/^https:\/\/[^/]+$/.test(CFG.publicBase) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(CFG.publicBase)) problems.push("PUBLIC_BASE_URL (https origin)");
if (!/^https:\/\/api(\.eu)?\.mailgun\.net$/.test(CFG.base) && !process.env.ALLOW_TEST_MAILGUN_BASE) problems.push("MAILGUN_BASE");
if (problems.length) { console.error(JSON.stringify({ severity: "CRITICAL", evt: "config_invalid", missing: problems })); process.exit(1); }

const mgAuth = "Basic " + Buffer.from("api:" + CFG.key).toString("base64");

/* ------------------------------------------------------------------ helpers */

function log(severity, evt, fields) {
  console.log(JSON.stringify(Object.assign({ severity, evt, t: new Date().toISOString() }, fields || {})));
}
const nowSec = () => Math.floor(Date.now() / 1000);
const b64u = (buf) => Buffer.from(buf).toString("base64").replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const unb64u = (s) => Buffer.from(String(s).replace(/-/g, "+").replace(/_/g, "/"), "base64");
const sha256 = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

function safeEqual(a, b) {
  const ab = Buffer.from(String(a)), bb = Buffer.from(String(b));
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}
function hmac(purpose, data) {
  // Domain-separated HMAC so a token minted for one purpose never verifies for another.
  return crypto.createHmac("sha256", CFG.signing).update(purpose + "\n" + data).digest();
}
function mint(purpose, payload) {
  const body = b64u(JSON.stringify(payload));
  return body + "." + b64u(hmac(purpose, body));
}
function verify(purpose, token) {
  const m = /^([A-Za-z0-9_-]{10,4000})\.([A-Za-z0-9_-]{43})$/.exec(String(token || ""));
  if (!m) return null;
  if (!safeEqual(m[2], b64u(hmac(purpose, m[1])))) return null;
  let p; try { p = JSON.parse(unb64u(m[1]).toString("utf8")); } catch (e) { return null; }
  if (!p || typeof p.exp !== "number" || p.exp < nowSec()) return null;
  return p;
}
function bearer(req) { const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || ""); return m ? m[1] : ""; }

// Identifier formats. Strict allowlists stop path tricks such as ".." reaching other
// Mailgun API paths (fetch() normalises dot segments).
const RE_TEST = /^[A-Za-z0-9_-]{6,128}$/;
const RE_CLIENT = /^(?!\.)(?!.*\.\.)[A-Za-z0-9._-]{1,100}$/;
const RE_PARTNER = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const RE_DIGITS = /^\d{1,15}$/;

function originAllowed(origin) {
  if (!origin) return true; // GM_xmlhttpRequest sends no Origin; auth is the run token
  return CFG.origins.some((pat) => {
    if (pat.includes("*")) {
      const re = new RegExp("^" + pat.replace(/[.]/g, "\\.").replace(/\*/g, "[a-z0-9-]+") + "$", "i");
      return re.test(origin);
    }
    return pat.toLowerCase() === origin.toLowerCase();
  });
}

// Sliding-window limiter keyed by client IP (Cloud Run's front end appends the real IP
// as the last X-Forwarded-For hop; "trust proxy" = 1 reads exactly that hop).
const windows = new Map();
function limited(bucket, key, max, windowMs) {
  const id = bucket + "|" + key, t = Date.now();
  const arr = (windows.get(id) || []).filter((x) => t - x < windowMs);
  arr.push(t); windows.set(id, arr);
  if (windows.size > 20000) for (const [k, v] of windows) if (!v.length || t - v[v.length - 1] > 3600000) windows.delete(k);
  return arr.length > max;
}

async function mgFetch(p) {
  const r = await fetch(CFG.base + p, {
    headers: { Authorization: mgAuth, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  if (!r.ok) { const e = new Error("mailgun " + r.status); e.status = r.status; throw e; }
  return r.json();
}
// Write calls (sharing). Mailgun's docs don't say whether these take JSON or a form, so
// send JSON first and fall back to a form body if Mailgun rejects the format.
async function mgSend(method, p, body) {
  const go = (headers, data) => fetch(CFG.base + p, { method, headers: Object.assign({ Authorization: mgAuth, Accept: "application/json" }, headers), body: data, redirect: "error", signal: AbortSignal.timeout(15000) });
  let r = await go({ "Content-Type": "application/json" }, body ? JSON.stringify(body) : undefined);
  if ((r.status === 400 || r.status === 415) && body) r = await go({ "Content-Type": "application/x-www-form-urlencoded" }, new URLSearchParams(body).toString());
  if (!r.ok) { const e = new Error("mailgun " + r.status); e.status = r.status; throw e; }
  return r.json().catch(() => ({}));
}

function upstreamError(res, e, ctx) {
  log("ERROR", "upstream_error", Object.assign({ msg: String(e && e.message || e) }, ctx || {}));
  res.status(502).json({ error: "upstream_error" }); // never echo upstream details
}

/* ------------------------------------------------------- subject matching */

// The subject the userscript reads from InsiderOne may contain Liquid/merge tags, and
// the delivered subject may gain a prefix or have emoji rewritten. So match the run's
// LITERAL text fragments, normalised, in order. Any subject is accepted, however short:
// safety comes from the lock (see conflicts()), which never lets two runs whose emails
// could match each other be in flight together. A subject with no literal text at all
// matches any email, so it conflicts with every other run while it is in flight.
const TAG_RE = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\[\[[\s\S]*?\]\]|\{[A-Za-z0-9_.-]+\}/g;
function norm(s) { return String(s || "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function fragments(template) {
  return String(template || "").split(TAG_RE).map(norm).filter((f) => f.length > 0);
}
function hasTags(template) { TAG_RE.lastIndex = 0; return TAG_RE.test(String(template || "")); }
function literalChars(frags) { return frags.reduce((n, f) => n + f.replace(/ /g, "").length, 0); }
function subjectMatches(frags, actual) {
  const a = norm(actual); let from = 0;
  for (const f of frags) { const i = a.indexOf(f, from); if (i < 0) return false; from = i + f.length; }
  return true; // no literal text = matches any subject
}
// A unique per-run marker the userscript appends to the subject it sends, e.g. the core
// "IO-a1B2c3D4" appended as "| IO-a1B2c3D4" (InsiderOne already prefixes test sends with
// "Test - ", so no "[Test ...]" wrapper). The claim requires this exact core in the
// test's subject, so ONLY the email this run actually sent can be claimed - a test sent
// straight to Mailgun by anyone else (no marker) can never be mistaken for this run's. The
// token is random base64url; matching is case-sensitive, and subjects pass through Mailgun
// verbatim, so two different tokens can never be confused.
function newMarkerCore() { return "IO-" + b64u(crypto.randomBytes(6)); }

/* ------------------------------------------------------------- run state */

// testId -> runId, runId -> {testId}. One test can be claimed by exactly one run.
const claimsByTest = new Map();
const claimsByRun = new Map();
function pruneClaims() {
  const cutoff = nowSec() - Math.max(CFG.runTtl, CFG.testTtl) - 600;
  for (const [rid, c] of claimsByRun) if (c.at < cutoff) { claimsByRun.delete(rid); claimsByTest.delete(c.testId); }
  for (const [rid, at] of voided) if (at < cutoff) voided.delete(rid);
}
setInterval(pruneClaims, 600000).unref();

// Subject locks: rid -> { rid, iat, f, partner, campaignId, state: "open"|"sent", exp }.
// Two runs CONFLICT when either one's literal subject fragments could match the other's
// email. Only one of a conflicting group may be in flight at a time.
const locks = new Map();
// Runs whose send overlapped another same-subject run (only possible after a lost hold):
// they may not claim anything, because their email cannot be told apart.
const voided = new Map();
// Two runs conflict when one's email could be taken for the other's:
//  - either one's literal text matches the other's literal text (covers short subjects
//    like "Hi" vs "This week", and empty subjects, which match everything), or
//  - either one is personalised (has tags, so its delivered subject contains unknown
//    text) and either one has under 12 characters of literal text to match on.
// Personalised subjects with plenty of fixed text, and plain subjects that don't
// overlap, still run in parallel.
const PERSONALISED_MIN_CHARS = 12;
function conflicts(a, b) {
  if (subjectMatches(a.f, b.f.join(" ")) || subjectMatches(b.f, a.f.join(" "))) return true;
  if ((a.t || b.t) && Math.min(literalChars(a.f), literalChars(b.f)) < PERSONALISED_MIN_CHARS) return true;
  return false;
}

// Claim the first matching, unclaimed test that arrived after this run started.
// Returns the test id, or null if it has not arrived yet.
async function tryClaim(run) {
  const existing = claimsByRun.get(run.rid);
  if (existing) return existing.testId;
  // A run with no marker (only a pre-marker token still in flight during a deploy) can never
  // be identified safely on the shared inbox, so we REFUSE rather than fall back to a loose
  // subject match - that fallback could hand an old session a stranger's (or a new run's)
  // test. Such a run simply gets no claim; the user clicks Refresh to run a marked one.
  if (!run.mk) return null;
  const list = await mgFetch(`/v2/preview/tests?from=${Math.max(0, run.iat - 60)}&results=50&page=1`);
  const tests = Array.isArray(list) ? list : (list.items || []);
  const candidates = tests
    .filter((t) => t && RE_TEST.test(String(t.id || "")))
    .filter((t) => Number(t.date) >= run.iat)                 // arrived after the run began
    .filter((t) => !claimsByTest.has(String(t.id)))            // not someone else's
    // The per-run marker the userscript put in the subject it sent. An email sent to Mailgun
    // by anyone else (directly, or another partner's run) does not carry THIS run's marker,
    // so it can never be claimed here - this is what closes the cross-tenant leak.
    .filter((t) => String(t.subject || "").indexOf(run.mk) >= 0)
    .sort((a, b) => Number(a.date) - Number(b.date));          // the first one sent
  if (!candidates.length) return null;
  const testId = String(candidates[0].id);
  if (claimsByTest.has(testId)) return null;
  claimsByTest.set(testId, run.rid);
  claimsByRun.set(run.rid, { testId, at: nowSec() });
  locks.delete(run.rid);                                       // delivered: free the subject
  log("INFO", voided.has(run.rid) ? "orphan_absorbed" : "test_claimed", { rid: run.rid, testId, partner: run.partner, campaignId: run.campaignId, otherMatches: candidates.length - 1 });
  return testId;
}

// Free locks that are done. A SENT lock is first "settled": if its email has arrived,
// it is claimed for its OWN run (so the owner still gets it, and nobody else can).
async function settleLocks(forF) {
  const t = nowSec();
  for (const [rid, l] of [...locks]) {
    if (forF && !conflicts(l, forF)) continue;
    if (l.state === "sent") {
      try { await tryClaim(l); } catch (e) { /* Mailgun hiccup: keep the lock */ }
      if (!locks.has(rid)) continue;
    }
    if (l.exp <= t) { locks.delete(rid); log("WARNING", "lock_expired", { rid, state: l.state, partner: l.partner }); }
  }
}
setInterval(() => { settleLocks(null).catch(() => {}); }, 60000).unref();

/* ---------------------------------------------------------------- app */

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use((req, res, next) => {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("Strict-Transport-Security", "max-age=31536000");
  res.setHeader("X-Frame-Options", "DENY");
  const origin = req.headers.origin;
  if (origin && originAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(origin && originAllowed(origin) ? 204 : 403);
  next();
});

// API guard: origin check + per-IP rate limit, JSON only, never cached.
function api(req, res, next) {
  res.setHeader("Cache-Control", "no-store");
  if (req.headers.origin && !originAllowed(req.headers.origin)) return res.status(403).json({ error: "origin_not_allowed" });
  if (limited("api", req.ip, CFG.rateLimit, 60000)) { log("WARNING", "rate_limited", { ip: req.ip, path: req.path }); return res.status(429).json({ error: "rate_limited" }); }
  next();
}


// Userscript distribution: each proxy serves proofly.user.js from ITS git branch.
//   prod    -> branch "main"     (service mailgun-inspect-proxy)
//   preprod -> branch "pre-prod" (service mailgun-inspect-proxy-preprod)
// A push to the branch is a release: the proxy fetches the file from the private repo
// with a read-only GitHub token (Cloud Run setting GITHUB_TOKEN), caches it for
// SCRIPT_CACHE_SEC seconds and serves it pointed at its own URL. If GitHub is unreachable,
// the token is missing, or the file does not look like the Proofly userscript, the proxy
// serves the last good copy, else the copy baked into the image. Server code (this file)
// still changes only with a redeploy. Accepted risk: whoever can push to main / pre-prod
// changes the script for every user (single maintainer; see docs/SECURITY.md).
const CHANNEL = /^pre-?prod$/i.test(env("PROOFLY_CHANNEL", "prod")) ? "preprod" : "prod";
const GH = {
  token: env("GITHUB_TOKEN", ""),
  repo: env("GITHUB_REPO", "adityanmol/Proofly"),
  ref: env("GITHUB_REF", CHANNEL === "preprod" ? "pre-prod" : "main"),
  path: env("GITHUB_SCRIPT_PATH", "proofly.user.js"),
  api: env("GITHUB_API", "https://api.github.com").replace(/\/+$/, ""),
  ttl: intEnv("SCRIPT_CACHE_SEC", 60),
};
const BAKED_ORIGIN = "https://mailgun-inspect-proxy-624938529985.us-central1.run.app";
function channelize(src) {
  let out = src;
  if (CFG.publicBase && CFG.publicBase !== BAKED_ORIGIN) {
    out = out.split(BAKED_ORIGIN).join(CFG.publicBase)
             .split(BAKED_ORIGIN.replace(/^https:\/\//, "")).join(CFG.publicBase.replace(/^https?:\/\//, ""));
  }
  if (CHANNEL === "preprod") {
    out = out.replace(/^(\/\/ @name\s+)Proofly\s*$/m, "$1Proofly (pre-prod)")
             .replace(/^(\/\/ @namespace\s+)InsiderOne\s*$/m, "$1InsiderOne-preprod")
             .replace('var CHANNEL = "prod";', 'var CHANNEL = "preprod";');
  }
  return out;
}
// A fetched file is served only if it is recognisably the Proofly userscript.
function looksLikeProofly(src) {
  return typeof src === "string" && src.length < 2000000 &&
    /\/\/ ==UserScript==[\s\S]*?\/\/ @name\s+Proofly\s*$[\s\S]*?\/\/ ==\/UserScript==/m.test(src) &&
    /^\/\/ @version\s+\S+/m.test(src);
}
function makeScript(raw, source) {
  const body = channelize(raw);
  return {
    body, source, sha: sha256(body),
    meta: (body.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/) || [body])[0],
    version: ((raw.match(/^\/\/ @version\s+(\S+)/m) || [])[1]) || "",
  };
}
let BAKED = null;
try { BAKED = makeScript(fs.readFileSync(path.join(__dirname, "proofly.user.js"), "utf8"), "image"); } catch (e) { BAKED = null; }
let current = null, fetchedAt = 0, lastError = "", inflight = null;
async function pullFromGit() {
  const url = `${GH.api}/repos/${GH.repo}/contents/${GH.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(GH.ref)}`;
  const r = await fetch(url, {
    headers: { Authorization: "Bearer " + GH.token, Accept: "application/vnd.github.raw+json", "User-Agent": "proofly-proxy", "X-GitHub-Api-Version": "2022-11-28" },
    redirect: "error", signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error("github_http_" + r.status);
  const raw = await r.text();
  if (!looksLikeProofly(raw)) throw new Error("not_a_proofly_userscript");
  return makeScript(raw, "github:" + GH.ref);
}
async function getScript() {
  if (!GH.token) return BAKED;
  if (current && Date.now() - fetchedAt < GH.ttl * 1000) return current;
  if (!inflight) {
    inflight = pullFromGit().then((s) => {
      if (!current || current.sha !== s.sha) log("INFO", "script_updated", { source: s.source, version: s.version, sha256: s.sha });
      current = s; lastError = "";
    }).catch((e) => {
      lastError = String(e && e.message || e).slice(0, 80);
      log("WARNING", "script_pull_failed", { ref: GH.ref, error: lastError });
    }).finally(() => { fetchedAt = Date.now(); inflight = null; });
  }
  await inflight;
  return current || BAKED;
}
app.get(["/proofly.user.js", "/proofly.meta.js"], async (req, res) => {
  const s = await getScript();
  if (!s) return res.status(404).end("not found");
  res.type("application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=" + Math.min(GH.ttl, 300));
  res.setHeader("X-Script-SHA256", s.sha);
  res.setHeader("X-Script-Source", s.source);
  res.send(req.path.endsWith(".meta.js") ? s.meta : s.body);
});

// Cloud Run reserves URL paths ending in "z" (its front end answers /healthz itself), so
// the reachable health check is /health; /healthz is kept for local runs.
app.get(["/health", "/healthz"], async (req, res) => {
  const s = await getScript();
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true, channel: CHANNEL, branch: GH.token ? GH.ref : null, scriptSource: s ? s.source : null,
    scriptVersion: s ? s.version : null, scriptSha256: s ? s.sha.slice(0, 12) : "", gitError: lastError || undefined,
    directPreview: true, clients: { default: CLIENT_SETS.default.length, more: CLIENT_SETS.more.length } });
});

// 1) Register a run. Called by the userscript from inside InsiderOne BEFORE it sends.
app.post("/api/runs", api, express.json({ limit: "4kb", strict: true }), async (req, res) => {
  const b = req.body || {};
  const partner = String(b.partner || "").toLowerCase();
  const campaignId = String(b.campaignId || "");
  const variation = b.variation == null || b.variation === "" ? "" : String(b.variation);
  const subject = typeof b.subject === "string" ? b.subject.slice(0, 500) : "";
  if (!RE_PARTNER.test(partner) || !RE_DIGITS.test(campaignId) || (variation && !RE_DIGITS.test(variation))) {
    return res.status(400).json({ error: "bad_request" });
  }
  if (CFG.partners.length && !CFG.partners.includes(partner)) {
    log("WARNING", "partner_not_allowed", { ip: req.ip, partner });
    return res.status(403).json({ error: "partner_not_allowed" });
  }
  // Browser id: a random value the userscript keeps in Tampermonkey storage (not readable
  // by web pages). Only its hash is kept. It lets the proxy tell "your own earlier run"
  // from "someone else's", so people never wait behind themselves.
  const cid = typeof b.clientId === "string" && /^[a-f0-9]{32}$/.test(b.clientId) ? sha256("cid:" + b.clientId) : "";
  const frags = fragments(subject);
  const me = { f: frags, t: hasTags(subject) };
  await settleLocks(me);
  let held = [...locks.values()].filter((l) => conflicts(l, me));
  if (cid && held.length) {
    const own = held.filter((l) => l.cid === cid);
    const others = held.filter((l) => l.cid !== cid);
    // Your own run that never sent (panel closed, page reloaded): you are starting over.
    for (const l of own.filter((x) => x.state === "open")) { locks.delete(l.rid); voided.set(l.rid, nowSec()); log("INFO", "run_replaced", { rid: l.rid }); }
    const ownSent = own.filter((x) => x.state === "sent" && !voided.has(x.rid));
    if (!others.length && ownSent.length) {
      // Your own earlier email is still on its way: pick that run up again instead of
      // queueing behind it. Its proofs load as soon as it lands.
      const l = ownSent.sort((a, z) => z.iat - a.iat)[0];
      const runToken = mint("run", { rid: l.rid, partner: l.partner, campaignId: l.campaignId, variation: l.variation || "", f: l.f, t: l.t, mk: l.mk, c: l.cid, iat: l.iat, exp: l.runExp });
      log("INFO", "run_resumed", { rid: l.rid, ip: req.ip, partner, campaignId });
      return res.status(409).json({ error: "busy", yours: true, runId: l.rid, runToken, sameCampaign: l.partner === partner && l.campaignId === campaignId });
    }
    held = others;
  }
  if (held.length) {
    const since = Math.min(...held.map((l) => l.iat));
    const wait = Math.max(5, Math.min(...held.map((l) => l.exp)) - nowSec());
    res.setHeader("Retry-After", String(Math.min(wait, 15)));
    log("INFO", "run_busy", { ip: req.ip, partner, campaignId, heldBy: held.map((l) => l.rid) });
    return res.status(409).json({ error: "busy", yours: false, busySinceSec: nowSec() - since, state: held.some((l) => l.state === "sent") ? "sent" : "open", wide: me.f.length === 0 || (me.t && literalChars(me.f) < PERSONALISED_MIN_CHARS) });
  }
  if (limited("runs", req.ip, CFG.runsPerHour, 3600000)) { log("WARNING", "run_rate_limited", { ip: req.ip }); return res.status(429).json({ error: "rate_limited" }); }
  const rid = b64u(crypto.randomBytes(18));
  const iat = nowSec(), exp = iat + CFG.runTtl;
  const mk = newMarkerCore();
  locks.set(rid, { rid, iat, f: frags, t: me.t, mk, partner, campaignId, variation, cid, runExp: exp, state: "open", exp: iat + CFG.lockOpen });
  const runToken = mint("run", { rid, partner, campaignId, variation, f: frags, t: me.t, mk, c: cid, iat, exp });
  log("INFO", "run_created", { rid, ip: req.ip, partner, campaignId, variation, subjectHash: sha256(subject).slice(0, 16) });
  res.json({ runId: rid, runToken, inbox: CFG.inbox, marker: "| " + mk, expiresAt: exp });
});

/* -------------------------------------------- direct preview (v1.8.0) */

// The userscript renders the email in InsiderOne ("Previewing As") and sends the HTML
// here; the proxy creates the Mailgun test itself (POST /v2/preview/tests) and gets the
// test id back at once. No test email, no subject tag, no shared inbox, nothing to claim.
// Mailgun renders ONLY the clients listed in clients.json, so credits stay predictable:
//   default - every preview;   more - only when a user asks for "All clients".
function loadClients() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, "clients.json"), "utf8"));
    const ok = (arr) => (Array.isArray(arr) ? arr : []).filter((c) => c && RE_CLIENT.test(String(c.id || "")));
    const def = ok(j.default), more = ok(j.more);
    // Picker catalogue: one entry per client (light + dark share a key), in file order.
    const byKey = new Map();
    def.map((c) => [c, true]).concat(more.map((c) => [c, false])).forEach(([c, rec]) => {
      const key = String(c.key || c.id);
      if (!byKey.has(key)) byKey.set(key, { key, label: String(c.label || c.name || c.id).slice(0, 80), group: String(c.group || "Other").slice(0, 40), recommended: rec, ids: [] });
      byKey.get(key).ids.push(String(c.id));
    });
    return { default: def.map((c) => String(c.id)), more: more.map((c) => String(c.id)), catalog: [...byKey.values()] };
  } catch (e) { return { default: [], more: [], catalog: [] }; }
}
const CLIENT_SETS = loadClients();
const ALLOWED_CLIENTS_SET = new Set(CLIENT_SETS.default.concat(CLIENT_SETS.more));
const MAX_ADDS_PER_PREVIEW = 10;
// testId -> { rid, partner, root, rendered:Set (preview-wide, shared by its tests), adds }
const directTests = new Map();
// Only clients from clients.json, light and dark always together, never more than the list.
function pickClients(arr) {
  if (!Array.isArray(arr)) return null;
  const want = new Set(arr.map(String).filter((c) => ALLOWED_CLIENTS_SET.has(c)));
  for (const e of CLIENT_SETS.catalog) if (e.ids.some((i) => want.has(i))) e.ids.forEach((i) => want.add(i));
  return CLIENT_SETS.default.concat(CLIENT_SETS.more).filter((c) => want.has(c));
}
function directInput(b) {
  const subject = typeof b.subject === "string" ? b.subject.replace(/[\r\n]+/g, " ").trim().slice(0, 998) : "";
  const html = typeof b.html === "string" ? b.html : "";
  if (!html || Buffer.byteLength(html, "utf8") > CFG.maxHtmlBytes || !/<\s*(html|body|table|div|p|td)\b/i.test(html)) return null;
  return { subject: subject || "(no subject)", html };
}
async function createMailgunTest(subject, html, clients) {
  const r = await fetch(CFG.base + "/v2/preview/tests", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(60000),
    headers: { Authorization: mgAuth, Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ subject, html, clients }),
  });
  if (!r.ok) { const e = new Error("mailgun " + r.status); e.status = r.status; throw e; }
  const d = await r.json();
  const id = String(d && d.id || "");
  if (!RE_TEST.test(id)) throw new Error("mailgun returned no test id");
  return id;
}
function creditGate(req, res) {
  if (limited("runs", req.ip, CFG.runsPerHour, 3600000)) { log("WARNING", "run_rate_limited", { ip: req.ip }); res.status(429).json({ error: "rate_limited" }); return false; }
  if (limited("tests", "all", CFG.testsPerDay, 86400000)) { log("ERROR", "daily_test_cap", { cap: CFG.testsPerDay }); res.status(429).json({ error: "daily_cap", message: "Proofly has reached today's preview limit. Try again tomorrow, or ask the Proofly owner to raise it." }); return false; }
  return true;
}

// Create a preview from rendered HTML. Returns a test token like a claimed run would.
app.post("/api/previews", api, express.json({ limit: "3mb", strict: true }), async (req, res) => {
  const b = req.body || {};
  const partner = String(b.partner || "").toLowerCase();
  const campaignId = String(b.campaignId || "");
  const variation = b.variation == null || b.variation === "" ? "" : String(b.variation);
  if (!RE_PARTNER.test(partner) || !RE_DIGITS.test(campaignId) || (variation && !RE_DIGITS.test(variation))) return res.status(400).json({ error: "bad_request" });
  if (CFG.partners.length && !CFG.partners.includes(partner)) { log("WARNING", "partner_not_allowed", { ip: req.ip, partner }); return res.status(403).json({ error: "partner_not_allowed" }); }
  const input = directInput(b);
  if (!input) return res.status(400).json({ error: "bad_html", message: "The email's HTML is missing, too large, or not HTML." });
  if (!CLIENT_SETS.default.length) return res.status(503).json({ error: "no_clients", message: "The proxy has no email client list (clients.json)." });
  if (!creditGate(req, res)) return;
  const clients = b.clients == null ? CLIENT_SETS.default : pickClients(b.clients);
  if (!clients || !clients.length) return res.status(400).json({ error: "no_clients_selected", message: "Choose at least one email client." });
  const rid = b64u(crypto.randomBytes(18));
  try {
    const testId = await createMailgunTest(input.subject, input.html, clients);
    claimsByTest.set(testId, rid); claimsByRun.set(rid, { testId, at: nowSec() });
    directTests.set(testId, { rid, partner, root: testId, rendered: new Set(clients), adds: 0, moreTestId: "" });
    if (directTests.size > 5000) directTests.delete(directTests.keys().next().value);
    log("INFO", "preview_created", { rid, testId, ip: req.ip, partner, campaignId, variation, clients: clients.length, custom: b.clients != null, bytes: Buffer.byteLength(input.html, "utf8"), subjectHash: sha256(input.subject).slice(0, 16), profile: b.profile === "customer" ? "customer" : "test" });
    res.json({ testId, testToken: mint("test", { rid, tid: testId, partner, exp: nowSec() + CFG.testTtl }), clients: clients.length, rendered: clients, moreClients: CLIENT_SETS.more.length });
  } catch (e) {
    if (e.status === 401 || e.status === 403) { log("ERROR", "preview_create_forbidden", { status: e.status }); return res.status(502).json({ error: "create_not_allowed", message: "The Mailgun key isn't allowed to create previews." }); }
    upstreamError(res, e, { op: "create_preview", partner, campaignId });
  }
});

// Add clients to a preview: renders ONLY clients this preview doesn't have yet, for the SAME
// email, as one more Mailgun test. Clients already rendered are never charged twice.
async function addClients(req, res, wanted) {
  const tok = testAuth(req, res); if (!tok) return;
  const meta = directTests.get(req.params.id);
  if (!meta || meta.rid !== tok.rid) return res.status(400).json({ error: "not_direct", message: "Adding clients only works for direct previews." });
  const root = directTests.get(meta.root) || meta;
  const pick = pickClients(wanted) || [];
  const missing = pick.filter((c) => !root.rendered.has(c));
  if (!missing.length) return res.json({ testId: null, clients: 0, rendered: [...root.rendered], message: "Those clients are already rendered for this email." });
  if (root.adds >= MAX_ADDS_PER_PREVIEW) return res.status(429).json({ error: "too_many_adds", message: "This preview has been extended too many times. Click Refresh to start a new one." });
  const input = directInput(req.body || {});
  if (!input) return res.status(400).json({ error: "bad_html", message: "The email's HTML is missing, too large, or not HTML." });
  if (!creditGate(req, res)) return;
  try {
    const testId = await createMailgunTest(input.subject, input.html, missing);
    claimsByTest.set(testId, tok.rid); claimsByRun.set(tok.rid + ":" + testId, { testId, at: nowSec() });
    missing.forEach((c) => root.rendered.add(c)); root.adds++;
    directTests.set(testId, { rid: tok.rid, partner: tok.partner, root: meta.root, rendered: root.rendered, adds: 0 });
    log("INFO", "preview_clients_added", { rid: tok.rid, testId, root: meta.root, ip: req.ip, partner: tok.partner, clients: missing.length });
    res.json({ testId, testToken: mint("test", { rid: tok.rid, tid: testId, partner: tok.partner, exp: nowSec() + CFG.testTtl }), clients: missing.length, rendered: [...root.rendered] });
  } catch (e) { upstreamError(res, e, { op: "add_clients", root: meta.root }); }
}
app.post("/api/tests/:id/add", api, express.json({ limit: "3mb", strict: true }), (req, res) => addClients(req, res, (req.body || {}).clients));
// v1.8.0 scripts: "All clients" = add every client of the 'more' group.
app.post("/api/tests/:id/more", api, express.json({ limit: "3mb", strict: true }), (req, res) => addClients(req, res, CLIENT_SETS.more));

// The client list for Proofly's picker (names only; public, nothing secret).
app.get("/api/clients", api, (req, res) => {
  res.setHeader("Cache-Control", "public, max-age=300");
  res.json({ clients: CLIENT_SETS.catalog });
});

// 2) Claim this run's test. Returns {pending:true} until it arrives.
app.get("/api/runs/:rid/test", api, async (req, res) => {
  const run = verify("run", bearer(req));
  if (!run || run.rid !== req.params.rid) return res.status(401).json({ error: "unauthorized" });
  const issue = (testId) => ({ testId, testToken: mint("test", { rid: run.rid, tid: testId, partner: run.partner, exp: nowSec() + CFG.testTtl }) });
  if (voided.has(run.rid)) return res.status(409).json({ error: "overlap", message: "Someone else sent an email with the same subject at the same time, so Proofly can't tell the two apart. Click Refresh to run your test again." });
  try {
    const testId = await tryClaim(run);
    res.json(testId ? issue(testId) : { pending: true });
  } catch (e) { upstreamError(res, e, { rid: run.rid }); }
});

// The human clicked Send: hold the subject until the email arrives (or LOCK_SENT_SEC).
app.post("/api/runs/:rid/sent", api, (req, res) => {
  const run = verify("run", bearer(req));
  if (!run || run.rid !== req.params.rid) return res.status(401).json({ error: "unauthorized" });
  let l = locks.get(run.rid);
  if (!l && !claimsByRun.has(run.rid)) {
    // The hold lapsed (e.g. laptop slept) and this email is already on its way.
    l = { rid: run.rid, iat: run.iat, f: run.f, t: !!run.t, mk: run.mk, partner: run.partner, campaignId: run.campaignId, variation: run.variation || "", cid: run.c || "", runExp: run.exp, state: "open", exp: 0 };
    // Runs from the same browser are the same person; they never stop each other.
    const holders = [...locks.values()].filter((x) => conflicts(x, l) && !(l.cid && x.cid === l.cid));
    locks.set(run.rid, l);
    if (holders.length) {
      // Someone else took a conflicting subject meanwhile, so the emails can't be told
      // apart. Stop EVERY involved run (none may claim), and keep this run's lock as a
      // "sent" absorber: it swallows this email when it lands, so no later run can take it.
      const t = nowSec();
      voided.set(run.rid, t);
      for (const h of holders) { voided.set(h.rid, t); if (h.state === "open") locks.delete(h.rid); }
      l.state = "sent"; l.exp = t + CFG.lockSent;
      log("WARNING", "run_overlap", { rid: run.rid, partner: run.partner, stopped: holders.map((h) => h.rid) });
      return res.status(409).json({ error: "overlap", message: "Someone else started a test with the same subject while yours was paused. Click Refresh to run yours again." });
    }
  }
  if (l && l.state === "open") { l.state = "sent"; l.exp = nowSec() + CFG.lockSent; log("INFO", "run_sent", { rid: run.rid, partner: run.partner }); }
  res.json({ ok: true });
});

// Heartbeat from the open panel while it waits for the human send. Without it, the hold
// on the subject lapses after LOCK_OPEN_SEC (closed tab, crashed browser).
app.post("/api/runs/:rid/hold", api, (req, res) => {
  const run = verify("run", bearer(req));
  if (!run || run.rid !== req.params.rid) return res.status(401).json({ error: "unauthorized" });
  let l = locks.get(run.rid);
  if (!l && !claimsByRun.has(run.rid) && !voided.has(run.rid)) {
    // The hold lapsed (tab or laptop asleep). Take it back if nobody conflicting holds it.
    const me = { rid: run.rid, iat: run.iat, f: run.f, t: !!run.t, mk: run.mk, partner: run.partner, campaignId: run.campaignId, variation: run.variation || "", cid: run.c || "", runExp: run.exp, state: "open", exp: 0 };
    if (![...locks.values()].some((x) => conflicts(x, me) && !(me.cid && x.cid === me.cid))) { locks.set(run.rid, me); l = me; log("INFO", "hold_reacquired", { rid: run.rid }); }
  }
  if (l && l.state === "open") l.exp = nowSec() + CFG.lockOpen;
  res.json(l ? { ok: true } : { ok: false, lost: true, message: "Someone else started a test with the same subject while this tab was asleep. Close InsiderOne's dialog WITHOUT sending, then click Refresh." });
});

// The user closed the panel or gave up BEFORE sending: free the subject at once.
// A run that was already sent keeps its lock until its email is claimed or it expires.
app.post("/api/runs/:rid/cancel", api, express.json({ limit: "1kb" }), (req, res) => {
  const run = verify("run", bearer(req));
  if (!run || run.rid !== req.params.rid) return res.status(401).json({ error: "unauthorized" });
  const l = locks.get(run.rid);
  // notSent: the owner is starting over (Refresh), so a "sent" that never happened is released.
  if (l && (l.state === "open" || (req.body && req.body.notSent === true))) { locks.delete(run.rid); voided.set(run.rid, nowSec()); log("INFO", "run_cancelled", { rid: run.rid, partner: run.partner, state: l.state }); }
  res.json({ ok: true });
});

function testAuth(req, res) {
  const tid = req.params.id;
  const tok = verify("test", bearer(req));
  if (!RE_TEST.test(tid) || !tok || tok.tid !== tid || claimsByTest.get(tid) !== tok.rid) {
    res.status(401).json({ error: "unauthorized" });
    return null;
  }
  return tok;
}

// Short cache of per-client results so /img and /clients do not hammer Mailgun.
const resultCache = new Map();
async function clientResult(testId, clientId) {
  const c = resultCache.get(testId);
  const fresh = c && Date.now() - c.t < 120000 ? c : null;
  if (fresh && fresh.byClient[clientId]) return fresh.byClient[clientId];
  const data = await mgFetch(`/v2/preview/tests/${encodeURIComponent(testId)}/results/${encodeURIComponent(clientId)}`);
  const result = data && typeof data === "object" ? (data[clientId] || null) : null;
  const store = fresh || { t: Date.now(), byClient: {} };
  store.byClient[clientId] = result; store.t = Date.now();
  resultCache.set(testId, store);
  if (resultCache.size > 500) resultCache.delete(resultCache.keys().next().value);
  return result;
}

// 3) Progress of the claimed test.
app.get("/api/tests/:id", api, async (req, res) => {
  const tok = testAuth(req, res); if (!tok) return;
  try {
    const d = await mgFetch(`/v2/preview/tests/${encodeURIComponent(req.params.id)}`);
    const completed = d.completed || [], processing = d.processing || [], bounced = d.bounced || [];
    res.json({ subject: String(d.subject || "").slice(0, 500), completed: completed.length, processing: processing.length, bounced: bounced.length, done: processing.length === 0 && completed.length > 0,
      processingIds: processing.map(String).filter((c) => RE_CLIENT.test(c)).slice(0, 300) });
  } catch (e) { upstreamError(res, e, { testId: req.params.id }); }
});

// Public preview link (Mailgun's own share page). Created on demand, only by the holder
// of this test's token, and logged. Anyone with the link can view the proofs.
// Live format (checked 2026-11-12): https://public.mailgun.com/email-preview/<uuid>, ~90 days.
// The docs show share.mailgun.com/email-previews/<uuid>; accept both.
const RE_SHARE = /^(?:https:\/\/)?(?:public\.mailgun\.com\/email-preview|share\.mailgun\.com\/email-previews)\/[A-Za-z0-9-]{8,80}$/;
function shareOut(rec) {
  if (!rec || rec.enabled === false || typeof rec.url !== "string" || !RE_SHARE.test(rec.url)) return null;
  const exp = Date.parse(rec.expires_at || "");
  if (Number.isFinite(exp) && exp > Date.UTC(2000, 0, 1) && exp < Date.now()) return null;   // expired
  return { url: rec.url.startsWith("https://") ? rec.url : "https://" + rec.url,
           expiresAt: Number.isFinite(exp) && exp > Date.UTC(2000, 0, 1) ? new Date(exp).toISOString() : null };
}
// Mailgun's public page loads the proofs from GET /v1/preview/sharing/public/<uuid> (no
// auth). A share can be created for a test that this page then can't load ("error getting
// test results", 404), so check that call before handing a link out. Results are cached
// for 10 minutes per link.
const shareChecks = new Map();
async function publicShareLoads(url) {
  const uuid = url.split("/").pop();
  const c = shareChecks.get(uuid);
  if (c && Date.now() - c.t < 600000) return c.ok;
  let ok = false;
  try {
    const r = await fetch(`${CFG.base}/v1/preview/sharing/public/${encodeURIComponent(uuid)}`, { headers: { Accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(10000) });
    if (r.ok) { const d = await r.json().catch(() => null); ok = !!(d && Array.isArray(d.results)); }
  } catch (e) { ok = false; }
  shareChecks.set(uuid, { ok, t: Date.now() });
  if (shareChecks.size > 1000) shareChecks.delete(shareChecks.keys().next().value);
  return ok;
}

app.post("/api/tests/:id/share", api, async (req, res) => {
  const tok = testAuth(req, res); if (!tok) return;
  const testId = req.params.id;
  if (limited("share", testId, 10, 3600000)) return res.status(429).json({ error: "rate_limited" });
  const get = async () => { try { return await mgFetch(`/v1/preview/sharing/${encodeURIComponent(testId)}`); } catch (e) { if (e.status === 404 || e.status === 400) return null; throw e; } };   // no share yet = 400 "error getting sharing record"
  try {
    let out = shareOut(await get());
    let created = false;
    if (!out) { await mgSend("POST", "/v1/preview/sharing", { test_id: testId }); created = true; out = shareOut(await get()); }
    if (!out) { log("ERROR", "share_unavailable", { rid: tok.rid, testId }); return res.status(502).json({ error: "share_unavailable", message: "Mailgun didn't return a usable public link for this test." }); }
    if (!(await publicShareLoads(out.url))) {
      log("ERROR", "share_broken", { rid: tok.rid, testId, created });
      return res.status(502).json({ error: "share_broken", message: "Mailgun created the link, but its public page can't load this test's proofs yet. Try again in a minute; if it keeps failing, Mailgun's sharing isn't working for this account." });
    }
    log("INFO", created ? "share_created" : "share_reused", { rid: tok.rid, testId, partner: tok.partner, ip: req.ip, expiresAt: out.expiresAt });
    res.json(out);
  } catch (e) {
    if (e.status === 401 || e.status === 403) {
      log("ERROR", "share_not_allowed", { rid: tok.rid, testId, status: e.status });
      return res.status(502).json({ error: "share_not_allowed", message: "The Mailgun key isn't allowed to create public links. It needs Inspect write access." });
    }
    upstreamError(res, e, { testId, op: "share" });
  }
});

// Refresh (re-render) chosen proofs. Mailgun: PUT /v1/preview/tests/{id}/results/reprocess
// with JSON {"clients":[...]} (checked live 2026-11-12) answers per client with success and
// remaining_reprocesses (about 20 per test). Only the test's own token may ask, only for
// clients that belong to that test, at most 10 per call and 30 calls per test per hour.
app.post("/api/tests/:id/reprocess", api, express.json({ limit: "4kb", strict: true }), async (req, res) => {
  const tok = testAuth(req, res); if (!tok) return;
  const testId = req.params.id;
  const want = Array.isArray(req.body && req.body.clients) ? req.body.clients.map(String) : [];
  if (!want.length || want.length > 10 || !want.every((c) => RE_CLIENT.test(c))) return res.status(400).json({ error: "bad_request" });
  if (limited("reprocess", testId, 30, 3600000)) return res.status(429).json({ error: "rate_limited", message: "Too many refreshes for this test. Try again later." });
  try {
    const t = await mgFetch(`/v2/preview/tests/${encodeURIComponent(testId)}`);
    const known = new Set([].concat(t.completed || [], t.processing || [], t.bounced || []).map(String));
    const clients = [...new Set(want)].filter((c) => known.has(c));
    if (!clients.length) return res.status(400).json({ error: "bad_request", message: "Those clients aren't part of this test." });
    const r = await mgSend("PUT", `/v1/preview/tests/${encodeURIComponent(testId)}/results/reprocess`, { clients });
    const out = {}; let remaining = null;
    for (const c of clients) {
      const x = r && r[c] ? r[c] : null;
      const rem = x && Number.isFinite(Number(x.remaining_reprocesses)) ? Number(x.remaining_reprocesses) : null;
      out[c] = { ok: !!(x && x.success), remaining: rem, sentAt: x && x.screenshot && Number(x.screenshot.sent) || null };
      if (rem != null) remaining = remaining == null ? rem : Math.min(remaining, rem);
    }
    resultCache.delete(testId);   // next /clients call fetches fresh screenshot URLs
    log("INFO", "reprocess", { rid: tok.rid, testId, partner: tok.partner, clients: clients.length, ok: Object.values(out).filter((v) => v.ok).length, remaining });
    res.json({ results: out, remaining });
  } catch (e) {
    if (e.status === 401 || e.status === 403) return res.status(502).json({ error: "reprocess_not_allowed", message: "The Mailgun key isn't allowed to refresh proofs." });
    if (e.status === 400 || e.status === 429) { log("WARNING", "reprocess_refused", { rid: tok.rid, testId, status: e.status }); return res.status(409).json({ error: "reprocess_refused", message: "Mailgun refused the refresh (the limit for this test may be used up)." }); }
    upstreamError(res, e, { testId, op: "reprocess" });
  }
});

function isShownClient(name, id, os) {
  if (!CFG.clients.length || CFG.clients.includes("*")) return true;
  const hay = (name + " " + id + " " + os).toLowerCase();
  return CFG.clients.some((m) => hay.includes(m));
}
function signImg(testId, clientId, kind) {
  const exp = nowSec() + CFG.imgTtl;
  const sig = b64u(hmac("img", JSON.stringify([testId, clientId, kind, exp])));
  const q = new URLSearchParams({ test: testId, client: clientId, kind, exp: String(exp), sig });
  return `${CFG.publicBase}/img?${q.toString()}`;
}

// 4) Completed clients of the claimed test, with short-lived signed screenshot URLs.
app.get("/api/tests/:id/clients", api, async (req, res) => {
  const tok = testAuth(req, res); if (!tok) return;
  const testId = req.params.id;
  try {
    const test = await mgFetch(`/v2/preview/tests/${encodeURIComponent(testId)}`);
    const ids = (test.completed || []).map(String).filter((c) => RE_CLIENT.test(c));
    const out = [];
    for (let i = 0; i < ids.length; i += 8) {
      const slice = ids.slice(i, i + 8);
      const results = await Promise.all(slice.map((cid) => clientResult(testId, cid).catch(() => null)));
      results.forEach((r, j) => {
        if (!r) return;
        const clientId = slice[j];
        const os = String(r.os || "").slice(0, 120);
        const name = String(r.client || r.display_name || r.displayname || "Client").slice(0, 120);
        if (!isShownClient(name, clientId, os)) return;
        out.push({
          id: clientId, name, display: String(r.display_name || r.displayname || r.client || "Client").slice(0, 120),
          os, category: String(r.category || "").slice(0, 40),
          dark: /dark/i.test(os) || /(^|[-_])dm([-_]|$)/i.test(clientId),
          full: signImg(testId, clientId, "full"),
          thumb: signImg(testId, clientId, "thumb"),
        });
      });
    }
    log("INFO", "test_read", { rid: tok.rid, testId, partner: tok.partner, clients: out.length, ip: req.ip });
    res.json({ testId, total: out.length, clients: out });
  } catch (e) { upstreamError(res, e, { testId }); }
});

function imageUrlFor(result, kind) {
  if (!result) return null;
  const shots = result.screenshots || {};
  const full = shots.default || result.full_thumbnail || result.fullthumbnail;
  const thumb = result.thumbnail || result.full_thumbnail || result.fullthumbnail;
  const u = kind === "thumb" ? (thumb || full) : (full || thumb);
  return typeof u === "string" ? u : null;
}
function imgHostAllowed(u) {
  let url; try { url = new URL(u); } catch (e) { return false; }
  if (url.protocol !== "https:" || url.username || url.password || (url.port && url.port !== "443")) return false;
  const h = url.hostname.toLowerCase();
  return CFG.imgHosts.some((p) => (p.startsWith(".") ? h.endsWith(p) : h === p));
}
const MAX_IMG_BYTES = 20 * 1024 * 1024;

// 5) Signed screenshot stream. The URL is resolved from Mailgun's own response, only
//    allowlisted https hosts are fetched (each redirect re-checked), with a byte cap.
app.get("/img", async (req, res) => {
  res.setHeader("Cache-Control", "private, max-age=" + CFG.imgTtl);
  if (limited("img", req.ip, CFG.rateLimit * 4, 60000)) return res.status(429).end();
  const { test, client, kind, exp, sig } = req.query;
  if (typeof test !== "string" || typeof client !== "string" || typeof exp !== "string" || typeof sig !== "string" ||
      !RE_TEST.test(test) || !RE_CLIENT.test(client) || (kind !== "full" && kind !== "thumb") || !RE_DIGITS.test(exp)) {
    return res.status(400).end("bad request");
  }
  if (nowSec() > Number(exp)) return res.status(410).end("expired");
  if (!safeEqual(sig, b64u(hmac("img", JSON.stringify([test, client, kind, Number(exp)]))))) return res.status(403).end("bad signature");
  try {
    let target = imageUrlFor(await clientResult(test, client), kind);
    if (!target) return res.status(404).end("no image");
    let upstream = null;
    for (let hop = 0; hop < 4; hop++) {
      if (!imgHostAllowed(target)) { log("WARNING", "img_host_blocked", { host: (() => { try { return new URL(target).hostname; } catch (e) { return "invalid"; } })(), testId: test }); return res.status(502).end("blocked"); }
      upstream = await fetch(target, {
        redirect: "manual",
        signal: AbortSignal.timeout(20000),
        headers: {
          // The screenshot CDN rejects bare server fetches; present as a browser coming from Mailgun.
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
          "Referer": "https://app.mailgun.com/",
          "Accept": "image/avif,image/webp,image/png,image/*;q=0.8",
        },
      });
      if (upstream.status >= 300 && upstream.status < 400 && upstream.headers.get("location")) {
        target = new URL(upstream.headers.get("location"), target).toString();
        continue;
      }
      break;
    }
    if (!upstream || !upstream.ok) return res.status(502).end("upstream");
    const ct = (upstream.headers.get("content-type") || "").toLowerCase();
    if (!/^image\/(png|jpeg|jpg|webp|gif|avif)\b/.test(ct)) return res.status(502).end("not an image");
    const len = Number(upstream.headers.get("content-length") || 0);
    if (len > MAX_IMG_BYTES) return res.status(502).end("too large");
    const chunks = []; let total = 0;
    for await (const chunk of upstream.body) {
      total += chunk.length;
      if (total > MAX_IMG_BYTES) return res.status(502).end("too large");
      chunks.push(chunk);
    }
    res.setHeader("Content-Type", ct.split(";")[0]);
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.end(Buffer.concat(chunks));
  } catch (e) { log("ERROR", "img_error", { msg: String(e && e.message || e), testId: test }); if (!res.headersSent) res.status(502).end("error"); }
});

app.use((req, res) => res.status(404).json({ error: "not_found" }));
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => { log("ERROR", "unhandled", { msg: String(err && err.message || err) }); res.status(err.status === 413 || err.type === "entity.parse.failed" ? 400 : 500).json({ error: "bad_request" }); });

if (require.main === module) {
  const PORT = intEnv("PORT", 8080);
  app.listen(PORT, () => log("INFO", "listening", { port: PORT, channel: CHANNEL, mailgunBase: CFG.base, branch: GH.token ? GH.ref : null, imageScriptSha256: BAKED ? BAKED.sha : "" }));
}
module.exports = { app, _internals: { fragments, hasTags, subjectMatches, literalChars, verify, mint, imgHostAllowed, conflicts, locks } };
