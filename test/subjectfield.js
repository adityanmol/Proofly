// Userscript: find the Subject editor in both modes, append the "| IO-…" tag, restore it.
const fs = require("fs"); const path = require("path"); const { JSDOM } = require("jsdom");
const src = fs.readFileSync(path.resolve(process.argv[2] || "./proofly.user.js"), "utf8");
// From the Subject finder through restoreSubject() (the end of that function).
const from = src.indexOf("  var SUBJ_EDIT = "), rs = src.indexOf("  function restoreSubject(run) {");
const code = src.slice(from, src.indexOf("\n  }\n", rs) + 4);
function load(html) {
  const dom = new JSDOM("<!doctype html><body>" + html + "</body>", { pretendToBeVisual: true });
  const W = dom.window, D = W.document;
  W.HTMLElement.prototype.getBoundingClientRect = function () { return this.classList && this.classList.contains("hidden-ta") ? { width: 0, height: 0 } : { width: 100, height: 20 }; };   // visible unless marked hidden
  const api = new Function("W", "D", "HTMLInputElement", "HTMLTextAreaElement", "InputEvent", "Event",
    "function isVisible(el){ var r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; }\n" + code + "; return { subjectFieldEl, fieldTextOf, setFieldText, injectMarker, restoreSubject };")(W, D, W.HTMLInputElement, W.HTMLTextAreaElement, W.InputEvent, W.Event);
  return { D, api };
}
let fail = 0, n = 0; const t = (name, c) => { n++; console.log((c ? "ok  " : "FAIL") + "  " + name); if (!c) fail++; };
const MK = "| IO-a1B2c3D4";
const cases = [
  ["Liquid ON: CodeMirror under \"Subject\"", '<p>Subject</p><div id="subject-code"><div id="subject-code-editor"><div class="cm-content" contenteditable="true">Fall sale</div></div></div><p>Preheader</p><div id="pre-header-code-editor"><div class="cm-content" contenteditable="true">pre</div></div>', "cm-content"],
  ["Liquid OFF: plain input, label \"Subject Line *\"", '<label>Subject Line *</label><div><div><input type="text" value="Fall sale"></div></div><label>Preheader</label><div><input type="text" value="pre"></div>', "INPUT"],
  ["Liquid OFF: input without a type attribute", '<span>Subject</span><div><input value="Fall sale"></div>', "INPUT"],
  ["Liquid OFF: contenteditable rich field", '<p>Subject</p><div class="rich"><div contenteditable="true">Fall sale</div></div>', "DIV"],
  ["Liquid OFF (real InsiderOne layout): plaintext-only editor + hidden textarea", '<p>Subject and Preheader</p><fieldset id="subject-container"><label data-testid="subject-label"><span>Subject</span></label><div data-testid="subject-input-area"><fieldset data-testid="subject-0-wrapper" style="display:none"><textarea id="subject-0" class="hidden-ta">Fall sale</textarea></fieldset><div class="editor"><div id="subject-0-attribute" contenteditable="plaintext-only">Fall sale</div></div></div></fieldset><fieldset id="pre-header-container"><div contenteditable="plaintext-only" id="pre-header-0-attribute">pre</div></fieldset>', "DIV"],
  ["Liquid OFF: textarea found by test id, no label", '<div data-testid="subject-input-wrapper"><textarea>Fall sale</textarea></div><div data-testid="preheader-input"><textarea>pre</textarea></div>', "TEXTAREA"],
  ["Preheader listed FIRST is never picked", '<div data-testid="preheader-input"><input type="text" value="pre"></div><div id="subject-field"><input type="text" value="Fall sale"></div>', "INPUT"],
];
for (const [name, html, want] of cases) {
  const { api } = load(html);
  const ed = api.subjectFieldEl();
  const found = !!ed && (want === "cm-content" ? ed.className === "cm-content" : ed.tagName === want) && api.fieldTextOf(ed) === "Fall sale";
  t(name + ": finds the Subject (not the preheader)", found);
  if (!found) continue;
  const run = { marker: MK };
  const ok1 = api.injectMarker(run);
  t(name + ": tag appended as \"Fall sale | IO-…\"", ok1 && run.marked && api.fieldTextOf(ed) === "Fall sale " + MK);
  api.restoreSubject(run);
  t(name + ": subject restored exactly", api.fieldTextOf(ed) === "Fall sale");
}
{ const { api } = load('<p>Subject</p><div><input type="text" value=""></div>'); const run = { marker: MK };
  t("empty subject: tag becomes the whole subject, then restored to empty", api.injectMarker(run) && api.fieldTextOf(api.subjectFieldEl()) === MK && (api.restoreSubject(run), api.fieldTextOf(api.subjectFieldEl()) === "")); }
{ const { api } = load('<p>Body</p><div><input type="text" value="x"></div>'); const run = { marker: MK };
  t("no Subject field on the page: refuses to tag (no guessing)", api.subjectFieldEl() === null && api.injectMarker(run) === false && run.marked === false); }
console.log(fail ? `${fail} of ${n} subject-field checks FAILED` : `ALL ${n} SUBJECT-FIELD CHECKS PASSED`);
process.exit(fail ? 1 : 0);
