# orderflow-binance

Orderflow-Charting für Binance USDT-M Futures (Footprint, Volume Profile, TPO, Big Trades), berechnet aus aggTrades.
Die verbindliche Spezifikation ist [`docs/KONZEPT.md`](docs/KONZEPT.md); dieses Repo ist nach Phase **P0 (Grundgerüst)** erst ein Gerüst ohne Anwendungslogik.

## Aufbau

| Pfad                 | Inhalt                                                                                                   |
| -------------------- | -------------------------------------------------------------------------------------------------------- |
| `packages/core`      | reine Logik ohne I/O: Parser, Tagesaggregation, Rollups, Kline-Abgleich, Digests, Manifest-Typen         |
| `packages/db`        | Datenbankverbindung, Migrationsmechanismus, SQL-Migrationen (`migrations/`), CLI (`src/cli.ts`)          |
| `apps/importer`      | CLI: Download, Checksum, ZIP-Streaming, Import Tag/Bereich/Monat (Dry-Run oder DB), Manifest, Abgleich   |
| `apps/recorder`      | Daemon: WebSocket, Lücken, Spool (P2) – derzeit Platzhalter                                              |
| `apps/api`           | lesende HTTP/WS-API (P1) – derzeit Platzhalter                                                           |
| `apps/web`           | Svelte 5 + Vite + lightweight-charts: Kerzen + Footprint (P1), vorerst gegen Fixture-Kacheln             |
| `apps/research`      | Setup-Labor (KONZEPT-DAILY-BIAS): Forschungsbasis aus den Rohdateien und `lab`-CLI, nur Mac, nie DB      |
| `verifier/`          | Python + DuckDB, unabhängige Neuberechnung; eigenes venv (`verifier/.venv`), derzeit nur ZIP-Leser       |
| `docker-compose.yml` | lokale PostgreSQL-17 + TimescaleDB-Community-Datenbank                                                   |
| `data/`              | Rohdaten und Spool, **git-ignoriert, nie anfassen/einchecken** (Quelle der Wahrheit, siehe KONZEPT §3.1) |

Pakete sind npm-Workspaces. Interne Pakete exportieren ihren TypeScript-Quelltext direkt (`exports: ./src/index.ts`), Node führt `.ts` nativ aus (Type-Stripping): es gibt keinen Build-Schritt für Backend-Code; Imports tragen die Endung `.ts`.

## Voraussetzungen

- **Node 24 LTS** (`.nvmrc` = 24.22.3, `engines` `>=24.22.0 <25`): `nvm use`
- **Docker** (Docker Desktop, OrbStack o. Ä.) für die lokale Datenbank
- **Python >= 3.12** für den Verifier (lokal getestet mit 3.14)

## Einrichtung

```bash
nvm use                    # Node 24.22.3
npm ci                     # Abhängigkeiten (Lockfile)
cp .env.example .env       # Passwort anpassen; .env ist git-ignoriert
npm run py:setup           # verifier/.venv + gepinnte Pakete
```

## Datenbank

PostgreSQL 17 + TimescaleDB Community (Image `timescale/timescaledb:2.31.2-pg17`, gepinnt), nur auf `127.0.0.1:54320`, Daten im benannten Volume `orderflow-binance_pgdata`.

```bash
npm run db:up        # startet den Container und wartet auf "healthy"
npm run db:migrate   # wendet ausstehende Migrationen an (idempotent)
npm run db:status    # zeigt angewendet/ausstehend
npm run db:rollback -- --yes  # letzte Migration zurück (-- 3 --yes | all --yes; mit Tagesdaten zusätzlich --destroy-data; nie auf einer Datenbank mit Produktionsmarker)
npm run db:reset     # Datenbank löschen, neu anlegen, alles migrieren (nur lokal)
npm run db:psql      # psql in der Datenbank
npm run db:down      # Container stoppen (Daten bleiben)
npm run db:destroy   # Container + Volume löschen (alle lokalen Daten weg)
```

**Migrationen** liegen als SQL-Dateipaare in `packages/db/migrations/` (`NNNN_name.up.sql` / `NNNN_name.down.sql`, lückenlos ab `0001`). Der eigene kleine Runner (`packages/db/src/migrate.ts`) führt jede Migration in einer Transaktion aus, protokolliert sie samt SHA256 in `schema_migrations`, nimmt einen Advisory-Lock und lehnt nachträglich geänderte, bereits angewendete Migrationen ab (neue Änderung = neue Migration). `db:reset` verweigert Hosts außer `127.0.0.1`/`localhost`.

Stand nach P0 (nur die P1-Tabellen aus KONZEPT §3): `symbol`, `symbol_tick_history`, `raw_file`, `raw_day`, `data_day`, `data_minute_issue`, `verify_run`; Hypertables mit Columnstore-Policy `fp_1m`, `fp_1m_b10`, `fp_5m_b10`, `fp_15m_b100`, `fp_1h_b10`, `fp_1h_b100`, `fp_1d_b100`, `fp_1d_b1000`, `bar_1m`, `bar_1h`, `bar_1d`, `kline_1m` (Chunk-Intervalle und Fristen nach §3.9); SQL-Funktion `day_digest(tabelle, sym, tag)` (§4.8). Nicht enthalten: `size_hist_*`, `big_order` (P5), `ingest_status` und DB-Rollen (P2).

## Tests und Qualität

