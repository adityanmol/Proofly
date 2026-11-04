const http = require("http");
const assert = require("assert");
const now = () => Math.floor(Date.now() / 1000);
const TESTS = [];
const mg = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x");
  res.setHeader("content-type", "application/json");
  if (u.pathname === "/v2/preview/tests") return res.end(JSON.stringify(TESTS));
  const m = u.pathname.match(/^\/v2\/preview\/tests\/([^/]+)(?:\/results\/([^/]+))?$/);
  if (m && !m[2]) return res.end(JSON.stringify({ subject: "x", completed: ["gmail_chr", "outlook16"], processing: [] }));
  if (m && m[2]) return res.end(JSON.stringify({ [m[2]]: { client: "Gmail", os: "Win", screenshots: { default: "https://evil.example.com/a.png" } } }));
  res.statusCode = 404; res.end("{}");
}).listen(9071);
Object.assign(process.env, { MAILGUN_API_KEY: "k", SIGNING_SECRET: "s".repeat(40), MAILGUN_INBOX: "qa-x@previews.mailgun.net", PUBLIC_BASE_URL: "http://localhost:9072", MAILGUN_BASE: "http://127.0.0.1:9071", ALLOW_TEST_MAILGUN_BASE: "1", RUNS_PER_HOUR: "5" });
const { app, _internals: I } = require(require("path").resolve(process.argv[2] || "./server.js"));
const srv = app.listen(9072);
const B = "http://127.0.0.1:9072";
const j = async (p, o) => { const r = await fetch(B + p, o); let b = null; try { b = await r.json(); } catch (e) {} return { s: r.status, b, h: r.headers }; };
const post = (p, body) => j(p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
(async () => {
  // unit: subject matching
  const f = I.fragments("Hi {{ first_name }}, your Spring Sale starts now 🌸");
  assert(I.subjectMatches(f, "[TEST] Hi Aditya, your Spring Sale starts NOW"));
  assert(!I.subjectMatches(f, "Your Autumn Sale starts now"));
  assert(I.literalChars(I.fragments("{{a}} {{b}}")) < 6);
  assert(I.imgHostAllowed("https://images.emailonacid.com/x.png"));
  assert(!I.imgHostAllowed("https://evil.example.com/x.png"));
  assert(!I.imgHostAllowed("http://images.emailonacid.com/x.png"));
  assert(!I.imgHostAllowed("https://images.emailonacid.com.evil.com/x.png"));
  // old public endpoints are gone
  assert.equal((await j("/api/tests?sent_after=1")).s, 404);
  assert.equal((await j("/api/tests/abcdef123")).s, 401);
  // bad input
  assert.equal((await post("/api/runs", { partner: "../x", campaignId: "1", subject: "Hello there friends" })).s, 400);
  assert.equal((await post("/api/runs", { partner: "acme", campaignId: "12", subject: "{{x}}" })).s, 422);
  // two users, two partners, same minute
  const a = await post("/api/runs", { partner: "acme", campaignId: "11", subject: "Acme weekly deals", userId: "42" });
  const b = await post("/api/runs", { partner: "globex", campaignId: "22", subject: "Globex new arrivals" });
  assert.equal(a.s, 200); assert.equal(a.b.inbox, "qa-x@previews.mailgun.net");
  const auth = (t) => ({ headers: { authorization: "Bearer " + t } });
  assert.deepEqual((await j(`/api/runs/${a.b.runId}/test`, auth(a.b.runToken))).b, { pending: true });
  TESTS.push({ id: "testOLD000", subject: "Acme weekly deals", date: now() - 600 });   // before the run: ignored
  TESTS.push({ id: "testGLOBEX1", subject: "Globex new arrivals", date: now() });
  TESTS.push({ id: "testACME001", subject: "[Test] Acme weekly deals", date: now() });
  const ca = await j(`/api/runs/${a.b.runId}/test`, auth(a.b.runToken));
  const cb = await j(`/api/runs/${b.b.runId}/test`, auth(b.b.runToken));
  assert.equal(ca.b.testId, "testACME001"); assert.equal(cb.b.testId, "testGLOBEX1");
  // run token of A cannot claim on B's run id; tampered token rejected
  assert.equal((await j(`/api/runs/${b.b.runId}/test`, auth(a.b.runToken))).s, 401);
  assert.equal((await j(`/api/runs/${a.b.runId}/test`, auth(a.b.runToken.slice(0, -2) + "AA"))).s, 401);
  // a run token is not a test token, and A cannot read B's test
  assert.equal((await j(`/api/tests/${ca.b.testId}`, auth(a.b.runToken))).s, 401);
  assert.equal((await j(`/api/tests/${cb.b.testId}`, auth(ca.b.testToken))).s, 401);
  assert.equal((await j(`/api/tests/testOLD000`, auth(ca.b.testToken))).s, 401);
  // a third run with the same subject cannot steal A's already-claimed test
  const c = await post("/api/runs", { partner: "acme", campaignId: "11", subject: "Acme weekly deals" });
  assert.deepEqual((await j(`/api/runs/${c.b.runId}/test`, auth(c.b.runToken))).b, { pending: true });
  // A reads its own test
  const st = await j(`/api/tests/${ca.b.testId}`, auth(ca.b.testToken)); assert.equal(st.s, 200); assert.equal(st.b.completed, 2);
  const cl = await j(`/api/tests/${ca.b.testId}/clients`, auth(ca.b.testToken)); assert.equal(cl.s, 200); assert.equal(cl.b.clients.length, 2);
  const img = cl.b.clients[0].full; assert(img.startsWith("http://localhost:9072/img?"));
  const ip = new URL(img).search;
  // signed image: host not on allowlist is refused (SSRF guard); tampering refused
  assert.equal((await fetch(B + "/img" + ip)).status, 502);
  assert.equal((await fetch(B + "/img" + ip.replace("kind=full", "kind=thumb"))).status, 403);
  assert.equal((await fetch(B + "/img?test=..&client=x&kind=full&exp=9999999999&sig=a")).status, 400);
  // script served, no secrets in it; security headers present
  const sc = await fetch(B + "/proofly.user.js"); const txt = await sc.text();
  assert.equal(sc.status, 200); assert(!/[0-9a-f]{48}/.test(txt)); assert(!/@previews\.mailgun\.net"/.test(txt));
  assert.equal(sc.headers.get("x-content-type-options"), "nosniff");
  // CORS: foreign origin refused
  assert.equal((await j("/api/runs/x/test", { headers: { origin: "https://evil.com" } })).s, 403);
  // run creation is rate limited (5/h in this test)
  let last; for (let i = 0; i < 4; i++) last = await post("/api/runs", { partner: "acme", campaignId: "1", subject: "Rate limit check" });
  assert.equal(last.s, 429);
  console.log("ALL SMOKE TESTS PASSED");
  srv.close(); mg.close(); process.exit(0);
})().catch((e) => { console.error("FAILED:", e); process.exit(1); });
