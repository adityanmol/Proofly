// proofly-eoa: Spam Test transport (InsiderOne -> Email on Acid). Mocks InsiderOne's
// same-origin endpoints and checks what Proofly sends and how it reads the result.
const fs = require("fs"); const path = require("path");
const src = fs.readFileSync(path.resolve(process.argv[2] || "./proofly.user.js"), "utf8");
const cut = (a, b) => { const i = src.indexOf(a), j = src.indexOf(b, i); if (i < 0 || j < 0) throw new Error("marker missing: " + a); return src.slice(i, j); };
const core = cut("  /* ---------- InsiderOne Spam Test", "  // ---- In-panel update nudge");
const picker = cut('  var CLIENT_PREF_KEY = "proofly_eoa_client_keys";', "  // Fingerprint of the email's SAVED design");
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
const b64enc = (s) => Buffer.from(String(s || ""), "utf8").toString("base64");
const b64dec = (s) => Buffer.from(String(s || ""), "base64").toString("utf8");
function load(io) {
  const S = { gen: 1, data: [], cache: {}, pending: {}, ctx: { campaignId: "51", variation: "102" } };
  const el = () => ({ hidden: false, textContent: "", innerHTML: "", style: {}, setAttribute() {}, classList: { toggle() {} } });
  const els = {}; const $ = (id) => (els[id] = els[id] || el());
  const root = { getElementById: $ }; const banners = []; let renders = 0;
  const store = {};
  const f = new Function("S", "$", "root", "ioApi", "b64enc", "deviceFamily", "renderResults", "stopJokes", "showBanner", "sleep", "now", "nsKey", "CONFIG", "W", "D", "esc", "GM_getValue", "GM_setValue",
    core + picker + "; return { eoaExcluded, eoaRecommended, eoaCreate, eoaResult, eoaCredits, readEoaTest, safeImgUrl, isEoaImg, buildCatalog, idsForKeys, allKeys, defaultKeys, pickIdSet, getShare, reprocessButton, squashSpaces, renewImageUrls };");
  const api = f(S, $, root, io, b64enc, (c) => (/mobile/.test(c.category) ? "mobile" : "desktop"), () => { renders++; }, () => {}, (m) => banners.push(m), () => Promise.resolve(), Date.now, () => "acme|51|102",
    { EOA_READ_TIMEOUT_MS: 60000, EOA_POLL_MS: 1 }, {}, {}, (s) => String(s), (k, d) => (k in store ? store[k] : d), (k, v) => { store[k] = v; });
  return Object.assign(api, { S, banners, renders: () => renders, store });
}
const IMG = (id) => "https://images.emailonacid.com/YXBp" + id + "==?signature=ab12%3A1797246306";
const pv = (id, dev, done, cat) => ({ id, client: "Gmail App", display_name: "Gmail App Pixel 6", device: dev, category: cat || "Mobile", screenshot: IMG(id), thumbnail: IMG(id + "t"), completed: done });
(async () => {
  { let sent = null;
    const m = load((url, body) => { sent = { url, body }; return Promise.resolve({ status: 201, json: { id: 14, fingerprint: "f", createdAt: "x", expiredAt: "y" } }); });
    const html = "<html>\n\n  <body>\t<p>Hi Jane, Fall in Full Bloom</p></body></html>";
    const r = await m.eoaCreate("Fall  in bloom", html, "insiderone@useinsider.com", "51");
    t("creates the Spam Test at InsiderOne's own endpoint", sent.url === "/newsletter/spam-tests" && r.id === 14);
    t("sends the RENDERED html, base64 with InsiderOne's whitespace clean-up", b64dec(sent.body.html) === "<html> <body> <p>Hi Jane, Fall in Full Bloom</p></body></html>" && !/\{%|\{\{/.test(b64dec(sent.body.html)));
    t("subject, sender, campaign and type are sent like InsiderOne's button does", b64dec(sent.body.subject) === "Fall in bloom" && b64dec(sent.body.sender) === "insiderone@useinsider.com" && sent.body.campaignId === 51 && sent.body.type === "email"); }
  { const m = load(() => Promise.resolve({ status: 422, json: { message: "The subject field is required.", errors: { subject: ["The subject field is required."] } } }));
    let e = null; try { await m.eoaCreate("", "<p>x</p>", "a@b.c", 51); } catch (x) { e = x; }
    t("a validation error from InsiderOne is shown in plain words", e && /subject field is required/.test(e.message) && e.status === 422); }
  { const m = load(() => Promise.resolve({ status: 403, json: { message: "Forbidden" } }));
    let e = null; try { await m.eoaCreate("s", "<p>x</p>", "a@b.c", 51); } catch (x) { e = x; }
    t("no Spam Test permission is explained", e && /can't run Spam Tests/.test(e.message)); }
  { const m = load(() => Promise.resolve({ status: 200, json: { status: true, credit: 500, spent: 12 } }));
    const c = await m.eoaCredits(); t("credits left are read from InsiderOne", c.left === 488); }
  { const m = load(() => Promise.resolve({ status: 200, json: { status: true, credit: 5, spent: 5 } }));
    const c = await m.eoaCredits(); t("an exhausted panel reports 0 credits left", c.left === 0); }
  { const m = load(() => Promise.resolve({ status: 500, json: null }));
    t("an unreadable credit call does not block the test", (await m.eoaCredits()) === null); }
  { const m = load(() => {});
    t("only Email on Acid image links are accepted", m.safeImgUrl(IMG("a")) === IMG("a") && m.safeImgUrl("https://evil.example/x.png") === "" && m.safeImgUrl("javascript:alert(1)") === "" && m.safeImgUrl('https://images.emailonacid.com/a"onerror=x') === ""); }
  { let n = 0;
    const rounds = [
      { previews: [], spamResults: [] },
      { previews: [pv("a_dm", "Android 12 (Dark Mode)", true), pv("a_lm", "Android 12", false), pv("w", "Chrome", false, "Web")], spamResults: [] },
      { previews: [pv("a_dm", "Android 12 (Dark Mode)", true), pv("a_lm", "Android 12", true), pv("w", "Chrome", true, "Web")], spamResults: [{}] }
    ];
    const m = load((url) => { const r = rounds[Math.min(n++, rounds.length - 1)]; return Promise.resolve({ status: 200, json: { id: 14, completed: false, response: r } }); });
    await m.readEoaTest(14, 1, "fp1");
    t("polls the Spam Test until every client is completed (top-level completed can stay false)", n === 3 && m.S.data.length === 3 && m.S.phaseDone);
    const d = m.S.data.filter((x) => x.uid === "a_dm")[0];
    t("a preview becomes a proof: name, device, dark mode, image links", d.display === "Gmail App Pixel 6" && d.os === "Android 12 (Dark Mode)" && d.dark === true && d.dataUrl === IMG("a_dm") && d.thumb === IMG("a_dmt"));
    t("the finished proofs are cached for unchanged content (no second credit)", m.S.cache["acme|51|102"] && m.S.cache["acme|51|102"].key === "fp1" && m.S.cache["acme|51|102"].data.length === 3 && m.S.cache["acme|51|102"].test.eoa === true);
    t("the client picker catalog pairs light and dark as one client", m.S.catalog.length === 2 && m.S.catalog.filter((c) => c.ids.length === 2).length === 1);
    t("by default every rendered client is shown", Object.keys(m.pickIdSet()).length === 3);
    m.store.proofly_eoa_client_keys = JSON.stringify([m.S.catalog[1].key]);
    t("a saved default filters what is shown", Object.keys(m.pickIdSet()).join() === "w");
    let se = null; try { await m.getShare(); } catch (x) { se = x; } t("Public Preview URL explains it is not available in this build", se && /isn't available/.test(se.message));
    t("Refresh proof stays visible but disabled", /disabled/.test(m.reprocessButton(m.S.data[0]))); }
  { const m = load(() => Promise.resolve({ status: 200, json: { completed: false, response: { previews: [pv("x", "iOS", true)] } } }));
    m.S.test = { id: 9 }; m.S.data = [{ uid: "x", cid: "x", dataUrl: "", thumb: "" }];
    const n = await m.renewImageUrls(); t("expired images are re-read from the same test (no new credit)", n === 1 && m.S.data[0].dataUrl === IMG("x")); }
  { const m = load(() => {});
    t("Free.fr, GMX, Web.de, T-Online and Libero are never shown", ["Free.fr", "GMX", "Web.de", "T-Online", "Libero"].every((c) => m.eoaExcluded({ client: c, display_name: c + " Chrome" })) && !m.eoaExcluded({ client: "Gmail.com", display_name: "Gmail.com Chrome" }));
    const rec = (n) => m.eoaRecommended({ display_name: n });
    t("default set: the agreed key clients only", ["Gmail App Pixel 8", "Gmail App Pixel 10", "iPhone 15", "iPhone 16", "iPhone 17", "Outlook App iPhone 13", "Apple Mail 16", "Outlook 2016", "Outlook 2019", "Outlook 2021", "Outlook Microsoft 365", "Gmail.com Chrome", "Outlook.com Chrome", "Yahoo.com Chrome"].every(rec));
    t("not in the default set: AOL, Edge/Firefox, Pro models, 120 dpi, Microsoft365.com", !["AOL.com Chrome", "Gmail.com Edge", "Yahoo.com Firefox", "iPhone 17 Pro ", "iPhone 15 Plus", "Outlook 2016 (120 dpi)", "Microsoft365.com Chrome", "Gmail App Pixel 6", "Outlook Office 365"].some(rec)); }
  { let n = 0;
    const P = (id, name, client, dev, cat) => ({ id, client, display_name: name, device: dev, category: cat, screenshot: IMG(id), thumbnail: IMG(id), completed: true });
    const all = [P("i16", "iPhone 16", "iPhone", "iOS 18", "Mobile"), P("i16d", "iPhone 16", "iPhone", "iOS 18 (Dark Mode)", "Mobile"), P("i16p", "iPhone 16 Pro", "iPhone", "iOS 18", "Mobile"), P("gmx", "GMX Chrome", "GMX", "Windows 10", "Web"), P("aol", "AOL.com Chrome", "AOL.com", "Windows 10", "Web")];
    const m = load(() => { n++; return Promise.resolve({ status: 200, json: { completed: false, response: { previews: all } } }); });
    await m.readEoaTest(5, 1, null);
    t("excluded clients never become proofs or picker entries", m.S.data.length === 4 && !m.S.data.some((x) => x.uid === "gmx") && !m.S.catalog.some((c) => /GMX/.test(c.key)));
    t("only the key clients are shown at first", Object.keys(m.pickIdSet()).sort().join() === "i16,i16d");
    t("the user is told more clients are ready under Email clients", m.banners.some((b) => /Showing 2 key clients\. 2 more are ready under Email clients/.test(b)));
    m.S.pickKeys = m.allKeys();
    t("choosing All in the picker shows every non-excluded client", Object.keys(m.pickIdSet()).length === 4); }
  { const m = load(() => {});
    m.buildCatalog([{ id: "a", display_name: "Apple Mail 16", device: "macOS  13", category: "Application" }, { id: "b", display_name: "Apple Mail 16", device: "macOS 13 (Dark Mode)", category: "Application" }]);
    t("light and dark pair up even when IO's label has double spaces", m.S.catalog.length === 1 && m.S.catalog[0].ids.length === 2 && m.S.catalog[0].recommended); }
  console.log(fail ? fail + " EOA CHECK(S) FAILED" : "ALL EOA CHECKS PASSED"); process.exit(fail ? 1 : 0);
})();