```bash
npm test             # Unit-Tests (Vitest), keine DB nötig
npm run test:db      # DB-Integrationstests (Schema, Postgres-Schreiber) gegen die lokale DB ("orderflow_test")
npm run test:db:throwaway  # dieselben Tests gegen einen Wegwerf-Container (freier Port, danach gelöscht; Entwicklungs-DB und .env unberührt)
npm run test:golden  # opt-in: Golden-Tests auf echten Dateien unter data/ (nur lesend, ~2,5 min)
npm run typecheck    # tsc bzw. svelte-check in allen Paketen
npm run lint         # ESLint + Prettier-Check
npm run format       # Prettier schreibt
npm run build        # Web-Build (Vite)
npm run test:py      # Verifier-Tests (pytest)
npm run lint:py      # ruff check + format
npm run check        # lint + typecheck + test + build
```

CI (`.github/workflows/ci.yml`) führt dieselben Schritte aus und startet für `db` eine Timescale-Instanz.

## Verifier

```bash
verifier/.venv/bin/python -I -c "import duckdb, pyarrow"
```

DuckDB liest ZIP nicht direkt. `orderflow_verifier.rawzip.open_zip_csv(pfad)` öffnet das Archiv nur lesend mit `zipfile` und reicht den Mitglieds-Stream an den streamenden pyarrow-CSV-Leser; DuckDB fragt den Arrow-Reader ab (`con.register('agg', reader)`). Beispiel siehe `verifier/tests/test_rawzip.py`. Achtung: pyarrow inferiert Preis/Menge als `double` – für exakte Rechnung später `ConvertOptions(column_types=...)` mit Strings verwenden (KONZEPT §4.4).

## Web (P1, gegen Fixtures)

```bash
npm run fixtures -w @orderflow/web   # Kacheln aus data/raw (BTCUSDT 2026-11-20…22) → apps/web/fixtures/ (git-ignoriert, ~220 MB)
npm run dev -w @orderflow/web        # http://127.0.0.1:5173/  (FIXTURE_LATENCY_MS=25 simuliert Netzlatenz)
```

Produktion (statisches Bundle, spricht `/api/v1` am **eigenen Ursprung** an, z. B. nginx: `/` → `apps/web/dist`,
`/api/` → API auf 127.0.0.1:8780):

```bash
npm run build -w @orderflow/web                          # → apps/web/dist (≈ 358 kB JS, ≈ 122 kB gzip)
API_PROXY=http://127.0.0.1:8780 npx -w @orderflow/web vite preview   # Build lokal gegen die echte API prüfen
API_PROXY=http://127.0.0.1:8780 npm run dev -w @orderflow/web        # Entwicklung gegen die echte API statt Fixtures
```

