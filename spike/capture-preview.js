// SPIKE (direct-preview): capture the rendered HTML InsiderOne's "Previewing As" produces.
// Paste into the browser DevTools console on a campaign's DESIGN screen
// (https://<panel>.inone.useinsider.com/email/<id>/design) and press Enter.
// It renders the editor's current (unsaved) content for one profile and downloads
// preview.html + preview-subject.txt. Nothing is saved to the campaign; nothing is sent.
(async () => {
  const vm = [...document.querySelectorAll("body *")].map((e) => e.__vue__).find(Boolean);
  const g = vm && vm.$root && vm.$root.$store && vm.$root.$store.getters;
  if (!g) return console.error("[spike] Editor state not found. Open the campaign's design screen first.");
  const html = g["EMAIL_LOCALIZATION_STORE/getTemplateHTML"];
  if (!html) return console.error("[spike] No template HTML in the editor.");
  // Same identity as Proofly's test send today: an email address with no profile behind it
  // (enter the Mailgun inbox address), so differences come from rendering, not from data.
  const email = prompt("Render as which email address? (use the Mailgun inbox address for the comparison)", "");
  if (!email) return;
  const b64 = (s) => btoa(unescape(encodeURIComponent(s || "")));
  const unb64 = (s) => { try { return decodeURIComponent(escape(atob(s || ""))); } catch (e) { return atob(s || ""); } };
  const body = {
    couponListId: 0,
    isLiquidSyntax: !!g["EMAIL_LOCALIZATION_STORE/getIsLiquidSyntax"],
    user: { identifierType: "em", identifierValue: email },
    subject: b64(g["EMAIL_LOCALIZATION_STORE/getMailSubject"] || (g["EMAIL_LOCALIZATION_STORE/getActiveVariation"] || {}).originalSubject || ""),
    preHeader: b64(g["EMAIL_LOCALIZATION_STORE/getMailPreHeaderText"] || ""),
    html: b64(html),
    plainText: g["EMAIL_LOCALIZATION_STORE/getPlainText"] || "",
    recommendationCampaignUrls: g["EMAIL_LOCALIZATION_STORE/getRecommendationUrls"] || {},
  };
  const r = await fetch("/newsletter/dynamic-content-preview/get-preview-content", {
    method: "POST", credentials: "include", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest",
      "X-CSRF-TOKEN": (document.querySelector('meta[name="csrf-token"]') || {}).content || "" },
  });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j || j.type === "error") return console.error("[spike] Preview failed:", r.status, j && j.message);
  const out = unb64(j.html), subject = unb64(j.subject), pre = unb64(j.preHeader);
  const save = (name, text, type) => { const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; a.click(); };
  save("preview.html", out, "text/html");
  save("preview-subject.txt", subject + "\n", "text/plain");
  console.log("[spike] Saved preview.html (" + (new Blob([out]).size / 1024).toFixed(1) + " KB). Subject:", subject,
    "| Preheader returned separately:", JSON.stringify(pre), "| Preheader text found inside the HTML:", !!pre && out.includes(pre),
    "| Unrendered Liquid left:", /\{\{|\{%/.test(out));
})();
