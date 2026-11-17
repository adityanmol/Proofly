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
{ const lab = (src, ch) => new Function("CHANNEL", src.slice(src.indexOf("  var CTA_MARK = "), src.indexOf("\n", src.indexOf("  var CTA_MARK = "))).split("//")[0] + "; return 'Preview with Proofly' + CTA_MARK;")(ch);
  t("button reads \"Preview with Proofly*\" in pre-prod and \"Preview with Proofly\" in prod", lab(pre.sc, "preprod") === "Preview with Proofly*" && lab(prod.sc, "prod") === "Preview with Proofly"); }
t("pre-prod script still parses", (() => { try { new Function(pre.sc.replace(/^\(function \(\) \{/m, "(function () {")); return true; } catch (e) { return false; } })());
console.log(fail ? fail + " channel checks FAILED" : "ALL CHANNEL CHECKS PASSED"); process.exit(fail ? 1 : 0);
