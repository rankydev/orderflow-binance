# Konzept „Refill" – nachgeladene Liquidität an einer Preisstufe (R0/R1)

Stand 2026-12-07, Regelversion `rv = 1`. Grundlage ist die vom Nutzer bestätigte Festlegung vom 2026-12-07; dieses
Dokument ist ihre bereinigte Fassung samt dem, was in R0/R1 gebaut ist. Kennzeichnung: **[gebaut]** = im Code,
**[offen]** = noch nicht gemessen bzw. nicht gebaut, **[Annahme]** = Schätzung bis zur Messung.

Begriff: immer „Refill" bzw. „nachgeladen", nie „Iceberg". Alle Buchwerte sind **Schätzungen** aus dem
100-ms-Depth-Strom (L2, aggregiert je Preis); in der Oberfläche heißen sie „gehandelt / sichtbar", der Nachschub
steht dort als „≥ …".

## 1. Warum jetzt und was „eingebrannt" heißt

`book_diff` (Buch tick-genau) wird nach 14 Tagen gelöscht; die Aufbewahrung wird **nicht** verlängert
(Nutzervorgabe). Alles, was aus dem Buch stammt, muss deshalb beim ersten Rechnen breit genug gespeichert werden.
Daten liegen seit 2026-11-30 12:32 UTC; 11-30 fällt am 12-14 heraus, danach täglich ein weiterer Tag. R1 muss bis
spätestens Do 2026-12-11 ausgerollt sein.

| Quelle | dauerhaft? | Folge |
|---|---|---|
| aggTrades (Vision-Dateien) | ja | Trade-Größen (G, Xmax, Preisverlauf, Kontext) jederzeit neu rechenbar |
| Minuten-OHLC, `fp_1m`, Profile | ja | Location-Kontext jederzeit neu rechenbar |
| `book_diff` (Buch tick-genau) | **nein**, 14 Tage | alle Buchgrößen einmal messen und speichern |

## 2. Erkennung (Regelversion 1) [gebaut: `packages/core/src/refill`]

- **Stufe**: ein Preis P auf einem Tick (BTC 0,1, ETH 0,01 USDT). Zusätzlich gemessen: **Band** (P und die zwei Ticks
  dahinter: Ask P…P+2, Bid P−2…P) und **Zeile** (die 10-Tick-Zeile von `book_1m`/Footprint).
- **Seite**: Ask-Stufe (2) = Angriff durch Käufer (aggTrade `m = false`), Bid-Stufe (1) = Angriff durch Verkäufer.
- **Episode**: beginnt mit dem ersten aggTrade der angreifenden Seite bei P, vor dem ≥ 1 s keiner lag; setzt fort bei
  Pause ≤ 1 s; endet bei `t_last` (erkannt bei `t_last` + 1 s). Höchstdauer 60 s ab t0, dann `split` und sofortiger
  Neubeginn (`split_cont`). Keine Mindestdauer.
- **Vorgänger (Kette)**: gleiche Seite, |ΔP| ≤ 2 Ticks, Pause ≤ 30 s; gewählt wird der mit dem spätesten `t_last`,
  dann kleinster Abstand, dann niedrigerer Preis. Gespeichert als Verweis (`pred_dt_ms` = t0 − t0 des Vorgängers,
  `pred_dpx` in Ticks). Der Vorgänger kann eine nicht gespeicherte Episode (unter F) sein – bei hohem F meist; die
  vollständige Kette ergibt sich dann nur aus den Trades (jederzeit neu rechenbar), unter den gespeicherten Zeilen
  bricht sie ab.
- **Zeitbasis**: T der Matching-Engine; Ordnung (T, Buch vor Trade, u bzw. aggId). Eingänge mit rückläufigem T werden
  auf das vorige T geklammert und gezählt (`lateEvents`). `RefillMerger` führt die beiden Ströme mit Wasserstand
  zusammen (live: R4); die Ausgabe hängt nicht von der Stückelung der Eingabe ab (Eigenschaftstest).
- **Gespeichert** wird eine Episode, wenn G·P ≥ F (Mindestgröße, §4). Kleinere zählen in `refill_hour` (Anzahl, Σ G)
  und in `g_small_between` der nächsten gespeicherten Episode derselben Stufe.
- **Stichprobe unter F**: jede 32. Episode unter F (Auswahl per 32-Bit-Hash aus Symbol, t0, Seite, P – reproduzierbar,
  unabhängig von Stückelung und Startpunkt) wird mit allen Feldern gespeichert, Kennzeichen `SAMPLED_BELOW_F`, in
  `refill_hour.n_sampled` gezählt (nicht in `n_stored`). Hochrechnung: Gewicht 32 (`RULE.SAMPLE_BELOW_F`). Damit
  bleiben Verteilungen unter F und eine Verzerrung durch die Auswahl über F später prüfbar.

### 2.1 Messgrößen je Episode