`VITE_API_BASE=https://…` (beim Build) nur, wenn die API auf einem anderen Ursprung liegt (dann CORS an der API).
Die Seite übernimmt Symbole, Zeitrahmen und Datenstand („Daten bis …") aus `/api/v1/symbols` und lädt die Liste alle
5 min neu. URL-Zustand: `?sym=&tf=&type=&r=&at=<Unix-Sekunden>` (at = Ansicht um diese Zeit). Die Diagnosezeile ist in
Produktion eingeklappt („▸ Diagnose"), `&debug` öffnet sie und stellt `window.__of` bereit.

Content-Security-Policy für die Seite (nginx, `add_header … always;`), im Browser geprüft (Laden, Pannen, Zoomen,
Hover, tf-/Typwechsel, Diagnosezeile: keine Verletzung; der Hash gehört zum `<style>`-Element, das
lightweight-charts 5.3.0 für sein Logo einfügt – bei einem Update der Bibliothek neu bestimmen):

```
Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self' 'sha256-3pRED1tOXas1FXFoPb9TGCjmYe9XQsmO9OV23khV2nY='; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'
```

Anfragelast je Tab (gemessen gegen die Fixture-API, 90-Tage-Datensatz): Seitenstart ≈ 9–11 Anfragen in ≈ 1 s
(Symbole, Bar-Abschnitte, 2–3 Kacheln); 10 s schnelles Pannen 3–13 Anfragen, Spitze 2/s (auch herausgezoomt).
Höchstens 4 parallel (Client). `limit_req` 10 r/s mit Burst 40 je IP reicht mit großer Reserve.

Die Dev-Middleware (`apps/web/dev/fixture-api.ts`) bedient `/api/v1/symbols|bars|footprint|profile|profiles/daily` in der URL-Form der
künftigen API; mit `VITE_API_BASE=<url>` spricht das Frontend stattdessen die echte API an. Symbole: `BTCUSDT`
(echt), `BTCUSDT-SYN90` (90 Tage, 30× wiederholte echte Tage, nur Performance), `STRESS-FLAT` (Seitwärtsdaten
für den Zellbudget-Test). Kachelformat: [`docs/TILE-FORMAT.md`](docs/TILE-FORMAT.md). Offen für die Live-Phase: Bar-Abschnitte und `/symbols` werden im Browser nicht aktualisiert (siehe
TILE-FORMAT.md, „Offen für die Live-Phase"). Messung (T11) im Browser:
`PLAYWRIGHT_CORE=<pfad zu playwright-core> node apps/web/perf/measure.ts` bei laufendem Dev-Server.

**Footprint komplett + Stats-Grid (P4, §6.1/§6.2):** „Kerzen" schaltet den Footprint ganz aus (OHLC-Kerzen in jeder
Zoomstufe, keine Kachel-Anfragen, URL `fp=0`; Volumenprofil und Stats bleiben). Typen Delta (Standard), Bid×Ask, Volume (b + s) und Δ + Vol
(Delta links, Volumen rechts); „Balken" = Profilmodus (Balken je Zeile ∝ Wert / Maximum im Bar) statt Box. Marken:
POC (Standard an), Δ-POC (größtes |Delta|, Rahmen türkis/orange nach Vorzeichen), Bar-VA (VA-% wie beim Profil,
Paarverfahren des Kerns), Imbalance (Standard aus; diagonal, Faktor 300 %, Mindestdifferenz, „Gegenseite 0 zählt",
horizontal, Stacked ab 3 Zeilen mit Zone und Projektion bis zur ersten Berührung) – ganzzahlig, je Kachel einmal je
Einstellung für die gezeichnete Zeilengröße berechnet. „Stats" blendet das Stats-Grid als zweite Pane ein (an den
Bars ausgerichtet, Zeilen wählbar, K-Format, Schattierung z über die sichtbaren Bars, Text ab 30 px Bar-Abstand,
darunter nur Farbe, unter 4 px aus). Trades (Binance-Zählung), Max/Min Δ und COT High/Low kommen aus den Stats-Spalten der API
(`stats=1`, ab dem ersten Einschalten des Grids für alle Bar-Anfragen der Sitzung); eine nicht gelieferte Spalte
(z. B. `x.trades` bei 2h/4h/1d) zeigt „–" mit Hinweis, nie 0. Tages-CVD: „–", wenn die Tagesgrenze (UTC + offsetH) nicht auf einer
Bar-Grenze liegt oder nach einem fehlenden Datenabschnitt bis zur nächsten Tagesgrenze; Minuten ohne Trades
fehlen in den Daten (z. B. 2026-10-27), der CVD summiert die vorhandenen Bars. Werkzeugleiste: selten
Gebrauchtes in „Footprint ▾" (Marken, Farbe, Imbalance-Einstellungen, Stats-Zeilen) und „Profil ▾" (Modus, VA,
verlängern, Skala, Tagesbeginn, Profilzeile); Esc oder Klick daneben schließt. Standard: `FOOTPRINT_DEFAULTS` in
`apps/web/src/lib/footprint-options.ts`. URL: `type=delta|bidask|volume|deltavol`, `fm=profile`, `poc=0`, `dpoc=1`,
`bva=1`, `imb=1`, `imbr=<%>`, `imbd=<Lots>`, `imbz=1`, `imbh=1`, `imbs=<n>`, `sg=1`, `sgr=<Zeilen>`.

**Volumenbalken:** Unter dem Kursbereich (Kerzen und Footprint, nicht TPO) je Kerze ein Balken mit dem Volumen
(Bid + Ask, Basiswährung), grün bei Schluss ≥ Eröffnung, sonst rot; so breit wie die Kerzenkörper, weit
herausgezoomt wie die Kerzen zusammengefasst; eigene Skala rechts (0 bis Maximum der sichtbaren Bars, z. B. 1.2K,
3.4M). Standard an, Schalter „Volumenbalken" unter EBENEN; URL `vb=0` (aus; im zweiten Panel `b.vb=0`), ohne
Parameter an – alte Links bleiben unverändert. Eigene Unterfläche über einem Stats-Grid; die Gesamthöhe bleibt, der
Kursbereich gibt ab (Standard 18 %, 48–160 px; Höhe am Trenner ziehen, je Gerät und Seite gemerkt). Die
Unterflächen sind eine geordnete Liste (`apps/web/src/lib/sub-panes.ts`).

**CVD-Linie:** Kumuliertes Delta (Ask − Bid = buyQ − sellQ, Basiswährung) als Linie in einer eigenen Unterfläche
zwischen Volumen und Stats (Reihenfolge Kurs, Volumen, CVD, Stats). Modus „je Tag" (Standard): Reset an jeder
Tagesgrenze (Sitzungsbeginn wie Profil/Stats, Standard 00:00 UTC), dieselbe Rechnung wie die Stats-Zeile „CVD Tag"
(`apps/web/src/lib/cvd.ts`), unbekannt (Linie unterbrochen), solange der Tagesbeginn außerhalb des geladenen Bereichs
liegt oder eine Datenlücke dazwischen liegt; Modus „fortlaufend": ab linkem Bildrand (Nullpunkt = erste sichtbare
Kerze; beim Scrollen verschiebt sich nur der Bezug, unabhängig vom Nachladen), nach einer Datenlücke im Bild neu.
Bei Kerzen ≥ 1 Tag gilt automatisch „fortlaufend" (Hinweis in der Legende der Fläche). Beim Tagesreset und an Lücken keine Verbindungslinie; Nulllinie,
eigene Skala rechts; Tooltip mit CVD und Delta der Kerze; wächst live mit. Keine zusätzliche Abfrage (buyQ/sellQ
sind Grundspalten jeder Bar-Kachel). Standard aus, Schalter „CVD" unter EBENEN (▾: Modus); URL `cvd=1`,
`cvdm=run` (im zweiten Panel `b.cvd=1`, `b.cvdm=run`). Kleine Fenster: unter 360 px Chart-Höhe wird die CVD-Fläche
nicht angelegt, unter 260 px auch die Volumenbalken nicht (Hinweis in der Statuszeile). Divergenz-Marker: eigene Ebene
„CVD-Divergenz" (unten).

