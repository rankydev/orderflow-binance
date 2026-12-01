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
| `bars_missing` | none | Tag ohne Daten, Live-Tag vor dem Aufzeichnungsbeginn, Lückenminute (`data_minute_issue` gap/missing); die Kerzen dort sind **genullt** – auch wenn die Minute wegen eines stärkeren Grundes (z. B. `pending`) anders ausgewiesen ist |
| `oi_gap` | partial | OI fehlt länger als 30 min (Abstand der bekannten Punkte > 30 min): keine Zugänge, der Netto-Rückgang wird angewandt |
| `oi_interp` | partial | OI fehlt höchstens 30 min (5 min < Abstand ≤ 30 min): ΔOI wird über das ganze Fenster verteilt |
| `bars_provisional` | partial | Tag nicht unveränderlich (Live-Tag, offene Randminute, veraltet) |

Die OI-Fenster bestimmt dieselbe Regel wie im Kern (`oiWindowKind`). Dafür liest der Server zusätzlich den
Punkt vor `from` und nach `to`. Die Abschnitte sind deshalb an Blockgrenzen dieselben, die der Kern über
die zusammengesetzten Blöcke findet. Ein Decoder akzeptiert künftige Gründe (Kleinbuchstaben, Ziffern, `_`).

## `final`, Version und Cache

`final` gilt, wenn alle drei Bedingungen erfüllt sind:

1. Jeder Tag in `[from, to)` hat einen unveränderlichen Tagesstand (`data_day.immutable`, wie `/bars`).
2. Jeder OI-Slot in `[from, to]` ist vorhanden oder **als fehlend bestätigt**. Bestätigt heißt beides:
   - `oi_day` des Slot-Tages hat den Status `ok` (das Archiv hat den Slot nicht) oder `missing` (Archiv
     404);
   - der Slot ist älter als der REST-Horizont von 30 Tagen (`slot < jetzt − 30 d`). Davor kann der
     oi-recorder ihn noch nachfüllen.

   Ein fehlender **00:00-Slot** eines Tages D (auch `from` und `to`) kann aus der Archivdatei von D − 1
   kommen (Zeitbezug `shifted`, KONZEPT §13.12). Er ist nur bestätigt, wenn D **und** D − 1 bestätigt sind.
3. Es gibt keinen `pending`-Abschnitt. Damit ist auch das letzte Fenster bis zum Punkt nach `to` bestimmt.

Warum sich eine finale Antwort nicht mehr ändert:

- Unveränderliche Tage ändern sich nur durch einen Neuimport. Der erhöht `data_day.version` und damit
  die Version.
- Vorhandene OI-Zeilen ändern sich nicht: Der oi-recorder fügt hinter dem jüngsten Punkt an. Löcher
  füllt er nach (KONZEPT §13.12), höchstens innerhalb des REST-Horizonts. Ein fehlender Slot ist deshalb
  erst jenseits des Horizonts final.
- Ein Archivimport von Hand ersetzt REST-Zeilen nur bei abweichenden Werten (gemessen nie, KONZEPT §13.12).
  Er schreibt `oi_day` neu, und dessen Fingerabdruck geht in die Version ein.
- **Restrisiko:** Ein solcher Ersatz ändert den Inhalt unter einer finalen Antwort, die ein Browser bis zu
  einer Woche hält. Danach wird per ETag revalidiert.

Die `dataVersion` hängt **nur vom Inhalt** ab, nie von der Uhrzeit. Gehasht werden: Parameter,
Tagesstände der Kerzen `d0 … d1` (Version, unveränderlich, Lückenminuten) und `d0 − 1` (Version,
unveränderlich: dessen `last_agg_id` entscheidet, ob ein Live-Tag `d0` ab 00:00 als aufgezeichnet gilt; jede
Änderung von `last_agg_id` erhöht die Tagesversion), OI-Tagesstände `d0 − 1 … d1` (Punkte je Tag, Punkt um
00:00, Manifest-Status/SHA256/Importzeit), von `d1 + 1` nur der Punkt um 00:00 (= `to`), der erste Punkt
danach bis 00:30 (Nachbar nach `to`) und das Manifest, und `final`. Weitere Punkte von `d1 + 1` ändern den
Inhalt nicht; sonst bekäme der Block vor dem offenen am ersten Tag mit jedem neuen OI-Punkt eine neue
Version (Nachreview N3). Nicht finale Antworten
hashen zusätzlich den jüngsten OI-Punkt, soweit er den Inhalt bestimmen kann (bis `to + 30 min`: Punkt im
Bereich, Beginn von `pending`, Nachbar nach `to`; ein späterer zählt nur als „danach").

- Neue Minuten des Live-Tages ändern dessen Tagesversion (der Recorder erhöht `data_day.version` mit
  `live_until` je geschriebener Minute), neue oder nachgefüllte OI-Punkte die Punkte je Tag. Beides gibt
  eine neue Version, sobald der Katalog es kennt (≤ `pollMs`).
- Ein nicht finaler Zeitraum, an dem sich nichts ändert (z. B. ein älterer Block innerhalb des
  REST-Horizonts, ein Block ohne neue OI-Punkte), behält seine Version: Revalidierung gibt `304`.
- Bis 2026-12-01 hashten nicht finale Antworten die Minute „jetzt" (jede Minute eine neue Version, Review
  B2c H1). Das Format der Version ist unverändert (undurchsichtige Zeichenkette); ältere Clients
  revalidieren nur einmal mit `200`. Dasselbe gilt einmalig für die Änderungen N2/N3 (Nachreview).
