# CVD-Divergenz am Level – Konzept und Rechenregel (Schritt 1)

Stand 2026-12-08. Schritt 1 = exakte Regel als reine Funktion (`packages/core/src/cvd-div/`) und reine
Häufigkeits-Auszählung (`apps/research/src/cvd-div-count.ts`). Noch **keine** API, **keine** Marker im Chart, **keine**
Prüfung der Aussagekraft. Grundlage: Recherche „CVD-Unterfläche mit Divergenz-Erkennung" (Abschnitte B, C, E) und
die Entscheidungen des Nutzers: Erkennung als **Zweittest am Level**; Levels wie der Refill-Ortsfilter; verworfene
Marker bleiben blass sichtbar und werden gezählt; **erst messen, dann anzeigen**.

Es ist eine **Beobachtung**, kein Signal. „Bestätigt" heißt nur: der Kurs ist um den festgelegten Betrag zurückgekommen.

## 1. Kurzfassung in Alltagssprache

Der Chart achtet nur auf wenige Preise: Vortageshoch und -tief, die Ränder des Vortags-Wertebereichs (VAH, VAL) und
das Hoch bzw. Tief der letzten vier Stunden. Um jeden dieser Preise liegt ein schmales Band (± 5 Basispunkte, bei
BTC um 92 000 also ± 46 USDT).

1. **Test:** Der Kurs läuft das Band an. Vorher muss er klar weg gewesen sein, sonst zählt Zappeln im Band nicht.
2. **Abschluss:** Erst wenn eine Minute wieder klar abseits schließt (Band plus eine normale Minutenspanne), ist der
   Test vorbei. Sein höchster Punkt wird gemerkt.
3. **Zweittest:** Läuft der Kurs dasselbe Level wieder an (frühestens 5 Minuten, spätestens 4 Stunden nach dem ersten
   Hoch), wird verglichen: Wie viel wurde seit dem ersten Hoch netto gekauft oder verkauft – gemessen am Volumen, das
   dazwischen gehandelt wurde?
4. **Zwei Arten:** (A) „Preis wieder oben, aber netto verkauft" bzw. gespiegelt; (B) „netto gekauft, aber der Preis
   kommt nicht ans alte Hoch" bzw. gespiegelt. Art B ist inhaltlich nah an Refill/Absorption und wird getrennt geführt.
5. **Zwei Stufen:** Ist die Bedingung zum Minutenschluss erfüllt, erscheint der Marker **vorläufig**. Er wird
   **bestätigt**, wenn eine Minute um eine normale Minutenspanne unter dem Hoch des Zweittests schließt,
   **verworfen**, wenn der Kurs klar durchbricht oder der CVD an einem neuen Hoch doch aufholt, **abgelaufen** nach
   30 Minuten ohne Entscheidung. Nach einer Datenlücke: **keine Aussage**. Nichts verschwindet nachträglich.

## 2. Bezeichnungen und Daten

- Alles auf **1-min-Kerzen** (unabhängig vom Chart-Zeitrahmen). Kerze i: Beginn tᵢ, Hoch hᵢ, Tief lᵢ, Schluss cᵢ,
  Kauf bᵢ, Verkauf sᵢ (Taker-Mengen in Lots). Delta dᵢ = bᵢ − sᵢ, Volumen vᵢ = bᵢ + sᵢ.
- **Taker-Seite und Delta identisch zur CVD-Linie im Chart:** `apps/web/src/lib/cvd.ts` summiert `BarItem.b − BarItem.s`
  (= `buyQ − sellQ` von `bar_1m`); `buyQ/sellQ` entstehen aus `is_buyer_maker` der aggTrades
  (`packages/core/src/aggregation/bar.ts`: Verkäufer-Aggressor → `sellQ`). Die Forschungsbasis führt dieselben
  Spalten (`agg.buy`, `agg.sell` je Minute, `apps/research/src/day.ts`).
- Die Regel braucht **keinen CVD-Anker**: verglichen wird nur die Summe ΔC = Σ dᵢ zwischen zwei Zeitpunkten; sie ist
  dieselbe, egal wo die Linie auf null gesetzt wird. Liegt die Tagesgrenze dazwischen, ist das für die Regel egal
  (für die Darstellung: siehe Schritt 2).
