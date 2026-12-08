# CVD-Divergenz am Level – Konzept und Rechenregel (Schritt 1)

Stand 2026-12-08, Fassung 2 (nach unabhängigem Review). Schritt 1 = exakte Regel als reine Funktion
(`packages/core/src/cvd-div/`) und reine Häufigkeits-Auszählung (`apps/research/src/cvd-div-count.ts`). Noch **keine**
API, **keine** Marker im Chart, **keine** Prüfung der Aussagekraft. Grundlage: Recherche „CVD-Unterfläche mit
Divergenz-Erkennung" (Abschnitte B, C, E) und die Entscheidungen des Nutzers: Erkennung als **Zweittest am Level**;
Levels wie der Refill-Ortsfilter; verworfene Marker bleiben blass sichtbar; **erst messen, dann anzeigen**.

Es ist eine **Beobachtung**, kein Signal.

## 1. Kurzfassung in Alltagssprache

Der Chart achtet nur auf wenige Preise: Vortageshoch und -tief und die Ränder des Vortags-Wertebereichs (VAH, VAL).
Um jeden liegt ein schmales Band (± 5 Basispunkte, bei BTC um 92 000 also ± 46 USDT). Wer will, kann zusätzlich das
Hoch/Tief der letzten vier Stunden zuschalten (standardmäßig aus, §3).

1. **Test:** Der Kurs läuft das Band an. Vorher muss er klar weg gewesen sein (Band plus eine normale Minutenspanne),
   sonst zählt Zappeln im Band nicht. Erst wenn eine Minute wieder klar abseits schließt, ist der Test vorbei; sein
   höchster Punkt wird gemerkt.
2. **Zweittest:** Läuft der Kurs dasselbe Level am selben Tag wieder an (frühestens 15 Minuten, spätestens 4 Stunden
   nach dem ersten Hoch), wird verglichen: Wie viel wurde seit dem ersten Hoch netto gekauft oder verkauft – gemessen
   am dazwischen gehandelten Volumen?
3. **Marker:** „Preis wieder oben (mindestens fast so hoch wie beim ersten Mal), aber netto verkauft" (bei Tiefs
   gespiegelt). Der Marker erscheint **vorläufig** zum Minutenschluss. Ab dann ist er eingefroren.
4. **Entscheidung:** Vom Schlusskurs bei „vorläufig" aus wird abgewartet, ob der Kurs zuerst um **drei normale
   Minutenspannen** zurückkommt (**bestätigt**) oder um drei Minutenspannen weiterläuft (**verworfen**). Passiert
   beides nicht binnen 60 Minuten: **abgelaufen**. Bei einer Datenlücke: **keine Aussage**. Nichts verschwindet.

Ehrlich dazu:

- **„Bestätigt" ist kein Treffer.** Es heißt nur: der Kurs ist nach dem Marker zuerst ein Stück in Umkehrrichtung
  gelaufen. Ob das öfter passiert als ohne Divergenz, ist **ungeprüft**; der Chart bildet daraus deshalb keine Quote.
- **Das 4-h-Hoch/-Tief ist oft nur ein gewöhnliches Doppelhoch** (das letzte Hoch ist automatisch das 4-h-Hoch) –
  genau die Schwunghoch-Divergenz, die du nicht wolltest. Deshalb ist diese Gruppe aus und nur unter strengen
  Bedingungen zulässig (Extrem mindestens 60 min alt und nicht vom ersten Test selbst gesetzt).
- **Es ist selten.** Mit den Vortags-Levels allein gibt es im Mittel etwa **einen Marker am Tag**, an rund der Hälfte
  der Tage keinen (§9).

## 2. Bezeichnungen und Daten

- Alles auf **1-min-Kerzen** (unabhängig vom Chart-Zeitrahmen). Kerze i: Beginn tᵢ, Hoch hᵢ, Tief lᵢ, Schluss cᵢ,
  Kauf bᵢ, Verkauf sᵢ (Taker-Mengen in Lots). Delta dᵢ = bᵢ − sᵢ, Volumen vᵢ = bᵢ + sᵢ.
