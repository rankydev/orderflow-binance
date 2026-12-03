# Setup-Labor – lesende Endpunkte der Berichtsseite (LAB-3)

Stand 2026-12-03. Gehört zu [`KONZEPT-DAILY-BIAS.md`](KONZEPT-DAILY-BIAS.md) §4.2, §7.4 und §15. Formen in
`packages/core/src/lab-api.ts` (`@orderflow/core/lab-api`, nur Typen und Muster). Code: `apps/api/src/routes/lab.ts`,
`apps/api/src/lab/store.ts`; Seite: `apps/web/lab.html`.

**Rein lesend.** Die Endpunkte lesen nur Dateien – nie die Datenbank, nie den Katalog, nicht über das
Gleichzeitigkeitslimit der DB-Endpunkte. Sie schreiben nichts, zählen keinen Versuch und öffnen keinen gesperrten
Zeitraum. Die Zahlen kommen unverändert aus `summary.json`, `events.jsonl`, `days.jsonl` und `report.txt`; der
Rechenkern (`@orderflow/core/lab`, erst beim ersten Aufruf geladen) dient nur der Prüfung der Hash-Kette, der Zuordnung
(Setup-Hash, Nachbar-Setups, „Versuch k von N") und dem Etikett beim aktuellen N (dieselbe Funktion wie `lab compare`).

## Einstellungen

| Variable | Standard | Bedeutung |
|---|---|---|
| `OF_LAB_DIR` | `OF_RESEARCH_DIR`, sonst `<Hauptrepo>/data/research` (wie `npm run lab`; ohne git: dieser Checkout) | Forschungsverzeichnis mit `results/` und `trials.jsonl`. `off` = Endpunkte melden `status: "off"`. Absoluter Pfad. |
| `OF_LAB_HEAD` | `setups/TRIALS-HEAD` dieses Checkouts | committeter Kettenkopf. Absoluter Pfad. |

Fehlt das Verzeichnis (Server, Container), antwortet `/results` mit `200 {"status":"none", …}` – kein Fehler, kein
Einfluss auf die übrigen Endpunkte.

## `GET /api/v1/lab/results`

Keine Parameter (sonst 400). Antwort `LabOverviewResponse`:

- `status` `ok` | `none` | `off`, `message` bei none/off; `coreRevision` des laufenden Codes; `periods`.
- `chain`: Zeilen, N, Öffnungen u von 10, letzter Hash, committeter Kopf, `z` = Zufallsschwelle in Standardfehlern bei N.
- `integrity`: Befunde zu Kette und Kopf (s. u.).
- `setups[]`: je Setup (erster Lauf mit Rolle `setup`) der **jüngste Versuch laut Kette**: Kennzahlen aus `summary.json`
  (`figures`), Etikett beim aktuellen N (`verdictNow`) und wie gespeichert (`verdictStored`, mit `atN`), Nachbar-Setups
  „ohne Filter"/„ohne Auslöser" (gleiche Kern-Revision, bevorzugt gleiche Daten), Öffnungsstand, `history`, `integrity`.
- `trials[]`: alle Versuche laut Kette (k = Reihenfolge des ersten Laufs) mit Ordner und Kennzahlen.
- `orphans[]`: Ergebnisordner ohne Ketteneintrag (nicht gezählt).

## `GET /api/v1/lab/results/:hash` und `/api/v1/lab/results/:hash/:trial`

`:hash` muss `^[0-9a-f]{64}$` sein, `:trial` `^(lab-[0-9a-z][0-9a-z.]{0,30})_([0-9a-f]{16})(_geoeffnet)?$` – geprüft,
**bevor** ein Pfad gebildet wird (sonst 400; keine Abfrageparameter). Ohne `:trial` der jüngste Versuch laut Kette.
Unbekannter Hash/Ordner oder keine Ergebnisse: 404 `{ error }`.

Antwort `LabDetailResponse`: `summary` (unverändert), `events`, `days`, `report`, Nachbarn, `history`, `verdictNow`,
`priceDecimals` je Symbol (Preise in `price_unit` = 10^-priceDecimals USDT), `integrity` des Ordners, `chainIntegrity`.

## Gesperrter Zeitraum

Ergebnisse ab 2026-09-01 (`summary.locked`, `verdict.locked`, Ereignisse und Tage mit `period: "locked"`, `report.txt`)
werden **nur** ausgeliefert, wenn (1) die Kette fehlerfrei zum Kopf passt, (2) die Kette eine Öffnung für genau diesen
Setup-Hash enthält und (3) der Ordner den Zusatz `_geoeffnet` trägt. Sonst werden sie entfernt und ihr Vorhandensein
als Fehler gemeldet. Tage ab 2026-12-01 (Vorwärts-Zeitraum) werden nie ausgeliefert.

## Integritätsprüfung (Codes)

| Ebene | Code | Bedeutung |
|---|---|---|
| Kette | `chain_missing` (Fehler) | `trials.jsonl` fehlt |
| | `chain_broken` (Fehler) | Zeile kein JSON, Folge/Verkettung/Hash einer Zeile stimmt nicht (`verifyChain`) |
| | `head_mismatch` (Fehler) | Kette kürzer als der Kopf oder an dessen Stelle anderer Hash (`checkAgainstHead`) |
| | `head_invalid` (Fehler) | Kopf nicht lesbar/kein Kopf |
| | `head_missing` (Warnung) | Kopf nicht gefunden – Kette nicht gegen den committeten Stand geprüft |
| | `head_behind` (Warnung) | Kette länger als der Kopf (Kopf nicht committet) |
| Verzeichnis | `unknown_entry` (Hinweis) | Eintrag mit falschem Namen oder Symlink – übergangen |
| Ordner | `files_missing`, `file_invalid`, `summary_invalid` (Fehler) | Datei fehlt/unlesbar/keine Kurzergebnis-Form |
| | `hash_mismatch`, `setup_hash` (Fehler) | `summary.setupHash` bzw. das Setup in `summary.json` ergibt nicht den Ordner-Hash |
| | `setup_unverifiable` (Warnung) | Setup älterer Form, mit dem heutigen Kern nicht prüfbar |
| | `trial_mismatch` (Fehler) | Kern-Revision/Fingerabdruck in `summary.json` ≠ Ordnername |
| | `not_in_chain` (Fehler) | kein Versuch (Hash, Revision, Daten) in der Kette |
| | `k_mismatch` (Fehler) | `summary.trial.k` ≠ Stelle des Versuchs in der Kette |
| | `off_repo` (Fehler) | Ergebnis eines Testpfads („nicht gezählt") |
| | `verdict_mismatch` (Fehler) | gespeichertes Etikett folgt nicht aus den gespeicherten Zahlen bei `atN` |
| | `files_disagree` (Fehler) | Anzahl Ereignisse/Ereignistage/Tage/Ausgänge, Mittel R vor/nach Kosten oder Summe R aus `events.jsonl`/`days.jsonl` ≠ `summary.json` (Toleranz 1e-9 relativ, Summe der Tagesreihe 1e-6) |
| | `unlock_mismatch`, `locked_without_unlock`, `locked_events`, `locked_days`, `forward_events` (Fehler) | gesperrte bzw. Vorwärts-Daten ohne Öffnung laut Kette – entfernt |
| | `opened_not_rerun` (Hinweis) | laut Kette geöffnet, aber seit der Öffnung nicht neu gerechnet |
| | `result_missing`, `neighbour_missing` (Warnung) | zum Versuch liegt kein Ordner vor |

Grenze: Die Kette enthält keine Prüfsummen der Ergebnisdateien. Eine Änderung, die Anzahlen, Mittelwerte und Etikett
stimmig hält (etwa ein einzelner Preis in `events.jsonl` oder ein Bootstrap-Bereich in `summary.json`), fällt nicht auf
(Vorschlag in §15 des Konzepts).

## Antwort, Größe, Zeit

JSON mit `ETag` und `Cache-Control: no-cache` (Revalidierung → 304), gzip nach `Accept-Encoding`. Messwerte in
KONZEPT-DAILY-BIAS §15.
