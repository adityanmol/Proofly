// v1.7.0: the proxy has a main and a backup address; a call that cannot reach the main one
// is retried once on the backup, which then stays current. HTTP errors are never retried.
const fs = require("fs"); const path = require("path");
const src = fs.readFileSync(path.resolve(process.argv[2] || "./proofly.user.js"), "utf8");
const a = src.indexOf("  var PROXIES = "), b = src.indexOf("  // ---- Fresh image links");
const P = "https://p-hash-uc.a.run.app", B = "https://p-624938529985.us-central1.run.app";
function load(cfg, behave) {
  const calls = [];
  const GM = (o) => { calls.push(o.url); const r = behave(o.url); setTimeout(() => r === "down" ? o.onerror() : o.onload(r), 0); };
  const f = new Function("CONFIG", "GM_xmlhttpRequest", src.slice(a, b) + "; return { gmXhr, safeImgUrl, isProxyImg, cur: () => PROXY };");
  return Object.assign(f(cfg, GM), { calls });
}
const ok = { status: 200, responseText: '{"ok":true}' };
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
(async () => {
  { const m = load({ PROXY_URL: P, PROXY_FALLBACK_URL: B }, () => ok);
    const j = await m.gmXhr(P + "/api/runs", null, "POST", {});
    t("main address up: one call, no fallback", j.ok && m.calls.length === 1 && m.calls[0] === P + "/api/runs" && m.cur() === P); }
  { const m = load({ PROXY_URL: P, PROXY_FALLBACK_URL: B }, (u) => u.startsWith(P) ? "down" : ok);
    const j = await m.gmXhr(P + "/api/tests/abc/clients", "tok");
    t("main address unreachable: retried on the backup with the same path", j.ok && m.calls[1] === B + "/api/tests/abc/clients");
    t("backup stays current for later calls", m.cur() === B); }
  { const m = load({ PROXY_URL: P, PROXY_FALLBACK_URL: B }, () => ({ status: 403, responseText: '{"error":"forbidden"}' }));
    let e = null; try { await m.gmXhr(P + "/api/runs", null, "POST", {}); } catch (x) { e = x; }
    t("HTTP error is not retried on the backup", e && e.status === 403 && m.calls.length === 1); }
  { const m = load({ PROXY_URL: P, PROXY_FALLBACK_URL: B }, () => "down");
    let e = null; try { await m.gmXhr(P + "/health"); } catch (x) { e = x; }
    t("both down: one retry, then the error", e && /unreachable/.test(e.message) && m.calls.length === 2); }
  { const m = load({ PROXY_URL: P, PROXY_FALLBACK_URL: "" }, () => "down");
    let e = null; try { await m.gmXhr(P + "/health"); } catch (x) { e = x; }
    t("no backup configured (proxy-served copy): no retry", e && m.calls.length === 1); }
  { const m = load({ PROXY_URL: P, PROXY_FALLBACK_URL: B }, () => ok);
    t("signed images accepted from either address", m.safeImgUrl(P + "/img?t=1&s=x") && m.safeImgUrl(B + "/img?t=1&s=x"));
    t("images from any other host, or other paths, are refused", !m.safeImgUrl("https://evil.example/img?t=1") && !m.safeImgUrl(P + "/api/img?x") && !m.safeImgUrl(P + "/img?x\"onerror=1")); }
  { const m = load({ PROXY_URL: P, PROXY_FALLBACK_URL: B }, (u) => u.startsWith(P) ? "down" : ok);
    await m.gmXhr(P + "/api/tests/abc/clients", "tok");
    t("after switching to the backup, signed images load from the backup too", m.safeImgUrl(P + "/img?test=a&sig=x") === B + "/img?test=a&sig=x" && m.safeImgUrl(B + "/img?test=a&sig=x") === B + "/img?test=a&sig=x"); }
  t("copy in the repo has no backup or update URL baked in", /PROXY_FALLBACK_URL: "",/.test(src) && /UPDATE_URL: "",/.test(src));
  console.log(fail ? fail + " FALLBACK CHECKS FAILED" : "ALL FALLBACK CHECKS PASSED"); process.exit(fail ? 1 : 0);
})();
