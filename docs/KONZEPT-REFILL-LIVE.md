# Konzept „Refill R4 – Live-Erkennung"

Stand 2026-12-08 (3. Fassung nach Review und Nachreview), Grundlage `main` = `5f52d42`. **Nur Konzept, kein
Produktivcode.** Begriffe wie in `docs/KONZEPT-REFILL.md`: „Refill" bzw. „nachgeladen", nie „Iceberg" oder „versteckte
Order". Kennzeichnung: **[belegt]** = im Code bzw. in Dokumenten nachgesehen, **[gemessen]** = lokal an vorhandenen
Exporten gemessen (nur Größen, keine Zielgröße), **[Annahme]** = Schätzung bis zur Messung, **[Vorschlag]** = Entwurf.

---

## Kurzfassung für den Nutzer

**Was du bekommst.** Refill-Marker erscheinen schon während des Handelstags, zuerst **vorläufig** („Preis hält"),
dann **bestätigt**. Die Nachrechnung am Folgetag bleibt die Wahrheit und ersetzt die Live-Marker; wie oft beide
übereinstimmen, steht täglich in der Legende.

**Wie es gebaut wird.** Ein eigener kleiner Dienst liest **dieselben gespeicherten Daten** wie die Nachrechnung
(Orderbuch aus der Datenbank, Trades aus der Spool-Datei des Trade-Recorders) und rechnet mit **demselben Kern**. Er
spricht nicht mit Binance und ändert nichts am Code der Recorder. Gemeinsam bleiben Datenbank und Server – dafür feste
Grenzen (Speicher, CPU mit niedrigem Vorrang, höchstens 2 DB-Verbindungen, gedrosseltes Lesen), und die Abnahme prüft,
dass die Aufzeichnung unverändert läuft.

**Wann du einen Marker siehst** – Beispiel: der Angriff an einer Stufe endet um 10:00:00, Buch-Blöcke 2 s (ab der
stummen Phase, s. u.):

| Zustand | erscheint | kann noch verschwinden? | ab Etappe |
|---|---|---|---|
| „Preis hält (10 s)" – vorläufig | 10:00:10 … 10:00:14 | selten, nur bei einer Datenlücke | **R4b, die erste sichtbare** |
| „bestätigt (live)" | 10:00:30 … 10:00:34 | sehr selten (spätere Buchprüfung) | R4b |
| früher Hinweis (zuschaltbar, Standard aus) | 10:00:01,5 … 10:00:05 | **oft** (ob der Preis hält, ist noch offen) | R4c |
| nachgerechnet | Folgetag | nein | wie heute |

Fachlich festgelegt sind 1,1 s, 10 s und 30 s nach dem Ende; dazu kommt der Weg durch Datenbank und Spool, im Mittel
≈ 2 s. Mit den heutigen 10-s-Blöcken wären es im Mittel ≈ 6 s, bis 12 s, und die Marker kämen im 10-s-Takt gebündelt.
Die 2-s-Blöcke kosten laut Messung an deinen gespeicherten Tagen ≈ 1–1,4 % mehr Speicher für die Buch-Rohdaten
(geschätzt ≈ 2,5 % mit Datenbank-Verwaltung); die Aufbewahrung bleibt 14 Tage. Nebeneffekt: bei einem Absturz des
Buch-Recorders gehen höchstens 2 s statt 10 s verloren. Einen „Angriff läuft"-Marker gibt es nicht (≈ 95–97 % würden
wieder verschwinden). „Kalibriert" (nur wenn R2 besteht) steht erst 91 s nach dem letzten Angriff fest.

**Ehrlichkeit.** Wo der Dienst nichts sicher sagen kann (Neustart, Release, Lücke, Rückstau), zeigt der Chart ein Band
„Live: keine Aussage" mit Grund. Jedes Release startet Recorder und Dienst neu – das gibt jeweils ein kurzes Band.

**Zeitplan (grob).**
- bis ≈ 20.12.: Dienst lokal bauen, an 3.12./6.12. prüfen (Live-Weg = Nachrechnung), Bedarf messen;
- ab ≈ 23.12.: Dienst läuft **stumm** auf dem Server und vergleicht nur; darin, nach ≈ 1 Woche, Umstellung auf
  2-s-Blöcke (vorher geprüft);
- ≈ Mitte Januar: erste sichtbare Marker („Preis hält", „bestätigt");
- danach frühe Hinweise; „kalibriert" live nur nach bestandener R2; Benachrichtigungen später.

**Bitte ausdrücklich bestätigen – Release-Pause bis ≈ 23.12.** Die Nachmessung der Kalibrierung (8.–21.12.) ist die
unberührte Prüfung. Bis sie gespeichert ist, kein Release, das die Nachrechnung oder den Buch-Recorder ändert (Bezug:
der heute ausgerollte Stand 74bc338). Für andere Vorhaben heißt das: Änderungen an Refill-Kern, Nachrechnung oder
Buch-Recorder warten. Weiter möglich: reine Deploy-Skripte ohne neues Image (z. B. der Spool-Export) und lokale Arbeit.
Web/API-Releases gehen technisch auch, aber jedes neue Image startet den Buch-Recorder neu (Lücke von Sekunden auf
einem Nachmesstag) – deshalb nur, wenn nötig.

**Deine Entscheidungen** (Details §12):
1. Eigener Dienst, der mitliest – *Empfehlung: ja.*
2. Testdaten (Trade-Spool 2.12. 23 Uhr bis 9.12.) sichern, heute und morgen; Befehle sind fertig – *Empfehlung: ja.*
3. Buch-Blöcke 2 s statt 10 s, in der stummen Phase – *Empfehlung: ja.*
4. Anzeige: „Preis hält" und „bestätigt" an, frühe Hinweise aus – *Empfehlung: so.*
5. Release-Pause bis ≈ 23.12. wie oben – *Empfehlung: ja.*

---

## 1. Ausgangslage (im Code geprüft)

