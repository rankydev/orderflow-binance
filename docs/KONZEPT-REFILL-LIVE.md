# Konzept „Refill R4 – Live-Erkennung"

Stand 2026-12-08 (4. Fassung nach R4a-lokal und dessen Review; vorher 3. Fassung), Grundlage `main` = `5f52d42`;
R4a-lokal liegt in `apps/refill-live` (Branch `feat/refill-r4a`). Begriffe wie in `docs/KONZEPT-REFILL.md`: „Refill" bzw. „nachgeladen", nie „Iceberg" oder „versteckte
Order". Kennzeichnung: **[belegt]** = im Code bzw. in Dokumenten nachgesehen, **[gemessen]** = lokal an vorhandenen
Exporten gemessen (nur Größen, keine Zielgröße), **[Annahme]** = Schätzung bis zur Messung, **[Vorschlag]** = Entwurf.

---

## Kurzfassung für den Nutzer

**Was du bekommst.** Refill-Marker erscheinen schon während des Handelstags: zuerst **„Preis hält"** (vorläufig),
dann **„bestätigt"**. Die Nachrechnung am Folgetag bleibt die Wahrheit und ersetzt die Live-Marker; wie oft beide
übereinstimmen, steht täglich in der Legende. Einen „frühen Hinweis" gleich nach dem Angriff gibt es **nicht** – die
Auszählung hat gezeigt, dass 50–73 % davon zehn Sekunden später wieder verschwinden würden (du hast zugestimmt).

**Wie es gebaut ist.** Ein eigener kleiner Dienst liest **dieselben gespeicherten Daten** wie die Nachrechnung
(Orderbuch aus der Datenbank, Trades aus der Spool-Datei des Trade-Recorders) und rechnet mit **demselben Kern**. Er
spricht nicht mit Binance und ändert **nichts** an den Aufzeichnungsdiensten. Lokal an vier aufgezeichneten Tagen
geprüft (BTC und ETH, 3.12. und 6.12.): Der Live-Weg liefert **dieselben Episoden wie die Nachrechnung** (100 %, auch
mit simulierten Datenbank-Ausfällen, Neustarts und Tageswechsel); Ausnahme nur, wo lokal Daten fehlen (6.12.: letzte
≈ 90 s, weil die Vision-Datei des Folgetags fehlt) – solche Zeilen sind gekennzeichnet. Am Server wird das noch
einmal über ≥ 5 Tage geprüft, bevor du etwas siehst.

**Wann du einen Marker siehst** – Beispiel: der Angriff an einer Stufe endet um 10:00:00.

| Zustand | erscheint (übliche Minuten) | wenn danach kein Trade mehr kommt | kann noch verschwinden? |
|---|---|---|---|
| „Preis hält" – vorläufig | meist 10:00:11 … 10:00:22 (im Mittel ≈ 10:00:16) | bis ≈ 10:01:00 | selten (nur bei einer Datenlücke) |
| „bestätigt" | meist 10:00:31 … 10:00:42 (im Mittel ≈ 10:00:36) | bis ≈ 10:01:20 | sehr selten (spätere Buchprüfung) |
| nachgerechnet | Folgetag | – | nein |

Warum diese Zeiten: fachlich stehen „Preis hält" 10 s und „bestätigt" 30 s nach dem Ende fest. Dazu kommt der Weg der
Orderbuch-Daten in die Datenbank (sie werden in 10-Sekunden-Paketen geschrieben, im Mittel ≈ 6 s Verzug). Wenn
danach **kein** Trade mehr kommt, wartet der Dienst zusätzlich einen **Sicherheitsabstand von 45 s** (er kann sonst
nicht wissen, ob ein Trade nur verspätet geschrieben wird) – an den Testtagen kam das nicht vor (BTC und ETH handeln
fast ununterbrochen); abgeleitet, nicht gemessen: dann „Preis hält" bis ≈ 60 s, „bestätigt" bis ≈ 80 s nach dem Ende.
Antwortet der Trade-Recorder gar nicht (Neustart, Ausfall), kommt der Marker nicht nach einer Minute, sondern es
erscheint nach 15 min das Band „keine Aussage". Ein vorläufiger Marker kann zurückgenommen werden (s. Ehrlichkeit).

