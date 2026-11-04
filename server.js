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
 * Claims are kept in memory, so deploy with --max-instances 1 (setup.sh does this).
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
 *   TEST_TTL_SEC         (optional) test-read token lifetime, default 3600
 *   IMG_URL_TTL_SEC      (optional) signed image URL lifetime, default 300
 *   RATE_LIMIT_PER_MIN   (optional) API requests per IP per minute, default 120
 *   RUNS_PER_HOUR        (optional) runs per IP per hour, default 30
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
  testTtl: intEnv("TEST_TTL_SEC", 3600),
  imgTtl: intEnv("IMG_URL_TTL_SEC", 300),
  rateLimit: intEnv("RATE_LIMIT_PER_MIN", 120),
  runsPerHour: intEnv("RUNS_PER_HOUR", 30),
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
function upstreamError(res, e, ctx) {
  log("ERROR", "upstream_error", Object.assign({ msg: String(e && e.message || e) }, ctx || {}));
  res.status(502).json({ error: "upstream_error" }); // never echo upstream details
}

/* ------------------------------------------------------- subject matching */

// The subject the userscript reads from InsiderOne may contain Liquid/merge tags, and
// the delivered subject may gain a prefix or have emoji rewritten. So match the run's
// LITERAL text fragments, normalised, in order. A subject with too little literal text
// cannot be matched safely and is rejected at run creation.
const TAG_RE = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}|\[\[[\s\S]*?\]\]|\{[A-Za-z0-9_.-]+\}/g;
function norm(s) { return String(s || "").normalize("NFKD").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim(); }
function fragments(template) {
  return String(template || "").split(TAG_RE).map(norm).filter((f) => f.replace(/ /g, "").length >= 3);
}
function literalChars(frags) { return frags.reduce((n, f) => n + f.replace(/ /g, "").length, 0); }
function subjectMatches(frags, actual) {
  const a = norm(actual); let from = 0;
  for (const f of frags) { const i = a.indexOf(f, from); if (i < 0) return false; from = i + f.length; }
  return frags.length > 0;
}

/* ------------------------------------------------------------- run state */

// testId -> runId, runId -> {testId}. One test can be claimed by exactly one run.
const claimsByTest = new Map();
const claimsByRun = new Map();
function pruneClaims() {
  const cutoff = nowSec() - Math.max(CFG.runTtl, CFG.testTtl) - 600;
  for (const [rid, c] of claimsByRun) if (c.at < cutoff) { claimsByRun.delete(rid); claimsByTest.delete(c.testId); }
}
setInterval(pruneClaims, 600000).unref();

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

app.get("/healthz", (req, res) => res.json({ ok: true }));