| Baustein | Stand [belegt] | Bedeutung für R4 |
|---|---|---|
| Kern `packages/core/src/refill` | `RefillEngine` rein, deterministisch, Speicher über ≈ 125 s Historie; `RefillMerger` mit Wasserstand, gleich dem Batch-Pfad getestet | rechnerisch inkrementell verwendbar (§3.5) |
| Engine tagesbezogen | `dayStart/dayEnd/dayIndex`, Ausgabe nur für t0 im Tag | je UTC-Tag eine Engine (§3.4) |
| Batch `apps/refill` | Buch aus `book_snap/diff/gap` ab Schnappschuss ≤ D − 35 min bis D + 1 Tag + 2 min, Vision-Trades, Proben mit nachträglicher Kennzeichnung; Lücken und Schnappschüsse werden **vorab** gelesen, Ordnung nach u | Live hat dieses Vorwissen nicht (§3.2) |
| Timer | `orderflow-refill` 10–22 UTC alle 2 h; D wird `tail_pending` mit der Vision-Datei von D, `ok` mit der von D + 1 | Live überbrückt bis ≈ 2 Tage |
| Tabellen | `refill_episode.src` vorhanden, Primärschlüssel **ohne** `src`; Batch löscht je Tag nach `rv` | Live nicht in `refill_episode` |
| Book-Recorder | Block wird geschrieben, wenn eine Nachricht mit T ≥ Blockbeginn + `OF_BOOK_BLOCK_MS` kommt (Raster, Standard 10 000, Untergrenze 1 000); Schnappschüsse schließen den Block vorher; Schreibtakt 1 s, Rückstau bis 48 MB, bei DB-Störung Backoff bis 30 s; Live-Tap sendet nur 10-Tick-Zeilen | Verzug §2.2; Tap taugt nicht als Quelle |
| Trade-Recorder | Spool im Vision-CSV-Format, je Flush (≤ 1 s, Stundenwechsel) ein zstd-Frame mit fsync, nur der geordnete Feed; 7 Tage (Tag X weg in der ersten Stunde von X + 8); Health im Compose-Netz (`gapOpen`, `spoolEnabled`, `wsConnected`) | Quelle mit Eigenheiten (§3.3) |
| Live-Transport | SSE mit **JSON** (`wire.ts`, `book-wire.ts`), Kanäle per `ch` in **einer** Verbindung; Client mit > 256 KiB Rückstand wird getrennt; 4 Live-Verbindungen je Adresse (nginx) | Kanal `rfl` mit Größen-Untergrenze (§6.2) |
| Datenbank | `max_connections = 30`; Rollen-Grenzen of_api 16, of_recorder 4, of_book 3, of_refill 3, of_oi 2 | Verbindungsbudget §7.3 |
| Kalibrierung | Nachmessung 8.–21.12. auf `refill_episode`, „die eigentlich unberührte Prüfung" | Batch-Pfad bis ≈ 23.12. einfrieren (§9) |

Richtigstellungen zum ursprünglichen Auftrag: `wire.ts` ist JSON, nicht binär (binär ist nur RFL1 über HTTP);
„bestätigt ≈ 91 s" gilt nur für das **kalibrierte Ereignis** – die manuelle Regel bewertet Episoden, vollständig bei
t_last + 30 s; beide vorhandenen Live-Taps liefern Verdichtungen, keine Rohdaten.

## 2. Architektur

### 2.1 Varianten

| Kriterium | V1 eigene Binance-Verbindungen | **V2a liest DB (Buch) + Spool (Trades)** | V2a-kurz: wie V2a, Buch-Blöcke 1–2 s | V2b Roh-Zapfstelle im Book-Recorder | V3 Einbau in den Book-Recorder |
|---|---|---|---|---|---|
| Abweichung vom Batch | systematisch (eigene Synchronisation, Coverage, Fenster, Resync-Punkte) | **Ziel bytegleich**, Nachweis Wiedergabe T1; Rest: Spool ≠ Vision, späte Proben (§3.2) | wie V2a | wie V2a, dazu Nachrichten, die bei Absturz nie in die DB kommen (dort ohnehin Lücke) | Buch gleich, Trades ohne REST-Füllung lückig |
| Ausfall-Isolation | getrennter Prozess, aber **gemeinsame IP-Grenzen** bei Binance | kein Code in den Recordern; Kopplung über DB und Host (§7) | wie V2a; Recorder-Konfiguration geändert, nicht der Code | neuer Code im Book-Recorder (lesend, Fehler gefangen) | schlecht (gleicher Container 0,5 CPU/512 MB) |
| Verzug Buch (§2.2) | ≈ 0,1–0,5 s | 0,2–11,7 s, Mittel ≈ 6 s, **gebündelt im 10-s-Takt** | 2 s: 0,2–3,7 s, Mittel ≈ 2 s; 1 s: 0,2–2,7 s, Mittel ≈ 1,4 s | ≈ 0,1–0,5 s | ≈ 0,1 s |
| Kosten | eigenes Buch, REST-Gewicht | ≈ 4 kB/s DB-Lesen je Symbol | + 1,0–1,4 % (2 s) bzw. 2,1–2,9 % (1 s) `book_diff` [gemessen] + Zeilenaufwand [Annahme] | Zapfstelle + zweite Quelle | geringste |
| Nachholen nach Neustart | nein | ja | ja | nur mit DB-Weg | nein |
| Testbarkeit | nur Kern | voll inkl. Eingangspfad | voll | Kern voll, Tap eigens | Kern |

### 2.2 Verzug im Einzelnen [belegt + Annahme]

Weg eines Buchereignisses der Zeit X: Block schließt bei der ersten Nachricht ≥ nächste Blockgrenze (≤ 0,1 s danach)
→ Warteschlange, Schreibtakt ≤ 1 s → Detektor bemerkt es (Prüfung `book_status` alle 0,5 s [Vorschlag]) → Rechnung
≈ 0,1 s. Die Spool liegt ≤ 1 s + Lesetakt 0,25 s zurück; der Wasserstand wartet auf den langsameren Strom.

| Blocklänge B | Verzug Buch (min … max, Mittel) | sichtbar |
|---|---|---|
| 10 s (heute) | 0,2 … 11,7 s, ≈ 6 s | Zustände springen im 10-s-Takt; der frühe Hinweis (fachlich +1,1 s) kommt etwa dort, wo ohne Verzug schon „Preis hält" stünde |
| 2 s | 0,2 … 3,7 s, ≈ 2 s | kaum gebündelt |
| 1 s | 0,2 … 2,7 s, ≈ 1,4 s (Spool ähnlich) | nicht gebündelt |

Bei DB-Störung: Minuten (Backoff, Rückstau) – dann Band „verzögert".

### 2.3 Kürzere Blöcke bewertet

- **Größe [gemessen]**: Die vier vorhandenen Exporte (`refill-dev`, BTC/ETH 3.12./6.12., je ≈ 876 000 Nachrichten,
  D−1 23:20 … D+1 00:10) mit demselben Kodierer (`encodeBookBlock` + zstd Stufe 3 wie der Recorder) neu gepackt. Bei
  10 s ist das Ergebnis bytegleich mit dem Original (Methode bestätigt).

  | Datei | 10 s (MB) | 5 s | 2 s | 1 s | Blöcke 10 s → 1 s |
  |---|---|---|---|---|---|
  | BTC 3.12. | 490,8 | +0,15 % | +0,95 % | +2,13 % | 10 444 → 90 771 |
  | BTC 6.12. | 330,6 | +0,35 % | +1,44 % | +2,92 % | 10 422 → 90 748 |
  | ETH 3.12. | 444,5 | +0,31 % | +0,97 % | +2,06 % | 10 430 → 90 746 |
  | ETH 6.12. | 321,9 | +0,24 % | +1,03 % | +2,39 % | 10 428 → 90 754 |

  Dazu je zusätzlicher Zeile Tabellen-, Index- und TOAST-Aufwand ≈ 150–200 B [Annahme] → 2 s ≈ +1,5 %, 1 s ≈ +3–4 %.
  Summe 2 s ≈ **+2,5 %**, 1 s ≈ **+5–7 %**. Bei ≈ 9–13 GB `book_diff` (14 Tage, beide Symbole, je nach Markt) sind
  das ≈ +0,3 GB bzw. ≈ +0,6–0,9 GB. Aufbewahrung bleibt 14 Tage.