Warum 45 s: Gegenmessung des Reviewers mit dem strengsten Modell (der Recorder meldet immer „gesund", auch während
seines Neustarts) – verpasste Trades am 3.12. (BTC) bei 5 / 10 / 15 / 30 / 45 s Abstand: **2 379 / 1 537 / 994 / 0 /
0**, alle gekennzeichnet, keiner still. Mit dem realistischen Modell (ein neu startender Recorder antwortet nicht)
sind es schon ab 5 s null. 45 s liegt sicher über beiden.

**Kürzere Orderbuch-Pakete (2 s statt 10 s)** würden die üblichen Zeiten um ≈ 4 s verkürzen. Weil dir 25–45 s
reichen, **lassen wir das weg** (optional für später) – damit bleibt der Buch-Recorder unverändert.

**Ehrlichkeit.** Wo der Dienst nichts sicher sagen kann (Neustart, Release, Lücke, Rückstau, Trades stocken länger als
15 min), zeigt der Chart ein Band „Live: keine Aussage" mit Grund, und betroffene Marker werden zurückgenommen.
Verpasste oder verspätete Daten werden nie still übergangen.

**Speicher und Rechenzeit.** Gemessen (BTC und ETH zusammen, lebhafter Tag 3.12. mit Mitternacht): dauerhaft
belegt ≈ 0,35 GB, der ganze Prozess bis ≈ 1,1 GB; vorgesehen sind **1,6 GB als Grenze**. Rechenzeit in Echtzeit ≈ 1–2 %
eines Prozessorkerns (Details §7).

**Zeitplan (grob).**
- erledigt: Dienst lokal gebaut und an 3.12./6.12. geprüft;
- ab ≈ 23.12.: Dienst läuft **stumm** auf dem Server und vergleicht nur (≥ 5 Tage);
- danach (≈ Januar): sichtbare Marker „Preis hält" und „bestätigt"; „kalibriert" live nur nach bestandener R2.

**Release-Pause bis ≈ 23.12.** (bestätigt): kein Release, das die Nachrechnung oder den Buch-Recorder ändert.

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
| Kosten | eigenes Buch, REST-Gewicht | DB-Lesen je Symbol ≈ 5–6 kB/s (nur neue Zeilen, Schlüssel zuerst; §3.2) [Wiedergabe gemessen] | + 1,0–1,4 % (2 s) bzw. 2,1–2,9 % (1 s) `book_diff` [gemessen] + Zeilenaufwand [Annahme] | Zapfstelle + zweite Quelle | geringste |
| Nachholen nach Neustart | nein | ja | ja | nur mit DB-Weg | nein |
| Testbarkeit | nur Kern | voll inkl. Eingangspfad | voll | Kern voll, Tap eigens | Kern |

### 2.2 Verzug im Einzelnen [belegt + Annahme]

Weg eines Buchereignisses der Zeit X: Block schließt bei der ersten Nachricht ≥ nächste Blockgrenze (≤ 0,1 s danach)
→ Warteschlange, Schreibtakt ≤ 1 s → Detektor bemerkt es (Prüfung `book_status` alle 0,5 s [Vorschlag]) → Rechnung
≈ 0,1 s. Die Spool liegt ≤ 1 s + Lesetakt 0,25 s zurück; der Wasserstand wartet auf den langsameren Strom.

| Blocklänge B | Verzug Buch (min … max, Mittel) | sichtbar |
|---|---|---|
| 10 s (heute) | 0,2 … 11,7 s, ≈ 6 s | Zustände springen im 10-s-Takt |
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
  Sekunden). Deshalb **erst nach ≈ 23.12.**, als eigener Schritt in der stummen Phase (R4a-2s, §10; 4. Fassung:
  gestrichen, §2.4) – gemessen,
  bevor etwas im Chart erscheint.

### 2.4 Empfehlung

**V2a mit den heutigen 10-s-Blöcken; die Umstellung auf 2-s-Blöcke (R4a-2s) ist gestrichen bzw. optional für später**
(4. Fassung). Begründung: V2a ist die einzige Variante ohne Code in den Recordern, mit demselben Eingang wie der Batch
und mit Nachholen nach Ausfällen. 2-s-Blöcke kürzten den üblichen Verzug nur um ≈ 4 s (Mittel ≈ 6 s → ≈ 2 s); der
Nutzer ist mit „Preis hält" nach 25–45 s zufrieden, und die verbleibende Obergrenze in ruhigen Minuten bestimmt der
sichere Abstand des Lebenszeichens (§3.3, 45 s), nicht die Blocklänge. Weniger Änderungen am Aufzeichnungsdienst
(kein Neustart, keine neue Umgebung, keine Recorder-Tests mit 2 000 ms) wiegen schwerer. Test T6 (Nachrechnung auf
umgepackten 2-s-Blöcken bytegleich) ist trotzdem grün (R4a-lokal), falls die Umstellung später gewünscht wird.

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

