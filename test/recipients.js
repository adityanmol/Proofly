// Userscript recipient handling: keep only Mailgun for the send, then restore saved recipients.
const fs = require("fs"); const src = fs.readFileSync(require("path").resolve(process.argv[2] || "./proofly.user.js"), "utf8");
const code = src.slice(src.indexOf("  function recipientChips() {"), src.indexOf("  function onlyMailgunRecipient() {"));
const INBOX = "qa-new@previews.mailgun.net", OLD = "qa-old@previews.mailgun.net";
function setup() {
  const env = { store: { rememberEmailsList: JSON.stringify([INBOX, "Alice@Bluecore.com", "bob@client.com", OLD]) },
                chips: [INBOX, "alice@bluecore.com", "bob@client.com", OLD, "typed.today@bluecore.com"], timers: [] };
  const localStorage = { getItem: k => (k in env.store ? env.store[k] : null), setItem: (k, v) => { env.store[k] = String(v); } };
  const D = { querySelector: () => ({ checked: env.rememberOn !== false }), querySelectorAll: () => env.chips.map(a => ({ textContent: a, closest: () => ({ querySelector: () => ({ dispatchEvent: () => { env.chips = env.chips.filter(x => x !== a); } }) }) })) };
  env.api = new Function("D", "W", "S", "isVisible", "MouseEvent", "setTimeout", code + "; return { removeOtherRecipients, restoreRecipients };")(
    D, { localStorage }, { run: { id: "r1", inbox: INBOX } }, () => true, function () {}, f => env.timers.push(f));
  env.list = () => JSON.parse(env.store.rememberEmailsList);
  return env;
}
let fail = 0; const t = (n, c, extra) => { console.log((c ? "ok  " : "FAIL") + "  " + n + (extra ? "  " + extra : "")); if (!c) fail++; };
const want = [INBOX, "Alice@Bluecore.com", "bob@client.com", "typed.today@bluecore.com"];
let e = setup();
e.api.removeOtherRecipients();
t("before send: only the Mailgun chip is left", JSON.stringify(e.chips) === JSON.stringify([INBOX]));
e.store.rememberEmailsList = JSON.stringify([INBOX]);          // InsiderOne saves Mailgun-only on send
e.api.restoreRecipients();
t("right after send: saved list restored (+ typed address), old Mailgun dropped", JSON.stringify(e.list()) === JSON.stringify(want), JSON.stringify(e.list()));
e.store.rememberEmailsList = JSON.stringify([INBOX]);          // InsiderOne writes again a moment later
e.timers.forEach(f => f());
t("late InsiderOne overwrite is healed by the delayed re-merge", JSON.stringify(e.list()) === JSON.stringify(want), JSON.stringify(e.list()));
e = setup(); e.api.removeOtherRecipients(); e.api.removeOtherRecipients(); e.api.restoreRecipients();
t("pruning twice in one run keeps the first snapshot", JSON.stringify(e.list()) === JSON.stringify(want));
e = setup(); e.store.rememberEmailsList = "not json"; e.api.removeOtherRecipients(); e.api.restoreRecipients();
t("broken saved list doesn't crash; removed addresses still restored", e.list().includes("typed.today@bluecore.com"), JSON.stringify(e.list()));
e = setup(); e.rememberOn = false; e.api.removeOtherRecipients(); e.store.rememberEmailsList = JSON.stringify([INBOX]); e.api.restoreRecipients();
t("Remember unticked: saved list restored, typed address NOT added", JSON.stringify(e.list()) === JSON.stringify([INBOX, "Alice@Bluecore.com", "bob@client.com"]), JSON.stringify(e.list()));
process.exit(fail ? 1 : 0);