| Größe | Definition |
|---|---|
| G | Σ q der Episode (Seite, P). Ein Taker über mehrere Preise erzeugt je Preis eine aggTrade und damit Episoden je Preis |
| G_band, G_row | Σ q der angreifenden Seite im Band bzw. in der Zeile mit T in [t0, t_last] (auch Trades gleichen T mit kleinerer aggId, die vor dem Entstehen der Episode kamen) |
| V0 | Menge bei P nach allen Buchnachrichten mit T < t0 (streng vor t0) |
| V0(−1/−5/−30 s) | Stand nach allen Nachrichten mit T < t0 − x |
| V1(s), s ∈ {0; 0,3; 1; 3; 10 s} | Stand nach allen Nachrichten mit T = T_m, T_m = erstes Nachrichten-T ≥ t_last + 100 ms + s |
| vmax, q_inc, q_dec, n_msg | über die Änderungen bei P mit T in [t0, t_last + 100 ms]: höchste Menge (mindestens V0), Σ echte Zu-/Abnahmen (wie `book_1m`), Zahl der Änderungen |
| v_first | Stand bei P nach allen Nachrichten mit T = erstes Nachrichten-T ≥ t0 – Variante N′ = G − (max(V0, v_first) − V1) der Festlegung (Neuanlage im selben Takt) |
| cov_lo0/hi0, cov_lo1/hi1 | vollständig bekannter Bereich (Fenster ∩ Coverage) der Seite der Stufe relativ zu P in Ticks, bei t0 und T_m(1 s): Gebote ab P + lo, Angebote bis P + hi. Damit sind Band und Zeile (t0, t1) sowie die Tiefe bei t0 (Mitte aus best_bid/best_ask) auch nach Ablauf der Rohdaten auf Vollständigkeit prüfbar. **Tiefe bei t1 nur über DEPTH1_PARTIAL** (die Mitte bei T_m(1 s) ist nicht gespeichert). Für V0(−1/−5/−30 s) und V1 bei s ≠ 1 s gibt es keine eigene Coverage: P liegt bei t0 im bekannten Bereich (sonst COVERAGE_OUT), und die Coverage ändert sich nur mit Schnappschüssen – Restrisiko klein, für R2 vermerkt |
| u0, u1 | u der letzten Nachricht vor t0 bzw. der letzten mit T = T_m(1 s) – exakte Nachprüfung mit `book-check reconstruct` |
| a_first, a_last, n_trades | aggTrade-IDs und Anzahl |
| age_ms | seit wann P ununterbrochen > 0 ist (Deckel 30 min); `age_censored`, wenn der Beginn nicht beobachtet ist (Synchronisation, Fenstereintritt) und das Alter unter dem Deckel liegt |
| best_bid, best_ask, depth_bid0/ask0 | bestes Gebot/Angebot und Tiefe ±10 Bp um die Mitte, Stand vor t0 |
| depth_bid1/ask1 | Tiefe ±10 Bp zum Zeitpunkt T_m(1 s) |
| band_v0/v1, row_v0/v1 | V0 und V1(1 s) über Band bzw. Zeile |
| x2/x5/x10/x30 | Xmax(W): größter Abstand in Ticks, um den aggTrades (beider Seiten) jenseits von P in Angriffsrichtung in [t0, t_last + W] gehandelt wurden |
| xc2 … xc30 | Gegenausschlag im selben Fenster |
| g_small_between, prev_stored_dt_ms | Σ G nicht gespeicherter Episoden bei (Seite, P) seit der vorigen gespeicherten, höchstens 30 min zurück; Abstand zu dieser |
| flags, cls | Kennzeichen (§2.3), Klasse (§2.2) |

Abgeleitet (nicht gespeichert): R = V0 − V1, **N = max(0, G − R)** (Nachschub, Untergrenze: A = N + S ≥ N),
C = max(0, R − G) (Rückzug ohne Trades); höchstens eines ist > 0. Zusammenfassen zu längeren Pausen (`mergeEpisodes`):
G = Σ G + Σ g_small_between, V0 der ersten, V1 der letzten → N = ΣG − V0_erste + V1_letzte exakt.

### 2.2 Klassen (Regelversion 1, Reihenfolge entscheidet) [gebaut: `classify`]

| # | Klasse | Bedingung (Standard s = 1 s, W = 10 s, X = 10 Ticks) |
|---|---|---|
| 1 | Durchbruch | x10 ≥ 10 **oder** (V1 = 0 und 2C < V0) |
| 2 | Rückzug | 2C ≥ V0 und C·P ≥ F |
| 3 | Refill | V1 > 0 und N ≥ V0 und N·P ≥ F |
| 4 | Wand hält | alles Übrige |
| 0 | – | Buchwerte oder x10 fehlen, oder V0 = V1 = 0 (vorher und nachher nichts sichtbar – weder Wand noch Nachschub messbar) |

Die Klasse ist nur eine Bequemlichkeit: Sie folgt aus gespeicherten Feldern und lässt sich mit anderen Schwellen
jederzeit neu rechnen. **Refill-Ereignis** (Zutaten q95(G), q90(N|N>0) über 7 Vortage, Aufwärmphase) wird **nicht**
gespeichert, sondern in R2/R3 aus den gespeicherten Verteilungen abgeleitet [offen].

### 2.3 Kennzeichen (`flags`, Bitmaske)