**Umgesetzt in R4a-lokal (4. Fassung, Review B2):** Ein reiner Cursor „u > letztes u" verlöre eine REST-Probe, die
erst nach späteren Schnappschüssen festgeschrieben wird (Gegenprobe im Test: 33 abweichende, ungekennzeichnete Zeilen).
Deshalb liest `DbBookSource` (`apps/refill-live/src/db-source.ts`) je Lesung mit **Rückschau** – `book_diff`
ab Cursor − 60 s, `book_snap` ab Cursor − 10 min, `book_gap` offen bzw. ab Lesebeginn – und filtert über Mengen
„gesehen" (Blöcke nach (ts, u_first), Schnappschüsse nach (ts, u, kind), Lücken nach (stream, from_ts) mit to_ts);
der Buch-Automat entdoppelt zusätzlich. Neue Blöcke höchstens 60 je Lesung (Nachholen in Stücken). Geprüft mit einer
simulierten DB, die späte Zeilen außerhalb der Schreibreihenfolge sichtbar macht, und gegen eine echte Wegwerf-DB
(getrennte Transaktionen, späte REST-Probe, rückwirkende Lücke offen → geschlossen). Punkt 1 unten ist damit
präzisiert: „u > letztes u" gilt nicht für `book_snap`.

**Sparsam lesen (Nachreview N1):** `PgBookTables` liest je Tabelle zuerst nur die **Schlüssel** im Lesefenster und
`data` nur für Zeilen, die noch nicht geliefert wurden (in derselben Transaktion). Gemessen in der Wiedergabe mit derselben
Lesung (simulierte DB, BTC 3.12., ganzer Tag): eine Lesung je ≈ 4,6 s, je Lesung ≈ 21 Schlüsselzeilen (≈ 1 kB) und
im Mittel **≈ 26 kB `data`** (nur Neues), zusammen **≈ 6 kB/s** je Symbol (ETH 3.12. ≈ 5 kB/s). Vorher (volle Zeilen
der ganzen Rückschau bei jeder Lesung) ≈ 0,8 MB je Lesung – etwa das 30-Fache. An der echten DB nicht gemessen
(Plan-/Pufferkosten der Schlüsselabfrage über Primärschlüssel und Chunk-Ausschluss: Annahme gering) – Teil des
Messlaufs R4a-Server.

