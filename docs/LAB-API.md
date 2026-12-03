# Setup-Labor – lesende Endpunkte der Berichtsseite (LAB-3)

Stand 2026-12-03. Gehört zu [`KONZEPT-DAILY-BIAS.md`](KONZEPT-DAILY-BIAS.md) §4.2, §7.4 und §15. Formen in
`packages/core/src/lab-api.ts` (`@orderflow/core/lab-api`, nur Typen und Muster). Code: `apps/api/src/routes/lab.ts`,
`apps/api/src/lab/store.ts`; Seite: `apps/web/lab.html`.

**Rein lesend.** Die Endpunkte lesen nur Dateien – nie die Datenbank, nie den Katalog, nicht über das
Gleichzeitigkeitslimit der DB-Endpunkte. Sie schreiben nichts, zählen keinen Versuch und öffnen keinen gesperrten
Zeitraum. Die Zahlen kommen unverändert aus `summary.json`, `events.jsonl`, `days.jsonl` und `report.txt`; der
Rechenkern (`@orderflow/core/lab`, erst beim ersten Aufruf geladen) dient nur der Prüfung der Hash-Kette, der Zuordnung
(Setup-Hash, Nachbar-Setups, „Versuch k von N") und dem Etikett beim aktuellen N (`verdictOf`, das intern dieselben Funktionen `chanceZ` und `labelOf` mit denselben
Argumenten aufruft wie `lab compare`).

## Einstellungen

| Variable | Standard | Bedeutung |
|---|---|---|
| `OF_LAB_DIR` | `OF_RESEARCH_DIR`, sonst `<Hauptrepo>/data/research` (wie `npm run lab`; ohne git: dieser Checkout) | Forschungsverzeichnis mit `results/` und `trials.jsonl`. `off` = Endpunkte melden `status: "off"`. Absoluter Pfad. |
| `OF_LAB_HEAD` | `setups/TRIALS-HEAD` dieses Checkouts | committeter Kettenkopf. Absoluter Pfad. |

