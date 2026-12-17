#!/usr/bin/env python3
"""
Preisfehler-Radar – Datensammler
--------------------------------
Liest die öffentlichen RSS-Feeds von mydealz.de, filtert Preisfehler heraus,
ermittelt (wenn möglich) den Vergleichspreis, berechnet einen Deal-Score
(0–100) und eine Weiterverkaufs-Schätzung und schreibt alles nach
docs/data/deals.json. Läuft per GitHub Actions alle 15 Minuten.

Nur Python-Standardbibliothek – keine Installation nötig.

Optionale Umgebungsvariablen:
  NTFY_TOPIC       Thema auf ntfy.sh für Push-Nachrichten aufs Handy
  NTFY_MIN_SCORE   ab welchem Score gepusht wird (Standard 70)
  MAX_PAGE_FETCHES wie viele Deal-Seiten pro Lauf nachgeladen werden (Std. 25)
"""
from __future__ import annotations

import html
import json
import math
import os
import re
import sys
import time
import urllib.error
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / "docs" / "data" / "deals.json"

# (URL, alle_übernehmen) – bei False wird nach Preisfehler-Stichworten gefiltert
# (URL-Kandidaten, alle_übernehmen) – der erste Kandidat, der antwortet, wird genutzt
FEEDS = [
    (["https://www.mydealz.de/rss/gruppe/preisfehler"], True),
    (["https://www.mydealz.de/rss/new", "https://www.mydealz.de/rss/alle",
      "https://www.mydealz.de/rss/neu", "https://www.mydealz.de/rss"], False),
    (["https://www.mydealz.de/rss/hot"], False),
]
KEYWORDS = re.compile(
    r"preis\s*-?\s*fehler|preisfehler|price\s*error|fehlerpreis|preis\s*-?\s*bug|"
    r"glitch|falsch\s+ausgezeichnet|fehlbepreis",
    re.I,
)
KEEP_DAYS = 7
UA = "Mozilla/5.0 (compatible; PreisfehlerRadar/1.0; private use)"
MAX_PAGE_FETCHES = int(os.environ.get("MAX_PAGE_FETCHES", "25"))

# Anteil des Normalpreises, den man beim Wiederverkauf realistisch erzielt
# (neu/originalverpackt, privat, nach Abzug von Verhandlungsspielraum)
RESALE_FACTORS = [
    (r"smartphone|handy|iphone|tablet|ipad|konsole|playstation|ps5|xbox|nintendo|switch|"
     r"grafikkarte|gpu|apple|macbook|airpods|kamera|objektiv|lego", 0.80),
    (r"elektronik|technik|computer|laptop|notebook|monitor|tv|fernseher|audio|"
     r"kopfhörer|gaming|smart home|werkzeug|garten", 0.70),
    (r"haushalt|küche|möbel|sport|fahrrad|spielzeug|baby", 0.60),
    (r"mode|fashion|schuhe|kleidung|accessoires|beauty", 0.45),
    (r"lebensmittel|drogerie|getränke|essen|gesundheit", 0.30),
    (r"gutschein|freebie|dienstleistung|reise|urlaub|vertrag|tarif|abo|"
     r"streaming|software|kino|versicherung|finanz", 0.0),
]
DEFAULT_RESALE_FACTOR = 0.60
SHIPPING_COST = 6.0  # typische Versandkosten privat (DHL/Hermes Paket)


# ----------------------------------------------------------------- Helpers
def http_get(url: str, timeout: int = 20, tries: int = 3) -> str | None:
    req = urllib.request.Request(url, headers={
        "User-Agent": UA,
        "Accept": "application/rss+xml, application/xml, text/html;q=0.9, */*;q=0.5",
        "Accept-Language": "de-DE,de;q=0.9",
    })
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return r.read().decode("utf-8", errors="replace")
        except urllib.error.HTTPError as e:
            print(f"  ! {url}: HTTP {e.code}", file=sys.stderr)
            if e.code in (404, 410, 403):
                return None  # dauerhaft – nicht erneut versuchen
            time.sleep(2 * (attempt + 1))
        except (urllib.error.URLError, TimeoutError) as e:
            print(f"  ! {url}: {e} (Versuch {attempt + 1})", file=sys.stderr)
            time.sleep(2 * (attempt + 1))
    return None


