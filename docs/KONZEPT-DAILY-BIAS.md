# orderflow-binance – Konzept „Daily Bias" als Tagesplan

Stand: 2026-12-02 · Fassung 3 (Entwurf nach Review und Nachreview) · Status: **Vorschlag, nicht entschieden** – die
Entscheidungen E1–E13 (§1) trifft der Nutzer; vorher entsteht kein Code. Ergänzt [`KONZEPT.md`](KONZEPT.md).

Kennzeichnung: **[Code]** im Quelltext nachgesehen (`main`, `bcccb54`) · **[Doku]** nur aus
`KONZEPT.md`/`RUNBOOK.md`, **in der Datenbank nicht nachgeprüft** · **[gerechnet]** nachgerechnet ·
**[Annahme]** nicht belegt · **[zu messen]** unbekannt, wird in der genannten Etappe bestimmt.
Analysewerkzeug, **keine Anlageberatung, kein Signaldienst.**

---

## 0. Kurzfassung für den Nutzer

**Was entsteht.** Je Tag und Coin ein Plan, der um 00:00 UTC feststeht: (a) **Kontext** – bevorzugte Seite
mit Begründung, (b) wenige **Zonen** aus der Vortagesstruktur, (c) je Zone ein bedingtes **Szenario** mit
Richtung, Bereich, Bestätigung, Invalidierung und Zielmarken. Wann oder ob gehandelt wird, bestimmt der
Markt: Wird eine Zone nicht erreicht, gibt es kein Szenario.