| Bit | Name | Bedeutung |
|---|---|---|
| 1 | GAP_BOOK | Buchlücke, Neusynchronisation, `resume`, abweichender Schnappschuss oder `window_mismatch` in [t0 − 30 s, t_last + 30 s] |
| 2 | GAP_TRADES | aggId-Sprung im selben Bereich |
| 4 | GAP_DETECTOR | von außen gemeldet (fehlende Tradedatei, später live `late`/Ausfall) |
| 8 | COVERAGE_OUT | P außerhalb ±10 Bp um die Mitte, außerhalb des Fensters oder des vollständig bekannten Bereichs |
| 16 | V0_NULL | V0 = 0 |
| 32 / 64 | SPLIT / SPLIT_CONT | durch Höchstdauer beendet / unmittelbar danach begonnen |
| 128 | AGE_CENSORED | Alter zensiert |
| 256 | NO_BOOK | kein gültiges Buch, Buchfelder NULL |
| 512 | TAIL_OPEN | Daten endeten vor dem letzten Messpunkt (Folgetag fehlte); fehlende Felder NULL |
| 1024 | RPI | reserviert; nicht gesetzt. Geprüft 2026-12-07 10:30 UTC über die öffentliche `GET fapi/v1/exchangeInfo`: BTCUSDT und ETHUSDT ohne `RPI` in `permissionSets` (andere Symbole, z. B. LTCUSDT, mit). Laufende Prüfung (täglich, Festlegung §1.7) nicht gebaut [offen, R4] |
| 2048 / 4096 | DEPTH0_PARTIAL / DEPTH1_PARTIAL | Tiefe ±10 Bp bei t0 bzw. T_m(1 s) reicht über den bekannten Bereich oder das Fenster (Summe evtl. zu klein) |
| 8192 | BAND_PARTIAL | Band bei t0 oder T_m(1 s) nicht vollständig bekannt |
| 16384 | ROW_PARTIAL | Zeile bei t0 oder T_m(1 s) nicht vollständig bekannt |
| 32768 | SAMPLED_BELOW_F | Episode unter F, als Stichprobe gespeichert |
| 65536 | LOOKBACK_SHORT | Trades liegen < 31 min vor t0 vor (Rechnungsbeginn, fehlende Vortagesdatei): `g_small_between`/`prev_stored_dt_ms` evtl. zu klein (aus Trades neu rechenbar) |

Die Teil-Kennzeichen (2048–16384) machen eine Episode nicht ungültig; P selbst ist dann bekannt, nur die jeweilige
Summe nicht sicher vollständig. GAP_TRADES wird erst beim nächsten Trade nach einem aggId-Sprung eingetragen; eine
schon abgeschlossene Episode davor bleibt ohne Kennzeichen (nur Trades betroffen, neu rechenbar).

„Ungültig" (keine Ereignisse in der Standardansicht) = eines von 1, 2, 4, 8, 256, 512.

### 2.4 Stichprobe der Nicht-Ereignisse [gebaut]

Je Symbol ein Zeitpunkt τ je 10-s-Schlitz (8 640 je Tag): Versatz 0…9 999 ms und Seite aus `splitmix64(Symbol, Tag,
Schlitz)`. Stufe = bestes Angebot dieser Seite (Stand vor τ). Gemessen wie eine Episode mit t0 = t_last = τ; G und
n_trades = angreifende Trades bei P in [τ, τ + 1 s]; Xmax ab τ.

## 3. Parameter

| Parameter | Wert (rv 1) | Status |
|---|---|---|
| Stufenraster | 1 Tick, Band 3 Ticks, Zeile 10 Ticks | eingebrannt |
| Pause g | 1 s | eingebrannt (größer per Zusammenfassen) |
| Höchstdauer | 60 s mit Vorgänger | eingebrannt (folgenlos, zusammenfassbar) |
| Mindestgröße F | **BTC 10 000 / ETH 10 000 USDT** – Nutzerentscheidung 2026-12-07 (§4) | eingebrannt; je Symbol konfigurierbar (`OF_REFILL_MIN_USDT`) |
| V0-Messpunkte | streng vor t0; −1/−5/−30 s | eingebrannt |
| V1-Messpunkte | t_last + 100 ms + {0; 0,3; 1; 3; 10 s} | eingebrannt; Auswahl änderbar |
| Tiefensummen | ±10 Bp, bei t0 und T_m(1 s) | eingebrannt |
| Alter | Deckel 30 min | eingebrannt |
| Lückenschutz | ±30 s | änderbar über die gespeicherten Lückenlisten nur nach oben |
| Stichprobe | alle 10 s, G über 1 s | eingebrannt |
| W / X | 10 s / 10 Ticks (W ∈ {2, 5, 10, 30}) | änderbar |
| c_rel / n_rel | 0,5 / 1,0 | änderbar |
| q_G / q_N, „üblich" | 0,95 / 0,90; gleiche UTC-Stunde, 7 Vortage | änderbar, R2 [offen] |
| Location-Kontext | Festlegung §4 | änderbar, **nicht in R1** (§7) |

## 4. Mindestgröße F und Messlauf R0 [gebaut: `measure`, `decideMinNotional`; gemessen 2026-12-07]

Entscheidungsregel (Nutzerentscheidung 1): F so niedrig wie möglich, sodass `refill_episode` + `refill_probe`
komprimiert **≤ 30 MB je Tag** (beide Symbole) bleiben. Umsetzung: je Symbol der kleinste Kandidat aus {1 000, 2 000,
5 000, 10 000, 20 000, 50 000, 100 000 USDT}, dessen Zeilen am aktivsten gemessenen Tag plus 8 640 Stichproben ·
Bytes/Zeile in den halben Budgetanteil passen. Der Messlauf (`refill-measure`) schreibt nichts in die DB und liefert je
Kandidat: Zeilen/Tag, geschätzte Größe, Anteil ungültiger Episoden, Klassenverteilung, Quantile von G, V0, N, C,
Dauer (Histogramme mit konstantem Speicher); dazu Laufzeit und Speicher.

**Gemessen** (Export der Buch-Rohdaten BTC/ETH 2026-12-03 und 2026-12-06, Wegwerf-DB):