- **Taker-Seite und Delta identisch zur CVD-Linie im Chart:** `apps/web/src/lib/cvd.ts` summiert `BarItem.b − BarItem.s`
  (= `buyQ − sellQ` von `bar_1m`); `buyQ/sellQ` entstehen aus `is_buyer_maker` der aggTrades
  (`packages/core/src/aggregation/bar.ts`). Die Forschungsbasis führt dieselben Spalten (`agg.buy`, `agg.sell`).
- Die Regel braucht **keinen CVD-Anker**: verglichen wird nur die Summe ΔC = Σ dᵢ zwischen zwei Zeitpunkten.
- **Entscheidungszeitpunkt** ist immer der Schluss einer Kerze (tᵢ + 60 s). Benutzt werden nur Kerzen mit Beginn ≤ tᵢ.
- **ATR(i)** („normale Minutenspanne") = Mittel von (h − l) über die vorhandenen 1-min-Kerzen mit Beginn in
  [tᵢ − 60 min, tᵢ − 1 min] (ohne Kerze i; wie `docs/REFILL-KALIBRIERUNG.md` §3). Weniger als 30 Kerzen darin → ATR
  unbekannt → an dieser Kerze keine Tests (§6).
- Preise in den Ganzzahl-Einheiten des Symbols (price_unit), Mengen in Lots – wie `bar_1m`.

## 3. Levels: was ist wann bekannt

| Gruppe | Level | Definition | bekannt ab | Rechenvorschrift |
|---|---|---|---|---|
| Vortag (Standard an) | `pdh`, `pdl` | Hoch/Tief aller 1-min-Kerzen des UTC-Vortags | 00:00 UTC | wie `queryRefillLevels` (`apps/api/src/routes/refills.ts`) |
| Vortag (Standard an) | `vah`, `val` | Tagesprofil des UTC-Vortags (`fp_1d_b100`), VA 70 %, Zeilenmitte, gerundet | 00:00 UTC | dieselbe Funktion `vpLevelPrices` (`packages/core/src/lab/zones.ts`) |
| 4 h (Standard **aus**) | `hi4`, `lo4` | Hoch/Tief der 1-min-Kerzen mit Beginn in [tᵢ − 240 min, tᵢ − 1 min] | ab Beginn von Kerze i | wie `queryRefillExtremes`; volles Fenster ohne Lücke verlangt |

Umsetzung: `dayLevelsFromPrev` (`levels.ts`); das 4-h-Extrem rechnet der Kern selbst. Abweichungen vom
Refill-Ortsfilter (bewusst, klein): Band relativ zum **Level** (w = L · 5 / 10 000); je Level zwei Seiten.

**Seiten.** Jedes Vortags-Level wird von beiden Seiten geführt: `up` = von unten angelaufen (verglichen werden Hochs),
`down` = von oben angelaufen (verglichen werden Tiefs). `hi4` nur `up`, `lo4` nur `down`. Je (Level, Seite) ein
unabhängiger Tracker. Im Folgenden Seite `up`; `down` exakt gespiegelt (Hoch ↔ Tief, ≥ ↔ ≤, + ↔ −).

## 4. Regel (Seite `up`, Level L, w = L · bandBp / 10 000, D = sepAtr · ATR)

**4.1 Scharfschalten.** Ein Tracker ist scharf, sobald eine Kerze mit c ≤ L − w − D schließt. Neue Tracker (00:00
UTC, nach Lücke) sind nicht scharf. 4-h-Gruppe: sinkt das Level unter das Level beim Scharfschalten (altes Hoch aus
dem Fenster gefallen), wird neu geprüft (bleibt scharf nur, wenn der Kurs auch zum neuen Level klar weg ist).

**4.2 Test.** Scharfer Tracker ohne laufenden Test und h ≥ L − w → Test beginnt. Extrem P = laufendes Maximum von h,
e = erste Kerze, die P erreicht; gemerkt werden die kumulierten Summen Σd, Σv am Schluss von e. L und w zu
Testbeginn festgehalten.

**4.3 Durchbruch statt Test (nur feste Levels).** Liegt P mehr als w + 1 ATR über L, ist es ein Durchbruch: kein
Marker, kein Vergleichspunkt.

**4.4 Abschluss.** Erster Schluss c ≤ L − w − D beendet den Test; er wird zum „letzten abgeschlossenen Test"
(außer bei Durchbruch). Ein Test ohne Abschluss bleibt offen; solange gibt es keinen neuen Test.

**4.5 Zweittest.** Beginnt ein Test und gibt es einen letzten abgeschlossenen Test (P₁, e₁) desselben Trackers mit
**15 min** ≤ t(Beginn) − t(e₁) ≤ 240 min, ist er ein **Zweittest**. 4-h-Gruppe zusätzlich: das 4-h-Extrem beim Beginn
des Zweittests muss **mindestens 60 min alt** sein (jüngste Kerze, die es setzt) und darf **nicht im ersten Test**
(Beginn bis Abschluss) gesetzt worden sein – sonst ist es eine gewöhnliche Schwunghoch-Divergenz. `maxAgeMin` darf
`extWindowMin` nicht überschreiten (im Code geprüft).

**4.6 Maß.** An jedem neuen Extrem (P₂, e₂) des Zweittests mit t(e₂) − t(e₁) ≤ 240 min, solange noch kein Marker:
ΔC = Σ dᵢ über (e₁, e₂], V = Σ vᵢ, r = ΔC / V. CVD jeweils am Kerzenschluss.

**4.7 Art.** Version 1 kennt nur **Art A „Preis wieder dort, CVD dagegen"**: P₂ ≥ P₁ − ε und r ≤ −q (ε = 0,25 ATR).
Je Zweittest höchstens ein Marker.
**Art B „CVD weiter, Preis nicht" ist bewusst zurückgestellt**: sie überschneidet sich mit Refill/Absorption und war
in Fassung 1 meist schon bei der ersten Berührung des Bandes erfüllt (der Rückweg ins Band ist typischerweise
netto gekauft), beschrieb also eher „Kurs läuft das Level wieder an". Code-Pfad entfernt.

**4.8 Zustände** (nur am Kerzenschluss; monoton: vorläufig → genau ein Endzustand). Beim „vorläufig" werden
**Schlusskurs c₀ und ATR₀ eingefroren**, x = k · ATR₀ (k = `decideAtr`). P₂, ΔC, V, r werden danach **nicht mehr
nachgezogen**.

| Zustand | Bedingung (Seite `up`) | Zeitpunkt |
|---|---|---|
| **vorläufig** | Art A an einem neuen Extrem des Zweittests erstmals erfüllt | Schluss dieser Kerze |
| **bestätigt** | erster Schluss c ≤ c₀ − x (Umkehrrichtung) | Schluss, frühestens die nächste Kerze |
| **verworfen** | erster Schluss c ≥ c₀ + x (Durchbruchrichtung) | Schluss, frühestens die nächste Kerze |
| **abgelaufen** | 60 min nach „vorläufig" keines von beiden | Schluss |
| **keine Aussage** | Datenlücke vor einer Entscheidung | Beginn der ersten Kerze nach der Lücke |

Gezählt wird nur der **Schluss**: eine Minute, deren Docht beide Schranken berührt, entscheidet nichts. Symmetrisch,
„was zuerst". Ein offener Marker läuft über die Tagesgrenze weiter.

**Darstellung (für Schritt 2 festgelegt):** Aus bestätigt/verworfen wird **keine Quote** gebildet – weder in der
Legende noch im Tooltip. Jede Bestätigung über eine Kursbewegung ist bereits ein Stück Ergebnis; „bestätigt gegen
verworfen" ist kein Beleg. Eine spätere Prüfung (M2) misst ab einem festgelegten Zeitpunkt und dessen Kurs mit
Kontrollen, nicht über diese Zustände.

**4.9 Mehrere Levels gleichzeitig.** Jeder Tracker rechnet für sich. Für die Anzeige zusammenfassen: gleiche Seite,
gleiche Minute „vorläufig" = ein Marker, Tooltip nennt alle Levels.

## 5. Durchgerechnetes Beispiel (Zahlen erfunden)

BTC, pdh = 92 000 USDT, Band w = 46 → 91 954 … 92 046. ATR = 40, also D = 40, ε = 10. q = 5 %, k = 3.

| Kerze (UTC) | Was passiert | Regel | Ergebnis |
|---|---|---|---|
| 14:00 | Schluss 91 900 | ≤ 91 954 − 40 = 91 914 | Tracker `pdh/up` scharf |
| 14:02 | Hoch 92 020 | ≥ 91 954; ≤ 92 046 + 40 (kein Durchbruch) | Test 1, P₁ = 92 020, e₁ = 14:02 |
| 14:05 | Schluss 91 905 | ≤ 91 914 | Test 1 abgeschlossen |
| 14:31 | Hoch 92 035, Schluss 92 010 | 29 min nach e₁ (15 … 240) | Zweittest. 14:03 … 14:31: Σ Delta −230 BTC, Σ Volumen 4 000 BTC → r = −5,75 %; 92 035 ≥ 92 020 − 10 → **vorläufig um 14:32:00**. Eingefroren: c₀ = 92 010, ATR₀ = 40, x = 120 → Schranken 91 890 / 92 130 |
| 14:33 | neues Hoch 92 060, netto gekauft | – | ändert nichts (eingefroren) |
| 14:44, Fall 1 | Schluss 91 885 | ≤ 91 890 | **bestätigt** um 14:45:00 (13 min) |
| 14:39, Fall 2 | Schluss 92 140 | ≥ 92 130 | **verworfen** um 14:40:00 |
| 15:31, Fall 3 | kein Schluss jenseits einer Schranke | 60 min | **abgelaufen** um 15:32:00 |

Mit q = 8 % gäbe es hier keinen Marker; der Zweittest würde gezählt.

## 6. Datenlücken, fehlende Daten, Tagesgrenze

- **Lücke** = zwischen zwei gefütterten Kerzen fehlt mindestens eine Minute. Dann: alle offenen Marker → „keine
  Aussage", alle Tests abgebrochen und vergessen, Tracker neu (nicht scharf), ATR-/4-h-Fenster und Summen neu; die
  4-h-Gruppe ist danach 4 h lang aus (volles Fenster verlangt), Tests brauchen wieder 30 Kerzen für die ATR.
  Begründung: ΔC über eine Lücke ist unbekannt.
- **Leere Minute ≠ Datenlücke:** Bei BTC/ETH kommen Minuten ohne Handel praktisch nicht vor (im gezählten Zeitraum 0
  Lücken). Für dünn gehandelte Coins würde jede leere Minute alles zurücksetzen; vor einer Ausweitung muss die Eingabe
  leere Minuten (Handel = 0, bekannt) von fehlenden Daten unterscheiden.
- **ATR unbekannt:** an dieser Kerze keine Tests; offene Marker werden davon nicht berührt (Schranken eingefroren).
- **Kein Vortag:** keine Vortags-Level an diesem Tag.
- **Tagesgrenze 00:00 UTC:** **alle** Tracker beginnen neu (auch die 4-h-Gruppe; Tests über Mitternacht werden
  abgeschnitten, `test_cut`), offene Marker laufen weiter. Die Chart-Sitzungsgrenze wird nicht benutzt.

## 7. Parameter (Startwerte = `DIV_DEFAULTS`, `packages/core/src/cvd-div/types.ts`)

| Regler | Name | Startwert | Herkunft |
|---|---|---|---|
| halbe Bandbreite | `bandBp` | 5 Bp | wie Refill-Ortsfilter |
| Mindestanteil q | `q` | **5 %** | nach Häufigkeit (§9), Regler 3 / 5 / 8 % |
| „klar weg" | `sepAtr` | **1 ATR** | nach Häufigkeit (§9), Regler 1 / 2 / 3 |
| Entscheidungsabstand k | `decideAtr` | **3 ATR₀** | nach Verweildauer (§9.2) |
| Höchstdauer bis „abgelaufen" | `expireMin` | 60 min | Festlegung Koordinator |
| Durchbruch statt Test | `breakAtr` | 1 ATR | Fassung 1 |
| Toleranz „gleich hoch" | `epsAtr` | 0,25 ATR | Recherche |
| Mindestabstand der Tests | `minSepMin` | **15 min** | Festlegung Koordinator |
| Höchstabstand der Tests | `maxAgeMin` | 240 min (≤ `extWindowMin`) | Recherche |
| ATR-Fenster / Mindestkerzen | `atrWindowMin`, `atrMinBars` | 60 min / 30 | wie REFILL-KALIBRIERUNG |
| Fenster 4-h-Extrem / Mindestalter | `extWindowMin`, `extMinAgeMin` | 240 min / **60 min** | Festlegung Koordinator |
| Levels | `levels` | **pdh, pdl, vah, val** (4-h-Gruppe aus) | Festlegung Koordinator |

### 7.1 Protokoll der Festlegungen (Fassung 2)

Vom Koordinator **vorab und ohne Blick auf Erfolgsquoten** festgelegt, nach dem Review von Fassung 1:
B1 eingefrorene, symmetrische Entscheidung (c₀ ± k · ATR₀, Höchstdauer), k **nur nach der Verweildauer** wählen
(Ziel: Entscheidung typischerweise nach 10–30 min; Kandidaten 2, 3, 4), Anteil bestätigt/verworfen wird nicht als
Zahl ausgegeben, keine Quote in der Anzeige; S1 4-h-Gruppe aus, mit Mindestalter 60 min und „nicht vom ersten Test
gesetzt"; S2 Art B zurückgestellt; S3 Mindestabstand 15 min; S4 neu zählen und Empfehlung neu ableiten; S5 fester
Startpunkt. Vom Bearbeiter danach gewählt, ausschließlich nach Verweildauer bzw. Anzahl: k = 3, q = 5 %, sepAtr = 1
(§9). Die Zählung gibt keine Aufteilung bestätigt/verworfen aus (`cvd-div-count.ts`).

## 8. Rechenkern, fester Startpunkt, Auszählung

- **Kern** `@orderflow/core/cvd-div`: `stepDivergence(state, kerze, level) → { state, events }` (rein),
  `DivergenceRunner`, `runDivergence`, `divCalcStart`. Ereignisse: `test`, `test_end` (mit `broken`), `test_cut`,
  `gap`, `marker` (Kopie bei jedem Zustandswechsel). Der Zustand ist ein reines Datenobjekt; JSON hin und zurück
  rechnet identisch weiter (Test) – Grundlage für die Naht API/Browser.
- **Fester Startpunkt (für Schritt 2):** Weil alle Tracker um 00:00 UTC neu beginnen und ATR/4-h-Extrem nur von den
  240 Minuten davor abhängen, sind die Marker, die an Tag T vorläufig werden (samt Entscheidung), dieselben, egal ob
  ab `divCalcStart(T)` = T 00:00 − 240 min oder früher gerechnet wird. Die API rechnet je angefragtem Tag ab diesem
  Punkt (nie ab „Anfang des sichtbaren Ausschnitts") und liefert nur Marker, die an angefragten Tagen vorläufig
  wurden. Test: verschiedene Startpunkte → identische Marker des Tages.
- **Auszählung** `node apps/research/src/cvd-div-count.ts` (Optionen im Dateikopf), Ort `apps/research` (Werkzeuge
  auf der Forschungsbasis, nur lesend, keine DB; nicht `apps/refill`, kein Labor-Versuch).
- **Datensperre:** höchstens bis 2026-08-31 (`DEV_TO`); späteres `--to` wird abgelehnt (§10).
- **Vorlauf (Review H7):** Erster Zähltag ist 2026-06-11, damit Vorlauf- und Leveltag (2026-06-10) schon vollständige
  aggTrades haben (Regime B). Gegenprobe davor mit Kline-Daten (`--source kline`).

## 9. Häufigkeit (M1) – Kurzfassung

2026-06-11 … 2026-08-31 (82 Tage je Symbol), Band 5 Bp, k = 3. Marker je Tag (zusammengefasst), Mittel (Tage ohne
Marker von 82):

| Levels | klar weg | q 3 % | q 5 % | q 8 % | q 12 % |
|---|---|---|---|---|---|
| Vortag, BTC | 1 ATR | 1,4 (32) | 1,1 (39) | 0,8 (45) | 0,4 (58) |
| Vortag, ETH | 1 ATR | 1,2 (31) | 1,0 (35) | 0,6 (48) | 0,3 (59) |
| Vortag + 4 h, BTC | 1 ATR | 2,2 (12) | 1,8 (21) | 1,2 (32) | 0,7 (50) |
| Vortag + 4 h, ETH | 1 ATR | 1,6 (20) | 1,3 (26) | 0,9 (37) | 0,5 (53) |

Größerer Abstand „klar weg" (2 / 3 ATR) senkt die Zahl weiter. **Feste Levels allein liefern höchstens rund einen
Marker am Tag** – „wenige je Tag" ist damit nicht erreichbar, ohne die Schwelle unter 5 % zu senken oder die 4-h-Gruppe
zuzuschalten. Vollständige Tabellen im Bericht.

### 9.2 Wahl von k (nur Verweildauer)

Minuten von „vorläufig" bis zur Entscheidung (P25 / Median / P75 / P90) und Anteil „abgelaufen" (60 min),
Vortags-Level, 1 ATR, q 5 %:

| k | BTC | ETH |
|---|---|---|
| 2 | 3 / 7 / 13 / 20, 2 % | 3 / 8 / 19 / 29, 0 % |
| 3 | 5 / 11 / 18 / 29, 4 % | 7 / 13 / 26 / 40, 6 % |
| 4 | 8 / 16 / 30 / 47, 11 % | 11 / 21 / 42 / 54, 19 % |

k = 3: Median 11–13 min, mittlere Hälfte 5–26 min, selten abgelaufen – liegt im Ziel 10–30 min. k = 2 entscheidet
meist unter 10 min; k = 4 läuft bei ETH in jedem fünften Fall in die Höchstdauer.

## 10. Datensperre und Anzeige gesperrter Monate (Entscheidung des Nutzers offen)

Was die Sperre sagt: `docs/KONZEPT-DAILY-BIAS.md:421` (gesperrt 2026-09-01 … 2026-11-30), `:431-432` („Ohne
`lab unlock <setup_hash>` verweigert jede Auswertung Daten ab 2026-09-01; auch Ereignisliste und Chart-Sprung zeigen
dort nichts."), `:433-437` (ab 2026-12-01 nie rückblickend), `:438` („Der Nutzer kennt den gesperrten Zeitraum aus
dem Chart – er schützt nur gegen rechnerisches Anpassen."); `README.md:318`; `docs/LAB-API.md:52-55`. Formuliert ist
das für das **Labor**; zu Chart-Markern sagt es nichts ausdrücklich. Die Zählung hier ist deshalb auf den
Entwicklungszeitraum beschränkt. Optionen für Schritt 2 siehe Bericht; Empfehlung: Marker im Chart überall zeigen
(Anzeige ist keine Auswertung, der Chart zeigt diese Monate ohnehin), Startwerte **vorher** einfrieren, keine
Tages-/Monatssummen über gesperrte Tage berechnen oder anzeigen, spätere Regleränderungen protokollieren.

## 11. Was ausdrücklich nicht behauptet wird

Kein Handelssignal, keine Vorhersage. „Bestätigt" ist eine Kursbewegung nach dem Marker, kein Gütemaß; daraus wird
keine Quote gebildet. Ob nach einem Marker öfter eine Umkehr folgt als ohne, ist ungeprüft und gehört in eine vorab
festgeschriebene Prüfung (M2) mit Kontrollen. Nur Binance USDT-M, nur dieser Kontrakt.
