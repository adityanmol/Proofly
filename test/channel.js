// Prod and pre-prod proxies serve the same userscript, each pointed at its own URL.
const { spawnSync } = require("child_process"); const fs = require("fs"); const path = require("path"); const crypto = require("crypto");
const server = path.resolve(process.argv[2] || "./server.js");
const repoScript = fs.readFileSync(path.join(path.dirname(server), "proofly.user.js"), "utf8");
const PROD = "https://mailgun-inspect-proxy-624938529985.us-central1.run.app";
const PRE = "https://mailgun-inspect-proxy-preprod-624938529985.us-central1.run.app";
function serve(channel, base) {
  const code = `const {app}=require(${JSON.stringify(server)}); const s=app.listen(0, async()=>{ const p=s.address().port;
    const sc=await (await fetch("http://127.0.0.1:"+p+"/proofly.user.js")).text(); const h=await (await fetch("http://127.0.0.1:"+p+"/health")).json();
    process.stdout.write(JSON.stringify({sc,h})); s.close(); });`;
  const r = spawnSync(process.execPath, ["-e", code], { env: Object.assign({}, process.env, { MAILGUN_API_KEY: "k", SIGNING_SECRET: "s".repeat(40), MAILGUN_INBOX: "a@previews.mailgun.net", PUBLIC_BASE_URL: base, PROOFLY_CHANNEL: channel }), encoding: "utf8" });
  return JSON.parse(r.stdout.slice(r.stdout.indexOf('{"sc"')));
}
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
const prod = serve("prod", PROD);
t("prod serves the repo script byte for byte", prod.sc === repoScript);
t("prod /health reports channel prod and the repo script's hash", prod.h.channel === "prod" && prod.h.scriptSha256 === crypto.createHash("sha256").update(repoScript).digest("hex").slice(0, 12));
const pre = serve("preprod", PRE);
t("pre-prod has its own name and namespace (a separate Tampermonkey script)", /^\/\/ @name\s+Proofly \(pre-prod\)$/m.test(pre.sc) && /^\/\/ @namespace\s+InsiderOne-preprod$/m.test(pre.sc));
t("pre-prod talks to and updates from its OWN proxy only", pre.sc.indexOf(PROD) < 0 && pre.sc.indexOf(PROD.replace("https://", "")) < 0 && /@connect\s+mailgun-inspect-proxy-preprod-/.test(pre.sc) && /@updateURL\s+https:\/\/mailgun-inspect-proxy-preprod-/.test(pre.sc) && pre.sc.indexOf('PROXY_URL: "' + PRE + '"') >= 0);
t("pre-prod script runs as channel preprod", pre.sc.indexOf('var CHANNEL = "preprod";') >= 0 && pre.h.channel === "preprod");
{ const cta = (src, ch) => { const a = src.indexOf("  var IS_PRE = "), b = src.indexOf("\n", src.indexOf("  var CTA_BADGE = "));
    return new Function("CHANNEL", src.slice(a, b) + "; return { bg: CTA_BG, badge: CTA_BADGE };")(ch); };
  const p = cta(prod.sc, "prod"), q = cta(pre.sc, "preprod");
  t("prod button: blue, no badge", p.bg === "#0a2ecc" && p.badge === "");
  t("pre-prod button: amber with a superscript PRE badge", q.bg === "#b54708" && /^<sup[^>]*>PRE<\/sup>$/.test(q.badge)); }
t("pre-prod script still parses", (() => { try { new Function(pre.sc.replace(/^\(function \(\) \{/m, "(function () {")); return true; } catch (e) { return false; } })());
{ const H = "https://mailgun-inspect-proxy-edljlv445q-uc.a.run.app", HP = "https://mailgun-inspect-proxy-preprod-edljlv445q-uc.a.run.app";
  const a = serve("prod", H), b = serve("preprod", HP);
  t("prod on its hashed a.run.app URL: script talks to and updates from that URL only", a.sc.indexOf(PROD) < 0 && a.sc.indexOf(PROD.replace("https://", "")) < 0 && /@connect\s+mailgun-inspect-proxy-edljlv445q-uc\.a\.run\.app$/m.test(a.sc) && /@updateURL\s+https:\/\/mailgun-inspect-proxy-edljlv445q-uc\.a\.run\.app\/proofly\.user\.js$/m.test(a.sc) && a.sc.indexOf('PROXY_URL: "' + H + '"') >= 0);
  t("pre-prod on its hashed URL: same, with its own URL", b.sc.indexOf(PROD) < 0 && /@connect\s+mailgun-inspect-proxy-preprod-edljlv445q-uc\.a\.run\.app$/m.test(b.sc) && b.sc.indexOf('PROXY_URL: "' + HP + '"') >= 0); }
console.log(fail ? fail + " channel checks FAILED" : "ALL CHANNEL CHECKS PASSED"); process.exit(fail ? 1 : 0);
