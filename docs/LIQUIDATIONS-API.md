# Liquidations-API (Etappe B)

`GET /api/v1/liquidations?sym=<SYM>&tf=<TF>&from=<ms>&to=<ms>[&min=<USDT>]`

Liefert die von Binance gemeldeten Liquidationen (`<sym>@forceOrder`, aufgezeichnet vom Book-Recorder in
`liq_event`, KONZEPT §13) eines Zeitraums im Binärformat **OFL1** (`packages/core/src/liq/codec.ts`).
Es gibt zwei Teile:

1. **Einzelereignisse** mit einem Notional ≥ `min` (Standard 0 = alle) für die Marker im Chart.
2. **Summen je Bar** des Zeitrahmens über **alle** Ereignisse, unabhängig von `min`, für das Histogramm
   bzw. die Stats-Zeilen.

> **Unvollständig laut Börse.** Binance sendet je Symbol höchstens **eine** Liquidation je 1 000 ms,
> seit 2026-04-10 die **größte** des Intervalls. Summen und Anzahlen sind daher **Untergrenzen**, keine
> Gesamtmengen.

## Parameter und Grenzen

| Parameter | Bedeutung |
|---|---|
| `sym` | Symbol (wie `/symbols`) |
| `tf` | Zeitrahmen der Bars (`1m` … `1d`), bestimmt Spalte `bar`, die Bar-Summen und die Ausdünnung |
| `from`, `to` | `[from, to)` in ms UTC, an `tf` ausgerichtet |
| `min` | Schwelle der Einzelereignisse in ganzen USDT (0 … 10^9, Standard 0) |

Unbekannte, doppelte oder leere Parameter führen zu `400`.

| Grenze | Wert | bei Überschreitung |
|---|---|---|
| Bars je Anfrage | 5 000 (`limits.liquidations.maxBars`) | 400 |
| Zeitspanne | 400 Tage (`maxSpanDays`) | 400 |
| gelesene Ereignisse (Summen über alle) | 1 000 000 (`maxSourceRows`) | 422 `source_rows_exceeded` mit `suggestTo` (größtes ausgerichtetes `to`, das passt) |
| Einzelereignisse je Antwort | 20 000 (`maxRows`) | Ausdünnung: je (Bar, Position) die `k` größten; `total`, `omitted` und `k` im Header |

`maxRows ≥ 4 · maxBars`: Selbst voll ausgedünnt bleiben je Bar und Position mindestens die zwei
größten Ereignisse.

## Seitenbedeutung (wichtig)

Die Spalten `pos` (Ereignis) und `maxPos` (Bar) nennen die **liquidierte Position**:

| `pos` | Bedeutung | Binance `o.S` | `liq_event.side` |
|---|---|---|---|
| 1 | **Long liquidiert** (Zwangsverkauf, drückt den Preis) | SELL | 2 |
| 2 | **Short liquidiert** (Zwangskauf, hebt den Preis) | BUY | 1 |

Der Header trägt zusätzlich `pos: {"1": "long", "2": "short"}`.

## Spalten

Ereignisse (`n` Zeilen, nach `ts` aufsteigend):

| Spalte | Typ | Inhalt |
|---|---|---|
| `ts` | f64 | Zeit T (ms, Matching-Engine wie aggTrades) |
| `bar` | i32 | Beginn der Bar (s) |
| `pos` | i32 | 1 Long, 2 Short (siehe oben) |
| `px` | i32 | Orderpreis `p` (price_unit) |
| `avgPx` | f64 | Durchschnittspreis `ap` (USDT) |
| `qty` | f64 | Ordermenge `q` (Lots, qty_unit) |
| `filled` | f64 | gefüllte Menge `z` (Lots) |
| `notional` | f64 | `avgPx · filled` in USDT (float8; Schwelle und Summen nutzen denselben Ausdruck) |

Bars (`m` Zeilen, nur Bars mit mindestens einer Liquidation, Spaltennamen mit Präfix `b.`): `bar`,
`longN`/`shortN` (Σ Notional USDT), `longC`/`shortC` (Anzahl), `maxN`/`maxPos` (größtes Einzelereignis).

## Abdeckung (`coverage`)

Die Abdeckung zerlegt `[from, to)` lückenlos. Ein `ok`-Abschnitt ohne Zeile heißt „keine gemeldete
Liquidation". Ein `none`-Abschnitt heißt „unbekannt", mit einem dieser Gründe:

| Grund | Bedeutung |
|---|---|
| `not_recorded` | vor dem Beginn der Aufzeichnung (`book_status.recording_since`, auch `recordingSince` im Header) bzw. nie aufgezeichnet |
| `gap` | Lücke des Liquidations-Stroms (`book_gap`, Strom `liq`: Verbindung weg, Stopp, Absturz, Notbremse, Rückstau); eine offene Lücke reicht bis „jetzt"; eine einzeln verworfene Liquidation (Lücke `[t, t]`) zählt als `[t, t + 1 ms)` |
| `pending` | ab dem Rand = min(jetzt − 3 s, Wasserstand `book_status.liq_written`), auf 10 s abgerundet: noch nicht sicher festgeschrieben; eine offene Lücke hat Vorrang (Ausfall bleibt als Lücke sichtbar, auch wenn der Rand eingefroren ist) |