**Grenzen:** Eine REST-Probe, die mehr als 10 min nach späteren Zeilen sichtbar wird, fällt aus der Rückschau (dann
wieder still möglich) – praktisch ausgeschlossen, am Server über `probe_late`/Vergleich beobachten. **Schreibmarke
(N4):** Der Book-Recorder ändert `book_status.last_written` nur beim Schreiben von Blöcken; reine Schnappschuss- oder
Lücken-Schreibungen sieht der Detektor erst bei der Nachprüfung jede 10. Lesung (≈ 5 s). Wegen der Rückschau
unkritisch (nichts geht verloren, nur ≤ 5 s später).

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
   im Strom) – derselbe Weg wie `badRanges` im Batch. **Nachträglich (N3):** Trades, die erst nach Abschluss eines
   Tages ankommen (`late_after_close`), ändern ein schon gemeldetes Tagesergebnis; die Widerrufe werden
   zusammengefasst (gleicher Grund/Stufe, überlappend), am Server als **UPDATE auf schon geschriebene Zeilen** des
   Tages (und Kennzeichen im Tagesvergleich).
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
- **Lebenszeichen (4. Fassung, Review B1)**: Kommen keine Trades, rückt der Wasserstand der Trades nur vor, wenn eine
  **frische** Antwort der Recorder-Health „gesund" meldet (verbunden, kein `gapOpen`, `spoolEnabled`): höchstens alle
  5 s und nur bei Stille angefragt, gültig erst, wenn sie mindestens einen Flush-Takt (1 s) nach Beginn der Stille
  empfangen wurde, und höchstens 5 s lang. Wasserstand = min(T(Buch), Empfangszeit − **sicherer Abstand 45 s**). Der
  Abstand deckt Verzug vor und im Recorder (Börse liefert spät, blockierte Ereignisschleife – die Spool zeigt an jedem
  Tag Frames über 2–5 s, beim Release bis 24,5 s), von dem die Health nichts weiß; er hängt nicht von der Blocklänge ab.
  Release/Neustart des Recorders: keine Antwort → kein Vorrücken. Gemessen (R4a-lokal, BTC/ETH 3.12./6.12., Modell der
  Health ohne Vorwissen über Stockungen): **0 verpasste Trades** schon ab 5 s Abstand. Strengstes Modell
  (Nachreview: Health immer „gesund", auch während des Recorder-Neustarts), BTC 3.12., 5 / 10 / 15 / 30 / 45 s:
  **2 379 / 1 537 / 994 / 0 / 0** verpasste Trades, alle gekennzeichnet. 45 s = Faktor 1,8 über dem größten
  beobachteten Verzug (24,5 s). Die Serveruhr wird gegen die Börsenzeit gerechnet: eine falsch gehende Uhr frisst
  Reserve (bei 45 s unkritisch; NTP vorausgesetzt, Review N5). Für weniger liquide Symbole wäre der Fall „kein Trade
  mehr" der Normalfall – dann „Preis hält" regelmäßig erst nach ≈ 60 s. Kosten: nur in Minuten ohne Trades (dann Marker bis ≈ 45 s
  später); an den Testtagen nie eingetreten (Verzug unverändert).
- **Stillstand**: ohne Lebenszeichen nach 15 min Lücke `trades_stall` und Vorrücken auf T(Buch) („keine Aussage"
  statt unbegrenzt puffern). **Rückstau**: liegen die Trades > 60 s vor dem Buch und puffert der Strang mehr als
  1 Mio. Ereignisse, wird die Spool nicht weiter gelesen (sie liegt auf der Platte).
- **Verspätete Trades** (hinter dem zugesagten Wasserstand, auch nach Abschluss des Tages-Strangs): nicht verarbeiten,
  Lücke `late` ±30 s und **zusätzlich** die Stufe ±2 Ticks für 31 min (`g_small_between`/`prev_stored_dt_ms` und die
  Kette hängen vom fehlenden Trade ab) – nie still. Zähler als Messgröße am Server, im Vergleich K1 ausweisen.
- **Optional später: Spool-Wasserstand in der Recorder-Health** (`SpoolWriter.oldestUnflushed` gibt es schon):
  „alle Trades bis T geschrieben" würde den Abstand auf ≈ 1–2 s senken – nur in ruhigen Minuten spürbar. Nicht
  eingeplant (Recorder-Änderung, Nutzen gering).

### 3.4 Tageswechsel, Start, Nachholen

- Je UTC-Tag eine Engine wie im Batch (Start am letzten Schnappschuss ≤ Tag − 35 min, Ende Tag + 2 min); ≈ 37 min je Tag
  laufen zwei Engines je Symbol. Der Strang D + 1 entsteht, sobald Buchdaten nach D + 1 − 35 min sichtbar sind; der
  Trade-Ring hält bis dahin alle Trades ab D + 1 − 35 min (Review B3: sonst verlöre ein DB-Ausfall über 23:25 Trades);
  fehlt dennoch ein Anfang, wird er als Lücke `trades_missing` gekennzeichnet.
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
| ~~Rückmeldung `onMeasured` bei t_last + 1,1 s (für S2)~~ | entfällt (früher Hinweis gestrichen) | – |
| Zusammenführung Batch/Live auf einen Buch-Automaten | Umbau Batch | nach ≈ 23.12., nur mit T1/T6 bytegleich |
| Ereignisse live (kalibriert) | 61-s-Rückhalt vor `buildEvents` | nach R2-Ergebnis |

## 4. Live-Marker: Zustandsfolge

### 4.1 Modus „manuell" (Episode, Regel `r3-provisional-1`, alle Regler)

Zeiten in Börsenzeit, dazu der Verzug aus §2.2 [belegt: Ende t_last + 1 s, V1(1 s) = erste Buchnachricht ≥ t_last +
1,1 s, Messpunkte lösen beim ersten Ereignis mit T **größer** als der Zeitpunkt aus, x10 bei + 10 s, Abschluss + 30 s].

| Zustand | Zeitpunkt | sicher bekannt | noch offen | Anzeige |
|---|---|---|---|---|
| S1 Handel an der Stufe | Trade, mit dem G · P ≥ `min` | Seite, P, G bisher, V0, V0-Bedingungen | alles andere | **kein Marker** (≈ 95–97 % fielen weg) |
| ~~S2 Episode gemessen~~ | ~~t_last + 1,1 s~~ | – | – | **gestrichen** (4. Fassung): Auszählung 3.12./6.12. – 50–73 % der frühen Hinweise verschwänden 10 s später (§4.3) |
| S3 Preis hält (10 s) | erstes Ereignis > t_last + 10 s; sichtbar meist t_last + 11 … 22 s (Mittel ≈ 16 s), in Minuten ohne Trades bis ≈ t_last + 60 s | alle Bedingungen der Regel | Lücken in (+10, +30 s], späte Proben | durchgezogener Umriss, „vorläufig"; **ab R4b** (erste sichtbare Etappe) |
| S4 bestätigt (live) | erstes Ereignis > t_last + 30 s, **nach dem Schreiben in die DB**; sichtbar meist t_last + 31 … 42 s (gemessen: Mittel + 5,5 s, p95 + 10 s), ohne Trades bis ≈ t_last + 80 s | komplette Episodenzeile | späte Proben (meist ≤ 60 s, ungünstig ≤ 5 min) | gefüllte Raute mit hellem Mittelpunkt; ab R4b |
| S5 geprüft (live) | nächste bestandene Probe mit T ≥ t_last + 30 s (Wasserstand `checked_to`) | Buch bestätigt | nur Spool ≠ Vision | wie S4, Tooltip „Buch geprüft" |
| S6 nachgerechnet | Batch-Tag gespeichert | Wahrheit | – | Raute wie heute |
| verworfen | ab S3 | Grund (Preis hielt nicht / Lücke / Buchprüfung / Nachrechnung anders) | – | blendet aus, Zähler in der Legende |

Kein Flackern: Bedingungen nur zu festen Prüfzeitpunkten, Zustände monoton, ein verworfener Schlüssel kommt nie
wieder; Zeichnen ≤ 4 Hz. Regler: Der Server sendet die Obermenge (wie `refill_cand`), der Browser filtert mit
`isRefillCandidate`.

### 4.2 Modus „kalibriert" (Ereignis nach `r2-prereg-3`, nur nach bestandener R2)

(E1 „Ereignis offen" entfällt mit dem frühen Hinweis.) E2 „Ereignis bestätigt" bei **spätestes Ende
+ 30 s + 61 s** → E3 geprüft/nachgerechnet. „Geprüft" trägt nur der erste Marker je 15 min (kausale Entclusterung);
der Tooltip sagt, dass Live- und spätere Marker von der Prüfung nicht gedeckt sind. Befund ohne Eingriff in die
Präregistrierung: Die Gültigkeit eines Ereignisses steht zur Erkennung fest, außer bei späten Probe-Ergebnissen
(meist ≤ 60 s, ungünstig bis 5 min) – live kann ein bestätigtes Ereignis daher selten noch widerrufen werden; das
betrifft nur Datengültigkeit, nicht den Kurs.

### 4.3 Fehlalarme – Messvorschlag vor dem Bau

**Ergebnis der Auszählung (R4a-lokal, 4. Fassung):** früher Hinweis (Bedingungen G, V0, V1(1 s), N bei t_last + 1,1 s)
→ 10 s später „Preis hält" verfehlt: BTC 3.12. 63 %, BTC 6.12. 58 %, ETH 3.12. 67 %, ETH 6.12. 64 % (Standard-Regler);
min 500k: 65–100 %; v0min 50k: 50–61 %. Gezählt je fertiger Episode – live gäbe es Hinweise auch auf Zwischenständen,
der Anteil wäre eher höher (Review). Von „Preis hält" wurde fast alles bestätigt (6 737 von 6 738). → S2/R4c
gestrichen; S3 bleibt der erste sichtbare Zustand.

„Fehlalarm" = vorläufig gezeigt, später verworfen; **nicht** „Kurs hielt nicht" (Zielgröße, wird nicht berechnet).
Überschlag aus dokumentierten Zahlen: Episoden ≥ 100 000 USDT → Standard-Kandidaten 3,0–4,9 % (zwei Tage, Nenner
inkl. ungültiger) → S1 ≈ 95–97 % Fehlalarm. Messung nur an den **Einstelltagen** (30.11., 1.12., 3.12., 6.12.), nur
gespeicherte Eingangsgrößen, außerhalb von `calib`, kein Protokolleintrag: `p2` = Kandidaten / (S2-Bedingungen mit
x2 < xbp als Näherung), `p3` = Ausfälle durch Lücken in (+10, +30 s] und späte Proben (aus `refill_gap`,
`stats.badRanges`). Ab R4b (S3) misst der Detektor die tatsächlichen Quoten (K4). Regel: im Standard nur Zustände mit ≥ 90 %
Bestätigung (S3–S5).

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
- Bandbreite **[gemessen, R4a-lokal, 4. Fassung]**: Spitzen sind Bündel je 10-s-Buchblock – BTC 3.12. je Sekunde
  Serverzeit bei `rmin` 10 000: 3 390 Episoden (≈ 0,9 MB/s), 100 000: 598 (≈ 160 kB/s), 500 000: 69 (≈ 18 kB/s); ETH
  3.12. bei 100 000: 281 (≈ 75 kB/s). Folge für R4b: Hub glättet Bündel (Versand über die nächsten Sekunden verteilt)
  bzw. Grenze je Client größer als 256 KiB. Frühere Annahme: Spitze ≈ 100 Episoden/s der Obermenge × 3 Nachrichten ≈ 27 kB/s je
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
| Engine | eine Engine, Batch BTC-Extremtag: Heap ≤ 162 MB, anon ≤ 506 MB unter Emulation [belegt] |
| Detektor Speicher [gemessen, R4a-lokal, Mac] | BTC + ETH 3.12. in einem Prozess inkl. Mitternacht (2 Engines je Symbol), Spool-Eingang, `--max-old-space-size=768`: Heap nach voller GC ≤ 353 MB, Heap-Spitze 637 MB, RSS-Spitze 1,09 GB, kein Abbruch. Heap-Abbild BTC (15:00, 305 MB gehalten): ≈ 70 MB Spaltenpuffer der Engine-Historie (Kern), Rest Engine-Zustand, Merger-Puffer ≈ 9 MB; der Wiedergabe-Überbau (Exporte, Frame-Index) ist mitgezählt. Neustart BTC mitten am Tag mit 512 MB Heap-Grenze: siehe Bericht R4a-Korrektur |
| CPU [gemessen] | Höchstgeschwindigkeit beide Symbole 3.12.: 491 s CPU für den Tag; Echtzeit-Ausschnitt BTC 14:25–14:35 (lebhaft): 0,36–0,99 s CPU je Minute (0,6–1,7 % eines Kerns), Nachholen von 35 min beim Neustart ≈ 12 s CPU |

### 7.2 Messplan statt Annahme (R4a-lokal)

Wiedergabe 3.12. (BTC + ETH gleichzeitig) durch den Detektor: (a) mit Höchstgeschwindigkeit, (b) mit Echtzeit-Taktung
der lebhaftesten Stunde und der Mitternacht (zwei Engines je Symbol); gemessen je Minute Heap, RSS, CPU, Verzug,
Puffergrößen; dazu Bandbreite des Kanals `rfl` je Untergrenze und `rsnap`-Größe in der Spitzenminute. **Grenzen erst
danach festlegen**; Startwerte: `mem_limit` = 1,5 × gemessene Spitze (mindestens 768 MB), `--max-old-space-size` =
gemessene Heap-Spitze × 1,5, `cpus: 1.0` mit **`cpu_shares: 256`** (niedriges Gewicht, bei Engpass zuerst gebremst),
`oom_score_adj: 1000`.

**Ergebnis (4. Fassung):** `--max-old-space-size=768` (geprüft: läuft, ≈ 2,2 × Heap nach GC), **`mem_limit: 1600m`**
(≈ 1,5 × RSS-Spitze 1,09 GB), `cpus: 1.0`, `cpu_shares: 256`, `oom_score_adj: 1000`. Vor R4a-Server einmal im
Container mit diesen Grenzen auf einem lebhaften Tag wiederholen (Mac ≠ VPS).

### 7.3 Kopplung über DB und Host

- **Verbindungen**: `max_connections = 30` (davon standardmäßig 3 für Superuser), Rollen-Grenzen zusammen schon
  16 + 4 + 3 + 3 + 2 = 28 (Grenzen, nicht Verbrauch). Detektor: Grenze 2, genutzt 1 (Lesen und Schreiben
  nacheinander). Vor R4a-Server `pg_stat_activity` zur Spitzenzeit ansehen [offen].
- **Lesen**: nur der aktuelle Rand (im Cache); Nachholen höchstens ab Vortag, stundenweise mit Pause 500 ms;
  `statement_timeout` 30 s verhindert eine hängende Lesetransaktion vor der Retention.
- **Abnahme R4a-Server Nr. 4**: Recorder-Health, Warteschlangen und Lücken in den 9 Tagen unverändert gegenüber den
  9 Tagen davor. „Stört nicht" ist damit ein geprüftes Kriterium, keine Behauptung.

### 7.4 Platte und Limitsumme

Platte [Annahme]: `refill_live_*` ≈ 0,4 GB (10 Tage), Episodendateien ≈ 0,2–0,3 GB (3 Tage) → **≈ 0,7 GB** (ohne
2-s-Blöcke). Limitsumme: dauerhaft 9,5 GB / 4,7 CPU [belegt]; mit Detektor (1,6 GB / 1 CPU) ≈ 11,1 GB / 5,7 CPU;
Spitze mit `ops` (0,5 GB), Importer (1,2 GB) und refill-batch (0,77 GB) gleichzeitig ≈ **13,6 GB / 7,7 CPU** von
16 GB / 4 Kernen (Grenzen, nicht Verbrauch). Verbrauch der fremden Dienste unbekannt [offen].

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
- Rückweg: Detektor anhalten, API ohne URL; Tabellen dürfen bleiben (Blocklänge bleibt 10 000, R4a-2s gestrichen).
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
| **R4a-lokal** ✓ | `apps/refill-live`: Buch-Automat, Leseprotokoll (`DbBookSource`), Spool-Leser, Lebenszeichen, Merger + Engine (unverändert), Tageswechsel, Wiedergabe + Vergleich; Tests T1–T4 und T6; Messplan §7.2 | erledigt (8.12., Branch `feat/refill-r4a`) | T1/T2/T3 (20 Starts)/T6 grün auf 3.12./6.12.; T4 auf künstlichen Tagen; Grenzen §7 |
| **R4a-Server** | **Einstiegspunkt des Dienstes** (Neuverbinden mit Backoff, gespeichertes `live_to`, Nachholen); **Schreibweg** „erst DB, dann melden" einschließlich Widerruf und nachträglicher Kennzeichnung abgeschlossener Tage (UPDATE, §3.2 Nr. 4); **Abruf der Recorder-Health** (HTTP, `HealthSource`); **eigenes `/health`**; Migration 0025 und Rolle; `PgBookTables` (gebaut, sparsam lesend; DB-Tests noch offen); **Compose-Dienst** mit den Grenzen aus §7; Vergleich im Timer; Befehle; Monitor; **Messlauf im Container** (Speicher, CPU, DB-Last je Lesung) | ≈ 23.12. | ≥ 5 vergleichbare Tage (zusammen ≥ 9 Kalendertage): K1 = 100 % in vergleichbaren Stunden oder jede Abweichung erklärt; verpasste Trades = 0 bzw. jeder gekennzeichnet; Verzug im Mittel ≤ 8 s; Grenzen eingehalten; Recorder unverändert (§7.3); Neustart-Test; einmal im Container mit den Grenzen aus §7 |
| ~~R4a-2s~~ (optional) | Umstellung `OF_BOOK_BLOCK_MS` 10 000 → 2 000 – **gestrichen** (4. Fassung, §2.4); nur falls später gewünscht | – | vorher: T6 grün, Recorder-Tests mit 2 000; danach: `book-check verify` über die ersten Stunden gleich, K1 über die Umstellung = 100 %, Recorder-Health/Warteschlange unauffällig, Verzug im Mittel ≤ 3 s; zusammen mit R4a-Server ≥ 9 Kalendertage |
| **R4b** | Engine-Rückmeldung `onCheckpoint` (T1-Nachweis), API `live=1`, `RflHub`/`rfl` mit `rmin`, **„Preis hält" (S3) und „bestätigt" (S4/S5)**, „verworfen" für S3, Bänder, Legende | ≈ Mitte Januar | Naht-Tests, Verträglichkeitsmatrix, Spitzenlast aus Wiedergabe (`rsnap` ≤ 128 KiB, kein Trennen bei 256 KiB), Verwerfungsquote S3 ≤ 10 %, K3 ≤ 0,5 % über ≥ 9 Tage, kein Flackern |
| ~~R4c~~ | frühe Hinweise (S2) – **gestrichen** (4. Fassung, §4.3) | – | – |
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
- **T5 Zwischenstände** (S3 ab R4b): Werte bei S3 = fertige Zeile; Zustände monoton.
- **T6 Blocklänge**: Exporte in 2-s-Blöcke umgepackt → Batch-Ausgabe bytegleich zur 10-s-Fassung (R4a-lokal: grün an
  allen vier Symbol-Tagen). Die Tests des Book-Recorders mit `blockMs` 2 000 entfallen mit R4a-2s.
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
| Nutzer liest vorläufige Marker als Signal | Zustände sichtbar verschieden, kein früher Hinweis, Bestätigungsquote in der Legende |

## 12. Offene Entscheidungen für den Nutzer

1. **Bauweise**: eigener Dienst, der die gespeicherten Daten mitliest. *Empfehlung: ja* – keine Änderung an den
   Recordern, genauer Vergleich mit der Nachrechnung möglich.
2. **Testdaten sichern** (Trade-Spool beider Coins, 2.12. 23 Uhr bis 9.12., ≈ 1 GB auf dem Mac): heute 3.–7.12.,
   morgen 8.12.; die Befehle liegen bereit. *Empfehlung: ja* – die erste Stunde verschwindet am 10.12. kurz nach
   Mitternacht (UTC).
3. ~~Buch-Blöcke 2 s statt 10 s~~ – **entschieden: nein** (4. Fassung); „Preis hält" nach 25–45 s genügt.
4. **Anzeige**: „Preis hält" und „bestätigt" an, **keine** frühen Hinweise, kein „Angriff läuft". *Entschieden.*
5. **Release-Pause bis ≈ 23.12.** für alles, was Nachrechnung oder Buch-Recorder ändert (Bezug ausgerollter Stand
   `74bc338`), und sparsame Releases überhaupt (§9). *Bestätigt.*
6. **Sicherer Abstand des Lebenszeichens 45 s** (§3.3): Verlässlichkeit vor Tempo, kostet nur in Minuten ohne Trades.
   *Entschieden (Nutzer: 25–45 s sind in Ordnung).*

## 13. Was angenommen ist

Speicher/CPU des Detektors am Server (lokal gemessen, §7), Zeilenaufwand kürzerer Blöcke (≈ 150–200 B je Zeile), DB-Last der
Schreibtransaktionen, Bandbreite des Kanals, Platte des Detektors, Spool = Vision im heutigen Regime, Verbrauch der
fremden Dienste, tatsächliche DB-Verbindungen zur Spitzenzeit, Uhrabweichung VPS ↔ Börse, Verzugswerte (aus dem Code
abgeleitet und lokal simuliert, nicht am Server gemessen), Verhalten der Recorder-Health während eines Stockens
(R4a-lokal: als „gesund" angenommen – deshalb der große Abstand).

## 14. Änderungen

**4. Fassung (nach R4a-lokal und dessen Review, Nutzerentscheidungen):** früher Hinweis (S2/R4c) gestrichen (§4.1,
§4.3); 2-s-Blöcke (R4a-2s) gestrichen bzw. optional (§2.4, §10, §12); Lebenszeichen neu: frische Health, sicherer
Abstand 45 s, Stillstand, Rückstau, verspätete Trades nie still (§3.3); Leseprotokoll mit Rückschau statt reinem
Cursor, gebaut und gegen Wegwerf-DB geprüft (§3.2); Tageswechsel ohne Trade-Verlust (§3.4); Zeiten „wann sieht der
Nutzer was" aus der Messung (Kurzfassung, §4.1); Speicher und Grenzen gemessen (§7); Spool-Wasserstand im Recorder nur
noch optional (§3.3). Nach dem Nachreview: sparsames Lesen (Schlüssel zuerst, §3.2), strenge Zählung „still" im
Vergleich, Gegenmessung mit strengstem Health-Modell (Kurzfassung, §3.3), nachträgliche Widerrufe zusammengefasst
(§3.2 Nr. 4), Schreibmarke und Uhr (§3.2, §3.3), Etappe R4a-Server ausführlicher (§10).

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