// The userscript is served ONLY from the reviewed copy baked into this image. There is
// no live pull from GitHub: a release requires a reviewed merge AND a redeploy.
let SCRIPT = null;
try { SCRIPT = fs.readFileSync(path.join(__dirname, "proofly.user.js"), "utf8"); } catch (e) { SCRIPT = null; }
const SCRIPT_META = SCRIPT ? ((SCRIPT.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/) || [SCRIPT])[0]) : null;
const SCRIPT_SHA = SCRIPT ? sha256(SCRIPT) : "";
app.get(["/proofly.user.js", "/proofly.meta.js"], (req, res) => {
  if (!SCRIPT) return res.status(404).end("not found");
  res.type("application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.setHeader("X-Script-SHA256", SCRIPT_SHA);
  res.send(req.path.endsWith(".meta.js") ? SCRIPT_META : SCRIPT);
});

// 1) Register a run. Called by the userscript from inside InsiderOne BEFORE it sends.
app.post("/api/runs", api, express.json({ limit: "4kb", strict: true }), (req, res) => {
  if (limited("runs", req.ip, CFG.runsPerHour, 3600000)) { log("WARNING", "run_rate_limited", { ip: req.ip }); return res.status(429).json({ error: "rate_limited" }); }
  const b = req.body || {};
  const partner = String(b.partner || "").toLowerCase();
  const campaignId = String(b.campaignId || "");
  const variation = b.variation == null || b.variation === "" ? "" : String(b.variation);
  const subject = typeof b.subject === "string" ? b.subject.slice(0, 500) : "";
  const userId = b.userId == null || b.userId === "" ? "" : String(b.userId);
  if (!RE_PARTNER.test(partner) || !RE_DIGITS.test(campaignId) || (variation && !RE_DIGITS.test(variation)) || (userId && !RE_DIGITS.test(userId))) {
    return res.status(400).json({ error: "bad_request" });
  }
  if (CFG.partners.length && !CFG.partners.includes(partner)) {
    log("WARNING", "partner_not_allowed", { ip: req.ip, partner });
    return res.status(403).json({ error: "partner_not_allowed" });
  }
  const frags = fragments(subject);
  if (literalChars(frags) < 6) return res.status(422).json({ error: "subject_not_matchable", message: "The subject needs at least a few words of fixed text so Proofly can find your test safely." });
  const rid = b64u(crypto.randomBytes(18));
  const iat = nowSec(), exp = iat + CFG.runTtl;
  const runToken = mint("run", { rid, partner, campaignId, variation, f: frags, iat, exp });
  log("INFO", "run_created", { rid, ip: req.ip, partner, campaignId, variation, insiderUserId: userId || null, subjectHash: sha256(subject).slice(0, 16) });
  res.json({ runId: rid, runToken, inbox: CFG.inbox, expiresAt: exp });
});

// 2) Claim this run's test. Returns {pending:true} until it arrives.
app.get("/api/runs/:rid/test", api, async (req, res) => {
  const run = verify("run", bearer(req));
  if (!run || run.rid !== req.params.rid) return res.status(401).json({ error: "unauthorized" });
  const issue = (testId) => ({ testId, testToken: mint("test", { rid: run.rid, tid: testId, partner: run.partner, exp: nowSec() + CFG.testTtl }) });
  const existing = claimsByRun.get(run.rid);
  if (existing) return res.json(issue(existing.testId));
  try {
    const list = await mgFetch(`/v2/preview/tests?from=${Math.max(0, run.iat - 60)}&results=50&page=1`);
    const tests = Array.isArray(list) ? list : (list.items || []);
    const candidates = tests
      .filter((t) => t && RE_TEST.test(String(t.id || "")))
      .filter((t) => Number(t.date) >= run.iat - 5)            // sent after the run began
      .filter((t) => !claimsByTest.has(String(t.id)))           // not someone else's
      .filter((t) => subjectMatches(run.f, t.subject))          // this run's email
      .sort((a, b) => Number(a.date) - Number(b.date));         // the first one sent
    if (!candidates.length) return res.json({ pending: true });
    const testId = String(candidates[0].id);
    if (claimsByTest.has(testId)) return res.json({ pending: true });
    claimsByTest.set(testId, run.rid);
    claimsByRun.set(run.rid, { testId, at: nowSec() });
    log("INFO", "test_claimed", { rid: run.rid, testId, partner: run.partner, campaignId: run.campaignId, ip: req.ip, otherMatches: candidates.length - 1 });
    res.json(issue(testId));
  } catch (e) { upstreamError(res, e, { rid: run.rid }); }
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
    res.json({ subject: String(d.subject || "").slice(0, 500), completed: completed.length, processing: processing.length, bounced: bounced.length, done: processing.length === 0 && completed.length > 0 });
  } catch (e) { upstreamError(res, e, { testId: req.params.id }); }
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
  app.listen(PORT, () => log("INFO", "listening", { port: PORT, mailgunBase: CFG.base, scriptSha256: SCRIPT_SHA }));
}
module.exports = { app, _internals: { fragments, subjectMatches, literalChars, verify, mint, imgHostAllowed } };
