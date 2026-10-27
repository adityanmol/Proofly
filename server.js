/**
 * Mailgun Inspect (Email Preview) read-only proxy.
 *
 * Why this exists: a Tampermonkey userscript runs in the browser and cannot hold a
 * secret. This tiny service holds the Mailgun API key server-side (from an env var,
 * backed by Secret Manager on Cloud Run) and exposes only three read endpoints to the
 * userscript, so the key is never shipped to any browser.
 *
 * Security model:
 *   - Mailgun key: server-side only, Basic auth to Mailgun ("api:KEY").
 *   - Script -> proxy auth: a separate PROXY_TOKEN (Bearer). Revocable, read-only,
 *     cheap to rotate. Not the Mailgun key.
 *   - Screenshots: never exposed as Mailgun-auth'd URLs. The client list returns
 *     short-lived HMAC-signed proxy URLs (/img...). /img re-queries Mailgun for the
 *     real image URL (so the client can never point it at an arbitrary host -> no SSRF)
 *     and streams the bytes.
 *   - CORS: browser fetch() is allowed only from the configured origins. The userscript
 *     uses GM_xmlhttpRequest (no Origin header), which is allowed by token alone.
 *   - Rate limiting: simple per-IP+token sliding window.
 *
 * Env vars:
 *   MAILGUN_API_KEY   (required)  read-only Mailgun key
 *   PROXY_TOKEN       (required)  bearer token the userscript sends
 *   SIGNING_SECRET    (required)  HMAC secret for signed image URLs
 *   MAILGUN_BASE      (optional)  https://api.mailgun.net (US, default) or https://api.eu.mailgun.net (EU)
 *   ALLOWED_ORIGINS   (optional)  comma list; supports "*.inone.useinsider.com" wildcards
 *   IMG_URL_TTL_SEC   (optional)  signed image URL lifetime, default 900
 *   RATE_LIMIT_PER_MIN(optional)  default 180
 *   PUBLIC_BASE_URL   (optional)  override the base used to build /img URLs
 *   PORT              (set by Cloud Run, default 8080)
 */

const express = require("express");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", true);

const CFG = {
  key: process.env.MAILGUN_API_KEY || "",
  token: process.env.PROXY_TOKEN || "",
  signing: process.env.SIGNING_SECRET || "",
  base: (process.env.MAILGUN_BASE || "https://api.mailgun.net").replace(/\/+$/, ""),
  origins: (process.env.ALLOWED_ORIGINS || "https://*.inone.useinsider.com")
    .split(",").map((s) => s.trim()).filter(Boolean),
  imgTtl: parseInt(process.env.IMG_URL_TTL_SEC || "3600", 10),
  rateLimit: parseInt(process.env.RATE_LIMIT_PER_MIN || "180", 10),
  publicBase: (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, ""),
  // When GITHUB_TOKEN is set, the proxy serves proofly.user.js straight from the private
  // repo (always-latest), so a `git push` updates everyone - no redeploy. Falls back to
  // the copy bundled in the image if GitHub is unreachable or the token is missing.
  gh: {
    token: process.env.GITHUB_TOKEN || "",
    repo: process.env.GITHUB_REPO || "TriggerMail/Proofly",
    path: process.env.GITHUB_SCRIPT_PATH || "proofly.user.js",
    ref: process.env.GITHUB_REF || "main",
    ttl: parseInt(process.env.SCRIPT_CACHE_SEC || "60", 10),
  },
};

for (const req of ["key", "token", "signing"]) {
  if (!CFG[req]) { console.error(`FATAL: missing required env (${req.toUpperCase()})`); process.exit(1); }
}

const mgAuth = "Basic " + Buffer.from("api:" + CFG.key).toString("base64");

/* ---------------------------------------------------------------- helpers */

function timingSafeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function originAllowed(origin) {
  if (!origin) return true; // GM_xmlhttpRequest / server-to-server: no Origin header
  return CFG.origins.some((pat) => {
    if (pat === "*") return true;
    if (pat.includes("*")) {
      const re = new RegExp("^" + pat.replace(/[.]/g, "\\.").replace(/\*/g, "[^.]+") + "$", "i");
      return re.test(origin);
    }
    return pat.toLowerCase() === origin.toLowerCase();
  });
}

