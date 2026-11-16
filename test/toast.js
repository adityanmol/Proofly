// Userscript tag-guard toast: shows once per campaign/state, on blocked clicks, auto-hides.
const fs = require("fs"); const { JSDOM } = require("jsdom");
const src = fs.readFileSync(require("path").resolve(process.argv[2] || "./proofly.user.js"), "utf8");
const start = src.indexOf("  var TAG_RE = "); const end = src.indexOf("  // Block Launch/Save clicks while tagged");
const dom = new JSDOM(`<!doctype html><body><p>Subject</p><div><input type="text" id="subj" value="Fall sale"></div></body>`, { url: "https://x.inone.useinsider.com/email/51/design/editor" });
const W = dom.window, D = W.document;
const now = () => Date.now();
const subjectFieldEl = () => D.getElementById("subj");
const fieldTextOf = (ed) => ed ? ed.value : null;
const setFieldText = (ed, v) => { ed.value = v; return true; };
const S = { run: null };
let savedSubject = "Fall sale";
const fetchSaved = () => Promise.resolve({ localizations: [{ variations: [{ subject: savedSubject }] }] });
const api = new Function("W", "D", "S", "now", "subjectFieldEl", "fieldTextOf", "setFieldText", "fetchSaved", "setTimeout", "clearTimeout",
  src.slice(start, end) + "; return { G, paintGuard, checkLiveTag, checkSavedTag, guardRoute };")(W, D, S, now, subjectFieldEl, fieldTextOf, setFieldText, fetchSaved, W.setTimeout.bind(W), W.clearTimeout.bind(W));
const toast = () => D.getElementById("proofly-tag-guard");
let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
const tick = async () => { api.checkLiveTag(); api.checkSavedTag(); await new Promise(r => setTimeout(r, 5)); api.paintGuard(); };
(async () => {
  await tick(); t("clean subject: no toast", !toast());
  savedSubject = "Fall sale [Test IO-a1B2c3D4]"; await tick();
  t("saved subject tagged: toast appears (bottom-right)", !!toast() && toast().style.bottom === "20px" && /SAVED|saved subject/i.test(toast().textContent));
  t("field already clean: no Remove button, message says click Save", toast().querySelector(".pg-fix").style.display === "none" && /click Save/i.test(toast().textContent));
  toast().querySelector("button[aria-label=Dismiss]").click(); t("x dismisses it", !toast());
  await tick(); await tick(); t("doesn't keep popping back on every check (no 'continuously visible')", !toast());
  api.paintGuard(true); t("a blocked Save/Launch click shows it again", !!toast());
  savedSubject = "Fall sale"; await tick(); t("once the saved subject is clean, the toast goes away", !toast());
  D.getElementById("subj").value = "Fall sale [Test IO-zzzzzzzz]"; await tick();
  t("live field tagged: toast with a Remove tag button", !!toast() && toast().querySelector(".pg-fix").style.display !== "none");
  toast().querySelector(".pg-fix").click(); await tick();
  t("Remove tag strips it from the field and the toast clears", D.getElementById("subj").value === "Fall sale" && !toast());
  savedSubject = "Fall sale [Test IO-a1B2c3D4]"; await tick();
  await new Promise(r => setTimeout(r, 10200));
  t("auto-hides after 10 s", !toast());
  console.log(fail ? fail + " toast checks FAILED" : "ALL TOAST CHECKS PASSED"); process.exit(fail ? 1 : 0);
})();