def parse_price(text: str | None) -> float | None:
    """'1.299,99 €' -> 1299.99 ; '19€' -> 19.0 ; 'GRATIS' -> 0.0"""
    if not text:
        return None
    t = str(text).strip()
    if re.search(r"gratis|kostenlos|free", t, re.I):
        return 0.0
    m = re.search(r"\d[\d.\s]*(?:,\d{1,2})?|\d+(?:\.\d{1,2})?", t)
    if not m:
        return None
    s = m.group(0).replace(" ", "")
    if "," in s:
        s = s.replace(".", "").replace(",", ".")
    elif re.fullmatch(r"\d{1,3}(\.\d{3})+", s):
        s = s.replace(".", "")
    try:
        return round(float(s), 2)
    except ValueError:
        return None


EURO = r"(\d{1,3}(?:[.\s]\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:€|eur|euro)?"
# Für Vergleichspreise im Text muss ein Euro-Zeichen dabeistehen (sonst matcht z. B. "330 ml")
EURO_REQ = r"(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(?:€|eur\b|euro\b)"
NORMAL_PATTERNS = [
    rf"statt\s*(?:ca\.?\s*)?{EURO_REQ}",
    rf"\buvp[^\d]{{0,15}}{EURO_REQ}",
    rf"vergleichspreis[^\d]{{0,40}}{EURO_REQ}",
    rf"\bpvg[^\d]{{0,25}}{EURO_REQ}",
    rf"idealo[^\d]{{0,30}}{EURO_REQ}",
    rf"geizhals[^\d]{{0,30}}{EURO_REQ}",
    rf"\bsonst[^\d]{{0,25}}{EURO_REQ}",
    rf"\bnormal(?:erweise|preis)?[^\d]{{0,25}}{EURO_REQ}",
    rf"\bregulär[^\d]{{0,20}}{EURO_REQ}",
    rf"günstigster\s+(?:preis|vergleichspreis)[^\d]{{0,30}}{EURO_REQ}",
    rf"(?:reduziert\s+)?von\s*{EURO_REQ}\s*auf",
]


def find_normal_price(text: str, price: float | None) -> float | None:
    found = []
    for p in NORMAL_PATTERNS:
        for m in re.finditer(p, text, re.I):
            v = parse_price(m.group(1))
            if v and (price is None or v > price) and v < 100000 and (not price or v <= price * 80):
                found.append(v)
    if not found:
        return None
    # Der kleinste plausible Vergleichspreis ist am ehrlichsten (Streetprice < UVP)
    return min(found)


def strip_html(s: str) -> str:
    s = re.sub(r"<br\s*/?>|</p>", "\n", s or "", flags=re.I)
    s = re.sub(r"<[^>]+>", " ", s)
    return re.sub(r"[ \t]+", " ", html.unescape(s)).strip()


def local(tag: str) -> str:
    return tag.split("}", 1)[-1].lower()


# ----------------------------------------------------------------- RSS
def parse_feed(xml_text: str) -> list[dict]:
    try:
        root = ET.fromstring(xml_text)
    except ET.ParseError as e:
        print(f"  ! XML-Fehler: {e}", file=sys.stderr)
        return []
    items = []
    for it in root.iter():
        if local(it.tag) != "item":
            continue
        d = {"categories": []}
        for ch in it:
            name = local(ch.tag)
            txt = (ch.text or "").strip()
            if name == "title":
                d["title"] = html.unescape(txt)
            elif name == "link":
                d["link"] = txt
            elif name == "guid":
                d["guid"] = txt
            elif name == "pubdate":
                d["pubDate"] = txt
            elif name in ("description", "encoded"):
                d["description"] = d.get("description", "") + " " + txt
            elif name == "category":
                d["categories"].append(html.unescape(txt))
            elif name == "merchant":  # <pepper:merchant name=".." price=".."/>
                d["merchant"] = ch.attrib.get("name") or txt or None
                if ch.attrib.get("price"):
                    d["priceRaw"] = ch.attrib["price"]
            elif name == "price":
                d.setdefault("priceRaw", txt)
            elif name in ("temperature", "temp", "hotness"):
                d["temperature"] = parse_price(txt)
            elif name in ("content", "thumbnail") and ch.attrib.get("url"):
                d.setdefault("image", ch.attrib["url"])
            elif name == "enclosure" and "image" in ch.attrib.get("type", "image"):
                d.setdefault("image", ch.attrib.get("url"))
        if "image" not in d:
            m = re.search(r'<img[^>]+src="([^"]+)"', d.get("description", ""))
            if m:
                d["image"] = m.group(1)
        if d.get("title") and d.get("link"):
            items.append(d)
    return items