- Getestet (DB-Integrationstest, Antwort aus dem Snapshot): Eine neue Live-Minute, eine OI-Nachfüllung, ein
  Archiv-Neuimport (anderer Wert, `oi_day` neu), eine Reparatur von `d0 − 1` und provisorisch → final ändern
  je Inhalt **und** Version; Zurücksetzen stellt beide wieder her.

Die Version vorab (für `304` ohne Datenbankabfrage) kommt aus dem Katalog: Der hält je Symbol den ersten und
jüngsten Punkt, `oi_day` und je Tag die Punkte, den Punkt um 00:00 und den ersten Punkt bis 00:30.
Fortgeschrieben wird ab 2 Tagen vor dem bisher jüngsten Punkt und ab dem Tag eines geänderten Manifests.
Findet die Route in ihrem Snapshot andere Punktzahlen als der Katalog (z. B. ein älterer nachgefüllter
Punkt), zählt der Katalog ab diesem Tag neu. Danach stimmen Vorab-Version und Antwort wieder überein (`304`
ohne Datenbank, getestet).

Damit diese Prüfung auch stattfindet, wenn Clients nur revalidieren (Nachreview N1): Eine **nicht finale**
Vorab-Version gibt `304` ohne Datenbank nur, solange sie höchstens `nonFinalVerifyMs` zuvor gegen die
Datenbank geprüft wurde (`OF_API_NONFINAL_VERIFY_MS`, Standard 60 s; eigene begrenzte Tabelle
`Schlüssel|Version → geprüft um`, unabhängig vom Server-Cache; eine Berechnung zählt als Prüfung). Danach
prüft die nächste Revalidierung einmal: Sie liest nur, was die Version bestimmt (`data_day` d0 − 1 … d1,
OI-Tagesstände d0 − 1 … d1 + 1 aus `oi_5m`/`oi_day`, jüngster OI-Punkt), keine Kerzen, und bildet die
Version neu; gleichzeitige Prüfungen desselben Blocks teilen sich eine. Stimmt sie → `304` (`X-Cache:
verified`), sonst rechnet die Anfrage den Block (`200` mit dem neuen Inhalt und Neuzählung im Katalog).
Nur wenn alle Tage unveränderlich und alle OI-Slots bestätigt sind, hinge `final` noch an `pending` (Abdeckung
je Minute); dann rechnet die Anfrage statt zu prüfen. Kosten: höchstens eine Metadaten-Prüfung (wenige
Zeilen, kein bar_1m) je Block und `nonFinalVerifyMs` – unabhängig von der Zahl der Clients und vom
Server-Cache (getestet). Restrisiko: Bis zu `nonFinalVerifyMs` lang kann ein veralteter Katalogstand noch
`304` geben (getestet). Finale Antworten bleiben bei `304` aus dem Katalog.

| Fall | `Cache-Control` | Server-Cache |
|---|---|---|
| final | `public, max-age=604800` + ETag/304 | bis zur LRU-Verdrängung |
| nicht final | `no-cache` + ETag/304 | höchstens `nonFinalTtlMs` |

## Laden im Client

Umgesetzt in `apps/web/src/lib/liqzone/worker-core.ts` (Web Worker, KONZEPT §13.14).

- **Blöcke:** 7 Tage, an UTC-Tagen ausgerichtet. Ältere Blöcke sind nach dem Import final und dauerhaft
  gecacht. Nur der jüngste Block ist offen.
