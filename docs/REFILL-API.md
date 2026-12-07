# Refill-API (Etappe R3, vorläufig)

`GET /api/v1/refills?sym=<SYM>&tf=<TF>&from=<ms>&to=<ms>&min=<USDT>[&npct=<%>][&xbp=<Bp>][&pre=0|1][&v0min=<USDT>][&loc=all|levels]`

Liefert **vorläufige Refill-Kandidaten** eines Zeitraums im Binärformat **RFL1**
(`packages/core/src/refill/chart.ts`): Stufen, an denen gehandelt wurde, der Preis hielt und das sichtbare Buch
nachlud. Die Kandidaten entstehen **zur Abfragezeit** aus den gespeicherten Rohgrößen von `refill_episode`
(KONZEPT-REFILL §2, Nachrechnung R1). Gespeichert wird davon nichts.

> **Schätzung, vorläufig.** Alle Buchwerte stammen aus dem 100-ms-Depth-Strom (L2, sichtbares Buch); der
> Nachschub N ist eine Untergrenze. Die Schwellen sind **nicht kalibriert** (Kalibrierung: R2). Es gibt nur
> **abgeschlossene Tage** (die Nachrechnung läuft je UTC-Tag). Jede Antwort trägt `rule` und
> `provisional: true`. Begriff: „Refill"/„nachgeladen", nie „Iceberg".

## Vorläufige Regel (`rule = r3-provisional-1`)

Eine gespeicherte Episode (Regelversion `rv = 1`) ist ein Kandidat, wenn **alle** Bedingungen gelten (ganzzahlig
in SQL, Referenz `isRefillCandidate`; ein DB-Test vergleicht beide auf zufälligen Episoden):

| Bedingung | Ausdruck | Parameter |
|---|---|---|
| gültig | keines der Kennzeichen GAP_BOOK, GAP_TRADES, GAP_DETECTOR, COVERAGE_OUT, NO_BOOK, TAIL_OPEN | – |
| keine Stichprobe | nicht SAMPLED_BELOW_F (die Stichprobe 1/32 unter F ist **nie** ein Ereignis) | – |
| Werte bekannt | V0, V1(1 s), x10 nicht NULL | – |
| Größe | G · P ≥ `min` USDT (gehandelt von der angreifenden Seite an der Stufe) | `min`, je Symbol im Browser gemerkt |
| Preis hält (1) | V1(1 s) > 0: die Stufe ist 1 s nach dem Ende noch sichtbar | – |
| Preis hält (2) | x10 · Tick < `xbp`/10 000 · P: im Fenster [t0, t_last + 10 s] (Episode selbst eingeschlossen) höchstens `xbp` Bp jenseits von P gehandelt | `xbp`, Standard 2 |
| Nachschub | N = G − (V0 − V1(1 s)) > 0 und N ≥ `npct` % · G | `npct`, Standard 50 |
| vorher sichtbar | V0 > 0 (abschaltbar mit `pre=0`) | `pre`, Standard 1 |
| sichtbar vorher ≥ | V0 · P ≥ `v0min` USDT – trennt „Wand wird nachgeladen" von „Wand entsteht erst nach dem ersten Treffer" | `v0min`, Standard 0 (keine Bedingung) |
| Ort (optional) | `loc=levels`: P innerhalb ± 5 Bp von Vortageshoch/-tief oder VAH/VAL des Vortags (UTC) oder am 4-h-Extrem (Ask-Stufe ≥ Hoch, Bid-Stufe ≤ Tief der 1-min-Bars in [Minute − 4 h, Minute), ± 5 Bp) | `loc`, Standard `all` |

Begründung der Größen in KONZEPT-REFILL §10.

## Parameter und Grenzen

| Parameter | Bedeutung |
|---|---|
| `sym` | Symbol (wie `/symbols`); ohne lesbare Refill-Tabellen oder mit unpassenden Einheiten: 400 |
| `tf` | Zeitrahmen (`1m` … `1d`): Spalte `bar`, Bar-Summen und Ausdünnung |
| `from`, `to` | `[from, to)` in ms UTC, an `tf` ausgerichtet; Episoden nach `t0` |
| `min` | Mindestgröße G · P in ganzen USDT, 10 000 … 10^8 (Pflicht). Wirksam ist max(`min`, F der gespeicherten Tage) – darunter ist nichts gespeichert (`minUsdt`, `storedMinUsdt` im Header) |
| `npct` | Mindest-Nachschub in % von G, 0 … 500 (0 = nur N > 0) |
| `xbp` | Durchbruchsgrenze in Basispunkten, 1 … 50 |
| `pre` | 1 = V0 > 0 verlangen (Standard), 0 = auch Stufen ohne sichtbares Volumen vorher |
| `v0min` | sichtbar vorher mindestens V0 · P in ganzen USDT, 0 … 10^8 (Standard 0) |
| `loc` | `all` (Standard) oder `levels` (Ortsfilter, s. o.) |