- **Entscheidungszeitpunkt** ist immer der Schluss einer Kerze (tᵢ + 60 s). Benutzt werden nur Kerzen mit Beginn ≤ tᵢ.
- **ATR(i)** = Mittel von (h − l) über die vorhandenen 1-min-Kerzen mit Beginn in [tᵢ − 60 min, tᵢ − 1 min] (die
  60 Minuten **vor** Kerze i, ohne i selbst; wie `docs/REFILL-KALIBRIERUNG.md` §3). Weniger als 30 Kerzen darin →
  ATR unbekannt → an dieser Kerze keine Entscheidung (siehe §6).
- Preise in den Ganzzahl-Einheiten des Symbols (price_unit), Mengen in Lots – wie `bar_1m`.

## 3. Levels: was ist wann bekannt

| Level | Definition | bekannt ab | Quelle der Rechenvorschrift |
|---|---|---|---|
| `pdh`, `pdl` | Hoch/Tief aller 1-min-Kerzen des UTC-Vortags | 00:00 UTC des Tages | `apps/api/src/routes/refills.ts` `queryRefillLevels` |
| `vah`, `val` | Tagesprofil des UTC-Vortags (`fp_1d_b100`, Zeilen 100 Ticks), Value Area 70 %, Preis = Zeilenmitte, gerundet | 00:00 UTC des Tages | dieselbe Funktion `vpLevelPrices` (`packages/core/src/lab/zones.ts`) |
| `hi4`, `lo4` | Hoch/Tief der 1-min-Kerzen mit Beginn in [tᵢ − 240 min, tᵢ − 1 min] (gleitend) | ab Beginn von Kerze i | wie `queryRefillExtremes` (Fenster ohne die Kerze selbst) |

Umsetzung: `dayLevelsFromPrev` (`packages/core/src/cvd-div/levels.ts`) für die Vortags-Level; das gleitende Extrem
rechnet der Kern selbst aus den gefütterten Kerzen. Zusatzregel (strenger als der Refill-Filter): `hi4/lo4` gelten
nur, wenn der Kern das volle 4-h-Fenster **ohne Lücke** gesehen hat. Fehlt der Vortag ganz, gibt es an diesem Tag
keine Vortags-Level (wie beim Refill-Filter); das 4-h-Extrem wirkt weiter.

Abweichungen vom Refill-Ortsfilter (bewusst, klein): Band relativ zum **Level** (w = L · 5 / 10 000) statt zum
Handelspreis; je Level zwei Seiten statt „irgendwo in der Nähe".

**Seiten.** Jedes Vortags-Level wird von beiden Seiten geführt: `up` = von unten angelaufen (Widerstand, verglichen
werden Hochs), `down` = von oben angelaufen (Unterstützung, verglichen werden Tiefs). `hi4` nur `up`, `lo4` nur `down`.
Je (Level, Seite) ein unabhängiger „Tracker". Im Folgenden die Seite `up`; `down` ist exakt gespiegelt
(Hoch ↔ Tief, ≥ ↔ ≤, + ↔ −, Kauf ↔ Verkauf).

## 4. Regel (Seite `up`, Level L, w = L · bandBp / 10 000, D = sepAtr · ATR)

**4.1 Scharfschalten.** Ein Tracker ist scharf, sobald eine Kerze mit c ≤ L − w − D schließt (der Kurs war klar
unterhalb). Neue Tracker (Tagesbeginn, nach Lücke) sind nicht scharf. Beim gleitenden Extrem gilt zusätzlich: Sinkt
das Level unter das Level beim Scharfschalten (altes Hoch aus dem Fenster gefallen), wird neu geprüft – sonst würde
ein Level, das auf den Kurs zuwandert, als „Anlauf" zählen.

**4.2 Test (Beginn).** Scharfer Tracker ohne laufenden Test und h ≥ L − w → Test beginnt mit dieser Kerze. Extrem
P = laufendes Maximum von h im Test, e = **erste** Kerze, die P erreicht; gemerkt werden außerdem die kumulierten
Summen Σd und Σv am Schluss von e. Level L und Band w werden zu Testbeginn festgehalten.

