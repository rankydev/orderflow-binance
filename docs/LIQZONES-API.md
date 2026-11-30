# Liquidationszonen-Eingaben (Etappe B2b)

`GET /api/v1/liqzones/input?sym=<SYM>&from=<ms>&to=<ms>`

Liefert die **Eingaben** für die geschätzten Liquidationszonen (Modell LZ1, KONZEPT §13.13) im Binärformat
**OFZ1** (`packages/core/src/liqzone/codec.ts`): Minutenkerzen (Low, High, Taker-Kauf/-Verkauf) und Open
Interest. Der Server rechnet **keine** Zonen. Das macht der Client mit dem gemeinsamen Kern
`packages/core/src/liqzone/engine.ts` (ohne Node-APIs, für einen Web Worker).

> **Schätzung, keine Börsendaten.** Binance veröffentlicht weder Positionen noch Hebel. Die Zonen sind
> ein Modell aus OI-Zuwachs, Kursverlauf und angenommenen Hebelstufen. Grenzen und Annahmen stehen in
> KONZEPT §13.13.

## Parameter und Grenzen

| Parameter | Bedeutung |
|---|---|
| `sym` | Symbol (wie `/symbols`) |
| `from`, `to` | `[from, to)` in ms UTC, an **UTC-Tagen** ausgerichtet |

| Grenze | Wert | bei Überschreitung |
|---|---|---|
| Zeitspanne | 31 Tage (`limits.liqzones.maxSpanDays`) | 400 |
| Blockgröße des Clients | 7 Tage (`limits.liqzones.blockDays`, Empfehlung) | – |

Unbekannte, doppelte oder leere Parameter, nicht ausgerichtete Zeiten und `to ≤ from` führen zu `400`.

## Header

`kind: "liqzone-input"`, `sym`, `from`, `to`, `priceDecimals`, `qtyDecimals`, `tickRefUnits`, `gridUnits`
(Zeilenhöhe des Modellrasters in price_unit = 100 Referenz-Ticks: BTCUSDT 10 USDT, ETHUSDT 1 USDT),
`oiSince` (erster OI-Punkt des Symbols, ms), `coverage`, `dataVersion`, `final`, `modelHint: "LZ1"`, `n`, `m`,
`columns`.

## Spalten

Minuten (`n = (to − from)/60 000` Zeilen, **dicht**: Zeile `i` ist die Minute `from + i · 60 000`):

| Spalte | Typ | Inhalt |
|---|---|---|
| `lo`, `hi` | i32 | Low und High der Minute (price_unit, aus `bar_1m`) |
| `buyQ`, `sellQ` | f64 | Taker-Kauf und Taker-Verkauf (Lots, qty_unit, ganzzahlig) |

Eine Minute ohne Kerze (kein Handel, fehlend oder nicht verfügbar) hat `buyQ = sellQ = 0` und
`lo = hi = 0`. Im Modell räumt sie nicht ab und bekommt keinen Zugang.

OI (`m` Zeilen, aufsteigend):

| Spalte | Typ | Inhalt |
|---|---|---|
| `oiTs` | f64 | Zeitpunkt (ms, 5-Minuten-Raster, `from ≤ oiTs ≤ to`, also **beide Ränder**) |
| `oi` | f64 | Open Interest in Lots, **Stand zum Zeitpunkt `oiTs`** (`oi_5m`, KONZEPT §13.12) |

Aufeinanderfolgende Blöcke teilen sich den Punkt am Rand. Der Kern übergeht einen bekannten Punkt mit
gleichem Wert.

## Abdeckung (`coverage`)

Lückenlose Zerlegung von `[from, to)` auf Minutengrenzen. Gilt mehr als ein Grund, zählt der stärkste (in der
Reihenfolge der Tabelle):

| Grund | Status | Bedeutung |
|---|---|---|
| `not_available` | none | vor `symbol.data_from` bzw. vor dem ersten OI-Punkt |
| `pending` | none | ab `committedTo` (Minuten noch nicht geschrieben) bzw. ab dem jüngsten OI-Punkt (das Fenster dahinter ist noch nicht bestimmbar) |
| `bars_missing` | none | Tag ohne Daten, Live-Tag vor dem Aufzeichnungsbeginn, Lückenminute (`data_minute_issue` gap/missing); die Kerzen dort sind **genullt** |
| `oi_gap` | partial | OI fehlt länger als 30 min (Abstand der bekannten Punkte > 30 min): keine Zugänge, der Netto-Rückgang wird angewandt |
| `oi_interp` | partial | OI fehlt höchstens 30 min (5 min < Abstand ≤ 30 min): ΔOI wird über das ganze Fenster verteilt |
| `bars_provisional` | partial | Tag nicht unveränderlich (Live-Tag, offene Randminute, veraltet) |