| Größe | Wert |
|---|---|
| Bytes je Zeile `refill_episode` | roh 426 B; Columnstore 84 B bei F = 1 000 USDT (2,55 Mio. Zeilen), **106 B** bei F = 100 000 / 50 000 (212 763 Zeilen); Stichprobe 104 B |
| Episoden je Tag (alle) | BTC 7,41 Mio. (12-03) / 4,12 Mio. (12-06); ETH 2,83 / 1,66 Mio. |
| gespeichert bei F = 10 000 USDT | BTC 725 016 / 340 203; ETH 377 165 / 187 094 |
| gespeichert bei F = 50 000 USDT | BTC 252 525 / 70 766; ETH 96 966 / 32 942 |
| gespeichert bei F = 100 000 USDT | BTC 115 797 / 22 907; ETH 36 435 / 9 345 |
| Regel (30 MB, 106 B, aktivster Tag) | **BTC 100 000 USDT, ETH 50 000 USDT** → gemessen 22,6 MB Episoden + 1,8 MB Stichprobe = **24,4 MB** am 03.12. (komprimiert, beide Symbole) |

**Entscheidung (Nutzer, 2026-12-07): F = 10 000 USDT für BTC und ETH**, mit Stichprobe unter F (1/32). Die
30-MB-Regel gilt damit nicht mehr als Grenze; gemessen 138 MB am Extremtag und 70 MB an einem normalen Tag (≈ 98 B je
Zeile), also grob 25–50 GB im Jahr. F bleibt je Symbol
konfigurierbar (`OF_REFILL_MIN_USDT`, Standard im Code und in `compose.prod.yml`).

**Nach den Review-Korrekturen gemessen** (Zeilen und Größe je Tag, komprimiert, beide Symbole, mit den neuen Spalten,
Stichprobe unter F 1/32 und Nicht-Ereignis-Stichprobe; ≈ 98–106 B je Zeile):

| Variante | 03.12. Zeilen (gesp. + Stichprobe) | 03.12. MB | 06.12. Zeilen | 06.12. MB |
|---|---|---|---|---|
| BTC 100 000 / ETH 50 000 | 212 763 + 313 945 | **57,3** | 55 849 + 178 587 | **26,6** |
| BTC 10 000 / ETH 5 000 | 1 248 994 + 281 192 | **151,8** | 616 203 + 161 305 | **78,9** |
| **BTC 10 000 / ETH 10 000 (entschieden)** | 1 102 181 + 285 777 | **138,1** | 527 297 + 164 036 | **70,0** |

Die Stichprobe unter F (1/32) wäre bei hohem F größer als der gespeicherte Teil selbst; `decideMinNotional` zählt sie
mit.

**Befunde für R2** (Klassen sind änderbar, nicht eingebrannt): Mit X = 10 Ticks sind 94–97 % aller Episoden
„Durchbruch" – bei BTC sind 10 Ticks 1 USDT (≈ 0,2 Bp), das handelt der Markt in 10 s fast immer. X muss in R2 neu
kalibriert werden (z. B. relativ zu A_d oder zur Zeilenhöhe eines größeren Rasters). Gespeicherte Rohgrößen sind davon
unberührt.

## 5. Tabellen (Migration 0022) [gebaut]

| Tabelle | Inhalt | Speicherung |
|---|---|---|
| `refill_episode` | Episoden ≥ F, Schlüssel (sym_id, t0, side, px, rv), `src` 1 = Nachrechnung (final), 2 = live (R4) | Hypertable 1 Tag, Columnstore nach 4 Tagen (segmentby sym_id, side), dauerhaft |
| `refill_probe` | Stichprobe, Schlüssel (sym_id, ts, rv) | wie oben (segmentby sym_id) |
| `refill_hour` | je (Symbol, Tag, Stunde, Seite, rv): alle Episoden, gespeicherte, gespeicherte ungültige, aggTrades der angreifenden Seite | klein |
| `refill_gap` | Lücken der Erkennung (book_invalid, trades_gap, trades_missing, tail_open, no_data, später late) | klein |
| `refill_status` | je (Symbol, Tag, rv): Zustand der **gespeicherten** Daten (none/ok/tail_pending), F, Zähler, Wasserstand `written_to`, Parameter, Prüfwerte – und getrennt davon der letzte Lauf (`run_state` running/done/failed/refused, `run_note`) | klein |

Mengen in Lots, Preise in `price_unit` wie `fp_1m`. Ein Tag wird nur als Ganzes ersetzt (Löschen + COPY in einer
Transaktion); ist er schon komprimiert, entpackt `of_refill_open_day(day)` (SECURITY DEFINER, nur diese beiden
Tabellen, `lock_timeout` 5 s) die betroffenen Chunks vorher, die Policy verdichtet sie später wieder vollständig.

Rolle `of_refill`: LOGIN, CONNECTION LIMIT 3, `statement_timeout` 300 s, `lock_timeout` 10 s; liest `symbol`,
`book_diff`, `book_snap`, `book_gap`; schreibt nur `refill_*` (auf Episoden und Stichprobe nur INSERT/DELETE und
UPDATE der Spalte `flags`); keine Rechte an Trade-, Footprint-,
Recorder- oder Laborobjekten. Passwort aus `/etc/orderflow-binance/refill.env` (install-server.sh), gesetzt von
release.sh nach den Migrationen (SCRAM-Verifier, nie ausgegeben). `of_api` liest `refill_episode`, `refill_hour`,
`refill_gap`, `refill_status` (R3, Migration 0023 legt das ausdrücklich fest und entzieht `refill_probe`, die die
API nicht braucht; geprüft von `harden-db.sql`/`release.sh`, Zeile `apirefill|`).

## 6. Nachrechnung (Batch) [gebaut: `apps/refill`, Dienst `refill-batch`]