**4.3 Durchbruch statt Test (nur feste Levels).** Liegt P mehr als w + breakAtr · ATR über L, ist es ein Durchbruch:
dieser Test liefert keine Marker und ist kein Vergleichspunkt. (Beim gleitenden Extrem nicht: dort ist das neue Hoch
selbst das nächste Level – klassischer Doppeltest.)

**4.4 Abschluss.** Erster Schluss c ≤ L − w − D (L beim gleitenden Extrem: aktueller Wert) beendet den Test; er wird
zum „letzten abgeschlossenen Test" (außer bei Durchbruch: dann gibt es keinen) und der Tracker ist wieder scharf.
Ein Test ohne Abschluss (Kurs bleibt am Level oder läuft weg und kommt nicht klar zurück) bleibt offen; solange gibt
es keinen neuen Test.

**4.5 Zweittest.** Beginnt ein Test und gibt es einen letzten abgeschlossenen Test (P₁, e₁) desselben Trackers mit
5 min ≤ t(Beginn) − t(e₁) ≤ 240 min, ist er ein **Zweittest** mit Vergleichspunkt (P₁, e₁). Der Vergleichspunkt
bleibt für diesen Test fest. Tagesgrenze: Vortags-Tracker beginnen um 00:00 UTC neu (ein Test am alten VAH um 23:50
und einer am neuen um 00:10 sind verschiedene Levels); `hi4/lo4` laufen über Mitternacht weiter.

**4.6 Maß.** An jedem neuen Extrem (P₂, e₂) des Zweittests mit t(e₂) − t(e₁) ≤ 240 min:
ΔC = Σ dᵢ über die Kerzen (e₁, e₂], V = Σ vᵢ über dieselben Kerzen, r = ΔC / V (Anteil, −1 … +1).
CVD-Stand jeweils am **Kerzenschluss** (wie die Linie im Chart), nicht am exakten Hochpunkt innerhalb der Minute.

**4.7 Arten** (ε = epsAtr · ATR, q = Mindestanteil):

| | Seite `up` | Seite `down` |
|---|---|---|
| **A** „Preis wieder dort, CVD dagegen" | P₂ ≥ P₁ − ε **und** r ≤ −q | P₂ ≤ P₁ + ε **und** r ≥ +q |
| **B** „CVD weiter, Preis nicht" (≈ Refill/Absorption) | P₂ < P₁ − ε **und** r ≥ +q | P₂ > P₁ + ε **und** r ≤ −q |

Je Zweittest und Art höchstens **ein** Marker (kein Flackern). |r| < q → kein Marker, der Zweittest zählt trotzdem.

**4.8 Zustände** (geprüft nur am Kerzenschluss; monoton: vorläufig → genau ein Endzustand):

| Zustand | Bedingung (Seite `up`) | Zeitpunkt |
|---|---|---|
| **vorläufig** | Art-Bedingung an einem neuen Extrem des Zweittests erstmals erfüllt | Schluss dieser Kerze (≤ 60 s nach dem Extrem) |
| **verworfen – Durchbruch** | Schluss c > max(P₁, L + w) + breakAtr · ATR | Schluss |
| **verworfen – Bedingung** | an einem neuen Extrem gilt die Art-Bedingung nicht mehr (CVD hat aufgeholt bzw. Preis hat das alte Hoch doch erreicht) | Schluss |
| **bestätigt** | Schluss c ≤ P₂ − confirmAtr · ATR (Rücksetzer vom laufenden Extrem) | Schluss |
| **abgelaufen** | 30 min nach „vorläufig" keine der obigen Entscheidungen | Schluss |
| **keine Aussage** | Datenlücke (fehlende Minute), bevor eine Entscheidung fiel | Beginn der ersten Kerze nach der Lücke |

