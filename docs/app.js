/* Preisfehler-Radar – Dashboard-Logik */
(() => {
  "use strict";
  const REFRESH_MS = 15 * 60 * 1000;
  const DATA_URL = "data/deals.json";
  const $ = (s, r = document) => r.querySelector(s);

  // ---------- Zustand (bleibt auf dem Gerät gespeichert) ----------
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem("pf_" + k)) ?? d; } catch { return d; } },
    set(k, v) { localStorage.setItem("pf_" + k, JSON.stringify(v)); },
  };
  const DEFAULTS = { platform: "ebay_privat", shipping: 6, resaleAdj: 0, minProfit: 25,
                     notifyScore: 70, showExpired: false, notify: false };
  let settings = { ...DEFAULTS, ...store.get("settings", {}) };
  let hidden = new Set(store.get("hidden", []));
  let favs = new Set(store.get("favs", []));
  let seen = new Set(store.get("seen", []));
  let filter = "all", sortBy = store.get("sort", "score"), query = "", srcFilter = store.get("src", "");
  const SOURCES = { mydealz: "mydealz", dealdoktor: "Dealdoktor", schnaeppchenfuchs: "Schnäppchenfuchs", "mein-deal": "mein-deal" };
  let data = { deals: [] }, lastFetch = 0, lastUndo = null;

  const PLATFORMS = {
    kleinanzeigen: { name: "Kleinanzeigen", pct: 0, fix: 0, ship: true, mult: 1 },
    ebay_privat:   { name: "eBay privat",   pct: 0, fix: 0, ship: true, mult: 1 },
    ebay_gewerbe:  { name: "eBay gewerbl.", pct: 0.11, fix: 0.35, ship: true, mult: 1 },
    rebuy:         { name: "Ankaufportal",  pct: 0, fix: 0, ship: false, mult: null }, // fester Ankaufsatz
  };

  // ---------- Bewertung (gleiche Logik wie scripts/fetch_deals.py) ----------
  const hoursSince = iso => iso ? (Date.now() - new Date(iso).getTime()) / 36e5 : 999;
  function score(d) {
    const p = {};
    const { price, normalPrice: n } = d;
    const temp = d.temperature || 0;
    if (price != null && n > 0) {
      const disc = Math.max(0, (n - price) / n * 100);
      d.discount = Math.round(disc * 10) / 10;
      p.rabatt = Math.round(45 * Math.min(1, Math.max(0, (disc - 20) / 65)));
      p.ersparnis = Math.round(Math.min(15, Math.max(0, 5 * Math.log10(Math.max(n - price, 1)))));
    } else { d.discount = null; p.rabatt = 0; p.ersparnis = 0; }
    p.community = temp < 0 ? -10 :
      Math.round(Math.min(20, Math.max(0, 20 * Math.log10(1 + temp / 30) / Math.log10(34))));
    if (d.temperature == null && (d.source || "mydealz") !== "mydealz") p.community = 8;
    const age = hoursSince(d.published || d.firstSeen);
    p.frische = Math.round(Math.max(0, 10 * Math.pow(1 - Math.min(age, 48) / 48, 1.7)));
    p.preisfehler = d.inGroup ? 10 : (/preis\s*-?\s*fehler|price\s*error|fehlerpreis/i.test(d.title) ? 6 : 2);
    p.lokal = d.local ? -8 : 0;
    let total = Object.values(p).reduce((a, b) => a + b, 0);
    if (!n) total = Math.min(total, 55);
    if (d.expired) total = Math.round(total * 0.3);
    d.scoreParts = p;
    d.score = Math.max(0, Math.min(100, total));
    return d;
  }
  const grade = s => s >= 80 ? ["MEGA", "#E3173E"] : s >= 65 ? ["Top", "#F7641B"] :
                     s >= 45 ? ["Gut", "#F79A1B"] : s >= 25 ? ["Okay", "#8A94A6"] : ["Schwach", "#B0B7C3"];

  function resale(d) {
    const pf = PLATFORMS[settings.platform];
    const f = (d.resaleFactor ?? 0.6);
    if (d.price == null || !d.normalPrice || f === 0) return null;
    let value = pf.mult === null ? d.normalPrice * 0.5 : d.normalPrice * Math.min(0.95, Math.max(0, f + settings.resaleAdj / 100));
    const fees = value * pf.pct + (value > 0 ? pf.fix : 0);
    const ship = pf.ship ? Number(settings.shipping) || 0 : 0;
    const profit = value - fees - ship - d.price;
    const roi = d.price > 0 ? profit / d.price * 100 : null;
    const verdict = profit >= settings.minProfit && (roi == null || roi >= 20) ? "yes" : profit >= 5 ? "maybe" : "no";
    return { value, fees, ship, profit, roi, verdict, platform: pf.name };
  }

  // ---------- Formatierung ----------
  const eur = v => v == null ? "–" : v.toLocaleString("de-DE", { style: "currency", currency: "EUR",
    maximumFractionDigits: v % 1 === 0 && Math.abs(v) >= 100 ? 0 : 2 });
  const ago = iso => {
    const h = hoursSince(iso);
    if (h > 900) return "";
    if (h < 1) return `vor ${Math.max(1, Math.round(h * 60))} Min.`;
    if (h < 24) return `vor ${Math.round(h)} Std.`;
    return `vor ${Math.round(h / 24)} T.`;
  };

  // ---------- Darstellung ----------
  function visible() {
    let list = data.deals.filter(d => !hidden.has(d.id) && (settings.showExpired || !d.expired));
    if (query) { const q = query.toLowerCase(); list = list.filter(d => (d.title + " " + (d.merchant || "")).toLowerCase().includes(q)); }
    if (srcFilter) list = list.filter(d => (d.source || "mydealz") === srcFilter || (d.alsoOn || []).includes(srcFilter));
    if (filter === "top") list = list.filter(d => d.score >= 70);
    if (filter === "resale") list = list.filter(d => d._r && d._r.verdict === "yes");
    if (filter === "new") list = list.filter(d => d._new);
    if (filter === "fav") list = data.deals.filter(d => favs.has(d.id));
    const by = {
      score: (a, b) => b.score - a.score,
      new: (a, b) => (b.published || b.firstSeen || "").localeCompare(a.published || a.firstSeen || ""),
      discount: (a, b) => (b.discount ?? -1) - (a.discount ?? -1),
      profit: (a, b) => (b._r?.profit ?? -1e9) - (a._r?.profit ?? -1e9),
      temp: (a, b) => (b.temperature ?? -1e9) - (a.temperature ?? -1e9),
    }[sortBy];
    return list.sort(by);
  }

  function render() {
    data.deals.forEach(d => { score(d); d._r = resale(d); });
    const list = visible();
    const box = $("#list"); box.textContent = "";
    const tpl = $("#cardTpl");
    for (const d of list) box.appendChild(card(d, tpl));
    $("#empty").hidden = list.length > 0;
    renderKpis();
    $("#hiddenCount").textContent = hidden.size;
  }

  function card(d, tpl) {
    const el = tpl.content.firstElementChild.cloneNode(true);
    el.dataset.id = d.id;
    el.classList.toggle("is-new", !!d._new);
    el.classList.toggle("expired", !!d.expired);
    el.classList.toggle("local", !!d.local);
    const img = $(".thumb img", el);
    if (d.image) img.src = d.image; else img.replaceWith(Object.assign(document.createElement("span"), { textContent: "🏷️" }));
    const t = $(".temp", el);
    if (d.temperature != null) {
      t.textContent = `${Math.round(d.temperature)}°`;
      t.classList.add(d.temperature >= 300 ? "hot" : d.temperature < 0 ? "cold" : "warm");
    } else t.remove();
    $(".merchant", el).textContent = d.merchant || "";
    const src = $(".src", el);
    src.textContent = SOURCES[d.source || "mydealz"] || d.source;
    src.dataset.src = d.source || "mydealz";
    if (d.alsoOn?.length) src.title = "auch auf " + d.alsoOn.map(x => SOURCES[x] || x).join(", ");
    if (d.alsoOn?.length) src.textContent += " +" + d.alsoOn.length;
    $(".age", el).textContent = ago(d.published || d.firstSeen);
    $(".title", el).textContent = d.title;
    $(".price", el).textContent = d.price === 0 ? "GRATIS" : eur(d.price);
    $(".normal", el).textContent = d.normalPrice ? eur(d.normalPrice) : "";
    $(".disc", el).textContent = d.discount != null ? `−${Math.round(d.discount)} %` : "Vergleichspreis fehlt";
    if (d.discount == null) $(".disc", el).style.color = "var(--muted)";

    const [label, color] = grade(d.score);
    $(".score b", el).textContent = d.score;
    $(".score small", el).textContent = label;
    $(".score small", el).style.color = color;
    const arc = $(".score .arc", el);
    arc.style.stroke = color;
    arc.style.strokeDashoffset = 100 - d.score;

    const r = d._r, rb = $(".resale", el);
    if (!r) {
      rb.className = "resale none";
      rb.textContent = d.resaleFactor === 0 ? "💤 Nicht weiterverkaufbar (Gutschein/Vertrag/Service)"
                                            : "Weiterverkauf: ohne Vergleichspreis nicht schätzbar";
    } else {
      rb.className = "resale " + r.verdict;
      rb.innerHTML = `
        <div><span>Verkauf ca.</span><b>${eur(r.value)}</b></div>
        <div><span>Gewinn</span><b class="${r.profit >= 0 ? "pos" : "neg"}">${r.profit >= 0 ? "+" : ""}${eur(r.profit)}</b></div>
        <div><span>Rendite</span><b>${r.roi == null ? "∞" : Math.round(r.roi) + " %"}</b></div>
        <div class="verdict">${{ yes: "✅ Kauf & Wiederverkauf lohnt sich", maybe: "🤏 Knapp – nur wenn du es eh willst",
                                 no: "❌ Lohnt sich nicht zum Weiterverkauf" }[r.verdict]} · ${r.platform}</div>`;
    }
    const go = $(".go", el); go.href = d.link;
    go.addEventListener("click", () => markSeen(d.id));
    const fav = $(".fav", el);
    const paintFav = () => { fav.textContent = favs.has(d.id) ? "★" : "☆"; fav.classList.toggle("on", favs.has(d.id)); };
    paintFav();
    fav.addEventListener("click", () => { favs.has(d.id) ? favs.delete(d.id) : favs.add(d.id); store.set("favs", [...favs]); paintFav(); });
    $(".hide", el).addEventListener("click", () => dismiss(el, d));
    $(".info", el).addEventListener("click", () => {
      const det = $(".details", el);
      if (det.hidden) det.innerHTML = details(d);
      det.hidden = !det.hidden;
    });
    swipe(el, d);
    return el;
  }

  function details(d) {
    const p = d.scoreParts, r = d._r;
    const rows = [
      ["Rabatt", `${p.rabatt} / 45`], ["Ersparnis", `${p.ersparnis} / 15`], ["Community", `${p.community} / 20`],
      ["Frische", `${p.frische} / 10`], ["Preisfehler-Sicherheit", `${p.preisfehler} / 10`],
      ...(p.lokal ? [["Nur lokal (Filiale)", `${p.lokal}`]] : []),
      ["Quelle", [d.source || "mydealz", ...(d.alsoOn || [])].map(x => SOURCES[x] || x).join(", ")],
      ["Vergleichspreis-Quelle", d.normalPriceSource || "–"],
      ["Wiederverkaufs-Faktor", Math.round(((d.resaleFactor ?? .6) + settings.resaleAdj / 100) * 100) + " %"],
    ];
    if (r) rows.push(["Gebühren + Versand", eur(r.fees + r.ship)]);
    if (d.categories?.length) rows.push(["Kategorie", d.categories.join(", ")]);
    const esc = s => String(s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
    const q = encodeURIComponent(d.title.replace(/\s*[-–|(].*$/, "").slice(0, 60));
    return `<table>${rows.map(([a, b]) => `<tr><td>${a}</td><td>${esc(b)}</td></tr>`).join("")}</table>
      ${d.snippet ? `<p>${esc(d.snippet)}</p>` : ""}
      <p>Preise gegenchecken:
        <a href="https://www.idealo.de/preisvergleich/MainSearchProductCategory.html?q=${q}" target="_blank" rel="noopener">idealo</a> ·
        <a href="https://geizhals.de/?fs=${q}" target="_blank" rel="noopener">Geizhals</a> ·
        <a href="https://www.ebay.de/sch/i.html?_nkw=${q}&LH_Sold=1&LH_Complete=1" target="_blank" rel="noopener">eBay verkauft</a> ·
        <a href="https://www.kleinanzeigen.de/s-${q}/k0" target="_blank" rel="noopener">Kleinanzeigen</a></p>`;
  }

  function renderKpis() {
    const active = data.deals.filter(d => !d.expired && !hidden.has(d.id));
    const best = active.reduce((m, d) => Math.max(m, d.score), 0);
    const resaleOk = active.filter(d => d._r?.verdict === "yes");
    const profit = resaleOk.reduce((s, d) => s + d._r.profit, 0);
    $("#kpis").innerHTML = [
      [active.length, "aktiv"], [active.filter(d => d._new).length, "neu"],
      [best, "Top-Score"], [resaleOk.length ? "+" + Math.round(profit) + " €" : "–", "Gewinn mögl."],
    ].map(([v, l]) => `<div class="kpi"><b>${v}</b><span>${l}</span></div>`).join("");
  }

  // ---------- Ausblenden mit Wischen + Rückgängig ----------
  function dismiss(el, d) {
    hidden.add(d.id); store.set("hidden", [...hidden]);
    el.classList.add("removing");
    setTimeout(() => { render(); }, 260);
    lastUndo = d.id;
    toast(`„${d.title.slice(0, 32)}…“ ausgeblendet`);
  }
  function swipe(el, d) {
    const inner = [...el.children].filter(c => !c.classList.contains("swipe-bg"));
    const bg = $(".swipe-bg", el);
    let x0 = null, y0 = 0, dx = 0, locked = false;
    el.addEventListener("touchstart", e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; dx = 0; locked = false; }, { passive: true });
    el.addEventListener("touchmove", e => {
      if (x0 === null) return;
      const mx = e.touches[0].clientX - x0, my = e.touches[0].clientY - y0;
      if (!locked && Math.abs(my) > Math.abs(mx)) { x0 = null; return; }
      locked = true; dx = Math.min(0, mx);
      inner.forEach(c => c.style.transform = `translateX(${dx}px)`);
      bg.style.opacity = Math.min(1, -dx / 120);
    }, { passive: true });
    el.addEventListener("touchend", () => {
      if (x0 === null) return;
      if (dx < -110) dismiss(el, d);
      else { inner.forEach(c => { c.style.transition = "transform .2s"; c.style.transform = ""; }); bg.style.opacity = 0; }
      x0 = null;
    });
  }
  let toastTimer;
  function toast(msg, undo = true) {
    $("#toastText").textContent = msg;
    $("#undoBtn").hidden = !undo;
    $("#toast").hidden = false;
    clearTimeout(toastTimer); toastTimer = setTimeout(() => $("#toast").hidden = true, 5000);
  }
  $("#undoBtn").addEventListener("click", () => {
    if (lastUndo) { hidden.delete(lastUndo); store.set("hidden", [...hidden]); lastUndo = null; render(); }
    $("#toast").hidden = true;
  });

  function markSeen(id) { seen.add(id); store.set("seen", [...seen].slice(-2000)); }

  // ---------- Laden + automatische Aktualisierung ----------
  async function load(manual = false) {
    const btn = $("#refreshBtn"); btn.classList.add("spin");
    try {
      const res = await fetch(`${DATA_URL}?t=${Date.now()}`, { cache: "no-store" });
      if (!res.ok) throw new Error(res.status);
      const fresh = await res.json();
      const firstRun = seen.size === 0 && !store.get("initialized", false);
      fresh.deals.forEach(d => { d._new = !firstRun && !seen.has(d.id); });
      const newcomers = fresh.deals.filter(d => d._new && !hidden.has(d.id) && !d.expired);
      data = fresh; lastFetch = Date.now();
      render();
      notifyNew(newcomers);
      // Alles Gezeigte gilt beim nächsten Laden als gesehen
      fresh.deals.forEach(d => seen.add(d.id)); store.set("seen", [...seen].slice(-2000)); store.set("initialized", true);
      // Ausgeblendete aufräumen, die es nicht mehr gibt
      const ids = new Set(fresh.deals.map(d => d.id));
      hidden = new Set([...hidden].filter(id => ids.has(id))); store.set("hidden", [...hidden]);
      updateStatus();
      if (manual) toast(newcomers.length ? `${newcomers.length} neue Preisfehler` : "Keine neuen Preisfehler", false);
    } catch (e) {
      $("#status").textContent = "⚠️ Daten konnten nicht geladen werden";
      if (manual) toast("Laden fehlgeschlagen – bist du online?", false);
    } finally { btn.classList.remove("spin"); }
  }
  function updateStatus() {
    if (!data.updated) return;
    const nextIn = Math.max(0, REFRESH_MS - (Date.now() - lastFetch));
    const age = Math.round((Date.now() - new Date(data.updated).getTime()) / 60000);
    const t = new Date(data.updated).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    $("#status").textContent = `Daten von ${t} (${age < 1 ? "gerade eben" : "vor " + age + " Min."})` +
      (age > 40 ? " ⚠️" : "") + (data.sample ? " · Beispieldaten" : "");
    $("#progressBar").style.width = `${100 - nextIn / REFRESH_MS * 100}%`;
  }
  setInterval(() => { updateStatus(); if (Date.now() - lastFetch >= REFRESH_MS) load(); }, 20000);
  document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - lastFetch > 60000) load(); });

  async function notifyNew(list) {
    if (!settings.notify || !("Notification" in window) || Notification.permission !== "granted") return;
    const top = list.filter(d => d.score >= settings.notifyScore);
    if (!top.length) return;
    const best = top.sort((a, b) => b.score - a.score)[0];
    const reg = await navigator.serviceWorker?.getRegistration();
    const opts = { body: `${eur(best.price)} statt ${eur(best.normalPrice)} · Score ${best.score}` +
                         (top.length > 1 ? ` (+${top.length - 1} weitere)` : ""), icon: "icons/icon-192.png", data: best.link, tag: "pf" };
    reg ? reg.showNotification(`🔥 ${best.title.slice(0, 60)}`, opts) : new Notification(best.title, opts);
  }

  // ---------- Bedienelemente ----------
  $("#refreshBtn").addEventListener("click", () => load(true));
  $("#filters").addEventListener("click", e => {
    const b = e.target.closest("button"); if (!b) return;
    filter = b.dataset.f;
    document.querySelectorAll("#filters button").forEach(x => x.classList.toggle("active", x === b));
    render();
  });
  $("#sort").value = sortBy;
  $("#sort").addEventListener("change", e => { sortBy = e.target.value; store.set("sort", sortBy); render(); });
  const srcSel = $("#source");
  srcSel.innerHTML = `<option value="">Alle Seiten</option>` +
    Object.entries(SOURCES).map(([k, v]) => `<option value="${k}">${v}</option>`).join("");
  srcSel.value = srcFilter;
  srcSel.addEventListener("change", e => { srcFilter = e.target.value; store.set("src", srcFilter); render(); });
  $("#search").addEventListener("input", e => { query = e.target.value.trim(); render(); });
  $("#howBtn").addEventListener("click", () => $("#how").showModal());

  const dlg = $("#settings"), form = dlg.querySelector("form");
  const adjLabel = () => $("#adjLabel").textContent =
    `${settings.resaleAdj > 0 ? "+" : ""}${settings.resaleAdj} Prozentpunkte gegenüber der Kategorie-Schätzung`;
  $("#settingsBtn").addEventListener("click", () => {
    for (const [k, v] of Object.entries(settings)) {
      const i = form.elements[k]; if (!i) continue;
      i.type === "checkbox" ? (i.checked = v) : (i.value = v);
    }
    adjLabel(); dlg.showModal();
  });
  form.addEventListener("input", async e => {
    const i = e.target; if (!i.name) return;
    settings[i.name] = i.type === "checkbox" ? i.checked : (i.type === "number" || i.type === "range") ? Number(i.value) : i.value;
    if (i.name === "notify" && i.checked && "Notification" in window) {
      const p = await Notification.requestPermission();
      if (p !== "granted") { settings.notify = false; i.checked = false; toast("Benachrichtigungen wurden nicht erlaubt", false); }
    }
    store.set("settings", settings); adjLabel(); render();
  });
  $("#resetHidden").addEventListener("click", () => { hidden.clear(); store.set("hidden", []); render(); });

  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
  load();
})();
