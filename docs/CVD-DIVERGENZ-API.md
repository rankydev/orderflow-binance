# CVD-Divergenz-API (Beobachtung, Regel `cvd-div-1`)

`GET /api/v1/cvd-div?sym=<SYM>&from=<ms>&to=<ms>[&q=3|5|8|12][&ext=0|1]`

Liefert die **CVD-Divergenz-Marker am Level** ganzer UTC-Tage als JSON. Rechenregel, Begriffe und Festschreibung:
`docs/KONZEPT-CVD-DIVERGENZ.md` (Kern `@orderflow/core/cvd-div`). Gerechnet wird **zur Abfragezeit** aus `bar_1m`
(Hoch, Tief, Schluss, Taker-Kauf/-Verkauf) und den Vortags-Levels; gespeichert wird nichts (keine Tabelle, keine
Migration).

> **Beobachtung, kein Signal.** Die Aussagekraft ist ungeprüft; sie wird nur vorwärts ab dem Stichtag der
> Festschreibung geprüft. Aus `bestaetigt`/`verworfen` wird keine Quote gebildet.

## Parameter und Grenzen

| Parameter | Bedeutung |
|---|---|
| `sym` | Symbol (wie `/symbols`) |
| `from`, `to` | ganze UTC-Tage `[from, to)` in ms (Vielfache von 86 400 000, `from` ≥ 86 400 000), höchstens **31 Tage** (`limits.cvdDiv.maxDays`); sonst 400 |
| `q` | Mindestanteil \|ΔC\| / V in %: **3, 5, 8, 12**; Standard **5** (eingefroren); andere Werte 400 |
| `ext` | `1` = zusätzlich die Gruppe „4-h-Beobachtung" (4-h-Hoch/-Tief mit Mindestalter 60 min); Standard `0` |

Alle übrigen Werte sind die eingefrorenen Startwerte (`DIV_DEFAULTS`); sie sind nicht als Parameter änderbar.
Unbekannte Parameter: 400. Die Antwort hängt **nicht** vom Zeitrahmen des Charts ab.

`/api/v1/symbols` kündigt die Ebene unter `limits.cvdDiv` an (`rule`, `constantsSha256`, `maxDays`,
`q.steps`, `q.default`, `ext.default`); fehlt das Feld (älterer Server), fragt der Browser nicht an.

## Rechnung

- Je Tag d: Kerzen ab `divCalcStart(d)` = d 00:00 − 240 min bis (d + 1) 00:00 + 60 min (Entscheidungen offener
  Marker), höchstens bis `committedTo` (nur geschriebene, geschlossene Minuten). Vortags-Level mit
  `queryRefillLevels` (dieselbe Funktion wie der Refill-Ortsfilter: Hoch/Tief der 1-min-Bars des Vortags, VAH/VAL aus
  `fp_1d_b100` über `vpLevelPrices`).
- Marker gehören zu dem Tag, an dem ihre Extremkerze beginnt; Marker aus den vier Vorlaufstunden werden verworfen.
  Damit liefert **jeder Ausschnitt für einen Tag dieselben Marker samt Endzustand** (DB-Test).
- Laufender Tag: Marker bis zur letzten abgeschlossenen, geschriebenen Minute; offene bleiben `vorlaeufig`.

## Antwort

```json
{
  "kind": "cvd-div", "sym": "BTCUSDT", "from": 0, "to": 0,
  "rule": "cvd-div-1", "constantsSha256": "5a34ca4e…",
  "params": { "q": 5, "ext": false, "frozen": true },
  "priceDecimals": 2, "qtyDecimals": 3,
  "days": [{ "day": 20700, "levels": { "pdh": 0, "pdl": 0, "vah": 0, "val": 0 }, "data": true, "final": true, "immutable": true }],
  "markers": [{
    "day": 20700, "kind": "pdh", "side": "up", "level": 0, "band": 0,
    "t1": 0, "p1": 0, "start2": 0, "t2": 0, "p2": 0,
    "dC": 0, "vol": 0, "r": -0.07, "c0": 0, "x": 0,
    "state": "vorlaeufig", "tProv": 0, "tDecided": null, "reason": null
  }],
  "gaps": [{ "from": 0, "to": 0 }],
  "computedTo": 0, "dataVersion": "…", "final": true
}
```

