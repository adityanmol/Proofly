// Proxy security + concurrency tests. Run: npm test
// Uses a fake Mailgun on localhost; no real credentials or network.
const http = require("http");
const path = require("path");
const assert = require("assert");
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TESTS = []; const SHARES = {}; let SHARE_POSTS = 0; const BROKEN = new Set(); let REPROC_LEFT = 2;
const mg = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/v2/preview/tests") return res.end(JSON.stringify(TESTS));
  const m = u.pathname.match(/^\/v2\/preview\/tests\/([^/]+)(?:\/results\/([^/]+))?$/);
  if (m && !m[2]) return res.end(JSON.stringify({ subject: "x", completed: ["gmail_chr", "outlook16"], processing: [] }));
  const rp = u.pathname.match(/^\/v1\/preview\/tests\/([^/]+)\/results\/reprocess$/);
  if (rp && req.method === "PUT") { let bd = ""; req.on("data", (c) => bd += c); req.on("end", () => {
    let j; try { j = JSON.parse(bd); } catch (e) { res.statusCode = 400; return res.end('{"message":"Bad request"}'); }
    if (REPROC_LEFT <= 0) { res.statusCode = 400; return res.end('{"message":"limit"}'); }
    REPROC_LEFT--; const o = {}; (j.clients || []).forEach((c) => { o[c] = { success: true, remaining_reprocesses: REPROC_LEFT, regional: false, screenshot: { type: "resubmit", sent: 1794432544 } }; });
    res.end(JSON.stringify(o)); }); return; }
  const pub = u.pathname.match(/^\/v1\/preview\/sharing\/public\/([^/]+)$/);
  if (pub) { const rec = Object.values(SHARES).find((x) => x.url_uuid === pub[1]); if (rec && !BROKEN.has(rec.test_id)) return res.end(JSON.stringify({ subject: "x", date: 1, results: [] })); res.statusCode = 404; return res.end('{"error":"error getting test results"}'); }
  const sh = u.pathname.match(/^\/v1\/preview\/sharing(?:\/([^/]+))?$/);
  if (sh && req.method === "POST") { let b = ""; req.on("data", (c) => b += c); req.on("end", () => { const id = (JSON.parse(b || "{}").test_id); SHARES[id] = { test_id: id, url_uuid: "uuid-" + id + "-abcdef", url: "https://public.mailgun.com/email-preview/uuid-" + id + "-abcdef", enabled: true, expires_at: "2027-02-08T21:15:51Z" }; SHARE_POSTS++; res.end('{"message":"record created"}'); }); return; }
  if (sh && sh[1]) { if (SHARES[sh[1]]) return res.end(JSON.stringify(SHARES[sh[1]])); res.statusCode = 400; return res.end('{"message":"error getting sharing record"}'); }
  if (m && m[2]) return res.end(JSON.stringify({ [m[2]]: { client: "Gmail", os: "Win", screenshots: { default: "https://evil.example.com/a.png" } } }));
  res.statusCode = 404; res.end("{}");
}).listen(9071);
Object.assign(process.env, {
  MAILGUN_API_KEY: "k", SIGNING_SECRET: "s".repeat(40), MAILGUN_INBOX: "qa-x@previews.mailgun.net",
  PUBLIC_BASE_URL: "http://localhost:9072", MAILGUN_BASE: "http://127.0.0.1:9071", ALLOW_TEST_MAILGUN_BASE: "1",
  RUNS_PER_HOUR: "80", RATE_LIMIT_PER_MIN: "5000", LOCK_OPEN_SEC: "2",
});
const { app, _internals: I } = require(path.resolve(process.argv[2] || "./server.js"));
const srv = app.listen(9072);
const B = "http://127.0.0.1:9072";
const j = async (p, o) => { const r = await fetch(B + p, o); let b = null; try { b = await r.json(); } catch (e) {} return { s: r.status, b, h: r.headers }; };
const post = (p, body, tok) => j(p, { method: "POST", headers: Object.assign({ "content-type": "application/json" }, tok ? { authorization: "Bearer " + tok } : {}), body: JSON.stringify(body || {}) });
const auth = (t) => ({ headers: { authorization: "Bearer " + t } });
let seq = 0;
// Since v1.4.1 the script appends its run's marker (now "| IO-…") to the subject it sends;
// pass the run's marker so the delivered subject carries it, like a real send.
const deliver = (owner, subject, marker) => { const id = `t${owner}x${++seq}pad000`.replace(/[^A-Za-z0-9_-]/g, ""); TESTS.push({ id, subject: marker ? subject + " " + marker : subject, date: now() }); return id; };
const ownerOf = (testId) => testId.slice(1, testId.indexOf("x"));
let passed = 0; const ok = (name) => { passed++; console.log("  ok  " + name); };