// CORS: reflect the origin only when it is on the allowlist.
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && originAllowed(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
    res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
  }
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Simple in-memory sliding-window rate limit (per instance; fine for low traffic).
const hits = new Map();
function rateLimited(req) {
  const id = (req.ip || "ip") + "|" + (req.headers.authorization || "anon");
  const nowMs = Date.now();
  const arr = (hits.get(id) || []).filter((t) => nowMs - t < 60000);
  arr.push(nowMs);
  hits.set(id, arr);
  if (hits.size > 5000) { for (const [k, v] of hits) if (!v.length || nowMs - v[v.length - 1] > 120000) hits.delete(k); }
  return arr.length > CFG.rateLimit;
}

// Token gate for the JSON API (not /img, which is signature-gated, nor /healthz).
function requireToken(req, res, next) {
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin)) return res.status(403).json({ error: "origin_not_allowed" });
  if (rateLimited(req)) return res.status(429).json({ error: "rate_limited" });
  const h = req.headers.authorization || "";
  const m = h.match(/^Bearer\s+(.+)$/i);
  if (!m || !timingSafeEqual(m[1], CFG.token)) return res.status(401).json({ error: "unauthorized" });
  next();
}

async function mgFetch(path) {
  const url = CFG.base + path;
  const r = await fetch(url, { headers: { Authorization: mgAuth, Accept: "application/json" } });
  if (!r.ok) { const body = await r.text().catch(() => ""); const e = new Error(`mailgun ${r.status}`); e.status = r.status; e.body = body.slice(0, 300); throw e; }
  return r.json();
}

// Short cache of per-test results so /img and /clients do not hammer Mailgun.
const resultCache = new Map(); // testId -> { t, byClient: {clientId: result} }
function cacheGet(testId) { const c = resultCache.get(testId); return c && Date.now() - c.t < 120000 ? c : null; }

function firstUrlIn(obj) {
  if (!obj) return null;
  if (typeof obj === "string") return /^https?:\/\//.test(obj) ? obj : null;
  if (Array.isArray(obj)) { for (const v of obj) { const u = firstUrlIn(v); if (u) return u; } return null; }
  if (typeof obj === "object") { for (const k of Object.keys(obj)) { const u = firstUrlIn(obj[k]); if (u) return u; } }
  return null;
}

// Pull the per-client TestResult (the endpoint returns an object keyed by client id).
async function clientResult(testId, clientId) {
  const cached = cacheGet(testId);
  if (cached && cached.byClient[clientId]) return cached.byClient[clientId];
  const data = await mgFetch(`/v2/preview/tests/${encodeURIComponent(testId)}/results/${encodeURIComponent(clientId)}`);
  const result = data && typeof data === "object" ? (data[clientId] || Object.values(data)[0]) : null;
  const store = cached || { t: Date.now(), byClient: {} };
  store.byClient[clientId] = result;
  store.t = Date.now();
  resultCache.set(testId, store);
  return result;
}

function imageUrlFor(result, kind) {
  if (!result) return null;
  var shots = result.screenshots || {};
  // screenshots.default is the full-resolution image (QA grade). full_thumbnail is a
  // downscaled full-length image; thumbnail is the small cropped one.
  var fullRes = shots.default || firstUrlIn(shots) || result.full_thumbnail || result.fullthumbnail;
  var thumb = result.thumbnail || result.full_thumbnail || result.fullthumbnail || firstUrlIn(shots);
  return kind === "thumb" ? (thumb || fullRes) : (fullRes || thumb);
}

function signImg(req, testId, clientId, kind) {
  const exp = Math.floor(Date.now() / 1000) + CFG.imgTtl;
  const payload = `${testId}.${clientId}.${kind}.${exp}`;
  const sig = crypto.createHmac("sha256", CFG.signing).update(payload).digest("hex");
  const base = CFG.publicBase || `${req.headers["x-forwarded-proto"] || req.protocol}://${req.headers.host}`;
  const q = new URLSearchParams({ test: testId, client: clientId, kind, exp: String(exp), sig });
  return `${base}/img?${q.toString()}`;
}

/* ---------------------------------------------------------------- routes */