- **CPU Book-Recorder [gemessen, Mac]**: Kodieren + zstd je Symbol-Tag 5,6–11,1 s (10 s) bzw. 6,7–11,7 s (1 s), also
  +5–19 % auf ≈ 0,01 % eines Kerns – vernachlässigbar.
- **DB-Last [Annahme]**: Zeilen × 4,4 (2 s) bzw. × 8,7 (1 s); geschrieben wird weiter im 1-s-Takt in einer
  Transaktion (heute ≈ 10 Transaktionen/min à ≈ 18 ms) → bei 2 s ≈ 30/min, ≈ 1 % eines DB-Kerns. Rückstau: Grenze in
  Bytes (48 MB, je Eintrag 200 B Pauschale) wird ≈ 1–2 % früher erreicht; nach einem DB-Ausfall enthält die
  Nachhol-Transaktion ≈ 4,4-mal so viele einzelne INSERTs – unkritisch, aber in T4 enthalten.
- **Vorteil**: Bei einem Absturz des Book-Recorders geht der offene Block verloren – künftig ≤ 2 s statt ≤ 10 s.
- **Batch**: Die Nachrechnung liest nach Zeit (`ts`, `t_last`) und Nachrichten, nicht nach Blöcken
  (`book-source.ts` ab t0 − 60 s; `store.ts` über `t_last`); erwartet bytegleich. **Nachweis vor der Umstellung**
  (Test T6, §10): Exporte in 2-s-Blöcke umpacken, Batch auf beiden Fassungen rechnen, Ausgabe bytegleich. Keine neue
  Regelversion.
- **Recorder selbst**: T6 prüft nur den Leser. Vor der Umstellung laufen die Tests des Book-Recorders zusätzlich mit
  `blockMs` 2 000 (heute durchweg 10 000); nach der Umstellung `book-check verify` über die ersten Stunden und K1 über
  die Umstellung.
- **Nachmessung 8.–21.12.**: Die Umstellung braucht einen Neustart des Book-Recorders (neue Umgebung → Buchlücke von
  Sekunden). Deshalb **erst nach ≈ 23.12.**, als eigener Schritt in der stummen Phase (R4a-2s, §10) – gemessen,
  bevor etwas im Chart erscheint.

### 2.4 Empfehlung

**V2a, Start mit 10-s-Blöcken (R4a-Server), Umstellung auf 2-s-Blöcke noch in der stummen Phase (R4a-2s), erste
sichtbare Marker danach (R4b); Zapfstelle (V2b) nur, falls 2 s im Gebrauch nicht reichen** (nicht erwartet). Begründung: V2a ist die einzige Variante ohne Code in den Recordern, mit demselben
Eingang wie der Batch und mit Nachholen nach Ausfällen. 2-s-Blöcke holen den größten Teil des Verzugs ohne Code im
Recorder (≈ 2 s statt ≈ 6 s im Mittel) für ≈ 2,5 % Speicher; 1 s brächte nur ≈ 0,6 s mehr für den doppelten Aufwand.
Der Buch-Automat wird von Anfang an quellenneutral (Ordnung nach u) gebaut, damit eine Zapfstelle später nur eine
zweite Quelle wäre.

## 3. Datenfluss und Zeitabgleich

### 3.1 Überblick [Vorschlag]

```
book-recorder ──► DB book_snap/diff/gap/status ──(eine REPEATABLE-READ-Transaktion je Abfrage)──┐
recorder ───────► Spool <SYM>/<Tag>/<HH>.csv.zst (nur lesend gemountet) ───(Lesetakt 0,25 s)────┤
                                                                                                ▼
         refill-detector: je Symbol Buch-Automat (Proben wie Batch, Rückschau 120 s) + Spool-Leser
                          + RefillMerger + RefillEngine je UTC-Tag
           ├─► DB refill_live_* (erst schreiben, dann melden)
           └─► SSE /live (Compose-Netz) ──► API RflHub ──► /api/v1/live?…&ch=…,rfl&rmin=…
                                             API /api/v1/refills?…&live=1 (HTTP, RFL1)
```

Gerechnet wird nur in **Börsenzeit T**, Ordnung (T, Buch vor Trade, u bzw. aggId) wie im Batch. Empfangs- und
Serverzeit dienen nur Wasserstand und Anzeige.

### 3.2 Leseprotokoll Buch (Review B1)

1. **Ein Schnappschuss je Abfrage**: `book_status` (Wasserstand des Recorders), neue `book_diff` (u_first > letztes u **und**
   `ts` ≥ letztes T − 1 min, damit Primärschlüssel und Chunk-Ausschluss greifen), neue `book_snap` (u > letztes u,
   alle Arten, ebenso mit Zeitgrenze), neue bzw. geänderte `book_gap` werden in **einer** Transaktion
   `REPEATABLE READ READ ONLY` gelesen – kein Block ohne die Lücke derselben Schreibtransaktion des Recorders.
   Abfrage nur, wenn sich `book_status.last_written` geändert hat (alle 0,5 s geprüft).
2. **Ordnung nach u** wie `bookEvents`: Schnappschüsse/Lücken vor der ersten Nachricht mit größerem u.
3. **Späte REST-Proben**: Eine `rest`-Zeile kann sichtbar werden, nachdem Blöcke mit u > L schon verarbeitet sind
   (der Recorder wertet sie beim nächsten Ereignis u ≥ L aus, ohne den Block zu schließen). Der Automat hält deshalb
   eine **Rückschau von 120 s** (Undo-Protokoll der Stufenänderungen wie `sync.ts`) und wertet die Probe **an
   Position L** aus. Ergebnis wie im Batch: bestanden → `lastGood` = T(L); abweichend → Zeitraum [lastGood, T(L)] als
   Buchlücke und „ungültig ab L" – live zusätzlich bis jetzt (dort wurde schon mit dem fraglichen Buch gerechnet). Ältere
   als 120 s: Lücke `probe_late` (gezählt).
4. **Rückwirkende Lücken** (`window_mismatch` ab letztem Schnappschuss, bis 60 s zurück; abweichende Probe): gehen als
   `gap` mit Beginn in der Vergangenheit an die Engine (kennzeichnet noch offene Episoden, Zähler `pastGaps`); schon
   abgeschlossene Episoden im Zeitraum ±30 s werden **widerrufen** (UPDATE `flags` in `refill_live_cand` + Nachricht
   im Strom) – derselbe Weg wie `badRanges` im Batch.
5. Ergebnis: Datensätze bitgleich; die **Ereignisfolge** ist gleich, wenn diese Regeln greifen. Abweichungen sind in
   genau diesen Fällen möglich und werden in T1/T4 gezielt erzeugt und geprüft; Stunden mit solchen Fällen zählen in K1
   als „nicht vergleichbar", wenn eine Seite sie als Lücke führt.

