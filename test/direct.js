// v1.8.0 direct preview: the proxy creates the Mailgun test from rendered HTML, renders
// only the clients in clients.json, and enforces the credit limits. Fake Mailgun on localhost.
const http = require("http"); const path = require("path"); const fs = require("fs");
const CREATED = []; let CREATE_STATUS = 200;
const mg = http.createServer((req, res) => {
  const u = new URL(req.url, "http://x"); res.setHeader("content-type", "application/json");
  if (u.pathname === "/v2/preview/tests" && req.method === "POST") {
    let b = ""; req.on("data", (c) => b += c); req.on("end", () => {
      if (CREATE_STATUS !== 200) { res.statusCode = CREATE_STATUS; return res.end('{"Reason":"no"}'); }
      const j = JSON.parse(b); const id = "T" + (CREATED.length + 1) + "abcdefgh"; CREATED.push(Object.assign({ id, auth: req.headers.authorization }, j));
      res.end(JSON.stringify({ id }));
    }); return;
  }
  const m = u.pathname.match(/^\/v2\/preview\/tests\/([^/]+)$/);
  if (m) { const t = CREATED.find((x) => x.id === m[1]); return res.end(JSON.stringify({ subject: t ? t.subject : "", completed: t ? t.clients : [], processing: [] })); }
  const r = u.pathname.match(/^\/v2\/preview\/tests\/([^/]+)\/results\/([^/]+)$/);
  if (r) return res.end(JSON.stringify({ [r[2]]: { client: r[2], os: /dm/.test(r[2]) ? "Dark Mode" : "Light", screenshots: { default: "https://images.emailonacid.com/x.png" } } }));
  res.statusCode = 404; res.end("{}");
}).listen(0, () => {
  Object.assign(process.env, { MAILGUN_API_KEY: "k", SIGNING_SECRET: "s".repeat(40), MAILGUN_INBOX: "qa-x@previews.mailgun.net",
    PUBLIC_BASE_URL: "http://localhost:1", MAILGUN_BASE: "http://127.0.0.1:" + mg.address().port, ALLOW_TEST_MAILGUN_BASE: "1",
    RUNS_PER_HOUR: "12", RATE_LIMIT_PER_MIN: "5000", MAX_TESTS_PER_DAY: "9", MAX_HTML_BYTES: "200000" });
  const { app } = require(path.resolve(process.argv[2] || "./server.js"));
  const cl = JSON.parse(fs.readFileSync(path.join(path.dirname(path.resolve(process.argv[2] || "./server.js")), "clients.json"), "utf8"));
  const srv = app.listen(0, async () => {
    const B = "http://127.0.0.1:" + srv.address().port;
    const call = async (p, body, tok, method) => { const r = await fetch(B + p, { method: method || "POST", headers: Object.assign({ "content-type": "application/json" }, tok ? { authorization: "Bearer " + tok } : {}), body: body ? JSON.stringify(body) : undefined }); let j = null; try { j = await r.json(); } catch (e) {} return { s: r.status, b: j }; };
    let fail = 0; const t = (n, c) => { console.log((c ? "ok  " : "FAIL") + "  " + n); if (!c) fail++; };
    const html = "<html><body><table><tr><td>Hi Aditya</td></tr></table></body></html>";
    const good = { partner: "teleflorapartnertest", campaignId: "51", variation: "87558", subject: "Spring sale\r\nnow", html, profile: "customer" };

    const a = await call("/api/previews", good);
    t("creates a preview and returns a test token straight away", a.s === 200 && a.b.testId === CREATED[0].id && !!a.b.testToken);
    t("Mailgun is asked for exactly the 34 default clients", JSON.stringify(CREATED[0].clients) === JSON.stringify(cl.default.map((c) => c.id)) && CREATED[0].clients.length === 34);
    t("the HTML and a one-line subject are sent; the key stays server-side", CREATED[0].html === html && CREATED[0].subject === "Spring sale now" && /^Basic /.test(CREATED[0].auth));
    t("no light client is rendered without its dark version (where Mailgun has one)", cl.default.every((c) => { const d = c.id.replace(/-lm_/, "-dm_").replace(/_lm(_|$)/, "_dm$1"); const has = cl.default.concat(cl.more).some((x) => x.id === d); return d === c.id || !has || cl.default.some((x) => x.id === d); }));
    const st = await call("/api/tests/" + a.b.testId, null, a.b.testToken, "GET");
    t("the normal read endpoints accept the new test token", st.s === 200 && st.b.completed === 34);
    const cls = await call("/api/tests/" + a.b.testId + "/clients", null, a.b.testToken, "GET");
    t("proofs come back as signed image links", cls.s === 200 && cls.b.total === 34 && /\/img\?/.test(cls.b.clients[0].full));
    const other = await call("/api/tests/" + a.b.testId, null, "x.y", "GET");
    t("another token cannot read it", other.s === 401);

    const m1 = await call("/api/tests/" + a.b.testId + "/more", { subject: good.subject, html }, a.b.testToken);
    t("'All clients' renders only the 16 extra clients as a second test", m1.s === 200 && CREATED.length === 2 && JSON.stringify(CREATED[1].clients) === JSON.stringify(cl.more.map((c) => c.id)) && CREATED[1].clients.length === 16);
    const m2 = await call("/api/tests/" + a.b.testId + "/more", { subject: good.subject, html }, a.b.testToken);
    t("asking again renders nothing new (no new credits)", m2.s === 200 && m2.b.testId === null && CREATED.length === 2);
    const mr = await call("/api/tests/" + m1.b.testId + "/clients", null, m1.b.testToken, "GET");
    t("the extra test is readable with its own token", mr.s === 200 && mr.b.total === 16);

    // v1.8.1: the user's own client selection
    const pick = await call("/api/previews", Object.assign({}, good, { clients: ["iphone17_26", "outlook16_win10", "not_a_client", "../x"] }));
    const sent = CREATED[CREATED.length - 1].clients;
    t("a chosen client list is honoured, light+dark kept together, unknown ids dropped", pick.s === 200 && JSON.stringify(sent) === JSON.stringify(["iphone17_26", "iphone17_26_dm", "outlook16_win10"]));
    const add1 = await call("/api/tests/" + pick.b.testId + "/add", { subject: good.subject, html, clients: ["iphone17_26", "olk_win_lm_dt"] }, pick.b.testToken);
    t("adding clients renders ONLY the new ones (no client charged twice)", add1.s === 200 && JSON.stringify(CREATED[CREATED.length - 1].clients) === JSON.stringify(["olk_win_lm_dt", "olk_win_dm_dt"]));
    const before = CREATED.length;
    const add2 = await call("/api/tests/" + add1.b.testId + "/add", { subject: good.subject, html, clients: ["olk_win_dm_dt", "iphone17_26_dm"] }, add1.b.testToken);
    t("adding clients that are already rendered creates no test", add2.s === 200 && add2.b.testId === null && CREATED.length === before);
    t("an empty selection is refused", (await call("/api/previews", Object.assign({}, good, { clients: ["nope"] }))).s === 400);
    const cat = await (await fetch(B + "/api/clients")).json();
    t("/api/clients lists the 27 picker entries (18 recommended), each light+dark together", cat.clients.length === 27 && cat.clients.filter((c) => c.recommended).length === 18 && cat.clients.every((c) => c.ids.length >= 1 && c.ids.length <= 2));
    t("refuses non-HTML", (await call("/api/previews", Object.assign({}, good, { html: "just text" }))).s === 400);
    t("refuses HTML over MAX_HTML_BYTES", (await call("/api/previews", Object.assign({}, good, { html: "<html><body>" + "x".repeat(210000) + "</body></html>" }))).s === 400);
    t("refuses a bad partner or campaign id", (await call("/api/previews", Object.assign({}, good, { partner: "../x" }))).s === 400 && (await call("/api/previews", Object.assign({}, good, { campaignId: "1a" }))).s === 400);
    CREATE_STATUS = 403;
    const f = await call("/api/previews", good);
    t("a key without create rights gives a clear error", f.s === 502 && f.b.error === "create_not_allowed");
    CREATE_STATUS = 200;
    let capped = null; for (let i = 0; i < 6 && !capped; i++) { const r = await call("/api/previews", good); if (r.s === 429) capped = r.b; }
    t("daily cap stops new previews (credits can't run away)", capped && (capped.error === "daily_cap" || capped.error === "rate_limited") && CREATED.length <= 9);
    const h = await (await fetch(B + "/health")).json();
    t("/health reports direct preview and the client counts", h.directPreview === true && h.clients.default === 34 && h.clients.more === 16);
    console.log(fail ? fail + " DIRECT-PREVIEW CHECKS FAILED" : "ALL DIRECT-PREVIEW CHECKS PASSED");
    srv.close(); mg.close(); process.exit(fail ? 1 : 0);
  });
});
