// Each proxy serves proofly.user.js from its own git branch (prod: main, pre-prod: pre-prod),
// falling back to the last good copy, then the image copy. A fake GitHub API stands in.
const { spawnSync } = require("child_process"); const fs = require("fs"); const path = require("path");
const server = path.resolve(process.argv[2] || "./server.js");
const repoScript = fs.readFileSync(path.join(path.dirname(server), "proofly.user.js"), "utf8");
const PRE = "https://mailgun-inspect-proxy-preprod-624938529985.us-central1.run.app";
const PROD = "https://mailgun-inspect-proxy-624938529985.us-central1.run.app";
const bump = (v) => repoScript.replace(/^(\/\/ @version\s+)\S+/m, "$1" + v);
// plan: list of responses the fake GitHub gives, in order ({status, body}); steps: requests to make.
function run({ channel = "prod", base = PROD, token = "ghp_test", plan, steps, ttl = 60 }) {
  const code = `
    const http = require("http"); const plan = ${JSON.stringify(plan)}; const seen = [];
    const gh = http.createServer((q, r) => { const u = new URL(q.url, "http://x"); seen.push({ path: u.pathname, ref: u.searchParams.get("ref"), auth: q.headers.authorization || "" });
      const p = plan[Math.min(seen.length - 1, plan.length - 1)] || { status: 404, body: "" }; r.writeHead(p.status); r.end(p.body); });
    gh.listen(0, async () => {
      Object.assign(process.env, { MAILGUN_API_KEY: "k", SIGNING_SECRET: "s".repeat(40), MAILGUN_INBOX: "a@previews.mailgun.net",
        PUBLIC_BASE_URL: ${JSON.stringify(base)}, PROOFLY_CHANNEL: ${JSON.stringify(channel)}, GITHUB_TOKEN: ${JSON.stringify(token)},
        GITHUB_API: "http://127.0.0.1:" + gh.address().port, SCRIPT_CACHE_SEC: ${JSON.stringify(String(ttl))} });
      const { app } = require(${JSON.stringify(server)}); const s = app.listen(0, async () => {
        const p = s.address().port; const out = [];
        for (const st of ${JSON.stringify(steps)}) {
          if (st.wait) { await new Promise((ok) => setTimeout(ok, st.wait)); continue; }
          const r = await fetch("http://127.0.0.1:" + p + st.get); const body = await r.text();
          out.push({ get: st.get, source: r.headers.get("x-script-source"), body });
        }
        process.stdout.write("@@" + JSON.stringify({ out, seen }) + "@@END", () => process.exit(0));
      });
    });`;
  const r = spawnSync(process.execPath, ["-"], { input: code, encoding: "utf8", timeout: 20000, maxBuffer: 64 * 1024 * 1024 });
  const i = r.stdout.indexOf("@@"); if (i < 0) { console.log(r.stdout, r.stderr); return { out: [], seen: [] }; }
  return JSON.parse(r.stdout.slice(i + 2, r.stdout.indexOf("@@END", i)));
}
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
const v9 = bump("9.9.9");
{ const r = run({ plan: [{ status: 200, body: v9 }], steps: [{ get: "/proofly.user.js" }, { get: "/proofly.meta.js" }, { get: "/health" }] });
  t("prod pulls the script from branch main with the server-side token", r.seen.length === 1 && r.seen[0].ref === "main" && r.seen[0].auth === "Bearer ghp_test" && /\/repos\/adityanmol\/Proofly\/contents\/proofly\.user\.js$/.test(r.seen[0].path));
  t("prod serves the git copy (not the image copy)", r.out[0].body === v9 && r.out[0].source === "github:main");
  t("meta file comes from the same git copy", /@version\s+9\.9\.9/.test(r.out[1].body) && r.out[1].body.indexOf("==/UserScript==") > 0);
  const h = JSON.parse(r.out[2].body);
  t("/health reports branch main, source and version", h.channel === "prod" && h.branch === "main" && h.scriptSource === "github:main" && h.scriptVersion === "9.9.9");
  t("requests inside the cache window reuse one GitHub fetch", r.seen.length === 1); }
{ const r = run({ channel: "preprod", base: PRE, plan: [{ status: 200, body: v9 }], steps: [{ get: "/proofly.user.js" }, { get: "/health" }] });
  t("pre-prod pulls from branch pre-prod", r.seen[0] && r.seen[0].ref === "pre-prod" && JSON.parse(r.out[1].body).branch === "pre-prod");
  t("pre-prod channelizes the git copy (own name, own URL)", /^\/\/ @name\s+Proofly \(pre-prod\)$/m.test(r.out[0].body) && r.out[0].body.indexOf(PROD) < 0 && /@version\s+9\.9\.9/.test(r.out[0].body)); }
{ const r = run({ plan: [{ status: 200, body: "alert('not proofly')" }], steps: [{ get: "/proofly.user.js" }, { get: "/health" }] });
  t("a file that is not the Proofly userscript is never served (image copy instead)", r.out[0].body === repoScript && r.out[0].source === "image" && JSON.parse(r.out[1].body).gitError === "not_a_proofly_userscript"); }
{ const r = run({ plan: [{ status: 500, body: "" }], steps: [{ get: "/proofly.user.js" }] });
  t("GitHub down on first fetch: image copy is served", r.out[0].body === repoScript && r.out[0].source === "image"); }
{ const r = run({ ttl: 1, plan: [{ status: 200, body: v9 }, { status: 503, body: "" }], steps: [{ get: "/proofly.user.js" }, { wait: 1100 }, { get: "/proofly.user.js" }] });
  t("GitHub down later: the last good git copy keeps being served", r.seen.length === 2 && r.out[1].body === v9 && r.out[1].source === "github:main"); }
{ const v10 = bump("10.0.0");
  const r = run({ ttl: 1, plan: [{ status: 200, body: v9 }, { status: 200, body: v10 }], steps: [{ get: "/proofly.user.js" }, { wait: 1100 }, { get: "/proofly.user.js" }] });
  t("a new push is served after the cache window (no redeploy)", /@version\s+10\.0\.0/.test(r.out[1].body)); }
{ const r = run({ token: "", plan: [{ status: 200, body: v9 }], steps: [{ get: "/proofly.user.js" }, { get: "/health" }] });
  t("no GITHUB_TOKEN: image copy, GitHub never called", r.seen.length === 0 && r.out[0].body === repoScript && JSON.parse(r.out[1].body).branch === null); }
console.log(fail ? fail + " GIT-PULL CHECKS FAILED" : "ALL GIT-PULL CHECKS PASSED"); process.exit(fail ? 1 : 0);