def deal_id(link: str, guid: str | None) -> str:
    m = re.search(r"-(\d{5,})(?:[/?#]|$)", link or "") or re.search(r"(\d{5,})", guid or "")
    return m.group(1) if m else (guid or link)


# ----------------------------------------------------------------- Deal-Seite
def enrich_from_page(d: dict) -> None:
    """Liest Vergleichspreis / Temperatur / Abgelaufen-Status aus der Deal-Seite."""
    page = http_get(d["link"])
    if not page:
        return

    # Auf der Seite stehen auch andere Deals (Empfehlungen). Darum nur Werte nehmen,
    # die am nächsten an "threadId": <unsere ID> stehen.
    tid = re.escape(d["id"])
    anchors = [m.start() for m in re.finditer(
        rf'"threadId"\s*:\s*"?{tid}\b|"name"\s*:\s*"{tid}_\d+"', page)]
    if not anchors:
        d["pageChecked"] = now_iso()
        return
    # Bereich der Empfehlungs-Widgets ausklammern (dort stehen fremde Deals)
    rel = page.find('"relatedDealsWidget"')

    def nearest(pattern, maxdist=3000):
        best = None
        for m in re.finditer(pattern, page):
            if rel != -1 and m.start() > rel and m.start() - rel < 20000 and not any(
                    abs(m.start() - a) < 400 for a in anchors):
                continue
            dist = min(abs(m.start() - a) for a in anchors)
            if dist <= maxdist and (best is None or dist < best[0]):
                best = (dist, m)
        return best[1] if best else None

    def num(key):
        m = nearest(rf'"{key}"\s*:\s*"?(-?\d+(?:\.\d+)?)')
        return float(m.group(1)) if m else None

    nb = num("nextBestPrice")
    if nb and nb > 0 and (d.get("price") is None or d["price"] < nb <= max(d["price"], 1) * 80):
        d["normalPrice"] = nb
        d["normalPriceSource"] = "mydealz-Vergleichspreis"
    pr = num("price")
    if d.get("price") is None and pr is not None:
        d["price"] = pr
    t = num("temperature")
    if t is not None:
        d["temperature"] = round(t)
    m = nearest(r'"isExpired"\s*:\s*(true|false)')
    if m and m.group(1) == "true":
        d["expired"] = True
    if not d.get("image"):
        m = re.search(r'<meta property="og:image" content="([^"]+)"', page)
        if m:
            d["image"] = m.group(1)
    d["pageChecked"] = now_iso()


# ----------------------------------------------------------------- Bewertung
def resale_factor(d: dict) -> float:
    hay = " ".join(d.get("categories", []) + [d.get("title", "")]).lower()
    for pattern, f in RESALE_FACTORS:
        if re.search(pattern, hay):
            return f
    return DEFAULT_RESALE_FACTOR


def score_deal(d: dict) -> dict:
    """Deal-Score 0–100. Gleiche Logik wie im Dashboard (app.js)."""
    price, normal = d.get("price"), d.get("normalPrice")
    temp = d.get("temperature") or 0
    parts = {}

    if price is not None and normal and normal > 0:
        disc = max(0.0, (normal - price) / normal * 100)
        d["discount"] = round(disc, 1)
        # Rabatt: 20 % -> 0 P., 85 % -> 45 P.
        parts["rabatt"] = round(45 * min(1, max(0, (disc - 20) / 65)))
        saving = normal - price
        # Ersparnis in €: 10 € -> ~4, 100 € -> ~10, 1000 € -> 15
        parts["ersparnis"] = round(min(15, max(0, 5 * math.log10(max(saving, 1)))))
    else:
        d["discount"] = None
        parts["rabatt"] = 0
        parts["ersparnis"] = 0

    # Community-Temperatur: 0° -> 0, 300° -> 15, 1000°+ -> 20
    parts["community"] = round(min(20, max(0, 20 * math.log10(1 + max(temp, 0) / 30) / math.log10(34))))
    if temp < 0:
        parts["community"] = -10

    # Frische: Preisfehler sind schnell weg. <1 h -> 10, 24 h -> ~3, 48 h+ -> 0
    age_h = hours_since(d.get("published") or d.get("firstSeen"))
    parts["frische"] = round(max(0, 10 * (1 - min(age_h, 48) / 48) ** 1.7))

    # Sicherheit, dass es wirklich ein Preisfehler ist
    parts["preisfehler"] = 10 if d.get("inGroup") else (6 if KEYWORDS.search(d.get("title", "")) else 2)

    total = sum(parts.values())
    if not normal:
        # Ohne Vergleichspreis kann der Deal nie "Mega" sein
        total = min(total, 55)
    if d.get("expired"):
        total = round(total * 0.3)
    d["scoreParts"] = parts
    d["score"] = int(max(0, min(100, total)))
    return d


