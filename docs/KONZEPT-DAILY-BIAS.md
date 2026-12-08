# orderflow-binance – Konzept „Daily Bias": Setup-Labor und Tagesplan

Stand: 2026-12-03 · Fassung 5 · Status: **entschieden** (alle Punkte in §1 am 2026-12-02 vom Nutzer
entschieden). LAB-0 erledigt (Befunde §10), LAB-1 umgesetzt (Stand §11), LAB-2a umgesetzt (Stand §12), LAB-2b umgesetzt
(Stand §13), LAB-2b.2 umgesetzt (Branch `feat/lab-2b2`, Stand §14; läuft nur auf dem Mac), LAB-3 umgesetzt (Branch
`feat/lab-3`, Stand §15; Berichtsseite, rein lesend), LAB-3b vorbereitet (Branch `feat/lab-3b`, Stand §16; Menüeintrag,
Ergebnis-Paket, Server-Einbindung – nicht ausgerollt). Ergänzt [`KONZEPT.md`](KONZEPT.md).

Kennzeichnung: **[Code]** im Quelltext nachgesehen (`main`, `bcccb54`) · **[Doku]** nur aus
`KONZEPT.md`/`deploy/RUNBOOK.md`, **in der Datenbank nicht nachgeprüft** · **[gerechnet]** nachgerechnet ·
**[Annahme]** nicht belegt · **[zu messen]** unbekannt, wird in der genannten Etappe bestimmt.
Analysewerkzeug, **keine Anlageberatung, kein Signaldienst.**

---

## 0. Kurzfassung für den Nutzer

**Was entsteht.** Zwei Dinge auf demselben Kern:

1. **Setup-Labor.** Du beschreibst ein Setup aus Bausteinen – Kontextfilter, Zone, Annäherungsrichtung,
   Auslöser, Invalidierung, Ziel – als kleine Datei. Das Werkzeug sucht alle Tage der Historie, an denen
   es eingetreten wäre, und zeigt je Setup: Fallzahl, Ergebnis in R nach Kosten mit Unsicherheitsbereich,
   Vergleich gegen Zufallspreise, und die Liste der einzelnen Ereignisse mit Sprung in den Chart.
2. **Tagesplan-Ebene.** Der Chart zeigt für heute den Kontext, die Zonen und die Szenarien der Setups,
   die du aktiviert hast.

Dein Beispiel (bearish, VAL von unten, Short, Absorption) ist **eines von mehreren mitgelieferten
Beispiel-Setups**, kein Sonderfall im Code. Der Zweck ist, auf Auffälligkeiten aufmerksam zu machen und
Kandidaten für Strategien zu finden – nicht, eine Handelsentscheidung zu belegen.

**Dein Beispiel mit Preisstelle als Invalidierung** (ATR 3 $ nur zur Veranschaulichung angenommen):
VAL laut Volumenprofil und TPO bei 103 → Zone 102,7–103,3; Kurs kommt von 101 → Short-Szenario.

| | Einstieg | Invalidierung (Preisstelle) | 1 R | Ziel bei 1 R |
|---|---|---|---|---|
| ohne Auslöser (Limit am Level) | 103,00 | **104,05** = ferne Zonenkante 103,3 + Puffer 0,75 (0,25 × ATR) | 1,05 $ (0,35 × ATR; im Beispiel ≈ 1,0 % vom Preis) | 101,95 |
| mit Absorption (Einstieg nach der Bestätigungskerze, angenommen 102,80) | 102,80 | **104,05** (dieselbe Stelle) | 1,25 $ | 101,55 |

Wird 104,05 gehandelt, ist das Szenario sofort invalidiert – keine Kerzen-Wartezeit. **1 R ist immer der
Abstand vom Einstieg zur Invalidierung.** Mit dem engeren Puffer (0,15 × ATR) läge die Stelle bei 103,75
und 1 R bei 0,75 $ bzw. 0,95 $ – das ist die Wahl in E1. Die frühere Regel „zwei geschlossene
30-min-Kerzen" gibt es nur noch als wählbaren Zusatz.

**Kosten, greifbar:** Je enger die Preisstelle, desto schwerer wiegen Gebühren und Slippage. Bei Ziel 1 R
braucht ein Setup **allein zum Ausgleich der Kosten** eine Trefferquote von grob 51–56 % (Limit am Level)
bzw. 53–59 % (Markteinstieg nach Auslöser); mit dem engen Puffer 51,5–59 % bzw. 54–63 % **[gerechnet auf
angenommener ATR; Gebühren geprüft (§10), Slippage angenommen, §3.6]**. Jede Auswertung zeigt deshalb „vor Kosten | nach
Kosten" nebeneinander.

**Etappen – was du danach hast** (Aufwand in Personentagen, grobe Schätzung; Details §8):

| Etappe | Danach hast du | PT |
|---|---|---|
| LAB-0 | Entscheidungen getroffen, Datenbestand geprüft – **erledigt 2026-12-02** (§10) | 0,5–1 |
| LAB-1 | Forschungsbasis auf dem Mac: Kerzen, Volumenprofile und Orderflow-Kennzahlen ab 2025-01-01, Funding – **umgesetzt 2026-12-02** (§11) | 4–6 |
| **LAB-2a** | **das Labor auf der Kommandozeile, erster Wurf:** Setup-Datei schreiben, auswerten, Tabelle und Ereignisliste als Datei – mit Zonen, Limit am Level, Standard-Invalidierung, Ziel in R und allen Leitplanken – **umgesetzt 2026-12-02** (§12) | 7–9 |
| LAB-2b | die übrigen Bausteine v1: Kontextfilter, Absorption, Delta-Umkehr, die anderen Invalidierungen und Ziele; alle sechs Beispiel-Setups – **umgesetzt 2026-12-03** (§13) | 4–6 |
| **LAB-3** | **Berichtsseite:** Tabelle aller Setups, Verlauf und Verteilung je Setup, Ereignisliste mit Sprung in den Chart (Ereignisse ab 2026-06-10) – **umgesetzt 2026-12-03** (§15) | 4–6 |
| LAB-3b | Minutenansicht für ältere Ereignisse, die der Chart nicht hat | 2–3 |
| LAB-4 | Tagesplan-Ebene im Chart, Veröffentlichen ausgewählter Setups auf den Server, Vorwärts-Protokoll | 7–10 |
| LAB-5 | weitere Orderflow-Bausteine: Big Trades an der Zone, zonengenaues Delta, Imbalances, naked Level, Strukturziele | 5–8 |
| LAB-6 | Setup-Editor in der Oberfläche; optional der strenge Bestätigungsweg für ein einzelnes Setup | 4–7 (+ 2–4) |

Erstes benutzbares Ergebnis nach LAB-2a (≈ 12–16 PT), alle Bausteine v1 nach LAB-2b (≈ 16–22 PT), mit
Berichtsseite ≈ 20–28 PT.

**Ehrliche Erwartung.** Je Setup werden es oft nur 30–100 Ereignistage sein. Damit ist erst ein grober
Vorteil (≈ 0,3–0,5 R je Ereignis) vom Zufall unterscheidbar. Wer viele Varianten probiert, findet immer eine, die
gut aussieht. Das Werkzeug schützt davor mit festen Leitplanken, die sich nicht abschalten lassen:
Fallzahl und Unsicherheit immer sichtbar, Vergleich mit Zufallspreisen daneben, Kosten eingerechnet, ein
Zähler aller probierten Varianten, ein gesperrter Zeitraum mit begrenzten Öffnungen, und ein
Vorwärts-Protokoll. Ein „auffälliges" Setup ist ein **Kandidat zum Beobachten, kein Beleg**.

---

## 1. Entscheidungen

**Vom Nutzer entschieden** (Stand der Rückmeldungen):

| Thema | Entscheidung |
|---|---|
| Charakter | exploratives Labor für beliebige Setups; kein Pflicht-Nachweis vor der Anzeige |
| Zonen | VP- und TPO-VAH/VAL, überlappende zusammengelegt, plus Vortageshoch/-tief; Herkunft beschriftet |
| Invalidierung | eine **Preisstelle**, keine reine Kerzen-/Zeitregel |
| Funding | keine Festlegung auf eine Lesart; offen für Vorschläge → wird angezeigt und ist im Labor als Filter in beiden Lesarten wählbar (§2.2) |
| Umfang (2026-12-02) | Umsetzung zunächst **bis einschließlich LAB-2a**; danach neue Entscheidung |
| E1 (2026-12-02) | Standard-Invalidierung: **weiter Puffer** – ferne Zonenkante + 0,25 × ATR; der enge Puffer (0,15 × ATR) bleibt im Labor wählbar |
| B2d (2026-12-02) | Das Labor **wartet nicht** auf B2d (Validierung der Liquidationszonen) |
| E2–E9 (2026-12-02) | **nach Empfehlung** der folgenden Tabelle (E4: Variante a) |
| `funding_extreme` (2026-12-03) | **absolute Lesart**: Seite nach dem Vorzeichen des Fundings, „extrem" nur in dieser Richtung (§2.2, §14) |

**Entschieden am 2026-12-02** – die Tabelle bleibt als Begründung stehen; gilt jeweils die Spalte
„Empfehlung":

| # | Entscheidung | Optionen | Empfehlung (= entschieden) | Begründung |
|---|---|---|---|---|
| **E1** | Standard-Invalidierung | ferne Zonenkante + Puffer, und zwar **eng** (0,15 × ATR) oder **weiter** (0,25 × ATR) – Tabelle unten. Daneben als wählbare Bausteine: nächstes Strukturlevel jenseits; Extrem der Bestätigungskerze | **Zonenkante + 0,25 × ATR** | steht vor dem Ereignis fest, im Chart sichtbar, für jeden Auslöser gleich. Der weitere Puffer kostet in R rund 30 % weniger und übersteht kurze Stiche über die Zone; er bleibt eine Preisstelle hinter dem Level (im Beispiel ≈ 1 %, je nach ATR ≈ 0,7–1,75 %, §2.5), keine Wartezeit |
| **E2** | Standard-Ziel | 1 R · 2 R · nächstes Level | **1 R**; die anderen als Bausteine | bei gleich weitem Ziel und Stop ist „ohne Vorteil ≈ 0 R" direkt lesbar |
| **E3** | Kontextseite des Tagesplans | Trend (absolut) · Trend + Funding · keine | **7-Tage-Trend mit fester Totzone**; Funding, OI und Eröffnungslage daneben angezeigt | einziges Merkmal mit Beleg (auf Wochensicht); keine zusätzliche Stellschraube |
| **E4** | Gesperrter Zeitraum (Holdout) | (a) 2026-09-01 … 2026-11-30 · (b) ab 2026-06-20 · (c) keiner | **(a)**: drei Monate gesperrt, zehn Öffnungen insgesamt (§3.5) | bei (a) liegen 83 Tage der Entwicklung (2026-06-10 … 08-31) im Chart mit vollem Footprint – du kannst Ereignisse dort nachschauen; (b) sperrte fast alles, was der Chart zeigt; (c) nähme den einzigen schnellen Schutz gegen Zufallstreffer |
| **E5** | Mindestfallzahl | – | **unter 30 Ereignissen oder 20 Ereignistagen: „zu wenige Fälle"**, Zahl grau, kein Etikett | Konvention **[Annahme]**; darunter ist der Unsicherheitsbereich breiter als jeder realistische Vorteil |
| **E6** | Sitzung und Profilparameter | – | **UTC-Tag; Zeilen 10 USDT (BTC) / 1 USDT (ETH), VA 70 %, 30-min-TPO-Blöcke, Band ±0,10 × ATR** – fest, nicht je Setup wählbar | versteckte Stellschrauben, die jedes Ergebnis verschieben; Projektstandard |
| **E7** | Datenweg vor 2026-06-10 | warten auf P7 · **direkt aus den Rohdateien** | **Rohdateien auf dem Mac**; P7 ist keine Voraussetzung | Regime A fehlen typisch 0,02–0,05 % des Tagesvolumens **[Doku]**; diese Tage erscheinen nie im Produktions-Chart |
| **E8** | Wo das Labor läuft | Mac lokal · VPS | **Mac lokal** (dort liegen die Rohdateien); der VPS bekommt nur Tagesplan und Protokoll | keine 30 GB auf den Server, keine Last auf die Produktion |
| **E9** | Buchdaten für die Zonen | – | **Buch-Kennzahlen je Ereignis beim Schreiben ins Protokoll übernehmen; für `book_1m` gilt danach die allgemeine Aufbewahrungsentscheidung** | Buch-Bausteine sind nur vorwärts prüfbar; die Platte reicht laut Messung vom 2026-12-01 bis etwa April 2027 (**Projektnotiz, nicht im Repo**) |

**Zu E1 – eng oder weiter** (Zone aus einem Level, Ziel 1 R; ATR 2–3,5 % BTC bzw. 3–5 % ETH **[Annahme]**;
Gebühren nach §3.6 (geprüft, §10), Slippage **[Annahme]**; alles **[gerechnet]**):

| Puffer | Stelle im Beispiel | 1 R | 1 R in Bp vom Preis | Kosten Limit am Level | Kosten Markt nach Auslöser | Trefferquote nur für die Kosten |
|---|---|---|---|---|---|---|
| eng: 0,15 × ATR | 103,75 | 0,25 × ATR | ≈ 50–125 | ≈ 0,03–0,18 R | ≈ 0,08–0,26 R | ≈ 51,5–59 % bzw. 54–63 % |
| **weiter: 0,25 × ATR** | 104,05 | 0,35 × ATR | ≈ 70–175 | ≈ 0,02–0,13 R | ≈ 0,06–0,19 R | ≈ 51–56 % bzw. 53–59 % |

Für eng spricht: „Zone gebrochen" wird früher erkannt, der Verlust je Fall ist in Preis kleiner. Dagegen:
mehr Ausstiege durch kurze Stiche, und die Kosten fressen einen größeren Teil von 1 R. Beide Stufen sind
im Labor wählbar; die Entscheidung betrifft nur den Standard der Beispiel-Setups und des Tagesplans.

---

## 2. Setup und Baustein-Katalog

### 2.1 Aufbau

Ein Setup ist eine **Datei** (`setups/<id>.json`, versioniert im Repo), keine Code-Sonderregel. Der Kern
kennt nur die Bausteine; jedes gültige Setup wird gleich ausgewertet. Parameter kommen **aus festen
Stufen** (unten je Baustein) – das hält die Zahl möglicher Varianten überschaubar und zählbar.

```json
{
  "id": "val-short-absorption-trend", "version": 1,
  "symbols": ["BTCUSDT", "ETHUSDT"],
  "context":      [{ "kind": "trend7", "is": "with" }],
  "zone":         { "kinds": ["vp_val", "tpo_val"], "minConfluence": 1 },
  "approach":     "from_below",
  "trigger":      { "kind": "absorption", "windowMin": 30, "quantile": 0.8 },
  "invalidation": { "kind": "zone_edge", "bufferAtr": 0.25 },
  "extraExit":    null,
  "target":       { "kind": "r", "r": 1 },
  "watch": false, "chart": false
}
```

`id` und `version` sind nur Etiketten. Der **Setup-Hash** (SHA-256 des kanonisch serialisierten Inhalts
ohne `id`, `version`, `watch`, `chart`) steht in jedem Ergebnis; dieselbe Logik unter anderem Namen ist
dasselbe Setup. Der **Familien-Hash** fasst Setups zusammen, die sich nur in Stufen unterscheiden (gleiche
Zonen-Arten, Annäherung, Auslöser-Art, Invalidierungs-Art, Kontextfilter-Arten samt Lesart) – er zählt für
den gesperrten Zeitraum (§3.5).

`lab validate` weist **ungültige Kombinationen** ab: `trigger_extreme` ohne Kerzen-Auslöser (also mit
`touch`); mehr als zwei Kontextfilter; derselbe Filter doppelt oder mit widersprüchlicher Lesart; Werte
außerhalb der Stufen; `acceptance` zusammen mit `trigger_extreme` (die Kerzenregel bezieht sich auf die
ferne Zonenkante, die dann jenseits der Invalidierung liegen kann); leere `kinds`.

Feste Grundlagen für alle Setups (E6):

| Größe | Definition |
|---|---|
| Sitzung `d` | `[S_d, S_d + 24 h)`, `S_d` = 00:00 UTC. Der Plan nutzt nur Daten mit Zeit `< S_d` |
| Referenzpreis `P_ref` | Schluss der letzten 1-min-Kerze vor `S_d`; fehlt sie: letzte der vorangehenden 5 min; sonst kein Plan |
| Gültigkeit | `S_d + 5 min` bis 23:58 UTC; Zeit-Ausstieg zur Eröffnung der Minute 23:58 |
| `A_d` (ATR) | Mittel der True Range der 14 abgeschlossenen Vorsitzungen |
| Aufwärmzeit | 60 Sitzungen (ATR, Quantile, Placebo-Spender) |
| Lückenregel | Rohdatei-Weg: fehlt einer Vorsitzung mehr als eine Minute, oder meldet der Minutenabgleich (§5.2) eine `missing`-Minute, liefert sie keine Level. DB-Weg: es entscheidet `data_day.state` |

### 2.2 Kontextfilter (optional, höchstens zwei, UND-verknüpft)

Jeder Filter liefert je Tag eine **Seite** (long / short / keine). Das Setup verlangt `with` (Seite =
Richtung des Szenarios), `against` oder `none`. Ohne Filter zählt jeder Tag.

| Baustein | Seite zum Zeitpunkt `S_d` | Stufen | Evidenz |
|---|---|---|---|
| `trend7` | `K4 = ln(C_{d−1}/C_{d−8}) / (√7 · A_d/C_{d−1})`; long ab `+0,5`, short ab `−0,5`, sonst keine | – | belegt auf Wochensicht (Liu/Tsyvinski), nicht auf Tagessicht |
| `funding_sign` | `F3` = Mittel der letzten 3 abgerechneten Sätze. Lesart `sentiment`: negativ → short, positiv → long. Lesart `contra`: umgekehrt | Lesart | Funding folgt großteils dem jüngsten Trend (He et al.); Prognosewert unbelegt |
| `funding_extreme` | Seite nach dem Vorzeichen von `F3` selbst, nur wenn ungewöhnlich stark in diese Richtung: `F3 > 0` und `zF ≥ +1,5` → Longs überfüllt; `F3 < 0` und `zF ≤ −1,5` → Shorts überfüllt; sonst keine (z-Wert von `F3` gegen die 60 Vorsitzungen ohne heute). Darauf Lesart `sentiment` oder `contra` – **absolute Lesart, vom Nutzer am 2026-12-03 bestätigt** (Kern `lab-2b.2`, §14) | Lesart | „überfüllte Seite" – plausibel, unbelegt; aktiv an ≈ 13–17 % der Tage (§14) |
| `oi_price` | OI-Änderung über 24 h mit z ≥ +0,5: Seite = Vorzeichen der 24-h-Rendite (neue Positionen in Trendrichtung); sonst keine | – | belegt nur für Rohstoffe auf Monatssicht (Hong/Yogo) |
| `open_location` | `P_ref` über der **Volumenprofil**-Value-Area des Vortags → long, darunter → short, darin → keine | – | Folklore |

**Funding-Vorschlag:** keine Lesart vorab festlegen. Beide sind als Filter wählbar; das Labor zeigt, ob
eine von beiden an den Zonen einen Unterschied macht. `funding_sign/sentiment` misst erwartbar fast
dasselbe wie `trend7`; `contra` im Extrem ist die einzige Lesart, die vom Trend unabhängige Information
tragen könnte. Für die **Kontextseite des Tagesplans** gilt E3: Trend; Funding steht mit Wert daneben.

### 2.3 Zonen und Annäherung

| Level | Definition (abgeschlossene Vorsitzung) | Rechenweg | Stand |
|---|---|---|---|
| `vp_vah`, `vp_val`, `vp_poc` | Volumenprofil, Value Area 70 % | `valueArea`/`pocIndex` in `packages/core/src/profile/value-area.ts` **[Code]** | v1 |
| `tpo_vah`, `tpo_val`, `tpo_poc` | TPO-Zählung, 30-min-Blöcke | `computeTpo` (heute `apps/web`, Umzug nach core) | v1 |
| `pdh`, `pdl` | Vortageshoch / -tief | Minuten-OHLC | v1 |
| naked Level älterer Sitzungen | unberührt in (Profilende, `S_d`) | `firstTouch` (Umzug) | LAB-5 |
| LZ1-Zonen, Imbalance-Zonen, Rundpreise | – | – | später |

Regeln (gelten für alle Setups):