- **Rückblick:** Für den Zustand zum Zeitpunkt t braucht der Kern mindestens `W + 1` Tage davor (siehe
  KONZEPT §13.13, Unabhängigkeit vom Rechenbeginn). Bei W = 30 sind das 5 Blöcke vor dem sichtbaren
  Bereich.
- **Live:** Der Client schiebt **keine** Live-Minuten in den Kern. Der Kern rechnet nur mit den Blöcken und
  ein Fenster erst, wenn sein Endpunkt da ist (`processedTo`). Neue OI-Punkte kommen höchstens alle 5 min
  (Verzug ≈ 1–3 min, §13.12) durch erneutes Laden des offenen Blocks (ETag). Ohne neuen Punkt wird seltener
  geprüft (nach 5, dann alle 10 min): Ein wieder eintreffender Punkt erscheint spätestens ≈ 10 min + 60 s
  später. Ältere nicht finale Blöcke höchstens alle 30 min, der Block vor dem offenen jede Runde nur am
  ersten Tag des offenen Blocks. Nach `processedTo` zeigt die Ebene nur das Abräumen, mit den Minuten aus
  den Blöcken und dem Live-Strom.
- **Neue Version eines nicht finalen Blocks:** Die Version hängt nur vom Inhalt ab (oben). Der Client
  vergleicht den neuen Inhalt mit dem alten und rechnet ab der ersten Abweichung neu (Minute bzw. OI-Punkt
  t → ab t − 1 ms). Inhalte können sich ändern (nachgefüllte OI-Punkte, provisorische Kerzen, nachträglich
  gemeldete Lückenminuten); reines Anhängen am Ende verwirft keinen Prüfpunkt. Ohne den alten Inhalt gilt
  die Änderung ab Blockbeginn.
- **Fehler des Kerns:**
  - `LzInputError`: ungültige Eingabe (Raster, nicht endliche Werte, Reihenfolge); der Kern ist
    unverändert.
  - `LzInputChangedError` (`t`): ein schon bekannter OI-Punkt kommt mit anderem Wert, z. B. am gemeinsamen
    Blockrand. Dann neu rechnen wie oben.
  - `LzReadError`: Lesen geht nur zum Zeitpunkt des Zustands (`stateTime` = `processedTo`, in `onSample`
    der Abtastzeitpunkt). Eine Live-Abtastung hinter `processedTo` liest also `processedTo`.
- **Prüfpunkte:** `engine.checkpoint()` liefert eine strukturiert klonbare Kopie (postMessage/IndexedDB,
  nicht JSON). `LzEngine.restore(cp, opt, expectedParams)` rechnet bitgleich weiter.
  - Nur **nach `process()`** nehmen, nie in `onSample` (`LzCheckpointError`). Empfohlen: je Blockgrenze.
  - Der Prüfpunkt enthält auch angehängte, noch nicht verarbeitete Minuten und OI-Punkte. Nach `restore`
    hängt der Client genau so weiter an wie beim Original: Minuten ab `minutesTo`, OI hinter dem zuletzt
    angehängten Punkt.
  - `restore` lehnt ab (`LzCheckpointError`): anderes Format, Modell (`LZ_MODEL`) oder Kern-Revision
    (`LZ_CORE_REVISION`, wird bei jeder Änderung der Rechenlogik erhöht), andere als die erwarteten
    Parameter, kaputte Struktur, `minutesTo`/`oiTo` passen nicht zum Minutenpuffer bzw. zu den
    OI-Punkten. Dann neu rechnen.
  - Der Prüfpunkt weist `minutesTo` (Ende der angehängten Minuten) und `oiTo` (zuletzt angehängter
    OI-Punkt) aus (Format 2). **Gültig nach einer Änderung ab t**, wenn beide ≤ t sind
    (`lzCheckpointUsable(cp, t)`): Er enthält dann keine Eingabe ab t. Der Randpunkt genau bei t gehört
    beiden Blöcken und darf enthalten sein, solange er sich nicht selbst geändert hat.
  - Nach einer Änderung rechnet der Worker ab dem letzten gültigen Prüfpunkt statt W Tage neu:
    - neue Version eines Blocks mit erster Abweichung ab t: Prüfpunkte mit `minutesTo, oiTo ≤ t`;
    - `LzInputChangedError(t)`: Der Punkt t selbst ist anders, also gilt die Änderung ab dem Block **vor**
      t (beide Blöcke um t werden neu geladen).
- **Während der Verarbeitung** (in `onSample`) lehnt der Kern `pushMinutes`/`pushOi` ab (`LzBusyError`),
  wie `checkpoint()` (`LzCheckpointError`).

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