app.get("/healthz", (req, res) => res.json({ ok: true }));

// Serve the Proofly userscript so Tampermonkey can install and auto-update from one
// stable URL (the repo is private, so a GitHub raw URL would need auth it can't send).
// Public on purpose: the script carries only the scoped, revocable proxy token.
//
// Source of truth: if GITHUB_TOKEN is set, we fetch the latest proofly.user.js from the
// private repo (cached briefly), so `git push` updates everyone with no redeploy. If that
// fails or no token is set, we serve the copy bundled in the image.
let _scriptCache = { body: null, t: 0 };
async function loadScript() {
  if (_scriptCache.body && Date.now() - _scriptCache.t < CFG.gh.ttl * 1000) return _scriptCache.body;
  if (CFG.gh.token) {
    try {
      const url = `https://api.github.com/repos/${CFG.gh.repo}/contents/${CFG.gh.path.split("/").map(encodeURIComponent).join("/")}?ref=${encodeURIComponent(CFG.gh.ref)}`;
      const r = await fetch(url, {
        headers: {
          Authorization: "Bearer " + CFG.gh.token,
          Accept: "application/vnd.github.raw+json",
          "User-Agent": "proofly-proxy",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      if (r.ok) { const body = await r.text(); _scriptCache = { body, t: Date.now() }; return body; }
    } catch (e) { /* fall through to bundled copy */ }
  }
  try {
    const body = fs.readFileSync(path.join(__dirname, "proofly.user.js"), "utf8");
    _scriptCache = { body, t: Date.now() };
    return body;
  } catch (e) { return null; }
}
app.get(["/proofly.user.js", "/proofly.meta.js"], async (req, res) => {
  const full = await loadScript();
  if (!full) return res.status(500).end("script unavailable");
  let body = full;
  if (req.path.endsWith(".meta.js")) {
    // Tampermonkey fetches *.meta.js for quick update checks: just the metadata block.
    const m = full.match(/\/\/ ==UserScript==[\s\S]*?\/\/ ==\/UserScript==/);
    if (m) body = m[0];
  }
  res.type("application/javascript; charset=utf-8");
  res.setHeader("Cache-Control", "public, max-age=" + CFG.gh.ttl);
  res.send(body);
});

// 1) Find the newest preview test created at/after sent_after (unix seconds or ms).
//    Optional subject filter (case-insensitive contains).
app.get("/api/tests", requireToken, async (req, res) => {
  try {
    let sentAfter = parseInt(req.query.sent_after || "0", 10);
    if (sentAfter > 1e12) sentAfter = Math.floor(sentAfter / 1000); // ms -> s
    const subject = (req.query.subject || "").toString().trim().toLowerCase();
    const fromSec = Math.max(0, (sentAfter || Math.floor(Date.now() / 1000)) - 120);
    const list = await mgFetch(`/v2/preview/tests?from=${fromSec}&results=50&page=1`);
    const tests = Array.isArray(list) ? list : (list.items || []);
    const matches = tests
      .filter((t) => !sentAfter || Number(t.date) >= sentAfter - 90)
      .filter((t) => !subject || String(t.subject || "").toLowerCase().includes(subject))
      .sort((a, b) => Number(b.date) - Number(a.date));
    if (!matches.length) return res.json({ pending: true });
    const t = matches[0];
    res.json({ testId: t.id, subject: t.subject || "", date: Number(t.date) });
  } catch (e) { res.status(e.status || 502).json({ error: "mailgun_error", detail: e.message }); }
});

// 2) Poll a test's progress.
app.get("/api/tests/:id", requireToken, async (req, res) => {
  try {
    const data = await mgFetch(`/v2/preview/tests/${encodeURIComponent(req.params.id)}`);
    const completed = data.completed || [];
    const processing = data.processing || [];
    const bounced = data.bounced || [];
    res.json({
      subject: data.subject || "",
      completed: completed.length, processing: processing.length, bounced: bounced.length,
      done: processing.length === 0 && completed.length > 0,
    });
  } catch (e) { res.status(e.status || 502).json({ error: "mailgun_error", detail: e.message }); }
});

// Only return these email clients (keeps QA focused and skips obscure ones like
// Free.fr, Libero, GMX, T-online, AOL...). Configurable via ALLOWED_CLIENTS (comma
// list of case-insensitive substrings matched against the client name + id + os).
// Empty/`*` means return everything.
const MAJOR = (process.env.ALLOWED_CLIENTS || "gmail,outlook,apple mail,yahoo,iphone,ipad")
  .split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
function isMajorClient(name, id, os) {
  if (!MAJOR.length || MAJOR.indexOf("*") >= 0) return true;
  const hay = ((name || "") + " " + (id || "") + " " + (os || "")).toLowerCase();
  return MAJOR.some((m) => hay.indexOf(m) >= 0);
}

// 3) List completed clients (filtered to the major ones) with signed screenshot URLs.
app.get("/api/tests/:id/clients", requireToken, async (req, res) => {
  const testId = req.params.id;
  try {
    const test = await mgFetch(`/v2/preview/tests/${encodeURIComponent(testId)}`);
    const ids = test.completed || [];
    const out = [];
    const BATCH = 8; // fetch result metadata in parallel so 100+ clients stay fast
    for (let i = 0; i < ids.length; i += BATCH) {
      const slice = ids.slice(i, i + BATCH);
      const results = await Promise.all(slice.map((cid) => clientResult(testId, cid).catch(() => null)));
      for (let j = 0; j < results.length; j++) {
        const r = results[j], clientId = slice[j];
        if (!r) continue;
        const os = r.os || "";
        const name = r.client || r.display_name || r.displayname || "Client";
        if (!isMajorClient(name, r.id || clientId, os)) continue; // skip non-major clients
        const dark = /dark/i.test(os) || /(^|[-_])dm([-_]|$)/i.test(String(r.id || clientId));
        out.push({
          id: String(r.id || clientId),
          name, display: r.display_name || r.displayname || r.client || "Client",
          os, category: r.category || "", dark,
          full: signImg(req, testId, clientId, "full"),
          thumb: signImg(req, testId, clientId, "thumb"),
        });
      }
    }
    res.json({ testId, total: out.length, clients: out });
  } catch (e) { res.status(e.status || 502).json({ error: "mailgun_error", detail: e.message }); }
});

// Signed screenshot stream. No token needed: the signature authorizes exactly one
// (test, client, kind) for a limited time. The image URL is resolved from Mailgun's
// own response, never from caller input, so there is no SSRF surface.
app.get("/img", async (req, res) => {
  try {
    const { test, client, kind, exp, sig } = req.query;
    if (!test || !client || !kind || !exp || !sig) return res.status(400).end("bad request");
    if (Math.floor(Date.now() / 1000) > Number(exp)) return res.status(410).end("expired");
    const expect = crypto.createHmac("sha256", CFG.signing).update(`${test}.${client}.${kind}.${exp}`).digest("hex");
    if (!timingSafeEqual(sig, expect)) return res.status(403).end("bad signature");

    const result = await clientResult(String(test), String(client));
    const imgUrl = imageUrlFor(result, kind === "thumb" ? "thumb" : "full");
    if (!imgUrl) return res.status(404).end("no image");

    // These are signed public CDN URLs (images.emailonacid.com) with bot/hotlink
    // protection, so a bare server-side fetch gets 403. Send a browser User-Agent and a
    // Mailgun Referer (NOT the Mailgun auth header - that is for the API, not the CDN).
    const imgHeaders = {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36",
      "Referer": "https://app.mailgun.com/",
      "Accept": "image/avif,image/webp,image/apng,image/png,image/*,*/*;q=0.8",
    };
    let upstream = await fetch(imgUrl, { redirect: "follow", headers: imgHeaders });
    if (!upstream.ok) return res.status(502).end("upstream " + upstream.status);
    res.setHeader("Content-Type", upstream.headers.get("content-type") || "image/png");
    res.setHeader("Cache-Control", "private, max-age=600");
    const buf = Buffer.from(await upstream.arrayBuffer());
    res.end(buf);
  } catch (e) { res.status(502).end("error"); }
});

const PORT = parseInt(process.env.PORT || "8080", 10);
app.listen(PORT, () => console.log(`mailgun-inspect-proxy listening on :${PORT} (base ${CFG.base})`));
