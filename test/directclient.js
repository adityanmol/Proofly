// v1.8.0 client: picks a random customer from the campaign's audience (else the test
// profile), renders through InsiderOne's preview request, keeps the preheader.
const fs = require("fs"); const path = require("path");
const src = fs.readFileSync(path.resolve(process.argv[2] || "./proofly.user.js"), "utf8");
const a = src.indexOf("  var TEST_PROFILE_EMAIL"), b = src.indexOf("  function runDirect(");
const store = () => { const m = {}; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, _m: m }; };
function load(fetchImpl) {
  const W = { localStorage: store(), sessionStorage: store(), location: { pathname: "/email/51/design", host: "acme.inone.useinsider.com" }, fetch: fetchImpl };
  const D = { querySelector: () => ({ content: "csrf1" }), querySelectorAll: () => [] };
  const f = new Function("W", "D", "S", "partnerKey", "isIoLoggedIn", "now", "sleep", "esc", "hashStr", "$",
    src.slice(a, b) + "; return { withPreheader, pickProfile, renderInIO, templateFingerprint, maskEmail, campaignAudience, b64enc, b64dec };");
  const api = f(W, D, { ctx: { variation: "1" } }, () => "acme", () => true, Date.now, () => Promise.resolve(), (s) => String(s).replace(/</g, "&lt;"),
    (s) => String(s.length) + ":" + s.slice(0, 20), () => null);
  return Object.assign(api, { W });
}
const json = (status, j) => Promise.resolve({ status, json: () => Promise.resolve(j) });
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
(async () => {
  { const m = load(() => json(500, {}));
    const h = m.withPreheader("<html><body><p>Hi</p></body></html>", "Save 15% today");
    t("preheader is added (hidden) right after <body> when the render left it out", /<body><div style="display:none[^"]*">Save 15% today<\/div><p>Hi/.test(h));
    t("preheader is not duplicated when already in the HTML", m.withPreheader("<body>Save 15% today</body>", "Save 15% today") === "<body>Save 15% today</body>");
    const p = await m.pickProfile("51");
    t("no audience known: renders as the test profile and says why", p.kind === "test" && p.user.identifierValue === "test@useinsider.com" && /Recipients/.test(p.note)); }
  { let asked = null;
    const m = load((url, o) => { asked = { url, body: JSON.parse(o.body) }; return json(200, { data: { contacts: [{ insider_id: "", email: "a@x.com" }, { insider_id: "ID9", email: "jane.doe@shop.com" }] }, meta: { status: "done" } }); });
    m.W.localStorage.setItem("proofly:campaign-audience:acme:51", JSON.stringify({ type: "dynamic", id: 76, name: "VIP buyers" }));
    const p = await m.pickProfile("51");
    t("dynamic segment: a random customer with an email, by Profile ID", p.kind === "customer" && p.user.identifierType === "insider_id" && p.user.identifierValue === "ID9");
    t("only a masked email is shown, plus the segment name", p.label === "j***@shop.com" && p.note === "VIP buyers" && JSON.stringify(p).indexOf("jane.doe") < 0);
    t("segment users come from InsiderOne's own records request", asked.url === "/contact/proxy/dynamic-segment/records" && asked.body.id === 76); }
  { const m = load(() => json(200, { data: { contacts: [{ insider_id: "ID1", email: "" }] }, meta: { status: "done" } }));
    m.W.localStorage.setItem("proofset:campaign-audience:acme:51", JSON.stringify({ type: "static", id: 2, name: "Seed list" }));
    const p = await m.pickProfile("51");
    t("uses the audience ProofSet saved when Proofly has none", m.campaignAudience("51").name === "Seed list");
    t("segment without email addresses: falls back to the test profile", p.kind === "test" && /no customer with an email/.test(p.note)); }
  { const m = load(() => json(500, {}));
    m.W.localStorage.setItem("proofly:campaign-audience:acme:51", JSON.stringify({ type: "emails", name: "Email Address rule" }));
    m.W.sessionStorage.setItem("proofly:audience-emails:acme:51", JSON.stringify(["qa@acme.com"]));
    const p = await m.pickProfile("51");
    t("Email Address rule: renders as one of the listed addresses", p.kind === "customer" && p.user.identifierType === "em" && p.user.identifierValue === "qa@acme.com"); }
  { let sent = null;
    const m = load((url, o) => { sent = { url, body: JSON.parse(o.body), h: o.headers }; return json(200, { html: Buffer.from("<html><body>Hi Jane</body></html>").toString("base64"), subject: Buffer.from("Jane, 15% off").toString("base64"), preHeader: Buffer.from("Today only").toString("base64") }); });
    const tpl = { html: "<html><body>Hi {{name}}</body></html>", subject: "{{name}}, 15% off", preHeader: "Today only", isLiquid: true, plainText: "", recUrls: {} };
    const r = await m.renderInIO(tpl, { user: { identifierType: "insider_id", identifierValue: "ID9" } });
    t("renders through InsiderOne's preview request with the editor's content", sent.url === "/newsletter/dynamic-content-preview/get-preview-content" && m.b64dec(sent.body.html) === tpl.html && sent.body.user.identifierValue === "ID9" && sent.h["X-CSRF-TOKEN"] === "csrf1");
    t("returns the rendered HTML and resolved subject", r.html === "<html><body>Hi Jane</body></html>" && r.subject === "Jane, 15% off" && r.preHeader === "Today only");
    t("a different design gives a different fingerprint", m.templateFingerprint(tpl) !== m.templateFingerprint(Object.assign({}, tpl, { html: tpl.html + " " }))); }
  { const m = load(() => json(200, { type: "error", message: "User not found" }));
    let e = null; try { await m.renderInIO({ html: "<p>x</p>", subject: "s", preHeader: "", isLiquid: false, plainText: "", recUrls: {} }, { user: {} }); } catch (x) { e = x; }
    t("an InsiderOne render error is reported (the caller then uses the test profile)", e && /User not found/.test(e.message)); }
  t("no subject tag code runs in the direct flow", src.slice(src.indexOf("  function runDirect("), src.indexOf("  /* ---------- email client picker")).search(/injectMarker|openSendDialog|waitForAuthThenSend|registerRun/) < 0);
  console.log(fail ? fail + " DIRECT-CLIENT CHECKS FAILED" : "ALL DIRECT-CLIENT CHECKS PASSED"); process.exit(fail ? 1 : 0);
})();