1. **Band** je Level: `[L − w, L + w]`, `w = 0,10 · A_d`.
2. **Zusammenlegen:** Level mit überlappenden Bändern bilden eine Zone; ihr Band ist die Hülle. Die Zone
   trägt alle beteiligten Level (Herkunft „VP-VAL + TPO-VAL") und die Konfluenz-Zahl.
3. Ein Setup **passt** auf eine Zone, wenn sie mindestens ein Level seiner `kinds` enthält und
   `minConfluence` (1 oder 2) erfüllt. Die Konfluenz zählt **alle** Level der Zone, nicht nur die aus
   `kinds` (VP-VAL neben dem Vortagestief ist Konfluenz 2).
4. **Annäherung:** `P_ref` unter dem Band → Zone wird von unten erreicht → **Short**-Szenario;
   darüber → **Long**; im Band → Zone für die Sitzung nicht definiert. `approach`: `from_below`,
   `from_above` oder `both`. v1 kennt nur die Reaktion **gegen** die Annäherung; „mit dem Ausbruch" kommt
   in LAB-5.
5. **Szenario-Level `L*`:** unter den Leveln der Zone, deren Art in `kinds` des Setups steht, das `P_ref`
   nächste. Fremde Level verbreitern die Zone und zählen zur Konfluenz, sind aber nie `L*`. Nahe/ferne Kante = die
   Bandkanten der Hülle von `P_ref` aus gesehen (die Invalidierung bleibt an der fernen Hüllkante).
   *Geändert 2026-12-03 nach Empfehlung (Review LAB-2a, E2) – Empfehlung des Koordinators, keine ausdrückliche
   Nutzerentscheidung; der Nutzer ist informiert und kann widersprechen. Vorher: „das Level der Zone, das `P_ref` am
   nächsten liegt" (bei `va-edge-touch` lag `L*` so in 131 von 475 Ereignissen auf POC/pdh/pdl).*

Für Market-Profile-Level gibt es keine begutachtete Evidenz. Genau deshalb steht bei jeder Auswertung der
Vergleich mit Zufallspreisen daneben (§3.2).

### 2.4 Auslöser

Short-Fall ausgeschrieben, Long gespiegelt. **Berührung** = erste 1-min-Kerze ab Gültigkeitsbeginn mit
Hoch ≥ nahe Bandkante.

| Baustein | Regel | Einstieg | Stufen | Stand |
|---|---|---|---|---|
| `touch` | keiner – misst das nackte Level | Limit bei `L*`; gefüllt, wenn Hoch ≥ `L*` + 1 Tick | – | v1 |
| `absorption` | eine 5-min-Kerze (Raster ab `S_d`), die im Fenster nach der Berührung schließt, mit (1) Hoch ≥ nahe Bandkante, (2) Schluss unter `L*`, (3) Delta (Kauf − Verkauf) positiv, (4) `\|Delta\|` ≥ Quantil der 5-min-Beträge der letzten 30 abgeschlossenen Sitzungen | Markt, Eröffnung der nächsten Minute | Fenster 15/30/60 min; Quantil 0,7/0,8/0,9 | v1 |
| `delta_reversal` | wie `absorption`, statt (3): Delta **seit dem Hoch** der Kerze negativ (aus `d_from_high` je Minute **[Code]**: Wert der ersten Minute, in der das Kerzenhoch gehandelt wurde, plus Delta der Folgeminuten) | wie oben | wie oben | v1 |
| `zone_delta` | Kauf-Überschuss in den Preiszeilen des Bands über Schwelle, Schluss unter `L*` | wie oben | – | LAB-5 |
| `big_trades` | Big Trades in Annäherungsrichtung im Band über Schwelle, Schluss unter `L*` | wie oben | – | LAB-5 |
| `stacked_imbalance` | gestapelte Imbalances an der Zone (feste Zeilengröße je Symbol) | wie oben | – | LAB-5 |
| Buch-Bausteine | Ruhemenge im Band nimmt trotz Marktorders nicht ab | – | – | nur vorwärts (Daten ab 2026-11-30) |

Die erste Kerze, die die Bedingung erfüllt, zählt. Wird vorher die Zone gebrochen, ist sie für die
Sitzung verbraucht. „Gebrochen" heißt: die Preisstelle `zone_edge` wird gehandelt – mit dem Puffer des
Setups, wenn es `zone_edge` nutzt, sonst mit 0,25 × ATR. Evidenz für alle Orderflow-Auslöser:
Orderflow *erklärt* die gleichzeitige Bewegung (Cont et al.); ein Vorhersagewert über Minuten hinaus ist
nicht belegt – das Labor soll genau das zeigen. Jeder Auslöser ist **eine** Funktion im Kern, die
Auswertung, Protokoll und Chart-Markierung gemeinsam benutzen.

### 2.5 Invalidierung – eine Preisstelle

Die Invalidierung ist ein Preis `N`, der vor dem Einstieg feststeht. Wird er gehandelt (Short: Hoch ≥ `N`),
endet das Szenario sofort; Füllung `N` + 1 Tick + Slippage. **1 R = `|Einstieg − N|`.**

| Baustein | Preisstelle (Short) | Im Beispiel (§0) | Dafür | Dagegen |
|---|---|---|---|---|
| **(a) `zone_edge`** (Standard, E1) | ferne Bandkante + Puffer; Puffer 0,15 / **0,25** × ATR | 103,3 + 0,75 = **104,05**; 1 R = 1,05 $ (Limit) bzw. 1,25 $ (nach Absorption bei 102,80) | steht mit dem Plan fest; sagt schlicht „Zone gebrochen"; für alle Auslöser gleich | ein Stich über Zone und Puffer beendet das Szenario; je enger, desto größer die Kosten in R (§3.6) |
| (b) `next_level` | nächstes Level des Plans jenseits der Zone (auch POC, Vortagesextrem) + Puffer 0,15 × ATR. **Rückfall auf (a) mit 0,25:** wenn jenseits kein Level liegt, oder die Stelle weiter als 1,0 × ATR vom Einstieg wäre (ausgewiesen) | nächstes Level angenommen bei 104,40 → **104,85**; 1 R = 1,85 $ (0,62 × ATR) | überlebt Stiche; „Struktur gebrochen" | weit – der Preis ist dann schon deutlich gelaufen; R je Tag sehr verschieden; an Vortageshoch/-tief liegt oft kein Level jenseits |
| (c) `trigger_extreme` | Hoch der Bestätigungskerze + Puffer 0,05 × ATR; **mindestens 0,25 × ATR vom Einstieg** (sonst wird die Stelle auf diesen Abstand gesetzt) | Kerzenhoch angenommen 103,20 → 103,35 wäre nur 0,55 $ entfernt → Mindestabstand greift: **103,55**; 1 R = 0,75 $ | „die Absorption hat nicht gehalten"; eng | nur mit Kerzen-Auslöser; Kosten in R am höchsten (≈ 0,08–0,26 R); steht erst mit der Kerze fest. Ohne den Mindestabstand lägen die Kosten bei bis zu ≈ 0,4 R |

**Größenordnung:** Bei (a) mit Puffer 0,25 ist 1 R für eine Zone aus einem Level `0,35 × A_d` – das
1,75-Fache der Zonenbreite (`0,2 × A_d`). Bei einer Tages-ATR von grob 2–3,5 % (BTC) bzw. 3–5 % (ETH)
**[Annahme, zu messen in LAB-2a]** sind das ≈ 0,7–1,2 % bzw. 1,05–1,75 % vom Preis. Bei zusammengelegten
Zonen wächst 1 R um den Abstand von `L*` zum fernsten Level.

**Mehrdeutige Minute:** Liegen Invalidierung und Ziel (oder Einstieg und Invalidierung) in derselben
1-min-Kerze, **zählt die Invalidierung**. Bei engen Preisstellen kommt das häufiger vor; der Anteil wird je
Setup ausgewiesen, die Auflösung über Einzeltrades läuft als Gegenprobe.

### 2.6 Ziel, Zusatz-Ausstieg

| Baustein | Regel | Stufen | Stand |
|---|---|---|---|
| Ziel `r` (Standard, E2) | Einstieg ∓ `k` × R; erreicht, wenn 1 Tick darüber hinaus gehandelt | `k` = 1 / 1,5 / 2 / 3 | v1 |
| Ziel `next_level` | nächstes Level des Plans in Zielrichtung, mindestens 0,5 R entfernt, sonst das übernächste. **Rückfall:** gibt es keines oder liegt auch das übernächste näher als 0,5 R, gilt Ziel `r` mit `k` = 1 (ausgewiesen) | – | v1 |
| Ziel `none` | nur Zeit-Ausstieg 23:58 | – | v1 |
| Zusatz `acceptance` | Ausstieg am Markt, wenn `n` aufeinanderfolgende geschlossene Kerzen jenseits der fernen Bandkante schließen (nur Kerzen, die nach dem Einstieg beginnen) | 15 oder 30 min; `n` = 1 oder 2 | v1, sinnvoll vor allem mit Invalidierung (b) |
| naked Level, LZ1-Zonen als Ziel | – | – | LAB-5 |

Je Zone, Setup und Sitzung nur ein Szenario; kein Wiedereinstieg, keine Teilgewinne, kein Nachziehen.

### 2.7 Zustände, Ausgänge, Ergebnis

Zustand je (Sitzung, Zone, Setup) – genau einer:

| Zustand | Bedingung |
|---|---|
| `undefined` | kein Level (Lücke, Aufwärmzeit) oder `P_ref` im Band |
| `filtered` | Kontextfilter nicht erfüllt |
| `early` | Band vor Gültigkeitsbeginn berührt → Zone verbraucht |
| `untouched` | keine Berührung bis 23:58 |
| `no_entry` | berührt, aber Limit nicht gefüllt bzw. Auslöser im Fenster nicht erfüllt oder Zone vorher gebrochen |
| `entered` | Einstieg → **Ereignis** |

Ausgang je Ereignis – der zeitlich erste: `target`, `invalidated`, `acceptance` (nur mit Zusatz), `time`.
Ergebnis in R = (Einstieg − Ausstieg)/R für Short, abzüglich Kosten. Dazu je Ereignis: größter Lauf für
und gegen die Position (in R), Dauer, Herkunft der Zone, Kontextwerte des Tages.

### 2.8 Mitgelieferte Beispiel-Setups

| id | Kontext | Zone, Annäherung | Auslöser | Zweck |
|---|---|---|---|---|
| `va-edge-touch` | – | VAH/VAL (VP, TPO), beide Seiten | `touch` | Grundlinie: reagiert der Preis an den Leveln überhaupt? |
| `val-short-absorption-trend` | `trend7` with | VAL von unten | `absorption` | **dein Beispiel** (Kontext über den Trend) |
| `val-short-absorption-funding` | `funding_sign/sentiment` with | VAL von unten | `absorption` | dein Beispiel mit deiner Funding-Lesart |
| `va-edge-absorption` | – | VAH/VAL, beide Seiten | `absorption` | trägt der Auslöser ohne Kontext? |
| `pd-extreme-delta-reversal` | – | Vortageshoch/-tief, beide Seiten | `delta_reversal` | zweiter Orderflow-Auslöser an anderer Zone |
| `confluence-funding-extreme` | `funding_extreme/contra` with | Konfluenz ≥ 2, beide Seiten | `absorption` | die Contrarian-Lesart an starken Zonen |

Alle mit Invalidierung (a) und Ziel 1 R. Jedes zählt als ein Versuch (§3.3).

---

## 3. Auswertung und Leitplanken

Die Leitplanken sind Teil jeder Auswertung und nicht abschaltbar. Es gibt keine Ausgabe ohne sie.

### 3.1 Was jede Auswertung zeigt

- **Fallzahl:** Ereignisse und Ereignistage; dazu der Trichter (passende Zonen → berührt → Einstieg).
- **Ergebnis:** mittleres R **vor Kosten | nach Kosten** nebeneinander, je mit **90-%-Unsicherheitsbereich**
  (stationärer Block-Bootstrap über **Tage**, alle Ereignisse beider Coins eines Tages zusammen; 10 000
  Ziehungen; fester Startwert). **Blocklänge** = max(10 Tage, aufgerundete mittlere Lauflänge der
  Filterseite des Setups); ohne Kontextfilter 10 Tage. Dieselbe Regel gilt im strengen Weg (Anhang H).
  Dazu Median, Summe, Anteile der Ausgänge, die Trefferquote, die allein die Kosten deckt.
- **Daneben, automatisch gerechnet:**
  1. dasselbe Setup an **Placebo-Zonen** (§3.2) – trägt das Level? (kein eigener Versuch)
  2. dasselbe Setup **ohne Kontextfilter** – trägt der Filter? (Spalte leer, wenn das Setup keinen hat)
  3. dasselbe Setup mit Auslöser `touch` – trägt der Auslöser? (leer, wenn es schon `touch` ist)

  2 und 3 sind vollwertige Nachbar-Setups mit eigenem Ergebnis; ihre Setup-Hashes **zählen im
  Versuchszähler mit** (§3.3).
- Ausgewertet wird immer der **ganze** Entwicklungszeitraum; einen Teilzeitraum zu wählen ist nicht
  möglich (das wäre eine ungezählte Stellschraube).
- **Versuchszähler und Zufallsschwelle** (§3.3), **Etikett** (§3.4).
- Je Coin, Long/Short und Halbjahr: beschreibend, mit Fallzahl.

Die Trefferquote wird gezeigt, ist aber nicht gegen 50 % lesbar, sobald Ziel und Invalidierung ungleich
weit sind. Maßgeblich ist das mittlere R im Vergleich zum Placebo.

### 3.2 Placebo-Zonen

- Je Tag werden 20 **Spendertage** aus den vorangegangenen bis zu 250 Sitzungen gezogen (nur
  Vergangenheit; fester Startwert je Tag; Mindestgröße des Pools 60).
- Übertragen wird der ganze Level-Vektor des Spendertags mit Level-Arten: die Abstände `(L_i − P_ref)/A`,
  angewandt auf heutiges `P_ref` und `A_d`. Das erhält die Verteilung der Entfernungen.
- Für Placebo-Zonen gelten dieselben Regeln (Zusammenlegen, Annäherung, Auslöser, Invalidierung, Ziel).
- Placebo-Zonen, die eine echte Zone des Tages überlappen, werden markiert, nicht verworfen.
- Vergleichsgröße (je Coin, Review LAB-2a S4): je Tag und Coin mit echtem und Placebo-Ereignis `D_t,c` =
  mittleres R (nach Kosten) der echten Ereignisse − mittleres R der Placebo-Ereignisse **desselben Coins**;
  `D_t` = Mittel der `D_t,c` des Tages. Berichtet wird das Mittel der `D_t` mit Unsicherheitsbereich aus
  demselben Bootstrap über Tage. Symbol-Tage mit echtem, aber ohne Placebo-Ereignis gehen nicht ein; ihre Zahl
  und die der Tage ganz ohne `D_t` werden ausgewiesen.
- Pool kleiner als 60 (am Beginn der Entwicklung, bis ≈ Mitte April 2025): an diesen Symbol-Tagen kein Placebo,
  Zahl im Bericht – *entschieden 2026-12-03 nach Empfehlung (Review LAB-2a, E1)*.

### 3.3 Versuchszähler und Zufallsschwelle

Ein **Versuch** ist (Setup-Hash, Kern-Revision `LAB_CORE_REVISION`, Fingerabdruck der Entwicklungsdaten) –
*entschieden 2026-12-03 nach Empfehlung (Review LAB-2a, E4)*. Jeder neue Versuch schreibt eine Zeile in eine nur
anfügbare Datei mit Hash-Kette (`<Hauptrepo>/data/research/trials.jsonl`, für alle Worktrees dieselbe); die
Nachbar-Setups „ohne Filter" und „ohne Auslöser" werden mit ihren eigenen Hashes mitgezählt. `N` = Zahl der
verschiedenen Versuche. Ändern sich Rechenregeln oder Daten, ist ein erneuter Lauf desselben Setups ein neuer,
gezählter Versuch; sein Ergebnis liegt in einem eigenen Ordner, das alte bleibt, der Bericht nennt den Vorgänger.
Eine reine Wiederholung (alles gleich) zählt nicht. Wächter (Nachreview LAB-2a S-A): ein eingefrorener Ergebnis-Hash je Kern-Revision
(synthetisches Setup, synthetische Daten) macht einen Test rot, wenn sich ein Ergebnis ohne Revisionserhöhung
ändert – die synthetischen Daten enthalten Tail-Verlust über/unter der Schwelle, nicht nutzbare Sitzungen,
fehlende Minuten und einen Lauf mit geöffnetem gesperrten Zeitraum (Review Guards G2); `lab run` bricht mit Exit 5
ab, statt ein vorhandenes Ergebnis desselben Versuchs mit anderen Ereignissen, Tagesreihen oder anderem
Kurzergebnis (`summary.json` ohne Zählerstand) zu überschreiben, und ebenso bei einem unvollständigen oder
beschädigten Ergebnisordner (G1; bewusst reparieren: Ordner umbenennen oder entfernen, der Zähler bleibt). Mit Zähler/Kopf außerhalb des Standards (Testpfade) ist ein eigenes `--results`
Pflicht (S-B). Nach einer Öffnung liegt das Ergebnis im Ordner mit Zusatz `_geoeffnet`.

- **Kern-Revision:** wird erhöht, sobald sich irgendein Ergebnis eines Setups ändern kann (Zahl, Ereignisliste,
  Tagesreihe, Placebo, Bootstrap, Etikett). Nicht nötig für Änderungen, die nachweislich kein Ergebnis ändern
  (Berichtstext, Meldungen, Tests, Umbau mit bitgleichem Ergebnis).

- **Kettenkopf im Repo:** Jeder `lab run` schreibt den letzten Hash und `N` nach `setups/TRIALS-HEAD`
  (wird mitcommittet). Ein Lauf, dessen lokaler Zähler kürzer ist als der Kopf im Repo, wird verweigert –
  ein gelöschter oder zweiter Zähler fällt so auf. Der Schutz greift nur, wenn der Kopf committet ist;
  `lab run` warnt deshalb, wenn `TRIALS-HEAD` uncommittete Änderungen hat.
- **Ungezählte Läufe (Review LAB-2b M2, Nachreviews N-A und LAB-2b.2 N-D):** Mit Testpfaden (`--trials`/`--head`
  außerhalb des Standards) rechnet `lab run` auf **echten Daten** nur Versuche, die in der echten Kette schon stehen
  (gleicher Setup-Hash, Kern-Revision, Fingerabdruck) – also Wiederholungen, etwa für Determinismus-Proben; sonst Abbruch
  mit Exit 6, bevor gerechnet wird. `--dry-run` zeigt kein Ergebnis und bleibt frei.
  - **Was als echt erkannt wird:** Die echte Basis ist immer `<Hauptrepo>/data/research` (über das gemeinsame
    git-Verzeichnis, nicht über `OF_RESEARCH_DIR`); ihre Kette muss zum committeten `setups/TRIALS-HEAD` passen, sonst
    werden Testpfade ganz abgelehnt. Eine Basis gilt als echt, wenn sie nach Auflösen von Symlinks dieselbe ist, wenn
    **eine ihrer Tagesdateien** (Inhalts-SHA-256 laut Manifest, je Symbol, bis 2026-11-30) auch in der echten Basis liegt,
    oder wenn ein Daten-Fingerabdruck des Laufs in der echten Kette steht. Damit gelten Symlink, Kopie, Teilkopie, eine
    Symbol-Teilmenge und ein umgelenktes `OF_RESEARCH_DIR` als echt.
  - **Was Disziplinregel bleibt:** ein direkter Programmaufruf von `runSetup`; eine Kopie, deren Tagesdateien alle
    inhaltlich verändert sind (dann ist es nicht mehr dieselbe Datenbasis); eine eigene, neu erzeugte Forschungsbasis aus
    denselben Rohdateien in anderem Format; das Setzen der Test-Umgebungsvariablen `VITEST`/`OF_LAB_REAL_RESEARCH_DIR`
    (nur für die Tests des Projekts gedacht). Ergebnisse auf echten Daten am Zähler vorbei anzusehen ist damit weiterhin
    eine **Disziplinregel**, kein vollständiger technischer Schutz.
- **Was das ist und was nicht:** ein **Selbstschutz für einen Einzelnutzer**, der sich nicht versehentlich
  selbst täuschen will. Es ist kein Manipulationsschutz: wer die Datei und den Kopf absichtlich
  zurücksetzt, kann das. Und Ideen, die aus dem Blick auf den Chart stammen, zählt niemand.

Die **Zufallsschwelle** ist die Hürde, die das beste von `N` Setups ohne jeden Vorteil nur selten
überschreitet: `Φ⁻¹(1 − 0,05/N) × Standardfehler` – höchstens 5 % Fehlalarm über alle `N` Versuche,
solange sie unabhängig sind **[gerechnet]**. Die Varianten eines Nutzers sind meist ähnlich; die Schwelle
ist dann eher zu streng.

| N | 1 | 10 | 50 | 100 |
|---|---:|---:|---:|---:|
| Zufallsschwelle in Standardfehlern | 1,64 | 2,58 | 3,09 | 3,29 |

Jede Ausgabe trägt den Satz „Versuch k von N; ohne jeden Vorteil läge das beste von N Setups nur selten
über +X R gegenüber Placebo."

### 3.4 Etiketten

| Etikett | Bedingung |
|---|---|
| **zu wenige Fälle** | unter 30 Ereignissen oder unter 20 Ereignistagen (E5) – Zahlen grau |
| **unauffällig** | Vorsprung vor Placebo unter der Zufallsschwelle, oder mittleres R nach Kosten ≤ 0 |
| **auffällig – Kandidat** | Vorsprung vor Placebo über der Zufallsschwelle **und** mittleres R nach Kosten > 0 |
| Zusatz nach dem Öffnen (§3.5), immer mit „Öffnung u von 10" daneben: **gesperrter Zeitraum: verträglich (n = …)** | dort mindestens 10 Ereignisse, mittleres R nach Kosten > 0 und über Placebo |
| … **gesperrter Zeitraum: Zusammenbruch (n = …)** | dort mindestens 10 Ereignisse, Kriterium verfehlt |
| … **zu wenige Fälle im gesperrten Zeitraum** | dort unter 10 Ereignisse – die Öffnung ist trotzdem verbraucht |
| im Protokoll: n Ereignisse seit … | laufender Vorwärts-Stand (§3.7), immer getrennt ausgewiesen |

Kein Etikett heißt „bestätigt" oder „belegt". Das gibt es nur über den strengen Weg (Anhang H).

### 3.5 Zeiträume und gesperrter Zeitraum

| Abschnitt | Zeitraum (E4 a), feste Daten | Zweck |
|---|---|---|
| Aufwärmzeit | 2025-01-01 … ≈ 2025-03-01 | ATR, Quantile, Placebo-Pool |
| **Entwicklung** | ≈ 2025-03-02 … **2026-08-31** (≈ 548 Tage **[gerechnet]**) | freies Probieren |
| **gesperrt** | **2026-09-01 … 2026-11-30** (91 Tage) | begrenzte Öffnungen |
| **Vorwärts-Zeitraum** | ab 2026-12-01 | für das Labor **nicht** auswertbar; nur über das Protokoll (§3.7) |

- **Was er leisten kann:** Ein Setup mit 30–150 Ereignissen in der Entwicklung hat im gesperrten Zeitraum
  grob 5–25. Das reicht nur, um einen **groben Bruch** zu sehen. „Verträglich" wird ohne jeden Vorteil in
  grob 25–50 % der Fälle erreicht **[Annahme, Größenordnung]** – es ist ein schwaches Zeichen, kein
  Bestehen einer Prüfung. Deshalb heißen die Etiketten „verträglich" und „Zusammenbruch" (§3.4).
- **Budget:** insgesamt **zehn Öffnungen**; jede Ausgabe zeigt „Öffnung u von 10". Zusätzlich **je
  Setup-Familie (§2.1) nur eine** – wer nur eine Stufe ändert, kann nicht erneut öffnen. Öffnungen stehen
  im Versuchszähler und im Kettenkopf.
- Ohne `lab unlock <setup_hash>` verweigert jede Auswertung Daten ab 2026-09-01; auch Ereignisliste und
  Chart-Sprung zeigen dort nichts.
- **Vorwärts-Zeitraum:** Tage ab 2026-12-01 rechnet das Labor nie rückblickend aus. Ein Setup sammelt dort
  erst Ereignisse ab dem Tag, an dem es zum Beobachten veröffentlicht wurde (§3.7); die Tage davor sind
  für dieses Setup bewusst verloren – sonst würde der einzige unbeeinflusste Zeitraum zur Rückschau. Die
  Grenzen später zu verschieben (etwa jährlich die Entwicklung verlängern) ist eine bewusste, im Zähler
  festgehaltene Entscheidung des Nutzers, kein Automatismus.
- Der Nutzer kennt den gesperrten Zeitraum aus dem Chart – er schützt nur gegen rechnerisches Anpassen.
- Entwicklung und gesperrter Zeitraum rechnen auf derselben Datenbasis (Rohdateien, §5.2).

### 3.6 Kosten

| Posten | Annahme | Status |
|---|---|---|
| Gebühren Binance USDⓈ-M, VIP 0, ohne BNB-Rabatt | Maker 0,02 %, Taker 0,05 % je Seite: Limit rein/Limit raus 4 Bp, Limit rein/Markt raus 7 Bp, Markt rein/Limit raus 7 Bp, Markt rein/raus 10 Bp | **geprüft 2026-12-02 (Binance-FAQ, §10)**; konfigurierbar, im Bericht ausgegeben |
| Slippage | 1 Bp je Marktausführung, 2 Bp an der Invalidierung; Gegenprobe ×2 und ×4 | **Annahme**; ab 2026-11-30 aus `book_1m` messbar |
| Funding | je Abrechnung, über die die Position offen ist | historische Sätze |

Kosten je Ereignis: 4–9 Bp bei Limit am Level, 10–13 Bp bei Markteinstieg nach einem Auslöser. In R
**[gerechnet auf der ATR-Annahme aus §2.5]**, mit der Trefferquote, die bei Ziel 1 R allein die Kosten
deckt (`0,5 + Kosten in R / 2`):

| Invalidierung | 1 R in Bp | Limit am Level | Markt nach Auslöser |
|---|---|---|---|
| (a) Puffer 0,25 (Standard) | ≈ 70–175 | ≈ 0,02–0,13 R → 51–56 % | ≈ 0,06–0,19 R → 53–59 % |
| (a) Puffer 0,15 | ≈ 50–125 | ≈ 0,03–0,18 R → 51,5–59 % | ≈ 0,08–0,26 R → 54–63 % |
| (c) am Mindestabstand 0,25 × ATR | ≈ 50–125 | – | ≈ 0,08–0,26 R → 54–63 % |

Das liegt in der Größenordnung eines realistischen Bruttovorteils (0,06–0,10 R) oder darüber: **Enge
Preisstellen kosten in R viel.** Die Standard-Ansicht zeigt deshalb überall „vor Kosten | nach Kosten".

### 3.7 Vorwärts-Protokoll für beobachtete Setups

- **Veröffentlichen:** Das Labor läuft auf dem Mac, das Protokoll auf dem Server. `lab publish <hash>`
  überträgt ein Setup (Datei, Markierungen `watch`/`chart`) und die Kurzfassung seines Ergebnisses (§7.3)
  auf den Server. Das ist ein **Schreibzugriff auf den Server und damit ein vom Nutzer bewusst ausgelöster,
  freigabepflichtiger Schritt** – Standard ist ein Probelauf, der zeigt, was geschrieben würde; kein Lauf
  veröffentlicht von selbst.
- **Transportweg (vor LAB-4 zu klären und freizugeben):** `lab publish` erzeugt auf dem Mac nur eine
  kleine Datei (Setup, Markierungen, Kurzergebnis). Der Nutzer überträgt sie per SSH auf den Server und
  spielt sie dort mit `lab publish --db <datei>` ein. Es gibt **keinen offenen DB-Port** und keine
  DB-Zugangsdaten auf dem Mac. Das Einspielen läuft unter einer eigenen Rolle `of_lab_publish`, die nur
  INSERT auf `lab_setup` und `lab_result` hat.
- Veröffentlichte Setups mit `watch` werden ab der nächsten Sitzung täglich kurz nach 00:00 UTC als Plan
  geschrieben (`lab_plan`: Kontext, Zonen einschließlich Placebo-Zonen, Szenarien je Setup) – nur
  anfügbar, mit Hash-Kette; der schreibenden Rolle fehlen `UPDATE`/`DELETE`.
- Ereignisse und Ergebnisse (`lab_event`) werden getrennt nachgetragen und sind jederzeit neu berechenbar;
  der Plan nie. Dazu je Ereignis die Buch-Kennzahlen im Band und gemeldete Liquidationen (E9).
- Ausgefallene Tage bleiben fehlend. Eine geänderte Setup-Version beginnt im Protokoll bei null.
- **Wiedergabe-Gleichheit:** täglich wird der Plan von gestern aus den finalen Daten neu gerechnet und mit
  dem Protokoll verglichen; die Abweichungsquote steht im Bericht.
- Der Vorwärts-Stand wird immer getrennt von der Rückschau gezeigt.

### 3.8 Welche Fallzahl was erkennen lässt

`≈ 2,8 · σ_R / √n` (80 % Power, zweiseitig 5 %, `σ_R = 1` als Anhalt **[Annahme]**, `n` konservativ in
Ereignistagen) **[gerechnet]**:

| Ereignistage | 30 | 50 | 100 | 200 |
|---|---:|---:|---:|---:|
| erkennbarer Vorteil je Ereignis | ≈ 0,51 R | ≈ 0,40 R | ≈ 0,28 R | ≈ 0,20 R |

Zum Vergleich: ein Richtungsvorteil von 53–55 % entspricht bei gleich weitem Ziel und Stop 0,06–0,10 R
brutto. Wie viele Ereignisse ein Setup in ≈ 548 Tagen hat, ist **[zu messen in LAB-2a/2b]**; BTC und ETH
laufen so gleich, dass sie eher eine Stichprobe sind als zwei.

---

## 4. Oberfläche

### 4.1 v1: Datei und Kommandozeile (LAB-2a)

```
lab validate setups/mein-setup.json     # Schema, erlaubte Stufen, Setup-Hash
lab run setups/mein-setup.json          # Auswertung auf der Entwicklung; schreibt Ergebnis + Zählerzeile
lab run setups/                         # alle; Tabelle im Terminal
lab compare <hash> <hash>               # zwei Setups nebeneinander, gemeinsame Ereignistage
lab unlock <hash>                       # gesperrten Zeitraum öffnen (Rückfrage; zeigt „Öffnung u von 10")
lab trials                              # was wurde wann gerechnet
lab publish <hash>                      # ab LAB-4: erzeugt die Veröffentlichungsdatei (Mac); per SSH übertragen,
                                        # auf dem Server: lab publish --db <datei> (schreibt)
```

Ein Setup ändern heißt: Datei kopieren, Stufe ändern, Version erhöhen, `lab run`. Ergebnis je Versuch:
`results/<setup_hash>/<kern-revision>_<daten-fingerabdruck>/summary.json`, `events.jsonl`, `days.jsonl`
(Tagesreihe), `report.txt` – daraus liest die Berichtsseite. Das Etikett hängt von `N` ab; `summary.json` nennt das
`N` seines Stands, `lab compare` (und später die Berichtsseite) rechnet es mit dem aktuellen `N` neu.

### 4.2 Berichtsseite (LAB-3)

Eigene Ansicht wie TPO (`view=lab`); liest Ergebnisdateien, rechnet nichts. Die vollständige Seite gibt
es **lokal auf dem Mac**; auf dem Server zeigt sie nur, was veröffentlicht wurde (Kurzergebnis mit
Stand-Datum, Protokoll).

- **Tabelle aller Setups:** Name · Ereignisse/Tage · mittleres R vor | nach Kosten [Bereich] · Placebo ·
  ohne Filter · ohne Auslöser · Etikett · Protokoll-Stand. Kopfzeile: „N Varianten gerechnet,
  Zufallsschwelle …, Öffnung u von 10".
- **Je Setup:** kumuliertes R über die Zeit mit Placebo-Fächer; Verteilung der R-Werte; Ausgänge;
  Trichter; Aufteilung nach Coin, Long/Short, Halbjahr.
- **Ereignisliste:** Datum, Coin, Zone mit Herkunft, Kontextwerte, Einstieg, Invalidierung, Ausgang, R.
  Sortier- und filterbar (z. B. nur Verlierer, nur Konfluenz ≥ 2).
- **Sprung in den Chart:** Jede Zeile öffnet den Chart an Ort und Zeit des Ereignisses und zeichnet Zone,
  Einstieg, Invalidierung, Ziel und Ausgang ein. Für Ereignisse ab 2026-06-10 ist das der volle Chart
  mit Footprint (Trades in der DB **[Doku]**). Für ältere Ereignisse gibt es dort keine Trades; dafür
  kommt in **LAB-3b** eine eingebettete Minutenansicht (Kerzen, Delta, Zone und Linien) mit eigenem
  lokalem Endpunkt für Forschungskerzen. Bis dahin zeigt die Liste für alte Ereignisse nur die Zahlen.
- **Feste Hinweise:** Fallzahl-Warnung; „Versuch k von N"; „BTC und ETH sind keine zwei Bestätigungen";
  „Slippage ist eine Annahme"; „Keine Anlageberatung".

### 4.3 Tagesplan-Ebene im Chart (LAB-4)

Ebene „Plan" (Standard aus). Zeigt für die laufende Sitzung: Kontext mit Werten in der Legende, alle Zonen
als Bänder mit Herkunft, und je Setup mit `"chart": true` das Szenario an den passenden Zonen.

```
Preis
104,05 ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄  Invalidierung (Zonenkante + Puffer) ─► ✕ invalidiert
103,3  ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░╭─╮░░░░░░░░░░░░░  ┐
103,0  ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╭╯━╰╮━━━━━━━━━━━━  │ Zone „VP-VAL + TPO-VAL" · SHORT-Szenario
102,7  ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░╭─╯░░░▼ Absorption░  ┘ Setup: val-short-absorption-trend
                             ╭───────╯      ╲
101,55 ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄╭╯┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄╲┄┄┄┄┄┄┄┄┄  Ziel 1 R ───────────────────────────► ● Ziel
101,0  ●────────────────────╯                 ╲__ … 23:58 ─────────────────────────────────► ○ Zeit-Ausstieg
       00:00  gültig ab 00:05                                                       23:58
       Legende: Trend: short (−1,2) · Funding −0,012 % · OI +3 % bei fallendem Kurs
                Setup: 41 Ereignisse an 33 Tagen · auffällig – Kandidat · Stand 2026-12-20 · Protokoll: 3 Ereignisse
                (Beispielwerte)
```

Linien gestrichelt, solange die Zone unberührt ist. Wortlaut: „Szenario", „Bereich", „Zielmarke",
„invalidiert" – nie „Einstieg", „Signal", „Kaufen". Die Legende nennt je Setup immer Fallzahl, Etikett und das
Datum des veröffentlichten Stands (aus `lab_result`), nie nur eine Ergebniszahl. Ein **Setup-Editor** in der Oberfläche (Bausteine per Auswahl statt Datei) folgt
in LAB-6; er schreibt dieselben Dateien.

---

## 5. Daten

### 5.1 Was vorliegt

| Daten | ab | Status |
|---|---|---|
| Trades/Footprint/Bars in der DB (`fp_*`, `bar_*`, `kline_1m`, `big_order`) | **2026-06-10** | **[geprüft 2026-12-02, Produktions-DB]**: `data_day` 352 Zeilen = 176 Tage je Coin, 2026-06-10 … 2026-12-02 (davon 2026-12-02 provisorisch); Digest 350/352 (§10) |
| Open Interest (`oi_5m`) | 2025-01-01 | **[geprüft 2026-12-02, Produktions-DB]**: bis heute, 403 606 Zeilen, keine Lücke der letzten 30 Tage, Archivlücken 44 (BTC) / 48 (ETH) Slots (§10) |
| Kline-Rohdateien 1m (OHLC, Volumen, Taker-Kauf), 92 MB | 2025-01-01 … 2026-12-01, Mac | **[geprüft §10]**: 700 Tage je Coin, lückenlos, Prüfsummen ok |
| aggTrades-Rohdateien, 29,6 GB | 2025-01-01 … 2026-12-01, Mac | **[geprüft §10]** Bestand und Prüfsummen; bis 2026-06-09 „Regime A": Tail-Fills fehlen an 351 Tagen je Coin (Doku: 352 von 692), Median 0,0000 %, **höchstens 0,316 % (BTC 2026-06-02) bzw. 0,305 % (ETH 2026-05-19)**, je 9 Tage über 0,1 %, alle Mai/Juni 2026 (**[gemessen §11]**, `tailLossPct`) |
| Gemeldete Liquidationen, Orderbuch | 2026-11-30 12:32 UTC | **[geprüft 2026-12-02, Produktions-DB]**; nur vorwärts |
| Funding | 2020-01 (Archiv), 2019-09 (REST) | ab LAB-1: `funding_rate` (Migration 0021), Import und Fortschreibung (§11) |

### 5.2 Forschungsbasis aus den Rohdateien (E7)

`research prepare` liest auf dem Mac die ZIPs direkt (kein Import in die Produktions-DB) und schreibt je
Tag Forschungsdateien unter `data/research/` (umgesetzt in LAB-1, Format und Ergebnisse §11):

| Inhalt | Quelle | Wofür |
|---|---|---|
| Minuten-OHLC, Kauf/Verkauf je Minute | Kline-ZIPs | TPO-Level, Vortagesextreme, Kontext, Ausgänge, `absorption`, Minutenansicht |
| Volumen je Preiszeile und Tag | aggTrades-ZIPs (Parser in `packages/core/src/parser/` **[Code]**) | VP-VAH/VAL/POC |
| Delta seit Hoch/Tief je Minute | aggTrades-ZIPs | `delta_reversal`; Auflösung mehrdeutiger Minuten |
| Funding je Abrechnung (`funding.jsonl`, `research funding`) | fundingRate-Monatsarchiv | `funding_sign`, `funding_extreme`, Funding-Kosten |
| ab LAB-5: Volumen je Preiszeile und Minute nahe den Zonen, Big Trades | aggTrades-ZIPs | `zone_delta`, `big_trades`, `stacked_imbalance` |

- **Prüfung:** der vorhandene Minutenabgleich (`buildReconcileInput` in
  `packages/core/src/classifier/input.ts`, vom Importer benutzt **[Code]**) klassifiziert jede Minute (`exact`/`shift`/`mismatch`/
  `missing`); Tage mit `missing`-Minuten liefern keine Level. Bekannte Kline-Defekte **[Doku]**:
  2025-01-14 und 2025-01-29 (REST-Klines nehmen oder ausschließen), 2025-03-10 (ausschließen).
- **Regime A gemessen (LAB-1, §11):** Tail-Verlust je Tag als `tailLossPct` (Kline − aggTrades) in jeder
  Tagesdatei; Wirkung auf VAH/VAL an den Stichprobentagen mit trades-Dump. Ob und ab welchem Verlust die
  `vp_*`-Level vor 2026-06-10 wegfallen oder markiert werden, entscheidet LAB-2a (TPO und Vortagesextreme
  bleiben in jedem Fall).
- **Gleichheit mit der Produktion:** An 10 Tagen ab 2026-06-10 müssen VP-Level aus der Rohdatei und aus
  `fp_1d_b100` identisch sein (gleiche Zeilenzuordnung), ebenso Pläne und Ereignisse. Die Tage sind in §10
  festgelegt.
- **Nachladen:** Die Rohdateien reichen bis 2026-12-01 (§10); neuere Tage kommen mit
  `importer download` **[Code]** – für das Labor nicht nötig (Vorwärts-Zeitraum, §3.5).
- Aufwand ≈ 3–4 PT, Laufzeit einige Stunden **[Annahme]**. Ergebnis ist nur Forschung: nicht in der DB,
  nie im Produktions-Chart. Die Historien-Reparatur P7 (KONZEPT §4.11, 6–10 PT) ist keine Voraussetzung.
- Nicht gewählt: Kline-Import in die Produktionstabelle `kline_1m` (Hypertable mit Columnstore, Teil der
  Digest-Listen – unnötiges Risiko).

---

## 6. Point-in-time-Schutz

### 6.1 Grundregel

Ein Baustein zum Zeitpunkt `t` darf nur Daten nutzen mit **Ereigniszeit `< t` und Verfügbarkeitszeit
`≤ t`**. Auslöser und Zusatz-Ausstieg nutzen nur **geschlossene** Kerzen; gehandelt wird frühestens zur
Eröffnung der nächsten Minute. Verfügbarkeitszeit in der Rückschau = Ereigniszeit + feste Verzögerung:
OI `ts + 5 min` (REST-Punkte kommen laut Doku 1–3 min verspätet), Funding Abrechnungszeit + 5 min, Kerzen
Schlusszeit. `inserted_at` ist für historische Daten das Importdatum und taugt dafür nicht.

| Falle im vorhandenen Code **[Code]** | Regel |
|---|---|
| `/profiles/daily`, `computeTpo`, `bar_1d`, `fp_1d_*` kennen den ganzen Tag | nur für abgeschlossene Vorsitzungen. `computeTpo(… dataTo)` begrenzt nur die Fehlblockzählung, **nicht die Bars** – Bars vorher abschneiden |
| „naked" im Web = unberührt bis zum letzten geladenen Bar | „unberührt in (Profilende, `S_d`)" |
| Imbalance-Zonen hängen an der Kachel-Zeilengröße | feste Zeilengröße je Symbol |
| provisorische Tage werden ≈ 07:45 UTC ersetzt | `state`/`version` mitschreiben; Wiedergabe-Gleichheit (§3.7) |
| Archiv-OI wird laut Doku gerade neu erzeugt | Datenstand im Ergebnis; Ratio-Spalten nicht verwenden |
| Lücken (Minuten ohne Zeile) | „unbekannt" statt 0; Sitzung liefert keine Level |

### 6.2 `PointInTimeView`

Alle Bausteine bekommen **keinen** Daten- oder Dateizugriff, nur eine Sicht mit festem `asOf`:

```ts
interface PointInTimeView {
  readonly asOf: number;                                // ms UTC
  candles1m(sym, from, to): Promise<Candle[]>;          // o/h/l/c, buyQ, sellQ, dFromHigh, dFromLow; geschlossen, < asOf
  openInterest(sym, from, to): Promise<OiPoint[]>;      // ts + 5 min <= asOf
  funding(sym, from, to): Promise<FundingPoint[]>;      // Abrechnungszeit + 5 min <= asOf
  sessionVolume(sym, session): Promise<RowVolume>;      // Volumen je Preiszeile; nur abgeschlossene Sitzungen
  footprint1m(sym, from, to): Promise<FpMinute[]>;      // ab LAB-5; geschlossene Minuten < asOf
}
```

Jede Methode wirft bei `to > asOf`. `funding()` liest im Labor `data/research/v<n>/<S>/funding.jsonl`
(LAB-1, `research funding`, aus dem Monatsarchiv, ohne DB; `availableAt` = Abrechnung + 5 min steht je
Zeile). Drei Implementierungen: Forschungsdateien (Labor, Mac), DB (Protokoll,
VPS), In-Memory (Tests). Der **Plan** wird mit `asOf = S_d` gerechnet; die **Ereignis-Auswertung** läuft
die Sitzung Minute für Minute durch und sieht je Schritt nur die Vergangenheit. Durchsetzung über ESLint
`no-restricted-imports` (gibt es im Repo heute nicht) und ohne `Date.now()`.

### 6.3 Verfälschungstest (Pflicht in der CI)

Für ≈ 50 zufällige `(Symbol, Sitzung)`: Plan auf Originaldaten; mit allen Daten `≥ S_d` gelöscht; mit allen
Daten `≥ S_d` verfälscht (Preise × 0,5–2, Kauf/Verkauf vertauscht, OI × 3, Funding-Vorzeichen gedreht).
Zusicherung: **bitgleich**. Dasselbe für die Ereignis-Auswertung an zufälligen Minuten `t`. **Leck-Köder:**
ein absichtlich verbotener Baustein (Tageshoch der laufenden Sitzung als Zone) muss an der Sicht scheitern.
Jeder neue Baustein besteht diesen Test, bevor er in den Katalog kommt.

---

## 7. Architektur im Repo

Grundsatz wie bei `composeBars`: Labor, Protokoll und Chart-Ebene benutzen **dieselben reinen Funktionen**
aus `packages/core`.

### 7.1 Kernmodul `packages/core/src/lab/` (neu, ohne I/O)

| Datei | Inhalt |
|---|---|
| `view.ts`, `session.ts` | `PointInTimeView`, Sitzung, `P_ref`, Gültigkeit, ATR |
| `setup.ts` | Schema, Prüfung gegen die erlaubten Stufen und die Liste ungültiger Kombinationen (§2.1), kanonische Serialisierung, Setup-Hash, Familien-Hash, abgeleitete Nachbar-Setups, `LAB_CORE_REVISION` |
| `context/*.ts` | je Kontextfilter eine Funktion → Seite |
| `zones.ts` | Level, Band, Zusammenlegen, Annäherung, `L*` |
| `trigger/*.ts`, `invalidation.ts`, `target.ts` | je Baustein eine Funktion mit derselben Signatur; Register `kind → Funktion` |
| `engine.ts` | Zustände, Einstieg, Ausgänge, R, Kosten – für jedes Setup derselbe Ablauf |
| `placebo.ts`, `stats.ts`, `chain.ts` | Spendertage; Bootstrap mit Blocklängenregel, Zufallsschwelle, Etikett; Hash-Kette |

Ein neuer Baustein ist eine Datei plus Registereintrag plus Tests – kein Eingriff in `engine.ts`.

**Testkriterien `engine.ts`:** je Ausgang eine handkonstruierte Kerzenfolge; Grenzfälle: Hoch genau auf der
Bandkante, Hoch = `L*` ohne den zusätzlichen Tick (`no_entry`), Berührung 00:04 (`early`) und 00:05,
`P_ref` auf der Bandkante, Einstieg und Invalidierung in derselben Minute, Zone vor dem Auslöser gebrochen,
Zeit-Ausstieg 23:58; Long ist die exakte Spiegelung von Short. **Je Baustein:** je Bedingung ein Fall, der
genau an ihr scheitert; Quantile nur aus abgeschlossenen Sitzungen; Deckel, Mindestabstand und jede
Rückfallregel der Invalidierungen (b), (c) und des Ziels `next_level`; jede ungültige Kombination wird von
`lab validate` abgewiesen. **Kette:** synthetische Irrfahrt ergibt ≈ 0 R vor Kosten und echte = Placebo.

### 7.2 Umzug reiner Web-Funktionen nach core

Ohne Verhaltensänderung, je eigener Commit; Web importiert danach aus `@orderflow/core/browser`.

| Heute **[Code]** | Ziel | Etappe |
|---|---|---|
| `apps/web/src/lib/tpo/model.ts`: `computeTpo`, `tpoDayStart`, `tpoDayOf`, `blockOf` | `packages/core/src/tpo/` | LAB-2a |
| `apps/web/src/lib/profile/model.ts`: `firstTouch` | `packages/core/src/profile/` | LAB-5 |
| `apps/web/src/lib/footprint-marks.ts`: `imbalanceFlags`, `stackZones` | `packages/core/src/footprint/` | LAB-5 |
| `apps/web/src/lib/liqzone/model.ts`: `zonesOf`, `topZones` | `packages/core/src/liqzone/` | später |

### 7.3 CLI, Importer, Daten

- **Neues Workspace `apps/research/`** nach dem Importer-Muster: `research-prepare` (§5.2), `lab …` (§4.1),
  dazu `lab publish` (Datei auf dem Mac erzeugen, per SSH übertragen, auf dem Server einspielen – vom
  Nutzer ausgelöst) und auf dem Server `lab plan --db`,
  `lab events --db`, `lab verify-chain` (systemd-Timer kurz nach 00:00 UTC).
- **Importer:** `importer funding` nach dem Muster `importer oi`; Quelle Monatsarchive `fundingRate` von
  Binance Vision und REST `/fapi/v1/fundingRate` **[geprüft §10, gebaut §11]**; Fortschreibung im
  `book-recorder`.
- **Dateien (Mac):** `setups/*.json` und `setups/TRIALS-HEAD` im Repo; `data/research/` (Forschungsbasis,
  Ergebnisse, `trials.jsonl`) außerhalb des Repos.
- **Tabellen (VPS, Migrationen additiv; heute ist 0020 die letzte):**

| Tabelle | Schlüssel | Inhalt |
|---|---|---|
| `funding_rate` (+ Manifest wie `oi_day`) | `sym_id, ts` | Satz, `src`, `inserted_at` |
| `lab_setup` | `setup_hash, published_at` (nur anfügen; der jüngste Stand gilt) | `family_hash`, `id`, `version`, Setup-Datei (JSON), `watch`, `chart` |
| `lab_result` | `setup_hash, as_of` | Stand-Datum, Ereignisse, Ereignistage, mittleres R vor/nach Kosten mit Bereich, Vorsprung vor Placebo, Etikett, `N`, Öffnungsstand, `core_revision` |
| `lab_plan` | `sym_id, session_day, zone_no` (0 = Kontext-Zeile) | `planned_at`, `late`, `core_revision`, `p_ref`, `atr`, Kontextwerte (JSON), `placebo`, `donor_day`, `levels` (JSON), `band_lo`, `band_hi`, `confluence`, `side`, Szenarien je beobachtetem Setup (JSON: Setup-Hash, Invalidierung, Ziel), `inputs` (JSON), `prev_hash`, `row_hash` |
| `lab_event` | `sym_id, session_day, zone_no, setup_hash` | `state`, `touch_at`, `entry_at`, `entry`, `inval`, `target`, `outcome`, `exit_at`, `exit_px`, `r_gross`, `cost_r`, `r_net`, `mfe_r`, `mae_r`, `ambiguous`, `extra` (JSON: Buch, Liquidationen), `computed_at`, `core_revision` |

  Neue Rollen: `of_lab` für den Timer (SELECT auf die Quelltabellen und `lab_setup`, INSERT auf
  `lab_plan`, INSERT/UPDATE auf `lab_event`) und `of_lab_publish` nur für das Einspielen (INSERT auf
  `lab_setup`, `lab_result`). `lab plan --db` liest die zu beobachtenden Setups aus `lab_setup`, nicht
  aus dem Repo – so braucht eine neue Markierung kein Release.

### 7.4 API und Web

- `apps/api/src/routes/lab.ts`: `GET /api/v1/lab/plan?sym&from&to` (liest `lab_plan`/`lab_event`, ohne
  Placebo-Zonen; rechnet nichts), `GET /api/v1/lab/setups` (veröffentlichte Setups mit Kurzergebnis aus
  `lab_setup`/`lab_result`). Nur lokal, wenn ein Ergebnisverzeichnis konfiguriert ist:
  `GET /api/v1/lab/results` und `/results/:hash` (Ergebnisdateien) sowie ab LAB-3b ein Endpunkt für
  Forschungskerzen. `:hash` wird gegen `^[0-9a-f]{64}$` geprüft, bevor ein Pfad gebildet wird.
  `/symbols` meldet die Fähigkeit als Feld `lab`, nach dem Muster von `liquidations`/`liqZones` **[Code]**.
- Web: `apps/web/src/lib/lab/model.ts` (rein, getestet) + `layer.ts` (Plan-Ebene, Muster
  `profile/layer.ts`), Ansicht `view=lab` (Berichtsseite), URL-Parameter für den Ereignis-Sprung
  (`ev=<setup_hash>:<Ereignis>`).
- Verträglichkeit wie in den bisherigen Etappen (KONZEPT §13.11): alter Client/neuer Server unverändert;
  der neue Client zeigt Schalter und Ansicht nur, wenn `/symbols` das Feld meldet; Migration → API → Web.

---

## 8. Etappenplan

Aufwand in Personentagen (PT), eine Person mit KI-Unterstützung – **grobe Schätzung dieses Konzepts**; es
ist Aufwand, nicht Kalenderzeit. Nach jeder Etappe unabhängiges Review durch einen separaten Agenten.

| Etappe | Inhalt | Fertig, wenn | PT |
|---|---|---|---|
| **LAB-0** | Entscheidungen E1–E9; Datenumfang in DB und Rohdatenarchiv verifizieren | Entscheidungen im Dokument festgehalten | 0,5–1 |
| **LAB-1 Forschungsbasis** | Rohdateien nachladen; `research-prepare` mit Minutenabgleich; `importer funding` + Fortschreibung | Forschungsdateien mit Prüfsummen, ausgeschlossene Tage mit Grund; Funding lückenlos; Wirkung der Tail-Fills beziffert | 4–6 |
| **LAB-2a Kern + Kommandozeile** | `packages/core/src/lab/`: Sichten, Sitzung, Zonen (Umzug `computeTpo`), `engine.ts`, Auslöser `touch`, Invalidierung (a), Ziel `r`; Verfälschungstest; Placebo, Statistik, Zähler mit Kettenkopf, Sperre mit Budget; `lab`-CLI; Beispiel-Setup `va-edge-touch` | Testkriterien §7.1 grün; Gleichheit Rohdatei/DB an 10 Tagen; gemessen: Ereignisse je Zonenart, ATR in Prozent, Kosten in R, Anteil mehrdeutiger Minuten | 7–9 |
| **LAB-2b Bausteine v1** | fünf Kontextfilter, `absorption`, `delta_reversal`, Invalidierungen (b) und (c), Ziele `next_level`/`none`, Zusatz `acceptance`; Liste ungültiger Kombinationen; die übrigen fünf Beispiel-Setups | je Baustein Tests samt Rückfallregeln und Verfälschungstest; alle sechs Beispiel-Setups ausgewertet; gemessen: Lauflängen der Filterseiten, Auslöserquoten | 4–6 |
| **LAB-3 Berichtsseite** | lokale API für Ergebnisse; Ansicht `view=lab`; Ereignisliste; Chart-Sprung für Ereignisse ab 2026-06-10 | Seite zeigt dieselben Zahlen wie die CLI; Sprung trifft Ort und Zeit | 4–6 |
| **LAB-3b Minutenansicht** | Endpunkt für Forschungskerzen; eingebettete Ansicht mit Kerzen, Delta, Zone und Linien für ältere Ereignisse | Ansicht stimmt an den Tagen ab 2026-06-10 mit dem Chart überein | 2–3 |
| **LAB-4 Tagesplan + Protokoll** | vorab: Transportweg und Rolle für `lab publish` klären und freigeben (§3.7); `lab publish` mit `lab_setup`/`lab_result`; `lab_plan`/`lab_event`, Timer, Hash-Kette, Wiedergabe-Gleichheit; Plan-Ebene im Chart; `/symbols`-Feld | Veröffentlichen nur nach Probelauf und Freigabe; Protokoll < 2 % fehlend/verspätet; Anzeige = Protokoll; alt/neu verträglich | 7–10 |
| **LAB-5 Orderflow-Bausteine II** | `zone_delta`, `big_trades`, `stacked_imbalance`; naked Level; Ziele an Strukturleveln; Modus „mit dem Ausbruch"; Forschungsbasis erweitern | je Baustein Tests und Verfälschungstest; Gleichheit mit der Chart-Darstellung | 5–8 |
| **LAB-6 Editor** | Setup-Editor in der Oberfläche (schreibt dieselben Dateien, löst Läufe aus) | – | 4–7 |
| *optional: strenger Weg* | Vorab-Registrierung und Stichtagsprüfung für ein einzelnes Setup (Anhang H) | – | 2–4 |
| *P7 (unabhängig)* | Historien-Reparatur laut KONZEPT §8 | – | 6–10 |

Summen **[gerechnet]**: bis LAB-2a ≈ 12–16 PT, bis LAB-2b ≈ 16–22 PT, bis LAB-3 ≈ 20–28 PT, bis LAB-3b
≈ 22–31 PT, bis LAB-4 ≈ 29–41 PT, bis LAB-5 ≈ 34–49 PT. LAB-1 kann neben dem Beginn von LAB-2a laufen;
LAB-3/3b und LAB-4 sind voneinander unabhängig – wer zuerst den Tagesplan will, tauscht sie. LAB-3b kann
auch entfallen oder später kommen.

---

## 9. Ehrliche Erwartung

- **Kleine Fallzahlen sind der Normalfall.** Ein Setup mit Kontextfilter und Auslöser tritt vielleicht an
  jedem fünften bis zwanzigsten Tag ein **[zu messen]**. Bei 30–100 Ereignistagen ist erst ein Vorteil von
  ≈ 0,3–0,5 R erkennbar (§3.8) – ein Mehrfaches dessen, was realistisch ist (0,06–0,10 R).
- **Das Werkzeug zeigt Auffälligkeiten, keinen Beleg.** Es beantwortet „wie oft kam das vor, und wie sah
  es aus?" verlässlich; „funktioniert das?" nur als Hinweis.
- **Herumprobieren erzeugt Zufallstreffer.** Unter 50 Varianten ohne jeden Vorteil liegt die beste im
  Mittel gut zwei Standardfehler über null – sie sieht „auffällig" aus, ohne es zu sein. Dagegen stehen
  drei Dinge: der **Zähler** mit Zufallsschwelle (macht es sichtbar; Selbstschutz, kein
  Manipulationsschutz), der **gesperrte Zeitraum** (ein grober Gegentest mit zehn Öffnungen, der nur einen
  Bruch zeigen kann) und das **Vorwärts-Protokoll** (die einzige Zahl, die niemand im Nachhinein angepasst haben kann).
  Keines davon korrigiert Versuche, die am Zähler vorbei gemacht wurden – etwa Ideen, die aus dem Blick
  auf den Chart stammen.
- **Kosten wiegen mit enger Invalidierung schwer** (§3.6): schon für die Kosten braucht es 51–59 % Treffer. Viele Setups werden vor Kosten interessant und
  nach Kosten negativ aussehen.
- **Für Level und Orderflow-Auslöser gibt es keinen belegten Vorhersageeffekt.** Die ehrliche
  Ausgangsvermutung ist „nicht besser als Zufallspreise". Der am besten dokumentierte
  Intraday-Richtungseffekt (Gao et al.) entspricht ≈ 53–54 % Trefferquote.
- **Was man sicher bekommt:** sauber definierte Bausteine statt Bauchgefühl; eine Ereignisliste zum
  Nachschauen im Chart; Klarheit, welche Ideen in diesen Daten nichts zeigen; ein Protokoll, das mit jedem
  Tag wertvoller wird; die Grundlage, später mehr Orderflow regelhaft zu nutzen.
- **Grenzen:** knapp zwei Jahre, wenige Marktphasen; BTC und ETH fast eine Stichprobe; Regime-A-Volumen
  ungeprüft; Slippage und Limit-Füllungen sind Annahmen; der gesperrte Zeitraum ist dem Nutzer bekannt.
- **Analysewerkzeug, keine Anlageempfehlung.** Die Software handelt nicht und gibt keine Handlungsanweisung.

## 10. Befunde LAB-0 (2026-12-02)

**[geprüft]** = an diesem Tag nachgesehen (Quelle genannt) · **[offen]** = noch nicht geprüft.

**Rohdatenarchiv auf dem Mac** (`data/raw/binance-vision/futures/um/`, Hauptarbeitskopie) **[geprüft]**:

| Bestand | BTCUSDT | ETHUSDT |
|---|---|---|
| aggTrades monatlich | 2025-01 … 2026-10, 22 Dateien, 12,37 GB | 2025-01 … 2026-10, 22 Dateien, 15,87 GB |
| aggTrades täglich | 2026-11-01 … 2026-12-01 lückenlos (dazu 2026-10-01, -15, -27, -31) | 2026-11-01 … 2026-12-01 lückenlos |
| Klines 1m täglich | 2025-01-01 … 2026-12-01, 700 Tage, keine Lücke, jede Datei 1 440 Zeilen | ebenso |
| trades-Dumps (Stichproben) | 11 Tage: 2025-01-03, -01-14, -01-29, -03-10, 2026-06-04, -06-09, -10-27, -11-20 … -11-23 | 6 Tage: 2025-08-29, 2026-06-04, -06-09, -10-27, -11-21, -11-22 |

- Alle 1 527 ZIP-Dateien gegen ihre `.CHECKSUM` (SHA-256) geprüft: 0 Abweichungen, keine `.part`-Reste.
- Damit liegt der ganze Zeitraum 2025-01-01 … 2026-12-01 für beide Coins aggTrades- und Kline-seitig
  vor – **mehr als angenommen** (§5.2 nannte 2026-11-23). „Nachladen" in LAB-1 entfällt bis 2026-12-01;
  Entwicklung und gesperrter Zeitraum (§3.5) sind vollständig abgedeckt. Gesamt ≈ 29,6 GB.
- Klines vollständig heißt nicht fehlerfrei: die Inhaltsdefekte 2025-01-14, -01-29, -03-10 **[Doku]**
  zeigt erst der Minutenabgleich (`research-prepare`, LAB-1).

**Produktions-DB (VPS)** **[geprüft 2026-12-02, Produktions-DB]** – lesende Berichte des Nutzers
(`deploy/recorder.sh report`, `deploy/book.sh oi-report`, `deploy/book.sh report`):

| Bestand | Befund |
|---|---|
| `data_day` | 352 Zeilen = **176 Tage je Coin, 2026-06-10 … 2026-12-02**; Zustände: 348 `final_ok`, 2 `final_bad`, 2 `provisional` (2026-12-02, laufender Tag). Welche Tage `final_bad` sind, nennt der Bericht nicht – erwartet ist 2026-10-27 (echtes Loch, §11) |
| Digest | 350 von 352 stimmen; die 2 Abweichungen sind der offene Tag 2026-12-02 (`stored=NULL`, noch nicht finalisiert), keine Datenabweichung |
| Tagestabellen | `bar_1d` 352, `kline_1m` 504 000 Zeilen (= 350 finale Tage × 1 440), `fp_1d_b100` 54 567, `fp_1m` 125 Mio. Zeilen; DB 4,6 GB |
| Migrationen | 20 angewendet (0021 noch nicht) |
| Open Interest | `oi_5m` 2025-01-01 … 2026-12-02 (jüngster Punkt am Berichtstag, REST), 403 606 Zeilen; `oi_gap30` = 0 je Coin; `rest_diff` = 0; Archivtage 698 je Coin, fehlende 5-min-Slots laut `oi_day` BTC 44, ETH 48 (wie im RUNBOOK erwartet) |
| Orderbuch, Liquidationen | ab **2026-11-30 12:32 UTC** (`book_status.since`), synchron; `book_1m` 5,5 Mio. Zeilen, `liq_event` 6 405 |

Damit bestätigt: Chart-Daten mit Trades ab 2026-06-10 (§3.5, Ereignissprung LAB-3), OI ab 2025-01-01,
Buch/Liquidationen nur vorwärts. Die eigene Umfangsabfrage (`lab0-db-readonly.sql`, Scratchpad) **entfällt** –
die Berichte genügen. **Hinweis:** `deploy/recorder.sh report` ist der **volle Prüfbericht** aus dem
DB-Transfer (`count(*)` über alle Hypertables, Digest jedes Tages, eine lange READ-ONLY-Transaktion; gemessen
≈ 17 min am 2026-12-02) – für reine Umfangsfragen ist er nicht gedacht (RUNBOOK).

**Gleichheitstage Rohdatei ↔ DB für LAB-2a** (festgelegt 2026-12-02; je Tag beide Coins, alle `usable` in der
Forschungsbasis mit 0 mismatch/missing und `tailLossPct` ≈ 0; Auswahl deckt die Quellwechsel ab):

| Tag | Warum |
|---|---|
| 2026-06-10 | erster Tag der DB und von Regime B |
| 2026-06-30, 2026-07-01 | Monatsgrenze (Übertrag über die Monatsdatei hinweg) |
| 2026-08-15 | mitten in der Entwicklung |
| 2026-08-31, 2026-09-01 | letzter Entwicklungstag / erster Tag des gesperrten Zeitraums (nur Datengleichheit, keine Auswertung) |
| 2026-10-26 | Tag vor dem echten Loch 2026-10-27 |
| 2026-10-31, 2026-11-01 | Quellwechsel Monats- → Tagesdatei: bei ETH letzter Tag aus der Monatsdatei / erster aus Tagesdateien. Bei BTC liest `prepare` (auto) schon 2026-10-31 aus der Tagesdatei (BTC hat Tagesdateien für 10-01, -15, -27, -31); dort liegt der Wechsel zwischen 10-30 und 10-31 |
| 2026-10-30 (nur BTC, ergänzt in LAB-2a) | letzter BTC-Tag aus der Monatsdatei vor dem Wechsel auf die Tagesdatei 10-31 |
| 2026-11-21 | Tag mit vollständigem trades-Dump (Dump = Kline, §11) |

Nicht gewählt: 2026-10-27 (ausgeschlossen), 2026-12-01/-02 (Rand bzw. provisorisch, Vorwärts-Zeitraum).

**Ergebnis:** an allen 21 Symbol-Tagen gleich – Wegwerf-DB (LAB-2a) und **[geprüft 2026-12-03, Produktions-DB]**
(Export als `of_api`); Herkunft der Produktionstage und Grenze der Aussage in §12.

**Funding-Historie** **[geprüft]**:

- **Archiv:** `https://data.binance.vision/data/futures/um/monthly/fundingRate/<S>/<S>-fundingRate-YYYY-MM.zip`
  mit `.CHECKSUM` (SHA-256). Vorhanden für BTCUSDT und ETHUSDT ab **2020-01** bis zum Vormonat (2026-11
  erschien am 2026-12-01 ≈ 08:09 UTC; 2019-12 und früher 404). Kein Tagesarchiv (`daily/fundingRate` → 404).
- **Format:** Kopf `calc_time,funding_interval_hours,last_funding_rate`; `calc_time` in ms mit einigen ms
  Versatz zur vollen Stunde (gemessen bis 26 ms, z. B. `1735689600015`); Intervall `8`; Satz als Dezimaltext,
  **kleine Werte in Exponentenschreibweise** (`9.8E-7`, `5.9E-7`). Kein Mark-Preis.
- **REST:** `GET https://fapi.binance.com/fapi/v1/fundingRate?symbol=&startTime=&endTime=&limit≤1000` liefert
  die **ganze Historie** (BTCUSDT ab 2019-09-10, also mehr als ein Monat zurück), Felder `symbol`,
  `fundingTime` (identisch mit `calc_time`), `fundingRate` (Dezimaltext), `markPrice` (vor 2020 leer),
  `rateType` (`Regular`). 2025-01-01 … 2026-12-02 16:00: je Coin 2 103 Punkte, alle Abstände 8 h, nur
  `Regular`. Stichprobe Archiv ↔ REST (BTC 2025-01, 2026-11; ETH 2026-11): alle Sätze gleich bis auf die
  Schreibweise (`9.8E-7` ↔ REST-Dezimal). `GET /fapi/v1/fundingInfo`: beide Coins 8 h, Deckel ±0,3 %.
- **8-h-Intervall im ganzen Zeitraum** 2025-01-01 … heute: bestätigt (REST, alle Abstände). Bleibt Teil
  jedes Imports als Prüfung (Spalte `interval_h`).

**Gebühren** (USDⓈ-M, reguläre Stufe) **[geprüft, mit Einschränkung]**: Binance-FAQ „Binance Futures Fee
Structure & Fee Calculations" (https://www.binance.com/en/support/faq/360033544231, aktualisiert
2026-05-01, abgerufen 2026-12-02): „a Regular User’s maker fee is 0.02% and a Regular User’s taker fee is
0.05%", BNB-Zahlung −10 %. Die Tabelle https://www.binance.com/en/fee/futureFee wird per JavaScript
geladen und war ohne Browser nicht lesbar. Die Annahme in §3.6 (Maker 0,02 %, Taker 0,05 %, ohne
BNB-Rabatt) ist damit **gestützt** (FAQ-Beispiel, die Tabelle selbst nicht gelesen); vor jeder
veröffentlichten Auswertung im Konto gegenprüfen.