**CVD-Divergenz (Beobachtung, kein Signal):** Zweittest an Vortags-Levels (Hoch/Tief, VAH/VAL des UTC-Vortags) mit
eingefrorener Regel `cvd-div-1` (docs/KONZEPT-CVD-DIVERGENZ.md), serverseitig gerechnet (`GET /api/v1/cvd-div`,
docs/CVD-DIVERGENZ-API.md), unabhängig vom Zeitrahmen. ▼ am Hoch / ▲ am Tief, hohl = vorläufig, gefüllt = bestätigt;
Verbindungslinie zwischen den zwei verglichenen Punkten im Kurs und (falls an) in der CVD-Fläche; Tooltip in
Alltagssprache. Verworfene/abgelaufene sind standardmäßig ausgeblendet, die Legende nennt sie neutral („n sichtbar · m
ausgeblendet"), Schalter „ausgeblendete zeigen"; keine Quote. Regler: Schwelle 3/5/8/12 % (Standard 5),
„4-h-Beobachtung". Bis Zeitrahmen 1 h; darüber ruht die Ebene mit Hinweis; TPO: aus. Standard aus; URL `dv=1`, `dvq=`,
`dvx=1`, `dvh=1` (zweites Panel `b.dv=1` …). Laufender Tag bis zur letzten geschlossenen Minute, Neuladen jede Minute.

**TPO (Market Profile, P6, §6.5/§7.4):** „TPO" in der Werkzeugleiste schaltet auf eine eigene Ansicht (eigenes
Canvas; x = Tage in Spalten fester Breite, y = gemeinsame Preisskala): je Tag (Grenze UTC + offsetH wie die
Volumenprofile) markiert jeder Block (Standard 30 min, wählbar 5 min…4 h) jede Preiszeile zwischen seinem Low und High;
Buchstaben A–Z, a–z, danach von vorn (bei 5-min-Blöcken unterscheidet der Farbverlauf die Durchläufe), unter 9 px
Zeilenhöhe Blöcke. POC und VA 70 % (Kern-Helfer, gleiche Regeln), VA kräftiger, außerhalb blasser, VAH/VAL-Linien, Initial
Balance (erste 60 min) als Balken links, Single Prints orange, Open/Close-Striche, Volumenprofil rechts (gleiche
Zeilengröße), Poor High/Low (oberste/unterste Zeile mit ≥ 2 TPOs, gestrichelt), Zusammenfassung je Tag (Range, VA,
POC, TPO ↑/↓, IB, Poor High/Low, fehlende Blöcke). Speicher: höchstens 20 000 Zeilen je Tag (feinere manuelle
Zeilengröße wird angehoben, mit Hinweis) und 3 Mio. vorbereitete Zellen (LRU, sichtbare Tage ± 1 bleiben); unter
1,5 px Zeilenhöhe nur die Profilform je Pixelzeile. In der TPO-Ansicht ruht der Chart (keine Anfragen). Quelle: die Bars des gröbsten
angebotenen Zeitrahmens, der Blockgröße, Initial Balance und Tagesgrenze teilt (30-min-Blöcke: 30m-Bars), je Tag eine
Anfrage, nur sichtbare Tage ± 1. Bedienung wie die Chart-Seite: Ziehen verschiebt (auch über den letzten Tag hinaus nach rechts), Mausrad/Pinch
zoomt die Spaltenbreite um den Zeiger, waagrechtes Scrollen/Shift verschiebt, Ziehen auf der Preisachse skaliert
den Preis, Doppelklick dort passt ihn neu ein. URL: `view=tpo`, `tb=<min>`, `tib=<min>`, `ts=1` (Split), `tvp=0` (ohne Volumenprofil), `tr=<Ticks>`.

