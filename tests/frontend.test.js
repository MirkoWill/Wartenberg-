// Browser-Tests der App (Chromium über Playwright). Start: node tests/frontend.test.js
// Das Backend (Google Apps Script) und die Abfahrts-API werden nachgebildet.
const fs = require("fs");
const os = require("os");
const path = require("path");
const { PIN, PIN_HASH, check, summary, startServer, launch, newContext, newPage, acceptConsent } = require("./helpers");

const STAFF = "a".repeat(40);
const ADMIN = "b".repeat(40);
const LEAD = "c".repeat(40);
const FIT = "d".repeat(40);
const AREAS = [
  { code: "TH_LIND6", ort: "Treppenhaus Lindenberger Str. 6", bereich: "Aufgang", aufgang: "lind6", activity: "Treppenhausreinigung" },
  { code: "MUELL", ort: "Müllplatz (außen)", bereich: "Außen", aufgang: "", activity: "Müllplatzreinigung" },
];
const ACTIVITIES = ["Treppenhausreinigung", "Fensterreinigung Aufgang", "Müllplatzreinigung", "Kontrollgang"];

/** Standard-Backend: prüft PIN/Token wie das echte Backend und antwortet plausibel. */
function fakeBackend(state = {}) {
  return (d) => {
    const staff = { [STAFF]: { name: "Nr. 100", role: "Hausmeister" }, [ADMIN]: { name: "Nr. 007", role: "Verwaltung", fitness: true }, [LEAD]: { name: "Nr. 001", role: "Leitung" },
      [FIT]: { name: "Nr. 010", role: "Fitness", fitness: true } }[d.token];
    if (["fitnessOverview", "fitnessBook", "fitnessCancel"].includes(d.action)) {
      if (!staff || !staff.fitness) return { ok: false, error: "Kein Zugang zum Fitnessraum.", code: "staff" };
      (state.fitCalls = state.fitCalls || []).push(d);
      const f = state.fitness || { ok: true, me: "010", weeklyGoal: 2, upcoming: [], mine: [], members: [] };
      if (d.action === "fitnessBook") { const s = new Date(`${d.date}T${d.time}`); f.mine = [{ id: "F-NEW", start: s.toISOString(), end: new Date(s.getTime() + d.minutes * 60000).toISOString(), past: false }]; state.fitness = f; return state.fitBookAbort ? "abort" : { ok: true, id: "F-NEW" }; }
      if (d.action === "fitnessCancel") { f.mine = f.mine.filter((b) => b.id !== d.id); return { ok: true }; }
      return f;
    }
    if (["hmLogin", "logCleaning", "getTasks", "completeTask", "submitStaffDefect", "adminOverview", "adminUpdateTask", "adminNewsSave", "adminNewsEnd", "adminPollSave", "adminPollEnd"].includes(d.action)) {
      if (!staff) return { ok: false, error: "Kein gültiger Zugang", code: "staff" };
      if (state.offline && d.action === "logCleaning") return "abort";
      if (d.action === "hmLogin") return { ok: true, user: staff, areas: AREAS, activities: ACTIVITIES, plan: state.plan || null, ntfy: ["Verwaltung", "Leitung"].includes(staff.role) ? "wk007-" + "a".repeat(32) : "" };
      if (d.action === "ntfyTest") return { ok: true };
      if (d.action === "getTasks" && staff.role === "Fitness") state.tasksAsked = true;
      if (d.action === "getTasks") return state.hangTasks ? null : { ok: true, tasks: state.tasks || [] };
      if (d.action === "completeTask") { state.tasks = (state.tasks || []).filter((t) => t.id !== d.id); return { ok: true }; }
      if (d.action === "submitStaffDefect") return { ok: true, id: "M-260924-ABCD", owner: staff.role === "Verwaltung" && d.owner ? d.owner : "Verwaltung" };
      if (["adminOverview", "adminUpdateTask", "adminNewsSave", "adminNewsEnd", "adminPollSave", "adminPollEnd"].includes(d.action)) {
        if (staff.role === "Hausmeister") return { ok: false, error: "Nur für Verwaltung und Leitung.", code: "staff" };
        if (staff.role === "Leitung" && state.leadOverview && d.action === "adminOverview") return state.leadOverview;
        if (["adminUpdateTask", "adminNewsSave", "adminNewsEnd", "adminPollSave", "adminPollEnd"].includes(d.action)) { (state.updates = state.updates || []).push(d); return { ok: true }; }
        return state.overview || { ok: true, kpi: { open: 0, overdue: 0, dueSoon: 0, avgReactHours: null, avgLeadDays: null, slaQuote: null, closed90: 0, cleaningQuote: null, errors24: 0 }, months: [], perEntrance: {}, tasks: [] };
      }
      return { ok: true };
    }
    if (d.action === "pushInbox") { const item = (state.inbox || []).shift() || null; return { ok: true, item }; }
    const pin = state.pin || PIN;
    if (d.pin !== pin && !staff) return { ok: false, error: "PIN ungültig", code: "pin" };
    if (d.action === "news") return { ok: true, items: state.news || [], care: state.care || null, weather: state.weather || null, polls: state.polls || [] };
    if (d.action === "vote") { const p = (state.polls || []).find((x) => x.id === d.pollId); return { ok: true, results: p ? p.options.map((_, i) => (i === d.option ? 1 : 0)) : null }; }
    if (d.action === "status") return { ok: true, items: [] };
    if (d.action === "pushKey") return { ok: true, key: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url") };
    if (d.action === "pushSubscribe") return { ok: true, id: "a".repeat(40), group: staff ? staff.role : "Bewohner", key: "x" };
    if (d.action === "pushUnsubscribe") return { ok: true };
    return { ok: true, id: d.action === "submitMeterReadings" ? "E-260924-ABCD" : "T-260924-ABCD", count: 1 };
  };
}

/** Kamera-Attrappe: Video (Y4M) mit einem QR-Code, den der Scanner lesen muss. */
function makeQrVideo(text) {
  global.window = global.window || {};
  const qrcode = require("../vendor/qrcode-generator.js");
  const qr = qrcode(0, "M"); qr.addData(text); qr.make();
  const n = qr.getModuleCount(), W = 640, H = 480, cell = Math.floor(380 / (n + 8));
  const size = cell * (n + 8), ox = (W - size) >> 1, oy = (H - size) >> 1;
  const Y = Buffer.alloc(W * H, 235);
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c))
    for (let y = 0; y < cell; y++) for (let x = 0; x < cell; x++) Y[(oy + (r + 4) * cell + y) * W + ox + (c + 4) * cell + x] = 16;
  const UV = Buffer.alloc((W / 2) * (H / 2), 128);
  const parts = [Buffer.from(`YUV4MPEG2 W${W} H${H} F10:1 Ip A1:1 C420jpeg\n`)];
  for (let i = 0; i < 15; i++) parts.push(Buffer.from("FRAME\n"), Y, UV, UV);
  const file = path.join(os.tmpdir(), `mieterapp-qr-${process.pid}.y4m`);
  fs.writeFileSync(file, Buffer.concat(parts));
  return file;
}