- Je Symbol-Tag D: Buch ab dem letzten Schnappschuss ≤ D − 35 min (Vorlauf: Alter 30 min, Rückblick
  `g_small_between` 30 min, eine Höchstdauer) bis D + 1 Tag + 2 min (späteste Episode von D ist bei t0 + 60 s + 31 s
  vollständig). Trades aus den Vision-Tagesdateien D − 1, D, D + 1. Fehlt D + 1 noch, endet die Rechnung bei
  Mitternacht: Episoden am Tagesende tragen `tail_open`, der Tag `tail_pending`; eine Wiederholung nach Eintreffen der
  Datei ersetzt ihn.
- Buch gestreamt: `book_diff` stundenweise per Cursor (32 Zeilen je Abruf), Pause zwischen den Stunden
  (`OF_REFILL_PAUSE_MS`), Schnappschüsse vorausschauend in Stundenstücken. Proben wie `book-check verify`:
  Schnappschuss-Probe (periodic/check gegen die eigene Rekonstruktion), REST-Probe (unabhängiger Börsenstand),
  Ketten-Probe (pu; unentdeckte Lücke → ungültig bis zum nächsten Schnappschuss). Weicht eine Schnappschuss- oder
  REST-Probe ab, gilt der **ganze Zeitraum seit der letzten bestandenen Probe** (bzw. dem letzten Neuaufsetzen) als
  Buchlücke: Lücke `snapshot_mismatch`/`rest_mismatch` in `refill_gap`, GAP_BOOK für alle Episoden und Stichproben
  in ±30 s darum – auch für schon abgeschlossene (nachträglich in derselben Schreibtransaktion). Danach setzt der
  Strom aus dem Schnappschuss neu auf (REST: beim nächsten Schnappschuss). Zählwerte in `refill_status.stats`.
- Trades: Datei des Recorder-Archivs (nur lesend gemountet), sonst Kopie bzw. Download nach `/work` mit `.CHECKSUM`;
  jede Datei wird vor dem Lesen gegen ihre CHECKSUM geprüft.
- Ausgabe zuerst in Zwischendateien unter `/work` (kein Halten des Tages im Speicher), dann eine kurze
  Schreibtransaktion. Speicher hängt nur vom Geschehen der letzten ≈ 125 s ab (offene Episoden, Buch-Historie,
  Trade-Extremwerte), nie von der Tagesgröße.
- Schutz der Daten: Fehlt die Vision-Datei des Tages, wird nichts geschrieben. Ein gespeicherter ok/tail_pending-Tag
  wird nicht durch einen schlechteren Lauf ersetzt (Rohdaten beginnen nach dem Vorlauf, weniger Buchnachrichten,
  schlechterer Zustand) – nur mit `--allow-degrade`. Ein Lauf ändert `state` und Zähler nur, wenn er schreibt.
- Schutz des Betriebs: höchstens ein Lauf (Advisory-Lock 7042029); **vor jedem Symbol-Tag** geprüft: kein Beginn im
  Finalisierungsfenster 07:45–09:30 UTC und nicht, solange Importer/Finalisierung die Sperre 7042025 halten
  (ein Backfill hält dann mit Exit 3 an; `--force` übergeht beides); Abbruch von außen mit `book.sh refill-stop`; keine Sperren auf
  Book-/Trade-Tabellen außer AccessShare beim Lesen (kurze Abfragen, kein Konflikt mit Retention/Columnstore-Jobs der
  Book-Tabellen, die Buchtage des Backfills laufen frühestens 12-14 ab).