(async () => {
  console.log("unit");
  const f = I.fragments("Hi {{ first_name }}, your Spring Sale starts now 🌸");
  assert(I.subjectMatches(f, "[TEST] Hi Aditya, your Spring Sale starts NOW"));
  assert(!I.subjectMatches(f, "Your Autumn Sale starts now"));
  assert(I.subjectMatches(I.fragments("{{a}} {{b}}"), "anything at all"));
  ok("subject matching ignores merge tags, rejects different text");
  const R = (subj) => ({ f: I.fragments(subj), t: I.hasTags(subj) });
  assert(I.conflicts(R("Weekly deals"), R("Acme weekly deals now")));
  assert(!I.conflicts(R("Weekly deals"), R("New arrivals today")));
  assert(I.conflicts(R("Hi"), R("This week only")));                         // "hi" is inside "this"
  assert(!I.conflicts(R("Hi"), R("Spring sale")));
  assert(I.conflicts(R(""), R("Anything")));                                  // empty matches everything
  assert(I.conflicts(R("{{ subject_line }}"), R("Spring sale")));             // all tags matches everything
  assert(I.conflicts(R("{{first_name}}, 50% off"), R("Spring sale")));        // personalised + short
  assert(!I.conflicts(R("{{first_name}}, your spring wardrobe is here"), R("Autumn boots arrive this week")));
  ok("conflict rules: overlap, empty, all-tag and short personalised subjects lock wider; specific ones don't");
  assert(I.imgHostAllowed("https://images.emailonacid.com/x.png"));
  assert(!I.imgHostAllowed("https://evil.example.com/x.png"));
  assert(!I.imgHostAllowed("http://images.emailonacid.com/x.png"));
  assert(!I.imgHostAllowed("https://images.emailonacid.com.evil.com/x.png"));
  ok("image host allowlist");

  console.log("access control");
  assert.equal((await j("/api/tests?sent_after=1")).s, 404); ok("no list-tests endpoint");
  assert.equal((await j("/api/tests/abcdef123")).s, 401); ok("test read needs a test token");
  assert.equal((await post("/api/runs", { partner: "../x", campaignId: "1", subject: "Hello there friends" })).s, 400); ok("bad partner rejected");
  const a = await post("/api/runs", { partner: "acme", campaignId: "11", subject: "Acme weekly deals" });
  const b = await post("/api/runs", { partner: "globex", campaignId: "22", subject: "Globex new arrivals" });
  assert.equal(a.s, 200); assert.equal(b.s, 200); assert.equal(a.b.inbox, "qa-x@previews.mailgun.net");
  ok("different subjects run in parallel");
  assert.deepEqual((await j(`/api/runs/${a.b.runId}/test`, auth(a.b.runToken))).b, { pending: true });
  TESTS.push({ id: "testOLD000", subject: "Acme weekly deals", date: now() - 600 });
  assert(/^\| IO-[A-Za-z0-9_-]{8}$/.test(a.b.marker) && a.b.marker !== b.b.marker); ok("each run gets its own random subject marker, format \"| IO-xxxxxxxx\"");
  const ga = deliver("G", "Globex new arrivals", b.b.marker), aa = deliver("A", "[Test] Acme weekly deals", a.b.marker);
  const ca = await j(`/api/runs/${a.b.runId}/test`, auth(a.b.runToken));
  const cb = await j(`/api/runs/${b.b.runId}/test`, auth(b.b.runToken));
  assert.equal(ca.b.testId, aa); assert.equal(cb.b.testId, ga); ok("each run claims its own email, older emails ignored");
  assert.equal((await j(`/api/runs/${b.b.runId}/test`, auth(a.b.runToken))).s, 401);
  assert.equal((await j(`/api/runs/${a.b.runId}/test`, auth(a.b.runToken.slice(0, -2) + "AA"))).s, 401);
  assert.equal((await j(`/api/tests/${aa}`, auth(a.b.runToken))).s, 401);
  assert.equal((await j(`/api/tests/${ga}`, auth(ca.b.testToken))).s, 401);
  assert.equal((await j(`/api/tests/testOLD000`, auth(ca.b.testToken))).s, 401);
  ok("tokens cannot be swapped, tampered or reused across tests");
  const st = await j(`/api/tests/${aa}`, auth(ca.b.testToken)); assert.equal(st.b.completed, 2);
  const cl = await j(`/api/tests/${aa}/clients`, auth(ca.b.testToken)); assert.equal(cl.b.clients.length, 2);
  const ip = new URL(cl.b.clients[0].full).search;
  assert.equal((await fetch(B + "/img" + ip)).status, 502);
  assert.equal((await fetch(B + "/img" + ip.replace("kind=full", "kind=thumb"))).status, 403);
  assert.equal((await fetch(B + "/img?test=..&client=x&kind=full&exp=9999999999&sig=a")).status, 400);
  ok("signed images: tamper refused, non-allowlisted host refused (SSRF guard)");
  assert.equal((await post(`/api/tests/${aa}/share`, {}, null)).s, 401);
  assert.equal((await post(`/api/tests/${aa}/share`, {}, cb.b.testToken)).s, 401);
  ok("a public link can only be created by the test's own token");
  const sh1 = await post(`/api/tests/${aa}/share`, {}, ca.b.testToken);
  assert.equal(sh1.s, 200); assert.equal(sh1.b.url, "https://public.mailgun.com/email-preview/uuid-" + aa + "-abcdef"); assert.equal(sh1.b.expiresAt, "2027-02-08T21:15:51.000Z");
  const sh2 = await post(`/api/tests/${aa}/share`, {}, ca.b.testToken);
  assert.equal(sh2.b.url, sh1.b.url); assert.equal(SHARE_POSTS, 1);
  ok("public link: https URL from Mailgun, reused on the second click (one share created)");
  BROKEN.add(ga);
  const shb = await post(`/api/tests/${ga}/share`, {}, cb.b.testToken);
  assert.equal(shb.s, 502); assert.equal(shb.b.error, "share_broken");
  ok("a link whose public page can't load the proofs is never handed out");
  assert.equal((await post(`/api/tests/${aa}/reprocess`, { clients: ["gmail_chr"] }, cb.b.testToken)).s, 401);
  ok("refresh needs the test's own token");
  assert.equal((await post(`/api/tests/${aa}/reprocess`, { clients: ["not_in_test"] }, ca.b.testToken)).s, 400);
  assert.equal((await post(`/api/tests/${aa}/reprocess`, { clients: ["../x"] }, ca.b.testToken)).s, 400);
  ok("refresh only accepts clients that belong to the test");
  const rp1 = await post(`/api/tests/${aa}/reprocess`, { clients: ["gmail_chr"] }, ca.b.testToken);
  assert.equal(rp1.s, 200); assert.equal(rp1.b.results.gmail_chr.ok, true); assert.equal(rp1.b.remaining, 1);
  ok("refresh one proof: success and remaining count passed through");
  await post(`/api/tests/${aa}/reprocess`, { clients: ["gmail_chr"] }, ca.b.testToken);
  const rp3 = await post(`/api/tests/${aa}/reprocess`, { clients: ["gmail_chr"] }, ca.b.testToken);
  assert.equal(rp3.s, 409); assert.equal(rp3.b.error, "reprocess_refused");
  ok("when Mailgun's limit is used up, the user gets a clear refusal");
  const stp = await j(`/api/tests/${aa}`, auth(ca.b.testToken)); assert(Array.isArray(stp.b.processingIds));
  ok("test status lists which clients are still processing");
  const sc = await fetch(B + "/proofly.user.js"); const txt = await sc.text();
  assert.equal(sc.status, 200); assert(!/[0-9a-f]{48}/.test(txt)); assert(!/@previews\.mailgun\.net"/.test(txt));
  assert.equal(sc.headers.get("x-content-type-options"), "nosniff"); ok("served script has no secrets");
  assert.equal((await j("/api/runs/x/test", { headers: { origin: "https://evil.com" } })).s, 403); ok("foreign browser origin refused");

  console.log("subject marker (v1.4.1)");
  const M1 = await post("/api/runs", { partner: "acme", campaignId: "500", subject: "Marker check campaign" });
  assert.equal(M1.s, 200);
  deliver("X", "Marker check campaign");                                   // sent straight to the inbox, no marker
  deliver("Y", "Marker check campaign", "| IO-AAAAAAAA");             // someone else's marker
  assert.deepEqual((await j(`/api/runs/${M1.b.runId}/test`, auth(M1.b.runToken))).b, { pending: true });
  ok("an email without this run's marker is never claimed, even with the same subject");
  const m1 = deliver("M", "Marker check campaign", M1.b.marker);
  assert.equal((await j(`/api/runs/${M1.b.runId}/test`, auth(M1.b.runToken))).b.testId, m1); ok("the email carrying this run's marker is claimed");
  const old = I.mint("run", { rid: "oldrunwithoutmarker1", partner: "acme", campaignId: "501", variation: "", f: ["old"], t: false, iat: now(), exp: now() + 600 });
  deliver("Z", "old", "| IO-BBBBBBBB");
  assert.deepEqual((await j(`/api/runs/oldrunwithoutmarker1/test`, auth(old))).b, { pending: true });
  ok("a run token from before v1.4.1 (no marker) never claims anything");

  console.log("same-subject lock");
  const S1 = "Teleflora Mother's Day bouquet launch";
  const A = await post("/api/runs", { partner: "tele", campaignId: "100", subject: S1 });
  const Bq = await post("/api/runs", { partner: "tele", campaignId: "100", subject: S1 });
  assert.equal(A.s, 200); assert.equal(Bq.s, 409); assert.equal(Bq.b.error, "busy"); ok("second user on the same campaign waits (409 busy)");
  const other = await post("/api/runs", { partner: "tele", campaignId: "101", subject: "Completely different subject" });
  assert.equal(other.s, 200); ok("unrelated campaign is not blocked");
  await post(`/api/runs/${A.b.runId}/sent`, {}, A.b.runToken);
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "100", subject: S1 })).s, 409); ok("still busy while A's email is in flight");
  const aId = deliver("A", S1, A.b.marker);
  const B2 = await post("/api/runs", { partner: "tele", campaignId: "100", subject: S1 });
  assert.equal(B2.s, 200); ok("B starts as soon as A's email arrives");
  const bId = deliver("B", S1, B2.b.marker);
  const gotB = await j(`/api/runs/${B2.b.runId}/test`, auth(B2.b.runToken));
  const gotA = await j(`/api/runs/${A.b.runId}/test`, auth(A.b.runToken));
  assert.equal(gotA.b.testId, aId); assert.equal(gotB.b.testId, bId); ok("A gets A's proofs and B gets B's, even when B polls first");
  const C = await post("/api/runs", { partner: "tele", campaignId: "100", subject: S1 });
  await post(`/api/runs/${C.b.runId}/cancel`, {}, C.b.runToken);
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "100", subject: S1 + " " })).s, 200); ok("closing the panel before sending frees the subject immediately");
  const S2 = "Abandoned dialog subject line";
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "102", subject: S2 })).s, 200);
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "102", subject: S2 })).s, 409);
  await sleep(3100);
  const D = await post("/api/runs", { partner: "tele", campaignId: "102", subject: S2 });
  assert.equal(D.s, 200); ok("a run whose panel stopped sending heartbeats releases the subject");
  const H = await post("/api/runs", { partner: "tele", campaignId: "103", subject: "Heartbeat keeps the hold" });
  for (let i = 0; i < 3; i++) { await sleep(1000); await post(`/api/runs/${H.b.runId}/hold`, {}, H.b.runToken); }
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "103", subject: "Heartbeat keeps the hold" })).s, 409); ok("heartbeats keep the hold while the user is still in the dialog");
  const S4 = "Laptop went to sleep mid test";
  const L0 = await post("/api/runs", { partner: "tele", campaignId: "104", subject: S4 });
  await sleep(3100);
  assert.deepEqual((await post(`/api/runs/${L0.b.runId}/hold`, {}, L0.b.runToken)).b, { ok: true });
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "104", subject: S4 })).s, 409);
  ok("waking up with nobody else in line takes the hold back");
  await post(`/api/runs/${L0.b.runId}/cancel`, {}, L0.b.runToken);
  const L1 = await post("/api/runs", { partner: "tele", campaignId: "104", subject: S4 });
  await sleep(3100);
  const L2 = await post("/api/runs", { partner: "tele", campaignId: "104", subject: S4 });
  assert.equal(L2.s, 200);
  assert.equal((await post(`/api/runs/${L1.b.runId}/hold`, {}, L1.b.runToken)).b.lost, true);
  ok("waking up after someone else took the subject tells the user not to send");
  assert.equal((await post(`/api/runs/${L1.b.runId}/sent`, {}, L1.b.runToken)).s, 409);
  assert.equal((await j(`/api/runs/${L1.b.runId}/test`, auth(L1.b.runToken))).s, 409);
  assert.equal((await j(`/api/runs/${L2.b.runId}/test`, auth(L2.b.runToken))).s, 409);
  ok("if they send anyway, BOTH overlapping runs are stopped, so neither can get the other's proofs");
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "104", subject: S4 })).s, 409);
  deliver("L", S4, L1.b.marker);
  const L3 = await post("/api/runs", { partner: "tele", campaignId: "104", subject: S4 });
  assert.equal(L3.s, 200);
  ok("the stray email is absorbed before anyone else can start, so it can never reach a later run");
  await post(`/api/runs/${L3.b.runId}/cancel`, {}, L3.b.runToken);
  const S5 = "Owner refresh after a fake send";
  const R1 = await post("/api/runs", { partner: "tele", campaignId: "105", subject: S5 });
  await post(`/api/runs/${R1.b.runId}/sent`, {}, R1.b.runToken);
  await post(`/api/runs/${R1.b.runId}/cancel`, { notSent: true }, R1.b.runToken);
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "105", subject: S5 })).s, 200); ok("Refresh after a dialog closed without sending releases the subject");

  console.log("short and empty subjects");
  const T1 = await post("/api/runs", { partner: "tele", campaignId: "300", subject: "Hi" });
  assert.equal(T1.s, 200); ok("a 2-letter subject is accepted");
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "301", subject: "This week" })).s, 409); ok("an overlapping subject waits");
  const SP = await post("/api/runs", { partner: "tele", campaignId: "302", subject: "Spring sale" });
  assert.equal(SP.s, 200); ok("an unrelated subject runs in parallel");
  await post(`/api/runs/${T1.b.runId}/sent`, {}, T1.b.runToken);
  const t1 = deliver("H", "[Test] Hi", T1.b.marker);
  assert.equal((await j(`/api/runs/${T1.b.runId}/test`, auth(T1.b.runToken))).b.testId, t1); ok("the short-subject run gets its own email");
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "303", subject: "{{ subject_line }}" })).s, 409); ok("an all-tag subject waits while any other run is open");
  await post(`/api/runs/${SP.b.runId}/cancel`, {}, SP.b.runToken);
  await sleep(3100); // let the other open runs left by earlier checks lapse
  const E1 = await post("/api/runs", { partner: "tele", campaignId: "303", subject: "{{ subject_line }}" });
  assert.equal(E1.s, 200); ok("an all-tag subject is accepted once nothing else is in flight");
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "304", subject: "Totally different words" })).s, 409); ok("while it is in flight, every other run waits");
  await post(`/api/runs/${E1.b.runId}/sent`, {}, E1.b.runToken);
  const e1 = deliver("E", "Aditya, your picks", E1.b.marker);
  assert.equal((await j(`/api/runs/${E1.b.runId}/test`, auth(E1.b.runToken))).b.testId, e1); ok("the all-tag run gets its own email, then others proceed");
  assert.equal((await post("/api/runs", { partner: "tele", campaignId: "304", subject: "Totally different words" })).s, 200);

  console.log("your own earlier run");
  const CID = "ab".repeat(16), CID2 = "cd".repeat(16);
  const S6 = "Own run should not block me";
  const O1 = await post("/api/runs", { partner: "tele", campaignId: "400", subject: S6, clientId: CID });
  assert.equal(O1.s, 200);
  const O2 = await post("/api/runs", { partner: "tele", campaignId: "400", subject: S6, clientId: CID });
  assert.equal(O2.s, 200); ok("reopening after the page reloaded replaces your own unsent run instead of waiting");
  assert.equal((await j(`/api/runs/${O1.b.runId}/test`, auth(O1.b.runToken))).s, 409); ok("the replaced run can't be used any more");
  await post(`/api/runs/${O2.b.runId}/sent`, {}, O2.b.runToken);
  const O3 = await post("/api/runs", { partner: "tele", campaignId: "400", subject: S6, clientId: CID });
  assert.equal(O3.s, 409); assert.equal(O3.b.yours, true); assert.equal(O3.b.runId, O2.b.runId);
  ok("after sending, clicking again picks up your own email instead of queueing");
  const O4 = await post("/api/runs", { partner: "tele", campaignId: "400", subject: S6, clientId: CID2 });
  assert.equal(O4.s, 409); assert.equal(O4.b.yours, false); assert(!O4.b.runToken);
  ok("someone else still waits, and never gets your run");
  const o2 = deliver("O", "[Test] " + S6, O2.b.marker);
  assert.equal((await j(`/api/runs/${O3.b.runId}/test`, auth(O3.b.runToken))).b.testId, o2); ok("the picked-up run gets your own proofs");

  console.log("10 users, same campaign, random timing");
  const S3 = "Spring sale: 20% off everything";
  const users = Array.from({ length: 10 }, (_, i) => ({ name: "U" + i, state: "start" }));
  let guard = 0;
  while (users.some((u) => u.state !== "done") && guard++ < 2000) {
    const u = users[Math.floor(Math.random() * users.length)];
    if (u.state === "start") {
      const r = await post("/api/runs", { partner: "tele", campaignId: "200", subject: S3 });
      if (r.s === 200) { u.run = r.b; u.state = Math.random() < 0.5 ? "sent" : "opened"; if (u.state === "sent") await post(`/api/runs/${u.run.runId}/sent`, {}, u.run.runToken); }
      else assert.equal(r.s, 409);
    } else if (u.state === "opened") {
      if (Math.random() < 0.5) { await post(`/api/runs/${u.run.runId}/hold`, {}, u.run.runToken); continue; }
      const r = await post(`/api/runs/${u.run.runId}/sent`, {}, u.run.runToken);
      u.state = r.s === 200 ? "sent" : "start";
    } else if (u.state === "sent") {
      if (Math.random() < 0.5) { u.mine = deliver(u.name, "[Test] " + S3, u.run.marker); u.state = "delivered"; }
    } else if (u.state === "delivered") {
      const r = await j(`/api/runs/${u.run.runId}/test`, auth(u.run.runToken));
      if (r.b && r.b.testId) { u.got = r.b.testId; u.state = "done"; }
    }
  }
  assert(users.every((u) => u.state === "done"), "all users finished");
  users.forEach((u) => assert.equal(ownerOf(u.got), u.name, `${u.name} got ${u.got}`));
  assert.equal(new Set(users.map((u) => u.got)).size, 10);
  ok("all 10 users got their own proofs, no swaps, no duplicates");

  console.log("rate limit");
  let last, n = 0; do { last = await post("/api/runs", { partner: "rl", campaignId: String(++n), subject: "Rate limit check number " + n + " words" }); } while (last.s === 200 && n < 100);
  assert.equal(last.s, 429); ok("run creation is rate limited per IP");

  console.log(`ALL ${passed} CHECKS PASSED`);
  srv.close(); mg.close(); process.exit(0);
})().catch((e) => { console.error("FAILED:", e); process.exit(1); });