**Abweichung von den Annahmen:** keine wesentliche – Rohdaten länger als angenommen, Funding-Archiv
vorhanden. LAB-1 beginnt.

## 11. Stand LAB-1 (2026-12-02, Branch `feat/lab-0-1`, nicht ausgerollt)

**Gebaut** (alle Prüfungen grün; Rollout-Schritte in `deploy/RUNBOOK.md`, „Release LAB-1"):

| Teil | Wo | Ergebnis |
|---|---|---|
| Migration 0021 (additiv) | `packages/db/migrations/0021_funding.*` | `funding_rate` (Symbol + Abrechnungsstunde, `calc_time` exakt, Satz exakt, `interval_h`, `mark_price` nur REST, `src`), `funding_month` (Manifest des Monatsarchivs); nur GRANTs an `of_oi` (INSERT ohne Spalte `src`) und `of_api` |
| Funding-Parser | `packages/core/src/funding/rate.ts` | Archiv-CSV und REST, Exponentenschreibweise exakt aufgelöst, Lückenprüfung, `FUNDING_AVAIL_DELAY_MS` = 5 min (§6.1) |
| Archivimport | `importer funding --symbol S --from YYYY-MM --to YYYY-MM [--db]` | 2025-01 … 2026-11: je Coin 23 Monate, **2 097 Sätze, 0 fehlend, nur 8 h**; Wegwerf-DB: REST vorab, dann Archiv → alle 2 097 Sätze je Coin gleich (`rest_diff` 0) |
| Fortschreibung | `book-recorder funding-run` / `funding-sync` (Dienst `funding-recorder`, Profil `funding`, Standard aus) | REST stündlich nach Bestand; ohne Bestand ab 2025-01-01 (je Coin 3 Anfragen); Lücken gezählt, nie überschrieben |
| Forschungsbasis | `apps/research`: `research prepare`, `research funding`, `research tailfill` | je Symbol und Tag eine Datei (`data/research/v2/<S>/<JJJJ>/<S>-<Tag>.json.gz`, Format 2 mit `tailLossPct`) + `manifest.jsonl` mit SHA-256 und Ausschlussgrund; Rechenweg = unveränderte Importer-Pipeline mit Minutenabgleich (§5.2); dazu `funding.jsonl` + `funding-manifest.json` aus dem Monatsarchiv (2 097 Sätze je Coin, ohne DB, §6.2); deterministisch (Test: zwei Läufe → gleiche Prüfsummen) |

**Forschungsbasis 2025-01-01 … 2026-12-01** (je 700 Tage; Laufzeit auf dem Mac BTC 11,5 min, ETH 10 min; 39 bzw. 43 MB):

| | BTCUSDT | ETHUSDT |
|---|---|---|
| nutzbar | 695 | 696 |
| ausgeschlossen (Grund) | 2025-01-14, -01-29 (missing-Minuten, Kline-Dump-Defekt), 2025-03-10 (Lücke in der Kline-Quelle), 2025-08-29 (1 missing-Minute), 2026-10-27 (27 missing-Minuten, echtes Loch) | 2025-01-14, -01-29 (missing-Minuten, Kline-Dump-Defekt), 2025-08-29 (1 missing-Minute), 2026-10-27 (27 missing-Minuten) |
| Regime A: Tage mit mismatch-Minuten (Tail-Verlust) | 351 Tage, 2 834 Minuten | 351 Tage, 2 502 Minuten |
| offene Randminute | 2025-01-01 Minute 0 (kein Vortag), 2026-12-01 Minute 1439 (kein Folgetag) | ebenso |

**Tail-Verlust je Tag** (`tailLossPct` = (Σ Kline-Volumen − Σ aggTrades-Volumen) / Σ Kline-Volumen, jede
Tagesdatei; gemessen 2026-12-02 über alle nutzbaren Tage):

| | BTCUSDT | ETHUSDT |
|---|---|---|
| Regime A: Median | 0,0000 % | 0,0000 % |
| Regime A: Maximum | **0,316 % (2026-06-02)** | **0,305 % (2026-05-19)** |
| Regime A: Tage > 0,1 % (alle 2026-05-09 … 06-07) | 9 (06-02 0,316; 06-03 0,253; 06-04 0,247; 06-07 0,201; 05-20 0,157; 05-09 0,154; 06-05 0,149; 05-15 0,146; 05-30 0,127) | 9 (05-19 0,305; 06-04 0,244; 05-20 0,214; 06-03 0,167; 06-05 0,151; 06-06 0,130; 06-02 0,128; 05-18 0,124; 06-07 0,109) |
| Regime A: Tage > 0,05 % | 15 | 10 |
| Regime B: größter Betrag | 0,0006 % | 0,0006 % |

**Wirkung auf das Tagesprofil an den Tagen mit trades-Dump** (`research tailfill`, Zeilen 10 USDT BTC / 1 USDT ETH,
VA 70 %; der Dump wird gegen die Kline als zweite Referenz geprüft):

| Symbol | Tag | Regime | `tailLossPct` (Kline − agg) | agg fehlt ggü. Dump (%) | Dump ggü. Kline | fehlende Trade-IDs im Dump | Verschiebung POC / VAL / VAH (Zeilen, agg − Dump) |
|---|---|---|---:|---:|---|---:|---|
| BTCUSDT | 2025-01-03 | A | 0.0203 | 0.0203 | Dump = Kline | 464 | 0 / 0 / 0 |
| BTCUSDT | 2025-01-14 | A | -1.6170 | 0.0425 | Dump ≠ Kline | 600 | 0 / 0 / 0 |
| BTCUSDT | 2025-01-29 | A | -0.6628 | 0.0001 | Dump ≠ Kline | 573 | 0 / 0 / 0 |
| BTCUSDT | 2025-03-10 | A | -0.0162 | 0.0000 | Dump ≠ Kline | 1467 | 0 / 0 / 0 |
| BTCUSDT | 2026-06-04 | A | 0.2472 | 0.2472 | Dump = Kline | 8929 | 0 / 2 / 0 |
| BTCUSDT | 2026-06-09 | A | 0.0033 | 0.0033 | Dump = Kline | 5095 | 0 / 0 / 0 |
| BTCUSDT | 2026-10-27 | B | 1.2658 | 1.2658 | Dump = Kline | 9705 | 0 / -2 / 0 |
| BTCUSDT | 2026-11-20 | B | 0.0000 | -0.1248 | **Dump unvollständig** | 16885 | 0 / 0 / 0 |
| BTCUSDT | 2026-11-21 | B | 0.0000 | 0.0000 | Dump = Kline | 2265 | 0 / 0 / 0 |
| BTCUSDT | 2026-11-22 | B | -0.0000 | -0.0000 | Dump = Kline | 707 | 0 / 0 / 0 |
| BTCUSDT | 2026-11-23 | B | 0.0000 | -1.6799 | **Dump unvollständig** | 166704 | -10 / 0 / -2 |
| ETHUSDT | 2025-08-29 | A | 0.0031 | 0.0031 | Dump ≠ Kline | 7453 | 0 / 0 / 0 |
| ETHUSDT | 2026-06-04 | A | 0.2442 | 0.2442 | Dump = Kline | 15662 | 0 / 0 / -2 |
| ETHUSDT | 2026-06-09 | A | 0.0003 | 0.0003 | Dump = Kline | 11027 | 0 / 0 / 0 |
| ETHUSDT | 2026-10-27 | B | 1.1097 | 1.1097 | Dump = Kline | 12120 | 0 / 0 / 0 |
| ETHUSDT | 2026-11-21 | B | 0.0000 | 0.0000 | Dump = Kline | 2030 | 0 / 0 / 0 |
| ETHUSDT | 2026-11-22 | B | 0.0000 | 0.0000 | Dump = Kline | 417 | 0 / 0 / 0 |

Lesart:

- **Regime A: die Werte sind exakt.** An allen Regime-A-Dumptagen ohne Kline-Defekt ist Dump-Volumen =
  Kline-Volumen, und der Fehlbetrag der aggTrades gegenüber dem Dump ist gleich `tailLossPct` (z. B. BTC
  2026-06-04: 0,2472 % beides; nachgerechnet 2026-12-02, bestätigt die Nachrechnung über Trade-IDs im Review).
  Die ID-Lücken dieser Dumps (BTC bis ≈ 9 000 je Tag mit je 1–3 IDs, ETH bis 15 662 – 2026-06-04 – mit Lücken
  bis 10 IDs) tragen dort kein Volumen. Einzige Ausnahme von „Dump = Kline“: ETH 2025-08-29 (`dump≠kline`, Dump
  0,00001 % über der Kline, 3 nicht aufsteigende IDs); der Tag ist wegen einer missing-Minute ohnehin ausgeschlossen. An den
  Kline-Defekttagen 2025-01-14/-29 und 2025-03-10 liegt die Kline **unter** dem Dump – das ist der bekannte
  Kline-Defekt; die Tage sind ausgeschlossen.
- **Regime B: die Dumps 2026-11-20 und 2026-11-23 sind unvollständig** (16 885 bzw. 166 704 fehlende Trade-IDs,
  0,12 % bzw. 1,65 % weniger Volumen als die Kline). Die aggTrades stimmen dort mit der Kline überein
  (`tailLossPct` 0,0000 %), die Forschungsbasis ist an diesen Tagen richtig; die Verschiebung „POC −10
  Zeilen" am 2026-11-23 ist ein Fehler des Dumps. 2026-10-27 ist das bekannte echte Loch (ausgeschlossen).
- **Wirkung auf die Level:** POC an allen Regime-A-Dumptagen gleich; VAL bzw. VAH nur am 2026-06-04 um 2 Zeilen
  verschoben (BTC VAL 20 USDT, ETH VAH 2 USDT), sonst 0. Für die Tage mit noch größerem Verlust
  (BTC 2026-06-02/-03, ETH 2026-05-19/-20) gibt es keinen Dump; die Wirkung dort ist ungemessen.
- **Offen für LAB-2a (nicht hier festgelegt):** eine Schwelle auf `tailLossPct`, ab der `vp_*`-Level eines
  Regime-A-Tages wegfallen oder markiert werden (Kandidaten z. B. 0,05 % oder 0,1 %), oder die Dumps der
  schlimmsten Tage nachladen und `tailfill` dort laufen lassen. Bis dahin schließt `tailLossPct` keinen Tag aus.

**Abweichungen vom Konzept (begründet):**

- „Rohdateien nachladen" entfiel: das Archiv reicht schon bis 2026-12-01 (§10).
- Fortschreibung als **eigener Prozess** `funding-recorder` (wie oi-recorder) statt im Book-Recorder-Prozess:
  der laufende Book-Recorder bleibt unberührt. Rolle `of_oi` statt neuer Rolle (kein neues Secret);
  je Durchgang eine kurze Verbindung wegen `CONNECTION LIMIT 2`.
- REST-Nachholen als `book-recorder funding-sync` statt als Importer-Befehl (REST-Code nur an einer Stelle).
- Funding für das Labor als Datei (`research funding`, nur Monatsarchiv): das Labor rechnet nie Tage ab dem
  Vorwärts-Zeitraum 2026-12-01 (§3.5), REST ist dafür nicht nötig; die DB-Tabelle dient Server und Tagesplan.
- Ausschlussregel ergänzt: aggId-Löcher und in Regime B jede mismatch-Minute schließen aus; in Regime A
  nicht (Tail-Verlust erwartet, oben beziffert). Bekannte Kline-Defekte sind zusätzlich fest eingetragen.
- **Nicht vorgezogen** (laut §8 LAB-2a bzw. LAB-5): `PointInTimeView` mit Verfälschungstest, Umzug von
  `computeTpo` (LAB-2a) und `firstTouch` (LAB-5).

**Offen für LAB-2a** (erledigt in §12): Schwelle auf `tailLossPct` für `vp_*`-Level (oben); Level-Definition je VP-Zeile (Kante/Mitte) und Gleichheit mit `fp_1d_b100` der DB;
REST-Klines für 2025-01-14/-29 (P7); `release.sh`/`postcheck`/Monitor kennen den funding-recorder noch nicht.

---

## 12. Stand LAB-2a (2026-12-02, Korrekturen nach Review 2026-12-03; Branch `feat/lab-2a`, nur Mac)

**Gebaut** (`npm test`, typecheck, lint, build, `npm run test:db:throwaway` grün; Bedienung im README):

| Teil | Wo | Inhalt |
|---|---|---|
| Umzug TPO | `packages/core/src/tpo/model.ts` | `computeTpo`, `tpoDayStart`, `tpoDayOf`, `blockOf` unverändert; Web reicht sie weiter, Web-Tests unverändert; alt = neu auf Zufallstagen (unit) und auf echten Tagen (golden) |
| Rechenkern | `packages/core/src/lab/` | `view.ts` (Sicht, In-Memory), `session.ts`, `zones.ts` (Level, Band, Zusammenlegen, Plan), `setup.ts`, `trigger/touch.ts`, `invalidation.ts`, `target.ts`, `costs.ts`, `engine.ts`, `placebo.ts`, `stats.ts`, `chain.ts`, `periods.ts`, `run.ts`, `report.ts`; ESLint verbietet dort I/O-Importe, Uhr und `Math.random` |
| CLI | `apps/research/src/lab.ts`, `lab/store.ts`, `lab/trials.ts`, `paths.ts` | `lab validate`, `run [--dry-run]`, `trials`, `unlock`, `compare`; Daten unter `<Hauptrepo>/data/research/` (s. u.) |
| Gleichheit | `apps/research/src/equality.ts`, `scripts/lab-equality-throwaway.sh` | `research equality --db` bzw. `--export` |
| Beispiel-Setup | `setups/va-edge-touch.json`, `setups/TRIALS-HEAD` | Zähler startete leer; Versuch 1 (Kern `lab-2a.1`), nach dem Review Versuch 2 (Kern `lab-2a.2`), N = 2 |

**Festlegungen dieser Etappe** (wo das Konzept offen war):

- **Level-Preis** einer Profilzeile = Zeilenmitte (wie die Linien im Chart, `rowMidY`); TPO mit derselben
  Zeilengröße wie das Volumenprofil (100 Ticks).
- **Tail-Verlust:** Schranke gemessen statt Dumps nachgeladen – je Tag mit `tailLossPct` > 0,05 % (25 Tage) das fehlende
  Volumen jeder mismatch-Minute ganz ans Minutenhoch, ans Minutentief, an den Schluss bzw. gleichmäßig über die
  Spanne gelegt. VAH/VAL verschieben sich dabei an allen 25 Tagen um höchstens 2 Zeilen (≈ 0,1 der halben Bandbreite:
  BTC 17–26 Zeilen, ETH 7–10); die Methode trifft die Dump-Messung (BTC 2026-06-04 VAL 2, ETH VAH 2). Der POC kippt an
  einem Tag (BTC 2026-06-07, 0,201 %, zwei fast gleiche Gipfel) um 41 Zeilen. **Regel:** Vorsitzung mit
  `tailLossPct` > 0,1 % → `vp_vah`/`vp_val` bleiben, tragen die Markierung `tail` (im Ereignis und als Zahl im Bericht),
  `vp_poc` entfällt. Kein Tag wird ausgeschlossen.
- **ATR** verlangt die Sitzungen d−15 … d−1 nutzbar (keine Ersatzwerte). Kostet in der Entwicklung BTC 28, ETH 14
  Sitzungen ohne Plan – *entschieden 2026-12-03 nach Empfehlung (Review LAB-2a, E3)*.
- **Ablage der Daten** (Review M1): Forschungsbasis, Ergebnisse und Versuchszähler liegen für Hauptrepo und alle
  Worktrees unter `<Hauptrepo>/data/research/` (git-ignoriert; gefunden über das gemeinsame git-Verzeichnis,
  überschreibbar mit `OF_RESEARCH_DIR` bzw. `--research`); Rohdateien unter `OF_DATA_DIR`, sonst `<Hauptrepo>/data`.
  Am 2026-12-03 aus dem Worktree dorthin verschoben (SHA-256 aller 1 411 Dateien vorher = nachher).
- **Lücken der laufenden Sitzung:** keine Auswahl über die erst am Sitzungsende bekannte Qualität; fehlt eine Minute,
  während ein Szenario offen ist, wird es `gap` („unbekannt", §6.1) – zeitlich korrekt, kein Ereignis.
- **Engine:** Einstieg und Invalidierung in derselben Minute → invalidiert (mehrdeutig); liegt das Ziel schon in der
  Einstiegsminute, zählt es dort nicht (ausgewiesen); MFE/MAE ab der Minute nach dem Einstieg; Zeit-Ausstieg Eröffnung
  23:58 (fehlt sie: Schluss 23:57). Funding je Abrechnung in (Einstiegs-, Ausgangsminute], Nominal ≈ Einstiegspreis.
  Ein Ergebnis ist endgültig 5 min nach Schluss der Ausgangskerze (Funding-Verfügbarkeit).
- **Placebo-Pool:** Mindestgröße 60 Sitzungen mit Plan – damit gibt es Placebo erst ab etwa Mitte April 2025, nicht
  ab 2025-03-02 (60 Sitzungen Aufwärmzeit reichen für ATR + 60 Spender nicht). Tage ohne Pool zählt der Bericht.
- **D_t** und Zufallsschwelle auf R nach Kosten; Standardfehler = Streuung der Bootstrap-Mittel von D.
- **Versuchszähler:** eine Zeile je neuem Versuch (§3.3); `--dry-run` rechnet ohne Zählung und ohne
  Ergebnisanzeige (für Laufzeiten). Zähler/Kopf außerhalb des Standards (Testpfade) → Warnung und Bericht mit
  „nicht gezählt – Testpfad".

**Gemessen** (`va-edge-touch`, Entwicklung 2025-03-02 … 2026-08-31, beide Coins; Berichte unter
`results/5c4832bf…/<kern>_46af4d7fd256c7a6/report.txt`; Etikett beide Male „unauffällig“):

| Größe | Versuch 1 (`lab-2a.1`) | Versuch 2 (`lab-2a.2`: L* nur Setup-Arten, D_t je Coin) |
|---|---|---|
| Ereignisse / Ereignistage | 475 / 289 | 445 / 277 (L* tiefer in der Zone → öfter nicht gefüllt: ohne Einstieg 103 → 133) |
| Art von L* | 28 % POC/pdh/pdl (131) | nur vp_vah 131, vp_val 108, tpo_vah 93, tpo_val 113 |
| ATR in % vom Preis (Median, 10–90 %) | BTC 3,06 (2,25–4,85), ETH 5,06 (3,37–8,12) – ETH über der Annahme in §2.5 | gleich |
| 1 R in % vom Preis (Median) | BTC 1,49, ETH 2,31 | BTC 1,38, ETH 2,12 (Einstieg näher an der fernen Kante → 1 R kleiner) |
| Kosten je Ereignis (Mittel) | BTC 0,049 R, ETH 0,032 R | BTC 0,052 R, ETH 0,034 R |
| mehrdeutige Minuten | 1 von 475 | 1 von 445 |
| Laufzeit (Mac) | Laden 1,2 s, Rechnen 0,4–0,5 s, gesamt ≈ 1,7 s; Bericht bei Wiederholung bitgleich | gleich |

**Gleichheit Rohdatei ↔ DB:** (a) Wegwerf-DB, Tage mit dem unveränderten Importer geladen: alle 21 Symbol-Tage
gleich (Zeilen von `fp_1d_b100`, VP-Level, `bar_1d`) – weitgehend zirkulär (dieselbe Importer-Pipeline, Review H6).
(b) Export der Produktions-DB: **[geprüft 2026-12-03, Produktions-DB]** – lesende Abfrage als Rolle `of_api`
(2026-12-03 05:25 UTC, `default_transaction_read_only = on`); `research equality --export` meldet an **allen 21
Symbol-Tagen GLEICH** (Zeilen von `fp_1d_b100`, VP-Level, `bar_1d`; Exit 0, am 2026-12-03 in LAB-2b nachvollzogen).
**Einschränkung (Review H6):** unabhängig ist das nur, soweit die Produktionstage aus dem Live-Recorder stammen. Nach
Doku sind sie es nicht: Die Produktions-DB entstand per Backfill auf dem Mac (BTC und ETH 2026-06-10 … 2026-11-23,
`importer --backfill`, Transfer laut `deploy/RUNBOOK.md`), alle 21 Gleichheitstage (≤ 2026-11-21) liegen darin. Spätere
Tage schreibt zwar der Live-Recorder, aber die tägliche Finalisierung auf dem VPS ersetzt jeden Tag aus der Tagesdatei
von Binance Vision (KONZEPT §2.3 „lädt die Tagesdatei und die Klines selbst, ersetzt, gleicht ab"). Damit stammt jeder
finale Produktionstag – auch nach 2026-11-23 – aus denselben Vision-Dateien über dieselbe Importer-Pipeline. (b)
bestätigt also Schreibweg, Transfer, spätere Neuimporte und dass in der Produktion nichts abgedriftet ist, prüft die
Ableitung aber **nicht unabhängig**. Ob einzelne der 21 Tage auf dem Server später neu finalisiert wurden, ist ohne
Serverzugriff nicht bestimmbar (die Quelle wäre ebenfalls die Tagesdatei). Eine unabhängige Prüfung ginge nur gegen
provisorische Live-Daten vor der Finalisierung bzw. die Live-/Import-Vergleiche der Finalisierung (LAB-4).

**Verfälschungstest:** synthetisch in `npm test` (50 Sitzungen zum Sitzungsbeginn, 50 zufällige Minuten, Leck-Köder;
ganzer Lauf mit Ereignissen **und** Tagesreihe samt Placebo, 2 Schnitte × verfälscht/gelöscht/Lücken) und auf echten
Entwicklungstagen als Golden-Test – alles bitgleich. Ein absichtlich eingebautes Leck (Placebo-Spender aus der
Zukunft) macht den Ganzlauf-Test rot (Review S1, geprüft und wieder entfernt).

**Abweichungen vom Konzept:** Sicht synchron und spaltenweise statt `Promise<Candle[]>` (Forschungsbasis im Speicher),
dazu `sessionQuality`; `openInterest`/`footprint1m` erst mit den Bausteinen, die sie brauchen. Auslöser, Invalidierung
und Ziel liegen in `trigger/`, `invalidation.ts`, `target.ts`. Ein zusätzlicher Gleichheitstag (BTC 2026-10-30, N1).

**Offen** (mit Etappe):

- ~~Export (b) aus der Produktions-DB~~ – erledigt 2026-12-03 (oben, mit Einschränkung H6).
- **H1 (LAB-4):** Die Randminute 1439 von d−1 wird in der Forschungsbasis mit Minute 0 von d entschieden und fließt
  über `usable` in den Plan von d – formal Information aus [S_d, S_d + 1 min). Heute ohne Wirkung; für das Protokoll
  (dort ist `data_day.state` um 00:00 noch provisorisch) nur Ausschlussgründe verwenden, die ohne Minute 1439 feststehen.
- ~~**H5 (LAB-2b):** Nachbar-Setups mit dem `unlocked` des Haupt-Setups gerechnet und nicht berichtet~~ – erledigt in
  LAB-2b (§13): eigener Öffnungsstand, eigener Ergebnisordner, Spalten im Bericht.
- **H6 (b / LAB-3b):** Gleichheit (a) zirkulär; TPO (Kline im Labor, `bar_1m` im Chart) durch keinen Weg gedeckt –
  in LAB-3 nicht lösbar, s. §15.
- **H7 (LAB-3):** Placebo-Überlappung je Placebo-Ereignis markieren (heute nur als Summe) – braucht neue Felder in den
  Ergebnisdateien, s. §15 (offen).
- **H-B (bewusst konservativ, Nachreview LAB-2a):** Der Daten-Fingerabdruck enthält den SHA-256 der ganzen
  `funding.jsonl`, also auch Sätze nach 2026-08-31. Wird die Funding-Datei verlängert, zählt derselbe Lauf als neuer
  Versuch, obwohl die Entwicklungsdaten gleich sind – zählt eher zu viel, nie zu wenig; so belassen.
- Auflösung mehrdeutiger Minuten über Einzeltrades (Gegenprobe, §2.5); `release.sh`/Monitor und funding-recorder
  (aus §11); Pläne/Ereignisse über die DB-Sicht (LAB-4).

---

## 13. Stand LAB-2b (2026-12-03, Branch `feat/lab-2b`, nur Mac)

**Gebaut** (`npm test`, typecheck, lint, build, `test:golden`, `test:db:throwaway` grün; Bedienung und je Baustein ein Satz
im README):

| Teil | Wo | Inhalt |
|---|---|---|
| Kontextfilter | `packages/core/src/lab/context/` | `trend7` (K4, Totzone ±0,5), `funding_sign` und `funding_extreme` (Lesart `sentiment`/`contra`), `oi_price`, `open_location`; Register `CONTEXTS`, Forderung `with`/`against`/`none` (`contextAllows`), höchstens zwei, UND |
| Auslöser | `trigger/candle.ts`, `absorption.ts`, `delta-reversal.ts` | 5-min-Kerzen im Raster ab S_d, Fenster 15/30/60 min, |Delta|-Schwelle = Quantil 0,7/0,8/0,9 der 5-min-Beträge der Sitzungen d−30 … d−1 (`deltaThreshold`, asOf = S_d); Einstieg am Markt zur Eröffnung der nächsten Minute |
| Invalidierung, Ziel, Zusatz | `invalidation.ts`, `target.ts`, `engine.ts` | `next_level` (Rückfall `no_level`/`too_far`), `trigger_extreme` (Mindestabstand), Ziele `next_level` (Rückfall 1 R) und `none`, Zusatz `acceptance` (15/30 min, n = 1/2) |
| Setup-Datei | `setup.ts` | alle Stufen; ungültige Kombinationen aus §2.1 (trigger_extreme mit touch, > 2 Filter, Filter doppelt – auch mit anderer Lesart –, Werte außerhalb der Stufen, acceptance mit trigger_extreme, leere kinds); Lesart nur und immer bei Funding |
| Lauf | `run.ts`, `report.ts` | Trichter `filtered` (Kontext nicht erfüllt) und Gründe ohne Einstieg; Blocklänge aus der Filterseite; Kontextwerte je Ereignis; Messungen: Auslöserquote, Rückfallregeln, Tage je Filterseite, mittlere Lauflänge |
| Sicht und Daten | `view.ts`, `apps/research/src/lab/store.ts` | aggTrades-Spalten je Minute (Hoch/Tief, Kauf/Verkauf, schon in v2 enthalten), `openInterest` (Verfügbarkeit ts + 5 min) |
| OI-Datei | `apps/research/src/oi.ts`, `research oi` | `v2/<S>/oi.jsonl` + `oi-manifest.json` aus dem öffentlichen Archiv `metrics` (Regeln wie `importer oi`); v2-Tagesdateien und ihre Hashes unverändert |
| Nachbar-Setups (H5) | `apps/research/src/lab.ts` | eigener Öffnungsstand, eigener Versuch, eigener Ergebnisordner; Spalten „ohne Filter"/„ohne Auslöser" im Bericht |
| Wächter | `lab-revision.test.ts`, `lab.ts` | Revision `lab-2b.1`; eingefrorener Hash umfasst drei Setups mit allen neuen Bausteinen und die Etikettenregeln (Guards2 H1); das CLI prüft das gespeicherte Etikett bei seinem `atN` |
| Beispiel-Setups | `setups/*.json` | die fünf weiteren, Parameter vor dem ersten Lauf committet |

**Vorab erledigt:** Gleichheit (b) mit der Produktions-DB geprüft (§10/§12, mit Einschränkung H6); Etikettenregeln unter
dem Revisions-Wächter (Guards2 H1); Zeitlimit und Aufräumen im Recorder-Test `live.int.test.ts` (nur Testcode);
H5 geklärt (unten).

**Festlegungen dieser Etappe** (wo das Konzept offen war; alle vor dem ersten gezählten Lauf committet). **Alle
folgenden Punkte sind Festlegungen des Umsetzers, nicht ausdrücklich vom Nutzer bestätigt**; die fachlich wichtigsten
stehen zusätzlich unter „Offen":

- **Daten:** Die Forschungsbasis v2 enthält je Minute schon alles für die Orderflow-Auslöser – Kline-Taker-Kauf und
  Volumen (Delta der 5-min-Kerze für `absorption`, §5.2) sowie aus den aggTrades Hoch/Tief, Kauf/Verkauf und
  `d_from_high`/`d_from_low` (für `delta_reversal`). Der Lader übernimmt die aggTrades-Spalten jetzt in die Sicht; die
  Tagesdateien und ihre Hashes bleiben unverändert. Neu ist nur die OI-Datei (`research oi`).
- **Daten-Fingerabdruck je Setup:** Tagesdateien und Funding wie bisher (bitgleich, `46af4d7fd256c7a6`); Open Interest
  (SHA-256 der Punkte bis 2026-08-31) nur für Setups mit `oi_price`. Mit der Zählregel vereinbar: Daten, die ein Setup
  nicht liest, können sein Ergebnis nicht ändern – ein Lauf nach einer reinen OI-Änderung ist für ein Setup ohne OI eine
  reine Wiederholung. Kostet in dieser Etappe nichts (keines der sechs Beispiel-Setups nutzt OI).
- **absorption / delta_reversal:** 5-min-Kerzen im Raster ab S_d; geprüft wird jede Kerze, deren Schluss in
  (Berührungsminute, Berührungsminute + Fenster] liegt – immer Fenster/5 Kerzen, die erste enthält die Berührung.
  (1)/(2) aus der Kline, (3) bei absorption Kline-Delta > 0; bei delta_reversal Delta seit dem Kerzenhoch < 0, aus den
  aggTrades genau wie `composeBars(…).dFromHigh` (Test: gleich); (4) in beiden Fällen |Kline-Delta der Kerze| ≥ Quantil
  (das Konzept ersetzt bei delta_reversal nur (3)). Quantil linear interpoliert über alle vollständigen 5-min-Kerzen
  der Sitzungen d−30 … d−1 (mindestens 4 320, sonst kein Einstieg, `no_threshold`). Einstieg zur Eröffnung der
  nächsten Minute; liegt diese schon auf/über der Bruchstelle → `broken`. Ein Bruch der Zone innerhalb der
  Auslöserkerze liegt vor dem Einstieg (`broken`).
- **Markteinstieg zur Eröffnung:** Die Einstiegsminute wird wie jede spätere geprüft (Invalidierung vor Ziel); sie ist
  nicht mehrdeutig, weil die Eröffnung vor allem anderen in der Minute liegt. Die Regel „Ziel in der Einstiegsminute zählt
  nicht" gilt nur für Limit-Einstiege (touch).
- **Bruchstelle vor dem Einstieg** (§2.4): zone_edge mit dem Puffer des Setups, sonst 0,25 × ATR; sie steht vor dem
  Einstieg als `inval` im Ergebnis, nach dem Einstieg die echte Invalidierung N.
- **next_level (Invalidierung):** alle Level des Plans jenseits der fernen Hüllkante (alle Arten); bei Placebo-Zonen die
  Level des Placebo-Plans. **Ziel next_level:** alle Level in Zielrichtung (auch fremde Arten in der Zone), gleiche
  Preise zählen einmal; „übernächstes" heißt genau eine Stufe weiter.
- **acceptance:** Kerzen im Raster ab S_d, die nach der Einstiegsminute beginnen; Schluss jenseits der fernen Hüllkante
  (Gleichstand zählt nicht); Ausstieg am Markt (1 Bp Slippage) zur Eröffnung der nächsten Minute; fiele die auf 23:58,
  gilt der Zeit-Ausstieg zum selben Preis.
- **Kontextfilter:** Seite `unknown` (Eingaben fehlen) erfüllt keine Forderung, auch nicht `none`, und zählt als
  `filtered`. `funding_extreme`: z gegen die F3-Werte zu Beginn der 60 Vorsitzungen (ohne heute, Stichproben-
  Standardabweichung, mindestens 50 Werte); in `lab-2b.1` Seite nach dem Vorzeichen von zF; **seit `lab-2b.2` absolute Lesart,
  vom Nutzer am 2026-12-03 bestätigt** (§2.2, §14). `oi_price`: ΔOI = OI(S_d − 5 min)/OI(S_d − 5 min − 24 h) − 1
  (jüngster zu S_d verfügbarer Punkt, Lücken bis 15 min überbrückt), z gegen ΔOI der 60 Vorsitzungen; 24-h-Rendite =
  P_ref(d)/P_ref(d−1) − 1. `open_location`: Vergleich mit VAH/VAL als Level-Preise (Zeilenmitte).
- **Blocklänge** (§3.1): Filterseite je Tag = alle (Symbol, Filter)-Seiten zusammen; Tage ohne Plan zählen als eigener
  Zustand.
- **Nachbar-Setups (H5):** jedes mit eigenem Hash, eigenem Öffnungsstand (nicht mehr dem des Haupt-Setups), eigenem
  gezählten Versuch und eigenem Ergebnisordner; ihre Ergebnisse stehen im Bericht des Haupt-Setups. Liegt ein
  Nachbar-Ergebnis schon vor, bleibt es unverändert (der Wächter prüft es). Der touch-Nachbar eines Setups mit
  `trigger_extreme` bekommt zone_edge 0,25. id der Nachbarn: `<id>-ohne-filter` bzw. `<id>-touch`.
- **confluence-funding-extreme:** Zonen-Arten VAH/VAL (VP, TPO) mit Konfluenz ≥ 2 (das Konzept nennt nur „Konfluenz ≥ 2").
- Alle Auslöser mit Fenster 30 min und Quantil 0,8 (wie im Beispiel-JSON §2.1); Invalidierung (a) 0,25, Ziel 1 R.

**Zählung – Abweichung vom Etappenplan, nach der Zählregel §3.3:** Geplant war „jedes Beispiel-Setup ein Versuch,
Endstand N = 8". Nach §3.1/§3.3 zählen die Nachbar-Setups „ohne Filter" und „ohne Auslöser" aber mit eigenem Hash mit.
Die Zählregel gilt; Endstand daher **N = 14** (vorher 2): Versuch 3 `va-edge-touch` (Kern `lab-2b.1`, gleiche Daten
`46af4d7fd256c7a6`), 4–6 `val-short-absorption-trend` + Nachbarn, 7–8 `val-short-absorption-funding` (+ touch-Nachbar;
sein „ohne Filter" ist derselbe Hash wie bei 5), 9 `va-edge-absorption` (sein touch-Nachbar ist `va-edge-touch`,
Versuch 3), 10–11 `pd-extreme-delta-reversal` + touch-Nachbar, 12–14 `confluence-funding-extreme` + Nachbarn. Kosten:
Zufallsschwelle 2,69 statt 2,50 Standardfehler (bei N = 2 waren es 1,96). Jedes Beispiel-Setup ist genau einmal gezählt
gerechnet worden; keine Parameter nach Ansicht der Ergebnisse geändert, kein `unlock`, 0 Öffnungen.

**Gemessen** (Entwicklung 2025-03-02 … 2026-08-31, beide Coins; Berichte unter `results/<hash>/lab-2b.1_46af4d7fd256c7a6/`):

| Setup (Versuch) | Ereignisse / Tage | R nach Kosten [90 %] | Vorsprung vor Placebo [90 %] | Auslöserquote | Etikett (N = 14) |
|---|---|---|---|---|---|
| `va-edge-touch` (3) | 445 / 277 | −0,017 [−0,095; 0,063] | −0,025 [−0,092; 0,040] | 77 % (Füllung) | unauffällig |
| `val-short-absorption-trend` (4) | 16 / 10 | −0,148 [−0,452; 0,129] | −0,125 [−0,267; −0,017] | 70 % | zu wenige Fälle |
| `val-short-absorption-funding` (7) | 5 / 4 | −0,651 [−1,066; 0,294] | −0,153 [−0,398; −0,003] | 71 % | zu wenige Fälle |
| `va-edge-absorption` (9) | 426 / 281 | −0,021 [−0,108; 0,066] | +0,003 [−0,064; 0,069] | 74 % | unauffällig |
| `pd-extreme-delta-reversal` (10) | 438 / 294 | −0,072 [−0,136; −0,006] | −0,050 [−0,105; 0,003] | 74 % | unauffällig |
| `confluence-funding-extreme` (12) | 23 / 20 | −0,064 [−0,358; 0,182] | +0,067 [−0,151; 0,274] | 58 % | zu wenige Fälle |

- `va-edge-touch` rechnet unter `lab-2b.1` bitgleich wie unter `lab-2a.2` (445 Ereignisse, Tagesreihe gleich; nur neue
  Felder). Determinismus: alle sechs Läufe mit Kopien von Zähler und Ergebnissen wiederholt – Ereignisse und Tagesreihen
  bitgleich, Zähler unverändert.
- **Lauflängen der Filterseiten** (Tage mit Plan, mittlere Lauflänge): `trend7` BTC long 104 / none 309 / short 105,
  3,9 Tage; ETH 108/321/104, 4,4 Tage. `funding_sign` (sentiment) BTC long 424 / short 94, 6,8 Tage; ETH 423/110, 5,4
  Tage (F3 nie genau 0). `funding_extreme` BTC long 47 / none 424 / short 47, 5,5 Tage; ETH 35/460/38, 5,7 Tage. Die
  Blocklänge bleibt damit bei 10 Tagen (Mindestwert). `oi_price`/`open_location` (nur technisch geprüft, nicht gezählt):
  keine Tage ohne OI-Wert.
- **Auslöserquoten** (Einstiege je berührter Zone): absorption 57–74 %, delta_reversal 74 % – ohne Einstieg fast nur
  „im Fenster nicht erfüllt" (146 bzw. 140), „Zone vorher gebrochen" 6 bzw. 12, nie ohne |Delta|-Schwelle. Mehrdeutige
  Minuten bei Markteinstiegen: 0.
- **VAL von unten ist selten:** von 676 passenden VAL-Zonen lag P_ref in 577 im Band, nur 99 darunter; ohne Filter 65
  Berührungen und 43 Ereignisse in 548 Tagen (beide Coins), mit `trend7` 16, mit `funding_sign` 5. Schon ohne Filter
  reicht die Fallzahl nur knapp; mit Filter liegt sie unter der Mindestfallzahl.
- Laufzeit (Mac): je Setup samt Nachbarn Laden 1,4–1,6 s, Rechnen 0,5–2,6 s; alle sechs nacheinander ≈ 21 s.
- Rückfallregeln (next_level, trigger_extreme, Ziel next_level) und acceptance nutzt keines der sechs Beispiel-Setups;
  sie sind mit handgebauten Fällen, im Verfälschungstest und im Revisions-Wächter abgedeckt.

**Daten:** `research oi` für beide Coins 2025-01-01 … 2026-11-30 aus dem öffentlichen Archiv (`metrics` und
Mark-Preis-Klines je Tag, SHA-256 gegen `.CHECKSUM`): 2 800 Dateien, ≈ 75 MB (metrics 22 MB, Mark-Klines 53 MB),
Schätzung vorher ≈ 59 MB; Laufzeit ≈ 33 min je Coin (sequentiell). BTC 201 268 Punkte, 44 fehlende 5-min-Slots; ETH
201 264, 48 – genau die Zahlen der Produktions-DB (`oi_day`, §10); keine fehlenden oder verworfenen Tage.

**Verfälschungstest und Lecks** (nach Review LAB-2b M1 präzisiert): Die Tests zum Sitzungsbeginn, zu zufälligen
Minuten und der Ganzlauf laufen für alle Bausteine (drei zusätzliche Setups mit allen neuen Bausteinen, synthetisch und
golden auf echten Tagen inkl. OI). Das heißt aber nicht, dass jedes denkbare Leck sie rot macht: Lecks **innerhalb der
Sicht** – ein Baustein, der sich die weite Sicht des Laufs selbst nur teilweise verengt – sehen die Tests zum Stand S_d
nicht. Nachgewiesen ist:

- „Entscheidung vor der Ausführung": alle Daten ab der Einstiegsminute eines Markteinstiegs (außer ihrer Eröffnung)
  bzw. ab der Ausstiegsminute von acceptance werden verfälscht; Einstieg samt N, R, Ziel bzw. Ausstieg müssen gleich
  bleiben. Fängt Auslöser-Lecks (Kerzenschluss der Folgeminute; im Review auch L3–L6).
- Seit den Korrekturen: Invariante „weite Sicht = auf S_d verengte Sicht = weite Sicht auf ab S_d verfälschten Daten"
  für Plan, alle fünf Kontextfilter und die |Delta|-Schwelle (synthetisch, 50 Sitzungen; golden, 50 echte Sitzungen);
  „Vergleichswerte der z-Filter sind die zu ihrer Zeit berechenbaren Werte" (funding_extreme gegen funding_sign der 60
  Vorsitzungen, oi_price gegen ΔOI je Vorsitzung); Ganzlauf zusätzlich mit Schnitten bei S + 1, 5, 10 min und S + 4 h.
- Eingebaute und wieder entfernte Lecks: Auslöser liest den Schluss der Minute nach der Kerze → nur „Entscheidung vor
  der Ausführung" rot; `trend7` mit unverengter Sicht und Schluss der laufenden Sitzung → drei zeitliche Tests rot; aus
  dem Review L1 (OI-Punkt ts = S_d mit weiter Sicht), L2 (Funding 00:00 der laufenden Sitzung in F3) → Invarianten-Test
  synthetisch und golden rot (dazu der z-Test); L7 (F3-Historie 5 min vor Verfügbarkeit) → z-Test rot. Davor fingen
  L1/L2/L7 nur Einzeltests in `lab-blocks` und der Revisions-Hash.
- Randfälle mit Gleichstand (acceptance-Schluss genau auf der Kante, P_ref genau auf VAH/VAL, Hoch der Einstiegsminute
  über dem Kerzenhoch bei trigger_extreme, Ziel genau 0,5 R) haben einen eigenen, je Kern-Revision eingefrorenen Wert
  (Review N2); der Hash des Ganzlaufs blieb dabei unverändert.
- Nicht abgedeckt bleibt jeder Baustein, der künftig eine eigene Datenquelle mit anderer Verfügbarkeitsregel einführt –
  dafür braucht er einen eigenen Invarianten-Fall.

**Abweichungen vom Konzept:** N = 14 statt der geplanten 8 (oben). Sicht ergänzt um aggTrades-Spalten und
`openInterest` (synchron, wie in §12). Kontextfilter in `context/` wie in §7.1.

**Offen** (mit Etappe):

- **Nutzerbestätigung** (alles LAB-2b-Festlegungen ohne Vorgabe, nicht ausdrücklich bestätigt):
  - **Zählung der Nachbar-Setups:** nach §3.1/§3.3 mitgezählt → N = 14 statt der im Auftrag erwarteten 8.
  - ~~Lesart von `funding_extreme` (Review M3)~~ – vom Nutzer am 2026-12-03 entschieden: absolute Lesart (§14).
  - **z-Fenster:** 60 Vorsitzungen ohne heute (funding_extreme, oi_price), ≥ 50 Werte; 24-h-Bezug von `oi_price`.
  - **Zonen-Arten von `confluence-funding-extreme`:** VAH/VAL (VP, TPO) mit Konfluenz ≥ 2.
  - **Blocklänge aus der gemeinsamen Filterseite (Review N3):** alle (Symbol, Filter)-Seiten zusammen ergeben kürzere
    Läufe als jede Einzelseite, also tendenziell eine kleinere Blocklänge (engere Bereiche) als „mittlere Lauflänge der
    Filterseite"; heute ohne Wirkung (alle < 10 → 10). Alternative: Maximum der Lauflängen je Symbol.
  - **OI-Zugriff nur per Konvention (Review N6):** in einem Lauf mit OI (Haupt-Setup mit `oi_price`) sieht auch ein
    Nachbar ohne `oi_price` die geladenen OI-Daten; gelesen werden sie heute nur in `oi-price.ts`. Der Fingerabdruck
    ohne OI für solche Nachbarn setzt das voraus. Alternative: Nachbarn ohne `oi_price` eine Sicht ohne OI geben.
- E2/E4 (L* nur aus Setup-Arten; Versuch = Hash, Kern-Revision, Daten) weiter „nach Empfehlung", nicht ausdrücklich
  bestätigt.
- H1 (Randminute 1439, LAB-4), H6 (Gleichheit nicht unabhängig, TPO ungedeckt), H7 (Placebo-Überlappung je Ereignis,
  LAB-3), H-B (Funding-Fingerabdruck über die ganze Datei) unverändert.
- Ein Web-Test (`apps/web/test/liqzone.test.ts`) fiel einmal unter Last (parallele Downloads) aus, einzeln grün –
  unverändert, nicht Teil dieser Etappe.


## 14. Stand LAB-2b.2 (2026-12-03, Branch `feat/lab-2b2`, nur Mac)

**Nutzerentscheidung 2026-12-03:** `funding_extreme` in der **absoluten Lesart** (§2.2). Die Seite folgt dem Vorzeichen
des zeitrichtig bekannten F3 (wie bisher: Mittel der drei letzten zu S_d verfügbaren Sätze); „extrem" heißt ungewöhnlich
stark in diese Richtung: F3 > 0 und zF ≥ +1,5 → Longs überfüllt, F3 < 0 und zF ≤ −1,5 → Shorts überfüllt, sonst (auch
F3 = 0) keine Seite. Schwelle 1,5 und z-Fenster (60 Vorsitzungen ohne heute, ≥ 50 Werte) unverändert; `sentiment`/`contra`
darauf wie bisher. Kern-Revision einmal erhöht: **`lab-2b.2`**. Sonst ist keine Rechenregel geändert (Diff im Kern:
`context/funding.ts`, Revisionskonstante).

**Wirkung auf die Seiten** (Entwicklung, Tage mit Plan, Richtung der Überfüllung; keine Ergebniskennzahlen): BTC
lab-2b.1 Longs 47 / Shorts 47 / keine 424 → lab-2b.2 47 / 39 / 432; ETH 38 / 35 / 460 → 38 / 30 / 465. Gewechselt sind
nur „Shorts überfüllt" bei noch positivem F3 (BTC 8, ETH 5 Tage) → keine Seite. F3 war nie genau 0. Die befürchtete
Unschärfe „bei F3 < 0 ist z fast immer extrem" trifft hier nicht zu: von den Tagen mit F3 < 0 (BTC 94, ETH 110) sind 39
bzw. 30 extrem (41 % bzw. 27 %). Bleibende Eigenheit: ein negatives F3, das weniger negativ ist als üblich (zF ≥ +1,5),
und ein positives, das ungewöhnlich niedrig ist (zF ≤ −1,5), ergeben keine Seite (gewollt, Test vorhanden).

**Zählung** (Konzept §3.1/§3.3, E4, Code unverändert): Ein Versuch ist (Setup-Hash, Kern-Revision, Daten). Unter der neuen
Revision ist jeder Lauf ein neuer Versuch, und die Nachbar-Setups „ohne Filter" und „ohne Auslöser" werden mit eigenem
Hash mitgezählt; eine Weiterverwendung des Nachbar-Ergebnisses aus `lab-2b.1` sehen weder Konzept noch Code vor (das
wäre eine Änderung der Zählregel). Gezählt neu gerechnet wurde nur `confluence-funding-extreme` (Setup-Datei byte-gleich):
Versuche 15 (Setup), 16 (ohne Filter – rechnet bitgleich wie Versuch 13, die Regel betrifft ihn nicht), 17 (ohne Auslöser,
mit `funding_extreme`). **N = 17**, Zufallsschwelle 2,75 Standardfehler, 0 Öffnungen. Die anderen fünf Setups wurden nicht
neu gerechnet; sie benutzen `funding_extreme` nicht (Setup-Dateien; Diff im Kern nur `funding.ts` in diesem Filter), ihre
Ergebnisse unter `lab-2b.1` gelten fort. **Die Kern-Revision gilt aber global** (Nachreview LAB-2b.2 N-E): jede künftige
Wiederholung eines dieser fünf Setups – auch nur zur Kontrolle – ist unter `lab-2b.2` ein neuer, gezählter Versuch (samt
Nachbarn); mit Testpfaden endet sie mit Exit 6, weil unter `lab-2b.2` für sie kein gezählter Versuch existiert.

| `confluence-funding-extreme` | lab-2b.1 (Versuch 12) | lab-2b.2 (Versuch 15) |
|---|---|---|
| Ereignisse / Tage | 23 / 20 | 22 / 19 |
| R nach Kosten [90 %] | −0,064 [−0,358; 0,182] | −0,038 [−0,342; 0,214] |
| Vorsprung vor Placebo [90 %] | +0,067 [−0,151; 0,274] | +0,090 [−0,139; 0,310] |
| ohne Auslöser (touch) | 28 / 25, −0,189 | 27 / 24, −0,233 |
| Etikett | zu wenige Fälle | zu wenige Fälle |

**Exit 6 am Inhalt statt am Pfad (Nachreview N-A):** Testpfade gelten auf echten Daten auch dann, wenn die Basis über
einen Symlink oder als Kopie angegeben wird (realpath bzw. Daten-Fingerabdruck aus der echten Kette, §3.3); Tests für
Symlink und Kopie. Der z-Vergleichstest rechnet den OI-Zugriff unabhängig von `oiAt` nach (N-B).

**Tests:** Revisions-Wächter neu eingefroren. Der Ganzlauf-Hash ist auf den synthetischen Daten unter beiden Lesarten
gleich (kein Tag wechselt dort); die Regel deckt der Randfall-Wert ab, der jetzt funding_extreme-Fälle enthält (alte
Lesart → anderer Wert, geprüft). Leck-Nachweise gegen die neue Regel, danach entfernt: L2 (Funding 00:00 der laufenden
Sitzung) → Invarianten-Test, z-Test, Einzeltest, Hashes rot; L7 (F3-Historie 5 min zu früh) → z-Test und beide Hashes rot.


## 15. Stand LAB-3 (2026-12-03, Branch `feat/lab-3`, Berichtsseite)

**Gebaut** (`npm test`, typecheck, lint, build, `npm run test:db:throwaway` grün; Bedienung im README, Vertrag in
[`LAB-API.md`](LAB-API.md)):

| Teil | Wo | Inhalt |
|---|---|---|
| Formen | `packages/core/src/lab-api.ts` (`@orderflow/core/lab-api`) | Typen von summary/events/days und der Antworten, Muster für Hash und Versuchsordner; keine Rechenlogik, kein Node-Code (Browser-tauglich) |
| API | `apps/api/src/routes/lab.ts`, `apps/api/src/lab/store.ts` | `GET /api/v1/lab/results`, `/results/:hash`, `/results/:hash/:trial`; liest nur Dateien (nie DB/Katalog); Integritätsprüfung; Sperre; gzip, ETag |
| Einstellungen | `apps/api/src/config.ts` | `OF_LAB_DIR` (Standard wie `lab`: `OF_RESEARCH_DIR`, sonst `<Hauptrepo>/data/research`; `off` = aus), `OF_LAB_HEAD` (Standard `setups/TRIALS-HEAD` des Checkouts) |
| Seite | `apps/web/lab.html`, `src/lab/*.svelte`, `src/lib/lab/{model,api}.ts`, `vite.lab.config.ts` | Übersicht (`#/`) und Detailbericht je Versuch (`#/s/<hash>[/<ordner>]`); eigener Build → Chart-Bundle byte-gleich |
| Tests | `apps/api/test/lab.test.ts` (+ `lab-fixture.ts`), `apps/web/test/lab-model.test.ts` | 50 + 14 Fälle (nach den Korrekturen): fehlendes/leeres Verzeichnis, `off`, stimmiger Stand, Kette verändert/gekürzt, Kopf abweichend/hinter der Kette/fehlend, Ordner manipuliert (Zahl in events, Kennzahl in summary, Etikett, Setup, Ordnername, fehlende Datei, fremde Einträge), 12 ungültige Parameter (Traversierung), gesperrter Zeitraum ohne/mit Öffnung, `_geoeffnet` ohne Öffnung, beschädigte Kette; gzip/304; Web: Formate, Navigation, Chart-Sprung, Filter/Sortierung, Kurve, Verteilung, Fehlertexte |

**Nicht geändert:** Rechenkern `packages/core/src/lab/` (Diff leer), Kern-Revision `lab-2b.2`, eingefrorene Hashes,
CLI. Kein gezählter Lauf, kein `unlock`. `trials.jsonl`, `setups/TRIALS-HEAD` und alle 68 Ergebnisdateien
vorher = nachher (SHA-256, Bericht LAB-3). Chart-, Footprint-, TPO-Ansicht, Live, Recorder unverändert; keine Migration.

**Festlegungen dieser Etappe** (wo das Konzept offen war). **Alle nicht ausdrücklich vom Nutzer bestätigt:**

- **Eigene Seite `lab.html` statt `view=lab` in der Chart-App** (§4.2, §7.4 nannten `view=lab`): so bleibt das
  Chart-Bundle byte-gleich (nachgewiesen), die Seite lädt nur ihren eigenen Code (≈ 103 kB, gzip ≈ 38 kB). Die
  Chart-Seite hat **keinen Link** zur Laborseite (wäre eine Änderung am Chart-Bundle); die Laborseite verlinkt den Chart.
- **Kein Feld `lab` in `/symbols`** (§7.4): die Seite fragt `/lab/results` selbst und versteht „alter Server" (404) und
  `status: none`. Das Feld kommt mit der Plan-Ebene (LAB-4), wenn der Chart es braucht.
- **Etikett beim aktuellen N:** wie `lab compare` (§4.1) rechnet die **API** – nicht der Browser – Etikett und Schwelle
  beim heutigen N neu: `verdictOf` des Kerns, das intern dieselben Funktionen `chanceZ` und `labelOf` mit denselben
  Argumenten aufruft wie `lab compare`; daneben steht das gespeicherte Etikett mit seinem N.
- **Welcher Versuch je Setup:** der jüngste laut Kette (wie `lab compare`); ältere Versuche bleiben über die
  Versuchsliste und den Detailbericht erreichbar. Nachbarn „ohne Filter"/„ohne Auslöser": Hash aus `neighbours()` des
  Kerns, Ergebnis unter derselben Kern-Revision (bevorzugt gleiche Daten).
- **Integrität** (Codes in LAB-API.md; geprüft ist die **Stimmigkeit**, nicht die Echtheit – die Seite sagt das): Hash-Kette (`verifyChain`), Kette gegen Kopf (`checkAgainstHead`), Ordnername ↔
  `summary.json` ↔ Setup-Hash des gespeicherten Setups ↔ Ketteneintrag (auch `k`), gespeichertes Etikett ↔
  Etikettenregeln bei `atN`, Anzahlen und Mittelwerte von events/days ↔ summary. Ein verletzter Ordner wird **gezeigt,
  aber rot markiert** („Zahlen nicht verlässlich") – nicht versteckt, damit eine Abweichung sichtbar bleibt; er liefert
  nie Daten des gesperrten Zeitraums.
- **Gesperrter Zeitraum** (nach Review LAB-3, H1/H2/M1/M2): jedes Ereignis und jeder Tag wird nach Feld **und** Datum
  zugeordnet (Grenzen aus `periods.ts`); was nicht passt – auch alles ab 2026-12-01 –, wird entfernt und als Fehler
  gemeldet. Der gesperrte Teil erscheint nur, wenn die Kette fehlerfrei ist, der committete Kopf vorhanden und auf Stand
  der Kette ist, der Ordner einen Ketteneintrag hat und der jüngste Versuch des Setups ist, die Öffnung laut Kette diesem
  Setup gilt und `summary.trial.unlockNo` sie nennt, der Ordner `_geoeffnet` heißt, `summary.locked` vorhanden ist und der
  Ordner keinen Integritätsfehler hat (auch der gesperrte Teil wird gegen `summary.locked` abgeglichen). Sonst werden
  `locked`, `verdict.locked`, gesperrte Ereignisse/Tage und `report.txt` entfernt. **Festlegung des Koordinators (Review
  M2), nicht ausdrücklich vom Nutzer bestätigt:** die Seite ist hier strenger als die CLI – eine Öffnung zählt für die
  Seite erst, wenn sie im committeten Kopf steht (bei `head_behind`/`head_missing` kein gesperrter Teil).
- **report.txt** nur, wenn der gesperrte Teil gezeigt wird oder der Ordner keinen haben kann (kein `_geoeffnet`, kein
  `summary.locked`, keine gesperrten/falsch datierten Zeilen); **summary.json** nur mit bekannten Feldern; Dateien, die
  symbolische Verweise sind, werden nie gelesen; Fehlertexte nennen keine Pfade.
- **Darstellung ohne zweite Statistik:** Die Seite zeigt nur Werte aus den Dateien. Abgeleitet werden allein die
  laufende Summe der Tagesreihe (Kurve; ihr Endwert wird gegen `summary.sumNet` geprüft und eine Abweichung angezeigt),
  das Auszählen der R-Werte in Klassen von 0,25 R (Verteilung), Anteile der Ausgänge und die Summe der Kostenteile je
  Ereignis.
- **Chart-Sprung:** Link `./?sym=…&tf=1m&at=<Einstieg>` (bestehender `at`-Parameter, zentriert die Zeit) für Ereignisse,
  deren Zeit im Datenbereich des Charts laut `/symbols` liegt (in Produktion ab 2026-06-10). **Ohne** eingezeichnete
  Zone/Einstieg/Invalidierung/Ziel – das wäre eine Änderung am Chart (§4.2 „zeichnet … ein" bleibt offen, s. u.).
- **Placebo-Fächer** (§4.2): nicht darstellbar, die Dateien enthalten keine Placebo-Pfade; die Seite sagt das.
- **Protokoll-Spalte:** „– (ab LAB-4)".

**Gemessen** (Mac, echte Ergebnisse, API aus dem Worktree, 2026-12-03):

| Endpunkt | Antwort roh / gzip | Zeit kalt (erster Aufruf, inkl. Laden des Kerns) / warm |
|---|---|---|
| `/lab/results` (Übersicht, 6 Setups, 17 Versuche, prüft alle 17 Ordner) | 25,8 kB / 4,5 kB | 52–58 ms / ≈ 4 ms |
| `/lab/results/<va-edge-touch>` (445 Ereignisse, 548 Tage) | 510 kB / 100 kB | ≈ 12 ms / ≈ 4 ms (gzip ≈ 8 ms) |
| `/lab/results/<pd-extreme-delta-reversal>` (438) | 496 kB / 102 kB | – / ≈ 3 ms |
| `/lab/results/<confluence-funding-extreme>` (22) | 120 kB / 17 kB | ≈ 14 ms / ≈ 2 ms |

Nach dem Antwort-Cache (Review M5; `app.inject`, ohne Netz, Median aus 50 Wiederholungen nach dem ersten Aufruf):
Übersicht 1,97 → 0,41 ms, Detail `va-edge-touch` roh 2,38 → 0,51 ms, mit gzip 7,35 → 1,07 ms (der Treffer kostet nur
den `lstat`-Stand von ≈ 100 Dateien). Erster Aufruf unverändert (≈ 35 ms Übersicht inkl. Laden des Kerns).

Web-Build: Chart-Bundle vorher = nachher byte-gleich (`index-BvhvnI5V.js` 746 215 B, `index-D9f5qwfZ.css`,
`worker-D01_iPVw.js`, `index.html` – SHA-256 gleich); neu `lab.html` 1,1 kB, `lab-*.js` 102,6 kB (gzip 37,7 kB),
`lab-*.css` 5,8 kB.

**Probelauf im Browser** (Wegwerf-DB mit BTC 2026-08-12/13 per Importer, API und Vite des Worktrees auf eigenen Ports;
alles danach beendet): Übersicht – alle 72 Zahlen/Texte der sechs Zeilen gegen `summary.json` und `report.txt`
abgeglichen, 0 Abweichungen; Detailberichte `va-edge-touch` und `confluence-funding-extreme` Zeile für Zeile gegen
`report.txt` (Fallzahl, R vor/nach mit Bereich, Median, Summe, Ausgänge, Trefferquote, Slippage-Gegenprobe, Placebo mit
Auslassungen, Trichter, Nachbarn, Aufteilung, Messungen, Sitzungen) – gleich. Chart-Sprung `va-edge-touch` 2026-08-12
09:30 UTC: Chart öffnet BTCUSDT 1m zentriert auf 09:30 UTC am Preis des Einstiegs. Konsole der Laborseite fehlerfrei.

**Korrekturen nach dem Review LAB-3** (`51-lab3-review.md`, nicht im Repo): H1 Zeitraum nach Datum, H2 Öffnung je
Versuch, M1 Abgleich des gesperrten Teils, M2 Öffnung erst mit committetem Kopf, M3 keine Symlinks auf Dateiebene, M4
keine Pfade in Fehlertexten, M5 Antwort-Cache, M6 Seite sagt „stimmig, nicht echt", N1 Allowlist für summary.json,
N2 Regel für report.txt, N3 unlesbarer Ordner kein 500, N4 leeres `OF_RESEARCH_DIR`, N5 Kontextwerte mit Einheit
(Funding F3 in %), N6 `lab.html` in der nginx-Vorlage wie `index.html` immer revalidieren (nur Vorlage im Repo), N8
Formulierung. Je Punkt H1, H2, M1, M3, M4 Tests, die ohne die Korrektur rot sind (14 neue API-Fälle, alle 14 ohne
Korrektur rot geprüft).

**Nachreview LAB-3:** Datei-Cache und Antwort-Cache nutzen denselben Stempel (Gerät, Inode, Größe, mtime, ctime, Rechte)
– vorher verglich der Datei-Cache nur Größe und mtime, eine gleich große Änderung mit zurückgesetzter mtime blieb dort
unbemerkt; Minuten der Ereignisse 0 … 1439 und Datum streng `JJJJ-MM-TT` geprüft (sonst Fehler, entfernt); Allowlist
auch innerhalb der Zeitraum-Auswertungen. Tests je Punkt, ohne die Korrektur rot (7 von 8 Fällen; ein Datumsfall war
schon vorher abgefangen).

**Bekannte Grenzen:** N7 – die Öffnungsregeln (Budget 10, eine je Familie) prüft die API nicht nach; eine gültig
verkettete elfte Öffnung würde angezeigt (die CLI verweigert sie). N9 – die API liest `setups/TRIALS-HEAD` des Checkouts,
aus dem sie läuft: nach dem Merge muss der Hauptcheckout auf `main` gezogen werden, sonst meldet die Seite `head_behind`
(und zeigt keinen gesperrten Teil).

**Nutzerentscheidungen vom 2026-12-03** (bestätigt): (a) Laborergebnisse dürfen vorerst auf den Server, **ohne
Passwortschutz** (volle Seite, nicht nur das Kurzergebnis); (b) Menüeintrag „Labor" im Chart gewünscht (umgesetzt in
LAB-3b, §16); (c) Ordner mit Integritätsfehler **rot anzeigen statt ausblenden** – bestätigt; (d) gesperrte Daten erst bei
aktuellem Kettenkopf (M2) – bestätigt. Noch nicht beauftragt, als **eigene spätere Etappe vorgemerkt:** Zone und Linien
(Einstieg, Invalidierung, Ziel, Ausgang) beim Sprung in den Chart.

**Offen** (mit Etappe):

- Nutzerbestätigung der übrigen Festlegungen oben (eigene Seite statt `view=lab`, kein `/symbols`-Feld, jüngster Versuch
  je Setup, Darstellungshilfen).
- **Linien im Chart beim Sprung** (§4.2) – eigene Etappe (vorgemerkt, s. o.), z. B. Parameter `ev=<hash>:<id>`, Ebene
  liest das Ereignis von `/lab/results`; oder mit LAB-4 (Plan-Ebene zeichnet ohnehin Zonen und Linien).
- **H7:** Placebo-Überlappung je Placebo-Ereignis – die Ergebnisdateien enthalten keine Placebo-Ereignisse. Vorschlag:
  `placebo.jsonl` (oder je Tag Zahl und Überlappung) beim Schreiben; ändert den Ergebnisordner, also mit der nächsten
  Kern-Revision.
- **Placebo-Fächer:** dafür je Tag die Placebo-Summen in `days.jsonl` (heute nur `placeboMeanNet`, `placeboN`) oder
  Quantile über Placebo-Pfade – ebenfalls neue Felder, nächste Kern-Revision.
- **Prüfsummen der Ergebnisdateien in der Kette:** heute fällt eine Manipulation, die Anzahlen, Mittelwerte und Etikett
  stimmig hält (einzelner Preis in `events.jsonl`, ein Bootstrap-Bereich), nicht auf. Vorschlag: SHA-256 von
  `summary.json` (ohne Zählerstand), `events.jsonl`, `days.jsonl` in die Zählerzeile bzw. eine eigene `result`-Zeile –
  Änderung am Zählerformat, eigene Entscheidung.
- **H6:** TPO-Gleichheit Labor (Kline) ↔ Chart (`bar_1m`) – braucht DB-Daten; mit der Minutenansicht prüfbar.

## 16. Stand LAB-3b (2026-12-03, Branch `feat/lab-3b`: Menüeintrag, Ergebnis-Paket, Server-Einbindung – nicht ausgerollt)

**Gebaut** (`npm test`, typecheck, lint, build, `npm run test:db:throwaway` grün):

| Teil | Wo | Inhalt |
|---|---|---|
| Menüeintrag | `apps/web/src/lib/panel/PanelToolbar.svelte` | „Labor – Setup-Ergebnisse" im Menü „⋯" (statischer Link auf `./lab.html`); Rückweg: „zum Chart" auf der Laborseite |
| Ergebnis-Paket | `apps/api/src/lab/pack.ts`, `apps/api/src/cli/lab-pack.ts`, `npm run lab:pack` | `lab-pack-<id>/` mit `trials.jsonl`, `TRIALS-HEAD`, je Versuch laut Kette der Ergebnisordner, `MANIFEST.json`, `SHA256SUMS`; verweigert bei Fehlern/Warnungen der API-Prüfung, Waisen, nicht aktuellem Kopf, gesperrten Daten ohne Öffnung, absoluten Pfaden, Ausgabe im Forschungsverzeichnis; prüft das fertige Paket erneut mit der API-Prüfung |
| Server | `deploy/compose.prod.yml`, `deploy/install-server.sh`, `deploy/lab.sh` | read-only-Mount `/var/lib/orderflow-binance/lab:/lab:ro`, `OF_LAB_DIR=/lab/current`; `lab.sh push/status/rollback/off` mit relativem Symlink `current` (Docker-Mount: ein absolutes Ziel zeigte im Container ins Leere), Prüfsummen auf dem Server, Prüfung über die laufende API, automatischer Rückweg |
| Ältere Ergebnisformen | `packages/core/src/lab-api.ts`, `apps/web/src/lab/*` | Felder, die `lab-2a.x` noch nicht schrieb, sind optional; die Seite zeigt „unter diesem Kern noch nicht erfasst"; Fehlergrenze mit lesbarer Meldung |

**Festlegungen dieser Etappe** (nicht ausdrücklich vom Nutzer bestätigt):

- **Menüeintrag immer sichtbar**, statischer Link ohne Abfrage: kein zusätzlicher Request im Ladepfad des Charts; Web
  und API kommen im selben Release, und die Laborseite meldet selbst „keine Ergebnisse" bzw. „älterer API-Stand".
  Kosten: Chart-Bundle +191 B (gzip +91 B), CSS +264 B.
- **Alle Ergebnisordner laut Kette ins Paket** (nicht nur die jüngsten Versuche): die Seite zeigt alle Versuche und die
  Vorgänger je Setup; ohne sie meldete sie „Ordner fehlt". ≈ 5 MB (gzip ≈ 1 MB).
- **Paket-Werkzeug in `apps/api`** (nicht im `lab`-CLI von `apps/research`): es benutzt dieselbe Prüfung wie die Seite,
  und `apps/research` blieb unangetastet.
- **Strenge beim Packen:** auch Warnungen (z. B. Kopf nicht committet) verweigern das Paket.

**Probelauf ohne Server:** Paket aus den echten Ergebnissen (17 Ordner, 70 Dateien, 5,0 MB, `lockedContent: none`,
SHA256SUMS mit `sha256sum -c` geprüft); in ein Wegwerf-Verzeichnis nach dem Layout des Servers „ausgerollt" (die Schritte
von `lab.sh push` von Hand – `deploy/*.sh` wird nach Projektregel nicht ausgeführt); API aus einem lokal gebauten Image
(`deploy/api.Dockerfile`, Export des Commits) mit den Einstellungen des Produktions-`api`-Dienstes (read_only, cap_drop,
UID 10001, Mount `:ro`, eigener Projektname/Port, ohne DB): startet ohne Paket mit `status: none`, mit Paket `ok`, N = 17,
keine Befunde; Schreibversuch im Mount scheitert („Read-only file system"); Umschalten auf ein zweites Paket, zurück und
`off` ohne Neustart. Übersicht im Browser zeichengleich mit dem geprüften Stand (72/72); alle 23 verlinkbaren Adressen
(17 Ordner + Kurzadressen) geöffnet, Ereigniszahlen = Dateien, keine Fehlermeldung. Danach alles entfernt.

**Nach dem Review LAB-3b:** Die Server-Seite liegt in `deploy/bin/lab-ctl.sh` (von `install-server.sh` installiert).
- Jede Datei muss genau einen Prüfsummeneintrag haben, ohne `..`, Pfade oder Verweise.
- Das noch inaktive Paket wird **vor dem Umschalten** im API-Container geprüft (`apps/api/src/cli/lab-check.ts`), danach
  ein zweites Mal über die laufende API.
- Abgewiesene Pakete werden sofort gelöscht.
- Ein Verlauf der erfolgreich aktiven Pakete steuert `rollback` (nach `off` das vor `off` aktive) und das Aufräumen. Ein
  fehlgeschlagener `rollback` stellt zurück.
- Ein abgebrochener `push` wird fortgesetzt.
- `lab:pack` erkennt zusätzlich typische absolute Pfade, Laufwerksbuchstaben, `user@host` sowie Benutzer- und
  Rechnernamen dieses Rechners; an den echten Daten gibt es keinen Fehlalarm.

Die Szenarien des Reviews liefen mit `lab-ctl.sh` in einem Wegwerf-Container aus dem API-Image (dazu ein Stellvertreter
für `docker exec`): gutes Paket, fehlerhaftes Paket, Zusatzdatei, falsches N, zweites gutes Paket, `rollback`, `off` mit
anschließendem `rollback`, abgebrochener `push`, `..`-Eintrag, ausgefallene API. Die Mac-Seite `deploy/lab.sh` ist nur
mit `bash -n` geprüft, nicht als Ganzes.

Zusatzbefund (behoben): Die beiden alten `va-edge-touch`-Versuche (`lab-2a.1`, `lab-2a.2`) ließen die Detailseite leer
(`measure.context` fehlt) und legten die Seite lahm. Jetzt optional typisiert, „noch nicht erfasst", Test mit den echten
Feldmengen aller vier Revisionen; eine Fehlergrenze hält die Seite bedienbar (geprüft mit einer absichtlich kaputten
Antwort).

## 17. Beschreibende Auswertung außerhalb des Labors: VA-Ausbruch (2026-12-09, Branch `feat/va-breakout-stats`)

Nutzerfrage: Bleibt der Kurs nach einem Ausbruch aus der Vortags-VA (Volumen bzw. TPO) mit erhöhtem Volumen (≥ 1,5 ×
Median der 20 Kerzen davor) eher draußen als ohne? Zusatz: Delta der Ausbruchskerze. 1 min und 5 min, BTC/ETH.
Werkzeug `apps/research/src/va-breakout.ts` (Rechenkern, Konstanten `VB`) und `va-breakout-run.ts` (Laden, Bericht).

- **Kein Labor-Versuch:** keine Zeile in `trials.jsonl`, `N` unverändert (§3.3 zählt nur `lab run`). Dieser Eintrag ist
  das Protokoll: **ein** Lauf mit den vorher committeten Konstanten; Definitionen danach nicht geändert.
- **Sperre:** nur Entwicklung 2025-03-02 … 2026-08-31; gelesen über `loadLabData` ohne Öffnung (Tage ab 2026-09-01 nie),
  zusätzlich verweigert `assertDevRange` ein späteres Ende; das 60-min-Fenster läuft nie in gesperrte Tage. Keine Öffnung
  verbraucht.
- **Einordnung:** erkundend, nicht bestätigt. Die Entwicklung ist für Reaktionen an VAH/VAL schon benutzt (`va-edge-*`,
  §13); ein auffälliges Ergebnis hier wäre ein Kandidat für eine spätere, vorab festgelegte Prüfung, kein Befund.
- **Lauf:** einmal am 2026-12-09 mit Konstanten-Commit `ccb0a5f` (37 665 ausgewertete Ausbrüche, davon 5 103 erste je
  Tag/Kante über 4 Varianten; Laufzeit 9 s). Nach Review 1 nur Bericht und Ausgabe erweitert (Lesehilfe, Zeitstempel/VA/ATR
  je Ereignis); ein Kontrolllauf ergab identische Kennzahlen.
- **Ablage:** `<Hauptrepo>/data/research/studies/va-breakout-2026-12-09/` (`va-breakout.md`, `va-breakout.json`,
  `va-breakout-events.json`; git-ignoriert wie die ganze Forschungsbasis). Bewusst nicht unter `results/`: dort erwartet
  die Labor-Übersicht nur Setup-Hash-Ordner.
- **Ergebnis (BTC+ETH, erster Ausbruch je Tag und Kante):**
  - „Bleibt draußen" (kein Schluss zurück in der VA binnen 60 min) ist selten: 1 min 15 %, 5 min 26–30 %. Nach 60 min
    schließen nur 49–54 % noch draußen. Erhöht − nicht erhöht roh: +3,3 bis +8,6 pp.
  - Volumen-Quotient und Kerzengröße hängen eng zusammen (Korrelation log/log ≈ 0,83). Große, volumenstarke
    Ausbruchskerzen mit weitem Schluss bleiben häufiger draußen, kehren aber meist binnen 60 min zurück. Ob Volumen über
    die Kerzengröße hinaus etwas sagt, ist nur für kleine/mittlere Kerzen prüfbar; dort ist kein Unterschied zu sehen
    (Bereiche ≈ ± 5–8 pp, kleine Effekte nicht ausgeschlossen).
  - „Erhöht" (≥ 1,5) trennt kaum (73–78 % aller ersten Ausbrüche). Bei 1 min ist die Stufe 1,5–2,5 nicht besser; der
    Rohvorteil liegt in der Stufe ≥ 2,5. Bei 1 min steckt er fast ganz in der zweiten Hälfte, bei 5 min in beiden.
  - Grenzen: „bleibt draußen" prüft bei 1 min 60 Schlüsse, bei 5 min 12 – Grundraten zwischen Zeitrahmen nicht
    vergleichbar. Delta misst nur das Vorzeichen der Ausbruchskerze; die Reaktion der Gegenseite danach ist nicht
    beantwortet.

## 18. Beschreibende Auswertung außerhalb des Labors: VA-Ausbruch – Folgeverlauf (2026-12-09, Branch `feat/va-followup`)

Nutzerfrage: Was passiert nach einem Ausbruch aus der Vortags-VA – läuft er weiter, oder kommt er zurück, und dann:
zweiter Ausbruch auf derselben Seite, Lauf zur Gegenkante oder Balance? Werkzeug `apps/research/src/va-followup.ts`
(Rechenkern, Konstanten `VF`) und `va-followup-run.ts` (Laden, Bericht); nutzt `va-breakout` (Kerzen, Erkennung, Kennzahlen,
Bootstrap, `VB`) unverändert mit.

- **Festlegungen (vor dem Lauf committet):** E1 = erster Ausbruch je Tag und Kante wie §17. Stufe 1: Rückkehr = erster
  Schluss wieder auf der VA-Seite der Ausbruchskante, sonst „läuft weg". Stufe 2 ab Schluss der Rückkehr: zweiter Ausbruch
  (Schluss jenseits der Ausbruchskante) gegen Gegenkante (Berührung; Variante Schluss jenseits) gegen weder noch.
  Zwischenmarken Eindringtiefe 25/50/75 % der VA-Breite und Vortags-POC mit Berührungsrennen Ausbruchs- gegen Gegenkante
  und p₀ = Abstand zur Gegenkante ÷ VA-Breite am Startkurs (Ruin-Formel). Stufe 3: Kennzahlen des zweiten Ausbruchs wie
  §17, Rückkehr erneut, dritter Ausbruch gezählt. Stufe 2b: nach Berührung der Gegenkante Schluss jenseits gegen VA-Mitte.
  Fenster 24 h ab Stufenbeginn (VA des E1-Tages) und Variante bis Ende des UTC-Tages. Aufteilungen: Volumen-Quotient E1
  ≥ 2,5 (Schwelle aus dem Lauf §17, also nicht unabhängig) und Rückkehr binnen 15 min.
- **Kein Labor-Versuch,** keine Öffnung; Sperre wie §17 (`loadLabData` ohne Öffnung, `assertDevRange`, Fenster in
  gesperrte Tage → Ausfall).
- **Lauf:** einmal am 2026-12-09 mit Konstanten-Commit `96a6958` (je Variante ≈ 1 250–1 300 erste Ausbrüche, Laufzeit
  13 s); `va-breakout` danach nachweislich unverändert (JSON, Ereignisse und Bericht gleich). Ablage
  `<Hauptrepo>/data/research/studies/va-followup-2026-12-09/` (git-ignoriert).
- **Ergebnis (BTC+ETH, 24 h):** Fast jeder Ausbruch kommt zurück (5 min 91–92 %, 1 min 95–96 %), meist schnell und flach
  (Median 15 bzw. 3 min, 9–18 % der VA-Breite jenseits). Danach folgt fast immer zuerst ein zweiter Ausbruch auf derselben
  Seite (86–94 %), die Gegenkante zuerst nur in 6–12 %, Balance ≈ 0–1 %. Das ist weitgehend Geometrie: die Rückkehr
  endet knapp innerhalb (VA-Breite median ≈ 23 ATR), das Berührungsrennen ab dort liegt beim Zufallswert p₀ (Überschuss
  −1 bis +0,3 pp). Bedingte Rennen ab 25/50/75 % Eindringtiefe bzw. POC (fast dieselben Fälle, also **ein** Befund): nur
  5 min Volumen-VA zeigt +4 bis +7 pp zugunsten der Ausbruchskante; TPO und 1 min nicht; je Coin × Richtung +8,3 / +2,1 /
  −2,7 / +13,9 pp bei Standardfehlern ≈ 4–7 pp – mit Rauschen vereinbar, Drift erklärt die Asymmetrie nicht.
- **Korrekturen nach Review 1 (gleicher Lauf, Kennzahlen nachweislich identisch, nur Bericht ergänzt):**
  - Der zweite Ausbruch bleibt **nicht** öfter draußen: gleich bedingt 21,3 % gegen 21,9 % (5 min VP), alle gegen alle
    26,3 % gegen 29,6 %. Der frühere Vergleich +4 bis +8 pp war ein Auswahl-Artefakt.
  - Nach Berührung der Gegenkante „Schluss jenseits 78 %" ist Geometrie (Schluss jenseits liegt viel näher als die Mitte);
    das exakte Berührungsrennen Mitte gegen halbe VA-Breite jenseits liegt beim Zufallswert (5 min VP 49,2 % gegen p₀ 51,8 %, n 118).
  - **Fazit:** Ein Ausbruch per einzelnem Kerzenschluss ist fast immer kurz; meist folgt ein weiterer Schluss jenseits
    derselben Kante – so oft, wie es der Zufall bei dieser Lage erwarten lässt (Pendeln um die Kante, kein Signal). Warten
    auf Rückkehr und zweiten Ausbruch bringt nach diesen Daten keinen messbaren Vorteil gegenüber dem ersten Ausbruch;
    für einen Handel Richtung Gegenkante gibt es keinen Beleg.
- **Zweifel an der Definition (notiert, nicht geändert):** „Balance" (24 h weder Kante noch Ausbruch) kommt praktisch
  nicht vor – für die Nutzerfrage wäre „bleibt X Stunden innerhalb" ein sinnvolleres Maß; die Rückkehr per einzelnem
  Schluss knapp innerhalb macht den „zweiten Ausbruch" zum Regelfall.

- **Teil B – strengere Folge-Auswertung `va-followup2` (Konstanten `VF2`, vor dem Lauf committet):** echte Rückkehr ab
  Schluss E1 binnen 24 h in zwei Varianten – T: Berührung der 25-%-Marke; Z: 3 aufeinanderfolgende 5-min- bzw. 15
  1-min-Schlüsse innerhalb. Ab dem tatsächlichen Kurs: Berührungsrennen Ausbruchskante gegen Gegenkante mit p₀,
  erneuter Schluss jenseits (B) mit Kennzahlen wie §17 gegen alle ersten Ausbrüche und gleich bedingt, grobe
  Treffer-Skizze ohne Kosten (L: Einstieg bei B in Ausbruchsrichtung; S: Einstieg an der 25-%-Marke Richtung Gegenkante;
  Ziel/Stopp ± 3 bzw. 6 × 1-min-ATR). Placebo: P1 = VA von vor zwei Tagen, P2 = Band ± eine VA-Breite verschoben (beide
  zusammen), gleiche Rechnung inklusive der bedingten Rennen 25/50/75 %/POC aus Teil A. Ablage
  `<Hauptrepo>/data/research/studies/va-followup2-2026-12-09/`.
- **Lauf Teil B:** einmal am 2026-12-09 mit Konstanten-Commit `14a52d5` (Laufzeit 21 s). Ergebnis (BTC+ETH, 24 h):
  - Echte Rückkehr erreichen 80–83 % (T) bzw. 87–89 % (Z) der ersten Ausbrüche. Das Rennen ab dort liegt beim Zufall:
    Überschuss −0,9 bis +2,3 pp; an Placebo-Bändern gleich groß (echt − P1/P2 zwischen −4,2 und +1,4 pp, fast alle
    Bereiche mit 0).
  - Die bedingten Rennen aus Teil A gegen Placebo: 32 Zellen, gemischte Vorzeichen, einzelne Bereiche ohne 0 (5 min VP
    POC echt − P1 +8,4 pp) – mit Rauschen vereinbar.
  - Der erneute Ausbruch nach echter Rückkehr bleibt nicht öfter draußen als der erste: gegen alle ersten Ausbrüche
    −4,1 bis +2,3 pp, gleich bedingt −2,5 bis +1,1 pp; Weite mit/gegen ähnlich.
  - Treffer-Skizze (ohne Kosten, Zufall 50 %): L 46–52,5 %, S 50–53 %. An Placebo-Bändern läuft der Kurs nach dem
    Durchbruch eher weiter (S dort ≈ 47 %), an der echten VA nicht – die echte Kante bremst also allenfalls leicht,
    ergibt aber keine Trefferquote über 50 %, die Kosten tragen würde.
  - **Antwort auf die Nutzerfrage: kein verwertbarer Vorteil.** Einziges Muster mit durchgehend gleichem Vorzeichen: S ab
    T liegt in allen 8 Zellen über dem Placebo P2 (+2,5 bis +6,5 pp); am Placebo liegt S selbst bei ≈ 47 %, „Zufall 50 %"
    gilt also nur näherungsweise, fairer Bezug ist echt − Placebo. L nach Z bei k = 6 liegt in allen 4 Zellen 3,7–6,1 pp
    unter dem Placebo und unter 50 % (46–48 %; L nach T bei k = 6 ähnlich, uneinheitlich) – Long nach erneutem Ausbruch mit weitem Ziel eher schlechter als Zufall.
    Ein Handelsvorteil folgt daraus nicht: absolute Quote ≤ 53 %, nach Kosten wären grob deutlich über 55 % nötig (grobe
    Einordnung, nicht aus dem Lauf).

---

# Anhang

## A. Anlass und Faktencheck der Werkzeugliste

Anlass war eine von außen erstellte Liste der Website-Werkzeuge mit der Idee einer Checkliste (+1/0/−1 je
Kriterium, Summe = Bias).

| Aussage der Liste | Befund |
|---|---|
| TPO, Volumenprofil, Stats-Grid, Big Trades, Stacked Imbalances, LZ1, Split View vorhanden | stimmt **[Code]**; TPO, Imbalances, „naked" und CVD rechnet aber **nur der Browser** über die geladenen Bars |
| „Open Interest fehlt" | **falsch** **[Code]**: `oi_5m`/`oi_day` (Migration 0020), ab 2025-01-01 **[Doku]** |
| „Funding Rate fehlt" | **stimmt** **[Code]** |
| „keine gespeicherten Tageswerte" | halb richtig: `bar_1d`, `fp_1d_*`, `data_day` existieren; abgeleitete Tagesmerkmale nicht, sind aber berechenbar |
| „Tiefe nur aktueller Stand" | Anzeige ja, Daten nein: `book_1m` je Minute dauerhaft, aber erst seit 2026-11-30 |
| nicht erwähnt | die kurze Trade-Historie (ab 2026-06-10) |

**Vorausschau in der Checkliste:** „VA-Lage heute vs. gestern" (heutige VA erst am Sitzungsende bekannt),
„IB-Ausbruchsrichtung", Poor High/Low, Single Prints und TPO-Zählung des laufenden Tages, „naked" gegen alle
geladenen Bars, nach Augenmaß gewählte LZ1-Parameter. **Redundanz:** steigt der Preis, sind „Open über VA",
„VA höher", „CVD positiv", „Funding hoch", „Long-Liquidationen unten" gleichzeitig erfüllt – elf Punkte in
eine Richtung sind ein bis zwei unabhängige Informationen.

## B. Die tagesbasierten Wertungen und das Beispiel 98–103

Einwand des Nutzers: „Bias LONG, Preis 100 um 00:00 UTC, Tagesspanne 98–103 – war das richtig?" Die
Vorarbeiten boten zwei Wertungen je Tag an:

| | A: Vorzeichen bis Sitzungsende | B: Standard-Trade (±k·ATR ab fester Uhrzeit, Zeit-Ausstieg) |
|---|---|---|
| Regel | richtig, wenn die Rendite bis Sitzungsende in Bias-Richtung jenseits einer Totzone 0,10·ATR liegt | Ziel zuerst +1 R, Stop zuerst −1 R; **keine Schranke berührt → Zeit-Ausstieg zum Marktpreis, Bruchteil von R** |
| Parameter | Totzone | k |
| Pfadabhängig | nein | ja |
| Ergebnis | unbeschränkt, Ausreißer dominieren | auf [−1, +1] R begrenzt |
| Basisrate | ≈ 50 %, driftabhängig | 50 % bei symmetrischen Schranken |

Durchgerechnet (angenommen: ATR 4; Schlusskurs und Reihenfolge fehlen im Beispiel):

| Fall | Schluss | Reihenfolge | A | B, k = 1,0 (96/104) | B, k = 0,5 (98/102) |
|---|---:|---|---|---|---|
| 1 | 102,5 | erst 103, dann 98 | richtig | Zeit-Ausstieg +0,63 R | Ziel zuerst +1 R |
| 2 | 102,5 | erst 98, dann 103 | richtig | Zeit-Ausstieg +0,63 R | Stop zuerst −1 R |
| 3 | 99,0 | erst 103, dann 98 | falsch | Zeit-Ausstieg −0,25 R | Ziel zuerst +1 R |
| 4 | 99,0 | erst 98, dann 103 | falsch | Zeit-Ausstieg −0,25 R | Stop zuerst −1 R |
| 5 | 100,2 | beliebig | flach | Zeit-Ausstieg +0,05 R | ±1 R je nach Reihenfolge |

A ist der Grenzfall von B für k → ∞. Beide werten eine Vorhersage ab fester Uhrzeit, also ein
Einstiegssignal, das der Nutzer nicht meint: Lag seine Long-Zone bei 98,5, entscheidet, was *dort* geschah;
lag sie bei 97, ist der Tag weder Treffer noch Fehler, sondern „nicht erreicht". Im Labor ist die Einheit deshalb das Ereignis an einer Zone; eine Tagesprognose wird nicht gewertet.

## C. Power für Trefferquoten (aus der Methodik-Vorarbeit, **[gerechnet]**)

Nur zur Einordnung von Trefferquoten; die Kennzahl des Labors ist R (§3.8). Test gegen 50 %, zweiseitig 5 %.

| n | 95-%-Intervall ± | wahre Quote für 80 % Power | bei 10 Tests (Bonferroni) |
|---:|---:|---:|---:|
| 150 | 8,0 Pp | 61,3 % | 64,7 % |
| 350 | 5,2 Pp | 57,5 % | 59,7 % |
| 700 | 3,7 Pp | 55,3 % | 56,9 % |
| 1400 | 2,6 Pp | 53,7 % | 54,9 % |

Bei wahrer Quote 53 % und n = 350 schlägt der Test nur in 20 % der Fälle an, bei 55 % in 46 %. Benötigtes n
für 80 % Power: 55 % → 783, 53 % → 2 178. Für die Tagesprognose im reinen Vorwärts-Protokoll (50 % neutrale
Tage, zwei Coins mit Faktor 1,05–1,25) wären 783 Fälle **3,4–4,1 Jahre**.

## D. Was sich gegenüber den Fassungen 1–3 geändert hat

| Thema | Fassungen 1–3 | Fassung 4 |
|---|---|---|
| Gegenstand | ein Tagesplan mit einer Regel; das Nutzerbeispiel als geprüfte Hypothese | Setup-Labor: beliebige Setups aus Bausteinen; das Beispiel ist eines von sechs mitgelieferten |
| Charakter | Vorab-Registrierung, drei Hypothesen mit Holm, Nachweis steuert den Status | explorativ mit festen Leitplanken (§3); der strenge Weg ist optional (Anhang H) |
| Invalidierung | zwei geschlossene 30-min-Kerzen jenseits des Bands, dazu Notstop 0,5 × ATR | Preisstelle (Standard: ferne Zonenkante + 0,25 × ATR); die Kerzenregel ist ein wählbarer Zusatz |
| 1 R | 0,5 × ATR | Abstand Einstieg – Invalidierung (bei Standard 0,35 × ATR für eine Zone aus einem Level) |
| Funding | Entscheidung zwischen drei Lesarten | angezeigt; im Labor als Filter in beiden Lesarten |
| Gesperrter Zeitraum | ab 2026-06-20, einmalig für die eine Regel | 2026-09-01 … 2026-11-30 (E4), zehn Öffnungen, je Setup-Familie eine |
| Protokoll | für den einen Plan | für Setups, die der Nutzer „beobachten" markiert |

Aus den Vorarbeiten weiterhin gültig: BTC/ETH-Korrelation wurde dort mit 0,8–0,9 (Tagesrenditen) und 0,6
(Ergebnis-Indikatoren) angegeben – verschiedene Größen; geplant wird mit „fast eine Stichprobe", gemessen
in LAB-2a. Die Tageswertungen der Vorarbeiten (Anhang B) sind nicht mehr Teil der Auswertung.

## E. Nicht im Katalog v1

| Kriterium | Status | Grund |
|---|---|---|
| 80-%-Regel als Regel | keine Regel; ihr Kern („Akzeptanz") ist der Zusatz-Ausstieg `acceptance` (§2.6) | einzige Auswertung mit Basisrate zeigt keinen Vorteil; selten; Definition schwankt |
| Opening Types | verworfen | qualitativ, viele Schwellen |
| IB-Ausbruch, Erststunden-Rendite | spätere Version (Update nach der IB) | erst nach 01:00 UTC bekannt; Erststunden-Rendite ist das einzige für Bitcoin **belegte** Richtungsmerkmal (Shen et al.; Wen et al. finden auch Reversal) |
| Poor High/Low, Single Prints, Excess | Anzeige unschädlich; kein Baustein | hängt an der Zeilengröße; ohne Zeithorizont nicht falsifizierbar |
| TPO-Zählung über/unter POC | verworfen | widersprüchliche Deutung, kein Test |
| Stacked Imbalances | Baustein in LAB-5 | ≥ 4 freie Parameter, hängt an der Kachel-Zeilengröße |
| Big Trades | Baustein in LAB-5 | Schwelle frei; unterhalb `big_floor_n` nicht rekonstruierbar |
| Long/Short-Ratios | nicht verwendet | nur Anekdoten; Zeitbezug der Spalten ungeprüft; live erst am Folgetag |
| BTC/ETH-Gleichlauf, Wochentag | verworfen | dasselbe Signal doppelt; Befunde nicht beständig |
| Gemeldete Liquidationen, Buch-Imbalance | nur Vorwärtsaufzeichnung | Daten erst seit 2026-11-30 |

## F. Nicht verifiziert

- **Datenumfang** in der DB: geprüft 2026-12-02 (§10); welche 2 Tage `final_bad` sind, steht nicht im Bericht.
- **Ereigniszahlen je Setup**, Einstiegs- und Auslöserquoten, `σ_R`, ATR in Prozent, Anteil mehrdeutiger
  Minuten, Korrelation der Coins: ungemessen (LAB-2a/2b). §2.5, §3.6 und §3.8 rechnen mit Annahmen.
- **Puffer 0,25 × ATR, Mindestfallzahl 30/20 (gesperrt: 10), Budget von zehn Öffnungen, Schwellen der
  Kontextfilter (0,5; 1,5), Mindest-Blocklänge 10:** gesetzte Werte ohne Messung.
- **Zufallsschwelle `Φ⁻¹(1 − 0,05/N)`:** gilt für unabhängige Versuche; die Varianten eines Nutzers sind
  korreliert, die Schwelle ist dann eher zu streng.
- **„Verträglich" im gesperrten Zeitraum ohne Vorteil in 25–50 % der Fälle:** Größenordnung aus dem
  Review, nicht simuliert.
- **Plattenstand (`book_1m` bis etwa April 2027):** Projektnotiz, nicht im Repo.
- **Wirkung der Tail-Fills:** Tail-Verlust je Tag für alle Tage gemessen, Wirkung auf VAH/VAL an 17 Dump-Tagen (§11); Laufzeit `research prepare` ≈ 10–12 min je Coin.
- **Binance-Angaben:** in LAB-0 geprüft (§10); die Gebührentabelle selbst nur über die FAQ.
- **Gleichheit Rohdatei-Sicht gegen DB-Sicht:** geprüft an 21 Symbol-Tagen, Wegwerf-DB (a) und Produktions-DB (b,
  2026-12-03) – beide gleich, aber nicht unabhängig (dieselbe Importer-Pipeline aus denselben Vision-Dateien, §12, H6).
- **Lokale Umgebung:** Ob der lokale Entwicklungs-Chart die Tage ab 2026-06-10 mit Trades enthält (für
  den Chart-Sprung auf dem Mac), ist nicht geprüft; sonst führt der Sprung auf den Produktions-Chart.
- **Aufbewahrung von `book_1m`:** offene Projektentscheidung; das Konzept hängt nach E9 nicht daran.
- **Literatur:** siehe Kennzeichnung in Anhang G.
- **Aufwandsschätzungen** in §8 sind grob.
- Im Code bestätigt: `oi_5m`/`oi_day` (Migration 0020), `kline_1m.taker_buy`, `bar_1m.d_from_*` je Minute,
  kein Funding im Repo, `value-area.ts` in core, `computeTpo`/`firstTouch`/`zonesOf`/`imbalanceFlags` in
  `apps/web`, `buildReconcileInput` in `packages/core/src/classifier/input.ts`, `importer download`, `/symbols`-Felder
  `liquidations`/`liqZones`, keine `no-restricted-imports`-Regel.

## G. Quellen

Aus den Vorarbeiten übernommen. **(ungeprüft)** = dort aus dem Gedächtnis zitiert. Die Quellenliste der
Methodik-Vorarbeit wurde laut ihrem eigenen Hinweis nicht online nachgeprüft.

**In der Vorarbeit über die genannte Adresse eingesehen**

- Shen, Urquhart, Wang (2022): Bitcoin intraday time-series momentum. Financial Review 57(2). https://centaur.reading.ac.uk/100181
- Gao, Han, Li, Zhou (2018): Market intraday momentum, JFE – über Alpha Architect (2014): https://alphaarchitect.com/2014/08/attention-prop-traders-the-first-half-hour-of-trading-predicts-the-last-half-hour/
- Wen, Bouri, Xu, Zhao (2022): Intraday return predictability in the cryptocurrency markets. NAJEF 62. https://ideas.repec.org/a/eee/ecofin/v62y2022ics1062940822000833.html
- Liu, Tsyvinski: Risks and Returns of Cryptocurrency. NBER WP 24877. https://nber.org/papers/w24877
- Cont, Kukanov, Stoikov (2014): The Price Impact of Order Book Events. https://arxiv.org/abs/1011.6402
- Koutmos, Wei (2023): Order-Imbalance und Bitcoin-Crashs. https://link.springer.com/article/10.1007/s11156-023-01148-1
- He, Manela, Ross, von Wachter: Fundamentals of Perpetual Futures. https://arxiv.org/pdf/2212.06888
- Hong, Yogo (2012): What does futures market interest tell us …, JFE 105(3). https://www.nber.org/papers/W16712
- Giagkiozis, Said (2023): Reconciling Open Interest with Traded Volume in Perpetual Swaps. https://arxiv.org/pdf/2310.14973
- Aleti, Mizrach (2021): Periodicity in Cryptocurrency Volatility and Liquidity. https://arxiv.org/pdf/2109.12142
- Garcia Seuma (2026): Preprint zu Liquidationskaskaden, arXiv 2607.27070. https://arxiv.org/abs/2607.27070
- Explainable Patterns in Cryptocurrency Microstructure (2026), Preprint. https://arxiv.org/html/2602.00776
- Harvey, Liu, Zhu (2016): … and the Cross-Section of Expected Returns. https://nber.org/papers/w20592
- Bailey, López de Prado (2014): The Deflated Sharpe Ratio. https://papers.ssrn.com/abstract=2460551
- Bailey, Borwein, López de Prado, Zhu: The Probability of Backtest Overfitting. https://papers.ssrn.com/abstract=2326253

**Praktiker / Anbieter (nicht begutachtet)**

- Tradeify: Market Profile (80-%-Regel, IB, POC-Revisit auf ES/NQ). https://tradeify.co/education/market-profile
- NexusFi: 80 Percent Rule. https://nexusfi.com/a/concepts/80-percent-rule
- Arbeitspapier „Order Flow Imbalance BTC" (Negativbefund, 3 Tage). https://vankyle00.github.io/trading-models/docs/models/03-order-flow-imbalance-btc.html
- The Block (2024): K33 zu negativem Funding (sieben Episoden). https://www.theblock.co/post/315831/perp-signal-bitcoin-bottom-bullish-year-end-k33

**Ungeprüft (aus dem Gedächtnis der Vorarbeiten)**

- López de Prado (2018): Advances in Financial Machine Learning, Kap. 3, 7. (ungeprüft)
- White (2000): Reality Check; Hansen (2005): SPA-Test; Romano, Wolf (2005). (ungeprüft)
- Politis, Romano (1994): The Stationary Bootstrap. (ungeprüft)
- Holm (1979); Benjamini, Hochberg (1995); Pesaran, Timmermann (1992); Brown, Cai, DasGupta (2001). (ungeprüft)
- Moskowitz, Ooi, Pedersen (2012); Dawes (1979); DeMiguel, Garlappi, Uppal (2009). (ungeprüft)
- Dalton: Mind over Markets; Markets in Profile. Steidlmayer/CBOT. (ungeprüft)
- Binance: Gebührenübersicht USDⓈ-M Futures, https://www.binance.com/en/fee/futureFee – Tabelle per Skript nicht lesbar; Sätze über die FAQ https://www.binance.com/en/support/faq/360033544231 geprüft (§10).

Vorarbeiten und Review zu diesem Konzept (nicht im Repo): Code-/Dateninventar, Merkmalsbewertung,
Backtest-Methodik, unabhängiges Review der Fassung 1; alle Stand 2026-12-02.

## H. Optional: der strenge Bestätigungsweg für ein einzelnes Setup

Für ein Setup, das der Nutzer ernsthaft prüfen will. Kein Teil der Etappen LAB-0 bis LAB-5.

1. **Vorab-Registrierung:** Setup-Hash, Frage, Statistik und Kriterium in einer datierten Datei im Repo,
   bevor die Prüfung läuft. Eine Frage je Setup: „besser als dasselbe Setup an Placebo-Zonen und nach
   Kosten positiv".
2. **Statistik:** Mittel der Tagesdifferenzen `D_t` (§3.2); einseitiger p-Wert aus dem stationären
   Block-Bootstrap über Tage (10 000 Ziehungen), Blocklänge nach derselben Regel wie in §3.1. Bei mehreren
   Setups zugleich: Holm.
3. **Entwicklung, dann gesperrter Zeitraum:** Kriterium auf der Entwicklung; danach einmaliges Öffnen – es
   verbraucht eine der zehn Öffnungen (§3.5). Der
   gesperrte Zeitraum kann wegen seiner Kürze nur einen Zusammenbruch zeigen.
4. **Vorwärts-Protokoll mit Stichtagen:** Auswertung nur an vorab festgelegten Stichtagen (z. B. nach 180
   und 365 Ereignistagen, Niveau je 2,5 %). Erst ein bestandener Stichtag erlaubt das Etikett „im
   Protokoll bestätigt".
5. **Korrektur für das Probieren:** White's Reality Check bzw. Deflated Sharpe Ratio über die Tagesreihen
   aller je gerechneten Varianten (`days.jsonl` je Lauf wird dafür aufbewahrt).

Rechenbeispiel zur Reichweite **[gerechnet]**: Auf ≈ 548 Entwicklungstagen mit Ereignissen an 30/50/80 %
der Tage (n ≈ 165/275/440) ist ein Vorteil ab ≈ 0,22/0,17/0,13 R nachweisbar (80 % Power, `σ_R = 1`).
