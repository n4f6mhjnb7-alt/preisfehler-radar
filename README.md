# 🔥 Preisfehler-Radar

Dein privates Handy-Dashboard für Preisfehler auf mydealz.de: mit Deal-Score (0–100),
Weiterverkaufs-Check, Wegwischen, Merkliste und Push-Benachrichtigung.
Läuft kostenlos auf GitHub, ganz ohne eigenen Server.

## So funktioniert's
- **GitHub Actions** startet alle 15 Minuten `scripts/fetch_deals.py`. Das Skript liest die mydealz-Feeds
  (mydealz-Gruppe „Preisfehler“, neue/heiße mydealz-Deals sowie Dealdoktor, Schnäppchenfuchs und mein-deal – jeweils mit Preisfehler-Stichwort; doppelte Deals werden zusammengelegt), holt den Vergleichspreis von der
  Deal-Seite, bewertet alles und speichert es in `docs/data/deals.json`.
- **GitHub Pages** zeigt das Dashboard (`docs/`). Quellen: mydealz, Dealdoktor, Schnäppchenfuchs, mein-deal (nur deutsche Seiten). Die Seite lädt sich auch selbst alle 15 Minuten neu.
- Was du wegklickst oder dir merkst, bleibt **auf deinem Gerät** gespeichert.

## Einrichtung (ca. 10 Minuten, kostenlos)
1. Auf github.com ein Konto anlegen → **New repository** → Name z. B. `preisfehler-radar` → *Public*
   (bei privaten Repos ist Pages nur in bezahlten Tarifen verfügbar).
2. **Add file → Upload files** → den kompletten Inhalt dieses Ordners hochladen (auch den Ordner `.github`!).
3. **Settings → Pages** → Source: *Deploy from a branch* → Branch `main`, Ordner `/docs` → Save.
4. **Settings → Actions → General** → *Workflow permissions* → **Read and write permissions** → Save.
5. **Actions** → „Preisfehler abrufen“ → **Run workflow** (erster Abruf; danach automatisch alle 15 Min.).
6. Am Handy `https://DEINNAME.github.io/preisfehler-radar/` öffnen →
   iPhone: Teilen → **Zum Home-Bildschirm** · Android: ⋮ → **App installieren**.

## Push aufs Handy, auch wenn die App zu ist (empfohlen)
1. App **ntfy** installieren (iOS/Android, kostenlos) → ein zufälliges Thema abonnieren, z. B. `pf-k8x3m9q2`.
2. Im Repo: **Settings → Secrets and variables → Actions → New repository secret**
   Name `NTFY_TOPIC`, Wert = dein Thema.
3. Optional unter *Variables*: `NTFY_MIN_SCORE` (Standard 70).
Dann kommt bei jedem neuen Preisfehler ab Score 70 sofort eine Push-Nachricht.

## Der Score (0–100)
| Teil | max. | Logik |
|---|---|---|
| Rabatt | 45 | ab 20 % Rabatt gegenüber Vergleichspreis, Maximum bei 85 % |
| Ersparnis € | 15 | logarithmisch: 10 € ≈ 5, 100 € ≈ 10, 1.000 € = 15 |
| Community | 20 | mydealz-Temperatur; negative Temperatur = −10 |
| Frische | 10 | < 1 h volle Punkte, nach 48 h null |
| Preisfehler-Sicherheit | 10 | Gruppe „Preisfehler“ = 10, nur Stichwort = 6 |
| Nur lokal | −8 | Deal gilt nur in einzelnen Filialen |

Ohne Vergleichspreis höchstens 55 Punkte, abgelaufen ×0,3.
Stufen: **MEGA** ≥ 80 · **Top** ≥ 65 · **Gut** ≥ 45 · **Okay** ≥ 25.

## Weiterverkauf
Verkaufspreis ≈ Vergleichspreis × Kategorie-Faktor (Konsolen/Apple/LEGO 80 %, Elektronik 70 %,
Haushalt 60 %, Mode 45 %, Lebensmittel 30 %, Gutscheine/Verträge 0 %) − Gebühren − Versand − Kaufpreis.
„Lohnt sich“ = Gewinn ≥ dein Mindestgewinn (Std. 25 €) **und** Rendite ≥ 20 %.
Plattform, Versand, Faktor und Mindestgewinn stellst du in der App ein.
Über **i** auf jeder Karte kommst du direkt zu idealo, Geizhals, **eBay verkaufte Artikel** und Kleinanzeigen.

⚠️ Händler stornieren Preisfehler-Bestellungen häufig (in DE meist zulässig). Wer regelmäßig mit
Gewinnabsicht weiterverkauft, gilt schnell als gewerblich (Gewerbe, Steuern, Gewährleistung).
Die Werte sind Schätzungen, keine Garantie.

## Anpassen
- Feeds/Stichwörter: `FEEDS` und `KEYWORDS` oben in `scripts/fetch_deals.py`
- Kategorie-Faktoren: `RESALE_FACTORS` (Python) – im Dashboard per Regler feinjustierbar
- Farben: `docs/style.css` (`--brand`)

Inoffizielles Privat-Tool, keine Verbindung zu mydealz/Pepper. Es nutzt nur öffentliche RSS-Feeds und
lädt pro Lauf höchstens 25 Deal-Seiten mit Pausen dazwischen.
