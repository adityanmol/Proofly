// Userscript: expired 5-minute image links are renewed for the same test (no new test).
const fs = require("fs"); const path = require("path");
const src = fs.readFileSync(path.resolve(process.argv[2] || "./proofly.user.js"), "utf8");
const code = src.slice(src.indexOf("  var renewing = null, lastRenewFail = 0;"), src.indexOf("  // Public preview link (Mailgun share page)"));
const PROXY = "https://proxy.example";
let calls = 0, mode = "ok", renders = 0, banner = "";
let clock = 1000000;
const S = { test: { id: "T1", token: "tok" }, gen: 1, cache: {}, urlsAt: 0,
  data: [{ uid: "a", cid: "gmail", dataUrl: PROXY + "/img?old=1", thumb: PROXY + "/img?oldt=1" }, { uid: "b", cid: "outlook", dataUrl: PROXY + "/img?old=2", thumb: PROXY + "/img?oldt=2" }] };
const gmXhr = (url, token) => { calls++; if (mode === "401") { const e = new Error("proxy 401"); e.status = 401; return Promise.reject(e); }
  return Promise.resolve({ clients: [{ id: "gmail", full: PROXY + "/img?new=1", thumb: PROXY + "/img?newt=1" }, { id: "outlook", full: PROXY + "/img?new=2", thumb: PROXY + "/img?newt=2" }] }); };
const api = new Function("S", "PROXY", "gmXhr", "safeImgUrl", "renderResults", "showBanner", "now", "nsKey",
  code + "; return { renewImageUrls };")(S, PROXY, gmXhr, (u) => u, () => renders++, (m) => { banner = m; }, () => clock, () => "ns");
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
(async () => {
  const p1 = api.renewImageUrls(), p2 = api.renewImageUrls();
  t("two triggers at once make ONE proxy call", p1 === p2);
  await p1;
  t("all tiles get fresh links for the same test", S.data[0].dataUrl.endsWith("new=1") && S.data[1].thumb.endsWith("newt=2") && calls === 1);
  t("the panel redraws once with the new links", renders === 1);
  t("link time recorded", S.urlsAt === clock);
  mode = "401"; clock += 1;
  await api.renewImageUrls().catch(() => {});
  t("after 8 h (token expired) the user is told to click Refresh", /more than 8 hours/.test(banner));
  const before = calls; await api.renewImageUrls().catch(() => {});
  t("after a failure it waits 30 s before trying again (no hammering)", calls === before);
  t("source: reopening saved proofs renews links older than 4 min", /if \(now\(\) - S\.urlsAt > 240000\) renewImageUrls\(\)/.test(src));
  t("source: a broken proof image triggers a renewal, but not if links are under a minute old", /addEventListener\("error"[\s\S]{0,400}now\(\) - \(S\.urlsAt \|\| 0\) < 60000[\s\S]{0,80}renewImageUrls\(\)/.test(src));
  console.log(fail ? fail + " renew checks FAILED" : "ALL RENEW CHECKS PASSED"); process.exit(fail ? 1 : 0);
})();
