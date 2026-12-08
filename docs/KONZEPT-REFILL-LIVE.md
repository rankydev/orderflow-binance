# Konzept „Refill R4 – Live-Erkennung"

Stand 2026-12-08, Grundlage `main` = `5f52d42`. **Nur Konzept, kein Produktivcode.** Begriffe wie in
`docs/KONZEPT-REFILL.md`: „Refill" bzw. „nachgeladen", nie „Iceberg" oder „versteckte Order". Kennzeichnung:
**[belegt]** = im Code bzw. in den Dokumenten nachgesehen (Datei:Zeile im Bericht), **[Annahme]** = Schätzung bis
zur Messung, **[Vorschlag]** = Entwurf dieses Konzepts.

---

## Kurzfassung für den Nutzer

**Worum es geht.** Heute erscheinen Refill-Marker erst, wenn ein UTC-Tag nachgerechnet ist – frühestens am
Vormittag des Folgetags, endgültig („ok") meist erst am übernächsten. Künftig sollen Marker schon während des
Handelstags erscheinen, zuerst **vorläufig**, dann **bestätigt**. Die Nachrechnung am Folgetag bleibt die Wahrheit
und ersetzt die Live-Marker.

**Empfehlung in einem Satz.** Ein **eigener, kleiner Dienst** („refill-detector"), der **dieselben gespeicherten
Daten mitliest**, die auch die Nachrechnung benutzt (Orderbuch aus der Datenbank, Trades aus der Spool-Datei des
Trade-Recorders) und **denselben Rechenkern** verwendet. Er baut **keine eigene Verbindung zu Binance** auf und
**ändert an den beiden Recordern nichts**. Fällt er aus, merkt die Aufzeichnung nichts davon; nach einem Neustart
holt er die verpasste Zeit selbst nach.

**Warum nicht die anderen Wege.**
- *Eigene Binance-Verbindungen*: Der Dienst sähe ein anderes Orderbuch als die Nachrechnung (anderer
  Startzeitpunkt, anderer bekannter Bereich) – die Live-Marker wären dann nie ganz gleich, und Unterschiede wären
  nicht erklärbar. Außerdem teilen sich alle Dienste dieselbe Server-Adresse bei Binance; eine Sperre wegen zu vieler
  Anfragen träfe auch die Recorder.
- *Einbau in den Buch-Recorder*: am sparsamsten, aber jeder Fehler und jede Änderung an der Erkennung gefährdet die
  Aufzeichnung des Orderbuchs, das nach 14 Tagen gelöscht wird. Das widerspricht der wichtigsten Vorgabe.

**Wie schnell?** Der Buch-Recorder schreibt das Orderbuch in 10-Sekunden-Stücken in die Datenbank. Ohne Eingriff in
den Recorder hinkt der Dienst deshalb **etwa 10–12 Sekunden** hinterher. Ein Marker, dessen Angriff um 10:00:00
endet, erscheint dann
- um ≈ **10:00:22** als „Preis hält (10 s)" – fast sicher, verworfen nur bei einer Datenlücke,
- um ≈ **10:00:42** als „bestätigt (live)",
- und nach der nächsten Buchprüfung (meist ≤ 1 Minute später) als „geprüft".

Wer noch früher will (≈ 1 Sekunde Verzug), braucht eine kleine „Zapfstelle" im Buch-Recorder. Das ist eine
**eigene, spätere Entscheidung** (§11, Entscheidung 3).

**Was der Chart zeigt (Modus „manuell", die Regler bleiben):**

| Zustand | ab wann (nach Ende des Angriffs) | Aussehen | was verworfen werden kann |
|---|---|---|---|
| frühe Hinweise (aus, zuschaltbar) | ≈ 1 s (+ Verzug) | nur Umriss, gestrichelt | **oft**: die Bedingung „Preis hält" ist noch offen |
| Preis hält (10 s) | 10 s (+ Verzug) | Umriss, durchgezogen | selten: nur durch eine Datenlücke |
| bestätigt (live) | 30 s (+ Verzug) | gefüllte Raute mit hellem Punkt | sehr selten: nachträgliche Buchprüfung |
| nachgerechnet | Folgetag | gefüllte Raute wie heute | – (Wahrheit) |

Ein „Angriff läuft"-Marker während des Handels ist **nicht** empfohlen: Aus den schon gemessenen Zahlen
(KONZEPT-REFILL §4/§10) wird nur etwa **jeder 30. große Angriff** (≥ 100 000 USDT) am Ende ein Marker – fast alles
würde wieder verschwinden.

**Modus „kalibriert" (erst wenn die Prüfung R2 besteht):** Dort zählt nicht die einzelne Episode, sondern das
zusammengefasste **Ereignis**. Es steht erst **91 Sekunden** nach dem letzten Angriff fest (+ Verzug). Davor zeigt
der Chart höchstens „Ereignis offen".

**Ehrlichkeit.** Wo der Dienst nichts sicher sagen kann (Neustart, Lücke im Buch oder bei den Trades, Rückstau),
zeigt der Chart ein Band „Live: keine Aussage" mit Grund – nie stillschweigend „nichts passiert". Jeden Tag wird
gemessen, wie viele Live-Marker die Nachrechnung bestätigt; die Zahl steht in der Legende.

**Was du entscheiden müsstest (Details §11):**
1. Eigener Dienst, der mitliest (empfohlen).
2. **Dringend:** Rohdaten für Tests jetzt sichern – die Trade-Spool hält nur 7 Tage (3.12. ist um den 10.12.
   weg), das Orderbuch 14 Tage (3.12. bis 17.12.). Empfehlung: ja.
3. Später: Zapfstelle im Buch-Recorder für ≈ 1 s statt ≈ 10 s Verzug – erst nach 1–2 Wochen Erfahrung entscheiden.
4. Frühe Hinweise standardmäßig aus, Live-Marker ab „Preis hält (10 s)" standardmäßig an (empfohlen).

**Etappen:** R4a Dienst läuft stumm und vergleicht nur (nichts im Chart) → R4b bestätigte Live-Marker im Chart → R4c
vorläufige Zustände → R4d „kalibriert" live (nur nach bestandener R2). Benachrichtigungen ausdrücklich später.

---

## 1. Ausgangslage (im Code geprüft)

| Baustein | Stand | Bedeutung für R4 |
|---|---|---|
| Kern `packages/core/src/refill` | `RefillEngine` rein, deterministisch, Speicher nur über ≈ 125 s Historie (`HISTORY_MS`); `RefillMerger` führt Buch und Trades nach T mit Wasserstand zusammen, Ausgabe unabhängig von der Stückelung (Test `merge-loop (Batch) = RefillMerger (live)`) [belegt] | Inkrementell verwendbar; es fehlen Zwischen-Rückmeldungen und ein Push-fähiger Buchstrom (§3.4) |
| Engine ist **tagesbezogen** | `dayStart/dayEnd/dayIndex`, Ausgabe nur für t0 im Tag, Stichprobe je Tag [belegt] | Live: je UTC-Tag eine Engine, wie der Batch (§3.3) |
| Batch `apps/refill` | Buch aus `book_snap/book_diff/book_gap` ab Schnappschuss ≤ D − 35 min bis D + 1 Tag + 2 min, Trades aus Vision D−1…D+1, Proben (Schnappschuss, REST, Kette) mit nachträglicher Kennzeichnung (`badRanges`) [belegt] | Dieselbe Buchquelle ist live in der DB lesbar |
| Timer | `orderflow-refill` 10–22 UTC alle 2 h; D wird `tail_pending` mit der Vision-Datei von D, `ok` mit der von D+1 [belegt] | Live muss bis zu ≈ 2 Tage überbrücken |
| Tabellen | `refill_episode` hat eine Spalte `src` (1 Batch, 2 live), **Primärschlüssel aber ohne `src`**; der Batch löscht einen Tag nach `rv`, nicht nach `src` [belegt] | Live-Zeilen dürfen **nicht** in `refill_episode` (Kollision, Löschung, Kalibrier-Export filtert `src = 1`) |
| API `/refills` | liest `refill_cand` gespeicherter Tage; laufender Tag = `pending` [belegt] | Live-Anteil neu, nur auf Anfrage (`live=1`) |
| Web-Ebene | „Kein Live-Anteil" [belegt] | Naht neu (§6) |
| Book-Recorder | schreibt `book_diff` in **10-s-Blöcken** (`OF_BOOK_BLOCK_MS` 10 000), Schreibtakt 1 s; Live-Tap `/live` sendet **nur gedrosselte 10-Tick-Zeilen** (2 Hz) und Liquidationen, höchstens 2 Clients [belegt] | Die Tap taugt nicht als Buchquelle (keine Einzelstufen); DB-Verzug ≈ 10–12 s |
| Trade-Recorder | geordneter, lückenloser aggTrade-Strom (REST füllt Lücken) → **Spool** im Vision-CSV-Format, je ≤ 1 s ein zstd-Frame mit fsync, 7 Tage aufbewahrt; Live-Tap `/live` sendet **Minuten-Bars**, keine Einzeltrades [belegt] | Spool = beste Live-Tradequelle ohne Eingriff |
| Live-Transport | Browser ↔ API: **SSE mit JSON** (`wire.ts`, `book-wire.ts`), Kanäle über `ch=bars,liq,depth` in **derselben** Verbindung; nginx erlaubt 4 Live-Verbindungen je Adresse [belegt] | Neuer Kanal `rfl` ohne neue Verbindung |
| Ressourcen | DB 6 GB/2 CPU, API 0,6 GB/1, Recorder 2 GB/1, Book-Recorder 0,5 GB/0,5, oi/funding je 0,19 GB/0,1; zeitweise refill-batch 0,77 GB/1 bzw. importer 1,2 GB/1 [belegt, compose] | §8 |

**Richtigstellungen zum Auftrag** (damit niemand auf falscher Grundlage entscheidet):
1. `packages/core/src/live/wire.ts` ist **JSON in SSE**, nicht binär. Binär (RFL1) ist nur die HTTP-Antwort von
   `/refills`. Der Vorschlag bleibt beim Muster des Live-Stroms (JSON, §6.2).
2. „Ereignis bestätigt (≈ 91 s)" gilt nur für das **Ereignis der Kalibrierung** (`decisionTime` = spätestes Ende +
   30 s + 61 s). Die heutige manuelle Regel (`r3-provisional-1`) bewertet **einzelne Episoden**; eine Episode ist
   nach **t_last + 30 s** vollständig (letzter Messpunkt Xmax 30 s, `FINAL_DELAY_MS`).
3. Beide vorhandenen Live-Taps liefern Verdichtungen (Minuten-Bars bzw. 10-Tick-Zeilen), keine Rohdaten. „Mithören"
   heißt deshalb: entweder die gespeicherten Rohdaten (DB, Spool) lesen oder eine neue Roh-Zapfstelle bauen.

## 2. Architektur: Varianten im Vergleich

Vorgabe: Die Aufzeichnung darf **nie** gestört werden; Batch bleibt maßgeblich; Datenkorrektheit nachweisbar.

| Kriterium | V1 eigener Dienst, eigene Binance-Verbindungen | **V2a eigener Dienst, liest DB (Buch) + Spool (Trades)** | V2b eigener Dienst, neue Roh-Zapfstellen in beiden Recordern | V3 Einbau in den Book-Recorder |
|---|---|---|---|---|
| Buchquelle | eigene Synchronisation (WS-Diffs + REST-Schnappschuss) | **exakt die gespeicherten Datensätze** (`book_snap/diff/gap`) wie der Batch | dieselben Datensätze, sofort statt nach ≤ 11 s | Datensätze im Prozess |
| Tradequelle | eigener aggTrade-WS, ohne REST-Nachholen nur Lücken | Spool = lückenlos geordneter Feed des Recorders (REST-gefüllt) | Tap des Recorders (wie Spool, ohne Datei) | neuer aggTrade-WS im Book-Recorder |
| Abweichung vom Batch | **systematisch**: anderer Startpunkt, anderer bekannter Bereich (Coverage), andere Fenster, andere Resync-Punkte → `COVERAGE_OUT`, V0 am Rand, `GAP_BOOK` verschieden; nicht erklärbar | Buch **bitgleich**; Trades gleich, solange Spool = Vision (§5.3); Rest nur nachträgliche Prüfergebnisse | wie V2a | Buch gleich; Trades ohne REST-Nachholen mit Lücken |
| Zeitabgleich | eigene Empfangszeiten zweier Ströme | Ereigniszeit T aus den Datensätzen, Wasserstand wie Batch | wie V2a, geringerer Verzug | wie V2a |
| Doppelte Buchführung | zweites, unabhängiges Buch (unerklärbare Differenzen) | Buch aus denselben Datensätzen nachgebaut **mit denselben Proben** wie der Batch | wie V2a | keine |
| Ausfall-Isolation | Prozess getrennt, **aber gemeinsame IP-Grenzen** bei Binance (REST 2 400/min, 429/418 träfe beide Recorder) | **vollständig**: kein Code in den Recordern, nur Lesen | Prozess getrennt; neuer Code in beiden Recordern (nur lesend, Fehler gefangen – Muster BookTap) | **schlecht**: Speicher/CPU/Fehler im selben Container (0,5 CPU, 512 MB); jede Änderung = Neustart der Aufzeichnung |
| Ressourcen | + eigenes Buch, + 2 WS, + REST-Gewicht (Tiefen-Schnappschuss 20) | + Engine, + DB-Lesen ≈ 4 kB/s je Symbol, Spool-Lesen | + Engine, + 2 lokale Ströme | am wenigsten |
| Binance-Limits | belastet | **unberührt** | unberührt | + 1 WS |
| Verzug (Ende → Zustand) | ≈ 0,2 s | **≈ 10–12 s** (10-s-Blöcke) | ≈ 0,2–1 s | ≈ 0,2 s |
| Nachholen nach Neustart | nicht möglich (Live-Daten weg) | **ja**: aus DB (14 Tage) und Spool (7 Tage) | ja, wenn mit V2a kombiniert | nein |
| Betriebsaufwand | mittel (eigene Synchronisation, Budget) | gering: ein Container, eine Rolle | mittel: zwei Recorder-Änderungen + Container | gering, aber riskante Deploys |
| Testbarkeit (Wiedergabe) | nur der Kern, nicht der Eingangspfad | **voll**: derselbe Eingangspfad wie der Batch, beliebige Tage | voll für den Kern; Taps eigens | Kern ja, Prozessintegration schwer |

**Empfehlung: V2a als Grundlage, V2b nur als spätere Option für die Buch-Seite.**
Begründung: V2a ist die einzige Variante, die (1) die Aufzeichnung gar nicht berührt, (2) bis auf die Tradequelle
denselben Eingang wie der Batch hat und dadurch **bitgleiche** Episoden liefern kann, (3) nach Ausfällen selbst
nachholt und (4) beliebige gespeicherte Tage durch den echten Live-Pfad wiedergeben kann. Ihr Preis ist der Verzug
von ≈ 10–12 s. Für den Hauptzustand „Preis hält (10 s)" ist das tragbar (er liegt ohnehin bei t_last + 10 s). Die
Zapfstelle (V2b, nur Buch-Seite; die Spool hat schon ≤ 1 s Verzug) lohnt erst, wenn sich die frühen Zustände im
Gebrauch bewähren. Release-Hinweis: Jedes Release erstellt den Book-Recorder ohnehin neu
(`release.sh`), eine Zapfstelle käme also ohne zusätzlichen Neustart – aber mit neuem Code im Recorder.

Die Tendenz des Nutzers („eigener Dienst") ist damit bestätigt; die Abwägung zwischen V1 und V2 fällt klar für V2
aus, weil V1 die Vergleichbarkeit mit dem Batch und die IP-Isolation kostet.

## 3. Datenfluss und Zeitabgleich

### 3.1 Überblick [Vorschlag]

```
book-recorder ──► DB book_snap/book_diff/book_gap ──(lesen, alle 2 s)──┐
recorder ───────► Spool  <SYM>/<Tag>/<HH>.csv.zst  ──(lesen, ≤ 1 s)────┤
                                                                       ▼
                                   refill-detector (eigener Container, Rolle of_refill_live)
                                     je Symbol: Buch-Zustandsautomat (Proben wie Batch)
                                                + RefillMerger + RefillEngine je UTC-Tag
                                     ├─► DB refill_live_* (bestätigte Kandidaten, Stunden, Lücken, Status, Vergleich)
                                     └─► SSE /live (nur Compose-Netz, 1 Client: API)
                                                                       ▼
                                   API: RflHub (wie BookHub) ──► /api/v1/live?ch=…,rfl  (dieselbe Verbindung)
                                        /api/v1/refills?…&live=1 (HTTP, RFL1) für die Vergangenheit seit dem letzten Batch-Tag
```

### 3.2 Zeitbasis

- **Rechnen nur in Ereigniszeit T** (Matching Engine), Ordnung (T, Buch vor Trade, u bzw. aggId) – genau wie der
  Batch. Die Empfangszeit dient nur dem Wasserstand und der Anzeige „verzögert".
- **Wasserstand**: Ein Trade mit T wird erst verarbeitet, wenn das Buch über T hinaus bekannt ist, und umgekehrt
  (`RefillMerger`). In V2a ist immer das Buch der langsamere Strom (Blöcke ≤ 10 s alt), die Spool läuft voraus; der
  Merger puffert deshalb ≈ 10 s Trades (BTC Extremtag ≈ 120/s im Mittel → ≈ 1 200 Einträge, vernachlässigbar).
- **Buch-Takt 100 ms**: Eine Depth-Nachricht fasst 100 ms zusammen; Reihenfolge Trade/Buch innerhalb eines Takts
  bleibt unbestimmbar (KONZEPT-REFILL §8). Live ändert daran nichts – es nutzt dieselbe Regel wie der Batch, also
  dieselben Fehler.
- **Stillstand der Trades**: Kommen keine Trades, darf der Wasserstand nicht ewig warten. Regel: Ist der Feed des
  Recorders laut Health lückenlos (kein offener `catchUp`/`gapFrom`) **und** die Spool frisch (`spoolLagMs` klein),
  gilt „keine Trades vor T(Buch) − 2 s" (`advanceTrades`, wie im Kommentar von `merge.ts` vorgesehen). Kommt danach
  doch ein Trade mit kleinerem T, ist das ein **verspätetes Ereignis**: nicht mehr verarbeiten, Intervall ±30 s als
  Lücke `late` (Kennzeichen `GAP_DETECTOR`), Zähler `lateEvents`. Erwartung: 0 – die Spool enthält nur den
  lückenlosen, geordneten Feed. [Annahme: Health des Recorders ist vom Detektor im Compose-Netz abfragbar; sonst
  nur die Spool-Frische.]
- **Lücke im Trade-Feed** (WS weg, REST holt nach): die Spool wächst erst weiter, wenn die Lücke geschlossen ist;
  der Detektor wartet einfach (Buch puffert ≤ einige Minuten, Grenze 15 min, dann Lücke `trades_stall`).
- **Reconnects des Buchs**: stehen als `book_gap` bzw. neuer `sync`/`resume`-Schnappschuss in der DB und wirken wie
  im Batch (`GAP_BOOK` ±30 s).

### 3.3 Tageswechsel und Start

- **Je UTC-Tag eine Engine**, konfiguriert exakt wie im Batch (`dayStart`, `dayEnd`, `dayIndex`, F,
  Stichprobe aus). Die Engine für D+1 startet am **letzten Schnappschuss ≤ D+1 − 35 min** (dieselbe Regel wie
  `bookEvents`/`WARMUP_MS`) und läuft ab dort parallel zur Engine für D; Engine D endet bei D+1 + 2 min
  (`TAIL_MS`). Doppelte Rechenlast ≈ 37 min je Tag – vernachlässigbar – dafür **keine Änderung an der Engine** und
  Gleichheit mit dem Batch per Konstruktion.
- **Start/Neustart**: Gelesen wird ab dem Schnappschuss ≤ min(`live_to` laut DB, jetzt) − 35 min; geschrieben werden
  nur Episoden mit t0 ≥ gespeichertem `live_to`. Nach KONZEPT-REFILL §7.9 ist die Ausgabe ab 35 min Vorlauf
  unabhängig vom Startpunkt (einzige Ausnahme: ununterbrochener Angriff > 35 min an einem Preis). Eine Ausfallzeit des
  Detektors wird so **nachträglich gefüllt**, solange Buch (14 Tage) und Spool (7 Tage) vorliegen.
- **Aufholen**: 35 min Daten ≈ Sekunden; ein ganzer Extremtag BTC dauerte im Batch ≈ 8 min (unter Emulation,
  1 CPU) [belegt, compose-Kommentar]. Während des Aufholens Zustand `catching_up` (Band „Live holt auf").

### 3.4 Kann der Kern unverändert inkrementell laufen?

**Ja für die Rechnung, nein für die Zwischenstände.** Im Einzelnen:

| Teil | Befund | Was fehlt [Vorschlag] |
|---|---|---|
| `RefillEngine` | push-fähig (`book()`, `trade()`), Zeitgeber feuern beim nächsten Ereignis mit späterem T [belegt] | nichts für bestätigte Episoden |
| `RefillMerger` | Push-Variante mit `advanceTrades/advanceBook`, gleich dem Batch-Pfad getestet [belegt] | nichts |
| Buchquelle | `bookEvents` (apps/refill) ist ein **Pull-Generator über einen festen Zeitraum** mit Vorgriff auf Schnappschüsse (`ensureSnaps(m.T + 2 s)`, je Stunde nur einmal gelesen) [belegt] | Die Probenlogik (Schnappschuss-, REST-, Ketten-Probe, `badRanges`, Lückenbehandlung) als **reinen, push-fähigen Zustandsautomaten** in den Kern ziehen; Batch und Live benutzen ihn beide (Batch-Gleichheit per Test). Beim Mitlesen nur Schnappschüsse/Lücken bis zum T des letzten *vollständig geschriebenen* Blocks anfordern (sonst fehlen später geschriebene) |
| Zwischenstände | Engine kennt nur `onEnded` (bei t_last + 1 s, ohne Buchwerte) [belegt] | additive Rückmeldungen: `onMeasured` beim ersten Buch-T ≥ t_last + 1,1 s (V0, V1(1 s), N, Xmax bis jetzt, Kennzeichen bis jetzt) und `onCheckpoint(W)` bei t_last + W. Ausgabe der Engine bleibt unverändert (keine neue Regelversion); Nachweis: bestehende Tests + Wiedergabe-Gleichheit |
| Nachträgliche Ungültigkeit | Batch kennzeichnet Episoden im Zeitraum seit der letzten guten Probe per `UPDATE flags` [belegt] | Live: dieselbe Kennzeichnung in `refill_live_cand` **und** Nachricht „widerrufen" im Strom |
| Spool lesen | Frame-Zerlegung `zstdFrames` existiert im Recorder [belegt] | Leser, der neue vollständige Frames ab Versatz liest (Stundenwechsel, abgeschnittener letzter Frame) |
| Ereignisse (kalibriert) | `buildEvents` verlangt Episoden **nach t0 sortiert** [belegt] | Live erst nach 61 s Rückhalt sortiert einspeisen (eine Episode mit t0 ≤ x ist bei x + 61 s beendet) – deckt sich mit der Erkennung +91 s |

## 4. Live-Marker: Zustandsfolge

### 4.1 Modus „manuell" (Episode, Regel `r3-provisional-1`, alle Regler)

Zeiten in Ereigniszeit; dazu kommt der Verzug L (V2a ≈ 10–12 s, mit Zapfstelle ≈ 0,2–1 s). Zeitpunkte aus dem
Kern [belegt: `RULE.PAUSE_MS` 1 s, `V1_OFFSET_MS` 100 ms + 1 s, `X_W_MS` 2/5/10/30 s, Abschluss beim letzten
Messpunkt].

| Zustand | Zeitpunkt | sicher bekannt | noch offen | Anzeige |
|---|---|---|---|---|
| **S1 Handel an der Stufe** | Trade, mit dem G · P ≥ `min` wird | Seite, P, G bis jetzt, **V0** (Buch streng vor t0), V0 > 0 / `v0min`, P im bekannten Bereich bei t0 | Ende, G, V1, N, Xmax, Kennzeichen | **kein Marker**; höchstens ein Zähler „Handel an Stufen ≥ min: n" in der Legende |
| **S2 Episode gemessen** (frühe Hinweise) | erstes Buch-T ≥ t_last + 1,1 s (≈ t_last + 1,1–1,2 s) | G endgültig, V0, V1(1 s), **N**, V1 > 0, N ≥ `npct` · G, Xmax seit t0 bis jetzt; scheitert Xmax schon an `xbp` → nie gezeigt | x10 bis t_last + 10 s; Lücken bis t_last + 30 s | Umriss gestrichelt, Beschriftung „früher Hinweis – Preis hält noch offen"; **Standard aus** |
| **S3 Preis hält (10 s)** | erstes Ereignis mit T > t_last + 10 s | alle Bedingungen der Regel (x10 endgültig) | nur Lücken in (t_last + 10 s, t_last + 30 s] und nachträgliche Proben | Umriss durchgezogen, „vorläufig: Preis hielt 10 s" |
| **S4 bestätigt (live)** | erstes Ereignis mit T > t_last + 30 s (Abschluss) | komplette Episodenzeile wie im Batch (mit derselben Quelle) | nachträgliche Probe (Zeitraum seit der letzten guten Probe) | gefüllte Raute mit hellem Mittelpunkt, „live – Nachrechnung folgt" |
| **S5 geprüft (live)** | nächste bestandene Probe mit T ≥ t_last + 30 s: Schnappschuss alle 60 s, REST alle 5 min bzw. Rand-Prüfung | Buch im Zeitraum bestätigt | nur Unterschiede Spool ↔ Vision | wie S4, Tooltip „Buch geprüft" |
| **S6 nachgerechnet** | Batch-Tag gespeichert (frühestens D+1 ≈ 10 Uhr UTC) | Wahrheit | – | gefüllte Raute wie heute |
| **verworfen** | jederzeit ab S2 | Grund: „Preis hielt nicht", „Datenlücke", „Buchprüfung", „Nachrechnung anders" | – | Umriss blendet in 1 s aus; Zähler „verworfen (letzte Stunde)"; optional als graues ×  |

**Kein Flackern** per Konstruktion: Die Bedingungen werden **nur zu den festen Prüfzeitpunkten** ausgewertet, nicht
fortlaufend; jeder Zustand ist monoton (S2 → S3 → S4 → S5 → S6 oder → verworfen, nie zurück). Zeichnen höchstens
4 Hz, Größenänderungen (S1-Zähler) höchstens 1 Hz. Ein verworfener Marker kommt nie wieder (gleicher Schlüssel).
Ändert der Nutzer einen Regler, wird neu gefiltert (wie heute) – das ist eine bewusste Änderung, kein Flackern.

**Regler**: Der Server sendet die **Obermenge aller Reglereinstellungen** (Definition von `refill_cand`: gültig,
keine Stichprobe, V1 > 0, N > 0, X < 50 Bp, G · P ≥ F) mit den Rohgrößen; der Browser filtert mit derselben
reinen Funktion `isRefillCandidate` wie heute (bei S2 mit „Xmax bis jetzt" als vorläufigem x). Damit funktionieren
alle Regler live ohne Serverparameter. Der Ortsfilter `loc` braucht Vortageslevel (fest) und das 4-h-Extrem (aus den
Bars des Live-Stroms) – im Browser rechenbar [Vorschlag, R4b].

### 4.2 Modus „kalibriert" (Ereignis nach `r2-prereg-3`, nur nach bestandener R2)

| Zustand | Zeitpunkt | sicher bekannt | Anzeige |
|---|---|---|---|
| E1 Ereignis offen | erste Episode des Ereignisses in S2 | Seite, Stufen bisher, Σ G, Σ N bisher, Größe relativ zum Umsatz der Vorstunde, ATR | nur mit „frühe Hinweise": Umriss mit Ring |
| E2 Ereignis bestätigt | **spätestes Ende + 30 s + 61 s** (`decisionTime`) | alle Bedingungen der gewählten Zelle inkl. „Preis hält bis zur Erkennung" | gefüllte Raute mit Ring, „kalibriert (live)"; „geprüft" nur am ersten Marker je 15 min (Entclusterung kausal, wie `Declusterer`) |
| E3 geprüft / nachgerechnet | wie S5/S6 | – | – |

Hinweis für den Nutzer: Die Kalibrierung prüft nur „den ersten Marker je 15 min" auf der Nachrechnung; Live-Marker
und spätere Marker im selben Fenster sind davon **nicht** gedeckt (REFILL-KALIBRIERUNG §9) – Tooltip sagt das.

**Befund (kein Eingriff in die eingefrorene Präregistrierung):** Die Gültigkeit eines Ereignisses hängt an den
Kennzeichen seiner Episoden. Deren Fenster endet bei t_last + 30 s ≤ Erkennung, ist also zur Erkennung bekannt –
**außer** nachträglich erkannten Buchfehlern (Probe weicht ab → Zeitraum seit der letzten guten Probe, bis 5 min
zurück). Die Nachrechnung benutzt diese späteren Prüfergebnisse; live kann ein bei +91 s bestätigtes Ereignis
deshalb in seltenen Fällen noch widerrufen werden. Das betrifft nur Datengültigkeit, nicht den Kurs; Häufigkeit =
Anteil der Tage mit `snapshotMismatches`/`restMismatches` (in `refill_status.stats`).

### 4.3 Wie viele Fehlalarme? – Messvorschlag vor dem Bau

„Fehlalarm" heißt hier ausschließlich: **vorläufig gezeigt, später verworfen**. Gemeint ist **nicht**, ob der Kurs
danach hielt – das ist die Zielgröße der Kalibrierung und wird hier **nicht** berechnet.

Grobe Größenordnung aus schon dokumentierten Zahlen (keine neue Auswertung): Episoden mit G · P ≥ 100 000 USDT
gegenüber Standard-Kandidaten (KONZEPT-REFILL §4/§10): BTC 3.12. 115 797 → 3 945 (3,4 %), BTC 6.12. 22 907 → 678
(3,0 %), ETH 36 435 → 1 788 (4,9 %) bzw. 9 345 → 326 (3,5 %). **S1 als Marker wäre also zu ≈ 95–97 % ein
Fehlalarm** – deshalb kein S1-Marker.

Messung (Skript außerhalb von `calib`, nur lesend, nur gespeicherte Eingangsgrößen):
- **Tage**: nur die **Einstelltage** 30.11., 1.12., 3.12., 6.12. (dort sind Anzahlen laut §13 der Präregistrierung
  ohnehin offen); Prüf- (2./4./5./7.12.) und Nachmesstage (8.–21.12.) **nicht**. Keine Kurse nach der Erkennung,
  keine Erst-Durchgangs-Rechnung, kein Eintrag ins Kalibrier-Protokoll.
- **Manuell** (Standardregler und 2–3 weitere Einstellungen) je Symbol-Tag:
  `p2 = #Kandidaten / #(G·P ≥ min, Ausschluss-Kennzeichen 0, V0/V1 bekannt, V1 > 0, N ≥ npct·G, V0-Bedingungen,
  x2 < xbp)` – x2 (Xmax bis t_last + 2 s) als Näherung für „Xmax bis S2" (eher zu streng, also Fehlalarme eher
  unterschätzt; Grenze nennen). `p3` = Anteil der S3-Fälle, die durch eine Lücke in (t_last + 10 s, t_last + 30 s]
  oder eine nachträgliche Probe ausfallen – aus `refill_gap` und `stats.badRanges` gegen die Zeitpunkte gerechnet.
  Ergebnis: Fehlalarme je Stunde und Anteil je Zustand.
- **Kalibriert** (erst nach `tune`, nur die gewählte Zelle, nur Einstelltage): Anteil der Ereignisse, deren erste
  Episode alle Teilbedingungen erfüllt, die bei +91 s **nicht** Refill-Ereignis der Zelle sind – nur mit Größen bis
  zur Erkennung.
- **Live gemessen** (ab R4c): tatsächliche Verwerfungsquoten je Zustand täglich in `refill_live_cmp`; Vergleich mit
  der Vorab-Schätzung.

Entscheidungsregel [Vorschlag]: Ein Zustand wird im Standard nur gezeigt, wenn er in ≥ 90 % der Fälle bestätigt
wird; erwartet: S3/S4/S5 ja, S2 nein (bleibt zuschaltbar).

## 5. Verhältnis Live ↔ Batch

### 5.1 Speicherung [Vorschlag, Migration 0025]

Live-Ergebnisse **nicht** in `refill_episode` (Schlüssel ohne `src`, Batch löscht nach `rv`, Kalibrierung liest
`src = 1`; §1). Eigene, kleine Tabellen, Rolle `of_refill_live` (LOGIN, CONNECTION LIMIT 3, liest `symbol`,
`book_*`, `refill_episode`, `refill_status`, `refill_cand`; schreibt nur `refill_live_*`); `of_api` liest
`refill_live_cand/status/span`.

| Tabelle | Inhalt | Umfang |
|---|---|---|
| `refill_live_cand` | bestätigte (S4) Episoden der Obermenge, Spalten wie `refill_cand` (+ `flags`, `state` 4/5, `withdrawn`) | ≈ 90–170 Tsd. Zeilen je BTC-Tag (wie `refill_cand`), Aufbewahrung 10 Tage |
| `refill_live_hour` | je Symbol, Tag, Stunde, Seite: Zähler wie `refill_hour` + Hash über alle gespeicherten Episodenzeilen der Stunde | klein |
| `refill_live_span` | abgedeckte Zeiträume und Lücken mit Grund (`catching_up`, `book_gap`, `trades_gap`, `trades_stall`, `late`, `detector_down`) | klein |
| `refill_live_status` | je Symbol: `processed_to` (Ereigniszeit), `live_to` (Wasserstand, §6.3), Verzug, Lauf-ID, Herzschlag | 2 Zeilen |
| `refill_live_cmp` | je Symbol-Tag: Vergleichszahlen §5.2 | klein |

Vollständige Episodenzeilen (alle ≥ F, ≈ 1,1 Mio./Extremtag beider Symbole) gehen **nicht** in die DB, sondern
gestaucht in eine Datei je Symbol-Tag im Arbeitsverzeichnis des Detektors (Format `episodeText` des Batch,
≈ 40–60 MB/Tag zstd [Annahme], 7 Tage) – nur für die Ursachensuche bei Abweichungen.

**Ersetzen am Folgetag:** nichts wird gelöscht oder überschrieben; die API nimmt je Symbol-Tag den Batch, sobald
er gespeichert und abgeleitet ist (§6.3). Live-Zeilen bleiben 10 Tage für den Vergleich.

### 5.2 Übereinstimmung laufend messen

Nach jedem gespeicherten Batch-Tag (Timer; der Detektor prüft stündlich `refill_status.finished_at`, nicht im
Fenster 07:45–09:30 UTC, nicht während die Sperre 7042029 gehalten wird):

| Kennzahl | Definition | Erwartung | Schwelle |
|---|---|---|---|
| K0 Abdeckung | Anteil des Tages, den Live ohne Lücke abdeckte | ≥ 99 % an normalen Tagen | Hinweis < 95 % |
| K1 Stunden | Zähler je Stunde/Seite (`n_all`, `n_stored`, `g_all`, `q_trades`) und Zeilen-Hash gleich – nur Stunden, die beide ganz gültig rechneten | 100 % | **Alarm-Hinweis bei jeder abweichenden Stunde** (beide rechnen ganzzahlig auf denselben Daten) |
| K2 Obermenge | Jaccard der Schlüssel (`refill_live_cand` ↔ `refill_cand`), außerhalb von Lücken beider Seiten ±30 s; Feldgleichheit der gemeinsamen Zeilen | 100 % | Hinweis < 99,9 % |
| K3 Marker | bei Standardreglern: „live gezeigt, Batch nicht" und „Batch, live nicht" (Anzahl und Anteil) | 0 | Hinweis > 0,5 % |
| K4 Zustände | Verwerfungsquote je Zustand (S2, S3, S4) | §4.3 | nur Bericht |

Anzeige: `book.sh refill-live-report [Tage]`, `/symbols` → `refills.live.agreement` (letzter verglichener Tag:
K2/K3) und in der Legende: „Live gestern: 99,8 % bestätigt (2 von 912 abweichend)". Monitor: zunächst nur
**Hinweise** (wie beim Refill-Tageslauf); Alarm erst, wenn K1 an 3 Tagen in Folge abweicht.

### 5.3 Trades live (Spool) vs. Vision-Datei (Batch)

- Beide enthalten aggTrades mit denselben Feldern; die Spool ist der **lückenlose** Feed (REST füllt WS-Lücken)
  [belegt]. Erwartung: identische aggId-Mengen. Der Trade-Recorder vergleicht live geschriebene Minuten bei der
  Finalisierung ohnehin mit dem offiziellen Tag (`recorder_quality`) – diese Zahlen zeigen vorab, wie oft Spool und
  Vision auseinanderliegen [Annahme: 0 im Regime B; nachsehen, nicht hier gemessen].
- Bekannte Ursachen für Unterschiede: Vision-Defekte (KONZEPT §4.5: Tail-Verlust bis 2026-06-09, Loch 2026-10-27),
  angehaltene Spool bei Plattenmangel (`OF_SPOOL_MIN_FREE_GB`), Absturz mit abgeschnittenem letzten Frame (Recorder
  holt per REST nach). Jede Differenz ist über die aggId exakt lokalisierbar.
- Folge: Live-Episoden sind **immer vorläufig**; die Nachrechnung aus Vision bleibt maßgeblich (KONZEPT §3.1).

## 6. Lücken, Ehrlichkeit und Transport

### 6.1 „Keine Aussage"

| Lage | Erkennung | Darstellung |
|---|---|---|
| Detektor aus / getrennt | `rstat.detector = false` bzw. kein Herzschlag > 10 s | Band „Live-Erkennung getrennt" ab `processed_to` |
| Neustart / Aufholen | `catching_up` | Band „Live holt auf" bis `processed_to`; Marker erscheinen nachträglich |
| Rückstau | `jetzt − processed_to` > 60 s | Band „Live verzögert (n s)" für den nicht verarbeiteten Teil |
| Buchlücke, Resync, Buch außerhalb des bekannten Bereichs | wie Batch (`GAP_BOOK`, `COVERAGE_OUT`) | Episoden ausgeschlossen; Lücken als Band „Lücke der Erkennung" (wie heute) |
| Trades stocken / verspätet | `trades_stall`, `late` | Band mit Grund |
| Book-Recorder schreibt keine Rohdaten (`OF_BOOK_DIFF=0`, Notbremse Platte) | keine neuen Blöcke, `book_gap` | Band „kein Orderbuch" |

Aufwärmzeit: keine eigene – nach einem Start rechnet der Detektor ab 35 min vor dem letzten Stand nach (§3.3). Nur
bei echtem Kaltstart ohne Rohdaten fehlen die ersten Sekunden bis zum ersten Schnappschuss (dort `GAP_BOOK` wie im
Batch). Gezeigte Felder der Chart-Regel hängen nicht an Alter oder Rückblick.

### 6.2 Strom zum Browser (Kanal `rfl`) [Vorschlag]

- **Detektor → API**: SSE `GET /live` im Compose-Netz (Port 7703, kein `ports`-Eintrag), höchstens 2 Clients, Muster
  `booktap.ts` (Herzschlag 2 s, Gegendruck: Client mit > 1 MB Puffer wird getrennt).
- **API**: `RflHub` analog `BookHub`; eine Upstream-Verbindung (`OF_API_REFILL_LIVE_URL`), Verteilung über
  **dieselbe** Browser-Verbindung `/api/v1/live?sym=…&ch=bars,…,rfl`. Keine zusätzliche Verbindung, die Grenze von
  4 je Besucher bleibt unberührt.
- **Nachrichten** (JSON wie `book-wire.ts`, `v = RFL_WIRE_VERSION`):
  - `rstat` – Detektor erreichbar, `catchingUp`, `processedTo`, `liveTo`, Verzug, offene Lücke.
  - `rsnap` – beim Verbinden: alle Einträge mit t0 ≥ `liveTo` − 5 min (bestätigte und vorläufige), `rseq`.
  - `rupd` – je 250 ms gebündelt: `[key, state, t0, dur, side, px, g, v0, v1, nq, x, flags]`; `state` ∈ {2 gemessen,
    3 hält 10 s, 4 bestätigt, 5 geprüft, 9 verworfen + Grund}. `rseq` lückenlos; Sprung → neu verbinden (`rsnap`).
- **Bandbreite** [Annahme, aus Tageszahlen]: Obermenge ≈ 90–170 Tsd. Episoden je BTC-Tag ≈ 1–2/s, je Episode ≈ 3
  Nachrichten à ≈ 90 B → im Mittel ≈ 0,3–0,6 kB/s je Symbol und Client; Spitzen (20 × Mittel) ≈ 10 kB/s. Zum
  Vergleich: Tiefe bis 8 kB/s, Bars 1–2 kB/s. `rsnap` ≈ 50 kB im Mittel. Falls zu viel: Bündel je Größenklasse
  (`ub`), Client wählt die Untergrenze.
- **Verträglichkeit**:
  - alter Browser + neuer Server: fragt `rfl` und `live=1` nicht an → alles wie heute.
  - neuer Browser + alter Server: `/symbols` meldet weder `live.channels` mit `rfl` noch `refills.live` → Ebene wie
    heute („Tag noch nicht abgeschlossen").
  - Server mit Kanal, Detektor aus: `rstat.detector = false` → Band „getrennt".

### 6.3 Naht Batch ↔ Live (lückenlos, ohne Doppelte)

1. **Je Symbol-Tag eine Quelle**: Tag gespeichert und abgeleitet (`refill_cand_day`) → Batch; sonst, wenn der
   Detektor den Tag abdeckt → Live; sonst `pending`/`not_computed` wie heute. Kein Mischen innerhalb eines Tags
   (auch nicht in den `tail_open`-Minuten eines `tail_pending`-Tags – dort bleibt die Lücke, ehrlich).
2. **HTTP** `/refills?…&live=1` (nur mit `live=1`, damit alte Browser nie Live-Zeilen als endgültig sehen): liest für
   Live-Tage `refill_live_cand` mit t0 < `liveTo`; Header `liveTo`, Abdeckung je Span mit `src: 'batch' | 'live'`,
   `final = false`, Cache wie nicht finale Antworten.
3. **`liveTo`** = Wasserstand: alle Episoden mit t0 < `liveTo` sind abgeschlossen **und** geschrieben (oder sicher
   keine Obermenge). Live: min(t0 der offenen Episoden, `processed_to`) – also ≈ jetzt − 90 s − Verzug.
4. **Strom** ergänzt ab `liveTo` − 5 min. Browser: Zeilen mit t0 < `liveTo` der HTTP-Antwort aus HTTP, ab dort aus
   dem Strom; Schlüssel (sym, t0, side, px) entfernt Doppelte in der Überlappung. Ist der Strom-Beginn später als
   das `liveTo` der HTTP-Antwort, wird der letzte Abschnitt neu geladen (Muster `committedTo` der Bars, KONZEPT §5.7).
5. **Wechsel auf den Batch**: Sobald ein Tag gespeichert ist, ändert sich `dataVersion`; die Ebene lädt nicht finale
   Abschnitte ohnehin nach 60 s neu. Abweichende Marker verschwinden bzw. erscheinen dabei – gezählt in K3.

## 7. Ressourcen und Last

| Größe | Zahl | Quelle |
|---|---|---|
| aggTrades | BTC bis ≈ 10,2 Mio./Tag (≈ 120/s im Mittel) | compose-Kommentar refill-batch [belegt] |
| Buchnachrichten | ≈ 10/s je Symbol (BTC Extremtag ≈ 869 000/Tag) | [belegt] |
| Episoden alle | BTC 7,41 Mio./Tag (≈ 86/s), ETH 2,83 Mio. am Extremtag | KONZEPT-REFILL §4 [belegt] |
| Episoden ≥ F | BTC bis 725 016/Tag (≈ 8,4/s), ETH 377 165 | [belegt] |
| Obermenge Chart | ≈ 90–170 Tsd. je BTC-Tag | REFILL-API [belegt] |
| Engine-Speicher | Batch BTC Extremtag, F = 1 000: Heap ≤ 162 MB; im Image unter Emulation anon ≤ 506 MB bei 192 MB Heap | [belegt] |
| Detektor-Speicher | 2 Symbole, ≈ 37 min je Tag zwei Engines je Symbol: Heap üblich 150–250 MB, schlimmster Fall ≈ 450 MB | [Annahme, in R4a messen] |
| Detektor-CPU | Batch: Extremtag BTC ≈ 8 min bei 1 CPU (Emulation) → im Mittel < 1 % eines Kerns; Spitzen (Crash-Minuten, 50 × Mittel) ≈ 0,2–0,4 CPU; Aufholen nach Release kurz voll | [Annahme] |
| DB-Last | Lesen ≈ 4 kB/s je Symbol (`book_diff`-Nutzdaten), ≈ 3 Abfragen/s; Schreiben ≈ 2 Zeilen/s + Status alle 5 s; Vergleich 1 × täglich je Symbol-Tag (≈ 0,4–0,7 Mio. Zeilen per Cursor) | [Annahme] |
| Binance | keine Verbindung, kein REST-Gewicht | V2a |

**Container-Grenzen** [Vorschlag]: `mem_limit` 768 MB (wie refill-batch, gemessen 506 MB anon im schlimmsten
Batch-Fall), `--max-old-space-size=448`, `cpus: 0.5`, `pids_limit: 32`, `oom_score_adj: 1000` (bei Speichermangel
zuerst dieser Dienst – er holt selbst nach).

**Summe der Grenzen auf dem VPS** (4 Kerne, 16 GB) [belegt, compose]: dauerhaft DB 6 + API 0,6 + Recorder 2,0 +
Book-Recorder 0,5 + oi 0,19 + funding 0,19 = **9,5 GB / 4,7 CPU**; mit Detektor **10,3 GB / 5,2 CPU**; zeitweise
+ refill-batch 0,77 GB / 1 CPU bzw. importer 1,2 GB / 1 CPU → Spitze **≈ 11,5 GB / 6,2 CPU** (Grenzen, nicht
Verbrauch; CPU-Grenzen sind überbucht, das ist so gewollt). Dazu die fremden Dienste – **ihr Verbrauch ist hier
nicht bekannt** [offen: vor R4a `docker stats`/`free` ansehen].

## 8. Betrieb

- **Compose**: Dienst `refill-detector` im eigenen Profil `refill-live` (startet nie von selbst; Muster oi-recorder),
  Image wie alle, `read_only`, `cap_drop: ALL`, Volumes: Spool **nur lesend**
  (`/var/lib/orderflow-binance/data/live:/spool:ro`), Arbeitsverzeichnis `/var/lib/orderflow-binance/refill-live:/work`.
  Healthcheck `fetch('http://127.0.0.1:7703/health')`: gesund, wenn Verzug < 120 s oder Aufholen voranschreitet.
  [Annahme: Spool-Dateien sind für die Container-UID lesbar – wie das Rohdatenarchiv für refill-batch.]
- **Befehle** (`deploy/book.sh` → `bin/book-ctl.sh`): `refill-live-start`, `refill-live-stop` (Haltemarke
  `refill-live.stopped`, `release.sh` respektiert sie wie bei oi), `refill-live-health`, `refill-live-report [Tage]`.
- **Monitor** (`orderflow-monitor`): optional wie oi – angehalten = Info; soll laufen und ist nicht gesund = Hinweis;
  Verzug > 10 min = Hinweis; K1-Abweichung 3 Tage in Folge = Alarm.
- **Abschalt-Schalter**: (1) `refill-live-stop`; (2) API `OF_API_REFILL_LIVE_URL` leer → Kanal `rfl` nicht
  angeboten; (3) API `OF_API_REFILL_LIVE_HTTP=0` → `live=1` liefert `pending` wie heute; (4) Browser-Schalter
  „Live-Marker" in der Ebene.
- **Rollout**: Release mit `--migrate 0025` (Tabellen, Rolle, Härtungscheck-Zeile) → `refill-live-start` (R4a, stumm)
  → 7 Tage beobachten → API/Web-Release (R4b) → R4c.
- **Rückweg**: Detektor anhalten; API ohne URL; Tabellen dürfen bleiben (keine Abhängigkeit), sonst Down-Migration.
- **Refill-Timer**: unberührt – eigene Tabellen, eigene Rolle, kein Advisory-Lock 7042029. Der Detektor liest
  `book_diff` nur am aktuellen Rand (im Cache), der Batch stundenweise mit Pause; der tägliche Vergleich wartet, bis
  kein Timerlauf aktiv ist. `refill-export.sh` zählt Verbindungen von `of_api`; der Detektor nutzt eine eigene
  Rolle. Die offene tägliche RPI-Prüfung (KONZEPT-REFILL §2.3, „[offen, R4]") gehört **nicht** in den Detektor
  (keine Binance-Verbindung) – besser in den Timer.

## 9. Etappen, Abnahme, Tests

### R4-0 Rohdaten sichern (sofort, klein)

Für die Wiedergabe-Tests müssen Buch-Rohdaten **und** Spool eines Extrem- und eines Normaltags auf dem Mac liegen.
Fristen: Spool 7 Tage ab heute (3.12. ≈ bis 10.12., 6.12. ≈ bis 13.12.), `book_diff` 14 Tage (3.12. bis 17.12.,
6.12. bis 20.12.). Inhalt: `book_snap/diff/gap` D − 1 h … D + 1 Tag + 20 min (schon als Export für R0 vorhanden
[Annahme, prüfen]), Spool-Stunden D − 1 h … D + 1 Tag + 5 min, Vision-Dateien D − 1 … D + 1. Größe ≈ 0,3–0,5 GB je
Symbol-Tag [Annahme]. Nur lesend auf dem Server, Ablage außerhalb des Repos.

### R4a Detektor stumm (Vergleich)

Umfang: Kern-Ergänzungen (§3.4: Buch-Zustandsautomat aus `book-source.ts` in den Kern, additive Engine-Rückmeldungen,
Spool-Leser), Dienst `refill-detector` (V2a), Migration 0025, Rolle, Befehle, Monitor-Hinweise, Vergleich §5.2.
Kein Chart, kein API-Kanal.

Abnahme:
1. Wiedergabe-Test grün (unten).
2. Server: 7 Tage in Folge K1 = 100 % in allen beidseitig gültigen Stunden **oder** jede Abweichung erklärt
   (z. B. Vision ≠ Spool, per aggId belegt).
3. Verzug im Mittel ≤ 15 s, 99 % ≤ 30 s; RSS ≤ 60 % der Grenze; CPU im Mittel ≤ 5 % eines Kerns.
4. Recorder unberührt: deren Health, Warteschlangen und Lücken unverändert gegenüber den 7 Tagen davor.
5. Neustart-Test: Detektor 30 min anhalten → nach Start ist die Zeit nachgeholt, K1 für die Tage gleich.

Wiedergabe-Test (Kern der Nachweisbarkeit):
- **T1 Pfad-Gleichheit** (CI, auf dem Mac): Ein gespeicherter Tag wird einmal über den Batch-Pfad (`bookEvents` +
  `feed`) und einmal über den Live-Pfad (Buch-Zustandsautomat mit **zufälliger Stückelung und Ankunftsreihenfolge**
  wie beim Mitlesen der DB, Spool-Leser, `RefillMerger`, Tageswechsel mit zwei Engines) gerechnet, beide mit
  denselben Vision-Trades. **Toleranz 0**: Episodenzeilen (`episodeText`), Stunden und Lücken bytegleich.
- **T2 Tradequelle**: wie T1, Live-Pfad mit Spool statt Vision. Erwartung: 0 aggId-Unterschiede; sonst Bericht der
  Unterschiede und Gleichheit aller Episoden außerhalb von ±90 s um jede abweichende aggId.
- **T3 Startpunkt**: Live-Start zu 20 zufälligen Zeitpunkten; ab Start + 35 min bytegleich mit dem Batch (Ausnahme
  §3.3 wird erkannt und gemeldet).
- **T4 Störungen**: Spool-Verzug bis 5 s, Trades-Stillstand, später gefüllte Lücke, Buch-Resync, Probe-Abweichung
  (nachträgliche Kennzeichnung), Abbruch mitten im Block → Kennzeichen wie im Batch, `lateEvents` nur im
  absichtlichen Verspätungsfall.
- **T5 Zwischenstände** (Eigenschaftstest): Werte bei S2 (V0, V1(1 s), N) = Werte der fertigen Zeile; Zustände
  monoton; jede S4-Zeile ist genau eine Batch-Zeile.

### R4b Bestätigte Live-Marker im Chart (S4/S5)

Umfang: `refill_live_cand` füllen, API `/refills?live=1` mit `liveTo` und `src`-Abdeckung, `RflHub` und Kanal `rfl`
(nur `rstat`, `rsnap`, `rupd` ab Zustand 4), Ebene im Browser (Darstellung §4.1, Bänder §6.1, Legende mit K3),
Schalter „Live-Marker".

Abnahme: Naht-Tests (Mitternacht, Batch-Wechsel, Neustart des Detektors, Neuverbindung des Browsers) ohne Lücke und
ohne Doppelte; Verträglichkeitsmatrix alt/neu (§6.2) automatisiert; Bandbreite je Client gemessen ≤ 2 kB/s im
Mittel; 7 Tage K3 ≤ 0,5 %.

### R4c Vorläufige Zustände

Umfang: Zustände S2/S3 und „verworfen" im Strom; „frühe Hinweise" zuschaltbar, Standard aus; Verwerfungsquoten K4.
Option (eigene Entscheidung): Roh-Zapfstelle im Book-Recorder (V2b) für ≈ 1 s Verzug, mit nahtlosem Übergang DB →
Zapfstelle über u.

Abnahme: Verwerfungsquoten im Rahmen der Vorab-Schätzung (§4.3) ± Faktor 2; kein Flackern (automatischer Test:
Zustandsfolgen monoton, ≤ 4 Neuzeichnungen/s); bei Zapfstelle zusätzlich: Recorder-Health unverändert, Tap-Fehler
gezählt, Abschaltbar per Umgebungsvariable.

### R4d „Kalibriert" live (nur wenn R2 besteht)

Umfang: Ereignisbildung live (61 s Rückhalt, `buildEvents` unverändert), Kontext (Umsatz der Vorstunde, ATR aus
Sekundenbars), genau die Zelle aus `selection.json`, kausale Entclusterung; Zustände E1/E2.
Abnahme: Wiedergabe – Ereignisse live = Ereignisse der Kalibrier-Bausteine auf demselben Tag (bitgleich bis auf
nachträgliche Probe-Kennzeichen, die gezählt werden).

Benachrichtigungen (Ton, Telegram o. ä.): **ausdrücklich später**, frühestens nach R4b + 2 Wochen K3-Messung.

## 10. Risiken

| Risiko | Wirkung | Gegenmittel |
|---|---|---|
| Verzug 10–12 s wirkt „nicht live" | Enttäuschung | ehrlich beschriftet; Option Zapfstelle (R4c) |
| Spool und Vision weichen ab | Live-Marker ≠ Nachrechnung | K1/K2 täglich, per aggId lokalisierbar; Batch bleibt Wahrheit |
| Detektor braucht mehr Speicher als geschätzt | Neustart, Aufholen | `oom_score_adj` 1000, Messung in R4a, Grenze anpassen |
| Aufholen nach jedem Release liest bis 35 min + Ausfallzeit aus `book_diff` | kurzzeitige DB-Last | stundenweise mit Pause wie Batch |
| Spool angehalten (Platte) | Trades fehlen | Band „keine Aussage", Monitor-Hinweis |
| Nutzer liest vorläufige Marker als Signal | falsche Sicherheit | Zustände sichtbar verschieden, Tooltip, S2 standardmäßig aus, Legende mit Bestätigungsquote |
| Engine-Änderung verändert Batch-Ergebnisse | Datenkorrektheit | nur additive Rückmeldungen, T1 bytegleich, keine neue Regelversion |

## 11. Offene Entscheidungen für den Nutzer

1. **Bauweise**: eigener Dienst, der die gespeicherten Daten mitliest (V2a).
   *Empfehlung: ja.* Er stört die Aufzeichnung nie und kann exakt mit der Nachrechnung verglichen werden.
2. **Testdaten jetzt sichern** (je ein ruhiger und ein extremer Tag, Orderbuch + Trade-Spool, ≈ 1–2 GB auf dem
   Mac). Die Spool des 3.12. verschwindet um den 10.12.
   *Empfehlung: ja, diese Woche* – sonst lässt sich der wichtigste Test (Live-Weg = Nachrechnung) nur mit neueren,
   ruhigeren Tagen machen.
3. **Noch schneller (≈ 1 s statt ≈ 10 s)** über eine Zapfstelle im Buch-Recorder.
   *Empfehlung: jetzt nicht.* Erst R4a/R4b 1–2 Wochen nutzen; der wichtigste Zustand „Preis hält (10 s)" kommt
   ohnehin erst 10 s nach dem Angriff.
4. **Was standardmäßig sichtbar ist**: Live-Marker ab „Preis hält (10 s)" an, „frühe Hinweise" aus, kein
   „Angriff läuft"-Marker.
   *Empfehlung: so.* Frühe Hinweise wären nach grober Rechnung oft falsch, „Angriff läuft" zu ≈ 95 %.

## 12. Was in diesem Konzept nur angenommen ist

Speicher- und CPU-Bedarf des Detektors, Spitzenraten (Faktor 20–50 über dem Mittel), Bandbreite je Client, Größe der
Episodendateien und Testexporte, Lesbarkeit der Spool im Container, Abfragbarkeit der Recorder-Health im
Compose-Netz, Gleichheit Spool ↔ Vision im heutigen Regime, Verbrauch der fremden Dienste auf dem VPS, Vorhandensein
der R0-Exporte auf dem Mac. Alles davon wird in R4-0/R4a gemessen, bevor etwas im Chart erscheint.