Reihenfolge je Kerze für einen offenen Marker: Durchbruch → neues Extrem (Bedingung neu) → Bestätigung → Ablauf.
Ein Marker kann in derselben Minute vorläufig und bestätigt/verworfen werden (Schluss der Extremkerze schon weit
zurück bzw. jenseits); beide Zustandswechsel werden mit demselben Zeitpunkt protokolliert. Ein offener Marker läuft
über die Tagesgrenze weiter (er trägt L, w, P₁ selbst).

**4.9 Mehrere Levels gleichzeitig.** Jeder Tracker rechnet für sich (pdh und 4-h-Hoch im selben Band ergeben zwei
Marker). Für die Anzeige zusammenfassen: gleiche Seite, gleiche Art, gleicher Zeitpunkt „vorläufig" = **ein**
Marker, der Tooltip nennt alle Levels. Die Auszählung berichtet beide Zahlen (roh / zusammengefasst).

## 5. Durchgerechnetes Beispiel (Zahlen erfunden, nur zur Anschauung)

BTC, Vortageshoch pdh = 92 000 USDT. Band w = 5 Bp = 46 → 91 954 … 92 046. ATR der letzten Stunde = 40 USDT,
also D = 40 (Abstand), ε = 10, Bestätigung 40, Durchbruch 40. Schwelle q = 3 %.

| Kerze (UTC) | Was passiert | Regel | Ergebnis |
|---|---|---|---|
| 14:00 | Schluss 91 900 | 91 900 ≤ 91 954 − 40 = 91 914 | Tracker `pdh/up` scharf |
| 14:02 | Hoch 92 020 | 92 020 ≥ 91 954; 92 020 ≤ 92 046 + 40 (kein Durchbruch) | Test 1 beginnt, P₁ = 92 020, e₁ = 14:02 |
| 14:05 | Schluss 91 905 | ≤ 91 914 | Test 1 abgeschlossen |
| 14:31 | Hoch 92 035 | Anlauf 29 min nach e₁ (5 … 240) | **Zweittest**. Kerzen 14:03 … 14:31: Σ Delta = −230 BTC, Σ Volumen = 6 400 BTC → r = −3,6 %. 92 035 ≥ 92 020 − 10 und r ≤ −3 % → **Art A vorläufig um 14:32:00** |
| 14:33, Fall 1 | Schluss 91 990 | ≤ 92 035 − 40 = 91 995 | **bestätigt** um 14:34:00 |
| 14:33, Fall 2 | Schluss 92 130 | > max(92 020, 92 046) + 40 = 92 086 | **verworfen (Durchbruch)** |
| 14:33, Fall 3 | neues Hoch 92 060, in 14:32–14:33 netto +270 BTC gekauft | ΔC über (14:02, 14:33] = +40 → r > 0 | **verworfen (Bedingung)** |
| 15:02, Fall 4 | keiner der Fälle bis dahin | 30 min nach 14:32 | **abgelaufen** |

Mit q = 8 % gäbe es hier keinen Marker (|r| = 3,6 %), der Zweittest würde aber gezählt.

## 6. Datenlücken, fehlende Daten, Tagesgrenze

- **Lücke** = zwischen zwei gefütterten Kerzen fehlt mindestens eine Minute. Dann: alle offenen Marker → „keine
  Aussage" (Grund `luecke`), alle laufenden Tests abgebrochen, alle gemerkten Tests vergessen, Scharfschaltung,
  ATR-/4-h-Fenster und Summen neu. Begründung: ΔC über eine Lücke ist unbekannt.
- **ATR unbekannt** (weniger als 30 Kerzen in der Stunde davor): an dieser Kerze keine Tests, keine Entscheidung;
  offene Marker können nur ablaufen.
- **Kein Vortag** (Datei/Tag fehlt): keine Vortags-Level an diesem Tag.
- **Tagesgrenze 00:00 UTC**: Vortags-Tracker neu (laufende Tests dort abgebrochen, `test_cut`), offene Marker laufen
  weiter, `hi4/lo4` unberührt. Die Chart-Sitzungsgrenze (Profil ▾) wird **nicht** benutzt – wie beim Refill-Filter.

## 7. Parameter