**Volumenprofil + Delta** (Vertrag: [`docs/PROFILE-API.md`](docs/PROFILE-API.md)): standardmäßig je sichtbarem Tag
ein Profil ab dem Tagesbeginn nach rechts, unter Kerzen/Footprint gezeichnet (Pane-Primitive, kein DOM-Overlay).
Breite = min(80 % des Tages, max(120 px, 30 % der Pane)); ist der Tag breiter als die Pane und der Footprint zeigt
Zellen, höchstens 25 % der Pane. Liegt der Tagesbeginn links außerhalb, bleibt das Profil am linken Rand sichtbar
(auch das Bereichsprofil). Schmale Tage: unter 16 px ausgelassen (Anzeige sagt es), 16–48 px nur die Silhouette
(Total-Form + POC-Strich), ab 48 px alles. Skala je Profil (Standard) oder „gemeinsame Skala" über die sichtbaren
Tage; der Hover nennt die Länge des längsten Balkens. Ansichten „Total", „Buy/Sell" (Standard; Bid rot links, Ask grün rechts gestapelt) und „Delta"
(|Ask − Bid| ab dem Tagesbeginn, grün/rot nach Vorzeichen) – ein Klick in der Werkzeugleiste. Gelbe Linie = POC,
VA-Fläche + graue VAH/VAL („VA"), „verlängern" = POC/VAH/VAL bis zur ersten Berührung durch den Preis (naked).
„Bereich wählen": zwei Klicks im Chart (Bar-genau, auf Minuten gerundet, Esc bricht ab) → Bereichsprofil mit
Zusammenfassung unter dem Chart (Zeitraum, gesamt/Ask/Bid/Delta in Lots und BTC, POC, VA). Profil-Zeilengröße
automatisch nach Pixelhöhe (≈ 5 px, unabhängig vom Footprint-R) oder fest („Profilzeile"); lehnt der Server mit 422
ab, wird einmal mit `suggestR` neu angefragt (Hinweis in der Anzeige). Tagesprofile werden in Blöcken à 16 Tage geladen (`/profiles/daily`), nur sichtbar ± 1 Tag, mit
Abbruch und LRU, höchstens 2 parallel und erst, wenn keine Kacheln/Bars laden; von einem nicht finalen Block wird
nur der offene Rest neu geladen. Finale Tage werden gegen die geladenen Bars geprüft (Abweichung → einmal am
Browser-Cache vorbei neu laden, dann eine Meldung, die bis zum Schließen stehen bleibt).
URL: `pm=off|daily|range|both`, `pv=total|buysell|delta`, `va=<1…100>`, `oh=<−11…12>` (Tagesbeginn UTC + h),
`ps=common` (gemeinsame Skala),
`pr=<Ticks>` (fest), `pe=1` (verlängern), `pl=0` (ohne VA), `pf=`/`pt=` (Bereich, ISO-Minute UTC, z. B.
`2026-10-27T00:00`); nur vom Standard Abweichendes steht in der URL (Standard: `PROFILE_DEFAULTS` in
`apps/web/src/lib/profile/model.ts`). Messung nur der Profil-Szenarien, auch gegen die echte API:
`PERF_ONLY=profile PERF_PROFILE_SYM=BTCUSDT PERF_URL=… node apps/web/perf/measure.ts`.

## Importer (P1)

```bash
npm run import -- import --symbol BTCUSDT --day 2026-11-20                  # Dry-Run (Standard), schreibt nichts
npm run import -- import --symbol BTCUSDT --from 2026-11-20 --to 2026-11-22 --out /tmp/r.jsonl
npm run import -- import --symbol BTCUSDT --month 2026-10 --prefer monthly   # Monatsdatei nach UTC-Tag zerlegt
npm run import -- import --symbol BTCUSDT --month 2026-10 --db --resume      # in die DB (OF_DB_*), fertige Tage überspringen
npm run import -- download --symbol BTCUSDT --kind klines --from 2026-10-01 --to 2026-10-31
```

Je Tag: SHA256 gegen `.CHECKSUM`, streamendes ZIP-Lesen (eigener Leser, CRC32-Prüfung), exakter Ganzzahl-Parser,
fp_1m + alle Rollups aus KONZEPT §3.6, bar_1m/1h/1d, Kline-Abgleich §4.6 mit Übertrag über Tages- und Monatsgrenzen
(Nachbartage an den Bereichsrändern werden nur gelesen), Daten-Digest je Tabelle (= SQL `day_digest`, ohne
`check_state`) und Tages-Digest (= `day_digest_all`). Tag d wird erst geschrieben, wenn d+1 abgeglichen ist.
`--prefer auto|daily|monthly` wählt die aggTrades-Quelle; `--no-neighbours` liest keine Nachbartage (Randminuten
bleiben `edge_pending`); `--sidecar`/`--sidecar-dir` schreibt das Manifest-Sidecar. Exit-Code 3 bei `final_bad`.

## Setup-Labor: Forschungsbasis und Funding (LAB-1, KONZEPT-DAILY-BIAS)

```bash
# Forschungsdateien je Tag aus den Rohdateien (nur Mac, keine DB): Minuten-OHLC/Volumen (Klines und aggTrades),
# Delta seit Hoch/Tief, Tagesprofil (100 Ticks), Minutenklassen, Manifest mit SHA-256 und Ausschlussgründen
# (je Tag auch tailLossPct = Kline- minus aggTrades-Volumen). manifest.jsonl wird angehängt, die letzte Zeile je Tag gilt:
# ein späterer Teillauf am Datenende überschreibt so einen Tag (z. B. mit offener Randminute 1439)
node apps/research/src/main.ts prepare --symbol BTCUSDT --from 2025-01-01 --to 2026-12-01 --quiet  # → data/research/v2/
node apps/research/src/main.ts funding --symbol BTCUSDT --from 2025-01 --to 2026-11   # funding.jsonl aus dem Monatsarchiv
node apps/research/src/main.ts oi --symbol BTCUSDT --from 2025-01-01 --to 2026-11-30  # oi.jsonl (5 min) aus dem Archiv metrics (LAB-2b)
node apps/research/src/main.ts tailfill --symbol BTCUSDT --day 2025-01-03   # Profil trades-Dump vs. aggTrades, Dump-ID-Lücken, Kline
# Funding: Monatsarchiv (Dry-Run Standard; --db schreibt funding_rate/funding_month, Migration 0021)
npm run import -- funding --symbol BTCUSDT --from 2025-01 --to 2026-11
# REST-Nachholen bzw. laufende Fortschreibung (Rolle of_oi; ohne --db nur lesen und berichten)
node apps/book-recorder/src/main.ts funding-sync [--db]
OF_FUNDING=1 node apps/book-recorder/src/main.ts funding-run
```

## Setup-Labor auf der Kommandozeile (LAB-2a/2b, KONZEPT-DAILY-BIAS §4.1)

Rechenkern in `packages/core/src/lab/` (rein, ohne I/O; Daten nur über die `PointInTimeView`), CLI in
`apps/research/src/lab.ts`. Setups sind Dateien unter `setups/` – sechs Beispiele: `va-edge-touch`,
`val-short-absorption-trend`, `val-short-absorption-funding`, `va-edge-absorption`, `pd-extreme-delta-reversal`,
`confluence-funding-extreme`. Bausteine späterer Etappen (z. B. `zone_delta`, naked Level) weist `lab validate` mit
„erst ab LAB-5" ab.

**Bausteine (je ein Satz; Short-Fall, Long gespiegelt; Stufen in Klammern):**

| Teil                                                      | Baustein                                                                                          | Was er tut                                                                                                                                                                                                      |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Zone                                                      | `vp_vah`, `vp_val`, `vp_poc`, `tpo_vah`, `tpo_val`, `tpo_poc`, `pdh`, `pdl` (`minConfluence` 1/2) | Level der Vorsitzung als Band ±0,10 × ATR; überlappende Bänder werden eine Zone, die Konfluenz zählt alle Level der Zone.                                                                                       |
| Annäherung                                                | `from_below`, `from_above`, `both`                                                                | P_ref unter der Zone → Short-Szenario, darüber → Long, im Band → kein Szenario.                                                                                                                                 |
| Kontext (höchstens 2, UND; `is`: `with`/`against`/`none`) | `trend7`                                                                                          | 7-Tage-Rendite in ATR-Einheiten (K4) mit Totzone ±0,5: long, short oder keine Seite.                                                                                                                            |
|                                                           | `funding_sign` (`reading`: `sentiment`/`contra`)                                                  | Mittel der letzten drei abgerechneten Funding-Sätze; sentiment: negativ = short, contra umgekehrt.                                                                                                              |
|                                                           | `funding_extreme` (`reading`)                                                                     | Seite nach dem Vorzeichen dieses Mittels, aber nur, wenn es ungewöhnlich stark in diese Richtung ist (≥ 1,5 Standardabweichungen über bzw. unter seinen 60 Vortageswerten); dann Lesart wie oben.               |
|                                                           | `oi_price`                                                                                        | steigt das Open Interest über 24 h ungewöhnlich (z ≥ 0,5), zählt die Richtung der 24-h-Rendite, sonst keine Seite.                                                                                              |
|                                                           | `open_location`                                                                                   | P_ref über der Value Area (Volumenprofil) des Vortags = long, darunter = short, darin = keine Seite.                                                                                                            |
| Auslöser                                                  | `touch`                                                                                           | kein Auslöser: Limit am Level L*, gefüllt, wenn 1 Tick darüber gehandelt wird.                                                                                                                                  |
|                                                           | `absorption` (`windowMin` 15/30/60, `quantile` 0,7/0,8/0,9)                                       | eine 5-min-Kerze im Fenster nach der Berührung erreicht die Zone, schließt unter L*, hat positives Delta, dessen Betrag über dem Quantil der letzten 30 Sitzungen liegt; Einstieg am Markt zur nächsten Minute. |
|                                                           | `delta_reversal` (wie absorption)                                                                 | wie absorption, aber statt positivem Delta: Delta seit dem Kerzenhoch negativ (aus `d_from_high` je Minute, aggTrades).                                                                                         |
| Invalidierung                                             | `zone_edge` (`bufferAtr` 0,15/0,25)                                                               | ferne Zonenkante + Puffer × ATR.                                                                                                                                                                                |
|                                                           | `next_level`                                                                                      | nächstes Level des Plans jenseits der Zone + 0,15 × ATR; ohne Level oder weiter als 1 ATR vom Einstieg: zone_edge 0,25.                                                                                         |
|                                                           | `trigger_extreme`                                                                                 | Hoch der Auslöserkerze + 0,05 × ATR, mindestens 0,25 × ATR vom Einstieg; nur mit Kerzen-Auslöser.                                                                                                               |
| Ziel                                                      | `r` (`r` 1/1,5/2/3)                                                                               | Einstieg ∓ k × R.                                                                                                                                                                                               |
|                                                           | `next_level`                                                                                      | nächstes Level in Zielrichtung, mindestens 0,5 R entfernt (sonst das übernächste, sonst 1 R).                                                                                                                   |
|                                                           | `none`                                                                                            | kein Ziel, nur Zeit-Ausstieg 23:58 (und Invalidierung).                                                                                                                                                         |
| Zusatz                                                    | `acceptance` (`candleMin` 15/30, `n` 1/2)                                                         | Ausstieg am Markt, wenn n Kerzen hintereinander jenseits der fernen Zonenkante schließen; nicht mit trigger_extreme.                                                                                            |

Beispiel (das Nutzerbeispiel aus dem Konzept, `setups/val-short-absorption-trend.json`):

```json
{
  "id": "val-short-absorption-trend",
  "version": 1,
  "symbols": ["BTCUSDT", "ETHUSDT"],
  "context": [{ "kind": "trend7", "is": "with" }],
  "zone": { "kinds": ["vp_val", "tpo_val"], "minConfluence": 1 },
  "approach": "from_below",
  "trigger": { "kind": "absorption", "windowMin": 30, "quantile": 0.8 },
  "invalidation": { "kind": "zone_edge", "bufferAtr": 0.25 },
  "extraExit": null,
  "target": { "kind": "r", "r": 1 },
  "watch": false,
  "chart": false
}
```

Weitere Formen: `{ "kind": "funding_extreme", "is": "with", "reading": "contra" }`, `{ "kind": "next_level" }` (Invalidierung
oder Ziel), `{ "kind": "trigger_extreme" }`, `{ "kind": "none" }` (Ziel), `"extraExit": { "kind": "acceptance",
"candleMin": 15, "n": 2 }`. `oi_price` braucht die OI-Datei (`research oi`).

```bash
npm run lab -- validate setups/va-edge-touch.json          # Schema, Stufen, Setup-Hash, Familien-Hash
npm run lab -- run setups/va-edge-touch.json --dry-run     # rechnet alles, zählt nicht, zeigt kein Ergebnis (Laufzeit)
npm run lab -- run setups/va-edge-touch.json               # Auswertung der ganzen Entwicklung 2025-03-02 … 2026-08-31
npm run lab -- run setups/                                 # alle Setups, Tabelle am Ende
npm run lab -- trials                                      # Versuchszähler: was wurde wann gerechnet
npm run lab -- compare <setup_hash> <setup_hash>           # zwei Ergebnisse nebeneinander
npm run lab -- unlock <setup_hash>                         # gesperrten Zeitraum öffnen (Rückfrage, Budget 10, je Familie 1)
```

- **Ablage:** Forschungsbasis, Ergebnisse und Versuchszähler liegen für das Hauptrepo und **alle Worktrees** unter
  `<Hauptrepo>/data/research/` (git-ignoriert; über `git rev-parse --git-common-dir` gefunden, überschreibbar mit
  `OF_RESEARCH_DIR` oder `--research`). Einen Worktree kann man daher löschen, ohne Zähler oder Ergebnisse zu verlieren.
- **Ergebnis** je Versuch unter `results/<setup_hash>/<kern-revision>_<daten-fingerabdruck>/`: `summary.json`,
  `events.jsonl`, `days.jsonl`, `report.txt` (Textbericht, auch auf stdout). Gleicher Versuch → bitgleicher Bericht
  (fester Startwert, keine Uhrzeit im Ergebnis); ältere Versuche bleiben liegen.
- **Nachbar-Setups** (§3.1): mit Kontextfilter wird dasselbe Setup ohne Filter, mit Kerzen-Auslöser dasselbe Setup mit
  `touch` mitgerechnet – jedes mit eigenem Hash, eigenem gezählten Versuch, eigenem Ergebnisordner und eigenem
  Öffnungsstand; der Bericht zeigt beide als „Ohne Kontextfilter" / „Ohne Auslöser". Liegt ein Nachbar-Ergebnis schon
  vor (z. B. `va-edge-touch` als touch-Nachbar von `va-edge-absorption`), bleibt es unverändert.
- **Daten-Fingerabdruck je Setup:** Tagesdateien und Funding der Entwicklung; Open Interest nur für Setups mit `oi_price`.
- **Ein Versuch ist (Setup-Hash, Kern-Revision, Daten):** jeder echte Lauf eines neuen Versuchs schreibt eine Zeile in
  `trials.jsonl` (nur anfügen, Hash-Kette) und den Kettenkopf `setups/TRIALS-HEAD` – **diesen nach jedem Lauf
  committen**. Neue Kern-Revision oder andere Daten → neuer, gezählter Versuch mit Hinweis auf den Vorgänger.
  Ein Zähler, der kürzer ist als der Kopf im Repo, wird verweigert; `lab run` warnt bei uncommittetem Kopf.
  Tests benutzen eigene Pfade (`--trials`, `--head`); solche Läufe werden als „nicht gezählt – Testpfad" markiert,
  den Kopf im Repo dürfen sie nicht anfassen. Mit solchen Pfaden ist ein eigenes `--results` Pflicht; auf echten Daten (erkannt am Inhalt: realpath, gemeinsame Tagesdateien oder Daten-Fingerabdruck aus der echten Kette – also auch über Symlink, Kopie oder Symbol-Teilmenge; die echte Basis kommt aus dem Hauptrepo, nicht aus `OF_RESEARCH_DIR`) rechnen sie nur Versuche, die in der echten Kette schon stehen (Wiederholungen), sonst Exit 6.
- **Wächter:** würde ein vorhandenes Ergebnis desselben Versuchs mit anderen Ereignissen, Tagesreihen oder anderem
  Kurzergebnis überschrieben, oder ist der Ergebnisordner unvollständig/beschädigt, bricht `lab run` mit Exit 5 ab
  (Kern-Revision vergessen? Zum bewussten Neuschreiben den Ordner umbenennen oder entfernen); `packages/core/test/lab-revision.test.ts` friert den
  Ergebnis-Hash je `LAB_CORE_REVISION` ein.
- **Sperre:** ohne `lab unlock` liest das Labor keine Tage ab 2026-09-01; Tage ab 2026-12-01 (Vorwärts-Zeitraum) nie.
- Optionen: `--research DIR`, `--results DIR`, `--trials FILE`, `--head FILE`. Der Kern liegt unter `@orderflow/core/lab`.
- Gleichheit Forschungsbasis ↔ DB an den Gleichheitstagen (§10): `node apps/research/src/main.ts equality --db`
  (Wegwerf-DB, komplett: `scripts/lab-equality-throwaway.sh <data-dir mit raw/>`) oder `… equality --export <datei>`
  (Export der Produktions-DB, nur lesend).
- Golden-Tests (opt-in, `npm run test:golden`): Umzug `computeTpo` alt = neu und Verfälschungstest auf echten Tagen
  des Entwicklungszeitraums (alle Bausteine; OI nur, wenn `oi.jsonl` vorliegt).

## Setup-Labor: Berichtsseite (LAB-3, KONZEPT-DAILY-BIAS §4.2, §15)

Die Ergebnisse von `npm run lab -- run …` im Browser lesen: `lab.html` (eigenes Bundle, Chart-Bundle unverändert),
Endpunkte `GET /api/v1/lab/results[/<setup_hash>[/<versuchsordner>]]` ([`docs/LAB-API.md`](docs/LAB-API.md)). Rein
lesend: die Seite zählt nichts, öffnet nichts und rechnet keine Kennzahl; die API liest die Ergebnisdateien
(Standard wie die CLI: `<Hauptrepo>/data/research`, sonst `OF_LAB_DIR`; Kopf `OF_LAB_HEAD`, Standard
`setups/TRIALS-HEAD`), prüft Hash-Kette, Kettenkopf und die Zuordnung Ordner ↔ Ketteneintrag und zeigt Abweichungen
rot an. Der gesperrte Zeitraum erscheint nur, wenn er laut Kette geöffnet ist. Fehlen die Ergebnisse (Server),
zeigt die Seite „Keine Laborergebnisse vorhanden".

```sh
source ~/.nvm/nvm.sh && nvm use
npm start -w @orderflow/api                                           # API wie gewohnt (Port 8780), liest die Ergebnisse mit
cd apps/web && API_PROXY=http://127.0.0.1:8780 npx vite --port 5174   # dann http://127.0.0.1:5174/lab.html
```

Die API liest `setups/TRIALS-HEAD` **des Checkouts, aus dem sie läuft**: nach dem Merge den Hauptcheckout auf `main`
ziehen (`git pull`), sonst meldet die Seite „Kopf liegt zurück" und zeigt keinen gesperrten Zeitraum. Geprüft wird die
Stimmigkeit von Kette, Ordnern und Summen, nicht die Echtheit der Dateien (keine Prüfsummen in der Kette).

Mit dem gebauten Bundle (`npm run build -w @orderflow/web`) liegt die Seite unter `dist/lab.html`.
Im Chart führt der Menüeintrag „⋯ → Labor – Setup-Ergebnisse" dorthin, zurück „zum Chart".

Ergebnisse für den Server packen (LAB-3b, nur lesend gegenüber den Forschungsdaten): `npm run lab:pack` →
`~/.cache/orderflow-binance/lab-packs/lab-pack-<id>/` (Kette, Kopf, Ergebnisordner laut Kette, `MANIFEST.json`,
`SHA256SUMS`; verweigert bei jeder Unstimmigkeit). Übertragen und umschalten: `deploy/lab.sh push <paket>`
(RUNBOOK). Ein Ereignis ab
2026-06-10 öffnet per Link den Chart zur Einstiegszeit (`?sym=…&tf=1m&at=…`), sofern der Chart dort Daten hat; ältere
Ereignisse nur als Zahlen (LAB-3b).

## Deployment (VPS)

Produktion unter `https://orderflow.rankyhub.com` (öffentlich, ohne Login): Dateien und Skripte in
[`deploy/`](deploy/), Entscheidungen und Server-Bestandsaufnahme in
[`deploy/README.md`](deploy/README.md), Ablauf mit Prüfungen und Rücknahme je Schritt in
[`deploy/RUNBOOK.md`](deploy/RUNBOOK.md). Kurz: DB und API als Docker-Compose-Projekt
`orderflow-binance` (nur `127.0.0.1`), Historie per `pg_dump`/`pg_restore` vom Mac übertragen und
gegen einen Prüfbericht verglichen (`deploy/transfer-db.sh`), Releases auf dem Mac gebaut
(`deploy/build-release.sh`, `deploy/release.sh`), eigene nginx-Site (`deploy/nginx-setup.sh`).
Ziel-Host nur in `deploy/.env.deploy` (git-ignoriert), Secrets nur auf dem Server.

## Konfiguration

Nur über Umgebungsvariablen (`.env`, nie im Repo; Vorlage `.env.example`): `OF_DB_HOST`, `OF_DB_PORT` (Standard 54320), `OF_DB_USER`, `OF_DB_PASSWORD` (Pflicht), `OF_DB_NAME`, `OF_DATA_DIR`, `OF_LOG_LEVEL`. Das Parsen und Validieren liegt rein in `packages/core/src/config.ts`; die Einstiegspunkte laden `.env` per `node --env-file-if-exists=.env`.

## Entscheidungen in P0 (wo das Konzept offen ließ)

- Node 24.22.3 per nvm (Konzept: Node 24 LTS); Python-Pins gelten für 3.12 bis 3.14.
- npm-Workspaces statt pnpm (pnpm nicht installiert); exakte Versionen (`save-exact`), TypeScript 6.0 (typescript-eslint unterstützt TS 7 noch nicht).
- Interne Pakete ohne Build: `.ts`-Quelltext als Export, Node-Type-Stripping, `erasableSyntaxOnly`.
- Zusätzliches Paket `packages/db` (Konzept nennt es nicht), damit `packages/core` frei von I/O bleibt.
- Eigener SQL-Migrationsrunner (up/down) statt Fremdwerkzeug; Reset = Datenbank droppen + neu anlegen (nicht `DROP SCHEMA`, weil die Timescale-Erweiterung im Schema `public` liegt).
- Hypertables ohne Standardindex auf `ts` (`create_default_indexes => false`); der Primärschlüssel deckt die Abfragen ab. Keine Fremdschlüssel von Hypertables auf `symbol` (Kosten je Zeile beim Massen-`COPY`).
- Jahres-Chunks als `365 days` (Timescale rechnet Monats-/Jahresintervalle in feste Tage um).
- `bar_1h`/`bar_1d`: Spalten wie `bar_1m` ohne `source`/`check_state`; `run_max`/`run_min`/`d_from_*` tragen dort die Kompositwerte.
- `raw_file` (PK = relativer Pfad) und `raw_day` (PK `sym_id, kind, day`) aus den Manifestfeldern von §3.1 abgeleitet; `CHECK`-Constraints für Zustände/Arten.
- `day_digest` nutzt die Postgres-Zeilentextform (Zeitzone/Datumsstil an die Funktion gebunden).
- Lokaler DB-Port 54320; Datenbanken `orderflow` (Entwicklung) und `orderflow_test` (Tests).