Ereignisse in `not_recorded`- und `gap`-Abschnitten werden trotzdem geliefert, falls die DB welche hat.
Ab `pending` (Rand „jetzt") liest der Server nichts: Das ist die Naht zum Live-Strom. Der Client nimmt
von dort nur Live-Ereignisse mit T ≥ Rand, so wird nichts doppelt gezählt.
Ein Decoder akzeptiert künftige Gründe bei `none` (Kleinbuchstaben, Ziffern, `_`).

## Version, `final` und Cache

- **Wasserstand** `book_status.liq_written` (Migration 0019): Der Book-Recorder setzt ihn in jeder
  erfolgreichen Schreibtransaktion auf min(Entnahme aus der Warteschlange − 2 s, Engine-Zeit E der
  zuletzt verarbeiteten Nachricht der Liquidations-Verbindung − 2 s). Ohne neue Einträge
  schreibt er ihn höchstens alle 5 s fort; bei Fehler oder Backoff bleibt er stehen. Bis zu ihm ist
  jede empfangene Liquidation festgeschrieben bzw. als Lücke vermerkt.
- **Rand** = min(jetzt − 3 s, Wasserstand). Schreibt der Book-Recorder verspätet, bleibt der Rand am
  Wasserstand; die noch nicht geschriebene Liquidation liegt dann hinter dem Rand und kommt live. Ohne
  Wasserstand (Schema vor 0019, älterer Book-Recorder) gilt nur jetzt − 3 s.
- **`final`** gilt, wenn alle drei Bedingungen erfüllt sind, unabhängig davon, ob der Bereich
  `not_recorded` oder geschlossene Lücken enthält:
  - `to + 120 s ≤ W` (W = Wasserstand, ohne ihn `last_written`);
  - `to` ≤ Rand (kein `pending`);
  - keine offene liq-Lücke beginnt vor `to`.

  Bereiche ganz vor dem Aufzeichnungsbeginn sind damit final, sobald ein Wasserstand existiert.
  `recording_since` wird nur einmal gesetzt (`coalesce` beim Upsert) und ändert sich nie.

  Eine spätere Lücke beginnt nie vor W: Ein Absturz öffnet sie ab dem Wasserstand. Stopp und Trennung
  öffnen sie ab „jetzt" bzw. der letzten Nachricht (höchstens 15 s zurück, innerhalb der 120 s). Rückstau
  und Datenfehler betreffen nur nicht geschriebene Einträge hinter W. Ein finaler Bereich ändert sich
  deshalb nicht mehr.
- **Finale Antworten** bekommen `Cache-Control: public, max-age=604800` mit ETag/304 und bleiben im
  Server-Cache.
- **Nicht finale Antworten** bekommen `no-cache`. Ihre `dataVersion` enthält den 10-s-Rand „jetzt", sodass
  Antworten im selben 10-s-Fenster geteilt werden. Im Server-Cache liegen sie höchstens `nonFinalTtlMs`.
- Neue Liquidationen kommen ohne Neuladen über den Live-Strom (`/api/v1/live?…&ch=bars,liq`, siehe
  KONZEPT §13.11). Der Client führt beides über den Schlüssel (T, Position, Preis, Menge, gefüllt)
  zusammen.

## `/symbols`

Je Symbol `liquidations: {available, recordingSince}`, dazu `limits.liquidations`. Ist der Live-Verteiler
eingerichtet, kommt `live: {channels: ["bars","liq","depth"]}` hinzu. Das ist das Fähigkeitsflag für den
Parameter `ch` von `/api/v1/live`.

## Entscheidung: Verdichtung auf dem Server

**Gewählt:** Eine Antwort enthält die Bar-Summen und die Einzelereignisse ab der Schwelle (ausgedünnt).
Ein eigener Aggregat-Endpunkt wurde nicht gebaut.

- Das Histogramm braucht Vollsummen, die Marker nur große Ereignisse.
- Beides entsteht aus einem Zeitraum, mit einer Abdeckung und einer Version.
- Der Client lädt dieselben 1 000-Bar-Abschnitte wie bei `/bars` und `/bigtrades`, für jeden Zeitrahmen
  gleich.

**Gemessen** mit `apps/api/bench/liquidations.ts` auf der Wegwerf-DB (Mac, Columnstore, warm, ohne
Server-Cache). Testdaten: 90 Tage synthetisch mit **1 500 Liquidationen/h**, also 3,24 Mio. Zeilen bzw.
40 MB. Diese Rate ist eine Obergrenze; der Probelauf maß im ruhigen Markt ≈ 90–120/h je Symbol.

| Anfrage | gelesen | Einzelereignisse (min 10 000 USDT) | Zeit | Größe roh / gzip |
|---|---|---|---|---|
| 1m × 1 000 | 25 000 | 3 501 | 67 ms | 218 / 80 kB |
| 5m × 1 000 | 125 000 | 17 401 | 250 ms | 924 / 300 kB |
| 15m × 1 000 | 375 000 | 20 000 (k = 10) | 540–600 ms | 1 056 / 356 kB |
| 1h × 1 000 | 1,5 Mio. | 20 000 (k = 10) | 1,2–1,6 s | 1 056 / 371 kB |
| 1h × 1 000, min 0 | 1,5 Mio. | 20 000 (k = 10) | 2,4–3,0 s | 1 056 / 371 kB |
| 1d × 60 | 2,16 Mio. | – | 422 mit `suggestTo` | – |

Die Zeit wächst mit ≈ 1 µs je gelesene Zeile; das Entpacken des Columnstores dominiert. Float- statt
numeric-Arithmetik änderte nichts Messbares. Daraus folgt die Grenze `maxSourceRows` = 1 Mio. (≈ 1 s).

Bei realen ≈ 120/h deckt sie rund ein Jahr Stundenbars; eine 1h × 1 000-Anfrage liest dann ≈ 120 000
Zeilen (≈ 0,1 s). Bei extremer Aktivität teilt der Client an `suggestTo`.

## Fehler

| Status | Fall |
|---|---|
| `400` | Parameter |
| `404` | Symbol unbekannt |
| `422` | `source_rows_exceeded` |
| `503` | Katalog lädt, Datenbank fehlt bzw. überlastet |