**Dein Beispiel als Regel** (Zahlen wie bei dir; ATR 3 $ nur zur Veranschaulichung angenommen):
VAL des Vortags laut Volumenprofil *und* TPO bei 103 → eine Zone „VP-VAL + TPO-VAL" mit Band 102,7–103,3.
Der Kurs steht vor Sitzungsbeginn bei 101, kommt also von unten → **Short-Szenario**.
**Bestätigung:** eine 5-min-Kerze mit Hoch im Band, Schluss unter 103 und deutlichem Kaufüberhang
(„Absorption"). **Invalidierung:** zwei geschlossene 30-min-Kerzen über 103,3.

- **Referenz-Szenario** (ohne Bestätigung, misst das Level): Bereich 103, Notstop 104,5, Zielmarke 101,5.
- **Bestätigtes Szenario:** ab Schluss der Bestätigungskerze (Preis dann unter 103); Notstop und Zielmarke
  je 1,5 $ von diesem Preis. Das nächste Level als Strukturziel kommt erst mit Etappe 6.

**Achtung, Kontext:** Bei dir war der Tag „bearish wegen negativem Funding". Mit den Empfehlungen E9 (c)
und E10 bestimmt allein der **7-Tage-Trend** die Kontextseite; Funding wird nur angezeigt. Bei steigendem
Trend und negativem Funding stünde im Plan also „long". Willst du deine Lesart, wähle E9 (a) – vor dem
ersten Ergebnis.

**Was du wann im Chart siehst.**

| Wann | Was |
|---|---|
| nach BIAS-3 (≈ 19–29 PT) | Ebene „Plan" (Standard aus): Kontext mit Begründung in der Legende, Zonen als Bänder mit Herkunft, Szenario-Linien (Bereich, Invalidierung, Zielmarken) – alles mit festem Status **„nicht geprüft"**. Ab diesem Tag wird jeder Plan unveränderlich protokolliert |
| nach BIAS-4 | derselbe Plan; Bausteine, die im Entwicklungszeitraum durchfallen, wechseln auf „kein belegter Vorteil" |
| nach BIAS-5 | Bausteine, die Entwicklung **und** Holdout bestehen, wechseln auf „Tendenz, nicht belegt" – vorher nie. Der Nachweis steuert **Hervorhebung und Wortlaut, nicht ob etwas angezeigt wird** |
| nach BIAS-6 | Strukturziele (nächstes Level, naked Level, Liquidationszonen), Berichtsseite |
| Stichtage des Protokolls | frühestens dann „im Protokoll bestätigt" |

**Wie gewertet wird.** Nicht „lag der Tag richtig", sondern je **Ereignis**: Zone erreicht → Reaktion oder
Akzeptanz, Ergebnis in R mit der regelhaften Invalidierung. Drei Fragen, je mit eigener Kontrolle:
Sind die **Level** besser als zufällige Preise gleicher Entfernung (Placebo)? Trägt der **Kontext**
(Szenarien mit ihm gegen Szenarien gegen ihn)? Macht die **Bestätigung** Level besser als dieselbe
Bestätigung an Placebo-Preisen?

**Ehrliche Erwartung.** Für Market-Profile-Level gibt es keine begutachtete Evidenz; realistische
Richtungsvorteile liegen bei 53–55 % (≈ 0,06–0,10 R). Entschieden wird auf 465 Entwicklungstagen; dort
ist erst ein Vorteil von grob 0,15–0,25 R je Ereignis nachweisbar (Level), beim Kontext-Vergleich erst
≈ 0,4–0,7 R. Das wahrscheinlichste Urteil ist
je Baustein „kein Vorteil nachweisbar". Der Plan ist dann trotzdem nützlich – als sauber definierte,
ehrlich beschriftete Arbeitsgrundlage; den Beleg kann nur das Vorwärts-Protokoll liefern.

**Voraussetzungen.** Trades in der DB gibt es erst ab 2026-06-10 (≈ 175 Tage, **[Doku]**). Der Backtest
rechnet deshalb auf dem Mac direkt aus den Rohdateien ab 2025-01-01 (Klines, aggTrades) plus Funding-Import.
Die große Historien-Reparatur P7 ist dafür **nicht** nötig.

---

## 1. Entscheidungen für den Nutzer

| # | Entscheidung | Optionen | Empfehlung | Begründung |
|---|---|---|---|---|
| **E1** | Wertungseinheit und Erfolg | Tag (Richtungsprognose) · **Ereignis** | **Ereignis = Szenario an einer Zone; Erfolg = mittleres R nach Kosten, gewertet nur in den Vergleichen H1–H3 (§4.2)**; Tagesprognose nur Nebenkennzahl | misst, was der Plan behauptet, und trennt Level, Kontext, Bestätigung |
| **E2** | Zonen im ersten Wurf | (a) nur TPO-VAH/VAL · (b) nur Volumenprofil-VAH/VAL · (c) nur Konfluenz beider · **(d) beide, überlappende zusammengelegt** – je plus Vortageshoch/-tief | **(d)**, Herkunft im Plan beschriftet („VP-VAL + TPO-VAL"); Konfluenz als vorab registrierte Schichtung | enthält dein Beispiel als Teilmenge, ohne die Stichprobe auf seltene Konfluenz-Tage zu verengen; der Chart zeigt heute VP-Level, ein reiner TPO-Plan würde davon abweichen |
| **E3** | Invalidierung („Akzeptanz auf Zeitrahmen X") | N Schlusskurse auf X · Volumenanteil jenseits | **zwei geschlossene 30-min-Kerzen jenseits des Bands**, dazu Notstop; 15 min/2 und 30 min/1 als registrierte Empfindlichkeit | gängige Akzeptanz-Definition, nur OHLC nötig, im Chart sofort nachvollziehbar |
| **E4** | Bestätigung (Absorption) | erst nach bestandenen Leveln · **gleich mitprüfen** | **gleich mitregistriert als H3 „Level × Bestätigung gegen Placebo × Bestätigung"**, eine Definition (B1, §3.6); nicht von H1 abhängig | deine These ist gerade, dass das Level erst mit Absorption handelbar wird – ein Nullergebnis der nackten Level widerlegt das nicht |
| **E5** | Datenweg für die Historie vor 2026-06-10 | (a) warten auf P7 · **(b) Forschung direkt aus den Rohdateien** · (c) nur TPO aus Klines | **(b) jetzt; P7 bleibt eigene Phase und ist keine Voraussetzung** | Regime A fehlen typischerweise 0,02–0,05 % des Tagesvolumens (max. 0,25 %, **[Doku]**) – für Tagesprofile unerheblich; ungeprüfte Tage erscheinen nie im Chart |
| **E6** | Anzeige vor dem Nachweis | (a) Linien erst nach Nachweis · **(b) Szenario-Linien ab v0, Status-gesteuert** | **(b)**: alles ab BIAS-3 sichtbar, Standard aus, Status „nicht geprüft"; UI-Wort „Szenario", nie „Einstieg" oder „Signal" | nach §9 käme der Nachweis wahrscheinlich nie; der ehrliche Status ist der Schutz, nicht das Weglassen |
| **E7** | Sitzung | UTC-Tag · anderer Offset | **UTC fest (`offsetH = 0`)**; Chart-Offset bleibt frei | wirksamster versteckter Freiheitsgrad; Projektstandard |
| **E8** | Referenz-Szenario | Abstände; Umgang mit „berührt, nicht gefüllt" (ausschließen · als 0 R zählen) | **Notstop 0,5 × ATR hinter, Referenzziel gleich weit vor dem Level (bei breiten Zonen Notstop mindestens eine Bandbreite hinter der fernen Zonenkante, §3.4); „Band berührt, Level nicht durchgehandelt" ist ein eigener Zustand, zählt nicht ins mittlere R, wird ausgewiesen** (für Placebos identisch) | gleich weite Abstände täuschen keinen Vorteil vor; nur gefüllte Szenarien haben ein Ergebnis |
| **E9** | Funding im Kontext | (a) deine Lesart: negativ = bearish (trendfolgend) · (b) contrarian im Extrem · **(c) nur anzeigen** | **(c)**: Funding steht mit Wert in der Begründung, bestimmt die Seite nicht; (a) und (b) werden explorativ mitgerechnet. Details §3.2 | belegt ist nur, dass Funding dem Trend folgt – (a) misst dann weitgehend dasselbe wie der Trend, (b) ist unbelegt und selten aktiv |
| **E10** | Kontextseite | relativ (Viertel der letzten 60 Tage) · **absolut** | **absolut: Vorzeichen des 7-Tage-Trends mit fester Totzone**; „neutral" dazwischen | bei relativer Regel hieße in einem stetigen Aufwärtstrend ein Viertel der Tage „short" – das wäre für „bearish" irreführend |
| **E11** | Profilparameter | Zeilengröße, VA-Anteil, TPO-Block, Bandbreite | **10 USDT (BTC) / 1 USDT (ETH), VA 70 %, 30-min-Blöcke, Band ±0,10 × ATR** – je ein Wert, vorab | gezählte Freiheitsgrade; Konvention und vorhandene Tagesraster |
| **E12** | Protokollstart, Update nach der ersten Stunde | sofort · nach Backtest | **Protokoll startet mit BIAS-3, vor jedem Backtest-Ergebnis; Kontext-Update nach der IB später als eigene Version** | ein früh protokollierter Plan ist der wertvollste Datenpunkt |
| **E13** | Buchdaten für die Zonen | alles in `book_1m` aufbewahren · **Kennzahlen ins Protokoll übernehmen** | **Buch-Kennzahlen je Ereignis werden beim Schreiben ins Protokoll übernommen (`bias_event.extra`); danach gilt für `book_1m` die allgemeine Aufbewahrungsentscheidung.** Optional: ein Fenster von ±N Preiszeilen um die Zonenbänder bis zur ersten Auswertung behalten | die buch-gestützte Absorption ist nur vorwärts prüfbar, die erste Auswertung liegt aber frühestens Mitte 2027 – die Platte reicht laut Messung vom 2026-12-01 nur bis etwa April 2027 **[Doku]**; das Konzept darf die Aufbewahrung nicht blockieren |

---

## 2. Der Tagesplan

### 2.1 Inhalt

| Teil | Inhalt | Im Chart |
|---|---|---|
| **Kontext** | Seite long / short / neutral; Begründung als Liste mit Werten: 7-Tage-Trend, Funding, OI × Preis, Vortagesrendite, Lage zum Vortageswert | Legende |
| **Zonen** | VP-VAH/VAL, TPO-VAH/VAL, Vortageshoch/-tief; je mit Herkunft und Konfluenz-Zahl | Band über die Sitzung |
| **Szenario je Zone** | Richtung (aus der Annäherungsseite), Bereich, Bestätigung, Invalidierung in Worten, Notstop, Zielmarken | Linien, Marken bei Bestätigung und Ausgang |

### 2.2 Skizze der Darstellung (ein Tag, eine Zone, Short-Szenario)

```
Preis
104,5 ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄  Notstop                       (4) ✕ Notstop
                                         ╭─╮ ╭──  2 × 30-min-Schluss über 103,3 ───────► (2) ✕ invalidiert
103,3 ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░╭╯░╰─╯░░░░░░░░░░░░  ┐
103,0 ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━╭╯━━━━━━━━━━━━━━━━━━  │ Zone „VP-VAL + TPO-VAL"  SHORT-Szenario
102,7 ░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░░╭─╯░▼ Bestätigung░░░░░  ┘ „invalidiert: 2 × 30 min über 103,3"
                              ╭──────╯     ╲
101,5 ┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄╭╯┄┄┄┄┄┄┄┄┄┄┄┄┄╲┄┄┄┄┄┄┄┄┄┄┄┄┄  Referenzziel ────────────────► (1) ● Ziel erreicht
101,0 ●──────────────────────╯               ╲___ … bis 23:58 ohne Ziel/Invalidierung ─► (3) ○ Zeit-Ausstieg
      00:00   Plan gültig ab 00:05                                                 23:58
      Legende: Kontext BEARISH · Trend −1,2 · Funding −0,012 % · OI +3 % bei fallendem Kurs
               Status: Level nicht geprüft · Kontext nicht geprüft · Bestätigung nicht geprüft
```

Linien gestrichelt, solange die Zone unberührt ist; durchgezogen ab Berührung. Solange der Status
„nicht geprüft" oder „kein belegter Vorteil" ist, sind alle Szenarien gleich gewichtet (§8.3). Kein Pfeil,
kein „Einstieg".

---

## 3. Regeln im Detail

Alles in diesem Abschnitt ist so festgelegt, dass ein Implementierer nichts raten muss. Beide Coins haben
identische Parameter. Short-Fall ausgeschrieben, Long gespiegelt.

### 3.1 Sitzung, Referenzpreis, ATR

| Größe | Definition |
|---|---|
| Sitzung `d` | `[S_d, S_d + 24 h)`, `S_d` = 00:00 UTC (E7). Jede andere Sitzung ist ein neuer, gezählter Versuch |
| Planzeitpunkt | `T0 = S_d`; der Plan nutzt nur Daten mit Zeit `< S_d` |
| **Referenzpreis `P_ref`** | Schlusskurs der letzten 1-min-Kerze vor `S_d` (Minute 23:59 des Vortags). Fehlt sie: letzte geschlossene Kerze der vorangehenden 5 min; fehlt auch die: kein Plan (ausgewiesen). **Überall, wo ein „Eröffnungskurs" gebraucht wird, gilt `P_ref`** |
| Gültigkeit | von `S_d + 5 min` bis 23:58 UTC. Zeit-Ausstieg zur Eröffnung der Minute 23:58 (liegt damit vor der Funding-Abrechnung um 00:00) |
| `A_d` (ATR) | arithmetisches Mittel der True Range der 14 abgeschlossenen Vorsitzungen; True Range = max(Hoch − Tief, \|Hoch − Vortagesschluss\|, \|Tief − Vortagesschluss\|) |
| Aufwärmzeit | 60 Sitzungen (ATR, Quantile, Placebo-Spender); davor kein Plan |
| OI zum Zeitpunkt `t` | letzter Punkt mit `ts + 5 min ≤ t` (§6.1) |
| Lückenregel | Rohdatei-Weg: fehlt in einer Vorsitzung mehr als eine Minute OHLC, oder meldet der Minutenabgleich aggTrades gegen Klines (§5.2) eine `missing`-Minute, liefert sie keine Level (ausgewiesen). DB-Weg (Protokoll): es entscheidet `data_day.state`; nicht vollständige Tage liefern keine Level. Die Technik-Stichprobe prüft, dass beide Wege dieselben Tage ausschließen |

### 3.2 Kontext

**Regel v1 (E10 absolut, E9 Variante c):**

- `K4 = ln(C_{d−1} / C_{d−8}) / (√7 · A_d / C_{d−1})` – 7-Tage-Rendite in Einheiten der erwarteten
  7-Tage-Spanne; `C` = Sitzungsschluss.
- Seite **long**, wenn `K4 ≥ +0,5`; **short**, wenn `K4 ≤ −0,5`; sonst **neutral**. Die Totzone 0,5 ist ein
  Wert, vorab; der Anteil neutraler Tage ist **[zu messen]** (geplant wird mit 50–60 %: eine Tages-ATR entspricht grob 1,4–1,65 Tages-σ, `|K4| < 0,5` also etwa `|z| < 0,7–0,8` **[Annahme]**).
- Jedes Szenario ist „mit Kontext", „gegen Kontext" oder „Kontext neutral". Gerechnet und protokolliert
  werden **alle** – sonst gäbe es den Kontext-Vergleich nicht.

In der Begründung **angezeigt** und einzeln (explorativ) ausgewertet, ohne Einfluss auf die Seite:

| Merkmal | Definition (Stand T0) | Quelle | Evidenz |
|---|---|---|---|
| K4 Mehrtagestrend | s. o. | Klines | **belegt** auf Wochensicht (Liu/Tsyvinski), nicht auf Tagessicht; in 1–2 Jahren mit „Bullen- oder Bärenjahr" vermengt |
| K7 Funding | `F3` = Mittel der letzten 3 abgerechneten Sätze vor `S_d`; `zF` = z-Wert von `F3` über die letzten 60 Sitzungen, gekappt bei ±2 | neu: `funding_rate` | Mechanik **belegt** (He et al.: Funding ist großteils Echo des jüngsten Trends); Prognosewert **plausibel**, nicht belegt |
| K6 OI-Impuls × Richtung | z-Wert der OI-Änderung über 24 h × Vorzeichen der 24-h-Rendite | `oi_5m` | **belegt** nur für Rohstoffe auf Monatssicht (Hong/Yogo); Krypto/Tag **plausibel**; Vorzeichen offen |
| K3 Vortagesrendite | `ln(C_{d−1}/C_{d−2}) / (A_d/C_{d−2})`, gekappt ±2 | Klines | kein Test gefunden → **plausibel**; Vorzeichen offen |
| K5 Lage zum Vortageswert | `(P_ref − VP-POC des Vortags) / A_d` | Tagesprofil | **Folklore** |

**Funding – drei gleichrangige Optionen (E9):**

| Option | Regel | Dafür | Dagegen |
|---|---|---|---|
| **(a) trendfolgend** (dein Beispiel) | `F3 < 0` → Stimme short, `F3 > 0` → Stimme long; Seite = Trend und Funding einig, sonst neutral | entspricht der verbreiteten Lesart „Funding = Stimmung"; an jedem Tag aktiv; keine Schwelle | wenn Funding dem Trend folgt (der einzige belegte Teil), misst es **weitgehend dasselbe wie K4** und fügt kaum Information hinzu; macht aber mehr Tage neutral |
| **(b) contrarian im Extrem** | `zF ≥ +1,5` → Stimme short, `zF ≤ −1,5` → Stimme long (gegen die überfüllte Seite), sonst keine Stimme; bei Widerspruch zum Trend neutral | einzige Lesart, die vom Trend **unabhängige** Information tragen könnte | Prognosewert unbelegt; die Schwelle 1,5 ist ein Freiheitsgrad; nur an wenigen Tagen aktiv (Anteil **[zu messen]**); widerspricht deiner Lesart |
| **(c) nur anzeigen** | Funding mit Wert und `zF` in der Begründung; kein Einfluss auf die Seite | kein zusätzlicher Freiheitsgrad; beide Lesarten bleiben ohne Vorfestlegung auswertbar | der Kontext v1 ist dann schlicht „7-Tage-Trend" |

Empfehlung (c). Wer (a) oder (b) will, wählt es **vor** dem ersten Ergebnis; nachträglich die passende
Lesart zu nehmen wäre Anpassung. Kein angepasstes Modell in v1 (keine Regression, keine Bäume).

### 3.3 Zonen

**Skepsis vorweg:** Für Market-Profile-Level gibt es **keine begutachtete Evidenz**. Die einzige Auswertung
mit Basisrate (Anbieterquelle, ES/NQ) zeigt für 80-%-Regel und POC-„Magnet" keinen Vorteil gegenüber
gewöhnlicher Kursbewegung. Ob VAH/VAL mehr sind als auffällige Preise, soll genau dieser Backtest mit
Placebo klären.

| Level | Definition (aus der abgeschlossenen Vorsitzung) | Rechenweg | Im ersten Wurf |
|---|---|---|---|
| **VP-VAH / VP-VAL** | Value Area 70 % des Volumenprofils, Zeilen 10 USDT (BTC) / 1 USDT (ETH) | `valueArea`/`pocIndex` in `packages/core/src/profile/value-area.ts` **[Code]**; Volumen je Zeile aus `fp_1d_b100` (ab 2026-06-10) bzw. aus den aggTrades-Rohdateien (§5.2) | ja (E2) |
| **TPO-VAH / TPO-VAL** | Value Area 70 % der TPO-Zählung, 30-min-Blöcke, dieselbe Zeilengröße | `computeTpo` (heute `apps/web`, Umzug nach core) aus Minuten-OHLC | ja (E2) |
| **Vortageshoch / -tief** | Extrem der Vorsitzung | Minuten-OHLC | ja |
| VP-POC, TPO-POC | Zeile mit dem meisten Volumen bzw. den meisten TPOs | wie oben | nur als Zielmarke (Annäherungsseite mitten im Wert oft unklar) |
| naked Level älterer Sitzungen | VAH/VAL/POC, unberührt in (Profilende, `S_d`) | `firstTouch` (Umzug) mit Ende `S_d` | Stufe 2 |
| LZ1-Zonen | oberste geschätzte Zonen, eingefroren (§6.4) | `packages/core/src/liqzone/` + `zonesOf` (Umzug) | nur Zielmarke, Stufe 2 |

Zonenregeln:

1. **Band** je Level: `[L − w, L + w]`, `w = 0,10 · A_d`.
2. **Zusammenlegen:** Level, deren Bänder sich überlappen, bilden transitiv **eine** Zone. Ihr Band ist die
   Hülle `[min L − w, max L + w]`. Attribute: beteiligte Level (Herkunft) und Konfluenz-Zahl.
3. **Annäherungsseite:** `P_ref` unter dem Band → Zone wird von unten erreicht → **Short**-Szenario;
   `P_ref` über dem Band → **Long**-Szenario; **`P_ref` im Band → Zone für die Sitzung nicht definiert.**
4. **Szenario-Level `L*`:** das Level der Zone, das `P_ref` am nächsten liegt (wird zuerst erreicht).
   **„Jenseits"** heißt jenseits der fernen Bandkante der Hülle.
5. **Breite Zonen:** Das Zusammenlegen ist nicht gedeckelt. Damit der Notstop nie *in* der Zone liegt,
   richtet er sich nach der fernen Kante (§3.4). Häufigkeit zusammengelegter Zonen, ihre Breite und der
   Anteil mit vergrößertem Notstop werden in BIAS-4a ausgewiesen.
6. **Beschriftung** immer mit Herkunft: „VP-VAL", „TPO-VAL", „VP-VAL + TPO-VAL", „Vortageshoch".

### 3.4 Szenario, Zustände, Ausgänge

Referenz-Szenario (misst das Ereignis, schreibt dem Nutzer keinen Einstieg vor), Short:

| Element | Regel |
|---|---|
| **Berührung** | erste 1-min-Kerze ab Gültigkeitsbeginn mit Hoch ≥ nahe Bandkante |
| **Füllung** | erste Kerze ab der Berührung mit Hoch ≥ `L*` + 1 Tick („durchgehandelt"); Referenz-Einstieg `E = L*` (Limit) |
| **Notstop** | Preis `N = max(E + S, ferne Bandkante + w)` mit `S = 0,5 · A_d`; ausgelöst, wenn Hoch ≥ `N`; Füllung `N` + 1 Tick + Slippage. **1 R = `N − E`** (bei einer Zone aus einem Level ist das `S`; nur bei Hüllen, die mehr als `0,3 · A_d` über `L*` hinausreichen, mehr) |
| **Referenzziel** | `Z = E − (N − E)`, also gleich weit wie der Notstop; erreicht, wenn Tief ≤ `Z` − 1 Tick; Füllung `Z` |
| **Invalidierung** | §3.5; Ausstieg am Markt zur Eröffnung der Minute nach dem Schluss der zweiten Kerze |
| **Zeit-Ausstieg** | Markt zur Eröffnung der Minute 23:58 |
| Mehrdeutige Minute | Notstop und Ziel in derselben Kerze, oder Füllung und Notstop in derselben Kerze: **Notstop zählt** (konservativ; Anteil ausgewiesen; Auflösung über Trades nur als Empfindlichkeit) |
| Reihenfolge | je Zone und Sitzung nur das erste Szenario; kein Wiedereinstieg, keine Teilgewinne, kein Nachziehen |

Zustände je (Sitzung, Zone) – genau einer:

| Zustand | Bedingung | Zählt |
|---|---|---|
| `undefined` | kein Level (Lücke, Aufwärmzeit) oder `P_ref` im Band | ausgeschlossen, ausgewiesen |
| `early` | Band wird zwischen `S_d` und `S_d + 5 min` berührt → **Zone für die Sitzung verbraucht** | ausgeschlossen, ausgewiesen |
| `untouched` | keine Berührung bis 23:58 | kein Szenario; geht in die **Abdeckung** |
| `touched_unfilled` | Berührung, aber keine Füllung | kein Ergebnis in R (E8); ausgewiesen samt MFE ab Berührung |
| `filled` | Füllung | **Ereignis** für H1/H2 |

Zusätzlich je berührter Zone: `confirmed` ja/nein (§3.6) – Grundlage für H3.

Ausgänge je Ereignis – genau einer, der zeitlich erste: `target` (Reaktion), `invalidated` (Akzeptanz),
`stop` (Notstop), `time`. Ergebnis in R = (Einstieg − Ausstieg)/(N − E) für Short, abzüglich Kosten (§4.7).

Nicht in v1: das Gegen-Szenario „Akzeptanz → mit dem Ausbruch". Die Daten dafür fallen ohnehin an.

### 3.5 Invalidierung

- Raster: 30-min-Kerzen, fest ab `S_d` (identisch mit den TPO-Blöcken).
- **Es zählen nur Kerzen, die nach dem Einstieg beginnen.** Die Kerze, in der der Einstieg lag, und frühere
  zählen nicht.
- **Invalidiert**, sobald **zwei aufeinanderfolgende** solche Kerzen jenseits des Bands **schließen**
  (Short: Schluss > ferne Bandkante). Eine Kerze, die diesseits schließt, setzt die Zählung zurück.
- Registrierte Empfindlichkeiten (gezählt): 15 min/2, 30 min/1.
- Verworfen für v1: Volumenanteil jenseits der Zone (zwei weitere Parameter, schwerer zu erklären).

### 3.6 Bestätigung „Absorption"

**Gemeint:** An der Zone wird aggressiv in Annäherungsrichtung gehandelt, aber der Preis kommt nicht voran.
**Evidenz:** Orderflow *erklärt* die gleichzeitige Bewegung (Cont et al.); ein Vorhersagewert über Minuten
hinaus ist nicht belegt → **plausibel**. Deshalb mit eigener Kontrolle geprüft (H3), nicht vorausgesetzt.

**B1 – Kerzen-Absorption (registriert), Short:**

- Raster: 5-min-Kerzen, fest ab `S_d`. Fenster: die Kerzen, die in den `M = 30` Minuten ab der Berührung
  **schließen**.
- Eine Kerze bestätigt, wenn (1) ihr Hoch ≥ nahe Bandkante ist, (2) sie **unter `L*`** schließt,
  (3) ihr Delta (Kauf − Verkauf) **positiv** ist und (4) `|Delta|` ≥ dem 80-%-Quantil der 5-min-Beträge
  der letzten 30 **abgeschlossenen** Sitzungen.
- Die erste solche Kerze zählt. Vor ihr darf weder zweimal in Folge eine 30-min-Kerze jenseits des Bands
  geschlossen haben (Zählung ab der Berührung) noch der Notstop-Preis `N` des Referenz-Szenarios gehandelt
  worden sein.
- **Bestätigtes Szenario:** Einstieg am Markt zur Eröffnung der nächsten Minute, Preis `E_c`;
  **Notstop `N_c = max(E_c + S, ferne Bandkante + w)`, Ziel `E_c − (N_c − E_c)`**, 1 R = `N_c − E_c`
  (dieselbe Regel wie im Referenz-Szenario, relativ zum tatsächlichen Einstieg). Invalidierung unverändert am Band; es zählen Kerzen, die nach `E_c`
  beginnen.

Mitgerechnet bzw. mitprotokolliert, explorativ:

| | Definition | Daten | Historie |
|---|---|---|---|
| B2 Delta-Umkehr | wie B1, statt (3): Delta **seit dem Hoch** der 5-min-Kerze negativ. `bar_1m.d_from_high` gilt je Minute **[Code]**; für 5 min: `d_from_high` der Minute, in der das 5-min-Hoch zuerst gehandelt wurde, plus Delta der Folgeminuten der Kerze | Trades | Rohdateien bzw. ab 2026-06-10 |
| B3 zonengenau | Kauf-Überschuss in den Preiszeilen des Bands über Schwelle, kein Schluss jenseits | Footprint | Rohdateien bzw. ab 2026-06-10 |
| B4 buch-gestützt | Ruhemenge im Band nimmt trotz Marktorders nicht ab (`book_1m`) | Orderbuch | **ab 2026-11-30, nur vorwärts** |

**Auswahl-Effekt:** Bestätigte Szenarien steigen später und zu anderem Preis ein; Ereignisse, bei denen der
Preis sofort dreht, bestätigen oft nicht. Deshalb vergleicht H3 gegen **dieselbe Bestätigung an
Placebo-Zonen** – nicht bloß „mit gegen ohne".

**Eine Definition im Kern:** `absorption.ts` wird von Backtest, Protokoll und Chart-Markierung benutzt. Ein
Absorptions-Marker steht in `KONZEPT.md` bisher nur als „Absorptionszonen – nice" (§6.1); entsteht dafür
eine Etappe, benutzt sie dieselbe Funktion.

---

## 4. Wertung und Backtest

### 4.1 Grundsatz

Die Trefferquote ist **nicht** gegen 50 % lesbar: die Invalidierung schneidet Verluste früher als der
Notstop. Ohne Vorteil ist aber der Erwartungswert jeder Ein-/Ausstiegsregel vor Kosten ungefähr null.
Hauptkennzahl ist deshalb das **mittlere R je Ereignis nach Kosten**, immer als Vergleich.

### 4.2 Drei registrierte Hypothesen (Holm über H1–H3, einseitig 5 %)

| | Frage | Vergleich | Einheit |
|---|---|---|---|
| **H1 Level** | Sind die Zonen besser als zufällige Preise? | Referenz-Szenarien an echten Zonen (alle Kontexte) gegen Placebo-Zonen | `filled` |
| **H2 Kontext** | Trägt die bevorzugte Seite? | Szenarien mit Kontext gegen Szenarien gegen Kontext, an echten Zonen | `filled` |
| **H3 Level × Bestätigung** | Macht Absorption *an einem Level* den Unterschied? | B1-bestätigte Szenarien an echten Zonen gegen B1-bestätigte an Placebo-Zonen | `confirmed` |

Zweitgrößen (registriert, kein eigenes Urteil): bestätigt gegen unbestätigt auf denselben Berührungen, in R
je bestätigtem Szenario und je Berührung (unbestätigt = 0); Konfluenz ≥ 2 gegen 1; je Zonentyp;
Rundpreis-Level (volle 1 000/100 USDT) als **eigene Level-Hypothese**, nicht als Placebo.

Jede Hypothese hat ihren eigenen Ausgang; keine ist Vorbedingung einer anderen (§8.3).

**Teststatistik und Verfahren – je Hypothese genau eines:**

| | Statistik | p-Wert (einseitig) |
|---|---|---|
| **H1, H3** | je Tag `t` mit mindestens einem echten Ereignis: `D_t` = mittleres R der echten Ereignisse des Tages − mittleres R **aller** Placebo-Ereignisse des Tages über die 20 Ziehungen (beide Coins zusammen; H3: nur bestätigte Szenarien). Statistik = Mittel der `D_t`. Tage ohne Placebo-Ereignis fallen heraus und werden gezählt | stationärer Block-Bootstrap der Reihe `D_t` über Tage, 10 000 Ziehungen, fester Startwert; p = Anteil der Ziehungen mit Mittel ≤ 0. Dasselbe Verfahren liefert das 90-%-Intervall |
| **H2** | mittleres R der Szenarien mit Kontext − mittleres R der Szenarien gegen Kontext (echte Zonen, Ereignisse gepoolt) | **Block-Permutation der Kontextseite über Tage:** die Tagesreihe der Seite (long/short/neutral) wird in Blöcke zerlegt, die Blöcke werden 10 000-mal zufällig neu angeordnet, Ereignisse bleiben an ihren Tagen; p = Anteil der Anordnungen mit Differenz ≥ der beobachteten |

**Blocklänge `b`** (für Bootstrap und Permutation dieselbe): Die Kontextseite beruht auf überlappenden
7-Tage-Renditen und bleibt oft über Wochen gleich. Deshalb `b = max(10, aufgerundete mittlere Lauflänge
der Kontextseite)`; die Lauflänge wird in BIAS-4a gemessen, **bevor** ein Ergebnis vorliegt, und mit dem
Lauf in `bias_trial` festgehalten. Die Regel steht in der Spec, der Wert ist abgeleitet. `b/2` und `2b`
laufen als ausgewiesene Empfindlichkeit, nicht als Urteil. Die kleinste erreichbare p-Zahl ist 1/10 001
und liegt damit unter der schärfsten Holm-Schwelle (0,05/3 ≈ 0,0167).

### 4.3 Placebo-Zonen

- Je Tag werden **Spendertage** aus den vorangegangenen bis zu 250 Sitzungen gezogen (im Backtest wie im
  Protokoll nur Vergangenheit; fester Zufalls-Startwert je Tag; 20 Ziehungen je Tag). Der Pool wächst: am
  Beginn der Entwicklung umfasst er die 60 Sitzungen der Aufwärmzeit (Mindestgröße), nach 250 Tagen ist
  er voll.
- Übertragen wird der **ganze Level-Vektor** des Spendertags: die Abstände `(L_i − P_ref)/A` aller seiner
  Level, angewandt auf heutiges `P_ref` und `A_d`. Das erhält die Verteilung der Entfernungen und die
  Abstände der Level untereinander.
- Für Placebos gelten **dieselben Regeln** wie für echte Zonen: Zusammenlegen, „`P_ref` im Band",
  Gültigkeit, `early`, Füllung, Ausgänge, Bestätigung.
- Placebo-Zonen, deren Band eine echte Zone des Tages überlappt, werden **markiert, nicht verworfen**
  (Verwerfen würde die Entfernungsverteilung verzerren); die Auswertung ohne sie läuft als Empfindlichkeit.
- Die 20 Ziehungen dienen nur dazu, das Placebo-Mittel je Tag genau zu schätzen. Der p-Wert kommt **nicht**
  aus der Stellung unter 20 Ziehungen (kleinster Wert wäre 1/21), sondern aus dem Verfahren in §4.2.

### 4.4 Kennzahlen

- Mittleres R nach Kosten (primär), Median, Summe; Anteile der vier Ausgänge; MFE/MAE in ATR; Zeit bis zum
  Ausgang; Kosten je Szenario in R.
- **Abdeckung:** Anteil der Tage mit ≥ 1 Ereignis, Ereignisse je Tag, Anteile `untouched`,
  `touched_unfilled`, `early` je Zonentyp; Bestätigungsquote.
- **Intervalle:** stationärer Block-Bootstrap über **Tage** (alle Ereignisse beider Coins eines Tages
  zusammen; mittlere Blocklänge `b` nach §4.2; 10 000 Ziehungen; fester Startwert). Ereignisse eines Tages und
  beider Coins hängen zusammen – deshalb nie Ereignisse einzeln ziehen.
- Je Coin, Long/Short, zeitlichem Viertel, Regime: **beschreibend**. Daraus keine Regeln ohne neue
  Registrierung.
- **Naive Kontexte** auf denselben Ereignissen (immer long, immer short, Vortagesrichtung,
  5-Tage-Momentum): berichtet wird die gepaarte Differenz zum Kontext v1 mit 90-%-Intervall. Kriterium
  „nicht schlechter als der beste naive Kontext" = Punktschätzer der Differenz ≥ 0.
- **Nebenkennzahl Tagesprognose** (Anhang B): Vorzeichen bis Sitzungsende und Standard-Trade ±1,0 × ATR je
  Tag mit nicht-neutralem Kontext. Einordnung, kein Kriterium.

### 4.5 Budget, Registrierung, Kriterien

**Freiheitsgrade** – je ein Wert, vorab: Sitzung, Gültigkeit · Kontext-Totzone, Funding-Option ·
Level-Satz, Zeilengröße, VA-Anteil, TPO-Block, `w`, Zusammenlegen · `S`, Ziel, Füllregel · X, N ·
B1 (Raster, `M`, Quantil) · Placebo (Pool, Ziehungen).

| Posten | Zahl |
|---|---|
| Registrierte Hypothesen | 3 (H1–H3) |
| Explorative Einzelauswertungen | Zonentypen, Kontextmerkmale, B2/B3 – mit Holm/q-Wert als Spalte, nicht zur Auswahl |
| Parametervarianten | keine; registrierte Empfindlichkeiten (§3.5; `w`, `S` je ±1 Stufe) nur als Bild; jede Zelle zählt |
| Überarbeitungen | höchstens **eine** (v2) je Baustein auf dem Entwicklungszeitraum |

**Vorab-Registrierung:** `docs/bias/PREREG-v1.md` + `docs/bias/bias-spec-v1.json` (Schema §7.4), per Commit
datiert, **vor der ersten Kennzahl**. Der **Spec-Hash** (SHA-256 der kanonisch serialisierten Spec) steht
mit dem Git-Commit in jedem Ergebnis und jeder Protokollzeile. **Versuchszähler** `bias_trial`: jeder Lauf,
der Kennzahlen ausgibt, schreibt seinen Eintrag selbst; die Zahl verschiedener Spec-Hashes ist `N` für
Reality Check/Deflated Sharpe und steht im Bericht („Versuch k von N").

**Kriterien je Baustein** (bestimmen Wortlaut und Hervorhebung, §8.3). Der Status „Tendenz, nicht belegt"
wird **erst angezeigt, wenn der Baustein dieses Entwicklungskriterium und danach den Holdout (BIAS-5)
bestanden hat**. Nach BIAS-4 allein gibt es nur „kein belegter Vorteil" (durchgefallen) oder weiterhin
„nicht geprüft" (Entwicklung bestanden, Holdout steht aus).

| Baustein | Entwicklungskriterium (Voraussetzung für den Holdout) |
|---|---|
| Level | H1 bestanden **und** mittleres R nach Kosten an echten Zonen > 0 (untere Grenze des 90-%-Intervalls) |
| Kontext | H2 bestanden **und** Szenarien mit Kontext nach Kosten > 0 (untere 90-%-Grenze) **und** nicht schlechter als der beste naive Kontext |
| Bestätigung | H3 bestanden **und** bestätigte Szenarien nach Kosten > 0 (untere 90-%-Grenze) |
| jeweils zusätzlich | Punktschätzer bei beiden Coins und bei Long wie Short positiv; kein zeitliches Viertel deutlich negativ |

Verfehlt ein Baustein: eine registrierte v2 für diesen Baustein erlaubt; danach Ende der Suche auf dieser
Historie. Weitere Verfahren: White's Reality Check über **alle** je gelaufenen Varianten; Deflated Sharpe
Ratio (≥ 0,95) für die Ergebnisreihe der endgültigen Regel. Kein Verfahren korrigiert Versuche, die nicht
protokolliert wurden – deshalb ist der Zähler wichtiger als das Verfahren und das Protokoll die einzige
Zahl ohne dieses Problem.

### 4.6 Zeiträume und Holdout

| Abschnitt | Zeitraum | Zweck |
|---|---|---|
| Aufwärmzeit | 2025-01-01 … ≈ 2025-03-01 | ATR, Quantile, Placebo-Pool |
| **Entwicklung** | ≈ 2025-03-02 … 2026-06-09 (465 Tage) | alle Messungen, H1–H3, Empfindlichkeiten |
| Technik-Stichprobe | 2026-06-10 … 2026-06-19 (10 Tage) | nur Funktionsprüfung der Kette gegen DB-Daten; **gehört nicht zum Holdout** |
| **Holdout** | 2026-06-20 … Tag vor Protokollstart | **einmalige** Auswertung der eingefrorenen Version |
| Vorwärts-Protokoll | ab BIAS-3 | der eigentliche Beleg |

- **Einheitliche Rechnung:** Entwicklung und Holdout benutzen dieselbe Datenbasis (Kline-Dateien für OHLC
  und Kauf/Verkauf, aggTrades-Rohdateien für Volumenprofile) und dieselbe Regel für mehrdeutige Minuten.
- Der Lauf verweigert Daten ab 2026-06-20 ohne `--unlock-holdout <spec_hash>`; jede Öffnung landet in
  `holdout_access`. Zweite Öffnung mit anderer Version = Holdout verbraucht (steht im Bericht).
- **Bis zum Holdout-Lauf wird auf dem Holdout-Zeitraum nichts gemessen und kein rückgerechneter Plan
  angezeigt.**
- Holdout-Kriterium = Verträglichkeitsprüfung: Punktschätzer > 0 R und > Placebo, und der Entwicklungswert
  liegt im 90-%-Intervall des Holdouts. **Dieses Kriterium ist schwach:** bei ≈ 165 Tagen ist das Intervall
  grob ± 0,3–0,4 R breit; ohne jeden Vorteil wird es mit grob 25–50 % Wahrscheinlichkeit erfüllt
  **[Annahme, Größenordnung]**. Die Fehlalarmrate der Kette liegt damit bei wenigen Prozent je Hypothese
  (5 % aus der Entwicklung mal 25–50 %), nicht bei null. Der Holdout kann einen Zusammenbruch zeigen,
  nichts bestätigen. Ein bestandener Holdout hebt den Status deshalb nur auf „Tendenz, nicht belegt", nie
  auf „bestätigt"; ein nicht bestandener setzt ihn auf „kein belegter Vorteil".
- Vorwissen: Der Nutzer kennt den Holdout-Zeitraum aus dem Chart. Der Holdout schützt nur gegen
  rechnerische Anpassung.

### 4.7 Kosten

| Posten | Annahme | Status |
|---|---|---|
| Gebühren Binance USDⓈ-M, VIP 0, ohne BNB-Rabatt | Maker 0,02 %, Taker 0,05 % je Seite → Limit rein/Ziel per Limit 4 Bp; Limit rein/Markt raus 7 Bp; bestätigt: Markt rein/Ziel per Limit 7 Bp, Markt rein/raus 10 Bp | **aus dem Gedächtnis der Vorarbeit, vor Nutzung prüfen**; als Konfiguration, im Bericht ausgegeben |
| Slippage | 1 Bp je Marktausführung, 2 Bp am Notstop; Empfindlichkeit ×2 und ×4 | **Annahme**; ab 2026-11-30 aus `book_1m` messbar |
| Funding | je Abrechnung (00:00, 08:00, 16:00 UTC), über die die Position offen ist | historische Sätze; prüfen, ob das Intervall durchgehend 8 h war |

In R: `S = 0,5 × ATR`. Bei einer Tages-ATR von grob 2–3,5 % (BTC) bzw. 3–5 % (ETH) **[Annahme, zu messen
in BIAS-4a]** sind das ≈ 100–250 Bp. Kosten von 4–9 Bp sind dann ≈ **0,02–0,09 R** je Referenz-Szenario,
10–13 Bp bei bestätigtem Markteinstieg ≈ 0,05–0,13 R **[gerechnet]**. Das liegt in der Größenordnung eines
realistischen Bruttovorteils (0,06–0,10 R); der Bericht zeigt die Kosten je Szenario in R.

### 4.8 Vorwärts-Protokoll (nur anfügbar)

- `bias_plan` (Schema §7.4): je Symbol, Sitzung, Modellversion eine Kontext-Zeile und eine Zeile je Zone –
  **einschließlich der Placebo-Zonen** des Tages. Geschrieben kurz nach 00:00 UTC; `late`, wenn nach
  Gültigkeitsbeginn (dann von der Auswertung ausgeschlossen, aber gezählt).
- Hash-Kette: `row_hash = SHA-256(prev_hash ‖ kanonische Zeile)`. Der schreibenden Rolle fehlen
  `UPDATE`/`DELETE`, zusätzlich Trigger; täglicher Prüflauf; optional den Tages-Hash außerhalb verankern.
- `bias_event` (Schema §7.4): Zustände, Bestätigung, Ausgänge, R – getrennt und jederzeit neu berechenbar;
  der Plan nie. Dazu je Ereignis B2–B4, Buch-Kennzahlen im Band, gemeldete Liquidationen (E13).
- Ausgefallene Tage bleiben **fehlend**.
- **Auswertung nur an festen Stichtagen** (180 und 365 Ereignistage je Coin), Niveau je 2,5 %. Der laufende
  Stand ist sichtbar; „bestätigt" fällt nur an Stichtagen.
- Neue Modellversion: mindestens 90 Tage **Schatten**, Statistik beginnt bei null. Eine Fehlerkorrektur,
  die das Verhalten ändert, ist eine neue Version.
- **Wiedergabe-Gleichheit:** täglich den Plan von gestern aus den finalen Daten neu rechnen und mit dem
  Protokoll vergleichen (zu 00:00 ist der Vortag noch provisorisch; Level können sich minimal verschieben).
  Abweichungsquote im Bericht.

### 4.9 Plausibilitätsproben der Kette

a) Synthetische Irrfahrt: mittleres R ≈ 0 vor Kosten, echte = Placebo. b) Kontext zufällig gegen die Tage
verschoben: kein Unterschied. c) Level und Kontext um einen Tag verzögert: wird das Ergebnis *besser*,
stimmt die Zeitzuordnung nicht. d) Ein unplausibel gutes Ergebnis → Leck suchen, nicht feiern.

---

## 5. Daten und Stichprobe

### 5.1 Was vorliegt

| Daten | ab | Status |
|---|---|---|
| Trades/Footprint/Bars in der DB (`fp_*`, `bar_*`, `kline_1m`, `big_order`) | **2026-06-10** | **[Doku]**, in der DB zu verifizieren; ≈ 175 Tage je Coin bis 2026-12-01 |
| Open Interest (`oi_5m`) | 2025-01-01 | **[Doku]** |
| Kline-Rohdateien 1m (OHLC, Volumen, Taker-Kauf), 87 MB | 2025-01-01, Mac | **[Doku]** |
| aggTrades-Rohdateien, 29,2 GB | 2025-01-01, Mac | **[Doku]**; bis 2026-06-09 „Regime A": Tail-Fills fehlen an 352 von 692 gescannten Tagen, typisch 0,02–0,05 % des Tagesvolumens, höchstens 0,25 % |
| Gemeldete Liquidationen, Orderbuch | 2026-11-30 | **[Doku]**; nicht backtestbar, nur vorwärts |
| Funding | – | **[Code]**: fehlt, Import nötig |

### 5.2 Drei Datenwege für die Zeit vor 2026-06-10

| Weg | Was | Liefert | Aufwand | Risiko |
|---|---|---|---|---|
| **1 Kline-Dateien lesen** | Research-CLI liest die Kline-ZIPs direkt (Mac), kein DB-Import | OHLC, Kauf/Verkauf je Minute → TPO-Level, Vortagesextreme, Kontext, Ausgänge, B1 | ≈ 0,5–1 PT | bekannte Defekte: 2025-01-14 und 2025-01-29 (Dump weicht von REST ab → REST-Klines nehmen oder ausschließen), 2025-03-10 (fehlt auch in REST → ausschließen) **[Doku]** |
| **2 Volumenprofil aus aggTrades-Rohdateien** | Research-CLI streamt die Tages-/Monats-ZIPs (Parser in `packages/core/src/parser/` **[Code]**) und schreibt je Tag das Volumen je Preiszeile in eine Forschungsdatei | VP-VAH/VAL/POC, dazu B2/B3 und die Trade-Auflösung mehrdeutiger Minuten als Empfindlichkeit | ≈ 2–3 PT, Laufzeit einige Stunden **[Annahme]** | Regime A ist **ungeprüft** (Tail-Fills, unentdeckte Löcher). Schutz: den vorhandenen **Minutenabgleich des Importers** wiederverwenden (`buildReconcileInput`, `apps/importer/src/pipeline.ts` **[Code]**), Klassen je Minute (`exact`/`shift`/`mismatch`/`missing`) ausweisen und Tage mit `missing`-Minuten ausschließen – ein reiner Tagesvolumen-Vergleich übersähe Löcher von mehreren Minuten. Die Wirkung der Tail-Fills auf VAH/VAL an den Stichprobentagen mit trades-Dump messen. Die Zeilenzuordnung (Preis → 10-USDT-Zeile) muss exakt der von `fp_1d_b100` entsprechen. Ergebnis ist **nur Forschung**: nicht in der DB, nie im Chart |
| **3 P7** | volle Historien-Reparatur (KONZEPT §4.11) | geprüfte Historie in DB und Chart | 6–10 PT, 30–50 GB | keines für dieses Konzept – P7 ist hier **keine Voraussetzung** |

**Nachladen:** Die Rohdateien auf dem Mac reichen laut Doku bis 2026-11-23. Für den Holdout und die
einheitliche Rechnung (§4.6) werden die neueren Tagesdateien (aggTrades, Klines) bis zum Tag vor
Protokollstart mit `importer download` **[Code]** nachgeladen – ein Schritt in BIAS-1, zu wiederholen vor BIAS-5.

Nicht gewählt: Kline-Import in die Produktionstabelle `kline_1m` (Hypertable mit Columnstore, Teil der
Digest-Listen, von `/bars?stats=1` gelesen – ein Jahr Zeilen ohne `data_day` wäre ein unnötiges Risiko).

### 5.3 Stichprobe

Formeln **[gerechnet]** (80 % Power, zweiseitig 5 %; `σ_R` = Streuung von R je Ereignis; `n` = effektive,
unabhängige Fälle): ein Kollektiv `≈ 2,8·σ_R/√n`; Differenz zweier Gruppen `≈ 2,8·σ_R·√(1/n₁ + 1/n₂)`.

- Wie oft Zonen erreicht werden, ist **[zu messen in BIAS-4a]**; die Tabelle ist eine Szenariorechnung.
- Effektive Fälle liegen zwischen Ereignistagen und Ereignissen; konservativ **ein Fall je Ereignistag**.
  BTC und ETH sind fast eine Stichprobe (Anhang D).
- H2 teilt die Stichprobe in mit/gegen Kontext: bei 50 % neutralen Tagen bleiben je Gruppe ≈ n/4, bei
  60 % nur ≈ n/5. Der Neutral-Anteil ist **[zu messen]**; erwartet werden 50–60 % (§3.2).

**Entschieden wird im Entwicklungszeitraum (465 Tage)** – der Holdout ist nur eine Verträglichkeitsprüfung.
`σ_R = 1` als Obergrenze **[Annahme]**:

| Tage mit ≥ 1 Ereignis **[Annahme]** | effektives n | nachweisbares mittleres R (ein Kollektiv: H1, H3) | nachweisbare Differenz H2 bei 50 % neutral (n/4 je Gruppe) | … bei 60 % neutral (n/5) |
|---:|---:|---:|---:|---:|
| 30 % | ≈ 140 | ≈ 0,24 R | ≈ 0,67 R | ≈ 0,75 R |
| 50 % | ≈ 230 | ≈ 0,18 R | ≈ 0,52 R | ≈ 0,58 R |
| 80 % | ≈ 370 | ≈ 0,15 R | ≈ 0,41 R | ≈ 0,46 R |

Nur zur Einordnung, mit Holdout zusammen (≈ 640 Tage, n ≈ 190/320/510): ≈ 0,20/0,16/0,12 R bzw.
≈ 0,58/0,44/0,35 R Differenz (50 % neutral). Darauf wird **nicht** entschieden.

Zum Vergleich: 53–55 % Richtungsvorteil sind bei symmetrischem Ergebnis 0,06–0,10 R brutto. H3 hat weniger
Fälle (Bestätigungsquote **[zu messen]**). Nur mit dem DB-Stand (115 auswertbare Tage) wären es ≈ 58 Fälle
und ≈ 0,37 R – deshalb der Weg über die Rohdateien.

---

## 6. Point-in-time-Schutz

### 6.1 Grundregel

Ein Planbaustein zum Zeitpunkt `t` darf nur Daten nutzen mit **Ereigniszeit `< t` und Verfügbarkeitszeit
`≤ t`**. Bestätigung und Invalidierung nutzen nur **geschlossene** Kerzen; gehandelt wird frühestens zur
Eröffnung der nächsten Minute.

**Verfügbarkeitszeit im Backtest** = Ereigniszeit + feste Veröffentlichungsverzögerung: OI `ts + 5 min`
(`oi_5m.ts` ist der Stand-Zeitpunkt; REST-Punkte kommen laut Doku 1–3 min verspätet), Funding
Abrechnungszeit + 5 min, Kerzen Schlusszeit. `inserted_at` ist für historische Daten das Importdatum und
taugt **nicht** als Verfügbarkeitszeit; es dient nur im Vorwärts-Protokoll als Kontrolle.

| Falle im vorhandenen Code **[Code]** | Regel |
|---|---|
| `/profiles/daily`, `computeTpo`, `bar_1d`, `fp_1d_*` kennen den ganzen Tag | nur für abgeschlossene Vorsitzungen. `computeTpo(… dataTo)` begrenzt nur die Fehlblockzählung, **nicht die Bars** – Bars vorher abschneiden |
| „naked" im Web = unberührt bis zum letzten geladenen Bar | „unberührt in (Profilende, `S_d`)" |
| Imbalance-Zonen hängen an der Kachel-Zeilengröße | festes R je Symbol, falls je genutzt |
| provisorische Tage werden ≈ 07:45 UTC ersetzt | `state`/`version` mitschreiben; Wiedergabe-Gleichheit (§4.8) |
| Archiv-OI wird laut Doku gerade neu erzeugt (Zeitbezug wechselt) | Datenstand im Export; Zeitbezug der Ratio-Spalten ungeprüft → Ratios nicht verwenden |
| LZ1 liest nur zu `stateTime` | Stichzeitpunkt auf dem 5-min-Raster; Einschwingen W Tage |
| Lücken (Minuten ohne Zeile; 2026-10-27 00:02–00:30) | „unbekannt" statt 0; Sitzung liefert keine Level |

### 6.2 `PointInTimeView`

Plan- und Erkennungsfunktionen bekommen **keinen** Daten- oder Dateizugriff, nur eine Sicht mit festem `asOf`:

```ts
interface PointInTimeView {
  readonly asOf: number;                                // ms UTC
  candles1m(sym, from, to): Promise<Candle[]>;          // o/h/l/c, buyQ, sellQ; nur geschlossene Kerzen < asOf
  openInterest(sym, from, to): Promise<OiPoint[]>;      // ts + 5 min <= asOf
  funding(sym, from, to): Promise<FundingPoint[]>;      // Abrechnungszeit + 5 min <= asOf
  sessionVolume(sym, session): Promise<RowVolume>;      // Volumen je Preiszeile; nur abgeschlossene Sitzungen
  footprint1m(sym, from, to): Promise<FpMinute[]>;      // nur geschlossene Minuten < asOf (B3)
}
type PlanFn = (view: PointInTimeView, sym: SymbolId) => Promise<DayPlan>;
```

Jede Methode wirft bei `to > asOf`. Schnittstelle in `packages/core/src/bias/`; Implementierungen:
Rohdateien (Research-CLI, Mac), DB (Protokoll, VPS), In-Memory (Tests). Durchsetzung über ESLint
`no-restricted-imports` (eine solche Regel gibt es im Repo heute nicht) und ohne `Date.now()`. Der **Plan**
wird mit `asOf = S_d` gerechnet (`P_ref` ist die letzte Kerze davor). Die **Ereignis-Auswertung** ist eine
getrennte Funktion, die die Sitzung Minute für Minute durchläuft und je Schritt nur die Vergangenheit sieht.

### 6.3 Verfälschungstest (Pflicht in der CI)

Für ≈ 50 zufällige `(Symbol, Sitzung)`: Plan auf Originaldaten → `F_a`; alle Datensätze mit Zeit `≥ S_d`
**gelöscht** → `F_b`; alle Datensätze mit Zeit `≥ S_d` **verfälscht** (Preise × 0,5–2, Kauf/Verkauf
vertauscht, OI × 3, Funding-Vorzeichen gedreht, Tagesprofile/Tagesbars ab der laufenden Sitzung durch
Unsinn ersetzt) → `F_c`. Zusicherung: **bitgleich** (Hash des kanonisch serialisierten Plans). Dasselbe
für die Ereignis-Auswertung an zufälligen Minuten `t`. **Leck-Köder:** ein absichtlich verbotener Baustein
(Tageshoch der laufenden Sitzung als Zone) muss an der Sicht mit einer Exception scheitern. Normalisierungen
(Quantile, ATR, z-Werte) sind Funktionen von Daten `< t`.

### 6.4 Einfrieren der LZ1-Parameter

LZ1 ist ein Modell mit unbelegten Annahmen (KONZEPT §13.13). Für Plan, Export und Protokoll genau **eine**
Parametrierung, vorab: `LZ_MODEL`, `LZ_CORE_REVISION`, Rückblick W, Hebelgewichte und **ein**
Halbwertszeit-Wert aus `defaultParams()`; als `lz_params_hash` in jeder Zeile. Keine Änderung anhand von
Ergebnissen. Eine Kalibrierung gegen gemeldete Liquidationen (erst ab 2026-11-30 möglich) ist eine **neue
Version**, bewertet nur im Protokoll – rückwirkend angewandt trüge sie Zukunftswissen in den Backtest.
Vorbehalt: die mmr stammt aus den heutigen Brackets (`updateTime` 2025-08-19 laut Doku).

---

## 7. Architektur im Repo

Grundsatz wie bei `composeBars`: Chart-Ebene, Export, Backtest und Protokoll benutzen **dieselben reinen
Funktionen** aus `packages/core`.

### 7.1 Kernmodul `packages/core/src/bias/` (neu, ohne I/O)

| Datei | Inhalt | Etappe |
|---|---|---|
| `view.ts`, `session.ts` | `PointInTimeView`, Typen, Zeitfehler; Sitzung, `P_ref`, Gültigkeit, ATR | 2a |
| `context.ts` | Kontextmerkmale, Seite, Begründung | 2a |
| `zones.ts`, `scenario.ts` | Level, Band, Zusammenlegen, Annäherungsseite, `L*`; `DayPlan` | 2b |
| `events.ts` | Zustände, Füllung, Invalidierung, Ausgänge, R, MFE/MAE | 2b |
| `absorption.ts` | B1 (2b), B2–B4 (6) – **die** gemeinsame Definition | 2b / 6 |
| `placebo.ts` | Spendertage, Level-Vektor, Markierung | 2b |
| `spec.ts`, `chain.ts` | Spec-Typ, kanonische Serialisierung, `specHash`, `BIAS_CORE_REVISION`; Hash-Kette | 2b / 3 |
| `stats.ts` | Bootstrap über Tage, Block-Permutation, Holm, Reality Check, DSR (rein, mit Startwert) | 2b |
| `label-day.ts` | Nebenkennzahl Tagesprognose | 2b |

**Testkriterien `events.ts`:** je Ausgang eine handkonstruierte Kerzenfolge (`target`, `invalidated`, `stop`,
`time`); Grenzfälle: Hoch genau auf der Bandkante, Hoch = `L*` ohne den zusätzlichen Tick
(`touched_unfilled`), Berührung in Minute 00:04 (`early`) und 00:05 (gültig), `P_ref` genau auf der
Bandkante, Füllung und Notstop in derselben Minute, Invalidierungszählung mit Rücksetzen, Kerze des
Einstiegs zählt nicht, Zeit-Ausstieg 23:58; Eigenschaftstest: Long ist die exakte Spiegelung von Short.
**Testkriterien `absorption.ts`:** je Bedingung (1)–(4) ein Fall, der genau an ihr scheitert; Quantil nur
aus abgeschlossenen Sitzungen; Fenstergrenze `M`; Bestätigung nach Akzeptanz zählt nicht.

### 7.2 Umzug reiner Web-Funktionen nach core

Reiner Umzug **ohne Verhaltensänderung**, je eigener Commit; Web importiert danach aus
`@orderflow/core/browser`; Web-Tests unverändert grün.

| Heute **[Code]** | Ziel | Etappe |
|---|---|---|
| `apps/web/src/lib/tpo/model.ts`: `computeTpo`, `tpoDayStart`, `tpoDayOf`, `blockOf` (+ `isProfileLadderR` aus `profile/model.ts`) | `packages/core/src/tpo/` | 2a |
| `apps/web/src/lib/profile/model.ts`: `firstTouch` | `packages/core/src/profile/` | 6 |
| `apps/web/src/lib/liqzone/model.ts`: `zonesOf`, `topZones` (+ `LQZ_VALLEY`) | `packages/core/src/liqzone/zones.ts` | 6 |
| `apps/web/src/lib/footprint-marks.ts` (Imbalances) | `packages/core/src/footprint/` | nur falls je genutzt |
| Delta-Formeln aus `apps/web/src/lib/stats-grid.ts` (Modul importiert `lightweight-charts`) | neu in `bias/` | 2b |

### 7.3 CLI und Importer

**Neues Workspace `apps/research/`** nach dem Importer-Muster (`node --env-file-if-exists=.env`, `parseArgs`,
Standard Probelauf, `--db` schreibt):

| Unterbefehl | Zweck | Etappe |
|---|---|---|
| `research-prepare --symbol --from --to` | liest Kline- und aggTrades-ZIPs, schreibt Forschungsdateien (Minuten, Volumen je Zeile und Tag) unter `data/research/`, mit Prüfsummen und Volumenabgleich | 1 |
| `bias-export --symbol --from --to --out dir` | Pläne und Ereignisse als JSONL (§7.4) | 2b |
| `bias-backtest --spec … --range dev\|holdout [--unlock-holdout <hash>]` | Kennzahlen, Vergleiche, Intervalle → `result-<spec_hash>-<zeit>.json`; schreibt `bias_trial` | 2b / 4 |
| `bias-plan --db` | schreibt den Tagesplan ins Protokoll; systemd-Timer auf dem VPS kurz nach 00:00 UTC | 3 |
| `bias-events --db`, `bias-verify-chain` | Ereignisse nachtragen; Kette und Wiedergabe-Gleichheit prüfen | 3 |

**Importer:** `importer funding` nach dem Muster `importer oi` (`apps/importer/src/main.ts`), Parser
`packages/core/src/funding/`; Quelle Monatsarchive `fundingRate` von Binance Vision und REST
`/fapi/v1/fundingRate` **[Annahme, vor Bau prüfen]**; Fortschreibung im `book-recorder` neben `oi/`.

### 7.4 Schemata

**`DayPlan`** (Kern-Typ; kanonisch serialisiert = Grundlage von `feature_hash` und Verfälschungstest):

```ts
interface DayPlan {
  sym: string; sessionStart: number; validFrom: number; validTo: number;
  pRef: number; atr: number;                       // Preise in price_unit (ganzzahlig)
  context: { side: 'long' | 'short' | 'neutral'; k4: number;
             shown: { funding3: number | null; zFunding: number | null; k6: number | null; k3: number; k5: number | null } };
  zones: PlanZone[];                               // echte und Placebo-Zonen
  inputs: { lastMinute: number; lastOi: number | null; days: { day: string; state: string; version: number }[] };
}
interface PlanZone {
  no: number; placebo: boolean; donorDay: string | null; overlapsReal: boolean;
  levels: { kind: 'vp_vah' | 'vp_val' | 'tpo_vah' | 'tpo_val' | 'pdh' | 'pdl'; price: number }[];
  bandLo: number; bandHi: number; confluence: number;
  side: 'long' | 'short'; withContext: 'with' | 'against' | 'neutral';
  level: number; stop: number; target: number;     // L*, Notstop N, Ziel (§3.4)
  targets2: { kind: string; price: number }[];     // Strukturziele, ab Etappe 6
}
```

**Tabellen** (Migrationen additiv, Nummern beim Bau; heute ist 0020 die letzte; keine Hypertables):

| Tabelle | Schlüssel | Spalten |
|---|---|---|
| `funding_rate` (+ Manifest wie `oi_day`) | `sym_id, ts` | Satz, `src`, `inserted_at` |
| `bias_plan` | `sym_id, session_day, model_version, zone_no` (0 = Kontext-Zeile) | `planned_at`, `created_at`, `valid_from`, `late`; `spec_hash`, `git_commit`, `core_revision`, `lz_params_hash`; `p_ref`, `atr`; `context`, `k4`, `context_shown` (JSON); `placebo`, `donor_day`, `overlaps_real`, `levels` (JSON), `band_lo`, `band_hi`, `confluence`, `side`, `with_context`, `level`, `stop`, `target`, `targets2` (JSON), `inval_rule`, `confirm_rule`; `inputs` (JSON), `feature_hash`; `prev_hash`, `row_hash` |
| `bias_event` | `sym_id, session_day, model_version, zone_no, variant` (`ref` \| `b1`) | `state` (`undefined`/`early`/`untouched`/`touched_unfilled`/`filled`), `touch_at`, `fill_at`, `confirmed`, `confirm_at`, `entry`, `outcome` (`target`/`invalidated`/`stop`/`time`), `exit_at`, `exit_px`, `r_gross`, `cost_r`, `r_net`, `mfe_atr`, `mae_atr`, `ambiguous`; `extra` (JSON: B2–B4, Buch, Liquidationen); `computed_at`, `core_revision`, `data_versions` (JSON) |
| `bias_trial` | `trial_no` | `spec_hash`, `git_commit`, `range`, `started_at`, Kennzahlen (JSON), Pfad der Ergebnisdatei |
| `bias_trial_day` | `spec_hash, variant, day` | Summe R nach Kosten und Zahl der Ereignisse je Tag – **die Reihe für Reality Check und DSR** (auch für verworfene Varianten) |
| `holdout_access` | `at` | `spec_hash`, `git_commit`, Aufrufzeile |

**`bias-spec-v1.json`** (Felder; kanonisch = sortierte Schlüssel, keine Leerzeichen): `version`, `symbols`,
`session {startUtc, validFromMin, exitMinute}`, `atr {n}`, `warmupDays`, `context {k4Deadzone,
fundingOption}`, `profile {rowUsdt{…}, vaPct, tpoBlockMin}`, `zones {kinds[], bandAtr, merge}`,
`scenario {stopAtr, targetAtr, fillTicks, ambiguous}`, `invalidation {tfMin, n}`, `confirmation {kind,
tfMin, windowMin, quantile, lookbackSessions}`, `placebo {poolDays, draws, seed}`, `costs {…}`,
`hypotheses[]`, `stats {alpha, draws, blockRule, seed}`, `ranges {dev, sample, holdout}`, `lzParamsHash`.

**`bias-export`** schreibt zwei JSONL-Dateien: `plans.jsonl` (eine `DayPlan`-Zeile je Symbol und Sitzung)
und `events.jsonl` (eine Zeile je Zone und Variante mit den Spalten von `bias_event`), dazu `meta.json`
(Spec-Hash, Commit, Revisionen, Datenstand, ausgeschlossene Tage mit Grund).

Rollen: neue Rolle `of_bias` (SELECT auf die Quelltabellen, INSERT auf `bias_plan`, INSERT/UPDATE auf
`bias_event`), `of_api` bekommt SELECT auf die Bias-Tabellen.

### 7.5 API

`apps/api/src/routes/bias.ts` (`registerBiasRoutes` in `app.ts`), Vertrag `docs/BIAS-API.md`:

- `GET /api/v1/bias?sym&from&to` – Pläne mit Ereignissen, Modellversion und Status je Baustein. Liest nur
  `bias_plan`/`bias_event` (ohne Placebo-Zonen); rechnet nichts. Muster der Profil-Route (`guardedRead`,
  `serveVersioned`, ETag).
- `GET /api/v1/bias/report` – Kopfzahlen und Ergebnisdateien, getrennt nach Entwicklung, Holdout, Protokoll.
- `/symbols` meldet die Fähigkeit je Symbol als Feld **`bias`** (Beginn des Protokolls, Modellversion,
  Status), nach dem Muster von `liquidations`/`liqZones` in `apps/api/src/routes/tiles.ts` **[Code]**.

### 7.6 Web

- **Ebene „Plan":** `apps/web/src/lib/bias/model.ts` (rein, getestet) + `layer.ts` (Primitive), registriert
  in `controller.ts`. Band je Zone; Linien nach dem Muster `profile/layer.ts` `line()` (`fillRect` in
  Bitmap-Koordinaten), gestrichelt bis zur Berührung, danach durchgezogen; Marken bei Bestätigung und
  Ausgang; Etikett „Herkunft · SHORT-Szenario · invalidiert: 2 × 30 min über …". URL-Namensraum `bs…`,
  Standard aus. Keine Nutzerzeichnung. Darstellung wie §2.2.
- **Legende** (nicht ausblendbar, solange die Ebene an ist): Kontext mit Begründung, Modellversion,
  „UTC-Sitzung", **Status je Baustein** (Level · Kontext · Bestätigung): „nicht geprüft" → „kein belegter
  Vorteil" / „Tendenz, nicht belegt" → „im Protokoll bestätigt"; dazu der Vorwärts-Stand („seit Start:
  n Ereignisse an x Tagen, mittleres R …, Intervall …"). Nie nur eine Backtest-Zahl.
- **Wortlaut:** „Szenario", „Bereich", „Zielmarke", „invalidiert" – nie „Einstieg", „Signal", „Kaufen".
- **Berichtsseite** (Etappe 6) als eigene Ansicht wie TPO (`view=bias`): liest Ergebnisdateien/Tabellen,
  rechnet nichts; drei getrennte Abschnitte Entwicklung / Holdout / Protokoll; Kopfzeile Modellversion ·
  Versuch k von N · Ereignisse n an d Tagen · mittleres R [Intervall] · H1/H2/H3 je mit Urteil; Diagramme:
  kumuliertes R mit Placebo-Fächer, Ausgänge je Zonentyp, mit/gegen/neutral, MFE/MAE, Empfindlichkeiten,
  Datenqualität.
- **Feste Warnhinweise:** „Bei n Ereignissen an d Tagen ist ein Vorteil erst ab etwa X R erkennbar"
  (dynamisch); „Versuch k"; „BTC und ETH sind keine zwei Bestätigungen"; „Für Market-Profile-Level gibt
  es keine begutachtete Evidenz"; „Slippage ist eine Annahme"; „LZ1 ist ein Modell"; „Keine Anlageberatung".

### 7.7 Verträglichkeit alt/neu

Wie in den bisherigen Etappen (KONZEPT §13.11): alter Client/neuer Server unverändert; der neue Client
zeigt den Schalter nur, wenn `/symbols` das Feld `bias` meldet; Migrationen additiv mit `down`, Reihenfolge
Migration → API → Web; Umzüge ändern keine Ausgabe; `bias-plan` ist ein eigener Prozess mit eigener Rolle;
laufende Dienste und bestehende Tabellen bleiben unberührt.

---

## 8. Etappenplan

Aufwand in Personentagen (PT), eine Person mit KI-Unterstützung – **grobe Schätzung dieses Konzepts** (nur
P7 stammt aus KONZEPT §8). Nach jeder Etappe unabhängiges Review durch einen separaten Agenten.

### 8.1 Etappen

| Etappe | Inhalt | Go-Kriterium | Bei No-go | PT |
|---|---|---|---|---|
| **BIAS-0 Entscheidungen + Registrierung** | E1–E13; `PREREG-v1.md`, `bias-spec-v1.json`; Datenumfang **in der DB und im Rohdatenarchiv verifizieren** | Spec committet, bevor irgendeine Kennzahl gerechnet wurde | – | 1–2 |
| **BIAS-1 Daten** | `importer funding` + Fortschreibung + Migration; Rohdateien bis heute nachladen (`importer download`); `research-prepare` (Wege 1 und 2, §5.2) mit dem Minutenabgleich des Importers | Funding lückenlos, Intervall geprüft; Rohdateien bis zum Vortag vorhanden; Forschungsdateien mit Prüfsummen; Minutenklassen je Tag, ausgeschlossene Tage mit Grund; Wirkung der Tail-Fills auf VAH/VAL an den Stichprobentagen beziffert | Tage ausschließen; ist VP aus Rohdateien unbrauchbar: E2 auf (a) nur TPO zurückfallen und das registrieren | 4–6 |
| **BIAS-2a Kern I** | `view.ts`, `session.ts`, `context.ts`; Umzug `computeTpo`; drei Sicht-Implementierungen; Verfälschungstest, Leck-Köder | Tests grün; Umzug ohne Ausgabeänderung | Fehler beheben | 3–4 |
| **BIAS-2b Kern II** | Zonen, Szenario, Ereignisse, B1, Placebo, `stats.ts`, Spec/Hash, `bias-export`, `bias-backtest` mit `bias_trial`/`bias_trial_day`/`holdout_access` | Testkriterien §7.1 grün; Irrfahrt ≈ 0 R und echte = Placebo; auf der Technik-Stichprobe (10 Tage): **VP-Level aus der Rohdatei = VP-Level aus `fp_1d_b100` an allen 10 Tagen**, Pläne und Ereignisse beider Sichten identisch, dieselben Tage ausgeschlossen. Geprüft wird dort nur Gleichheit; **es wird keine R-Kennzahl ausgegeben**, auch nicht für die Stichprobe | Fehler beheben | 5–8 |
| **BIAS-3 Protokoll + Plan-Ebene v0** | `bias_plan`/`bias_event`, Timer, Hash-Kette, Wiedergabe-Gleichheit; API, `/symbols`-Feld, Ebene mit Zonen und Szenario-Linien, Legende mit Status „nicht geprüft" | Protokoll < 2 % fehlend/verspätet, Kette geprüft; Anzeige = Protokoll; alt/neu verträglich | Betriebsfehler beheben; fehlende Tage bleiben fehlend | 6–9 |
| **BIAS-4 Auswertung (Entwicklung)** | **4a Zählungen ohne Wertung:** Ereignisse je Tag und Zonentyp, Füll- und Bestätigungsquote, ATR, Kosten in R, `σ_R` und Ausgangsanteile **nur an Placebo-Zonen**, ρ der Coins, Anteil neutraler Tage und mittlere Lauflänge der Kontextseite (→ Blocklänge `b`, §4.2), Konfluenzrate, Breite zusammengelegter Zonen und Anteil mit vergrößertem Notstop (§3.3) → Power-Tabelle §5.3 mit echten Zahlen. **4b:** H1–H3, Zweitgrößen, Empfindlichkeiten | 4a: ≥ ≈ 150 Ereignistage, sonst sind die Kriterien nicht anwendbar. 4b: Entwicklungskriterium §4.5 je Baustein; wer besteht, geht in BIAS-5 und bleibt bis dahin „nicht geprüft" | je Baustein eine registrierte v2; danach Status „kein belegter Vorteil" | 2–3 |
| **BIAS-5 Holdout** | eingefrorene Version, einmalig, für die Bausteine, die das Entwicklungskriterium bestanden haben | Verträglichkeitsprüfung §4.6 → erst jetzt Status „Tendenz, nicht belegt" | Status „kein belegter Vorteil"; kein weiteres Anpassen auf dieser Historie | 0,5–1 |
| **BIAS-6 Stufe 2 + Bericht** | Strukturziele (nächstes Level, naked Level, LZ1) je mit Placebo-Ziel; Umzug `firstTouch`/`zonesOf`; B2/B3 explorativ; Berichtsseite | eigene Registrierung; Strukturziel häufiger erreicht als Placebo-Ziel (p < 0,05); positiv bei doppelter Slippage; DSR ≥ 0,95 | Zielmarken bleiben als „nicht geprüft"/„kein belegter Vorteil" beschriftet | 6–9 |
| **BIAS-7 Stichtage** | Auswertung des Protokolls nach 180 und 365 Ereignistagen | registriertes Kriterium | Status zurückstufen | je 0,5–1 |
| *P7 (unabhängig)* | Historien-Reparatur laut KONZEPT §8 | wie dort | – | 6–10 |

Summe ohne P7 und Stichtage ≈ 28–42 PT; bis zur ersten Anzeige im Chart (BIAS-0 bis BIAS-3) ≈ 19–29 PT.
Das ist **Aufwand, nicht Kalenderzeit**: BIAS-1 läuft neben BIAS-2a/2b, BIAS-4 neben BIAS-3.

### 8.2 Abhängigkeiten

```
BIAS-0 ─┬─► BIAS-2a ──► BIAS-2b ─┬─► BIAS-3 (Protokoll + Plan-Ebene v0) ───────────────► BIAS-7
        │                        │         ▲ Funding aus BIAS-1 (nur für die Anzeige)
        └─► BIAS-1 ──────────────┴─► BIAS-4 ──► BIAS-5 ──► BIAS-6
```

- **BIAS-3 hängt nicht am Backtest.** Protokoll und Anzeige starten, sobald der Kern steht – vor jedem
  Ergebnis. Das ist der sauberste Fall: ein Plan, geschrieben, bevor irgendjemand eine Kennzahl kannte.
- BIAS-1 und BIAS-2a/2b laufen parallel; BIAS-4 braucht beide. BIAS-3 und BIAS-4 laufen parallel.
- Das Protokoll rechnet auf dem VPS aus der DB (VP-Level aus `fp_1d_b100`), der Backtest auf dem Mac aus
  den Rohdateien; die Technik-Stichprobe in BIAS-2b belegt, dass beide Wege denselben Plan liefern.
- Die Ebene zeigt Pläne **ab Protokollstart**. Rückgerechnete Pläne für den Holdout-Zeitraum werden vor
  BIAS-5 nicht angezeigt (§4.6); die Zeit vor 2026-06-10 ist im Chart ohnehin nicht vorhanden.

### 8.3 Was der Status bewirkt

Die Ebene existiert ab BIAS-3 unabhängig von jedem Ergebnis. Der Status je Baustein steuert nur:

| Status | Darstellung |
|---|---|
| nicht geprüft | alles gleich gewichtet, Linien dünn; Legende „nicht geprüft". Gilt auch für Bausteine, die die Entwicklung bestanden haben, bis der Holdout gelaufen ist |
| kein belegter Vorteil | unverändert sichtbar; Legende nennt Zahl und Intervall. Für den Kontext heißt das: Szenarien mit und gegen Kontext werden **gleich** dargestellt; für die Bestätigung: Marke bleibt, ohne Hervorhebung |
| Tendenz, nicht belegt (frühestens nach bestandenem BIAS-5) | Hervorhebung (Szenarien mit Kontext kräftiger; bestätigte Szenarien markiert); Legende nennt Zahl und Intervall |
| im Protokoll bestätigt | wie „Tendenz", Legende entsprechend – frühestens nach einem Stichtag |

**Nicht tun:** auf derselben Historie mit neuen Zonen, Bestätigungen oder Invalidierungen weitersuchen, bis
etwas „funktioniert". Neue Ideen gehen als neue Version in den Schattenbetrieb des Protokolls.

---

## 9. Ehrliche Erwartung

- **Effektgröße:** Der am besten dokumentierte Intraday-Richtungseffekt hat ein prädiktives R² von
  ≈ 1,6 % (Gao et al., S&P-500-ETF), umgerechnet ≈ 53–54 % Trefferquote. Realistisch sind **53–55 %**,
  also 0,06–0,10 R brutto je Ereignis – nicht 60–70 %. Praktiker-Quoten von 70–80 % beziehen sich auf
  Ereignisse mit hoher Basisrate oder halten der Nachrechnung nicht stand.
- **Für Level und Absorption** gibt es keinen belegten Effekt, an dem man sich orientieren könnte. Die
  ehrliche Ausgangsvermutung ist „nicht besser als Placebo".
- **Kosten** liegen in derselben Größenordnung wie ein realistischer Bruttovorteil (§4.7).
- **Wahrscheinlichstes Ergebnis:** je Baustein „mit Zufall vereinbar". Nachweisbar sind nach §5.3 erst
  ≈ 0,15–0,24 R (Level) bzw. ≈ 0,41–0,75 R Differenz (Kontext), gerechnet auf 465 Entwicklungstage. Ein *nachgewiesener* großer Vorteil wäre
  eher überschätzt oder ein Leck.
- **Was man trotzdem bekommt:** ab BIAS-3 einen täglichen Plan mit sauber definierten Zonen, Szenarien und
  Invalidierungen; eine Prüf-Infrastruktur (Zeitschnitt, Verfälschungstest, Placebo, Versuchszähler); ein
  Protokoll, das mit jedem Tag wertvoller wird; Klarheit, welche verbreiteten Kriterien hier nichts tragen.
- **Grenzen:** wenige Marktphasen; BTC und ETH fast eine Stichprobe; abhängige Ereignisse; Bausteine aus
  Literatur und Praxis über genau diese Märkte (vorselektiert); der Holdout-Zeitraum ist dem Nutzer
  bekannt; Regime-A-Volumen ungeprüft; Slippage und Limit-Füllungen sind Annahmen; LZ1 ist ein Modell.
- **Analysewerkzeug, keine Anlageempfehlung.** Ergebnisse der Vergangenheit sagen nichts Sicheres über die
  Zukunft. Die Software handelt nicht und gibt keine Handlungsanweisung.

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
lag sie bei 97, ist der Tag weder Treffer noch Fehler, sondern „nicht erreicht". Beide bleiben als
Nebenkennzahl für den Kontext (§4.4), B mit symmetrisch 1,0 × ATR.

## C. Power für Trefferquoten (aus der Methodik-Vorarbeit, **[gerechnet]**)

Nur für die Nebenkennzahl und zur Einordnung; die Hauptkennzahl ist R (§5.3). Test gegen 50 %, zweiseitig 5 %.

| n | 95-%-Intervall ± | wahre Quote für 80 % Power | bei 10 Tests (Bonferroni) |
|---:|---:|---:|---:|
| 150 | 8,0 Pp | 61,3 % | 64,7 % |
| 350 | 5,2 Pp | 57,5 % | 59,7 % |
| 700 | 3,7 Pp | 55,3 % | 56,9 % |
| 1400 | 2,6 Pp | 53,7 % | 54,9 % |

Bei wahrer Quote 53 % und n = 350 schlägt der Test nur in 20 % der Fälle an, bei 55 % in 46 %. Benötigtes n
für 80 % Power: 55 % → 783, 53 % → 2 178. Für die Tagesprognose im reinen Vorwärts-Protokoll (50 % neutrale
Tage, zwei Coins mit Faktor 1,05–1,25) wären 783 Fälle **3,4–4,1 Jahre**.

## D. Widersprüche der Vorarbeiten und ihre Auflösung

| Thema | Vorarbeiten | Auflösung |
|---|---|---|
| Primärgröße | Vorzeichen bis Sitzungsende primär, Schranken sekundär | keine von beiden ist Hauptwertung; Ereignis (E1) |
| BTC/ETH-Korrelation | 0,8–0,9 (Merkmale) gegen 0,6 (Methodik) | verschiedene Größen: Tagesrenditen gegen Ergebnis-Indikatoren. Wird gemessen; Bootstrap über Tage; geplant mit „eine Stichprobe" |
| Stop/Ziel | 1,0/1,0 ATR · 0,5 ATR symmetrisch · 0,5/1,0 ATR | Zonen-Szenario 0,5/0,5 symmetrisch (E8); 1,0/1,0 nur Nebenkennzahl; asymmetrisch erst Stufe 2 |
| Entscheidungszeitpunkt | T0 primär (Methodik) gegen beste Evidenz erst nach der ersten Stunde (Merkmale) | Plan zu T0, weil Zonen früher erreicht werden; Update nach der IB als spätere Version (E12) |
| Kombination | Votum ±1 je Merkmal gegen stetiger z-Score | v1 hat nur ein Merkmal mit festem Vorzeichen (Trend); alles andere wird angezeigt und explorativ gewertet |
| Holdout/Stichtage | Entwicklung bis 2026-06-30, Holdout ab 2026-07-01, 700 Tage in der DB unterstellt | Regime-Schnitt, Rechnung aus Rohdateien, Technik-Stichprobe ausgenommen (§4.6); Stichtage in Ereignistagen |
| „Volumenprofil nur mit P7" (Fassung 1 dieses Konzepts) | – | zu streng; Weg 2 in §5.2 |

## E. Verworfen oder nur explorativ

| Kriterium | Status | Grund |
|---|---|---|
| 80-%-Regel als Regel | verworfen; ihr Kern („Akzeptanz") lebt in §3.5 | einzige Auswertung mit Basisrate zeigt keinen Vorteil; selten; Definition schwankt |
| Opening Types | verworfen | qualitativ, viele Schwellen |
| IB-Ausbruch, Erststunden-Rendite | spätere Version (Update nach der IB) | erst nach 01:00 UTC bekannt; Erststunden-Rendite ist das einzige für Bitcoin **belegte** Richtungsmerkmal (Shen et al.; Wen et al. finden auch Reversal) |
| Poor High/Low, Single Prints, Excess | Anzeige unschädlich; kein Baustein | hängt an der Zeilengröße; ohne Zeithorizont nicht falsifizierbar |
| TPO-Zählung über/unter POC | verworfen | widersprüchliche Deutung, kein Test |
| Stacked Imbalances | explorativ | ≥ 4 freie Parameter, hängt an der Kachel-Zeilengröße |
| Big Trades | explorativ | Schwelle frei; unterhalb `big_floor_n` nicht rekonstruierbar |
| Long/Short-Ratios | nicht verwendet | nur Anekdoten; Zeitbezug der Spalten ungeprüft; live erst am Folgetag |
| BTC/ETH-Gleichlauf, Wochentag | verworfen | dasselbe Signal doppelt; Befunde nicht beständig |
| Gemeldete Liquidationen, Buch-Imbalance | nur Vorwärtsaufzeichnung | Daten erst seit 2026-11-30 |

## F. Nicht verifiziert

- **Datenumfang** in der DB und im Rohdatenarchiv (Beginn, Tage je Coin, Lücken): nur aus der Doku; erste
  Aufgabe in BIAS-0.
- **Ereignisraten**, Füll- und Bestätigungsquote, Anteil neutraler Tage, `σ_R`, ATR in Prozent, Anteil
  mehrdeutiger Minuten, Korrelation der Coins: ungemessen (BIAS-4a). §5.3 ist eine Szenariorechnung.
- **Wirkung der Tail-Fills auf VAH/VAL** und Laufzeit von `research-prepare`: Annahme; wird in BIAS-1 gemessen.
- **Binance-Angaben:** Funding-Archiv/-Endpunkt, Gebührensätze, 8-h-Intervall im ganzen Zeitraum.
- **Abweichung Rohdatei-Sicht gegen DB-Sicht** (Klines gegen `bar_1m`): wird erst an der Technik-Stichprobe
  geprüft.
- **Fehlalarmrate des Holdout-Kriteriums** (25–50 %): Größenordnung aus dem Review, nicht simuliert.
- **Etappe „Absorptions-Marker":** im Repo nicht beschrieben; Bezug in §3.6 allgemein gehalten.
- **Aufbewahrung von `book_1m`:** offene Projektentscheidung (Platte reicht laut Messung vom 2026-12-01 bis
  etwa April 2027); das Konzept hängt nach E13 nicht mehr daran, weil die Kennzahlen ins Protokoll gehen.
- **Neutral-Anteil und Lauflänge der Kontextseite:** geschätzt (50–60 %), nicht gemessen; bestimmt die
  Power von H2 und die Blocklänge.
- **Literatur:** siehe Kennzeichnung in Anhang G; Volltexte von Shen et al. und Wen et al. in der Vorarbeit
  nur über Abstract/Repositoriumseintrag geprüft.
- **Aufwandsschätzungen** in §8 sind grob.
- Im Code bestätigt (eigene Stichproben und unabhängiges Review): `oi_5m`/`oi_day` (0020; `inserted_at` =
  zuletzt geschrieben), `kline_1m.taker_buy`, `bar_1m.d_from_*` je Minute (0004), kein Funding im Repo,
  `value-area.ts` in core, `computeTpo`/`firstTouch`/`zonesOf`/`imbalanceFlags` in `apps/web`,
  `stats-grid.ts` importiert `lightweight-charts`, Importer ohne Kline-only-Befehl, `/symbols`-Felder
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
- Binance: Gebührenübersicht USDⓈ-M Futures, https://www.binance.com/en/fee/futureFee – Sätze (ungeprüft).

Vorarbeiten und Review zu diesem Konzept (nicht im Repo): Code-/Dateninventar, Merkmalsbewertung,
Backtest-Methodik, unabhängiges Review der Fassung 1; alle Stand 2026-12-02.