| Feld | Bedeutung |
|---|---|
| `days[].levels` | Vortags-Level (price_unit) oder `null` (kein Vortag → an dem Tag keine Aussage) |
| `days[].data` | der Tag hat 1-min-Bars |
| `days[].final` | Vortag, Tag und Folgetag unveränderlich (`data_day.immutable`). Nicht finale Tage (live geschrieben) werden nach dem Tagesimport neu gerechnet; ihre Marker können sich dann noch ändern |
| `days[].immutable` | der Tag selbst ist endgültig importiert (`data_day.immutable`); `false` = live geschrieben, der Tagesimport steht aus (Anzeige: „vorläufig") |
| `markers[].kind`, `side` | Level-Art (`pdh`, `pdl`, `vah`, `val`, `hi4`, `lo4`); `up` = von unten angelaufen (Hochs), `down` = von oben (Tiefs) |
| `level`, `band` | Level und halbe Bandbreite beim Beginn des Zweittests (price_unit) |
| `t1`, `p1` | Extremkerze (Beginn, ms) und Extrem des ersten Tests |
| `start2`, `t2`, `p2` | Beginn des Zweittests, Extremkerze und Extrem **beim Marker** (der Kurs kann danach weiterlaufen) |
| `dC`, `vol`, `r` | Σ Delta und Σ Volumen (Lots) über die Kerzen (t1, t2]; `r = dC / vol` (CVD-Bezug zwischen den Punkten) |
| `c0`, `x` | eingefrorener Schlusskurs beim „vorläufig" und Entscheidungsabstand k · ATR₀ (price_unit) |
| `state` | `vorlaeufig`, `bestaetigt`, `verworfen` (Grund `weiter`), `abgelaufen`, `keine_aussage` (Grund `luecke`) |
| `tProv`, `tDecided` | Zeitpunkte (ms, Kerzenschluss), zu denen „vorläufig" bzw. die Entscheidung bekannt wurden |
| `gaps` | fehlende Minuten `[from, to)` in den Tagen (keine Aussage; danach 30 min Anlauf der ATR) |
| `computedTo` | gerechnet bis (Schluss der letzten Kerze); danach noch keine Aussage |

## Caching und Version

- `dataVersion`/ETag: Hash über Parameter, Regelversion, Prüfsumme der Konstanten und die Datenversionen der Tage
  `[d0 − 1, d1 + 1]` (samt Lückenminuten). `final` nur, wenn alle diese Tage unveränderlich sind: dann
  `Cache-Control: public, max-age=604800`, sonst `no-cache`. 304 bei passendem `If-None-Match`.
- Zusätzlich merkt sich die API je **unveränderlichem** Tag das Ergebnis (Schlüssel mit den Datenversionen von
  Vortag, Tag, Folgetag; höchstens 4 000 Tage, älteste zuerst verdrängt). Ein anderer Ausschnitt mit denselben
  Parametern liest dann nichts aus der Datenbank.
- Gemessen (Mac, Wegwerf-DB, synthetische BTC-Minuten, DB-Test): 4 Tage kalt ≈ 18 ms, anderer Ausschnitt warm
  ≈ 9 ms, Antwort-Cache-Treffer < 1 ms. Last je Tag kalt: ≈ 1 700 `bar_1m`-Zeilen + ein Tagesprofil.

## Deploy

Nur API und Web; keine Migration, keine neuen Rechte (`of_api` liest `bar_1m`, `fp_1d_b100`, `data_day` schon),
kein neuer Dienst.