def resale_estimate(d: dict) -> dict:
    price, normal = d.get("price"), d.get("normalPrice")
    f = resale_factor(d)
    d["resaleFactor"] = f
    if price is None or not normal or f == 0:
        d["resale"] = None
        return d
    value = normal * f
    profit = value - price - SHIPPING_COST
    roi = profit / price * 100 if price > 0 else None
    d["resale"] = {"value": round(value, 2), "profit": round(profit, 2),
                   "roi": round(roi, 1) if roi is not None else None}
    return d


# ----------------------------------------------------------------- Zeit
def now_iso() -> str:
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def to_iso(rfc822: str | None) -> str | None:
    if not rfc822:
        return None
    try:
        return parsedate_to_datetime(rfc822).astimezone(timezone.utc).replace(microsecond=0).isoformat()
    except (TypeError, ValueError):
        return None


def hours_since(iso: str | None) -> float:
    if not iso:
        return 999
    try:
        return (datetime.now(timezone.utc) - datetime.fromisoformat(iso)).total_seconds() / 3600
    except ValueError:
        return 999


# ----------------------------------------------------------------- Push
def push_ntfy(d: dict) -> None:
    topic = os.environ.get("NTFY_TOPIC")
    if not topic:
        return
    r = d.get("resale") or {}
    body = f"{d.get('price', '?')} € statt {d.get('normalPrice', '?')} € · Score {d['score']}"
    if r.get("profit") is not None:
        body += f" · Wiederverkauf ~{r['profit']:+.0f} €"
    req = urllib.request.Request(
        f"https://ntfy.sh/{topic}", data=body.encode(), method="POST",
        headers={"Title": d["title"][:120].encode("utf-8").decode("latin-1", "ignore"),
                 "Click": d["link"], "Tags": "fire", "Priority": "high" if d["score"] >= 85 else "default"})
    try:
        urllib.request.urlopen(req, timeout=10).read()
    except Exception as e:  # noqa: BLE001
        print(f"  ! ntfy: {e}", file=sys.stderr)