### 3.3 Leseprotokoll Spool (Review B2)

- **Fortschritt über aggId**, nicht über Uhrzeit oder Dateiname: `a ≤ letzte` → verwerfen (Duplikate nach Wiedergabe
  im Recorder); `a > letzte + 1` → Sprung: die Engine setzt `GAP_TRADES` selbst (gleiche Regel wie bei echten
  ID-Löchern in Vision).
- **Datei**: Versatz nur hinter vollständigen zstd-Frames vorrücken (`zstdFrames`); eine Datei darf kürzer werden
  (Recorder kürzt nach Absturz) → neu ab Frame-Grenze lesen; die nächste Stunde erst, wenn sie Daten hat; ältere
  Stundendateien können nach einem Ausfall > 1 h noch wachsen (Trades sind nach T benannt) → die letzten 2 Stunden
  offen halten.
- **Bekannte Löcher ohne Markierung in der Datei**: Spool bei Plattenmangel angehalten (`spoolEnabled = false`),
  beim Start per REST gefüllte Lücken nicht nachgetragen, aufgegebene Lücken. Erkennung: aggId-Sprung bzw. Stillstand;
  Darstellung als Lücke.
- **Lebenszeichen**: Kommen keine Trades, gilt „keine Trades vor T(Buch) − 2 s" (`advanceTrades`) nur, wenn (a) die
  Spool des **anderen Symbols** derselben Verbindung weiterläuft oder (b) die Recorder-Health (höchstens alle 5 s und
  nur bei Stille abgefragt) `wsConnected`, kein `gapOpen` und `spoolEnabled` meldet. Sonst warten, nach 15 min Lücke
  `trades_stall`. Ein danach doch noch kommender älterer Trade ist **verspätet**: nicht verarbeiten, ±30 s Lücke
  `late`, Zähler. Erwartung 0 – das ist eine **Messgröße** von R4a.

### 3.4 Tageswechsel, Start, Nachholen

- Je UTC-Tag eine Engine wie im Batch (Start am letzten Schnappschuss ≤ Tag − 35 min, Ende Tag + 2 min); ≈ 37 min je Tag
  laufen zwei Engines je Symbol.
- Start/Neustart: ab Schnappschuss ≤ `live_to` − 35 min, geschrieben wird nur t0 ≥ `live_to`. **Nachholen höchstens ab
  Beginn des Vortags** (älteres bleibt dem Batch), stundenweise mit Pause wie der Batch.
- Release: Jedes Release erstellt Book-Recorder und Detektor neu → je Release Buchlücke (Resync, `GAP_BOOK` ±30 s) und
  eine Aufholphase (Sekunden bis Minuten) – sichtbar als Band.
- DB-Neustart/Verbindungsabbruch: Detektor verbindet mit Backoff neu (Zustand `db_unreachable` → Band); der
  Book-Recorder puffert und schreibt danach im Schub → der Detektor verarbeitet den Schub wie ein Aufholen (Test T4).

### 3.5 Was am Kern fehlt – und wann es gebaut werden darf