Die OI-Fenster bestimmt dieselbe Regel wie im Kern (`oiWindowKind`). Dafür liest der Server zusätzlich den
Punkt vor `from` und nach `to`. Die Abschnitte sind deshalb an Blockgrenzen dieselben, die der Kern über
die zusammengesetzten Blöcke findet. Ein Decoder akzeptiert künftige Gründe (Kleinbuchstaben, Ziffern, `_`).

## `final`, Version und Cache

`final` gilt, wenn alle drei Bedingungen erfüllt sind:

1. Jeder Tag in `[from, to)` hat einen unveränderlichen Tagesstand (`data_day.immutable`, wie `/bars`).
2. Jeder OI-Slot in `[from, to]` ist vorhanden oder **als fehlend bestätigt**. Bestätigt heißt: `oi_day`
   des Slot-Tages hat den Status `ok` (das Archiv hat den Slot nicht) oder `missing` (Archiv 404). Das gilt
   auch für den Slot `to` (00:00 des Folgetages).
3. Es gibt keinen `pending`-Abschnitt. Damit ist auch das letzte Fenster bis zum Punkt nach `to` bestimmt.

Warum sich eine finale Antwort nicht mehr ändert:

- Unveränderliche Tage ändern sich nur durch einen Neuimport. Der erhöht `data_day.version` und damit
  die Version.
- Vorhandene OI-Zeilen ändern sich nicht: Der oi-recorder fügt hinter dem jüngsten Punkt an. Löcher
  füllt er höchstens ≈ 6 h nach ihrer Entdeckung nach (KONZEPT §13.12); solche Slots sind bis zur
  Bestätigung durch das Archiv nie final.
- Ein Archivimport von Hand ersetzt REST-Zeilen nur bei abweichenden Werten (gemessen nie, KONZEPT §13.12).
  Er schreibt `oi_day` neu, und dessen Fingerabdruck geht in die Version ein.
- **Restrisiko:** Ein solcher Ersatz ändert den Inhalt unter einer finalen Antwort, die ein Browser bis zu
  einer Woche hält. Danach wird per ETag revalidiert.

Was die `dataVersion` hasht: Parameter, Tagesstände der Kerzen (Version, unveränderlich, Lückenminuten),
OI-Tagesstände `d0 − 1 … d1 + 1` (Punkte je Tag, Punkt um 00:00, Manifest-Status/SHA256/Importzeit).
Nicht finale Antworten hashen zusätzlich die Minute „jetzt" und den jüngsten OI-Punkt. Neue Minuten und
neue Punkte geben so innerhalb einer Minute eine neue Version.

Die Version vorab (für `304` ohne Datenbankabfrage) kommt aus dem Katalog: Der hält je Symbol den ersten und
jüngsten Punkt, `oi_day` und die Punkte je Tag (fortgeschrieben ab 2 Tagen vor dem bisher jüngsten Punkt bzw.
eines geänderten Manifests).

| Fall | `Cache-Control` | Server-Cache |
|---|---|---|
| final | `public, max-age=604800` + ETag/304 | bis zur LRU-Verdrängung |
| nicht final | `no-cache` + ETag/304 | höchstens `nonFinalTtlMs` |

## Laden im Client

- **Blöcke:** 7 Tage, an UTC-Tagen ausgerichtet. Ältere Blöcke sind nach dem Import final und dauerhaft
  gecacht. Nur der jüngste Block ist offen.
- **Rückblick:** Für den Zustand zum Zeitpunkt t braucht der Kern mindestens `W + 1` Tage davor (siehe
  KONZEPT §13.13, Unabhängigkeit vom Rechenbeginn). Bei W = 30 sind das 5 Blöcke vor dem sichtbaren
  Bereich.
- **Live:** Neue Minuten hängt der Client aus dem bestehenden Live-Strom an (`LzEngine.pushMinutes`). Neue
  OI-Punkte kommen höchstens alle 5 min (Verzug ≈ 1–3 min, §13.12) durch erneutes Laden des offenen Blocks.
  Der Kern rechnet ein Fenster erst, wenn sein Endpunkt da ist (`processedTo`).

## `/symbols`

- Je Symbol `liqZones: {available, oiSince, gridUnits}`. `available` heißt: Es gibt OI-Punkte.
- Dazu `limits.liqzones: {maxSpanDays, blockDays, gridTicks, model}`.
- Alte Clients ignorieren beides.

## Fehler

| Status | Fall |
|---|---|
| `400` | Parameter |
| `404` | Symbol unbekannt |
| `422` | `liqzones_unavailable`: keine OI-Daten für das Symbol (bzw. Schema ohne `oi_5m`) |
| `503` | Katalog lädt, Datenbank fehlt bzw. überlastet |

## Gemessen

Siehe KONZEPT §13.13 (Wegwerf-DB mit echten Daten, `apps/api/bench/liqzones.ts`).