# ----------------------------------------------------------------- Main
def main() -> int:
    old = {}
    if OUT.exists():
        try:
            prev_file = json.loads(OUT.read_text("utf-8"))
            if not prev_file.get("sample"):
                old = {d["id"]: d for d in prev_file.get("deals", [])
                       if "beispiel-" not in d.get("link", "")}
        except (json.JSONDecodeError, KeyError):
            old = {}

    fresh: dict[str, dict] = {}
    feed_status = []
    for candidates, take_all in FEEDS:
        txt, url = None, candidates[0]
        for url in candidates:
            print(f"→ {url}")
            txt = http_get(url, tries=2)
            if txt and "<item" in txt:
                break
            txt = None
        if not txt:
            feed_status.append({"url": candidates[0], "ok": False})
            continue
        items = parse_feed(txt)
        feed_status.append({"url": url, "ok": True, "items": len(items)})
        for it in items:
            text = f"{it.get('title', '')} {strip_html(it.get('description', ''))}"
            if not take_all and not KEYWORDS.search(text):
                continue
            did = deal_id(it["link"], it.get("guid"))
            d = fresh.get(did) or {}
            d.update({
                "id": did,
                "title": it["title"],
                "link": it["link"],
                "merchant": it.get("merchant") or d.get("merchant"),
                "image": it.get("image") or d.get("image"),
                "categories": it.get("categories") or d.get("categories", []),
                "published": to_iso(it.get("pubDate")) or d.get("published"),
                "inGroup": d.get("inGroup") or take_all,
                "snippet": strip_html(it.get("description", ""))[:280],
            })
            price = parse_price(it.get("priceRaw"))
            if price is None:
                m = re.search(rf"(?:für|nur|ab|jetzt)\s*{EURO}", it["title"], re.I) or \
                    re.search(r"(\d+(?:[.,]\d{1,2})?)\s*€", it["title"])
                price = parse_price(m.group(1)) if m else None
            d["price"] = price
            if it.get("temperature") is not None:
                d["temperature"] = it["temperature"]
            nprice = find_normal_price(text, price)
            if nprice:
                d["normalPrice"] = nprice
                d["normalPriceSource"] = "aus Dealtext"
            fresh[did] = d
        time.sleep(1)

    # Mit Bestand zusammenführen
    merged = dict(old)
    new_ids = []
    for did, d in fresh.items():
        prev = merged.get(did, {})
        if not prev:
            new_ids.append(did)
        base = {**prev, **{k: v for k, v in d.items() if v not in (None, [], "")}}
        # Bereits besseren Vergleichspreis (von der Deal-Seite) nicht überschreiben
        if prev.get("normalPriceSource") == "aus Dealtext" and d.get("normalPriceSource") != "aus Dealtext":
            base.pop("normalPrice", None)
            base.pop("normalPriceSource", None)
        if prev.get("normalPriceSource") == "mydealz-Vergleichspreis":
            base["normalPrice"] = prev["normalPrice"]
            base["normalPriceSource"] = prev["normalPriceSource"]
        base["firstSeen"] = prev.get("firstSeen") or now_iso()
        base["lastSeen"] = now_iso()
        merged[did] = base

    # Deal-Seiten nachladen: neue zuerst, dann junge Deals für Temperatur-Update
    queue = sorted(
        (d for d in merged.values()
         if not d.get("pageChecked") or hours_since(d.get("published") or d.get("firstSeen")) < 48),
        key=lambda d: (bool(d.get("pageChecked")), d["id"] not in new_ids, -hours_since(d.get("pageChecked"))),
    )
    fetched = 0
    for d in queue:
        if fetched >= MAX_PAGE_FETCHES:
            break
        if d.get("pageChecked") and hours_since(d.get("pageChecked")) < 0.9:
            continue
        enrich_from_page(d)
        fetched += 1
        time.sleep(1.5)

    # Alte Deals entfernen, bewerten, sortieren
    cutoff = KEEP_DAYS * 24
    deals = [resale_estimate(score_deal(d)) for d in merged.values()
             if hours_since(d.get("published") or d.get("firstSeen")) < cutoff]
    deals.sort(key=lambda d: (-d["score"], d.get("published") or ""))

    threshold = int(os.environ.get("NTFY_MIN_SCORE", "70"))
    for d in deals:
        if d["id"] in new_ids and d["score"] >= threshold and not d.get("expired") and old:
            push_ntfy(d)

    if os.environ.get("DEBUG_DUMP") and merged:
        probe = next(iter(merged.values()))
        page = http_get(probe["link"]) or ""
        i = page.find('"threadId"')
        snippets = {k: [page[max(0, m.start() - 1200):m.start() + 600] for m in re.finditer(k, page)][:2]
                    for k in ('"isExpired"', probe["id"] + "_1")}
        dbg = ROOT / "debug"
        dbg.mkdir(exist_ok=True)
        (dbg / "page.html").write_text(page, "utf-8")
        p2 = [x for x in merged.values() if x["id"] != probe["id"]]
        if p2:
            (dbg / "page2.html").write_text(http_get(p2[0]["link"]) or "", "utf-8")
            (dbg / "page2_id.txt").write_text(p2[0]["id"], "utf-8")
        (dbg / "page.json").write_text(json.dumps({"link": probe["link"], "len": len(page),
                                                   "snippets": snippets}, ensure_ascii=False, indent=1), "utf-8")
        feed = http_get(FEEDS[0][0][0]) or ""
        (dbg / "feed_item.xml").write_text(feed[:600] + "\n...\n" + feed[feed.find("<item"):feed.find("</item>") + 7], "utf-8")

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(json.dumps({
        "updated": now_iso(),
        "feeds": feed_status,
        "newIds": new_ids,
        "deals": deals,
    }, ensure_ascii=False, indent=1), "utf-8")
    print(f"✓ {len(deals)} Deals gespeichert ({len(new_ids)} neu, {fetched} Seiten geprüft)")
    return 0 if any(f["ok"] for f in feed_status) else 1


if __name__ == "__main__":
    sys.exit(main())
