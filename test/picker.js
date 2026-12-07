// v1.8.1 email client picker: light+dark as one choice, "Apply to this preview" renders only
// clients this email doesn't have, "Apply and save as my default" remembers it in this browser.
const fs = require("fs"); const path = require("path");
const src = fs.readFileSync(path.resolve(process.argv[2] || "./proofly.user.js"), "utf8");
const code = src.slice(src.indexOf("  var CLIENT_PREF_KEY"), src.indexOf("  // Fingerprint of the email's SAVED design"));
const CAT = [
  { key: "iphone", label: "iPhone", group: "Apple Mail", recommended: true, ids: ["iphone", "iphone_dm"] },
  { key: "ol16", label: "Outlook 2016", group: "Outlook desktop", recommended: true, ids: ["ol16"] },
  { key: "yahoo_ff", label: "Yahoo · Firefox", group: "Webmail", recommended: false, ids: ["yahoo_ff_lm", "yahoo_ff_dm"] },
];
function load() {
  const el = (id) => ({ id, hidden: true, innerHTML: "", style: {}, attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } });
  const els = { cpick: el("cpick"), clientsBtn: el("clientsBtn") };
  const store = {}; const calls = []; const log = { starts: 0, banners: [], reads: [] };
  const S = { gen: 1, cache: {}, test: { id: "T1", token: "tok", direct: true }, lastRender: { subject: "s", html: "<p>x</p>" }, rendered: ["iphone", "iphone_dm", "ol16"], extras: [] };
  const gmXhr = (url, tok, method, body) => { calls.push({ url, body }); if (/\/api\/clients$/.test(url)) return Promise.resolve({ clients: CAT });
    return Promise.resolve({ testId: "T2", testToken: "tok2", rendered: S.rendered.concat(body.clients) }); };
  const f = new Function("S", "PROXY", "gmXhr", "GM_getValue", "GM_setValue", "$", "root", "esc", "renderResults", "showBanner", "startPreview", "nsKey", "readApiTest",
    code + "; return { fetchCatalog, togglePicker, applyPicker, renderPicker, defaultKeys, idsForKeys, recommendedKeys, allKeys, updateClientsBtn, pickIdSet };");
  const api = f(S, "https://p", gmXhr, (k, d) => (k in store ? store[k] : d), (k, v) => { store[k] = v; }, (id) => els[id], { getElementById: (id) => els[id] },
    (s) => String(s), () => {}, (m) => log.banners.push(m), () => log.starts++, () => "ns", (id) => { log.reads.push(id); return Promise.resolve(); });
  return Object.assign(api, { S, els, store, calls, log });
}
const tick = () => new Promise((r) => setTimeout(r, 0));
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
(async () => {
  { const m = load(); await m.fetchCatalog();
    t("no saved default: starts with the recommended clients", JSON.stringify(m.defaultKeys()) === '["iphone","ol16"]' && m.idsForKeys(m.defaultKeys()).length === 3);
    t("one choice covers light and dark", JSON.stringify(m.idsForKeys(["iphone"])) === '["iphone","iphone_dm"]');
    m.togglePicker(true); await tick(); await tick();
    t("the picker opens with checkboxes, quick picks and both actions", !m.els.cpick.hidden && /data-ckey="yahoo_ff"/.test(m.els.cpick.innerHTML) && /Recommended \(3\)/.test(m.els.cpick.innerHTML) && /All \(5\)/.test(m.els.cpick.innerHTML) && /Apply to this preview/.test(m.els.cpick.innerHTML) && /Apply and save as my default/.test(m.els.cpick.innerHTML));
    t("already-rendered clients are marked and the count shows only new previews", /rendered/.test(m.els.cpick.innerHTML) && /0 new to render/.test(m.els.cpick.innerHTML));
    m.S.pickDraft = ["iphone", "ol16", "yahoo_ff"]; m.applyPicker(false); await tick(); await tick(); await tick();
    const add = m.calls.find((c) => /\/add$/.test(c.url));
    t("'Apply to this preview' renders ONLY the new client (light+dark), not the ones already shown", add && JSON.stringify(add.body.clients) === '["yahoo_ff_lm","yahoo_ff_dm"]');
    t("the new proofs are read and added to this preview", m.log.reads[0] === "T2" && m.S.extras[0].id === "T2");
    t("'Apply to this preview' does not change the saved default", !("proofly_client_keys" in m.store));
    m.S.pickDraft = ["iphone"]; m.applyPicker(true); await tick(); await tick();
    t("'Apply and save as my default' stores the choice in this browser", m.store.proofly_client_keys === '["iphone"]' && JSON.stringify(m.defaultKeys()) === '["iphone"]');
    t("unselected clients are hidden from the proofs", JSON.stringify(Object.keys(m.pickIdSet())) === '["iphone","iphone_dm"]');
    m.updateClientsBtn();
    t("the header button shows how many clients are selected", /Email clients &middot; 2/.test(m.els.clientsBtn.innerHTML)); }
  { const m = load(); await m.fetchCatalog(); m.S.test = null; m.S.lastRender = null;
    m.S.pickDraft = ["yahoo_ff"]; m.applyPicker(false); await tick();
    t("with no preview yet, applying starts a new preview with the selection", m.log.starts === 1 && JSON.stringify(m.S.pickKeys) === '["yahoo_ff"]'); }
  { const m = load(); await m.fetchCatalog(); m.store.proofly_client_keys = '["gone_client"]';
    t("a saved default with clients no longer offered falls back to recommended", JSON.stringify(m.defaultKeys()) === '["iphone","ol16"]'); }
  console.log(fail ? fail + " PICKER CHECKS FAILED" : "ALL PICKER CHECKS PASSED"); process.exit(fail ? 1 : 0);
})();
