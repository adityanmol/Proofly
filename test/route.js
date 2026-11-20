// The "Preview with Proofly" CTA is offered only on the bare design screen (v1.6.1).
const fs = require("fs"); const path = require("path");
const src = fs.readFileSync(path.resolve(process.argv[2] || "./proofly.user.js"), "utf8");
const a = src.indexOf("  var ROUTE = "), b = src.indexOf("  // Partner = the subdomain");
const make = (pathname, search) => new Function("W", src.slice(a, b) + "; return routeCtx();")({ location: { pathname, search: search || "" } });
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
const d = make("/email/40551/design", "?variation=87558");
t("design screen shows the CTA (campaign + variation)", d && d.campaignId === "40551" && d.variation === "87558" && d.mode === "design");
t("design screen with trailing slash shows the CTA", !!make("/email/40551/design/"));
t("launch screen does NOT show the CTA", make("/email/40551/launch") === null && make("/email/40551/launch/", "?variation=1") === null);
t("design editor sub-routes do not show the CTA", make("/email/40551/design/editor") === null && make("/email/40551/design/html-editor") === null);
t("no launch route left in the script", src.indexOf("LAUNCH_ROUTE") < 0);
{ const hdr = (src.match(/^\/\/ @version\s+(\S+)/m) || [])[1], v = (src.match(/var VERSION = "([^"]+)"/) || [])[1];
  t("panel version fallback matches @version", hdr && hdr === v); }
console.log(fail ? fail + " ROUTE CHECKS FAILED" : "ALL ROUTE CHECKS PASSED"); process.exit(fail ? 1 : 0);