| Teil | fehlt | erlaubt ab |
|---|---|---|
| Buch-Automat (push, quellenneutral, Proben, Rückschau) | neu | **sofort**, als neuer Code in `apps/refill-live`; die Batch-Datei `book-source.ts` bleibt unverändert; Gleichheit per T1 gegen den unveränderten Batch |
| Spool-Leser | neu | sofort (`apps/refill-live`) |
| Rückmeldung `onCheckpoint(W)` (für S3 „Preis hält") | Engine-Änderung (klein, additiv) | **nach ≈ 23.12.** (Engine liegt im Batch-Pfad), mit T1-Nachweis; Teil von R4b |
| Rückmeldung `onMeasured` bei t_last + 1,1 s (für S2) | Engine-Änderung (additiv) | nach ≈ 23.12., Teil von R4c |
| Zusammenführung Batch/Live auf einen Buch-Automaten | Umbau Batch | nach ≈ 23.12., nur mit T1/T6 bytegleich |
| Ereignisse live (kalibriert) | 61-s-Rückhalt vor `buildEvents` | nach R2-Ergebnis |

## 4. Live-Marker: Zustandsfolge

### 4.1 Modus „manuell" (Episode, Regel `r3-provisional-1`, alle Regler)

Zeiten in Börsenzeit, dazu der Verzug aus §2.2 [belegt: Ende t_last + 1 s, V1(1 s) = erste Buchnachricht ≥ t_last +
1,1 s, Messpunkte lösen beim ersten Ereignis mit T **größer** als der Zeitpunkt aus, x10 bei + 10 s, Abschluss + 30 s].

| Zustand | Zeitpunkt | sicher bekannt | noch offen | Anzeige |
|---|---|---|---|---|
| S1 Handel an der Stufe | Trade, mit dem G · P ≥ `min` | Seite, P, G bisher, V0, V0-Bedingungen | alles andere | **kein Marker** (≈ 95–97 % fielen weg) |
| S2 Episode gemessen | t_last + 1,1 … 1,2 s | G, V0, V1(1 s), N, Xmax bis jetzt; schon gescheitert → nie gezeigt | x10, Lücken bis + 30 s | „früher Hinweis", gestrichelter Umriss; **Standard aus**; ab R4c |
| S3 Preis hält (10 s) | erstes Ereignis > t_last + 10 s | alle Bedingungen der Regel | Lücken in (+10, +30 s], späte Proben | durchgezogener Umriss, „vorläufig"; **ab R4b** (erste sichtbare Etappe) |
| S4 bestätigt (live) | erstes Ereignis > t_last + 30 s, **nach dem Schreiben in die DB** | komplette Episodenzeile | späte Proben (meist ≤ 60 s, ungünstig ≤ 5 min) | gefüllte Raute mit hellem Mittelpunkt; ab R4b |
| S5 geprüft (live) | nächste bestandene Probe mit T ≥ t_last + 30 s (Wasserstand `checked_to`) | Buch bestätigt | nur Spool ≠ Vision | wie S4, Tooltip „Buch geprüft" |
| S6 nachgerechnet | Batch-Tag gespeichert | Wahrheit | – | Raute wie heute |
| verworfen | ab S2 | Grund (Preis hielt nicht / Lücke / Buchprüfung / Nachrechnung anders) | – | blendet aus, Zähler in der Legende |

Kein Flackern: Bedingungen nur zu festen Prüfzeitpunkten, Zustände monoton, ein verworfener Schlüssel kommt nie
wieder; Zeichnen ≤ 4 Hz. Regler: Der Server sendet die Obermenge (wie `refill_cand`), der Browser filtert mit
`isRefillCandidate` (bei S2 mit „Xmax bis jetzt").

### 4.2 Modus „kalibriert" (Ereignis nach `r2-prereg-3`, nur nach bestandener R2)

E1 „Ereignis offen" (erste Episode in S2, nur mit frühen Hinweisen) → E2 „Ereignis bestätigt" bei **spätestes Ende
+ 30 s + 61 s** → E3 geprüft/nachgerechnet. „Geprüft" trägt nur der erste Marker je 15 min (kausale Entclusterung);
der Tooltip sagt, dass Live- und spätere Marker von der Prüfung nicht gedeckt sind. Befund ohne Eingriff in die
Präregistrierung: Die Gültigkeit eines Ereignisses steht zur Erkennung fest, außer bei späten Probe-Ergebnissen
(meist ≤ 60 s, ungünstig bis 5 min) – live kann ein bestätigtes Ereignis daher selten noch widerrufen werden; das
betrifft nur Datengültigkeit, nicht den Kurs.

### 4.3 Fehlalarme – Messvorschlag vor dem Bau

„Fehlalarm" = vorläufig gezeigt, später verworfen; **nicht** „Kurs hielt nicht" (Zielgröße, wird nicht berechnet).
Überschlag aus dokumentierten Zahlen: Episoden ≥ 100 000 USDT → Standard-Kandidaten 3,0–4,9 % (zwei Tage, Nenner
inkl. ungültiger) → S1 ≈ 95–97 % Fehlalarm. Messung nur an den **Einstelltagen** (30.11., 1.12., 3.12., 6.12.), nur
gespeicherte Eingangsgrößen, außerhalb von `calib`, kein Protokolleintrag: `p2` = Kandidaten / (S2-Bedingungen mit
x2 < xbp als Näherung), `p3` = Ausfälle durch Lücken in (+10, +30 s] und späte Proben (aus `refill_gap`,
`stats.badRanges`). Ab R4b (S3) bzw. R4c (S2) misst der Detektor die tatsächlichen Quoten (K4). Regel: im Standard nur Zustände mit
≥ 90 % Bestätigung (erwartet: S3–S5 ja, S2 nein).

## 5. Verhältnis Live ↔ Batch

### 5.1 Tabellen [Vorschlag, Migration 0025 – nach ≈ 23.12.]

Rolle `of_refill_live`: LOGIN, **CONNECTION LIMIT 2**, `statement_timeout` 30 s, `lock_timeout` 1 s,
`idle_in_transaction_session_timeout` 10 s; liest `symbol`, `book_*`; schreibt nur `refill_live_*`. **Kein** Leserecht
auf `refill_episode` (der Vergleich läuft im Timer, §5.2). `of_api` liest `refill_live_cand/status/span`; `of_refill`
liest `refill_live_*` (Vergleich).

| Tabelle | Inhalt | Speicherung |
|---|---|---|
| `refill_live_run` | Lauf-ID, Code-Stand (Git-Revision, `rv`), Start, Ende | klein |
| `refill_live_cand` | S4-Episoden der Obermenge, Spalten wie `refill_cand` + `flags`, `run_id`; **keine Zustandsspalte** – S5 über den Wasserstand `checked_to`; UPDATE nur beim Widerruf | Hypertable, Tages-Chunks, Retention 10 Tage (`add_retention_policy`), **ohne Kompression** (sonst „heiße komprimierte Chunks"); ≈ 0,3 Mio. Zeilen/Tag beider Symbole ≈ 35 MB [Annahme] |
| `refill_live_hour` | je Symbol/Stunde/Seite Zähler wie `refill_hour` + SHA-256 über alle Episodenzeilen ≥ F (kanonischer Text wie `episodeText`, sortiert nach t0/Seite/Preis, nach Abschluss der Proben der Stunde) + `run_id` | klein, 10 Tage |
| `refill_live_span` | abgedeckte Zeiträume und Lücken mit Grund (`catching_up`, `book_gap`, `trades_gap`, `trades_stall`, `late`, `probe_late`, `db_unreachable`, `detector_down`) | klein |
| `refill_live_status` | je Symbol `processed_to`, `live_to`, `checked_to`, Verzug (Serveruhr), Lauf-ID, Herzschlag | 2 Zeilen |
| `refill_live_cmp` | Vergleich je Symbol-Tag (§5.2) | klein |

Reihenfolge: erst in die DB schreiben (Commit), dann `live_to` setzen, dann „bestätigt" senden. Volle Episodenzeilen
(alle ≥ F) nur als Datei im Arbeitsverzeichnis, 3 Tage (≈ 60–90 MB/Tag zstd [Annahme]) für die Ursachensuche.

### 5.2 Übereinstimmung messen (im Refill-Timer)

Ein neuer Schritt nach jedem gespeicherten Batch-Tag im Timer-Skript (`deploy/bin/orderflow-refill`), als eigener
Befehl des Detektor-Pakets im refill-batch-Container mit Rolle `of_refill` – nicht in der Ereignisschleife des
Detektors. Nicht 07:45–09:30 UTC.

| Kennzahl | Definition | Erwartung | Schwelle |
|---|---|---|---|
| K0 Abdeckung | Anteil des Tages ohne Live-Lücke | ≥ 99 % | Hinweis < 95 % |
| K1 Stunden | Zähler + Hash je Stunde/Seite gleich; Batch-Hash aus `refill_episode` **nach** dessen nachträglichen Kennzeichen; nur Stunden ohne Lücke beider Seiten ±30 s und ohne Laufwechsel in [Stunde − 35 min, Stunde + 2 min] (sonst „nicht vergleichbar", gezählt) | 100 % | Hinweis bei jeder Abweichung, Alarm nach 3 Tagen in Folge |
| K2 Obermenge | Jaccard der Schlüssel `refill_live_cand` ↔ `refill_cand` außerhalb von Lücken, Feldgleichheit | 100 % | Hinweis < 99,9 % |
| K3 Marker | Standardregler: „live, nicht Batch" / „Batch, nicht live" | 0 | Hinweis > 0,5 % |
| K4 Zustände | Verwerfungsquote je Zustand | §4.3 | Bericht |

Ausgewertet werden nur Live-Zeilen eines Code-Stands zusammen (Lauf-ID). Ein Tag ist frühestens mit der Vision-Datei
von D + 1 `ok` → „7 Tage in Folge" brauchen real ≥ 9 Kalendertage. 100 % sind erreichbar, solange Spool = Vision;
Abweichungen sind per aggId lokalisierbar. Anzeige: `book.sh refill-live-report`, `/symbols` →
`refills.live.agreement`, Legende („Live gestern: 99,8 % bestätigt").

### 5.3 Spool vs. Vision

Beide aggTrades mit gleichen Feldern; erwartet gleiche aggId-Mengen im heutigen Regime (KONZEPT §4.5 nennt
Vision-Defekte vor 2026-06-09 und am 2026-10-27). Vorabhinweis aus `recorder_quality` (Minutenvergleich live ↔
offiziell) [nicht angesehen]. Live bleibt vorläufig; Vision ist maßgeblich.

## 6. Ehrlichkeit, Naht und Transport

### 6.1 „Keine Aussage"

Bänder mit Grund für: Detektor getrennt (kein Herzschlag > 10 s), Aufholen, Verzug > 60 s, Buchlücke/Resync (auch je
Release), Trades stocken/verspätet, späte Probe, DB nicht erreichbar, Book-Recorder schreibt keine Rohdaten.
**Verzug aus der Serveruhr** (`serverMs − processed_to` im Detektor), nie aus der Browseruhr; die Abweichung
VPS-Uhr ↔ Börse wird als Messwert im Status geführt [Annahme: aus Ereignis- und Transaktionszeit der
Depth-Nachrichten bzw. der Health].

### 6.2 Kanal `rfl` (Review B5)

- Detektor → API: SSE `/live` (Port 7703, nur Compose-Netz, höchstens 2 Clients, Herzschlag 2 s). API: `RflHub` wie
  `BookHub`, eine Upstream-Verbindung, Verteilung in **derselben** Browser-Verbindung.
- **Größen-Untergrenze je Client von Anfang an**: `rmin` (USDT) → Größenklasse `ub` (wie `refill_cand`). Der Hub
  bündelt je 250 ms und **je Klasse** (≤ 16 Nachrichten, je einmal serialisiert); ein Client bekommt die Klassen ≥
  seiner Untergrenze. Standard = aktueller `min`-Regler (100 000 USDT ≈ 16 % der Zeilen ≥ F). `rmin` ist Teil der Stream-Adresse:
  Verstellen des Reglers heißt Neuverbinden – entprellt (erst 1 s nach der letzten Änderung) und nur beim Senken unter
  die aktuelle Untergrenze nötig (Anheben filtert der Browser selbst).
- Nachrichten: `rstat` (Detektor, Aufholen, `processedTo`, `liveTo`, `checkedTo`, Verzug, Lücke), `rsnap` (Einträge
  mit t0 ≥ `liveTo` − 30 s, **gedeckelt auf 128 KiB**; reicht das nicht, nur die vorläufigen und `truncated: true` →
  der Browser holt die bestätigten per HTTP), `rupd` (`[key, state, t0, dur, side, px, g, v0, v1, nq, x, flags]`,
  `rseq` lückenlos; Sprung → neu verbinden).
- Bandbreite [Annahme bis zur Wiedergabe-Messung]: Spitze ≈ 100 Episoden/s der Obermenge × 3 Nachrichten ≈ 27 kB/s je
  Symbol bei Untergrenze 10 000; bei 100 000 ≈ 4–5 kB/s; Mittel < 1 kB/s. Die Grenze 256 KiB Rückstand je Client
  entspricht ≈ 10 s Spitze bei voller Obermenge.
- Verträglichkeit: alter Browser fragt `rfl`/`live=1` nicht an; neuer Browser fragt nur, wenn `/symbols` es meldet;
  Detektor aus → `rstat.detector = false`.

### 6.3 Naht Batch ↔ Live (Review B6)

1. Je Symbol-Tag eine Quelle: gespeichert + abgeleitet → Batch; sonst Live; sonst `pending`/`not_computed`.
2. **`tail_pending`-Tag**: Batch für t0 vor Beginn seiner `tail_open`-Lücke, Live (beschriftet) ab dort – sonst
   verschwänden die letzten ≈ 90 s beim Wechsel.
3. HTTP `/refills?…&live=1`: Live-Tage aus `refill_live_cand` mit t0 < `liveTo` (Header), Abdeckung mit `src`. Ohne
   `live=1` exakt wie heute.
4. Strom ab `liveTo` − 30 s; der Schlüssel (sym, t0, side, px) entfernt Doppelte; ist `rsnap` später als das `liveTo`
   der HTTP-Antwort, wird der Abschnitt neu geladen (Muster `committedTo` der Bars). Ein Widerruf älterer Zeilen
   erreicht verbundene Browser sofort, andere über das Nachladen nicht finaler Abschnitte (≤ 60 s).
5. Wechsel auf den Batch über `dataVersion`; abweichende Marker werden gezählt (K3).

## 7. Ressourcen, Grenzen, Kopplung (Review B3/B4)

### 7.1 Zahlen

| Größe | Wert |
|---|---|
| aggTrades BTC | bis ≈ 10,2 Mio./Tag (≈ 120/s im Mittel) [belegt]; Vision 3.12. lokal 10 137 009 Zeilen [gemessen] |
| Buchnachrichten | ≈ 876 000/Tag je Symbol, ≈ 10/s [gemessen] |
| Episoden | BTC bis 7,41 Mio./Tag alle, 725 016 ≥ F [belegt] |
| Engine | eine Engine, Batch BTC-Extremtag: Heap ≤ 162 MB, anon ≤ 506 MB unter Emulation [belegt]; Detektor: 2 Symbole, um Mitternacht 2 Engines je Symbol – **nicht gemessen** |
| CPU | Batch ≈ 180-fache Echtzeit bei 1 CPU; Spitzen beider Symbole fallen zusammen – 0,5 CPU könnten in Crash-Minuten knapp werden [Annahme] |

### 7.2 Messplan statt Annahme (R4a-lokal)

Wiedergabe 3.12. (BTC + ETH gleichzeitig) durch den Detektor: (a) mit Höchstgeschwindigkeit, (b) mit Echtzeit-Taktung
der lebhaftesten Stunde und der Mitternacht (zwei Engines je Symbol); gemessen je Minute Heap, RSS, CPU, Verzug,
Puffergrößen; dazu Bandbreite des Kanals `rfl` je Untergrenze und `rsnap`-Größe in der Spitzenminute. **Grenzen erst
danach festlegen**; Startwerte: `mem_limit` = 1,5 × gemessene Spitze (mindestens 768 MB), `--max-old-space-size` =
gemessene Heap-Spitze × 1,5, `cpus: 1.0` mit **`cpu_shares: 256`** (niedriges Gewicht, bei Engpass zuerst gebremst),
`oom_score_adj: 1000`.

### 7.3 Kopplung über DB und Host

- **Verbindungen**: `max_connections = 30` (davon standardmäßig 3 für Superuser), Rollen-Grenzen zusammen schon
  16 + 4 + 3 + 3 + 2 = 28 (Grenzen, nicht Verbrauch). Detektor: Grenze 2, genutzt 1 (Lesen und Schreiben
  nacheinander). Vor R4a-Server `pg_stat_activity` zur Spitzenzeit ansehen [offen].
- **Lesen**: nur der aktuelle Rand (im Cache); Nachholen höchstens ab Vortag, stundenweise mit Pause 500 ms;
  `statement_timeout` 30 s verhindert eine hängende Lesetransaktion vor der Retention.
- **Abnahme R4a-Server Nr. 4**: Recorder-Health, Warteschlangen und Lücken in den 9 Tagen unverändert gegenüber den
  9 Tagen davor. „Stört nicht" ist damit ein geprüftes Kriterium, keine Behauptung.

### 7.4 Platte und Limitsumme

Platte [Annahme]: `refill_live_*` ≈ 0,4 GB (10 Tage), Episodendateien ≈ 0,2–0,3 GB (3 Tage), 2-s-Blöcke ≈ +0,3 GB
`book_diff` → **≈ 1 GB**. Limitsumme: dauerhaft 9,5 GB / 4,7 CPU [belegt]; mit Detektor (Startwert 1 GB / 1 CPU)
≈ 10,5 GB / 5,7 CPU; Spitze mit `ops` (0,5 GB), Importer (1,2 GB) und refill-batch (0,77 GB) gleichzeitig
≈ **13 GB / 7,7 CPU** von 16 GB / 4 Kernen. Verbrauch der fremden Dienste unbekannt [offen].

## 8. Betrieb

- Compose: Dienst `refill-detector`, Profil `refill-live` (startet nie von selbst), `read_only`, `cap_drop: ALL`,
  Spool **nur lesend** gemountet, Arbeitsverzeichnis eigenes Volume; Healthcheck `/health` (Verzug < 120 s oder
  Aufholen schreitet voran).
- Befehle (`deploy/book.sh`): `refill-live-start`, `refill-live-stop` (Haltemarke, von `release.sh` beachtet),
  `refill-live-health`, `refill-live-report`.
- Monitor: Info bei bewusst angehalten; Hinweis bei ungesund, Verzug > 10 min, K1-Abweichung; Alarm bei K1-Abweichung
  3 Tage in Folge.
- Abschalt-Schalter: Detektor anhalten; API ohne `OF_API_REFILL_LIVE_URL` (kein Kanal); `OF_API_REFILL_LIVE_HTTP=0`;
  Browser-Schalter „Live-Marker".
- Rückweg: Detektor anhalten, API ohne URL; Tabellen dürfen bleiben; Blocklänge zurück auf 10 000 (nächstes Release).
- Refill-Timer: eigene Tabellen und Rolle, keine Sperre 7042029; der Vergleichsschritt läuft nach dem Tageslauf.
- Testdaten: `deploy/spool-export.sh` (Branch `feat/spool-export`, nur lesend) sichert die Spool; Buch-Exporte für
  3.12./6.12. liegen lokal vor.

## 9. Batch-Pfad und Nachmessung (Review A3, Nachreview N2)

**Festlegung (vom Nutzer zu bestätigen):** Bis der letzte Nachmesstag (21.12.) `ok` gespeichert und exportiert ist
(≈ 23.12.), wird kein Release ausgerollt, das ändert, was die Nachrechnung oder die Rohdaten der Nachmesstage
bestimmt. **Bezugspunkt ist die am Server ausgerollte Revision** (Release `20261207T180637Z-74bc338456`, Commit
`74bc338`), nicht `main`. Eingefroren gegenüber `74bc338`:
- `apps/book-recorder` (was der Recorder schreibt) und seine Umgebung, insbesondere `OF_BOOK_BLOCK_MS`;
- die Dateien des Tageslaufs in `apps/refill` (`run-day.ts`, `book-source.ts`, `trade-source.ts`, `merge-loop.ts`,
  `rows.ts`, `cand.ts`, `config.ts`, `work.ts`), `packages/core/src/refill` (außer der neuen, eigenständigen
  `calib.ts`), `packages/core/src/book`, die Trade-Leser des Importers.

Geprüft: `main` (`5f52d42`) unterscheidet sich in diesen Pfaden von `74bc338` nur durch die Kalibrier-Werkzeuge
(`calib*.ts`, Tests, Skripte, Export in `core/refill/index.ts`) und den Unterbefehl `calib` in
`apps/refill/src/main.ts`; der Tageslauf ist unverändert (`git diff 74bc338 5f52d42`).

Jedes Release mit neuem Image startet den Book-Recorder neu (`release.sh`) und erzeugt eine Buchlücke von Sekunden auf
einem Nachmesstag (`GAP_BOOK` ±30 s). Deshalb bis ≈ 23.12. Releases generell sparsam, auch für Web/API ohne
Batch-Bezug; reine Deploy-Skripte ohne neues Image (z. B. `deploy/spool-export.sh`) sind unbedenklich.

Warum nicht der andere Weg (Nachtrag zur Präregistrierung mit Bytegleichheits-Nachweis): Der Nachweis ginge nur an
zwei Tagen (3.12./6.12.), die Nachmessung gilt aber als die unberührte Prüfung, und ein Fehler wäre nach 14 Tagen nicht
mehr reparierbar (Rohdaten weg). Zwei Wochen Warten kosten nur Zeit.

Bis dahin gefahrlos: alles lokal (R4a-lokal), neuer Code in `apps/refill-live` mit eigenen Adaptern, Tests, Messung,
Spool-Export. Danach: Prüfschritt im Release (`git diff --quiet 74bc338 -- <eingefrorene Pfade>` bis zum Stichtag) und
Code-Stand in `refill_live_run`.

## 10. Etappen, Abnahme, Tests

| Etappe | Inhalt | frühestens | Abnahme |
|---|---|---|---|
| **R4-0** | Spool-Export 2.12. 23 Uhr … 9.12. (≈ 0,9–1,1 GB); optional Buch 4./5.12. bis ≈ 17.12. | 9.12. | Prüfsummen Server = Mac |
| **R4a-lokal** | `apps/refill-live`: Buch-Automat, Spool-Leser, Merger + Engine (unverändert), Tageswechsel, Tabellen nur lokal; Tests T1–T4 und T6; Messplan §7.2 | sofort, ≈ 20.12. fertig | T1–T4, T6 grün; Grenzen aus Messung |
| **R4a-Server** | Migration 0025, Rolle, Dienst stumm (10-s-Blöcke), Vergleich im Timer, Befehle, Monitor | ≈ 23.12. | ≥ 5 vergleichbare Tage: K1 = 100 % in vergleichbaren Stunden oder jede Abweichung erklärt; Verzug im Mittel ≤ 8 s; Grenzen eingehalten; Recorder unverändert (§7.3); Neustart-Test |
| **R4a-2s** | Umstellung `OF_BOOK_BLOCK_MS` 10 000 → 2 000, weiterhin stumm | ≈ Anfang Januar | vorher: T6 grün, Recorder-Tests mit 2 000; danach: `book-check verify` über die ersten Stunden gleich, K1 über die Umstellung = 100 %, Recorder-Health/Warteschlange unauffällig, Verzug im Mittel ≤ 3 s; zusammen mit R4a-Server ≥ 9 Kalendertage |
| **R4b** | Engine-Rückmeldung `onCheckpoint` (T1-Nachweis), API `live=1`, `RflHub`/`rfl` mit `rmin`, **„Preis hält" (S3) und „bestätigt" (S4/S5)**, „verworfen" für S3, Bänder, Legende | ≈ Mitte Januar | Naht-Tests, Verträglichkeitsmatrix, Spitzenlast aus Wiedergabe (`rsnap` ≤ 128 KiB, kein Trennen bei 256 KiB), Verwerfungsquote S3 ≤ 10 %, K3 ≤ 0,5 % über ≥ 9 Tage, kein Flackern |
| **R4c** | Rückmeldung `onMeasured`, frühe Hinweise (S2, Standard aus), K4 vollständig | nach R4b | Verwerfungsquoten ± Faktor 2 der Vorab-Schätzung; T5 |
| **R4d** | kalibriert live | nach R2-Ergebnis | Ereignisse live = Kalibrier-Bausteine auf demselben Tag |

Tests:
- **T1 Pfad-Gleichheit**: Tag über den unveränderten Batch-Pfad und über den Live-Pfad (DB-Lesen simuliert mit
  zufälliger Schreib-Stückelung des Recorders, Spool-Leser, Tageswechsel), beide mit Vision-Trades → **Toleranz 0**
  (Episodenzeilen, Stunden, Lücken bytegleich). Eingebaute Fälle: späte REST-Probe (bestanden/abweichend),
  rückwirkendes `window_mismatch`, Block ohne zugehörige Lücke bei getrennter Lesung (muss mit einer Lesung verschwinden).
- **T2 Tradequelle**: Live-Pfad mit Spool statt Vision → 0 aggId-Unterschiede erwartet; sonst Bericht und Gleichheit
  außerhalb ±90 s um jede abweichende aggId.
- **T3 Startpunkt**: 20 zufällige Starts; ab Start + 35 min bytegleich.
- **T4 Störungen**: Spool-Verzug, Duplikate und rückläufige IDs, gekürzte Datei, angehaltene Spool, Trades-Stillstand,
  DB-Abbruch mit anschließendem Schub, Resync, Abbruch mitten im Block.
- **T5 Zwischenstände** (S3 ab R4b, S2 ab R4c): Werte bei S2/S3 = fertige Zeile; Zustände monoton.
- **T6 Blocklänge**: Exporte in 2-s-Blöcke umgepackt → Batch-Ausgabe bytegleich zur 10-s-Fassung; dazu die Tests
  des Book-Recorders mit `blockMs` 2 000 und nach der Umstellung `book-check verify` (prüft den Recorder selbst).
- Rohdaten: Buch 3.12./6.12. liegen lokal vor (D−1 23:20 … D+1 00:10, reicht für Vorlauf 35 min und Nachlauf);
  Spool über R4-0; Vision 2.–6.12. lokal.

## 11. Risiken

| Risiko | Gegenmittel |
|---|---|
| späte Proben/rückwirkende Lücken → Live ≠ Batch | Leseprotokoll §3.2, Rückschau, Widerruf, T1 |
| Spool-Eigenheiten (Duplikate, Löcher ohne Markierung) | aggId-Regeln §3.3, T4 |
| Detektor bremst DB/Host | Grenzen §7, `cpu_shares`, Nachholen begrenzt, Abnahme Nr. 4 |
| Erstbild/Spitzen trennen Browser | `rmin`, Deckel 128 KiB, Spitzenlast-Abnahme |
| Nachmessung wird berührt | Festlegung §9 |
| Speicher/CPU zu knapp | Messplan §7.2 vor dem Festlegen |
| Nutzer liest vorläufige Marker als Signal | Zustände sichtbar verschieden, S2 aus, Bestätigungsquote in der Legende |

## 12. Offene Entscheidungen für den Nutzer

1. **Bauweise**: eigener Dienst, der die gespeicherten Daten mitliest. *Empfehlung: ja* – keine Änderung an den
   Recordern, genauer Vergleich mit der Nachrechnung möglich.
2. **Testdaten sichern** (Trade-Spool beider Coins, 2.12. 23 Uhr bis 9.12., ≈ 1 GB auf dem Mac): heute 3.–7.12.,
   morgen 8.12.; die Befehle liegen bereit. *Empfehlung: ja* – die erste Stunde verschwindet am 10.12. kurz nach
   Mitternacht (UTC).
3. **Buch-Blöcke 2 s statt 10 s**, als eigener Schritt in der stummen Phase (nach ≈ 23.12.). *Empfehlung: ja* –
   Marker im Mittel ≈ 4 s früher und nicht im 10-s-Takt gebündelt, für ≈ 2,5 % mehr Speicher.
4. **Anzeige**: „Preis hält" und „bestätigt" an, frühe Hinweise aus, kein „Angriff läuft". *Empfehlung: so.*
5. **Release-Pause bis ≈ 23.12.** für alles, was Nachrechnung oder Buch-Recorder ändert (Bezug ausgerollter Stand
   `74bc338`), und sparsame Releases überhaupt (§9). *Empfehlung: ja* – sonst ist die Nachmessung nicht mehr
   unberührt.

## 13. Was angenommen ist

Speicher/CPU des Detektors (Messplan §7.2), Zeilenaufwand kürzerer Blöcke (≈ 150–200 B je Zeile), DB-Last der
Schreibtransaktionen, Bandbreite des Kanals, Platte des Detektors, Spool = Vision im heutigen Regime, Verbrauch der
fremden Dienste, tatsächliche DB-Verbindungen zur Spitzenzeit, Uhrabweichung VPS ↔ Börse, Verzugswerte (aus dem Code
abgeleitet, nicht am Server gemessen), Bytegleichheit des Batch bei 2-s-Blöcken (Test T6 steht aus).

## 14. Änderungen

**3. Fassung (Nachreview):** N1 Recorder-Tests mit 2 000 ms, `book-check verify`, Rückstau ≈ 4,4× INSERTs, Vorteil
≤ 2 s Verlust (§2.3, §10); N2 Festlegung mit `apps/book-recorder`, Bezug ausgerollte Revision `74bc338`, Releases
sparsam (§9); N3 „Preis hält" (S3) in R4b vorgezogen – die erste sichtbare Etappe hat den vorläufigen Marker
(Kurzfassung, §3.5, §4.1, §10); N4 Blockumstellung als eigener Schritt R4a-2s in der stummen Phase (§2.3, §2.4, §10);
kleine Punkte: Zeitgrenze in der Buch-Abfrage (§3.2), `rmin` entprellt (§6.2), Widerruf und Nachladen (§6.3);
Release-Pause als zu bestätigender Punkt (Kurzfassung, §12 Nr. 5).

**2. Fassung (Review vom 2026-12-08):**

A1 Frist und Umfang der Testdaten korrigiert, Buch-Exporte geprüft, Export-Werkzeug gebaut (§8, §10 R4-0); A2 Verzug
als Spanne mit Bündelung, Variante kurze Blöcke gemessen und empfohlen (§2.2–2.4); A3 Batch-Pfad bis ≈ 23.12.
eingefroren, R4a geteilt (§9, §10); B1 Leseprotokoll Buch (§3.2); B2 Spool-Leser (§3.3); B3 Kopplung, Verbindungen,
Timeouts, Nachholgrenze (§7.3); B4 Messplan, `cpu_shares`, Vergleich in den Timer (§7.2, §5.2); B5 `rmin`, Deckel
`rsnap`, Spitzenlast (§6.2); B6 Wasserstand statt Zustands-UPDATE, Retention, Hash, Laufwechsel, `tail_pending`,
Schreibreihenfolge (§5, §6.3); ergänzt: DB-Neustart, Band je Release, Verzug aus Serveruhr, Code-Stand, Platte,
Limitsumme in der Spitze.