(async () => {
  const { server, base } = await startServer();
  const video = makeQrVideo(`${base}?scan=TH_LIND6#hausmeister`);
  const browser = await launch(["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-video-capture=${video}`]);
  const tabs = async (p) => (await p.$$eval(".tabbar:not(.tabbar--hm) .tabbar__item:not([hidden])", (t) => t.map((x) => x.textContent.trim() + (x.getAttribute("aria-current") ? "*" : "")))).join("|");

  try {
    console.log("--- Zustimmung und PIN");
    {
      const ctx = await newContext(browser, { backend: fakeBackend() });
      let p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(300);
      check("Erststart: Dialog mit PIN-Feld", await p.isVisible("#consent") && await p.isVisible("#pinInput"));
      await p.check("#consentCheck");
      check("Zustimmen ohne PIN gesperrt", await p.isDisabled("#consentAccept"));
      // Jede Eingabe wird vom Server geprüft: auf die Antwort warten statt feste Zeit (sonst auf langsamen Rechnern unzuverlässig)
      for (const [i, wrong] of ["11111", "22222", "33333"].entries()) {
        await p.fill("#pinInput", wrong); await p.click("#consentAccept");
        await p.waitForFunction((n) => { const m = document.querySelector("#pinMsg").textContent;
          return n < 2 ? /Falsche PIN/.test(m) && !/geprüft/.test(m) && document.querySelector("#pinInput").value === "" : /Fehlversuche/.test(m); }, i, { timeout: 10000 }).catch(() => {});
      }
      check("3 Fehlversuche → Sperre", await p.isDisabled("#pinInput") && /Fehlversuche/.test(await p.textContent("#pinMsg")));
      await p.reload(); await p.waitForTimeout(300);
      check("Sperre bleibt nach Neuladen", await p.isDisabled("#pinInput"));
      await p.evaluate(() => localStorage.setItem("mieterapp.pinlock", JSON.stringify({ fails: 0, until: Date.now() - 1 })));
      await p.reload(); await p.waitForTimeout(300);
      await acceptConsent(p);
      check("Richtige PIN → App frei", !(await p.isVisible("#consent")));
      check("PIN wird vom Server geprüft (keine Prüfsumme in der App)", ctx.requests.some((d) => d.action === "checkPin")
        && !/[a-f0-9]{64}/.test(fs.readFileSync(path.join(__dirname, "..", "js", "config.js"), "utf8")) && !/PIN_SHA256/.test(fs.readFileSync(path.join(__dirname, "..", "js", "app.js"), "utf8")));
      check("Impressum ohne Zustimmung erreichbar", await (async () => { const q = await newPage(await newContext(browser)); await q.goto(`${base}#impressum`); await q.waitForTimeout(200); return (await q.isVisible('[data-view="impressum"]')) && !(await q.isVisible("#consent")); })());
      p = await newPage(ctx); await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(300);
      check("Neuer Start: kein Dialog (PIN pro Gerät, Zustimmung 30 Tage)", !(await p.isVisible("#consent")));
      await p.evaluate(() => { const c = JSON.parse(localStorage.getItem("mieterapp.consent")); c.at -= 31 * 86400000; localStorage.setItem("mieterapp.consent", JSON.stringify(c)); });
      await p.reload(); await p.waitForTimeout(300);
      check("Nach 31 Tagen: Zustimmung erneut, ohne PIN", await p.isVisible("#consent") && !(await p.isVisible("#pinInput")));
      await acceptConsent(p);
      await p.goto(`${base}?obj=lind6#datenschutz`); await p.click("#consentRevoke"); await p.waitForTimeout(200);
      await p.goto(`${base}?obj=lind6#notfall`); await p.reload(); await p.waitForTimeout(300);
      check("Widerruf: Dialog mit PIN", await p.isVisible("#consent") && await p.isVisible("#pinInput"));
      check("Keine Skriptfehler", !p.errors.length, p.errors);
      await ctx.close();
    }
    {
      const state = { pin: "99999" };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(800);
      check("PIN geändert → Dialog mit PIN-Feld", await p.isVisible("#pinInput") && /geändert/.test(await p.textContent("#pinMsg")));
      await acceptConsent(p); await p.goto(`${base}?obj=lind6#infos`); await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(800);
      check("Keine Dialog-Schleife bei dauerhafter Ablehnung", ctx.requests.filter((r) => r.action === "news").length <= 3);
      await ctx.close();
    }

    {
      // Server-Probleme beim ersten Öffnen: klare Meldung, kein Fehlversuch
      for (const [label, answer, re] of [["alter Server", { ok: false, error: "Unbekannte Aktion" }, /noch nicht auf dem neuesten Stand/],
        ["Fehlerseite", "<html>Fehler</html>", /antwortet gerade nicht richtig/], ["kein Netz", "abort", /Keine Verbindung/]]) {
        const ctx = await newContext(browser, { backend: async (d) => (d.action === "checkPin" ? answer : { ok: true, items: [] }) });
        const p = await newPage(ctx);
        await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(300);
        await p.check("#consentCheck"); await p.fill("#pinInput", "48151623"); await p.click("#consentAccept"); await p.waitForTimeout(500);
        check(`PIN-Prüfung, ${label}: passende Meldung, kein Fehlversuch gezählt`, re.test(await p.textContent("#pinMsg"))
          && !(await p.evaluate(() => localStorage.getItem("mieterapp.pinlock"))) && await p.isVisible("#consent"), await p.textContent("#pinMsg"));
        await ctx.close();
      }
    }
    console.log("--- Navigation");
    { // Meine Meldungen: Nummern, die es nicht mehr gibt (z. B. nach dem Zurücksetzen), verschwinden vom Gerät
      const old = new Date(Date.now() - 3 * 86400000).toISOString(), now = new Date().toISOString();
      const ctx = await newContext(browser, { preset: "resident", backend: (d) => d.action === "status"
        ? { ok: true, items: [{ id: "T-261018-6B27", status: "unbekannt" }, { id: "T-261021-NEU1", status: "unbekannt" }, { id: "T-261020-ABCD", kind: "ticket", type: "Mangel", status: "in Arbeit", created: now }] }
        : { ok: true, items: [] } });
      await ctx.addInitScript(([old, now]) => localStorage.setItem("mieterapp.tickets", JSON.stringify([
        { id: "T-261018-6B27", type: "Mangel", date: old }, { id: "T-261021-NEU1", type: "", date: now }, { id: "T-261020-ABCD", type: "Mangel", date: old }])), [old, now]);
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#meldungen`); await p.waitForTimeout(900);
      const ids = await p.$$eval("#statusList .status-item__meta", (l) => l.map((x) => x.textContent.split(" ")[0]));
      const stored = await p.evaluate(() => JSON.parse(localStorage.getItem("mieterapp.tickets")).map((t) => t.id));
      check("Meine Meldungen: gelöschte alte Nummer verschwindet, frisch eingetippte und vorhandene bleiben", ids.join() === "T-261021-NEU1,T-261020-ABCD" && stored.join() === ids.join(), { ids, stored });
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend(), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(300);
      check("Tabs: Start, Services, Infos, Meldungen", (await tabs(p)).replace(/[^\w|äöüÄÖÜ*]/g, "") === "Start*|Services|Infos|Meldungen", await tabs(p));
      check("Startseite: Titel Start, Abschnitt Im Notfall", (await p.textContent("#viewTitle")) === "Start" && /Im Notfall/.test(await p.textContent('[data-view="notfall"]')));
      const levels = await p.$$eval("#emergencyList .contact", (c) => c.map((x) => x.className));
      check("Notfallnummern: rote und orange Stufen", levels.filter((c) => /danger/.test(c)).length === 3 && levels.filter((c) => /urgent/.test(c)).length === 2, levels);
      await p.goto(`${base}?obj=lind6#infos`); await p.click(".transit-link"); await p.waitForSelector("#transitInfo:visible");
      check("Abfahrten über Infos, Zurück → Infos", (await p.textContent("#backLabel")) === "Infos" && /Infos\*/.test(await tabs(p)));
      check("Abfahrten: Haltestelle, Linien, Link zur BVG – keine Anfrage an transport.rest", /Dorfstr\./.test(await p.textContent("#transitStop")) && (await p.$$(".transit-line")).length === 3
        && /^https:\/\/www\.bvg\.de\/de\/verbindungen\/stationsuebersicht\//.test(await p.getAttribute("#transitInfo", "href")) && !ctx.transitCalls);
      check("Apotheken-Notdienst als Link, kein eingebettetes Fenster", (await p.$$("iframe")).length === 0 && /aponet\.de/.test(await p.getAttribute(".kiez-link", "href")));
      check("Services: 6 gleich große Kacheln, „Allgemeines Anliegen“ neben Stromzähler, ohne „Meine Meldungen“", (await p.$$eval(".tile", (t) => t.map((x) => x.getAttribute("href")))).join() === "#wasser,#mangel,#elektro,#klingel,#strom,#anliegen"
        && await p.$$eval(".tile", (t) => new Set(t.map((x) => Math.round(x.getBoundingClientRect().width))).size === 1));
      for (const bad of ['#x"],body,[a="', "#__proto__", "?obj=<b>#notfall"]) {
        await p.goto(base + bad); await p.waitForTimeout(200);
        check(`Manipulierte Adresse ${bad} → Startseite`, (await p.textContent("#viewTitle")) === "Start");
      }
      check("Keine Skriptfehler", !p.errors.length, p.errors);
      await ctx.close();
    }

    console.log("--- Formulare");
    {
      const ctx = await newContext(browser, { backend: fakeBackend(), preset: "resident" });
      const p = await newPage(ctx);
      const png = path.join(__dirname, "..", "icons", "icon-192.png");
      await p.goto(`${base}?obj=lind6#wasser`); await p.waitForTimeout(300);
      await p.fill("#formWater [name=wohnung]", "Whg 04");
      await p.fill(".meter >> nth=0 >> [data-f=zaehlernummer]", "A1"); await p.fill(".meter >> nth=0 >> [data-f=zaehlerstand]", "12,5");
      await p.setInputFiles(".meter >> nth=0 >> [data-f=foto]", png);
      await p.click("#addMeter");
      const m2 = p.locator(".meter").nth(1);
      await m2.locator("input[value=Heizung]").check({ force: true });
      check("Heizungszähler: Raum Flur, Einheit wählbar", (await m2.locator("[data-f=raum]").inputValue()) === "Flur" && await m2.locator("[data-f=einheit]").isVisible());
      await m2.locator("[data-f=einheit]").selectOption("MWh"); await m2.locator("[data-f=zaehlernummer]").fill("H1"); await m2.locator("[data-f=zaehlerstand]").fill("4,321");
      await m2.locator("[data-f=foto]").setInputFiles(png);
      check("Zähler: Hinweis „freiwilliger Service ohne Gewähr, maßgeblich ist ista“ sichtbar", await p.isVisible('[data-view="wasser"] .disclaimer')
        && /keine Gewähr/.test(await p.textContent('[data-view="wasser"] .disclaimer')) && /ista/.test(await p.textContent('[data-view="wasser"] .disclaimer')));
      await p.click("#waterSubmit"); await p.waitForTimeout(600);
      check("Zähler: ohne Bestätigungs-Häkchen wird nicht gesendet", !ctx.requests.some((r) => r.action === "submitMeterReadings")
        && await p.evaluate(() => document.activeElement && document.activeElement.name === "disclaimer"));
      check("Zähler: Pflicht-Häkchen mit Sternchen und rot markiert, solange es fehlt", await p.evaluate(() => { const l = document.querySelector("#formWater .remember--confirm"); const span = l.querySelector("span"); return getComputedStyle(span, "::after").content.includes("*") && getComputedStyle(l).borderTopColor !== "rgba(0, 0, 0, 0)"; }));
      await p.check("#formWater [name=disclaimer]");
      await p.click("#waterSubmit"); await p.waitForTimeout(1200);
      const sent = ctx.requests.find((r) => r.action === "submitMeterReadings");
      check("Zähler: Bestätigung wird mitgeschickt, danach wieder leer", sent && sent.disclaimer === true && !(await p.isChecked("#formWater [name=disclaimer]")));
      check("Zählermeldung gesendet (mit PIN, Einheiten)", sent && sent.pin === PIN && sent.meters.map((m) => `${m.art}/${m.einheit}/${m.zaehlerstand}`).join() === "Kalt/m³/12.5,Heizung/MWh/4.321", sent && sent.meters);
      check("Bestätigung mit Nummer", /E-260924-ABCD/.test(await p.textContent("#toast")));
      await p.goto(`${base}?obj=lind6#mangel`); await p.waitForTimeout(200);
      await p.selectOption("#formDefect [name=ort]", "Keller"); await p.fill("#formDefect [name=details]", "Licht kaputt");
      await p.click("#formDefect [type=submit]"); await p.waitForTimeout(800);
      const mangel = ctx.requests.find((r) => r.action === "submitTicket");
      check("Mangel gesendet", mangel && mangel.type === "Mangel" && mangel.object === "lind6" && mangel.ort === "Keller");
      check("Meldung unter „Meldungen“ gemerkt", (await p.evaluate(() => JSON.parse(localStorage.getItem("mieterapp.tickets") || "[]").length)) >= 2);
      check("Keine Skriptfehler", !p.errors.length, p.errors);
      await ctx.close();
    }

    console.log("--- Allgemeines Anliegen");
    {
      const ctx = await newContext(browser, { backend: fakeBackend(), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#services`); await p.waitForTimeout(300);
      await p.click('.tile[href="#anliegen"]'); await p.waitForTimeout(200);
      check("Anliegen: Formular öffnet sich, Zurück zu Services", await p.isVisible("#formAnliegen") && await p.isVisible("#backBtn"));
      await p.click('#formAnliegen [type="submit"]'); await p.waitForTimeout(300);
      check("Anliegen: ohne Pflichtfelder wird nicht gesendet", !ctx.requests.some((r) => r.type === "Anliegen"));
      await p.selectOption('#formAnliegen [name="thema"]', "Nebenkosten / Abrechnung");
      await p.fill('#formAnliegen [name="details"]', "Frage zur Abrechnung 2025");
      await p.fill('#formAnliegen [name="wohnung"]', "07");
      await p.fill('#formAnliegen [name="name"]', "Schulz");
      await p.fill('#formAnliegen [name="kontakt"]', "0170 555");
      await p.click('#formAnliegen [type="submit"]'); await p.waitForTimeout(800);
      const a = ctx.requests.find((r) => r.type === "Anliegen");
      check("Anliegen: wird als Meldung „Anliegen“ mit Thema, Wohnung, Name, Kontakt gesendet", !!(a && a.action === "submitTicket" && a.ort === "Nebenkosten / Abrechnung" && a.wohnung === "07" && a.name === "Schulz" && a.kontakt === "0170 555" && a.details === "Frage zur Abrechnung 2025"), a);
      check("Anliegen: keine Skriptfehler", !p.errors.length, p.errors);
      await ctx.close();
    }

    console.log("--- Hinweise Treppenhausreinigung");
    for (const [when, expect] of [["2026-09-22T19:00:00+02:00", "Morgen Treppenhausreinigung"], ["2026-09-23T07:00:00+02:00", "Heute Treppenhausreinigung"], ["2026-09-24T07:00:00+02:00", null]]) {
      const ctx = await newContext(browser, { backend: fakeBackend(), preset: "resident" });
      const p = await newPage(ctx);
      await p.clock.install({ time: new Date(when) });
      await p.goto(`${base}?obj=lind6#notfall`); await p.clock.runFor(1500);
      const titles = await p.$$eval(".news__title", (h) => h.map((x) => x.textContent));
      check(`${when.slice(0, 10)}: ${expect || "kein Reinigungshinweis"}`, expect ? titles.includes(expect) : !titles.some((t) => /Treppenhausreinigung/.test(t)), titles);
      await ctx.close();
    }

    console.log("--- Sprachen");
    for (const lang of ["en", "ru", "uk", "cs"]) {
      const ctx = await newContext(browser, { backend: fakeBackend(), preset: "resident", lang });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#services`); await p.waitForTimeout(400);
      const label = await p.textContent('.tabbar__item[data-tab="services"]');
      check(`${lang}: übersetzt, ohne Fehler`, !/Services/.test(label) || lang === "en", label);
      check(`${lang}: keine Skriptfehler`, !p.errors.length, p.errors);
      await ctx.close();
    }

    console.log("--- Hausmeister-Portal");
    {
      const state = { tasks: [
        { id: "M-1", source: "Nr. 100", type: "Mangel (intern)", status: "offen", details: "Tor klemmt", ort: "Tiefgarage", urgent: true, created: "2026-09-24", owner: "Hausmeister" },
        { id: "T-1", source: "Bewohner", type: "Klingelschild", status: "offen", entrance: "Lindenberger Str. 6", wohnung: "04", name: "Müller", contact: "0170 1234567", created: "2026-09-20", owner: "Hausmeister" },
      ] };
      const ctx = await newContext(browser, { backend: fakeBackend(state), extra: { permissions: ["camera"] } });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${STAFF}#hausmeister`); await p.waitForTimeout(300);
      check("Persönlicher Link: Token aus der Adresse entfernt", !p.url().includes("hm="));
      check("Hausmeister ohne PIN-Feld", !(await p.isVisible("#pinInput")));
      await acceptConsent(p); await p.waitForSelector("#staffArea:not([hidden])");
      check("Angemeldet als Nr. 100, einfache Ansicht: unten nur Scannen / Aufträge / Mangel", (await p.textContent("#staffName")) === "Nr. 100" && !(await p.isVisible(".tabbar:not(.tabbar--hm)")) && !(await p.isVisible("#staffTabs")) && await p.evaluate(() => document.body.classList.contains("hm-simple"))
        && JSON.stringify(await p.$$eval("#hmTabbar [data-hm-pane]", (x) => x.filter((e) => e.offsetParent).map((e) => e.textContent.replace(/[^A-Za-zäöü]/g, "")))) === '["Scannen","Aufträge","Mangel"]' && (await p.getAttribute('#hmTabbar [data-hm-pane="scan"]', "aria-current")) === "page");
      await p.goto(`${base}#services`); await p.waitForTimeout(200);
      check("Team: andere Bereiche (z. B. Services) führen zurück zum Hausmeister-Bereich", await p.isVisible('[data-view="hausmeister"]') && !(await p.isVisible('[data-view="services"]')));
      await p.goto(`${base}#impressum`); await p.waitForTimeout(200);
      check("Team: Impressum bleibt erreichbar", await p.isVisible('[data-view="impressum"]'));
      await p.goto(`${base}#hausmeister`); await p.waitForTimeout(200);
      check("Manifest der Hausmeister-App aktiv", (await p.getAttribute("#appManifest", "href")) === "manifest-hausmeister.json");
      await p.click("#scanBtn"); await p.waitForSelector("#scanForm:not([hidden])", { timeout: 40000 }); // JS-QR-Erkennung auf langsamen CI-Rechnern braucht mitunter > 15 s
      check("Kamera-Scan erkennt den QR-Code", (await p.textContent("#scanPlace")) === AREAS[0].ort && (await p.inputValue("#scanActivity")) === "Treppenhausreinigung");
      const t0 = Date.now(); await p.click("#scanForm [type=submit]"); await p.waitForSelector("#scanDone:not([hidden])");
      check("Haken sofort (< 1,5 s)", Date.now() - t0 < 1500);
      await p.waitForTimeout(3200);
      state.offline = true;
      await p.click("#manualBtn"); await p.selectOption("#scanManual", "MUELL"); await p.click("#scanForm [type=submit]"); await p.waitForTimeout(800);
      check("Ohne Netz: Nachweis wartet", await p.isVisible("#staffQueue"));
      state.offline = false; await p.evaluate(() => window.dispatchEvent(new Event("online"))); await p.waitForTimeout(800);
      const sentScans = ctx.requests.filter((r) => r.action === "logCleaning");
      check("Nachgesendet mit Scan-Zeit, manuell gekennzeichnet", !(await p.isVisible("#staffQueue")) && sentScans.some((r) => r.areaToken === "MUELL" && r.manual === true && r.timestamp));
      await p.waitForTimeout(3000);
      await p.click('#hmTabbar [data-hm-pane="tasks"]'); await p.waitForSelector(".task");
      check("Aufträge: dringend zuerst, Telefon als Link", (await p.$$eval(".task__type", (t) => t.map((x) => x.textContent))).join() === "Mangel (intern),Klingelschild" && (await p.getAttribute(".task a[href^=tel]", "href")) === "tel:01701234567");
      check("Hausmeister: keine Auswahl „Wer kümmert sich?“ beim Mangel", await p.$eval("#defectOwnerWrap", (e) => e.hidden));
      check("Hausmeister: kein Kasten für die Alarm-App", !(await p.isVisible("[data-ntfy-box]")));
      await p.click('[data-done="M-1"]');
      check("Erledigt öffnet Feld für Nachher-Foto", await p.isVisible('[data-panel="M-1"] [data-photo]'));
      await p.setInputFiles('[data-panel="M-1"] [data-photo]', { name: "nachher.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64") });
      await p.click('[data-confirm-done="M-1"]'); await p.waitForTimeout(800);
      check("Nachher-Foto wird mitgesendet", ctx.requests.some((r) => r.action === "completeTask" && r.id === "M-1" && r.photo && r.photo.data && /^image\//.test(r.photo.mimeType)));
      check("Erledigt verschwindet sofort", !(await p.$('[data-done="M-1"]')));
      state.hangTasks = true;
      await p.click('#hmTabbar [data-hm-pane="scan"]'); await p.click('#hmTabbar [data-hm-pane="tasks"]'); await p.waitForTimeout(300);
      check("Hängendes Backend: gespeicherte Liste sofort sichtbar", await p.isVisible(".task") && /wird aktualisiert/.test(await p.textContent("#tasksStatus")));
      state.hangTasks = false;
      p.once("dialog", (dlg) => dlg.accept()); await p.click("#staffLogout"); await p.waitForTimeout(300);
      check("Abmelden", !(await p.isVisible("#staffTab")) && !(await p.evaluate(() => localStorage.getItem("mieterapp.staff"))));
      check("Keine Skriptfehler", !p.errors.length, p.errors);
      await ctx.close();
    }
    {
      // Abmelden, während die Anmeldung noch läuft (verspätete Antwort darf nicht wieder anmelden)
      let release;
      const ctx = await newContext(browser, { backend: async (d) => {
        if (d.action === "hmLogin") { await new Promise((r) => { release = r; }); return { ok: true, user: { name: "Nr. 100", role: "Hausmeister" }, areas: AREAS, activities: ACTIVITIES }; }
        return fakeBackend()(d);
      }, preset: "resident" });
      const p = await newPage(ctx);
      await p.addInitScript((t) => { if (!localStorage.getItem("mieterapp.staff")) localStorage.setItem("mieterapp.staff", JSON.stringify({ token: t, user: { name: "Nr. 100", role: "Hausmeister" }, areas: [], activities: [] })); }, STAFF);
      await p.goto(`${base}?obj=lind6#hausmeister`); await p.waitForTimeout(300);
      p.once("dialog", (dlg) => dlg.accept()); await p.click("#staffLogout"); await p.waitForTimeout(100);
      if (release) release(); await p.waitForTimeout(500);
      check("Abmelden während laufender Anmeldung bleibt abgemeldet", !(await p.evaluate(() => localStorage.getItem("mieterapp.staff"))));
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend(), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?app=hausmeister#hausmeister`); await p.waitForTimeout(300);
      await p.fill("#staffLinkInput", `Link: ${base}?hm=${ADMIN}#hausmeister`); await p.click("#staffLinkForm [type=submit]");
      await p.waitForSelector("#staffArea:not([hidden])");
      check("Link einfügen meldet an (Verwaltung)", /007/.test(await p.textContent("#staffName")) && await p.isVisible("#staffAdmin"));
      await p.click('a[href="#qrdruck"]'); await p.waitForSelector(".qr-card svg");
      check("QR-Druckbogen", (await p.$$(".qr-card")).length === AREAS.length);
      await ctx.close();
    }
    {
      const iso = (h) => new Date(Date.now() + h * 3600000).toISOString();
      const mk = (id, light, extra) => ({ id, kind: "ticket", source: "Bewohner", type: "Klingelschild", status: "offen", owner: "Hausmeister", urgent: false, created: iso(-100), inWork: "", done: "", termin: "", entrance: "Dorfstr. 24", wohnung: "5", name: "", contact: "", details: "Name falsch", ort: "", note: "", by: "",
        sla: { light, react: light === "red" ? "overdue" : "open", done: "open", reactDue: iso(light === "red" ? -5 : 10), doneDue: iso(100) }, ...extra });
      const state = { overview: { ok: true, kpi: { open: 2, overdue: 1, dueSoon: 1, avgReactHours: 5.5, avgLeadDays: 2.25, slaQuote: 0.8, closed90: 10, cleaningQuote: 0.95, cleaningIst: 19, cleaningSoll: 20, errors24: 0 },
        months: Array.from({ length: 12 }, (_, i) => ({ month: `2026-${String(i + 1).padStart(2, "0")}`, Mangel: i % 3, Klingelschild: 1, Elektroraum: 0, "Mangel (intern)": 0, Zähler: 2, Nachweise: 20 })),
        perEntrance: { "Dorfstr. 24": 5, "Lindenberger Str. 6": 2 }, role: "Verwaltung", team: ["100", "101"],
        work: { days: [
          { date: "2026-09-24", planned: 2, plannedDone: 1, done: [{ time: "08:10", activity: "Treppenhausreinigung", ort: "Treppenhaus Dorfstr. 24", planned: true, manual: false },
            { time: "09:00", activity: "Kontrollgang", ort: "Tiefgarage", planned: false, manual: true }], missed: [], open: [{ activity: "Müllplatzreinigung", ort: "Müllplatz" }] },
          { date: "2026-09-22", planned: 2, plannedDone: 0, done: [], missed: [{ activity: "Treppenhausreinigung", ort: "Treppenhaus Lindenberger Str. 6", lateOn: "2026-09-23" },
            { activity: "Fensterreinigung Aufgang", ort: "Treppenhaus Lindenberger Str. 8", lateOn: "" }], open: [] }] },
        tasks: [mk("T-1", "red"), mk("T-2", "yellow", { owner: "Verwaltung", type: "Mangel" }), mk("T-3", "done", { status: "erledigt", done: iso(-2) }),
          mk("T-4", "long", { owner: "Verwaltung", type: "Mangel", longRunner: true, longReason: "Warten auf Dachdecker" })] } };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?hm=${ADMIN}#hausmeister`); await p.waitForSelector("#staffArea:not([hidden])");
      check("Verwaltung: Tab heißt Cockpit", /Cockpit/.test(await p.textContent("#staffTab")) && (await p.getAttribute("#staffTab", "href")) === "#cockpit");
      await p.click("#staffTab"); await p.waitForSelector("#cockpitList .task");
      check("Cockpit: Kennzahlen", (await p.$$(".kpi")).length === 9 && /80 %/.test(await p.textContent("#cockpitKpis")) && /5,5 Std\./.test(await p.textContent("#cockpitKpis")));
      check("Cockpit: offene Aufträge mit Ampel, Überfälliges markiert", (await p.$$("#cockpitList .task")).length === 3 && await p.isVisible(".task--sla-red .sla-dot--red") && /überfällig/.test(await p.textContent(".task--sla-red .task__due")));
      check("Cockpit-Tab aktiv markiert", (await p.getAttribute("#staffTab", "aria-current")) === "page");
      check("Cockpit: Werkzeuge Scannen · Aufträge · Mangel erfassen sichtbar", (await p.$$eval("#cockpitTools [data-tool-pane]", (x) => x.map((b) => b.dataset.toolPane))).join() === "scan,tasks,defect" && await p.isVisible("#cockpitTools"));
      await p.click('#cockpitTools [data-tool-pane="tasks"]'); await p.waitForTimeout(400);
      check("Cockpit: „Aufträge“ öffnet den Hausmeister-Bereich mit dem Reiter Aufträge", /#hausmeister$/.test(p.url()) && await p.isVisible('[data-pane="tasks"]') && await p.isChecked('#staffTabs input[value="tasks"]'));
      await p.goto(`${base}?obj=lind6#cockpit`); await p.waitForSelector("#cockpitTools", { state: "visible", timeout: 5000 }).catch(() => {});
      // Verwaltung erfasst selbst einen Mangel und übergibt ihn gleich (dringend) an den Hausmeister
      await p.click("#cockpitDefect"); await p.waitForSelector('[data-pane="defect"]:not([hidden])', { timeout: 5000 }).catch(() => {});
      check("Cockpit: „Mangel erfassen“ öffnet das Formular mit „Wer kümmert sich?“", await p.isVisible("#formStaffDefect") && await p.isVisible("#defectOwnerWrap"));
      await p.selectOption("#defectOrt", { index: 1 });
      await p.fill('#formStaffDefect [name="beschreibung"]', "Haustür schließt nicht");
      await p.check('#formStaffDefect [name="dringend"]');
      await p.check('#formStaffDefect [name="owner"][value="Hausmeister"]');
      await p.click("#formStaffDefect [type=submit]");
      await p.waitForFunction(() => /an den Hausmeister übergeben/.test(document.body.textContent), null, { timeout: 5000 }).catch(() => {});
      const dq = ctx.requests.find((r) => r.action === "submitStaffDefect");
      check("Verwaltung: Mangel mit Zuständig Hausmeister + dringend gesendet, Bestätigung", dq && dq.owner === "Hausmeister" && dq.dringend === true && /an den Hausmeister übergeben/.test(await p.textContent("body")), dq);
      check("Nach dem Senden: Auswahl wieder auf Verwaltung", await p.isChecked('#formStaffDefect [name="owner"][value="Verwaltung"]'));
      await p.evaluate(() => { location.hash = "cockpit"; }); await p.waitForSelector("#cockpitList .task");
      const nbox = '[data-view="cockpit"] [data-ntfy-box]';
      check("Cockpit: Kasten Alarm-App mit Abo-Link zum eigenen Kanal", await p.isVisible(nbox) && (await p.getAttribute(`${nbox} a[href^="ntfy://"]`, "href")) === "ntfy://ntfy.sh/wk007-" + "a".repeat(32));
      await p.click(`${nbox} summary`); await p.click(`${nbox} [data-ntfy-test]`); await p.waitForTimeout(600);
      check("Alarm-App: Test-Alarm wird angefordert", ctx.requests.some((r) => r.action === "ntfyTest") && /Test-Alarm gesendet/.test(await p.textContent("body")));
      await p.click('#cockpitFilter [data-filter="red"]');
      check("Filter Überfällig", (await p.$$("#cockpitList .task")).length === 1);
      await p.click('#cockpitFilter [data-filter="long"]');
      check("Filter Langläufer: mit Grund, lila markiert", (await p.$$("#cockpitList .task")).length === 1 && /Dachdecker/.test(await p.textContent("#cockpitList .task__due")) && await p.isVisible(".sla-dot--long"));
      await p.click('#cockpitFilter [data-filter="Verwaltung"]');
      check("Filter Verwaltung", (await p.$$("#cockpitList .task")).length === 1 && /Mangel/.test(await p.textContent("#cockpitList .task__type")));
      await p.click('#cockpitFilter [data-filter="done"]');
      check("Filter Erledigt", (await p.$$("#cockpitList .task")).length === 1 && /eingehalten/.test(await p.textContent("#cockpitList .task__due")));
      await p.click('#cockpitKpis [data-kpi-filter="red"]');
      check("Kachel Überfällig zeigt die überfälligen Tickets", (await p.$$("#cockpitList .task")).length === 1 && await p.getAttribute('#cockpitFilter [data-filter="red"]', "aria-pressed") === "true");
      await p.click('#cockpitKpis [data-kpi-filter="open"]');
      check("Kachel Offen zeigt alle offenen Tickets", (await p.$$("#cockpitList .task")).length === 3 && await p.getAttribute('#cockpitFilter [data-filter="open"]', "aria-pressed") === "true");
      await p.click('.task--sla-red .task__edit summary');
      await p.selectOption('.task--sla-red select[name="status"]', "in Arbeit");
      await p.fill('.task--sla-red textarea[name="note"]', "Schild bestellt");
      await p.click('.task--sla-red .task__edit [type="submit"]'); await p.waitForTimeout(400);
      check("Bearbeiten sendet Status + Notiz", (state.updates || []).some((u) => u.id === "T-1" && u.status === "in Arbeit" && u.note === "Schild bestellt" && u.owner === "Hausmeister" && u.token === ADMIN), state.updates);
      await p.click('#cockpitFilter [data-filter="assign"]');
      check("Filter „Zu verteilen“: nur Hausmeister-Aufträge ohne Hausmeister", (await p.$$("#cockpitList .task")).length >= 1 && (await p.$$eval("#cockpitList .task", (x) => x.every((e) => /zu verteilen/.test(e.textContent)))));
      await p.selectOption('#cockpitList [data-assign] select[name="assignee"]', "101");
      await p.click('#cockpitList [data-assign] [type="submit"]'); await p.waitForTimeout(500);
      check("Zuweisen im Cockpit sendet die Nummer an das Backend", (state.updates || []).some((u) => u.action === "adminUpdateTask" && u.assignee === "101" && u.token === ADMIN), state.updates);
      await p.click('#cockpitFilter [data-filter="open"]');
      check("Diagramme (3 Monats-Charts + Aufgänge)", (await p.$$("#cockpitCharts svg")).length === 3 && (await p.$$(".hbars li")).length === 2);
      {
        const txt = await p.textContent("#cockpitTeam");
        check("Erledigte Arbeiten je Tag: Plan-Abgleich, zusätzlich, nachgeholt, nicht nachgewiesen – ohne Nummern",
          (await p.$$(".work-day")).length === 2 && /Plan 1\/2/.test(txt) && /außerplanmäßig/.test(txt) && /nachgeholt/.test(txt) && /nicht nachgewiesen/.test(txt) && /heute geplant/.test(txt) && !/Nr\./.test(txt), txt);
      }
      check("Keine Fehler im Cockpit", p.errors.length === 0, p.errors);
      await ctx.close();
    }
    {
      const iso = (h) => new Date(Date.now() + h * 3600000).toISOString();
      const state = { leadOverview: { ok: true, role: "Leitung", kpi: { open: 1, overdue: 0, dueSoon: 0, avgReactHours: 3, avgLeadDays: 1, slaQuote: 1, closed90: 2, cleaningQuote: 0.9, cleaningIst: 9, cleaningSoll: 10, errors24: null },
        months: [{ month: "2026-09", Mangel: 1, Klingelschild: 1, Elektroraum: 0, "Mangel (intern)": 0, Zähler: 0, Nachweise: 5 }], perEntrance: { "Dorfstr. 24": 1 },
        work: { days: [{ date: "2026-09-24", planned: 1, plannedDone: 1, done: [{ time: "07:30", activity: "Müllplatzreinigung", ort: "Müllplatz", planned: true, manual: false }], missed: [], open: [] }] },
        tasks: [{ id: "T-9", source: "Bewohner", type: "Klingelschild", status: "offen", owner: "Hausmeister", created: iso(-5), entrance: "Dorfstr. 24", wohnung: "3", details: "x", note: "", by: "",
          sla: { light: "green", react: "open", done: "open", reactDue: iso(20), doneDue: iso(200) } }] } };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?hm=${LEAD}#hausmeister`); await p.waitForSelector("#staffArea:not([hidden])");
      check("Leitung (001): Tab Cockpit + Werkzeuge", /Cockpit/.test(await p.textContent("#staffTab")) && await p.isVisible("#staffAdmin") && /Leitung/.test(await p.textContent("#staffName")));
      await p.click("#staffTab"); await p.waitForSelector("#cockpitList .task");
      check("Leitung: keine Filter nach Zuständigkeit, kein App-Fehler-/Zähler-Bereich", !(await p.isVisible('#cockpitFilter [data-filter="Verwaltung"]')) && (await p.$$(".kpi")).length === 8 && (await p.$$("#cockpitCharts svg")).length === 2);
      await p.click(".task__edit summary");
      check("Leitung: nur Status bearbeitbar", await p.isVisible('.task__edit select[name="status"]') && !(await p.$('.task__edit select[name="owner"]')) && !(await p.$('.task__edit textarea[name="note"]')));
      await p.selectOption('.task__edit select[name="status"]', "erledigt"); await p.click('.task__edit [type="submit"]'); await p.waitForTimeout(400);
      check("Leitung: sendet nur Status", (state.updates || []).some((u) => u.id === "T-9" && u.status === "erledigt" && !("owner" in u) && !("note" in u)), state.updates);
      check("Erledigte Arbeiten für Leitung", /Müllplatzreinigung/.test(await p.textContent("#cockpitTeam")) && /Plan 1\/1/.test(await p.textContent("#cockpitTeam")));
      check("Keine Fehler (Leitung)", p.errors.length === 0, p.errors);
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend(), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?hm=${STAFF}#hausmeister`); await p.waitForSelector("#staffArea:not([hidden])");
      check("Hausmeister: Tab heißt Hausmeister, kein Cockpit", /Hausmeister/.test(await p.textContent("#staffTab")) && !(await p.isVisible("#staffAdmin")));
      await p.goto(`${base}#cockpit`); await p.waitForTimeout(500);
      check("Hausmeister sieht Cockpit nicht (bleibt im Hausmeister-Bereich)", !(await p.isVisible("#cockpitArea")) && await p.isVisible('[data-view="hausmeister"]') && !ctx.requests.some((r) => r.action === "adminOverview"));
      await ctx.close();
    }

    console.log("--- Paket A: Hinweise aus dem Cockpit, Heute zu tun");
    {
      const state = { overview: { ok: true, role: "Verwaltung", kpi: {}, months: [], perEntrance: {}, tasks: [], work: { days: [] },
        news: [{ row: 5, title: "Wasser abgestellt", text: "Mi 9–12 Uhr", important: true, from: "2026-09-25", to: "2026-09-30", only: "lind6" }] } };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?hm=${ADMIN}#hausmeister`); await p.waitForSelector("#staffArea:not([hidden])");
      await p.click("#staffTab"); await p.waitForSelector("#newsAdminList li .news__title");
      check("Cockpit: aktive Hinweise mit Zielgruppe und Zeitraum", /Wasser abgestellt/.test(await p.textContent("#newsAdminList")) && /Lindenberger Str\. 6/.test(await p.textContent("#newsAdminList")) && /bis 30\.09\.2026/.test(await p.textContent("#newsAdminList")));
      await p.click("#newsAdminNew summary");
      await p.fill('#formNewsAdmin [name="title"]', "Treppenhaus frisch gestrichen");
      await p.fill('#formNewsAdmin [name="text"]', "Bitte Geländer bis Freitag nicht berühren.");
      await p.$eval('#newsAdminEntrances', (el) => el.scrollIntoView({ block: "center" }));
      await p.click('#newsAdminEntrances label:has(input[value="dorf24"])');
      await p.$eval('#formNewsAdmin [type="submit"]', (el) => el.scrollIntoView({ block: "center" }));
      await p.check('#formNewsAdmin [name="important"]');
      await p.click('#formNewsAdmin [type="submit"]'); await p.waitForTimeout(400);
      const up = (state.updates || []).find((u) => u.action === "adminNewsSave");
      check("Veröffentlichen sendet Titel, Text, Ab-Datum, Aufgang, wichtig", up && up.title === "Treppenhaus frisch gestrichen" && up.only.join() === "dorf24" && up.important === true && /^\d{4}-\d{2}-\d{2}$/.test(up.from), up);
      p.once("dialog", (dlg) => dlg.accept()); await p.click('[data-news-end="5"]'); await p.waitForTimeout(300);
      check("Beenden sendet Zeile + Titel", (state.updates || []).some((u) => u.action === "adminNewsEnd" && u.row === 5 && u.title === "Wasser abgestellt"));
      check("Keine Fehler (Hinweise)", p.errors.length === 0, p.errors);
      await ctx.close();
    }
    {
      const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date());
      const state = { plan: { day, items: [{ activity: "Müllplatzreinigung", ort: "Müllplatz (außen)", done: false }, { activity: "Treppenhausreinigung", ort: "Treppenhaus Lindenberger Str. 6", done: false }] } };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${STAFF}#hausmeister`); await p.waitForSelector("#planToday:not([hidden])");
      check("Heute zu tun: Plan für heute sichtbar (0/2)", (await p.textContent("#planTodayCount")) === "0/2" && /Müllplatzreinigung/.test(await p.textContent("#planTodayList")));
      await p.click("#manualBtn"); await p.selectOption("#scanManual", "MUELL"); await p.click("#scanForm [type=submit]"); await p.waitForTimeout(600);
      check("Scan hakt passenden Punkt sofort ab (1/2)", (await p.textContent("#planTodayCount")) === "1/2" && (await p.$$("#planTodayList li.is-done")).length === 1);
      check("Keine Fehler (Heute zu tun)", p.errors.length === 0, p.errors);
      await ctx.close();
    }
    {
      const iso = (n) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date(Date.now() + n * 86400000));
      const day = iso(0);
      const state = { plan: { day, items: [{ activity: "Müllplatzreinigung", ort: "Müllplatz (außen)", done: false }],
        notes: [{ activity: "Treppenhausreinigung", ort: "alle Aufgänge", note: "Leuchten und Hausbeschilderung reinigen" }],
        week: [{ day: iso(-1), rows: [{ activity: "Reinigung", ort: "alle Keller", note: "", total: 4, done: 3 }] },
          { day, rows: [{ activity: "Müllplatzreinigung", ort: "Müllplatz (außen)", note: "", total: 1, done: 0 }] },
          { day: iso(1), rows: [{ activity: "Kontrollgang", ort: "Elektroraum, Heizungsraum", note: "Sichtkontrolle", total: 3, done: 0 }] }] } };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${STAFF}#hausmeister`); await p.waitForSelector("#planWeek:not([hidden])");
      const wk = await p.textContent("#planWeek");
      check("Diese Woche: gestern mit Stand 3/4, morgen geplant mit Bemerkung, heute nicht doppelt", /Diese Woche/.test(wk) && /alle Keller/.test(wk) && /3\/4/.test(wk)
        && /Kontrollgang/.test(wk) && /geplant/.test(wk) && /Sichtkontrolle/.test(wk) && !/heute/.test(wk), wk);
      check("Dazu heute: Bemerkung unter „Heute zu tun“", /Dazu heute:.*Leuchten und Hausbeschilderung reinigen/s.test(await p.textContent("#planTodayNotes")));
      check("Keine Fehler (Diese Woche)", p.errors.length === 0, p.errors);
      await ctx.close();
    }
    {
      const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date());
      const state = { plan: { day, items: [{ activity: "Fensterreinigung Aufgang", ort: "Treppenhaus Lindenberger Str. 6", done: false }], notes: [], week: [] } };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${STAFF}#hausmeister`); await p.waitForSelector("#planToday:not([hidden])");
      await p.click("#manualBtn"); await p.selectOption("#scanManual", "TH_LIND6");
      check("Scan: Tätigkeit laut Plan von heute vorausgewählt (statt Standard) mit Hinweis", (await p.inputValue("#scanActivity")) === "Fensterreinigung Aufgang" && await p.isVisible("#scanPlanHint"));
      await p.selectOption("#scanManual", "MUELL");
      check("Ort ohne Plan heute: Standard-Tätigkeit, kein Hinweis", (await p.inputValue("#scanActivity")) === "Müllplatzreinigung" && !(await p.isVisible("#scanPlanHint")));
      await p.selectOption("#scanManual", "TH_LIND6"); await p.click("#scanForm [type=submit]"); await p.waitForTimeout(600);
      const sent = (state.updates || []).concat(state.logs || []);
      await p.click("#manualBtn"); await p.selectOption("#scanManual", "TH_LIND6");
      check("Nach dem Speichern: geplante Tätigkeit erledigt → wieder Standard", (await p.inputValue("#scanActivity")) === "Treppenhausreinigung" && !(await p.isVisible("#scanPlanHint")), sent);
      check("Keine Fehler (Vorauswahl)", p.errors.length === 0, p.errors);
      await ctx.close();
    }

    console.log("--- Stimmungsbild");
    {
      const state = { polls: [{ id: "U-1", question: "Fahrradbügel im Hof?", options: ["Ja", "Nein"], to: "2026-10-31", results: null }] };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForSelector("#pollBox .poll");
      check("Umfrage auf der Startseite mit Antwort-Knöpfen", /Fahrradbügel/.test(await p.textContent("#pollBox")) && (await p.$$("#pollBox [data-vote]")).length === 2);
      await p.click('#pollBox [data-vote="0"]'); await p.waitForSelector("#pollBox .poll__thanks");
      const v = ctx.requests.find((r) => r.action === "vote");
      check("Stimme: Umfrage, Antwort, Aufgang, zufällige Gerätekennung, PIN", v && v.pollId === "U-1" && v.option === 0 && v.obj === "lind6" && /^[a-f0-9]{32}$/.test(v.voter) && v.pin === "13059", v);
      check("Nach der Stimme: Dank + Ergebnisbalken", /Danke/.test(await p.textContent("#pollBox")) && /100 %/.test(await p.textContent("#pollBox")));
      await p.reload(); await p.waitForSelector("#pollBox .poll");
      check("Nach Neuladen: bereits abgestimmt, keine Knöpfe mehr", !(await p.$("#pollBox [data-vote]")));
      await ctx.close();
    }
    {
      const state = { overview: { ok: true, role: "Verwaltung", kpi: {}, months: [], perEntrance: {}, tasks: [], work: { days: [] }, news: [],
        polls: [{ id: "U-1", question: "Fahrradbügel im Hof?", options: ["Ja", "Nein"], open: true, to: "", only: "", showResults: true, counts: [7, 3], total: 10, perEntrance: {} },
          { id: "U-2", question: "Mülltonnen?", options: ["Ja", "Nein"], open: true, to: "", only: "", showResults: false, counts: [20, 1], total: 21, perEntrance: {}, burst: 19, suspicious: true }] } };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?hm=${ADMIN}#hausmeister`); await p.waitForSelector("#staffArea:not([hidden])");
      await p.click("#staffTab"); await p.waitForSelector("#pollAdminList .poll");
      check("Cockpit: Ergebnis 70/30 % mit Stimmenzahl", /70 %/.test(await p.textContent("#pollAdminList")) && /10 Stimmen/.test(await p.textContent("#pollAdminList")));
      check("Cockpit: auffällige Umfrage wird markiert (nur diese)", await p.$$eval("#pollAdminList .poll__warn", (w) => w.length) === 1 && /19 Stimmen innerhalb einer Stunde/.test(await p.textContent("#pollAdminList")));
      await p.click("#pollAdminNew summary");
      await p.fill('#formPollAdmin [name="question"]', "Grillplatz im Hof?");
      await p.fill('#formPollAdmin [name="options"]', "Ja\nNein\n\nEgal");
      await p.$eval('#formPollAdmin [type="submit"]', (el) => el.scrollIntoView({ block: "center" }));
      await p.click('#formPollAdmin [type="submit"]'); await p.waitForTimeout(400);
      const up = (state.updates || []).find((u) => u.action === "adminPollSave");
      check("Umfrage starten sendet Frage + 3 Antworten (Leerzeile ignoriert)", up && up.question === "Grillplatz im Hof?" && up.options.join("|") === "Ja|Nein|Egal" && up.showResults === true, up);
      p.once("dialog", (dlg) => dlg.accept()); await p.click('[data-poll-end="U-1"]'); await p.waitForTimeout(300);
      check("Umfrage beenden", (state.updates || []).some((u) => u.action === "adminPollEnd" && u.id === "U-1"));
      check("Keine Fehler (Stimmungsbild)", p.errors.length === 0, p.errors);
      await ctx.close();
    }

    {
      // Mitarbeiter (ohne PIN) stimmt ab: der persönliche Link muss mitgeschickt werden, sonst „PIN ungültig“
      const state = { polls: [{ id: "U-9", question: "Soll diese App eingeführt werden?", options: ["Ja", "Nein"], to: "", results: null }] };
      const ctx = await newContext(browser, { backend: fakeBackend(state) });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${ADMIN}#hausmeister`); await p.waitForTimeout(300);
      await acceptConsent(p); await p.waitForSelector("#staffArea:not([hidden])", { timeout: 10000 });
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForSelector("#pollBox [data-vote]", { timeout: 10000 });
      await p.click("#pollBox [data-vote] >> nth=0"); await p.waitForTimeout(600);
      const v = ctx.requests.find((d) => d.action === "vote");
      check("Umfrage als Verwaltung: Stimme mit persönlichem Link statt PIN", v && v.token === ADMIN && !/PIN ungültig/.test(await p.textContent("#toast")), v);
      await ctx.close();
    }
    console.log("--- Anmeldung über Link (langsamer Server)");
    {
      const state = { failLogin: 0 };
      const be = fakeBackend(state);
      const ctx = await newContext(browser, { backend: async (d) => {
        if (d.action === "hmLogin") {
          await new Promise((r) => setTimeout(r, 2500));
          if (state.failLogin > 0) { state.failLogin--; return "abort"; }
        }
        return be(d);
      } });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${ADMIN}#hausmeister`); await p.waitForTimeout(300);
      await acceptConsent(p); await p.waitForTimeout(500);
      check("Während der Anmeldung: „Anmeldung läuft“ statt „Link öffnen“", await p.isVisible("#staffPendingWait") && !(await p.isVisible("#staffNone")));
      await p.waitForSelector("#staffArea:not([hidden])", { timeout: 10000 });
      check("Nach der Anmeldung erscheint der Bereich von selbst (ohne Seitenwechsel)", /007/.test(await p.textContent("#staffName")) && !(await p.isVisible("#staffPending")) && /Cockpit/.test(await p.textContent("#staffTab")));
      await ctx.close();
    }
    {
      const state = { failLogin: 2 };
      const be = fakeBackend(state);
      const ctx = await newContext(browser, { backend: async (d) => {
        if (d.action === "hmLogin" && state.failLogin > 0) { state.failLogin--; return "abort"; }
        return be(d);
      } });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${ADMIN}#hausmeister`); await p.waitForTimeout(300);
      await acceptConsent(p);
      await p.waitForSelector("#staffRetry", { state: "visible", timeout: 10000 }).catch(() => {});
      check("Zweimal gescheitert: „Erneut versuchen“ sichtbar", await p.isVisible("#staffRetry") && !(await p.isVisible("#staffPendingWait")));
      await p.click("#staffRetry"); await p.waitForSelector("#staffArea:not([hidden])", { timeout: 10000 });
      check("Erneut versuchen meldet an", /007/.test(await p.textContent("#staffName")));
      await ctx.close();
    }

    console.log("--- Fitnessraum");
    {
      const soon = new Date(); soon.setDate(soon.getDate() + 1); soon.setHours(18, 0, 0, 0);
      const state = { fitness: {
        ok: true, me: "010", weeklyGoal: 2,
        upcoming: [{ id: "F-1", nr: "011", with: ["007"], start: soon.toISOString(), end: new Date(soon.getTime() + 3600000).toISOString(), mine: false }],
        mine: [{ id: "F-P", nr: "008", with: ["010"], own: false, start: new Date(soon.getTime() + 86400000).toISOString(), end: new Date(soon.getTime() + 90000000).toISOString(), past: false }],
        members: ["007", "008", "010", "011"].map((nr, i) => ({ nr, week: { count: i === 3 ? 2 : 0, minutes: i === 3 ? 120 : 0 }, month: { count: 3 - i, minutes: 60 * (3 - i) }, year: { count: 5, minutes: 300 }, streak: i === 3 ? 4 : 0 })),
      } };
      const ctx = await newContext(browser, { backend: fakeBackend(state) });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${FIT}#fitness`); await p.waitForTimeout(300);
      await acceptConsent(p);
      await p.waitForSelector("#fitArea:not([hidden])", { timeout: 10000 });
      await p.waitForTimeout(400);
      check("Fitness (010): Link öffnet den Fitnessraum, Reiter „Fitness“", /Fitness/.test(await p.textContent("#staffTab")) && (await tabs(p)).includes("Fitness*"), await tabs(p));
      check("Fitness: Belegung zeigt nur Nummern", /Nr\. 011/.test(await p.textContent("#fitUpcoming")) && /18:00–19:00/.test(await p.textContent("#fitUpcoming")));
      check("Fitness: Formular 29 Tage, 05:00–22:30, 30 Min–2 Std", await p.$$eval("#fitDate option", (o) => o.length) === 29
        && await p.$eval("#fitTime option", (o) => o.value) === "05:00" && await p.$eval("#fitTime option:last-child", (o) => o.value) === "22:30"
        && (await p.$$eval("#fitMinutes option", (o) => o.map((x) => x.value))).join() === "30,60,90,120");
      await p.selectOption("#fitDate", { index: 1 });
      check("Fitness: belegte Zeit am gewählten Tag als Hinweis (gemeinsam: beide Nummern)", /18:00–19:00 \(Nr\. 011 \+ 007\)/.test(await p.textContent("#fitDayInfo")), await p.textContent("#fitDayInfo"));
      check("Fitness: Wochenziel für mich (0 von 2)", /0× von 2/.test(await p.textContent("#fitMe")));
      const board = await p.$$eval("#fitBoard li", (l) => l.map((x) => x.textContent.replace(/\s+/g, " ").trim()));
      check("Fitness: Rangliste Woche – ich (010) immer oben, 011 hat 🥇 und 🔥 4", /Nr\. 010/.test(board[0]) && board.some((b) => /🥇 Nr\. 011 2 Trainings · 2 Std gesamt 🔥 4/.test(b)), board);
      await p.click("#fitPeriod [data-period=month]");
      const board2 = await p.$$eval("#fitBoard li .fit-board__nr", (l) => l.map((x) => x.textContent));
      check("Fitness: Monat umschaltbar – ich oben, dann 007 als Führender", board2[0] === "Nr. 010" && board2[1] === "Nr. 007", board2);
      check("Gemeinsam: als Partner gebucht → „mit Nr. 008“ und „Absagen“", /mit Nr\. 008/.test(await p.textContent("#fitMine")) && (await p.textContent("#fitMine [data-fit-cancel]")).trim() === "Absagen");
      check("Gemeinsam: Auswahl zeigt die anderen drei Nummern", (await p.$$eval("#fitWith [data-with]", (b) => b.map((x) => x.dataset.with))).join() === "007,008,011");
      await p.click("#fitWith [data-with='008']");
      await p.selectOption("#fitTime", "07:30"); await p.selectOption("#fitMinutes", "90");
      await p.click("#formFit button[type=submit]"); await p.waitForTimeout(500);
      const bk = (state.fitCalls || []).find((d) => d.action === "fitnessBook");
      check("Fitness: Buchung sendet Tag, Uhrzeit, Dauer und Partner", bk && /^\d{4}-\d{2}-\d{2}$/.test(bk.date) && bk.time === "07:30" && bk.minutes === 90 && bk.with.join() === "008", bk);
      await p.waitForTimeout(300);
      check("Fitness: eigene Buchung mit „Stornieren“", await p.isVisible("#fitMine [data-fit-cancel]"));
      p.once("dialog", (dlg) => dlg.accept());
      await p.click("#fitMine [data-fit-cancel]"); await p.waitForTimeout(500);
      check("Fitness: Stornieren sendet die ID", (state.fitCalls || []).some((d) => d.action === "fitnessCancel" && d.id === "F-NEW"));
      // Antwort geht verloren, Buchung ist aber gespeichert → App prüft nach und meldet Erfolg statt Fehler
      state.fitBookAbort = true;
      await p.selectOption("#fitTime", "08:00"); await p.selectOption("#fitMinutes", "60");
      await p.click("#formFit button[type=submit]"); await p.waitForTimeout(800);
      const lost = await p.textContent("#toast");
      check("Fitness: Antwort verloren, Buchung angekommen → „Gebucht“ statt Fehler", /Gebucht/.test(lost) && !/nicht möglich/.test(lost), lost);
      check("Fitness: Knopf danach wieder „Buchen“", (await p.textContent("#formFit button[type=submit]")).trim() === "Buchen" && !(await p.isDisabled("#formFit button[type=submit]")));
      state.fitBookAbort = false;
      await p.goto(`${base}?obj=lind6#hausmeister`); await p.waitForTimeout(800);
      check("Fitness: Hausmeister-Bereich leitet in den Fitnessraum um", /#fitness$/.test(p.url()) && !(await p.isVisible("#scanBtn")));
      check("Fitness: keine Hausmeister-Anfragen (Aufträge)", !(state.fitCalls || []).length || !state.tasksAsked);
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}) });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${STAFF}#hausmeister`); await p.waitForTimeout(300);
      await acceptConsent(p); await p.waitForSelector("#staffArea:not([hidden])", { timeout: 10000 });
      check("Hausmeister: kein Fitnessraum-Link", !(await p.isVisible("[data-fit-link]")));
      await p.goto(`${base}?obj=lind6#fitness`); await p.waitForTimeout(500);
      check("Hausmeister: Fitnessraum gesperrt (bleibt im Hausmeister-Bereich)", !(await p.isVisible("#fitArea")) && await p.isVisible('[data-view="hausmeister"]'));
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}) });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${ADMIN}#hausmeister`); await p.waitForTimeout(300);
      await acceptConsent(p); await p.waitForSelector("#staffArea:not([hidden])", { timeout: 10000 });
      check("Verwaltung (007): Fitnessraum-Link bei den Werkzeugen", await p.isVisible("#staffAdmin [data-fit-link]"));
      await ctx.close();
    }

    console.log("--- Benachrichtigungen (Android)");
    // Voller Chromium (die schlanke Headless-Variante verweigert Benachrichtigungen grundsätzlich)
    const pushBrowser = await require("playwright").chromium.launch({ channel: "chromium", executablePath: process.env.PW_CHROMIUM || undefined });
    {
      const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
      const fakePush = () => {
        PushManager.prototype.subscribe = async function (opts) {
          window.__pushKeyLen = opts.applicationServerKey.byteLength; window.__pushUserVisible = opts.userVisibleOnly;
          window.__sub = { endpoint: "https://fcm.googleapis.com/fcm/send/test:APA91b", unsubscribe: async () => { window.__sub = null; window.__unsub = true; return true; } };
          return window.__sub;
        };
        PushManager.prototype.getSubscription = async function () { return window.__sub || null; };
      };
      const state = { inbox: [{ title: "📢 Wasser abgestellt", body: "Montag 8–12 Uhr", url: "#notfall" }] };
      const ctx = await newContext(pushBrowser, { backend: fakeBackend(state), preset: "resident", extra: { userAgent: ANDROID } });
      await ctx.grantPermissions(["notifications"], { origin: new URL(base).origin });
      await ctx.addInitScript(fakePush);
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(600);
      const box = '[data-push-box="resident"]';
      check("Push: Android – Kasten auf der Startseite", await p.isVisible(box) && /Hinweise der Hausverwaltung/.test(await p.textContent(box)), await p.isVisible(box));
      await p.click(`${box} [data-push-toggle]`);
      await p.waitForFunction(() => /eingeschaltet/.test((document.querySelector('[data-push-box="resident"]') || {}).textContent || ""), null, { timeout: 8000 }).catch(() => {});
      const subReq = ctx.requests.find((d) => d.action === "pushSubscribe");
      check("Push: Einschalten meldet Gerät mit Aufgang an (Schlüssel 65 Byte, sichtbar)", subReq && subReq.endpoint === "https://fcm.googleapis.com/fcm/send/test:APA91b" && subReq.obj === "lind6" && subReq.pin
        && await p.evaluate(() => window.__pushKeyLen) === 65 && await p.evaluate(() => window.__pushUserVisible) === true, subReq);
      check("Push: Zustand „eingeschaltet“, Knopf „Ausschalten“", /Auf diesem Handy eingeschaltet/.test(await p.textContent(box)) && (await p.textContent(`${box} [data-push-toggle]`)).trim() === "Ausschalten");
      check("Push: eingeschaltet deutlich erkennbar (grüner Rahmen, „Benachrichtigungen: an ✓“)", await p.$eval(box, (b) => b.classList.contains("push-box--on")) && /Benachrichtigungen: an\s*✓/.test(await p.textContent(box)));
      check("Push: Kasten ganz unten auf der Startseite", await p.$eval(box, (b) => b === b.closest('[data-view="notfall"]').lastElementChild));
      const cfg = await p.evaluate(async () => { const r = await (await caches.open("mieterapp-push")).match("push-config"); return r ? r.json() : null; });
      check("Push: Service Worker kennt Adresse und Geräte-Kennung", cfg && /script\.google\.com/.test(cfg.api) && cfg.id === "a".repeat(40), cfg);

      // Push-Signal an den Service Worker (Chrome DevTools) → Nachricht wird abgeholt und angezeigt.
      // Anfragen des Service Workers laufen nicht über das nachgebildete Backend – daher eine feste Antwort-Datei.
      await p.evaluate(async (api) => { await navigator.serviceWorker.ready; await (await caches.open("mieterapp-push")).put("push-config", new Response(JSON.stringify({ api, id: "a".repeat(40) }))); }, `${base}tests/fixtures/push-inbox.json`);
      const cdp = await ctx.newCDPSession(p);
      const regs = [];
      cdp.on("ServiceWorker.workerRegistrationUpdated", (e) => regs.push(...e.registrations));
      await cdp.send("ServiceWorker.enable"); await p.waitForTimeout(500);
      const reg = regs.find((r) => !r.isDeleted);
      if (reg) {
        await cdp.send("ServiceWorker.deliverPushMessage", { origin: new URL(base).origin, registrationId: reg.registrationId, data: "" });
        await p.waitForTimeout(1500);
        const shown = await p.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({ title: n.title, body: n.body, url: n.data && n.data.url, sticky: n.requireInteraction, vib: [...(n.vibrate || [])] })));
        check("Push: Signal → Text abgeholt und als Benachrichtigung angezeigt", shown.some((n) => /Wasser abgestellt$/.test(n.title) && n.body === "Montag 8–12 Uhr" && n.url === "#cockpit"), shown);
        check("Push: dringend = 🔴 im Titel, bleibt stehen", shown.some((n) => n.title.startsWith("🔴 ") && n.sticky === true), shown);
        let alerts = 0;
        for (let i = 0; i < 30 && alerts < 3; i++) {
          await p.waitForTimeout(500);
          alerts = await p.evaluate(async () => { const n = (await (await navigator.serviceWorker.ready).getNotifications())[0]; return (n && n.data && n.data.alerts) || 0; });
        }
        check("Push: dringend meldet sich 3× (Ton wiederholt), nur eine Benachrichtigung", alerts === 3 && (await p.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).length)) === 1, alerts);
        // Zweites Signal ohne abzuholende Nachricht: keine zusätzliche „Es gibt Neuigkeiten“-Meldung
        await p.evaluate(async (api) => { await (await caches.open("mieterapp-push")).put("push-config", new Response(JSON.stringify({ api, id: "a".repeat(40) }))); }, `${base}tests/fixtures/push-inbox-empty.json`);
        await cdp.send("ServiceWorker.deliverPushMessage", { origin: new URL(base).origin, registrationId: reg.registrationId, data: "" });
        await p.waitForTimeout(1500);
        const after = await p.evaluate(async () => (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => n.title));
        check("Push: leeres Doppel-Signal → keine zweite Meldung „Es gibt Neuigkeiten“", after.length === 1 && after[0].startsWith("🔴 "), after);
      } else check("Push: Service Worker registriert", false);

      await p.click(`${box} [data-push-toggle]`);
      await p.waitForTimeout(800);
      check("Push: Ausschalten meldet ab und entfernt das Gerät", ctx.requests.some((d) => d.action === "pushUnsubscribe" && d.id === "a".repeat(40)) && await p.evaluate(() => window.__unsub === true)
        && (await p.textContent(`${box} [data-push-toggle]`)).trim() === "Einschalten" && !(await p.evaluate(() => localStorage.getItem("mieterapp.push"))));
      check("Push: keine Fehler auf der Seite", !p.errors.length, p.errors);
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(500);
      check("Push: iPhone/PC – kein Kasten", !(await p.isVisible('[data-push-box="resident"]')));
      await ctx.close();
    }
    {
      const ANDROID = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36";
      const ctx = await newContext(browser, { backend: fakeBackend({}), extra: { userAgent: ANDROID } });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${ADMIN}#hausmeister`); await p.waitForTimeout(300);
      await acceptConsent(p); await p.waitForSelector("#staffArea:not([hidden])", { timeout: 10000 });
      await p.goto(`${base}?obj=lind6#cockpit`); await p.waitForSelector("#cockpitArea:not([hidden])", { timeout: 10000 }); await p.waitForTimeout(500);
      const txt = await p.textContent('#cockpitArea [data-push-box="staff"]');
      check("Push: Verwaltung – Kasten im Cockpit mit Meldungen + Fitnessraum", await p.isVisible('#cockpitArea [data-push-box="staff"]') && /Neue Meldungen von Bewohnern/.test(txt) && /Trainingspartner/.test(txt), txt);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(500);
      check("Push: als Mitarbeiter kein Bewohner-Kasten auf der Startseite", !(await p.isVisible('[data-push-box="resident"]')));
      await ctx.close();
    }
    await pushBrowser.close();

    console.log("--- Schneller Start (Service Worker)");
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`);
      await p.evaluate(() => navigator.serviceWorker.ready); await p.waitForTimeout(800);
      const hits = [];
      await ctx.route(/\/(js|css)\/.*\?v=/, (route) => { hits.push(route.request().url()); return route.abort(); }); // Netz für Programmdateien gesperrt
      await p.reload(); await p.waitForTimeout(800);
      check("Zweiter Start: Programmdateien kommen aus dem Speicher (ohne Netz)", hits.length === 0 && (await p.$$eval("#emergencyList li", (l) => l.length)) > 0, hits);
      await ctx.unroute(/\/(js|css)\/.*\?v=/);
      await ctx.setOffline(true);
      await p.reload(); await p.waitForTimeout(800);
      check("Ohne Internet: App startet mit Notfallnummern", (await p.$$eval("#emergencyList li", (l) => l.length)) > 0);
      await ctx.setOffline(false);
      await ctx.close();
    }

    console.log("--- Robustheit: kurze Google-Fehlerseite (HTTP 404) wird einmal wiederholt");
    {
      const reports = [];
      let newsCalls = 0;
      const ctx = await newContext(browser, { backend: async (d) => {
        if (d.action === "reportError") { reports.push(d.message); return { ok: true }; }
        if (d.action === "news") { newsCalls++; return newsCalls === 1 ? { __html: "<html>window['ppConfig'] = {}</html>", __status: 404 } : { ok: true, items: [{ id: "n1", title: "Wieder da", text: "Hallo" }] }; }
        return { ok: true, items: [] };
      }, preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`);
      await p.waitForFunction(() => /Wieder da/.test(document.body.textContent), null, { timeout: 8000 }).catch(() => {});
      check("404-Fehlerseite: zweiter Versuch klappt, Hinweis wird angezeigt", newsCalls === 2 && /Wieder da/.test(await p.textContent("body")), newsCalls);
      check("404-Fehlerseite: nach erfolgreicher Wiederholung kein Eintrag im Fehlerprotokoll", !reports.some((m) => /news/.test(m)), reports);
      await ctx.close();
    }

    console.log("--- Robustheit: unlesbare Server-Antwort, Versionen");
    {
      const html = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");
      const sw = fs.readFileSync(path.join(__dirname, "..", "sw.js"), "utf8");
      const ver = /CACHE_VERSION = "mieterapp-v(\d+)"/.exec(sw)[1];
      const vs = [...html.matchAll(/\?v=(\d+)/g), ...sw.matchAll(/\?v=(\d+)/g)].map((m) => m[1]);
      check("Version: index.html und Service Worker passen zusammen", vs.length >= 8 && vs.every((v) => v === ver), [ver, [...new Set(vs)]]);
    }
    {
      const reports = [];
      const ctx = await newContext(browser, { backend: async (d) => {
        if (d.action === "reportError") { reports.push(d.message); return { ok: true }; }
        if (d.action === "hmLogin") return "<html>Google Fehlerseite</html>";
        return { ok: true, items: [] };
      }, preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${ADMIN}#hausmeister`);
      await p.waitForSelector("#staffRetry", { state: "visible", timeout: 15000 }).catch(() => {});
      check("Unlesbare Antwort bei der Anmeldung: kein endloses „Anmeldung läuft“, sondern „Erneut versuchen“", await p.isVisible("#staffRetry") && !(await p.isVisible("#staffPendingWait")));
      check("Unlesbare Antwort landet mit Textanfang im Fehlerprotokoll", reports.some((m) => /hmLogin: keine gültige Antwort \(HTTP 200/.test(m) && /Google Fehlerseite/.test(m)), reports);
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`);
      await p.evaluate(() => navigator.serviceWorker.ready); await p.waitForTimeout(600);
      await p.reload(); await p.waitForTimeout(400); // jetzt steuert der Service Worker die Seite
      const cached = await p.evaluate(async () => { await fetch("js/app.js?v=1"); await new Promise((r) => setTimeout(r, 300));
        const keys = []; for (const n of await caches.keys()) for (const k of await (await caches.open(n)).keys()) keys.push(k.url); return keys; });
      check("Service Worker speichert keine Dateien fremder Versionen (kein Mischmasch)", !cached.some((u) => /app\.js\?v=1$/.test(u)) && cached.some((u) => /app\.js\?v=\d+$/.test(u)), cached.filter((u) => /app\.js/.test(u)));
      await ctx.close();
    }

    console.log("--- Hausreinigung (Bewohner)");
    {
      const state = { care: { last: [{ ort: "Treppenhaus Lindenberger Str. 6", activity: "Treppenhausreinigung", time: new Date().toISOString() }],
        next: [{ activity: "Reinigung", ort: "Kellerbereich Lindenberger Str. 6", from: "2030-01-09", to: "2030-01-09" }] } };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForSelector("#careBox .care__list");
      const txt = await p.textContent("#careBox");
      check("Hausreinigung: eigener Aufgang, Hinweis auf drei Wochen und Nachweise auf Anfrage", /Ihr Aufgang – letzte, diese und nächste Woche/.test(txt) && /auf Anfrage bei der Hausverwaltung/.test(txt)
        && /Kellerbereich Lindenberger Str\. 6/.test(txt) && /Zuletzt erledigt/.test(txt) && /Geplant/.test(txt), txt);
      await ctx.close();
    }

    console.log("--- Automatisch aktualisieren");
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}), preset: "resident" });
      const p = await newPage(ctx);
      await p.clock.install();
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForSelector("#emergencyRules details"); await p.waitForTimeout(300);
      const news = () => ctx.requests.filter((r) => r.action === "news").length;
      const setVis = (state) => p.evaluate((st) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => st });
        document.dispatchEvent(new Event("visibilitychange"));
      }, state);
      const n0 = news();
      await setVis("hidden"); await p.clock.fastForward(20000); await setVis("visible"); await p.waitForTimeout(300);
      check("Kurz weg (20 s): kein erneutes Laden", news() === n0, [n0, news()]);
      // Startseite: höchstens alle 5 Minuten neu (eigene Bremse in loadNews)
      await setVis("hidden"); await p.clock.fastForward(6 * 60000); await setVis("visible"); await p.waitForTimeout(300);
      check("Zurück nach längerer Pause: offene Seite lädt ihre Daten neu", news() === n0 + 1, [n0, news()]);
      await p.clock.fastForward(6 * 60000); await p.waitForTimeout(300);
      check("Offene Seite aktualisiert sich alle 5 Minuten", news() >= n0 + 2, [n0, news()]);
      check("Keine Fehler (Automatisch aktualisieren)", p.errors.length === 0, p.errors);
      await ctx.close();

      // Hausmeister: nach über einer Minute Pause Plan und Aufträge neu holen – nicht aber mitten im Scan-Formular
      const ctx2 = await newContext(browser, { backend: fakeBackend({}), preset: "resident" });
      const p2 = await newPage(ctx2);
      await p2.clock.install();
      await p2.goto(`${base}?obj=lind6&hm=${STAFF}#hausmeister`); await p2.waitForSelector("#staffArea:not([hidden])"); await p2.waitForTimeout(300);
      const logins = () => ctx2.requests.filter((r) => r.action === "hmLogin").length;
      const vis2 = (st) => p2.evaluate((s) => { Object.defineProperty(document, "visibilityState", { configurable: true, get: () => s }); document.dispatchEvent(new Event("visibilitychange")); }, st);
      const l0 = logins();
      await vis2("hidden"); await p2.clock.fastForward(70000); await vis2("visible"); await p2.waitForTimeout(300);
      check("Hausmeister: nach über 1 Minute Pause neu angemeldet (aktueller Plan)", logins() === l0 + 1, [l0, logins()]);
      await p2.click("#manualBtn");
      await vis2("hidden"); await p2.clock.fastForward(70000); await vis2("visible"); await p2.waitForTimeout(300);
      check("Offenes Scan-Formular: nichts wird neu geladen", logins() === l0 + 1 && !(await p2.isHidden("#scanForm")), [l0, logins()]);
      check("Keine Fehler (Hausmeister aktualisieren)", p2.errors.length === 0, p2.errors);
      await ctx2.close();
    }

    console.log("--- Hausordnung ohne PIN");
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}) }); // ohne Zustimmung, ohne PIN
      const p = await newPage(ctx);
      await p.goto(`${base}#hausordnung`); await p.waitForTimeout(300);
      check("Hausordnung ohne Zustimmung und PIN lesbar (QR-Code auf dem Aushang)", await p.isVisible('[data-view="hausordnung"]') && !(await p.isVisible("#consent"))
        && /Hausordnung/.test(await p.textContent('[data-view="hausordnung"]')));
      await p.goto(`${base}#notfall`); await p.waitForTimeout(300);
      check("Übrige App weiterhin nur mit Zustimmung", await p.isVisible("#consent"));
      check("Keine Fehler (Hausordnung)", p.errors.length === 0, p.errors);
      await ctx.close();
    }

    console.log("--- Foto: Kamera oder Galerie");
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#mangel`); await p.waitForSelector('[data-view="mangel"]:not([hidden])');
      const cap = (sel) => p.$$eval(sel, (els) => els.map((e) => e.getAttribute("capture")));
      const resident = await cap('[data-view="mangel"] input[type=file], [data-view="anliegen"] input[type=file], #defectOrt ~ * input[type=file], form input[name="foto"][data-preview="defectPhotoPreview"]');
      check("Mangel/Anliegen: Foto auch aus der Galerie (keine Kamera-Pflicht), mit Hinweis", resident.length >= 3 && resident.every((c) => c === null)
        && /aus der Galerie wählen/.test(await p.textContent('[data-view="mangel"]')), resident);
      await p.goto(`${base}?obj=lind6#wasser`); await p.waitForSelector('[data-view="wasser"] input[type=file]');
      check("Zählerfoto: auch aus der Galerie", (await cap('[data-view="wasser"] input[type=file]')).every((c) => c === null));
      check("Hausmeister-Nachweis bleibt ein frisches Kamerafoto", (await p.getAttribute('#scanForm input[type=file]', "capture")) === "environment");
      check("Keine Fehler (Foto)", p.errors.length === 0, p.errors);
      await ctx.close();
    }

    console.log("--- Stromausfall-Anleitung");
    {
      for (const lang of ["de", "en"]) {
        const ctx = await newContext(browser, { backend: fakeBackend({}), preset: "resident", lang });
        const p = await newPage(ctx);
        await p.goto(`${base}?obj=lind6#notfall`); await p.waitForSelector("#emergencyRules details");
        const det = p.locator("#emergencyRules details", { has: p.locator("figure.breakers") });
        await det.locator("summary").click();
        const txt = await det.textContent();
        if (lang === "de") {
          check("Stromausfall: Anleitung mit Grafik Sicherungskasten und 5 Schritten, Anruf-Knöpfe", (await det.locator(".guide__steps li").count()) === 5
            && await det.locator("figure.breakers svg").isVisible() && /Was tun bei Stromausfall\?/.test(txt) && /FI-Schalter/.test(txt) && /0800 211 25 25/.test(txt)
            && (await det.locator('a[href="tel:+498002112525"]').count()) === 1 && (await det.locator('a[href="tel:+491794073564"]').count()) === 1, txt);
        } else {
          check("Stromausfall-Anleitung übersetzt (EN)", /What to do in a power cut\?/.test(txt) && /Check the fuses:/.test(txt) && /switch up/.test(txt) && !/Sicherungen prüfen/.test(txt), txt);
        }
        check(`Keine Fehler (Stromausfall ${lang})`, p.errors.length === 0, p.errors);
        await ctx.close();
      }
    }

    console.log("--- Wetter");
    {
      const day = (off) => new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date(Date.now() + off * 86400000));
      const hot = { at: new Date().toISOString(), alerts: [], days: [
        { date: day(-1), icon: "rain", min: 5, max: 9 },
        { date: day(0), icon: "clear-day", min: 19, max: 31 }, { date: day(1), icon: "thunderstorm", min: 20, max: 34 },
        { date: day(2), icon: "cloudy", min: 15, max: 22 }, { date: day(3), icon: "snow", min: 1, max: 2 }] };
      const state = { weather: hot };
      const ctx = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForSelector("#weatherBox .weather__day");
      const names = await p.$$eval(".weather__name", (els) => els.map((e) => e.textContent));
      check("Wetter: 3 Tage ab heute (Vortag ausgeblendet)", names.length === 3 && names[0] === "Heute" && names[1] === "Morgen", names);
      check("Wetter: Symbole und Temperaturen", /☀️/.test(await p.textContent(".weather__days")) && /⛈️/.test(await p.textContent(".weather__days")) && /31°/.test(await p.textContent(".weather__days")));
      check("Hitze-Hinweis ab 30 °C mit Höchstwert – oben auf der Startseite", /Hitze: bis 34 °C/.test(await p.textContent("#weatherWarn")) && await p.isVisible("#weatherWarn .weather__warn--heat"));
      check("Startseite: Warnung oben, dann Notrufe, Hausreinigung, Verhaltensregeln, Wetter unten", await p.evaluate(() => {
        const ids = ["weatherWarn", "emergencyList", "careBox", "emergencyRules", "weatherBox"].map((id) => document.getElementById(id));
        return ids.every((el, i) => i === 0 || (ids[i - 1].compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING));
      }));
      check("Quelle DWD genannt", /Deutscher Wetterdienst/.test(await p.textContent(".weather__src")));
      await ctx.close();

      state.weather = { at: new Date().toISOString(), days: [{ date: day(0), icon: "snow", min: -14, max: -6 }, { date: day(1), icon: "snow", min: -12, max: -5 }],
        alerts: [{ event: "STRENGER FROST", headline: "Amtliche WARNUNG vor STRENGEM FROST", headlineEn: "Official WARNING of SEVERE FROST", severity: "moderate", expires: new Date(Date.now() + 86400000).toISOString() }] };
      const ctx2 = await newContext(browser, { backend: fakeBackend(state), preset: "resident", lang: "en" });
      const p2 = await newPage(ctx2);
      await p2.goto(`${base}?obj=lind6#notfall`); await p2.waitForSelector("#weatherWarn .weather__warn");
      const txt = (await p2.textContent("#weatherWarn")) + (await p2.textContent("#weatherBox"));
      check("Frost: DWD-Warnung (englisch), kein doppelter eigener Frost-Hinweis", /Official WARNING of SEVERE FROST/.test(txt) && /valid until/.test(txt) && !(await p2.isVisible(".weather__warn--cold")) && (await p2.$$(".weather__warn")).length === 1, txt);
      check("Wetter übersetzt", /Today/.test(txt) && /Source: Deutscher Wetterdienst/.test(txt));
      await ctx2.close();

      state.weather = { at: new Date(Date.now() - 30 * 3600000).toISOString(), days: [{ date: day(0), icon: "rain", min: 1, max: 2 }], alerts: [] };
      const ctx3 = await newContext(browser, { backend: fakeBackend(state), preset: "resident" });
      const p3 = await newPage(ctx3);
      await p3.goto(`${base}?obj=lind6#notfall`); await p3.waitForTimeout(800);
      check("Veraltetes Wetter (> 24 Std.) wird nicht gezeigt", !(await p3.isVisible("#weatherBox")) && p3.errors.length === 0, p3.errors);
      await ctx3.close();
    }

    console.log("--- Einführung und Schriftgröße");
    {
      const ctx = await newContext(browser, { backend: fakeBackend() });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(300);
      check("Einführung nicht vor der Zustimmung", !(await p.isVisible("#intro")));
      await p.check("#consentCheck"); await p.fill("#pinInput", PIN); await p.click("#consentAccept"); await p.waitForTimeout(300);
      check("Einführung nach der ersten Zustimmung", await p.isVisible("#intro") && (await p.textContent("#introTitle")) === "Start");
      await p.click("#introNext"); await p.click("#introNext");
      check("Letzter Schritt: „Los geht's“, ohne Überspringen", (await p.textContent("#introNext")) === "Los geht's" && !(await p.isVisible("#introSkip")));
      await p.click("#introNext"); await p.reload(); await p.waitForTimeout(700);
      check("Einführung nur einmal", !(await p.isVisible("#intro")));
      await p.click("#introOpen"); await p.waitForTimeout(100);
      check("Einführung über Fußzeile erneut aufrufbar", await p.isVisible("#intro"));
      await p.keyboard.press("Escape");
      check("Esc schließt", !(await p.isVisible("#intro")));
      await p.click("#textSize");
      check("Größere Schrift an", await p.evaluate(() => document.documentElement.classList.contains("text-large")) && (await p.getAttribute("#textSize", "aria-pressed")) === "true");
      await p.reload(); await p.waitForTimeout(300);
      check("Schriftgröße gemerkt", await p.evaluate(() => document.documentElement.classList.contains("text-large")));
      const overflow = await p.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      check("Große Schrift: kein seitliches Scrollen", overflow <= 0, overflow);
      await p.click("#textSize");
      check("Wieder normale Schrift", !(await p.evaluate(() => document.documentElement.classList.contains("text-large"))));
      check("Keine Skriptfehler", !p.errors.length, p.errors);
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend() });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${STAFF}#hausmeister`); await p.waitForTimeout(300);
      await p.check("#consentCheck"); await p.click("#consentAccept"); await p.waitForTimeout(400);
      check("Hausmeister bekommt keine Bewohner-Einführung", !(await p.isVisible("#intro")));
      await ctx.close();
    }

    console.log("--- Fehlerüberwachung");
    {
      const ctx = await newContext(browser, { backend: fakeBackend() });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(300);
      await p.evaluate(() => setTimeout(() => { throw new Error("Testfehler vor Zustimmung"); }));
      await p.waitForTimeout(300);
      check("Vor der Zustimmung wird nichts gemeldet", !ctx.requests.some((r) => r.action === "reportError"));
      await acceptConsent(p);
      for (let i = 0; i < 8; i++) await p.evaluate((i) => setTimeout(() => { throw new Error("Testfehler " + i); }), i);
      await p.evaluate(() => setTimeout(() => { throw new Error("Testfehler 0"); }));
      await p.waitForTimeout(600);
      const reps = ctx.requests.filter((r) => r.action === "reportError");
      check("Fehler nach Zustimmung gemeldet (mit PIN, Ansicht, Version), max. 5, ohne Doppelte", reps.length === 5 && reps[0].pin === PIN && reps[0].view === "notfall" && reps[0].version && new Set(reps.map((r) => r.message)).size === 5, reps.map((r) => r.message));
      await ctx.close();
    }

    console.log("--- Sicherheit (Browser)");
    {
      const X = `<img src=x class=pwn onerror="window.__xss=1"><svg class=pwn onload="window.__xss=1"></svg>"'><script class=pwn>window.__xss=1</script>`;
      const evil = (d) => {
        if (d.action === "hmLogin") return { ok: true, user: { name: X, role: "Verwaltung" }, areas: [{ code: "TG", ort: X, activity: X }], activities: [X] };
        if (d.action === "adminOverview") return { ok: true, role: X, polls: [{ id: X, question: X, options: [X], open: true, to: X, only: X, counts: [X], total: X }], news: [{ row: X, title: X, text: X, only: X, from: X, to: X }], work: { days: [{ date: X, planned: X, plannedDone: X, done: [{ time: X, activity: X, ort: X, planned: false, manual: true }, X], missed: [{ activity: X, ort: X, lateOn: X }], open: [{ activity: X, ort: X }] }, X] }, kpi: { open: X, overdue: X, dueSoon: X, avgReactHours: X, slaQuote: X }, months: [{ month: X, Mangel: X }, { month: 5 }], perEntrance: { [X]: X }, tasks: [{ id: X, source: X, type: X, status: X, owner: X, entrance: X, name: X, contact: "javascript:window.__xss=1", details: X, note: X, by: X, created: X, termin: X, photo: "javascript:window.__xss=1", photoDone: X, sla: { light: X, react: X, reactDue: X, doneDue: X } }, { id: "x", sla: X }] };
        if (d.action === "getTasks") return { ok: true, tasks: [{ id: X, source: X, type: X, status: "offen", entrance: X, wohnung: X, name: X, contact: "javascript:window.__xss=1", details: X, ort: X, created: X, owner: X }] };
        if (d.action === "news") return { ok: true, polls: [{ id: X, question: X, options: [X, X], to: X, results: [X, 1] }, X], weather: { at: new Date().toISOString(), days: [{ date: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date()), icon: X, min: X, max: 40 }, { date: new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin" }).format(new Date(Date.now() + 86400000)), icon: "__proto__", min: 1, max: 2 }, { date: X }], alerts: [{ event: X, headline: X, headlineEn: X, severity: X, expires: X }, X] }, items: [{ title: X, text: X, important: true, to: "2026-12-31" }], care: { last: [{ ort: X, activity: X, time: "2026-09-23T08:00:00Z" }], next: [{ activity: X, ort: X, from: "2026-10-01", to: "2026-10-02" }] } };
        if (d.action === "status") return { ok: true, items: [{ id: "T-260924-ABCD", type: X, status: X, created: X }] };
        return { ok: false, error: X };
      };
      const ctx = await newContext(browser, { backend: evil, preset: "resident" });
      const p = await newPage(ctx);
      await p.addInitScript(() => { localStorage.setItem("mieterapp.tickets", JSON.stringify([{ id: "T-260924-ABCD", type: "<img src=x class=pwn>", date: new Date().toISOString() }])); });
      for (const v of ["notfall", "meldungen", "mangel"]) { await p.goto(`${base}?obj=lind6#${v}`); await p.waitForTimeout(700); }
      await p.goto(`${base}?hm=${ADMIN}#hausmeister`); await p.waitForTimeout(800);
      await p.check("#staffTabs input[value=tasks]", { force: true }); await p.waitForTimeout(800);
      await p.goto(`${base}#qrdruck`); await p.waitForTimeout(800);
      await p.goto(`${base}#cockpit`); await p.waitForTimeout(1000);
      await p.click('#cockpitFilter [data-filter="done"]'); await p.click('#cockpitFilter [data-filter="open"]');
      const pwn = await p.evaluate(() => ({ xss: window.__xss || 0, nodes: document.querySelectorAll(".pwn, script:not([src])").length, js: [...document.querySelectorAll("a[href]")].filter((a) => /^\s*javascript:/i.test(a.getAttribute("href"))).length }));
      check("Schadcode aus Server-Antworten wird nicht ausgeführt/eingefügt", !pwn.xss && !pwn.nodes && !pwn.js, pwn);
      await ctx.close();
    }
    {
      const http = require("http");
      const evilSite = http.createServer((req, res) => { res.setHeader("Content-Type", "text/html"); res.end(`<iframe id=f src="${base}?obj=lind6#hausmeister" width=400 height=600></iframe>`); });
      await new Promise((r) => evilSite.listen(0, "127.0.0.1", r));
      const ctx = await newContext(browser);
      const p = await newPage(ctx);
      await p.goto(`http://127.0.0.1:${evilSite.address().port}/`); await p.waitForTimeout(1000);
      check("Einbettung in fremde Seite wird verweigert", /direkt öffnen/.test(await p.frameLocator("#f").locator("body").textContent()));
      evilSite.close(); await ctx.close();
    }
    {
      const ctx = await newContext(browser);
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`);
      const prevented = await p.evaluate(() => { const e = new Event("beforeinstallprompt", { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; });
      check("Keine automatische Installations-Einblendung", prevented);
      await ctx.close();
    }
    console.log("--- Anleitung fürs Hausmeister-Team (erster Start)");
    {
      const ctx = await newContext(browser, { backend: fakeBackend({ tasks: [] }), hmIntro: true });
      const p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6&hm=${STAFF}#hausmeister`); await p.waitForTimeout(300);
      await acceptConsent(p); await p.waitForSelector("#staffArea:not([hidden])"); await p.waitForTimeout(700);
      check("Team: Anleitung erscheint beim ersten Start (große Schrift)", await p.isVisible("#intro") && /Willkommen/.test(await p.textContent("#introTitle")) && await p.$eval("#intro", (e) => e.classList.contains("intro--hm")));
      const titles = [];
      for (let i = 0; i < 5; i++) { titles.push((await p.textContent("#introTitle")).trim()); await p.click("#introNext"); await p.waitForTimeout(100); }
      check("Team: Schritte Willkommen → Scannen → Aufträge → Mangel → Hilfe, dann zu", titles.join("|") === "Willkommen!|Scannen|Aufträge|Mangel|Hilfe" && !(await p.isVisible("#intro")), titles);
      await p.reload(); await p.waitForTimeout(900);
      check("Team: Anleitung nur einmal", !(await p.isVisible("#intro")));
      await p.click("#hmHelp"); await p.waitForTimeout(200);
      check("Team: „❓ Anleitung“ öffnet sie wieder", await p.isVisible("#intro") && /Willkommen/.test(await p.textContent("#introTitle")));
      await p.click("#introSkip");
      check("Team: keine Skriptfehler", !p.errors.length, p.errors);
      await ctx.close();
    }
    {
      const ctx = await newContext(browser, { backend: fakeBackend({}), hmIntro: true, preset: "resident" });
      const p = await newPage(ctx);
      await p.goto(`${base}?hm=${ADMIN}#cockpit`); await p.waitForTimeout(1200);
      check("Verwaltung: keine Hausmeister-Anleitung, kein Anleitungs-Knopf", !(await p.isVisible("#intro")) && !(await p.isVisible("#hmHelp")));
      await ctx.close();
    }

    console.log("--- Hilfe: App auf den Startbildschirm");
    {
      const SAMSUNG = "Mozilla/5.0 (Linux; Android 14; SM-S911B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/25.0 Chrome/121.0.0.0 Mobile Safari/537.36";
      const CHROME = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36";
      const fakePrompt = () => { const e = new Event("beforeinstallprompt", { cancelable: true }); e.prompt = () => { window.__prompted = true; return Promise.resolve(); }; e.userChoice = Promise.resolve({ outcome: "accepted" }); window.dispatchEvent(e); };
      let ctx = await newContext(browser, { preset: "resident", extra: { userAgent: SAMSUNG } });
      let p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(400);
      check("Samsung Internet: Hilfe mit ☰ → „Seite hinzufügen zu“ → „Startbildschirm“", await p.isVisible("#installCard") && /Seite hinzufügen zu/.test(await p.textContent("#installCard")) && /Startbildschirm/.test(await p.textContent("#installCard")));
      await p.evaluate(fakePrompt); await p.waitForTimeout(100);
      check("Samsung Internet: mit Browser-Angebot nur noch „Jetzt hinzufügen“ + bestätigen", await p.isVisible("[data-install-now]"));
      await p.click("[data-install-now]"); await p.waitForTimeout(300);
      check("„Jetzt hinzufügen“ öffnet die Bestätigung des Browsers, danach verschwindet die Hilfe", await p.evaluate(() => window.__prompted === true) && !(await p.isVisible("#installCard")));
      await ctx.close();
      ctx = await newContext(browser, { preset: "resident", extra: { userAgent: CHROME } });
      p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(400);
      await p.evaluate(fakePrompt); await p.waitForTimeout(100);
      check("Chrome: Anleitung ⋮ → „Zum Startbildschirm hinzufügen“, kein Direkt-Knopf", /Zum Startbildschirm hinzufügen/.test(await p.textContent("#installCard")) && !(await p.$("[data-install-now]")));
      await p.click("#installCard [data-install-hide]"); await p.reload(); await p.waitForTimeout(400);
      check("Ausgeblendet bleibt ausgeblendet", !(await p.isVisible("#installCard")));
      await ctx.close();
      ctx = await newContext(browser, { preset: "resident" });
      p = await newPage(ctx);
      await p.goto(`${base}?obj=lind6#notfall`); await p.waitForTimeout(400);
      check("PC: keine Startbildschirm-Hilfe", !(await p.isVisible("#installCard")));
      await ctx.close();
    }
  } catch (err) {
    check("Test lief ohne Abbruch durch", false, String(err && err.stack || err));
  } finally {
    await browser.close();
    server.close();
    try { fs.unlinkSync(video); } catch (e) { /* egal */ }
    summary();
  }
})();