Auf dem Server (LAB-3b): `OF_LAB_DIR=/lab/current`, `OF_LAB_HEAD=/lab/current/TRIALS-HEAD`, Mount
`/var/lib/orderflow-binance/lab:/lab:ro`; Pakete aus `npm run lab:pack`, übertragen mit `deploy/lab.sh push`
(RUNBOOK „Release LAB-1 … LAB-3b", Layout in `deploy/README.md`).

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

## Zeiträume und gesperrter Zeitraum

Jedes Ereignis und jeder Tag wird **nach Feld und Datum** zugeordnet (Grenzen aus dem Kern, `periods.ts`):
`development` nur mit Datum in `DEV_FROM … DEV_TO` (2025-03-02 … 2026-08-31), `locked` nur mit Datum in
`LOCK_FROM … LOCK_TO` (2026-09-01 … 2026-11-30). Alles andere – auch jeder Tag ab 2026-12-01 (Vorwärts-Zeitraum, im Labor
nie auswertbar, §3.5) – wird entfernt und als Fehler `period_mismatch` gemeldet.

Der gesperrte Teil (`summary.locked`, `verdict.locked`, Ereignisse und Tage `locked`) wird **nur** ausgeliefert, wenn
alle Bedingungen gelten:

1. die Kette ist fehlerfrei **und** der committete Kopf ist vorhanden und auf Stand der Kette (gleiche Zeilenzahl,
   gleicher letzter Hash) – strenger als die CLI, Festlegung zu Review M2: eine Öffnung zählt für die Seite erst, wenn
   sie im committeten Kopf steht;
2. der Ordner hat einen Ketteneintrag und ist der **jüngste Versuch** dieses Setups laut Kette (die Öffnung gilt laut
   CLI dem Setup-Hash; der nächste `lab run` schreibt den Ordner `_geoeffnet` des dann jüngsten Versuchs);
3. die Kette enthält eine Öffnung für diesen Setup-Hash, und `summary.trial.unlockNo` nennt genau diese Öffnung;
4. der Ordner heißt `…_geoeffnet` und `summary.locked` ist vorhanden;
5. der Ordner hat **keinen** Integritätsfehler – auch Anzahlen, Mittelwerte und Summen des gesperrten Teils stimmen mit
   `summary.locked` überein.

Sonst wird der gesperrte Teil entfernt und sein Vorhandensein als Fehler gemeldet. Nicht nachgeprüft werden die
Öffnungsregeln selbst (Budget 10, eine je Familie; Review N7): eine gültig verkettete elfte Öffnung würde angezeigt –
die CLI verweigert sie, die Kette ist Selbstschutz, kein Manipulationsschutz.

**report.txt** ist Freitext und nicht prüfbar. Ausgeliefert wird er nur, wenn der gesperrte Teil gezeigt wird, oder
wenn der Ordner keinen gesperrten Teil enthalten kann: kein `_geoeffnet`, kein `summary.locked`, keine gesperrten oder
falsch datierten Zeilen (die CLI schreibt den gesperrten Teil nur nach einer Öffnung, und dann in `_geoeffnet`).

**summary.json** wird nur mit bekannten Feldern ausgeliefert (Allowlist, auch innerhalb von `development`/`locked`
samt `placebo` und `boot`); unbekannte Zusatzfelder fallen weg.

## Integritätsprüfung (Codes)

| Ebene | Code | Bedeutung |
|---|---|---|
| Kette | `chain_missing` (Fehler) | `trials.jsonl` fehlt |
| | `chain_broken` (Fehler) | Zeile kein JSON, Folge/Verkettung/Hash einer Zeile stimmt nicht (`verifyChain`) |
| | `head_mismatch` (Fehler) | Kette kürzer als der Kopf oder an dessen Stelle anderer Hash (`checkAgainstHead`) |
| | `head_invalid` (Fehler) | Kopf nicht lesbar/kein Kopf |
| | `head_missing` (Warnung) | Kopf nicht gefunden – Kette nicht gegen den committeten Stand geprüft |
| | `head_behind` (Warnung) | Kette länger als der Kopf (Kopf nicht committet) |
| Verzeichnis | `unknown_entry` (Hinweis/Warnung) | Eintrag mit falschem Namen, Symlink oder nicht lesbar – übergangen |
| Ordner | `files_missing`, `file_invalid`, `summary_invalid` (Fehler) | Datei fehlt / unlesbar / ist ein symbolischer Verweis (wird nie verfolgt) / keine Kurzergebnis-Form |
| | `hash_mismatch`, `setup_hash` (Fehler) | `summary.setupHash` bzw. das Setup in `summary.json` ergibt nicht den Ordner-Hash |
| | `setup_unverifiable` (Warnung) | Setup älterer Form, mit dem heutigen Kern nicht prüfbar |
| | `trial_mismatch` (Fehler) | Kern-Revision/Fingerabdruck in `summary.json` ≠ Ordnername |
| | `not_in_chain` (Fehler) | kein Versuch (Hash, Revision, Daten) in der Kette |
| | `k_mismatch` (Fehler) | `summary.trial.k` ≠ Stelle des Versuchs in der Kette |
| | `off_repo` (Fehler) | Ergebnis eines Testpfads („nicht gezählt") |
| | `verdict_mismatch` (Fehler) | gespeichertes Etikett folgt nicht aus den gespeicherten Zahlen bei `atN` |
| | `files_disagree` (Fehler) | Anzahl Ereignisse/Ereignistage/Tage/Ausgänge, Mittel R vor/nach Kosten oder Summe R aus `events.jsonl`/`days.jsonl` ≠ `summary.json` (Toleranz 1e-9 relativ, Summe der Tagesreihe 1e-6) |
| | `minute_invalid` (Fehler) | Ereignis mit Berührungs-, Einstiegs- oder Ausgangsminute außerhalb 0 … 1439 – entfernt |
| | `period_mismatch` (Fehler) | Ereignis/Tag: Datum nicht streng `JJJJ-MM-TT` bzw. kein Kalendertag, oder Feld `period` und Datum passen nicht zusammen oder liegen außerhalb von Entwicklung und gesperrtem Zeitraum (z. B. ab 2026-12-01) – entfernt |
| | `unlock_mismatch`, `locked_without_unlock`, `locked_events`, `locked_days` (Fehler) | gesperrter Teil ohne passende Öffnung laut Kette (Bedingungen oben) – entfernt |
| | `files_disagree_locked` (Fehler) | gesperrter Teil: Ereignisse/Tage ≠ `summary.locked` – nicht gezeigt |
| | `head_not_current` (Warnung) | Öffnung laut Kette, aber Kopf fehlt oder liegt zurück – gesperrter Teil erst nach dem Commit des Kopfs |
| | `opened_not_rerun` (Hinweis) | laut Kette geöffnet, aber seit der Öffnung nicht neu gerechnet |
| | `result_missing`, `neighbour_missing` (Warnung) | zum Versuch liegt kein Ordner vor |

Grenze: Die Kette enthält keine Prüfsummen der Ergebnisdateien. Eine Änderung, die Anzahlen, Mittelwerte und Etikett
stimmig hält (etwa ein einzelner Preis in `events.jsonl` oder ein Bootstrap-Bereich in `summary.json`), fällt nicht auf
(Vorschlag in §15 des Konzepts).

Symbolische Verweise auf Dateien werden nie verfolgt; Hardlinks sind für das Dateisystem gewöhnliche Dateien und werden
gelesen (sie setzen Schreibrecht im Ergebnisverzeichnis und dasselbe Dateisystem voraus – wer das hat, kann den Inhalt
ohnehin direkt hineinschreiben). Fehlertexte nennen nie Pfade, nur den Fehlercode des Systems (z. B. `Systemfehler EACCES`).

## Antwort, Cache, Größe, Zeit

JSON mit `ETag` und `Cache-Control: no-cache` (Revalidierung → 304), gzip nach `Accept-Encoding`. Antwort-Cache je
Anfrage, Schlüssel = Stand aller beteiligten Dateien und Ordner (`lstat`: Gerät, Inode, Größe, mtime, ctime, Rechte);
derselbe Stempel gilt für den Cache der gelesenen Dateien. Solange er gleich bleibt, wird nichts gelesen, geprüft,
serialisiert oder komprimiert. Erkannt wird jede Änderung, die einen dieser Werte ändert – jedes gewöhnliche Schreiben,
Ersetzen, Umbenennen, Kopieren und ein Verzeichniswechsel (etwa ein Symlink `current` auf eine andere Kopie); eine
Zeitgrenze ist nicht nötig. Nicht erkannt würde nur eine Inhaltsänderung, die keinen dieser Werte ändert (ctime setzt
das System bei jeder Änderung; zurücksetzen ginge nur über Systemzeit oder Dateisystem-Werkzeuge). Höchstens 32
Einträge. Messwerte in KONZEPT-DAILY-BIAS §15.