| Regler | Name im Code | Startwert (Auftrag) | Empfehlung nach Zählung (§8) | Bemerkung |
|---|---|---|---|---|
| halbe Bandbreite | `bandBp` | 5 Bp | 5 Bp | 3 / 8 Bp ändern die Zahl kaum |
| Mindestanteil q | `q` | 3 % | **8 %** (Regler 5 / 8 / 12 %) | reine Häufigkeitswahl, ungeprüft |
| Abstand „klar weg" | `sepAtr` | 1 ATR | **2 ATR** | trennt Tests; größter Hebel gegen Zappel-Tests |
| Rücksetzer für „bestätigt" | `confirmAtr` | 1 ATR | 1 ATR | |
| Durchbruch | `breakAtr` | 1 ATR | 1 ATR | auch Grenze „Durchbruch statt Test" (§4.3) |
| Toleranz „gleich hoch" | `epsAtr` | 0,25 ATR | 0,25 ATR | |
| Mindestabstand der Tests | `minSepMin` | 5 min | 5 min | |
| Höchstabstand der Tests | `maxAgeMin` | 240 min | 240 min | |
| Ablauf | `expireMin` | 30 min | 30 min | in der Zählung nie erreicht |
| ATR-Fenster / Mindestkerzen | `atrWindowMin`, `atrMinBars` | 60 min / 30 | 60 / 30 | |
| Fenster gleitendes Extrem | `extWindowMin` | 240 min | 240 min | |
| Levels | `levels` | pdh, pdl, vah, val, hi4, lo4 | alle | ohne hi4/lo4 etwa ein Drittel der Marker |

Startwerte im Code: `DIV_DEFAULTS` (`packages/core/src/cvd-div/types.ts`) – dort bewusst noch die Werte des Auftrags
(q = 3 %, sepAtr = 1); die Empfehlung ist eine Entscheidung des Nutzers vor Schritt 2.

## 8. Rechenkern und Auszählung

- **Kern** `@orderflow/core/cvd-div`: `stepDivergence(state, kerze, level) → { state, events }` (rein, Eingabezustand
  unverändert), `DivergenceRunner` (dieselbe Rechnung mit fortgeschriebenem Zustand), `runDivergence`. Ereignisse:
  `test`, `test_end` (mit `broken`), `test_cut`, `gap`, `marker` (Kopie bei jedem Zustandswechsel, Zeitpunkt
  „bekannt"). Ereignisse werden nur angehängt; Tests belegen, dass das Ergebnis bis t sich durch spätere Kerzen nicht
  ändert und dass Stückelung/Unterbrechen mit Zustandskopie dasselbe ergibt. Damit kann dieselbe Funktion später im
  Browser historisch und live laufen.
- **Auszählung** `node apps/research/src/cvd-div-count.ts` (Optionen im Dateikopf). Ort `apps/research`: dort liegen
  die Werkzeuge auf der Forschungsbasis (nur Mac, keine DB, nur lesend); nicht `apps/refill` (laufende
  Nachmessung) und nicht das Labor selbst (kein gezählter Versuch, kein Eintrag in `trials.jsonl`).
- **Datensperre**: Das Werkzeug liest höchstens bis 2026-08-31 (`DEV_TO`) und lehnt ein späteres `--to` ab
  (KONZEPT-DAILY-BIAS §3.5: „Ohne `lab unlock` … verweigert jede Auswertung Daten ab 2026-09-01; auch
  Ereignisliste …"). Die Einstellung einer Schwelle nach Häufigkeit ist „rechnerisches Anpassen", gegen das die
  Sperre schützt – deshalb auch reine Zählungen nur im Entwicklungszeitraum.

## 9. Was ausdrücklich nicht behauptet wird

Kein Handelssignal, keine Vorhersage. Die Zustandsverteilung (bestätigt/verworfen/abgelaufen) ist eine Mengenangabe
für die Darstellung, **kein** Gütemaß – „bestätigt" fällt bei 1 ATR fast immer binnen Minuten, weil der Rücksetzer vom
laufenden Extrem gemessen wird. Ob nach einem Marker öfter eine Umkehr folgt als ohne, ist ungeprüft und gehört in
eine vorab festgeschriebene Prüfung (M2) mit Kontrollen. Nur Binance USDT-M, nur dieser Kontrakt.