Unbekannte, doppelte oder leere Parameter: 400.

| Grenze | Wert | bei Überschreitung |
|---|---|---|
| Bars je Anfrage | 2 500 (`limits.refills.maxBars`) | 400 |
| Zeitspanne | 1 100 Tage (`maxSpanDays`; ein Abschnitt des Browsers im Zeitrahmen 1d umfasst 1 000 Tage) | 400 |
| gelesene Kandidatenzeilen (laut `refill_cand_hour`, nur Größenklassen ≥ Klasse(`min`)) | 200 000 (`maxSourceRows`) | 422 `source_rows_exceeded` mit `suggestTo` (größtes an `tf` ausgerichtetes `to`, das passt) |
| Ortsfilter: Tage vom ersten bis zum letzten gespeicherten Tag im Bereich | 14 (`locMaxDays`) | 422 `loc_span_exceeded` mit `days`, `limit`, `suggestTo` |
| Kandidaten je Antwort | 10 000 (`maxRows`) | Ausdünnung: je (Bar, Seite) die `k` größten nach G · P; `total`, `omitted`, `k` im Header |

`maxRows ≥ 4 · maxBars`: selbst voll ausgedünnt bleiben je Bar und Seite mindestens die zwei größten Kandidaten.

**Kostenobergrenze** (öffentlicher Endpunkt): die Abfrage liest nur die Tagestabelle `refill_cand` (seit R3b, s. u.)
und dort höchstens `maxSourceRows` Zeilen (vorab exakt gezählt); der Ortsfilter liest 1-min-Bars und Tagesprofile **nur der gespeicherten Tage** (höchstens 14 Tage +
4 h bzw. 15 Tagesprofile), unabhängig von Zeitrahmen und Abschnittslänge. Teuerster erlaubter Fall gemessen:
s. Messung. Der Browser teilt bei 422 **am sichtbaren Bereich**: zuerst an dessen Grenzen (das Sichtbare wird ein
eigenes Stück), ein Stück ganz im Sichtbaren am `suggestTo`; Stücke außerhalb des Bildes werden nicht geteilt,
sondern zurückgestellt (Band „nicht geladen – wird beim Hineinscrollen geladen") und beim Hineinscrollen erneut
angefragt und geteilt. Höchstens 16 Stücke je Abschnitt, 2 Anfragen gleichzeitig; was trotzdem nicht passt
(z. B. eine sichtbare Spanne über mehr als 16 · 200 000 Kandidatenzeilen) bleibt als Band „nicht geladen – keine
Aussage". Von einem geteilten Stück werden nur die Teile angefragt, die im Sichtbaren oder höchstens eine
Bildbreite daneben liegen; die übrigen bleiben zurückgestellt. Weitere Teilungen fassen nicht mehr sichtbare
Nachbarstücke zusammen (M6), die Grenze 16 zählt nur noch nicht geladene Stücke.
Die Zeilenzahl wird vor der Abfrage exakt aus `refill_cand_hour` bestimmt (je Stunde und Größenklasse).

**Bremse bei langsamem Server (R3b):** Antwortet die API mit 503 oder läuft eine Anfrage in den Zeitablauf, setzt
die Refill-Ebene eine gemeinsame Pause für alle Abschnitte **und beide Panels** (Split View; je API-Basis im
Browser-Tab): 2, 4, 8 … höchstens 60 s, mindestens `Retry-After`. In der Pause werden keine neuen Anfragen gestellt,
auch nicht durch Scrollen oder Zoomen; danach geht es mit dem Sichtbaren weiter. Eine erfolgreiche Antwort hebt die
Pause nicht auf (sie kann aus dem Browser-Cache stammen) und setzt die Steigerung erst zurück, wenn seit dem letzten
Fehler mindestens 10 s bzw. die letzte Wartezeit vergangen sind. Mehrere Browser-Tabs bremsen getrennt. Die bisherige Wiederholung je Schlüssel (2 s, 4 s, Parken 30 s) bleibt. Vorher
wiederholten mehrere Abschnitte/Panels unabhängig voneinander, daher die vielen 503 im Sekundentakt.

## Tagestabelle der Kandidaten (R3b, Migration 0024)

`refill_cand` enthält je gespeichertem Tag genau die Episoden, die **irgendeine** erlaubte Reglereinstellung zeigen
kann (gültig, keine Stichprobe, keine Ausschluss-Kennzeichen, V1 > 0, N > 0, X < 50 Bp; gespeichert ist ohnehin nur G · P ≥ F),
mit nur den nötigen Spalten und der Größenklasse `ub = ⌊log2(G·P / 10 000)⌋` (0 … 15). Die API liest nur Klassen
`ub ≥ Klasse(min)`; die Feinfilter sind dieselben wie zuvor. Gleich zur alten Abfrage über `refill_episode`
**durch Konstruktion** (Ableitung = Obermenge aller erlaubten Reglerstellungen, gleiche strikte Arithmetik, Klasse
mit demselben monotonen Ausdruck); der Test „Tagestabelle der Kandidaten" in `apps/api/test/refills.int.test.ts`
prüft das an Stichproben (Reglerfälle, Ausdünnung, Ortsfilter über mehrere Tage, x10 an der Grenze 50 Bp). Daneben
`refill_cand_hour` (Anzahl je Stunde und Klasse, für die Vorab-Zählung) und `refill_cand_day` (Ableitungsversion
`dv`, Anzahl, `src_finished` = `finished_at` des Laufs, Einheiten `tick_ref`/`units` des Symbols). Ein Tag gilt nur
als gespeichert, wenn er für genau diesen Lauf und mit den aktuellen Einheiten abgeleitet ist; sonst
`not_computed`. Die Abfrage liest nur Kandidaten dieser gespeicherten Tage – Altzeilen eines nicht (mehr) passend
abgeleiteten Nachbartags erscheinen weder als Marker noch in Bar-Summen oder `total`.

Geschrieben vom Batch in derselben Transaktion wie der Tag (`refill-day`/`refill-backfill`, auch der tägliche
Lauf; Wiederholung ersetzt, Zeilen älterer Ableitungsversionen des Tages werden mit entfernt). Ein Tag, dessen
Episoden schon da, aber nicht (passend) abgeleitet sind, wird vom normalen Lauf **nicht** nachgezogen (`refill-backfill`
überspringt ok-Tage) – dafür `refill-batch cand [--from] [--to] [--symbol] [--all] [--force]` bzw.
`deploy/book.sh refill-cand`; `refill-status` zeigt solche Tage als `cand=fehlt`. `cand` hält wie der Tageslauf im
Ruhefenster und bei gehaltener Importer-Sperre mit Exit 3 an. Columnstore nach 4 Tagen
(`segmentby sym_id, dv, ub`). Größe: ≈ 90–170 Tsd. Zeilen je BTC-Tag (statt 0,9 Mio. Episoden + Stichprobe).

## Seitenbedeutung

Spalte `side` (Header `side: {"1": "bid", "2": "ask"}`):

| `side` | Stufe | angegriffen von | nachgeladen von | Darstellung |
|---|---|---|---|---|
| 1 | Bid-Stufe | Verkäufern (aggTrade `m = true`) | Käufern („Käufer laden nach") | Raute blau |
| 2 | Ask-Stufe | Käufern (`m = false`) | Verkäufern („Verkäufer laden nach") | Raute orange |

## Spalten

Ereignisse (`n` Zeilen, `ts` aufsteigend):

| Spalte | Typ | Bedeutung |
|---|---|---|
| `ts` | f64 | t0 (ms) |
| `dur` | i32 | t_last − t0 (ms) |
| `bar` | i32 | Beginn der Bar (s) |
| `side` | i32 | 1 Bid-Stufe, 2 Ask-Stufe |
| `px` | i32 | Preis der Stufe (price_unit) |
| `g`, `v0`, `v1`, `nq` | f64 | gehandelt G, sichtbar vorher V0, sichtbar 1 s danach V1, Nachschub N (Lots) |
| `usdt` | f64 | G · P in USDT |
| `x10` | i32 | Ticks jenseits von P in 10 s (Preis hält) |
| `nTrades` | i32 | aggTrades der Episode |
| `flags` | i32 | Kennzeichen der Episode (nur nicht ausschließende: V0_NULL, SPLIT, Teil-Kennzeichen …) |

Bars (`m` Zeilen, `bar` aufsteigend; je Bar mit mindestens einem Kandidaten, **über alle** Kandidaten unabhängig
von der Ausdünnung): `b.bar` (s), `b.bidC`/`b.askC` (Anzahl), `b.bidG`/`b.askG` (Σ G · P, USDT), `b.bidN`/`b.askN`
(Σ N · P, USDT).

Header zusätzlich: `rule`, `provisional` (diese Fassung schreibt `true`; der Decoder nimmt auch `false` für eine
künftige kalibrierte Regel an), `minUsdt` (wirksam), `nPct`, `xBp`, `pre`, `v0MinUsdt`, `loc`, `locMissingDays`
(Ortsfilter: gespeicherte Tage ohne Vortageslevel – dort wirkt nur das 4-h-Extrem), `storedMinUsdt`,
`maxRows`, `total`, `omitted`, `k`, `scanned` (gelesene Zeilen), `coverage`, `dataVersion`, `final`.

## Abdeckung (`coverage`)

Lückenlose Zerlegung von `[from, to)` aus `refill_status` und `refill_gap` (Regelversion 1). Die Version enthält
je berührtem Tag auch, ob er noch läuft: nach Mitternacht wird aus `pending` eine neue Version (kein 304 auf die
alte Beschriftung).

| `reason` | Bedeutung |
|---|---|
| `null` (`status ok`) | Tag gespeichert (`ok` oder `tail_pending`) |
| `pending` | UTC-Tag noch nicht abgeschlossen (heute) |
| `not_computed` | Tag abgeschlossen, aber nicht gespeichert (vor dem Beginn der Buchaufzeichnung 2026-11-30, noch nicht gerechnet, oder `state none`) |
| `gap` | Lücke der Erkennung (`refill_gap`: `book_invalid`, `trades_gap`, `tail_open`, …); Episoden dort tragen ohnehin ein Ausschluss-Kennzeichen |

Der Browser zeichnet `none`-Abschnitte als blau getönte Bänder („Refill: nicht berechnet / Lücke der Erkennung /
Tag noch nicht abgeschlossen").

## Version, `final` und Cache

`dataVersion` = Hash über Parameter, Regel, Grenzen und den Fingerabdruck jedes berührten Tages (Zustand, Ende des
Laufs, Zähler, Wasserstand) sowie der Lücken im Bereich. **`final`** genau dann, wenn alle berührten Tage `ok` und
abgeschlossen sind; dann `Cache-Control: public, max-age=604800` (sonst `no-cache`), 304 per ETag. Ein `ok`-Tag
ändert sich nur durch eine ausdrückliche Wiederholung (`refill-backfill --redo`); er bekommt damit eine neue
Version (Browser-Cache spätestens nach einer Woche revalidiert).

## `/symbols`

Je Symbol `refills: {available, days, from, to}` (gespeicherte Tage `ok`/`tail_pending`; `from`/`to` in ms) bzw.
`null` (Tabellen nicht lesbar, Einheiten unpassend); `limits.refills` mit Grenzen, Wertebereichen, `rule`,
`provisional`. **Ältere Server** kennen das Feld nicht: der Browser fragt `/refills` nur an, wenn
`refills.available === true`, und zeigt sonst „Der Server kündigt die Refill-Ebene nicht an".

## Messung R3b (Mac, Tagestabelle, ohne Parallelarbeiter, warm; 34 synthetische BTC-Tage = Kopien des 03.12.)

Kalter Cache des Betriebssystems ließ sich lokal nicht herstellen; „kalt" heißt hier nur: erste Anfrage ohne
API-Cache. Werte sind DB-Zeit (`dbMs`), Zeilen = gelesene Kandidatenzeilen.

| Fall | gelesen | DB Zeilenspeicher / Columnstore |
|---|---|---|
| 1h über 1 Tag, Standard (alte Grenze, zum Vergleich) | 1,17 Mio. gezählt / 134 Tsd. Kandidaten | 421 / 261 ms |
| 1m, 1 000 Bars, Standard | – | 15 ms |
| 5m, 1 000 Bars, Standard | – | 36 ms |
| 15m, 1 000 Bars, Standard | 341 Tsd. | 96–97 ms |
| 1m, kleinste Schwellen | 145 Tsd. Kandidaten | 175–179 ms |
| 1m, Ortsfilter | – | 17 ms |
| 1h-Stück 5 Tage (nach Teilung) | 138 Tsd. | 42,5 ms |
| 4h-Stück 9 Tage | – | 72 ms |
| 1d-Stück 12 Tage, `min` 250 000 | – | 31 ms |

Grob ≈ 0,28 µs je gelesener Zeile bei Standardschwellen, ≈ 1,1 µs bei den kleinsten Schwellen (dort ist fast jede
Zeile ein Kandidat; Rang, Sortierung, Summen ≈ 1,2 µs je Kandidat). Der VPS war bei der alten Abfrage ≈ 4–5 ×
langsamer als der Mac. **Hochrechnung, nicht gemessen** (Faktor 5, warm) für ein volles Stück von 200 000 Zeilen:
Standard ≈ 0,3 s, kleinste Schwellen ≈ 1,1 s; 1m/5m Standard lesen meist nur einige 10 Tsd. Zeilen (erwartet
< 300 ms). Kalt nicht gemessen. Die Grenze wurde deshalb von 400 000 auf 200 000 gesenkt (Messwerte oben mit 400 000).
1h/4h/1d über ganze extreme Abschnitte → 422 und Teilung (das Sichtbare zuerst). Auf dem VPS nachmessen
(`dbMs` im Anfrage-Log der API).

## Messung R3 (Mac, Wegwerf-DB mit echten Daten BTC/ETH 2026-12-03 und -06, warm, erste Anfrage = ohne API-Cache; alte Abfrage über `refill_episode`)

| Fall | gelesene Zeilen | Kandidaten (Antwort) | DB Columnstore / Zeilenspeicher | Antwort roh / gzip |
|---|---|---|---|---|
| BTC 1m, 1 000 Bars am 03.12., Standard | 0,87 Mio. | 2 975 | 58 / 90 ms | 266 / 108 KB |
| BTC 5m, 1 000 Bars, Standard | 0,93 Mio. | 3 945 | 56 / 61 ms | 314 / 119 KB |
| BTC 1h, 1 000 Bars (beide Tage), Standard | 1,39 Mio. | 4 623 | 80 / 89 ms | 355 / 128 KB |
| BTC 1h, kleinste Schwellen (10 000, N > 0, 50 Bp, ohne V0) | 1,39 Mio. | 9 984 von 256 811 (k = 104) | 413 / 307 ms | 763 / 267 KB |
| BTC 1d, 1 000 Bars | 1,39 Mio. | 4 623 | 81 / 78 ms | 353 / 126 KB |
| ETH 5m, 1 000 Bars, Standard | 0,45 Mio. | 1 788 | 32 / 58 ms | 149 / 68 KB |
| BTC 1m, Ortsfilter `levels` | 0,87 Mio. | 35 | 57 / 170 ms | 5 / 2 KB |
| BTC 1m, kleinste Schwellen | 0,87 Mio. | 9 842 von 144 998 (k = 5) | 243 / 195 ms | 794 / 293 KB |

**Nachtrag nach dem Review (ohne Parallelarbeiter, `max_parallel_workers_per_gather = 0`, wie auf einem
ausgelasteten VPS):** kleinste Schwellen über beide Tage (1,39 Mio. Zeilen) 525–545 ms Zeilenspeicher / 356–378 ms
Columnstore → ≈ 0,26–0,39 µs je Zeile, 2,5 Mio. ≈ 0,65–1,0 s. **Ortsfilter, teuerster erlaubter Fall** (Zeitrahmen 1d,
Abschnitt 1 000 Tage, 14 gespeicherte Tage 23.11.–06.12. mit vollständigen 1-min-Bars, kleinste Schwellen,
256 811 Kandidaten vor dem Ort): 611 ms Zeilenspeicher / 427–433 ms Columnstore (EXPLAIN ANALYZE im Bericht; davon
≈ 180 ms Fensterfunktion 4-h-Extrem über 20 400 Minuten). Die erste Fassung (Level per Unterabfrage je Zeile, Bars
über den ganzen Abschnitt) brauchte im selben Fall 2,65 s. Über die API (Columnstore): 1d 522 ms, 4h 477 ms.

Standard = `min` 100 000, `npct` 50, `xbp` 2, `pre` 1, `v0min` 0. Der Plan liest je Chunk über den Primärschlüssel bzw. im
Columnstore über `segmentby (sym_id, side)` mit vektorisiertem Filter (EXPLAIN: Columnar Scan, ≈ 15 Mio. Zeilen/s);
kein zusätzlicher Index nötig. Die Antwort ist auf 10 000 Kandidaten (≈ 0,8 MB roh, ≈ 0,3 MB gzip) begrenzt.
Auf dem VPS (2 vCPU, ohne Parallelarbeiter) grob das Doppelte zu erwarten – einmal nachmessen.

## Fehler

`400` (Parameter, Grenzen, Symbol ohne Refill), `404` (unbekanntes Symbol), `422` (`source_rows_exceeded` mit
`rows`, `limit`, `suggestTo`), `503` (Katalog nicht aktuell / überlastet, `Retry-After`). Fehler nie gecacht
(`no-store`).