- Täglicher Lauf [gebaut, R4-Timer]: systemd-Timer `orderflow-refill` (10:00–22:00 UTC alle 2 h,
  `deploy/bin/orderflow-refill`) rechnet jeden Symbol-Tag der letzten 14 Tage nach, der nicht `ok` ist und dessen
  Rohdaten noch vollständig sind (`tail_pending` erst, wenn die Vision-Datei des Folgetags vorliegt); ohne `--redo`/
  `--allow-degrade`. Regelversion wie der Batch (`REFILL_RULE_VERSION` im Image); Tage, die nur in einer anderen rv
  gerechnet sind, rechnet der Timer nicht ungefragt neu (bewusster Schritt von Hand). Überwachung über
  `orderflow-monitor`: Hinweis ab 3 Tagen Verzug, Alarm erst ≤ 5 Tage vor dem Verfall der Rohdaten (RUNBOOK
  „Refill-Tageslauf").

## 7. Abweichungen von der Festlegung (mit Grund)

1. **Location-Kontext (§4 der Festlegung) nicht in `refill_episode`**: stammt nur aus dauerhaften Daten und ist
   jederzeit neu rechenbar; R1 brennt nur Buchgrößen ein. Kommt mit R2/R3 als eigene, neu rechenbare Tabelle (oder
   Spalten), ohne Termindruck.
2. **Quantilwerte/Refill-Ereignis nicht gespeichert**: brauchen 7 Vortage, folgen aus gespeicherten Feldern (R2).
3. **Kettennummer → Vorgänger-Verweis**: eine fortlaufende Nummer hinge vom Startpunkt der Rechnung ab (Ketten können
   stundenlang laufen); der Verweis ist lokal und deterministisch.
4. **V1/Tiefe „nach allen Nachrichten mit T = T_m"** statt „nach der ersten": gleich, solange jede Depth-Nachricht ihr
   eigenes T hat (Normalfall); nur Hilfsdatensätze gleichen T werden mitgezählt.
5. **G von Band/Zeile**: alle Trades der Seite im Band bzw. in der Zeile mit T in [t0, t_last], auch die mit gleichem T
   vor bzw. nach der ersten aggId der Episode (Fegen).
6. **Stichprobe**: G über [τ, τ + 1 s] (die Festlegung nennt „dieselben Fenster", ohne Episodenende).
7. **RPI-Kennzeichen** nicht gesetzt: einmal geprüft (2026-12-07, `exchangeInfo`: BTCUSDT/ETHUSDT ohne `RPI` in `permissionSets`), tägliche Prüfung nicht gebaut (R4).
8. **Health/Bericht, Export zum Mac (`refill_episode` per COPY binary), Timer**: nicht in R1 (Auftrag: Timer erst R4);
   Status über `deploy/book.sh refill-status`.
9. **Determinismus Nachrechnung ↔ live** (Test „Unabhängigkeit vom Startpunkt"): für Tag D unabhängig vom Startpunkt bis auf einen Sonderfall: ein
   ununterbrochener Angriff (Trades bei P im Abstand ≤ 1 s) über mehr als 35 min verschiebt die 60-s-Teilung.

10. **Coverage (Festlegung §1.7) gilt nicht immer**: Die Festlegung nahm an, ±10 Bp um die Mitte lägen immer im
    vollständig bekannten Bereich. Gemessen am 2026-12-03 (BTC zwischen ≈ 57 600 und ≈ 51 000 USDT): `bid_lo`/`ask_hi` der
    gespeicherten Schnappschüsse folgen dem Preis nicht, 11 % der BTC- und 4 % der ETH-Episoden tragen deshalb
    `coverage_out` (12-06: 5 % bzw. 3 %). Die Kennzeichnung ist richtig (Stufen außerhalb des bekannten Bereichs
    können fehlen). Ursache (geprüft 2026-12-07): Der Recorder erweitert den Bereich nur bei der Synchronisation und
    bei der Selbstprüfung alle 5 min (Vereinigung mit dem REST-Schnappschuss, ±≈ 25 Bp BTC, ±≈ 70 Bp ETH); dazwischen
    läuft der Preis bei starken Bewegungen hinaus. Die Engine übernimmt die Coverage schon exakt so, wie der
    Recorder sie kannte (`periodic`/`check`); `rest`-Zeilen enthalten nur den schon verglichenen Bereich – aus den
    gespeicherten Daten lässt sich nichts nachträglich erweitern (Stufen außerhalb, die sich nie geändert haben,
    bleiben unbekannt). Abhilfe im Book-Recorder: **Rand-Prüfung** (KONZEPT §13.2, `OF_BOOK_EDGE_BP`). Simuliert auf
    12-03/12-06 (mit Budget-Gate, Backoff, Takt-Prüfungen und dem anderen Symbol): P außerhalb des bekannten Bereichs
    BTC 9,8 → 2,5 % bzw. 3,9 → 1,1 %, ETH 3,7 → 0,4 % bzw. 1,2 → 0,1 %. Die Engine bleibt unverändert (keine neue Regelversion): Tage vor dem Rollout behalten ihre
    (richtigen) Kennzeichen; ab dem Rollout sinkt der Anteil. Auswertungen über beide Zeiträume müssen deshalb
    ohnehin nach Kennzeichen filtern (wie vorgesehen) und dürfen den Anteil `coverage_out` nicht als Marktgröße lesen.

11. **N′ der Festlegung** (Neuanlage im selben Takt) ist über `v_first` ableitbar; zusätzlich gespeichert, nicht als
    eigene Spalte.
12. **Klasse bei V0 = V1 = 0**: nicht klassifizierbar (0) statt „Wand hält" (die Regel der Festlegung ergäbe
    „Wand hält", obwohl vorher und nachher nichts sichtbar war). Klassen sind neu rechenbar.
14. **Probe nach Tagesende (Nachreview N1)**: Der Lauf für D liest das Buch bis zur nächsten bestandenen Probe nach dem
    Datenende weiter (höchstens 15 min, nur Proben, keine Episoden). Weicht diese ab, werden die betroffenen Episoden
    von D in derselben Schreibtransaktion gekennzeichnet; kein Episodenwert ändert sich.
15. **Zusammenfassen** (`mergeEpisodes`) verweigert Zeilen der Stichprobe unter F (SAMPLED_BELOW_F): deren G steckt
    schon in `g_small_between` der nächsten gespeicherten Episode.
16. **Zähler** (Nachreview N2): `stats.pastGaps` zählt nachträglich gemeldete Lücken (Beginn in der Vergangenheit, z. B.
    seit der letzten guten Probe) getrennt von `lateEvents` (verspätete Ereignisse; live in R4 ein Fehlerfall).

13. **Bekannte Grenzen ohne Datenverlust** (nur Trades oder Betrieb, neu rechenbar bzw. ohne Folgen): GAP_TRADES erst
    beim nächsten Trade (§2.3); Vorgänger oft unter F (§2); beim Backfill alter Tage kann die Columnstore-Policy einen
    Tag zwischen zwei Läufen verdichten, der nächste Lauf entpackt ihn wieder (Arbeit, kein Fehler);
    `statement_timeout` 300 s gilt je Stunden-Cursor – gemessen ≈ 20 s, auf dem Server einmal beobachten.

## 8. Grenzen der Aussage (unverändert aus der Festlegung)

Neuanlage und Fill im selben 100-ms-Takt, Market Maker, der nachquotet, Teilfill mit Storno und Neuanlage durch Dritte,
Reihenfolge Trade/Buch im Takt, Spoofing und eine Stufe, die einen Tick zurückweicht, sind grundsätzlich nicht
unterscheidbar. N ist eine Untergrenze und sagt nicht, dass es ein Teilnehmer war. Label nur „nachgeladen", nie
„versteckte Order".

## 9. Etappen

R0 Messung → R1 Kern, Tabellen, Batch, Backfill ab 11-30 (dieses Dokument) → R2 Auswertung (Kalibrierung nur auf
Eingangsgrößen, Placebo, Vorab-Fragen) → R3 Chart (API RFL1, Ebene) → R4 Live (Container `refill-detector`, Timer,
Live-vs-final) → R5 Labor.

**R2 vorbereitet (2026-12-07):** vorab festgelegte Auswertung in `docs/REFILL-KALIBRIERUNG.md` (Ereignis, Zielgröße,
Kontrollen, 24 Zellen, Einstell-/Prüftage, Entscheidungsregel), Kern `packages/core/src/refill/calib.ts`, Werkzeug
`apps/refill` Unterbefehl `calib`, Export `deploy/refill-export.sh` (nur lesend). Noch keine Schwellen festgelegt.

**Reihenfolge geändert (Nutzerwunsch 2026-12-07):** eine **vorläufige** R3 (§10) kommt vor R2, damit Menge und
Verteilung im Chart sichtbar sind, bevor kalibriert wird. Die Kalibrierung in R2 ersetzt die vorläufige Regel
(neue `rule`-Kennung, gleiche Ebene).

## 10. Refill im Chart – vorläufige Regel (R3, vorläufig, unkalibriert) [gebaut: `packages/core/src/refill/chart.ts`, `apps/api/src/routes/refills.ts`, `apps/web/src/lib/refill`]

**Vorläufig, unkalibriert.** Die Ebene „Refill" zeigt Kandidaten, die zur Abfragezeit aus den gespeicherten
Rohgrößen gebildet werden (nichts davon wird gespeichert; Vertrag und Messung: `docs/REFILL-API.md`). Kennung
`r3-provisional-1`; jede Antwort trägt `provisional: true`, Legende und Tooltip sagen dauerhaft „Schätzung aus
sichtbarem Buch (L2); Schwellen vorläufig; nur abgeschlossene Tage".

| Bedingung | vorläufig | Begründung |
|---|---|---|
| gültig | keines von GAP_BOOK, GAP_TRADES, GAP_DETECTOR, COVERAGE_OUT, NO_BOOK, TAIL_OPEN; nie SAMPLED_BELOW_F | §2.3 „ungültig"; die Stichprobe unter F ist nur für Verteilungen da |
| Größe G | G · P ≥ Regler (Standard 100 000 USDT, je Coin gemerkt, Boden F = 10 000) | F ist die Speichergrenze; 100 000 ergibt am gewöhnlichen Tag einige hundert Marker (Tabelle unten) |
| Preis hält | V1(1 s) > 0 **und** x10 · Tick < X · P mit **X = 2 Bp** (Regler 1/2/3/5/10 Bp) | Die 10 Ticks der Klassenregel rv 1 sind bei BTC 1 USDT ≈ 0,2 Bp – 94–97 % aller Episoden wären „Durchbruch" (§4). Eine relative Grenze macht BTC und ETH vergleichbar. Gemessen (BTC 03.12., gültige Episoden ≥ F): x10 in Bp hat Quantile 10/25/50/75/90 % = 0,9/2,7/6,4/12,8/22,5 Bp; 2 Bp liegt unter dem unteren Quartil, „hält" ist also strenger als der typische Ausschlag. x10 ist der größte Abstand jenseits von P im Fenster [t0, t_last + 10 s] (die Episode selbst eingeschlossen, §2.1); W = 10 s ist der Standard der Klassen; V1 > 0 heißt, die Stufe war 1 s nach dem Ende noch auf ihrer Seite sichtbar (sonst wäre sie durchbrochen oder abgeräumt). |
| Nachschub N | N = G − (V0 − V1(1 s)) > 0 und N ≥ Regler · G (Standard 50 %, Stufen 0/10/25/50/100/200 %) | N ist die Untergrenze des Nachgeladenen (§2.1); ≥ 50 % von G heißt, mindestens die Hälfte des Gehandelten wurde ersetzt |
| vorher sichtbar | V0 > 0 (Standard an, abschaltbar) | Ohne sie sind 34–46 % der Kandidaten Stufen mit V0 = 0 (erst im selben 100-ms-Takt erschienen) – dort ist „nachgeladen" nicht von „neu gestellt" zu unterscheiden. **Offen:** auch mit V0 > 0 ist V0 oft nur Staub – bei 28–45 % der Standard-Kandidaten V0 · P < 1 000 USDT, bei 55–68 % V0 < 10 % von G; eine Mindestgröße für V0 gehört in die Kalibrierung R2 |
| sichtbar vorher ≥ | V0 · P ≥ Regler (Standard **0** = keine Bedingung; Stufen 1 K … 500 K USDT, je Coin gemerkt) | Damit unterscheidet der Eigentümer im Chart selbst „Wand wird nachgeladen" (hoher Wert) von „Wand entsteht erst nach dem ersten Treffer" (0). Standard-Kandidaten je Tag bei V0 ≥ 0 / 1 K / 10 K / 50 K / 100 K / 250 K USDT: BTC 03.12. 3 945 / 2 186 / 1 465 / 815 / 496 / 114, BTC 06.12. 678 / 410 / 294 / 166 / 93 / 26, ETH 03.12. 1 788 / 1 235 / 840 / 501 / 313 / 33, ETH 06.12. 326 / 236 / 158 / 78 / 41 / 6 |
| Ort (zuschaltbar, höchstens 14 Tage mit Daten je Anfrage) | ± 5 Bp um pdh/pdl und VAH/VAL des Vortags (UTC, Volumenprofil `fp_1d_b100`, VA 70 %, `vpLevelPrices` aus `core/lab`) oder am 4-h-Extrem (Ask ≥ / Bid ≤ Hoch/Tief der 1-min-Bars der 4 h vor der Minute, ± 5 Bp) | aus vorhandenen Bausteinen günstig: Level je Tag in Node, 4-h-Extrem als Fensterfunktion über `bar_1m` in derselben Abfrage. Vorläufig: UTC-Tag statt Sitzungsbeginn, TPO-Level und ATR-Band (wie im Labor) fehlen |

**Anzahl Marker je Tag** (Standard X = 2 Bp, V0 > 0; Tag 06.12. ohne die letzten 30 s, `tail_open`):

| Mindestgröße | N > 0 | N ≥ 25 % | **N ≥ 50 %** | N ≥ 100 % |
|---|---|---|---|---|
| BTC 03.12. (Extremtag) 100 000 | 6 571 | 4 426 | **3 945** | 2 288 |
| BTC 06.12. 100 000 | 1 601 | 820 | **678** | 339 |
| ETH 03.12. 100 000 | 2 953 | 2 039 | **1 788** | 1 060 |
| ETH 06.12. 100 000 | 852 | 416 | **326** | 172 |

Vollständige Tabelle (10 000 … 500 000 USDT, X = 2/5 Bp, mit/ohne V0 > 0) im Bericht zu R3. Darstellung: Raute am
Preis der Stufe, blau = Bid-Stufe (Käufer laden nach), orange = Ask-Stufe (Verkäufer laden nach), Fläche ∝ G;
überlagernde Rauten derselben Seite werden (an Daten verankert wie die Liquidations-Kaskaden) zu einem Bündel „×n"
– in großen Zeitrahmen fallen so viele Kandidaten je Kerze zusammen; Server-seitig je (Bar, Seite) höchstens die
k größten (Antwort ≤ 10 000 Kandidaten), Bar-Summen über alle.

**Nächste Schritte:** Kalibrierung in R2 (Quantile q95(G)/q90(N) je Stunde über 7 Vortage, Mindest-V0, X relativ zu
A_d/ATR); Ortsfilter mit Sitzungsbeginn und TPO-Leveln aus dem Labor.

**Tagestabelle der Kandidaten: gebaut in R3b, s. §11.** (Der hier zuvor beschriebene Vorschlag einer Verdichtung
mit Summen ist nicht gebaut; gebaut ist die schlankere Variante „Kandidaten vorgefiltert".)

## 11. Tagestabelle der Kandidaten (R3b, Migration 0024) [gebaut: `packages/core/src/refill/cand-sql.ts`, `apps/refill/src/cand.ts`]

Warum: Auf dem Server las jede Anfrage `refill_episode` (inkl. Stichprobe, alle Größen); 1h über einen Tag waren
≈ 1,9 Mio. Zeilen, kalt 6,5 s bzw. 503 nach 5 s. Die Tagestabelle enthält nur, was eine erlaubte Reglereinstellung
überhaupt zeigen kann, mit Größenklasse `ub`, sodass hohe `min` nur die nötigen Klassen lesen.

- Inhalt `refill_cand`: Obermenge der Filter (Ausschluss-Kennzeichen 0, V0/X/V1 vorhanden, V1 > 0, N > 0,
  X < 50 Bp); Spalten `sym_id, t0, side, px, rv, dv, ub, dur, g, v0, v1, x10, n_trades, flags`.
- `ub = least(15, greatest(0, floor(log2(G·P / 10 000))))`, in `numeric` gerechnet; die Abfrage nutzt denselben
  Ausdruck für `min` (`rflClassSql`), monoton → `ub ≥ Klasse(min)` verliert nichts.
- Ableitungsversion `dv` (`RFL_CAND_DV` = 1) und `src_finished` = `refill_status.finished_at`: ändert sich der Lauf,
  gilt der Tag bis zur neuen Ableitung als `not_computed`.
- Geschrieben im selben Batch-Lauf und derselben Transaktion wie der Tag; `refill-batch cand` leitet gespeicherte
  Tage nach (fehlend, veraltet, anderer Lauf; `--all` alle). Rechte: `of_refill` schreibt, `of_api` liest; im
  Härtungscheck geprüft (`refillcand|…`).
- API: liest nur `refill_cand` und darin nur die gespeicherten Tage; Vorab-Zählung über `refill_cand_hour` je
  Klasse, Grenze 200 000 Zeilen. Gleichheit mit der alten Abfrage durch Konstruktion, an Stichproben getestet.
- Einheiten: `refill_cand_day` hält `tick_ref_units` und `price_unit · qty_unit` der Ableitung; weichen sie vom
  aktuellen `symbol` ab, gilt der Tag als nicht abgeleitet. Neuableitung löscht Zeilen aller Versionen des Tages.
- Normaler Lauf (`refill-day`/`refill-backfill`, auch per Timer) leitet jeden geschriebenen Tag mit ab; ein nur nicht
  abgeleiteter Tag (Episoden vorhanden) wird nur von `cand` nachgezogen, `refill-status` zeigt ihn (`cand=fehlt`). Ortsfilter: Level als Arrays je Tag bzw. Minute (4-h-Extrem
  in JS gerechnet, Test gegen die SQL-Fensterfunktion).

