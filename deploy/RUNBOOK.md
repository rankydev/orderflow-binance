# Runbook: erster Rollout auf den VPS

Alle Befehle laufen **auf dem Mac** im Repo-Wurzelverzeichnis; die Skripte sprechen den Server per
SSH an (`ssh -o BatchMode=yes`). Ziel-Host: `deploy/.env.deploy` (aus `deploy/env.deploy.example`,
git-ignoriert) oder als erstes Argument `root@<host>`. Begründungen: [`README.md`](README.md).

Gesamtdauer ≈ 45–60 min (davon ≈ 15 min Prüfberichte, Upload ≈ 0,85 GB je nach Leitung). Stand der
Daten: BTCUSDT + ETHUSDT je 167 Tage (2026-06-10…2026-11-23), Migration 0012, Mac-DB 1 255 MB.

## Was unangetastet bleiben muss

Auf dem Server werden **nie** verändert, neu gestartet oder umkonfiguriert:

- Docker-Container `genius-live-app-1` (Projekt `genius-live`, Netz `genius-live_default`)
- `takt-backend.service`, `mongod.service` (127.0.0.1:27017), `pm2-root.service` mit
  `pulsebot-ui` und `pulsebot-bot` (`/opt/pulsebot`)
- nginx-Dateien `nginx.conf`, `sites-available/{default,genius.rankyhub.com,rankyhub.com,rankyhub.com.bak.*,takt.rankyhub.com}`,
  ihre Symlinks, `snippets/{fastcgi-php,snakeoil}.conf`, `/etc/nginx/.htpasswd`
- `/etc/letsencrypt/options-ssl-nginx.conf`, `renewal/{genius.rankyhub.com,rankyhub.com,takt.rankyhub.com}.conf`,
  `renewal-hooks/deploy/takt-reload-nginx`, die vorhandenen Zertifikate
- `/etc/docker/daemon.json` (existiert nicht – bleibt so), `docker.service`/`containerd.service`
  (kein Neustart), `/etc/systemd/journald.conf`, System-Node 20 (`/usr/bin/node`), apt-Pakete
  (**keine Installation**), UFW (bleibt aus)
- die Sites antworten wie vorher: genius `http 308 / https 200`, rankyhub `301 / 401`,
  takt `308 / 401`; unbekannter Host → genius (308 bzw. genius-Zertifikat)

Einzige gemeinsam genutzte Eingriffe: **`systemctl reload nginx`** (sanft, Master-PID bleibt; je
zweimal in Schritt 5, jeweils nach `nginx -t`) und **`docker compose pull`** des Timescale-Images.
`preflight.sh` hält den Zustand fest (Unit-Startzeitpunkte, Restart-Zähler, Container-Startzeit,
pm2-Startzeiten, Ports, SHA256 aller obigen Dateien, Statuscodes von innen und außen),
`postcheck.sh` vergleicht nach jedem Schritt und nach jedem Rollback.

## Schritt 0 – Voraussetzungen (Mac)

```bash
cp deploy/env.deploy.example deploy/.env.deploy && $EDITOR deploy/.env.deploy   # OF_DEPLOY_HOST
git status                       # API-Review abgeschlossen, alles committet
npm run check && npm run test:db # grün
npm run db:migrate && npm run db:status   # Mac-DB auf dem Migrationsstand des Releases (z. B. 0010)
```

- Vor dem Rollout nachziehen (siehe README „Offen"): CSP-Endwert in
  `deploy/nginx/orderflow-binance-headers.conf`, Rate-Limit (Stellschrauben 1/2),
  Health-Port/-Pfad in `compose.prod.yml` und `bin/orderflow-monitor`, `sql/harden-db.sql`.
- Während Schritt 3 **keine** Importe/Migrationen gegen die Mac-DB (andere Agenten anhalten):
  der Pflichtvergleich vergleicht den Dump-Zeitpunkt mit dem späteren Prüfbericht der Quelle.

## Schritt 1 – Preflight (nur lesend, ≈ 30 s)

```bash
BASE=$(deploy/preflight.sh)      # bricht ab, wenn etwas fehlt
```

Prüft: Platte ≥ 15 GB frei, MemAvailable ≥ 3,5 GB, Ports 8780/8781/54320 frei, `nginx -t`,
DNS `orderflow.rankyhub.com` (1.1.1.1) = Server-IP, Uhr synchron, `certbot.timer` aktiv und
Let's-Encrypt-Konto vorhanden, Docker-Version; legt die Baseline der Nachbarn ab.
**Rücknahme:** nichts zu tun.

## Schritt 2 – Grundeinrichtung (≈ 3–5 min, davon Image-Pull)

```bash
deploy/install-server.sh
deploy/postcheck.sh "$BASE" --neighbours-only   # 0 = ok; 1 = Nachbarn verändert → sofort Rücknahme; 4 = Produktionsmarker fehlt; 5 = Marker nicht prüfbar (DB läuft nicht)
```

Ändert (nur eigene Pfade): Benutzer/Gruppe `orderflow` (10001), Verzeichnisse
`/opt|/etc|/var/lib/orderflow-binance`, `/var/www/orderflow-acme`, Secrets `db.env`/`api.env`
(nur wenn fehlend), Units `orderflow-monitor.{service,timer}` (noch nicht aktiv), Pull
`timescale/timescaledb:2.31.2-pg17@sha256:2b09…`, Start `orderflow-db` (nur 127.0.0.1:54320).
Prüfung: Skript zeigt `db ok` + `timescaledb 2.31.2`.
**Rücknahme:** `docker compose -p orderflow-binance -f /opt/orderflow-binance/compose.prod.yml --env-file /opt/orderflow-binance/.env down -v`,
`rm -rf /opt/orderflow-binance /etc/orderflow-binance /var/lib/orderflow-binance /var/www/orderflow-acme /etc/systemd/system/orderflow-monitor.*`,
`systemctl daemon-reload`, `userdel orderflow`, `docker image rm timescale/timescaledb:2.31.2-pg17`.
Danach `deploy/postcheck.sh "$BASE" --uninstalled` (nur Nachbarn; bricht mit Exit 5 ab, solange
`/opt/orderflow-binance` oder der Container `orderflow-db` noch existieren).

## Schritt 3 – Datenbank übertragen (≈ 15–25 min)

```bash
deploy/transfer-db.sh
```

1/7 Snapshot exportieren + Dump im Snapshot (lokal ≈ 3 s, ≈ 850 MB, 543 Dateien) · 2/7 Rolleneinstellungen + SHA256SUMS · 3/7 Prüfbericht Quelle
im selben Snapshot (Hintergrund, ≈ 6 min; Jobs/Importe auf dem Mac stören den Vergleich nicht) · 4/7 rsync + `sha256sum -c` auf dem Server · 5/7 Restore (≈ 15–30 s) +
ANALYZE + Prüfbericht Ziel (≈ 8–12 min auf 2 vCPU, lokal 5,5 min; Columnstore-Policies des Ziels sind währenddessen angehalten
und danach wieder aktiv, `jobsched|`-Zeilen vergleichen den Zustand) · **6/7 Pflichtvergleich – bei Abweichung Abbruch mit Exit 1,
weiter erst nach Klärung** · 7/7 Härtung (`harden-db.sql`: PUBLIC ohne CONNECT/TEMP) und Löschen
der Dumps auf beiden Seiten.
Prüfung: Ausgabe `Prüfberichte identisch`, `digest|days=334|match=334|mismatch=0`, `grant|of_api|tables=23|select=16|write=0|…` (ab Quelle 0013 zusätzlich `role|of_recorder|…`,
`grant|of_recorder|…`, `grant_write|of_recorder|…`).
**Rücknahme / Wiederholung:** API stoppen (falls schon gestartet), ebenso Recorder und
Book-Recorder (`deploy/recorder.sh stop`, `deploy/book.sh stop`; `restore-db.sh --replace`
verweigert sonst) und `deploy/transfer-db.sh --replace` (DROP/CREATE der Ziel-DB, dann alles erneut), oder Volume
löschen: `… down -v` und Schritt 2 erneut. Danach `deploy/postcheck.sh "$BASE" --neighbours-only`.

**Daten später ergänzen** (neue Tage/Symbole vom Mac, solange es auf dem VPS keinen Importer gibt):
derzeit nur über `--replace`, also API (und Recorder, Book-Recorder) stoppen → Ziel-DB ersetzen → Prüfbericht → API starten;
≈ 20–25 min ohne API (die Web-Seite zeigt solange Fehler/Retry). Spätere Verbesserung ohne
Ausfall: in eine zweite Datenbank (`orderflow_next`) restaurieren, prüfen, dann per
`ALTER DATABASE … RENAME` tauschen (kurzer API-Neustart) oder Teilübertragung nach KONZEPT §2.3.

## Schritt 4 – Release bauen und ausrollen (Bau ≈ 1–5 min, Rollout ≈ 2 min)

```bash
ID=$(deploy/build-release.sh)    # aus `git archive HEAD` (nie aus dem Arbeitsbaum): Web-Bundle + API-Image linux/amd64
deploy/release.sh "$ID"          # ausstehende Migrationen? → nach Prüfung: deploy/release.sh "$ID" --migrate <genaue Liste>
```

Upload, `sha256sum -c`, `docker load`, Migrationsstand (nach Schritt 3: nichts ausstehend),
Passwort der Rolle `of_api` aus `api.env`, `.env` → `OF_RELEASE=$ID`, `up -d --wait api`
(scheitert der Healthcheck: automatisch zurück auf das vorige Release bzw. API gestoppt),
Symlink `current` atomar, Rauchtest `127.0.0.1:8780/api/v1/symbols` = 200.
Enthält ein Release Migrationen, die (noch) nicht angewendet werden sollen, und verträgt seine API
das alte Schema (vorher am Code prüfen), dann ausdrücklich
`deploy/release.sh "$ID" --allow-pending-migrations 0013,0014`: es wird nichts migriert, und das
Release bricht ab, wenn die ausstehenden Migrationen nicht genau der Liste entsprechen (nicht
zusammen mit `--migrate`).
**Rücknahme:** `deploy/release.sh --rollback` (vorige ID: Image + Web) bzw. beim ersten Release
`… stop api`. Danach `deploy/postcheck.sh "$BASE" --neighbours-only`.

### Was `release.sh`, `install-server.sh` und `recorder.sh` tatsächlich tun (gilt für jedes Release)

| Skript                   | überträgt                                                                                                                                                                                         | erstellt neu / startet                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `install-server.sh`      | `compose.prod.yml`, `sql/*.sql`, `bin/{restore-db.sh,orderflow-monitor,hot-chunks.sh,recorder-ctl.sh,book-ctl.sh,lab-ctl.sh,orderflow-refill,db-ctl.sh}`, systemd-Units (aus dem **Arbeitsbaum**) | nur `up -d --wait db`, bei vorhandener DB mit `--no-recreate`: eine geänderte db-Konfiguration wird **nicht** angewendet (Hinweis „db-Konfiguration … geändert"), dafür `deploy/db.sh apply` (Abschnitt „DB-Limits anheben"). API und Recorder laufen mit ihrer alten Konfiguration weiter, bis sie neu erstellt werden                                                                                                                            |
| `release.sh <id>`        | **nur** `releases/<id>/` (Image, Web, RELEASE) – **nicht** `compose.prod.yml`, `sql/`, `bin/`                                                                                                     | `up -d --wait api`: neu erstellt, wenn sich das Image (`OF_RELEASE`) oder die Konfiguration des Dienstes in der **Server**-`compose.prod.yml` (samt env-Dateien) geändert hat, sonst bleibt sie unberührt. **Läuft** der Recorder, ebenso `--profile recorder up -d recorder` (neues Image ⇒ immer neu erstellt, bis zu 10 min Warten auf „healthy"); ein angehaltener Recorder bleibt stehen. Ziel-Image ohne Recorder ⇒ Recorder wird angehalten |
| `release.sh <id>` erneut | wie oben (gleiche ID)                                                                                                                                                                             | API und laufender Recorder werden **nur** neu erstellt, wenn sich seitdem die Server-`compose.prod.yml` (z. B. durch `install-server.sh`) oder eine env-Datei geändert hat – dann beide (Rückfrage nur, wenn dabei die Finalisierung fällig ist, siehe unten)                                                                                                                                                                                      |
| `release.sh --rollback`  | nichts                                                                                                                                                                                            | wie `release.sh` mit der vorigen ID (API und laufender Recorder auf das vorige Image); `compose.prod.yml` bleibt die aktuelle Server-Fassung                                                                                                                                                                                                                                                                                                       |
| `recorder.sh stop`       | nichts                                                                                                                                                                                            | `stop recorder` (Container bleibt) + Haltemarke                                                                                                                                                                                                                                                                                                                                                                                                    |
| `recorder.sh start`      | nichts                                                                                                                                                                                            | `--profile recorder up -d recorder`: neu erstellt, wenn Image (`OF_RELEASE` in `.env`) oder Konfiguration abweichen, sonst wird der vorhandene Container nur gestartet; wartet bis „healthy". Vorher (wie jeder Importer-Aufruf und `book.sh verify/oi-import/funding-import`) `db-ctl.sh guard`: Abbruch, solange die db-Konfiguration abweicht                                                                                                   |

Folgen:

- **Ändert ein Release `compose.prod.yml`** (neue Variablen, Limits, Dienste): zuerst
  `deploy/install-server.sh`, dann `deploy/release.sh "$ID"`. Umgekehrt startet die API mit dem neuen
  Image, aber der alten Konfiguration (so beim Rollout von Etappe 1 geschehen: `/api/v1/live` → 503
  „nicht eingerichtet", ein zweiter Neustart von API und Recorder nötig). `release.sh` vergleicht
  deshalb vor jedem schreibenden Schritt die Prüfsumme der Server-Datei mit `deploy/compose.prod.yml`
  und **bricht ab**, wenn sie abweichen („erst install-server.sh"); `OF_ALLOW_COMPOSE_DIFF=1`
  übergeht das bewusst (z. B. nach `OF_LIVE: '0'` von Hand auf dem Server). Abweichende
  `sql/`-/`bin/`-Dateien meldet es nur als Warnung; beim Rollback ist auch die Compose-Abweichung
  nur eine Warnung. Zusätzlich warnt es, wenn `deploy/compose.prod.yml` im Arbeitsbaum nicht dem
  Release-Commit entspricht (`install-server.sh` überträgt den Arbeitsbaum, nicht den Commit).
- **Der Recorder wird vom Release selbst umgestellt**, wenn er läuft – ein `recorder.sh stop` +
  `start` danach ist unnötig (und wäre ein zweiter Neustart). Wer den Zeitpunkt selbst wählen will:
  vorher `deploy/recorder.sh stop`, Release, dann `deploy/recorder.sh start`.
- **Finalisierungsfenster:** ein Neustart des Recorders während der Finalisierung bricht sie ab
  (nächster Durchgang beginnt von vorn). Fällig ist sie ab 06:00 UTC des Folgetags, bis der Tag
  final ist (`deploy/recorder.sh health` → `lastFinalisedDay`; nach einem Neustart erst nach der
  nächsten Finalisierung gesetzt, maßgeblich ist `data_day.state`). `release.sh` prüft das vorab
  (nur lesend: Recorder-Image/Konfigurations-Hash gegen das Ziel; je vom Recorder aufgezeichnetem
  Symbol – `OF_RECORDER_SYMBOLS` des Containers, sonst alle – jeder Tag nach dem letzten finalen bis
  gestern, höchstens 14 Tage, auch ohne `data_day`-Zeile, wenn der Recorder ganz aus war) und
  verlangt eine Bestätigung (`OF_YES=1` überspringt sie), wenn es den laufenden Recorder in diesem
  Fenster neu erstellen würde oder die Prüfung scheitert. Weil zwischen Prüfung und Umstellen Upload
  und `docker load` liegen, gilt ein Tag schon ab 05:30 UTC des Folgetags als fällig (30 min Marge);
  dauert der Upload länger, um 05:xx nicht starten. Mit `OF_RECORDER_FINALISE=0` im Container
  entfällt die Rückfrage.

## Schritt 5 – nginx und TLS (≈ 2 min)

```bash
deploy/nginx-setup.sh
```

Installiert `conf.d/orderflow-binance.conf`, `snippets/orderflow-binance-{headers,proxy}.conf`, ACME-Webroot;
Phase 1 (nur ohne Zertifikat): Bootstrap-Site (nur Port 80, ACME) → `nginx -t` → reload →
Probe-Datei über die öffentliche Adresse = 200 → `certbot certonly --account <id> --webroot …`
(das eine Produktionskonto, das die Renewal-Dateien der Nachbarn nutzen; daneben existiert ein
Staging-Konto, ohne `--account` könnte certbot nachfragen; Deploy-Hook nur für diese Lineage); Phase 2: endgültige Site → `nginx -t` → reload.
Schlägt `nginx -t` fehl, nimmt das Skript die eigenen Dateien zurück und lädt **nicht** neu.
Liefert die Challenge-Probe (bis 15 Versuche à ≤ 3 s, verlangt wird der Inhalt der Probe-Datei,
nicht nur Status 200) nicht das Erwartete, bricht das Skript **vor certbot** ab (keine
fehlgeschlagene Let's-Encrypt-Validierung): die Bootstrap-Site (nur Port 80/ACME, alles andere 404)
bleibt aktiv, `conf.d`/Snippets bleiben installiert, Staging- und Backup-Verzeichnis werden
gelöscht. Danach Ursache klären und das Skript erneut starten (idempotent) oder mit
`deploy/nginx-setup.sh --rollback` alles Eigene entfernen; `--rollback` bricht mit Exit 1 ab,
wenn `nginx -t` danach fehlschlägt, und lädt dann nicht neu.
Prüfung (Skript, von innen und vom Mac): `http://` → 308, `https://` → 200,
`/api/v1/symbols` → 200, `/api/v1/health` → 404.
Der Symlink heißt `sites-enabled/zz-orderflow.rankyhub.com`: er sortiert immer zuletzt, unsere
Site wird auf keinem Socket (80, [::]:80, 443, [::]:443) Standardserver; genius bleibt es überall
(Snapshot prüft IPv4 und IPv6, mit und ohne SNI).
Erneuerung testen – **nur** mit Namen, sonst laufen die Hooks der Nachbarn und nginx lädt neu:
`certbot renew --dry-run --cert-name orderflow.rankyhub.com` (Staging; erzeugt ggf. kein neues
Konto, weil das Staging-Konto existiert).
**Rücknahme:** `deploy/nginx-setup.sh --rollback` (entfernt die eigenen Dateien, `nginx -t`,
reload); Zertifikat ggf. `certbot delete --cert-name orderflow.rankyhub.com`.

## Schritt 6 – Monitoring (≈ 1 min)

```bash
deploy/install-server.sh --enable-monitor     # idempotent; schaltet orderflow-monitor.timer ein
```

Prüfung: letzte Journal-Zeile `orderflow healthy (…)`;
`journalctl -u orderflow-monitor.service -f`.
**Rücknahme:** `systemctl disable --now orderflow-monitor.timer`.

## Schritt 7 – Abschlussprüfung (nur lesend)

```bash
deploy/postcheck.sh "$BASE"
```

Exit 0 = alles gut, 1 = Nachbarn verändert (sofort prüfen/zurücknehmen), 3 = Nachbarn unverändert,
eigene Site nicht wie erwartet, 4 = Datenbank ohne Produktionsmarker (`install-server.sh` setzt ihn),
5 = Marker nicht prüfbar (DB-Container fehlt oder Abfrage fehlgeschlagen). Muss bestehen: Nachbarn identisch zur Baseline (Units ohne Neustart, genius-Container gleiche
Startzeit, pm2 ohne Neustart, Ports, Dateien, Statuscodes innen/außen, Standardserver genius),
eigene Site 308/200/200/404, keine Diagnose-Header, keine nginx-Version, alle eigenen Ports nur
auf 127.0.0.1. Danach im Browser `https://orderflow.rankyhub.com/` öffnen (Konsole ohne
CSP-Fehler, Kacheln laden, kein 429 beim Schwenken).

## Später: Recorder-Rollout (Migration 0013 auf einen bei 0012 übertragenen Server) – vorbereitet, nicht ausgeführt

Der Server wurde am 2026-11-25 bei Migration 0012 übertragen; es gibt dort **keine** Rolle
`of_recorder`. Ein Release ab 0013 mit `deploy/release.sh <id> --migrate 0013,…` wendet 0013 über den
ops-Container als `of_admin` an:

- `CREATE ROLE of_recorder` steht in der Migration unter `IF NOT EXISTS` – kein Konflikt mit
  `roles-source.sql`. Achtung: Rollen gelten clusterweit, und auf dem Mac existiert `of_recorder`
  bereits, auch solange `orderflow` noch bei 0012 war. Ein Transfer legt die Rolle dann auf dem
  Server mit LOGIN, aber ohne CONNECT, ohne Passwort und ohne Tabellenrechte an – harmlos (sie kann
  sich nicht anmelden); die Migration ergänzt später Rechte und CONNECT.
- `transfer-db.sh --replace`, wenn die Quell-Cluster die Rolle **nicht** hat, der Server aber
  schon: der Pflichtvergleich bricht laut ab (`role|of_recorder`-Zeile nur auf dem Ziel); dann
  die Lage klären (Rolle auf dem Server bewusst löschen oder auf der Quelle anlegen), nicht
  übergehen.
- `GRANT CONNECT ON DATABASE orderflow TO of_recorder` aus der Migration ist nach der Härtung
  nötig und ausreichend (PUBLIC hat kein CONNECT mehr); TEMPORARY bekommt die Rolle nicht.
  Danach `harden-db.sql` erneut ausführen (idempotent; prüft beide Rollen):
  `docker exec -i orderflow-db psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d orderflow < /opt/orderflow-binance/sql/harden-db.sql`.
- Passwort: wie bei der API nur auf dem Server, z. B. `/etc/orderflow-binance/recorder.env`
  (0600, `openssl rand`), gesetzt mit einem Werkzeug analog `api-role-password.ts` (SCRAM-Verifier
  im Client). **Offen, hängt vom Backend ab:** Name der Variablen und des Werkzeugs (es gibt noch
  keins), ob der Recorder als eigener Compose-Dienst (gleiches Image, `apps/recorder` müsste dann
  ins Image) oder als systemd-Unit läuft, und ob eine SECURITY-DEFINER-Funktion bzw.
  Default-Privilegien für `of_recorder` dazukommen (der Prüfbericht vergleicht Tabellenrechte,
  Schreibliste und Ausführungsrechte; Default-ACLs als `default_acl|`-Zeilen).
- **0013–0016 gehören zusammen:** alle müssen angewendet sein, bevor ein neuer Importer oder
  der Recorder läuft (ohne 0014 scheitert eine Chunk-Konvertierung jetzt laut). 0014 setzt
  `recompress: false` auf den Columnstore-Policies, legt die SECURITY-DEFINER-Funktion
  `of_recompress_chunk(regclass)` (Eigentümer `of_admin`, EXECUTE nur für `of_recorder`) an und
  gibt `of_recorder` per Default-Privileg SELECT auf künftige Tabellen. Lokal geprüft: 0013 + 0014
  auf einer bei 0012 übertragenen und gehärteten DB angewendet → `of_recorder` hat danach CONNECT
  nur auf `orderflow`, kein TEMPORARY; `harden-db.sql` erneut ausführen ändert daran nichts.
- **Rohdaten-Fenster des Recorders:** Löschen alter Rohdateien (`OF_RAW_KEEP_DAYS > 0`) verlangt
  die Markierungsdatei `<OF_DATA_DIR>/raw/binance-vision/.of-recorder-raw-cache` und verweigert
  Verzeichnisse mit Monatsdateien. Auf dem VPS die Markierung **vor** `OF_RAW_KEEP_DAYS=14`
  anlegen; im Import-Archiv auf dem Mac darf sie **nie** existieren.
- **Finalisierung schlägt fehl** (Health `finaliseAlert` / `finaliseFailures`, Monitor „finalise
  failing", Log `finalise failed` bzw. `FINALISE ALERT`): Die Finalisierung läuft in einem
  Kindprozess (Heap `OF_FINALISE_HEAP_MB`, Standard 512); ein Fehler oder Speicherabbruch beendet
  nur das Kind, der Live-Betrieb läuft weiter, der Tag bleibt provisorisch und wird nach 15, 30,
  60 … höchstens 360 min erneut versucht – auch über Neustarts (`/data/live/.finalise-state.json`;
  endet der ganze Prozess während eines Versuchs, zählt der nächste Start ihn als Fehlschlag).
  Abhilfe ohne Warten: den Tag mit dem Importer finalisieren,
  `deploy/recorder.sh catchup import --symbol <SYM> --from <TAG> --to <TAG> --db --online`
  (gleiches Tagesergebnis; es entsteht nur keine `recorder_quality`-Zeile für diesen Tag). Vorfall
  2026-12-04 (vor diesem Mechanismus): Vergleich live ↔ offiziell hielt alle fp_1m-Zeilen des
  Tages als Strings (BTC 2026-12-03: ≈ 1 GB Heap) → Heap-Abbruch → Neustartschleife.
  - `OF_FINALISE_HEAP_MB` begrenzt nur den V8-Heap des Kindes, nicht seinen RSS (Typed Arrays,
    ZIP-Puffer; BTC 2026-12-03 ≈ 0,3–0,5 GB). Den deckt `mem_limit` des Recorders (vorübergehend
    2048m). Bei Speichermangel im Container trifft der OOM-Killer in der Regel das Kind (es setzt
    `oom_score_adj` 1000), aber nur solange RSS(Recorder) − RSS(Kind) < 0,3 · `mem_limit` ist
    (Kernel-Regel Punkte = RSS + adj/1000 · Limit; bei 2048m < ≈ 614 MB; im Container bestätigt).
    Ist der Recorder größer, trifft es ihn (Neustart; der Versuch zählt dann über die Marke als
    Fehlschlag). `oom_score_adj` des Containers bleibt 700 (Reihenfolge am Host). **Folgepunkt:**
    LiveDays abgeschlossener, noch nicht finaler Tage aus dem Speicher freigeben (der Recorder wächst
    sonst je offenem Tag um 130–300 MB). Ein Versuch hat ein Zeitlimit
    (`OF_FINALISE_TIMEOUT_MIN`, Standard 90): danach SIGKILL, Fehlschlag mit Abstand.
  - Ein Beenden des Recorders (SIGTERM, Release, `recorder.sh stop`) während eines Versuchs bricht
    ihn ab, ohne ihn als Fehlschlag zu zählen (kein Alarm, kein Abstand). Der Recorder wartet dabei
    höchstens 10 s, bis das Kind beendet ist (`stop_grace_period` 120 s), erst dann endet er: das
    beendete Kind schließt seine Sockets, Postgres sieht das Verbindungsende und rollt die offene
    Transaktion zurück, die Importer-Sperre wird frei. Endet der Container, bevor das Kind beendet
    ist (> 10 s, SIGKILL des Containers), kann die Sitzung verwaist stehen bleiben („active /
    ClientRead", hält Sperre, Transaktion und einen der 4 Plätze von of_recorder) – bis TCP-Keepalive
    sie nach ≈ 2 h beendet. Prüfen: `SELECT pid, application_name, state, wait_event,
now() - xact_start FROM pg_stat_activity WHERE usename = 'of_recorder'` (normal ≤ 3; eine
    `orderflow-db-tools`-Sitzung ohne laufendes Kind ist verwaist); Abhilfe gezielt
    `SELECT pg_terminate_backend(<pid>)` als of_admin. Hält die Sperre über 30 min an, meldet Health
    `finaliseLockBusy` und `finaliseAlert` („Importer-Sperre seit … min belegt").
  - **Rückweg eines Releases mit diesem Mechanismus (Reihenfolge wichtig):** `release.sh --rollback`
    setzt nur das Image zurück; `compose.prod.yml` bleibt die Server-Fassung, und die hat nach
    `install-server.sh` `OF_RECORDER_FINALISE: '1'`. Ein älteres Image (vor dem Vorfall 2026-12-04)
    finalisiert große Tage im Prozess und fiele sofort wieder in die Neustartschleife. Daher zuerst
    am Server `OF_RECORDER_FINALISE: '0'` setzen und den Recorder neu erstellen, erst danach
    zurückrollen:
    1. `ssh <host> "sed -i \"s/^\( *OF_RECORDER_FINALISE:\) '1'/\1 '0'/\" /opt/orderflow-binance/compose.prod.yml && grep -n OF_RECORDER_FINALISE /opt/orderflow-binance/compose.prod.yml"`
       (erwartet `OF_RECORDER_FINALISE: '0'`)
    2. `deploy/recorder.sh start 15` (erstellt den Recorder mit der geänderten Konfiguration neu;
       oft reicht das schon: neuer Code, nur ohne Finalisierung)
    3. nur wenn der neue Code selbst das Problem ist: `deploy/release.sh --rollback` (die
       compose-Abweichung meldet die Vorprüfung als Warnung und fährt fort; hier gewollt)
    4. offene Tage dann per `deploy/recorder.sh catchup import …` (siehe oben) finalisieren; das
       nächste `install-server.sh` setzt den Wert wieder auf `'1'`.
- `transfer-db.sh` funktioniert für Quellen bei 0012, 0013 und 0014 (lokal getestet), ein erneuter
  Transfer (`--replace`) nach dem Recorder-Start würde aber Live-Daten des VPS überschreiben – dann
  nicht mehr ohne Abstimmung verwenden.

### Recorder-Rollout: geordnete Befehlsliste (erst nach bestandener lokaler 25-h-Abnahme)

Abnahme = `apps/recorder/test/acceptance.test.ts` (1, 2, 6, 7; in `npm test`) und
`apps/recorder/scripts/acceptance-live.ts` gegen den laufenden Recorder: `api` (3), `finalise` (4),
`soak` (5; „höchstens 5 min am Stück ungesund" zählt erst ab dem ersten gesunden Zustand, die
Start-Nachholphase nicht) und `restart` (8): **Neustart spät am Tag mit voller Tages-Spool bleibt
unter dem Heap-Limit** – nach 18:00 UTC den Recorder mit `NODE_OPTIONS=--max-old-space-size=896`
(wie `compose.prod.yml`) neu starten und sofort
`node apps/recorder/scripts/acceptance-live.ts restart --pid <neue PID> --spool-dir <OF_SPOOL_DIR>`
ausführen (für einen lokalen Container `--container <name>` statt `--pid`, Health per `--health`);
verlangt ≥ 18 Stundendateien je Symbol, kein Abbruch/OOM-Kill bis „healthy" (≤ 30 min) und
Speicherspitze < 1 200 MB (mit `--pid` RSS des Prozesses; mit `--container` die Speicherbelegung der
cgroup laut `docker stats` – kein RSS, enthält auch Page-Cache, ist also eher höher). Auf dem VPS (Health nur im Compose-Netz) entspricht dem ein
`deploy/recorder.sh stop` + `start` nach 18:00 UTC und danach
`docker inspect -f '{{.RestartCount}} {{.State.OOMKilled}}' orderflow-recorder` = `0 false`.

Ausgangslage: Ein Messskript hat am 2026-11-24 auf dem Mac **alle** Chunks komprimiert, auch noch
offene. Der Transfer überträgt den Komprimierungszustand 1:1 (`chunkrange|`-Zeilen); der VPS hat
diese offenen komprimierten Chunks also sehr wahrscheinlich auch – harmlos, solange niemand
schreibt. Live-Minuten in einen solchen Chunk machten ihn dauerhaft teilweise komprimiert, daher
wird vor dem Recorder repariert.

Alle Befehle vom Mac aus einer **sauberen Arbeitskopie des freigegebenen Commits**
(`git worktree add --detach <dir> <commit>`, `deploy/.env.deploy` hineinkopieren). „Freigabe"
= schreibender Schritt, je eine Bestätigung; alle anderen sind nur lesend.

| #   | Befehl                                                                                                                                                                               | Freigabe | Erwartete Ausgabe / Abbruchkriterium                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `BASE=$(deploy/preflight.sh)` (prüft u. a. python3 ≥ 3.7 auf dem Server)                                                                                                             | –        | „Preflight bestanden"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 2   | `deploy/install-server.sh`                                                                                                                                                           | 1        | installiert Compose-Datei (neue Dienste `importer`, `recorder` in Profilen – nichts startet; API bekommt `OF_API_RECORDER_EVENTS_URL=http://recorder:7701/events`, wirksam beim API-Neustart in Schritt 4), SQL, `bin/` (u. a. `recorder-ctl.sh`, `hot-chunks.sh`, der erweiterte `orderflow-monitor`), Units; erzeugt `recorder.env` („recorder.env erzeugt"); setzt den **Produktionsmarker** `COMMENT ON DATABASE orderflow IS 'orderflow:production'` (erstmals auf diesem Server); „db ok", „timescaledb 2.31.2". Danach `deploy/postcheck.sh "$BASE" --neighbours-only`                                                                                                                                                      |
| 3   | `ID=$(deploy/build-release.sh <commit>)`                                                                                                                                             | – (Mac)  | Release mit Migrationen bis 0016 und `apps/recorder`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 4   | `deploy/release.sh "$ID" --migrate 0013,0014,0015,0016`                                                                                                                              | 2        | Vorprüfung: Server-`compose.prod.yml` = Arbeitsbaum (sonst Abbruch – Schritt 2 fehlt); vor allem anderen: Produktionsmarker vorhanden (sonst Abbruch) und Härtung vor den Migrationen; Status: 0001–0012 `angewendet`, ausstehend muss **genau** die `--migrate`-Liste sein (sonst Abbruch und klären); `up 0013…0016`; Härtung mit `dbpriv\|orderflow\|of_recorder_connect=true\|…_temp=false\|…_create=false` und `prodmarker\|true`; „Passwort der Rolle of_api …", „… of_recorder gesetzt" (ab Schema 0013 Pflicht: fehlen `recorder.env` oder das Werkzeug, bricht das Release ab); API healthy (≈ 60 s 503 beim Katalogladen möglich); `current →` neue ID; Recorder **startet nicht**. Danach Postcheck `--neighbours-only` |
| 5   | `deploy/recorder.sh prepare`                                                                                                                                                         | 3        | Datenverzeichnis `/var/lib/orderflow-binance/data` (UID 10001) und Rohdaten-Markierung                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 6   | `deploy/recorder.sh hot` und `deploy/recorder.sh repair-dry`                                                                                                                         | –        | Liste offener komprimierter Chunks; prüfen (nur Chunks mit Ende > jetzt − 3 Tage)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 7   | `deploy/recorder.sh report vor-reparatur`                                                                                                                                            | –        | Prüfbericht lokal gespeichert; kein Transfer und keine Reparatur gleichzeitig                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 8   | `deploy/recorder.sh repair`                                                                                                                                                          | 4        | „Rowstore: … Sperre gehalten … ms" je Chunk; verweigert bei laufenden Admin-/psql-/Dump-Sitzungen (einmalige Vorprüfung; der Importer prüft vor jedem Chunk erneut offene Transaktionen). Verweigert sie wegen der kurzen psql-Abfrage des Monitors (alle 5 min), einfach wiederholen. Die API bleibt an; kurze 503 möglich (API `lock_timeout` 1 s, 3 Wiederholungen)                                                                                                                                                                                                                                                                                                                                                             |
| 9   | `deploy/recorder.sh require-zero`                                                                                                                                                    | –        | „repair-open-chunks: 0 Chunks gefunden", `hot_count\|0` (sonst nicht weiter)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 10  | `deploy/recorder.sh report nach-reparatur`, dann `diff <(grep -E '^(digest\|data_day)\|' …/report-vor-reparatur.txt) <(grep -E '^(digest\|data_day)\|' …/report-nach-reparatur.txt)` | –        | identisch (nur diese Zeilen vergleichen; `chunkrange\|…\|true→false` und `info\|` dürfen sich ändern)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 11  | `deploy/recorder.sh catchup-range 2026-11-24 <gestern>`                                                                                                                              | 5        | lädt aggTrades + Klines beider Symbole und importiert `--db --online`; nach 07:30 UTC starten (Tagesdatei erscheint ≈ 07:21 UTC); je Tag „state=final_ok … db=match". Ist eine Tagesdatei noch nicht veröffentlicht, bricht der Lauf ab (bereits importierte Tage bleiben, sie sind fertig); später einfach erneut starten – idempotent (fertige Tage: `UNCHANGED`)                                                                                                                                                                                                                                                                                                                                                                |
| 12  | `deploy/recorder.sh start`                                                                                                                                                           | 6        | prüft zuerst selbst „keine offenen komprimierten Chunks" (wie Schritt 9, sonst Abbruch ohne Start), startet `orderflow-recorder` und wartet bis „healthy" (≤ 150 min): REST-Nachholen seit 00:00 UTC für beide Symbole, gemessen ≈ 7 Daten-Minuten je Symbol und Minute bei 600 Gewicht/min → Start um 08:00 UTC (8 h Rückstand) ≈ 70 min; daher Schritt 11 direkt nach 07:30 UTC und Schritt 12 sofort danach                                                                                                                                                                                                                                                                                                                     |
| 13  | `deploy/recorder.sh health`                                                                                                                                                          | –        | `healthy:true`, `hotCompressedChunks:0`, `partialChunkAlert:false`, `postCommitErrors:0`, beide Symbole `lastTradeAgeMs` < 120 000                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 14  | `deploy/postcheck.sh "$BASE"`                                                                                                                                                        | –        | Exit 0; Recorder „running healthy", kein veröffentlichter Port, auf dem Host lauscht nichts auf 7701; API-Status-Listener zeigt `recorderEvents.connected:true`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

Monitor: Nach Schritt 2 prüft `orderflow-monitor` auch offene komprimierte Chunks und meldet bis
Schritt 9 „hot compressed chunks: N" (erwartet); nach Schritt 12 zusätzlich Recorder-Health
(nicht healthy, offene Chunks, Alarm zu teilweise komprimierten Chunks, Fehler nach der
Finalisierung, Spool aus). Weiterhin nur Journal, bis eine healthchecks.io-URL hinterlegt ist. Ein mit `recorder.sh stop`
angehaltener Recorder hinterlässt `/opt/orderflow-binance/recorder.stopped`; der Monitor meldet ihn
dann als Hinweis – nur solange der Container seit spätestens 30 s nach der Marke steht (sonst ist
die Marke veraltet und es gibt Alarm) und höchstens 24 h (`OF_RECORDER_STOP_MAX_H`), danach Alarm:
nach einem Tag sind die Live-Daten nur noch über die Tagesdatei zu holen, REST-Lücken über 48 h
sind verloren. Der Postcheck akzeptiert einen angehaltenen Recorder ebenfalls nur mit gültiger
Marke. Den Produktionsmarker der Datenbank verlangt er in jedem Modus, auch mit
`--neighbours-only` (Exit 4, wenn er fehlt; Schritt 2 setzt ihn). Ein nie gestarteter Container
zählt nie als bewusst angehalten; ist der Recorder-Container ganz entfernt, obwohl schon Spool-Daten
existieren, meldet der Monitor Alarm (außer mit einer Haltemarke jünger als 24 h).

**Neustart mit Lücke in der Spool** (z. B. gekürzter Frame nach einem Absturz): der Recorder füllt
die fehlenden aggIds beim Einspielen gezielt per REST (höchstens 5 Seiten à 1 000 IDs). Die
nachgeholten Zeilen landen **nicht** in der Spool – jeder weitere Neustart füllt dieselbe Lücke
erneut (solange der Tag nicht final ist). Das Füllen wird übersprungen, wenn das REST-Budget nicht
binnen 5 s frei ist (z. B. nach 429/418 des vorigen Symbols; sonst hinge der Start die ganze
Sperrzeit ohne WS und Health) oder es insgesamt länger als 30 s dauern würde; dann endet das
Einspielen an der Lücke (Puffer verworfen, Log `spool replay stopped at gap`), und die normale
Nachholschleife holt ab der erwarteten ID per REST nach. Liegt die Lücke außerhalb des
48-h-Fensters von Binance, greift die gewöhnliche Lückenbehandlung (Tag eingefroren, bis die
Finalisierung ihn aus der Tagesdatei ersetzt).

**Rücknahme je Schritt:**

- 12–13: `deploy/recorder.sh stop` (Container und Daten bleiben; Neustart mit `start`).
- 11: nichts zurückzunehmen (normale finale Tage; ein erneuter Lauf ist idempotent).
- 8: nicht nötig (Rowstore ist für offene Chunks der richtige Zustand; die Policy komprimiert sie
  nach Ablauf der Frist).
- 4: `deploy/release.sh --rollback` (voriges Release: Image + Web). Die Migrationen 0013–0016
  bleiben (additiv; `down` verweigert eine Datenbank mit Produktionsmarker). Lokal geprüft: die
  API von ba55a90 (= Code des derzeit laufenden 0749081) läuft gegen ein Schema bei 0016 –
  Health, `/symbols`, `/bars` (auch `stats=1`), `/profile`, `/profiles/daily`, `/quality` = 200,
  auch mit vom Recorder geschriebenen Tagen. Schlimmstenfall: Neuübertragung der DB
  (`transfer-db.sh --replace`) – nur vor dem Recorder-Start, sonst gingen Live-Daten verloren.
- 2: `install-server.sh` ist idempotent; die neuen Compose-Dienste starten nie von selbst.

**Harte Regel:** `repair-open-chunks` nie parallel zu `transfer-db.sh` oder einem
`verify-db.sql`-Bericht. `convert_to_rowstore` ist für ältere Snapshots nicht MVCC-sicher: eine
REPEATABLE-READ-Transaktion, die den Chunk noch nicht berührt hat, sähe ihn leer – der
Pflichtvergleich schlüge dann laut fehl (falsche Zeilenzahlen/Digests).

**Transfer und offene Chunks:** `transfer-db.sh`/`restore-db.sh` komprimieren selbst nie. Sie
übertragen den Zustand der Quelle, halten die Columnstore-Policies während des Prüfberichts an
(`alter_job … scheduled => false`) und schalten sie danach wieder ein. Die Policies vergleichen
in TimescaleDB 2.31 mit `range_end` und komprimieren offene Chunks nicht (0015/0016 verschärfen
die Frist auf 4 Tage); bei einem Server vor 0014 steht `recompress` noch auf true, was ohne
Schreibzugriffe dort nichts bewirkt. Wer offene komprimierte Chunks auf dem Server vermeiden will,
repariert die Quelle (Mac) vor dem Transfer oder den Server danach (Abschnitt oben).
`verify-db.sql` meldet die Zahl als `info|hot_compressed_chunks|…` (nur informativ: sie hängt von
der Uhrzeit ab; die harte Prüfung „0" gehört hierher, nicht in einen Transfer).

**Hinweis Transfer:** Dump und Quellbericht halten auf der Mac-DB einen exportierten Snapshot
offen (≈ 6 min bei zwei Symbolen). Sperrende Vorgänge auf `orderflow` (Chunk-Konvertierung,
Lock-Proben) warten so lange; während Schritt 3 nichts dergleichen auf dem Mac starten.

## Release mit Migration 0017 (Big Trades) – vorbereitet, nicht ausgeführt

0017 legt `big_order` an, ergänzt `data_day` (`orders_n`, `orders_notional`, `big_floor_n`,
`digest_version`), setzt die Untergrenzen in `symbol` (BTCUSDT 5·10¹⁰ = 500 000 USDT, ETHUSDT
2,5·10¹¹ = 250 000 USDT) und stellt die Digest-Funktionen auf Version 2 um. Bestehende Tage behalten
ihren Digest als Version 1 (`--verify-db` und `verify-db.sql` prüfen sie in Version 1, ohne
Fehlalarm); der Importer schreibt sie beim nächsten Lauf neu (Grund „Digest-Version 1→2").

Reihenfolge:

1. Außerhalb der Finalisierung (nicht zwischen 06:00 UTC und dem Abschluss des Vortags): ein
   alter Recorder-Prozess würde nach der Migration einen Tag ohne `digest_version` finalisieren
   wollen und scheitert dabei laut (Prüfbedingung `data_day_digest_version`).
2. `deploy/recorder.sh stop`. Der Recorder muss während der Migration nicht zwingend stehen, aber
   so gibt es weder Sperrkonkurrenz noch einen alten Finalisierungslauf.
3. Hat sich `compose.prod.yml` seit dem letzten `install-server.sh` geändert, zuerst
   `deploy/install-server.sh` (sonst bricht `release.sh` in der Vorprüfung ab). Dann
   `deploy/release.sh "$ID" --migrate 0017` – der angehaltene Recorder bleibt dabei stehen (ein
   laufender würde vom Release selbst umgestellt). 0017 sperrt zuerst `data_day`, dann `symbol`
   (Reihenfolge von Recorder und Importer) mit `lock_timeout = 5s`: hält ein langer Leser die
   Tabellen, bricht die Migration nach 5 s ab (Transaktion zurückgerollt, nichts geändert) –
   einfach erneut ausführen. Danach `SELECT name, big_floor_n FROM symbol` prüfen (beide gesetzt;
   ohne Untergrenze verweigert `import --db` das Schreiben).
4. `deploy/recorder.sh start` (erstellt den Container mit dem neuen Image neu). Erster Start für den laufenden Tag: der Recorder spielt die Spool
   des Tages ein und schreibt ab `live_until`. In der ersten geschriebenen Minute vergleicht er den
   Tag im Speicher mit `bar_1m` in der DB (Minuten, Σ Notional, Σ aggTrades, Σ erste/letzte aggId);
   stimmt er, ersetzt er `big_order` für den ganzen Tag aus dem Speicher (also auch die Minuten ab
   00:00, die der alte Recorder ohne big orders geschrieben hat) und setzt Ordersummen und
   Untergrenze. Stimmt er nicht (Spool unvollständig), bleiben Summen und `big_floor_n` NULL – der
   Tag gilt als ohne vollständige Order-Daten, bis der Import ihn finalisiert.
5. Historie: alle Tage einmal neu importieren (Mac, dann Teilübertragung, siehe „Historie Big
   Trades übertragen") – nicht Teil dieses Releases.

Untergrenze ändern: `UPDATE symbol SET big_floor_n = …`. Der Recorder liest sie nur beim Start
(Review O1): danach `deploy/recorder.sh stop` + `start`; der erste Start ersetzt `big_order` des
laufenden Tages mit der neuen Untergrenze (Punkt 4). Finale Tage ändern sich erst beim nächsten
Import (die Untergrenze ist Teil des Digests, sie werden dann neu geschrieben).

## Release Live-Updates Etappe 1 (ausgerollt; Ablauf unten korrigiert)

Beim Rollout zeigte sich: `release.sh` übernimmt `compose.prod.yml` **nicht** (die frühere
Fassung dieses Abschnitts behauptete das). Die API lief danach ohne `OF_API_RECORDER_LIVE_URL`
(`/api/v1/live` → 503 „nicht eingerichtet"); erst `install-server.sh` und ein zweites
`release.sh` mit derselben ID brachten die Variablen – dabei wurden API **und** laufender Recorder
ein zweites Mal neu erstellt. Seitdem bricht `release.sh` bei abweichender Server-Datei ab (siehe
„Was `release.sh` … tatsächlich tun" unter Schritt 4).

Neu: Live-Tap im Recorder (`GET :7701/live`, nur Compose-Netz), `LiveHub` + `GET /api/v1/live` in
der API (SSE, keine DB), `committedTo` im `/bars`-Header (neue ETags: `RESPONSE_BUILD_VERSION` 3,
einmal alle nicht finalen und finalen Antworten neu – der Server-Cache füllt sich wieder), Web-Overlay.
Keine Migration. Variablen (compose.prod.yml): API `OF_API_RECORDER_LIVE_URL`, `OF_API_LIVE_MAX`
(100; die API verlangt ≤ `OF_API_MAX_CONNECTIONS` − 64 = 192); Recorder `OF_LIVE` (1), `OF_LIVE_HZ` (4). nginx: neue Zone `orderflow_live_conn`
(conf.d/orderflow-binance.conf) und `location = /api/v1/live` im Site-File.

Vorher prüfen (nur lesend):

1. **worker_connections des gemeinsamen nginx:** `nginx -T 2>/dev/null | grep -E 'worker_(processes|connections)'`.
   Jeder Live-Client belegt 2 Verbindungen (Browser + Upstream), dazu kommen die Nachbarn
   (genius, takt, rankyhub). Bei 100 Live-Clients ≈ 200 zusätzlich. Liegt
   `worker_processes × worker_connections` (Debian-Standard 768 je Worker) nicht deutlich darüber
   (≥ 2× der heutigen Spitze + 200), `OF_API_LIVE_MAX` senken statt die globale nginx.conf zu ändern
   (die gehört nicht uns). Aktuelle Spitze: `ss -Htn state established '( sport = :443 )' | wc -l`.
2. Recorder läuft und ist gesund (`deploy/recorder.sh health`), sonst zeigt die Seite nur „getrennt".

Reihenfolge (jede Stufe für sich rückwärtsverträglich: alte Clients ignorieren `committedTo`, eine
neue Seite ohne erreichbaren Live-Strom zeigt „getrennt" und alles andere wie bisher):

1. `ID=$(deploy/build-release.sh)` (Mac).
2. `deploy/install-server.sh` – überträgt die neue `compose.prod.yml` (API `OF_API_RECORDER_LIVE_URL`,
   `OF_API_LIVE_MAX`; Recorder `OF_LIVE`, `OF_LIVE_HZ`), `sql/`, `bin/`. Startet nur `db` (unverändert
   ⇒ nichts); API und Recorder laufen mit der alten Konfiguration weiter.
3. **Nur außerhalb des Finalisierungsfensters** (nicht zwischen 06:00 UTC und dem Abschluss des
   Vortags; `release.sh` prüft das selbst und fragt nach): `deploy/release.sh "$ID"`. Das erstellt
   die API (neues Image + neue Konfiguration) **und den laufenden Recorder** neu – kein
   `recorder.sh stop`/`start` nötig. Ein Neustart mitten in der Finalisierung bräche diese ab (sie
   läuft beim nächsten Durchgang erneut, dauert dann aber noch einmal). Der Neustart selbst ist
   billig (Spool-Wiedergabe + REST); bis der Recorder healthy ist, versucht die API `/live` mit
   Backoff (1–30 s) – harmlos. Soll der Recorder später als die API umgestellt werden: vorher
   `deploy/recorder.sh stop`, nach dem Release `deploy/recorder.sh start`.
4. nginx: `deploy/nginx-setup.sh` (idempotent; `nginx -t` vor dem Reload, bei Fehler werden die
   eigenen Dateien zurückgenommen). Ohne diesen Schritt puffert der bisherige `/api/`-Block die
   SSE-Antwort (proxy_buffering on, 35 s Lese-Zeitlimit) → Live kommt verzögert und reißt ab.

Prüfen:

- Recorder: `deploy/recorder.sh health` → `live.errors` 0, `live.clients` 1 (die API),
  `live.ticks` steigt.
- API (Loopback im Container): `/health` → `live.upstreamConnected: true`, `clients`, `dropped`.
- Von außen (Mac): `curl -sN --max-time 5 https://orderflow.rankyhub.com/api/v1/live?sym=BTCUSDT`
  → sofort `data: {"v":1,"t":"snap"…`, danach `tick`-Zeilen (≥ 1/s, je ≈ 0,2–0,6 kB). Kommt alles
  erst am Ende gebündelt, puffert nginx (Schritt 4 fehlt/falsch).
- `curl -s 'https://orderflow.rankyhub.com/api/v1/bars?sym=BTCUSDT&tf=1m&from=…&to=…' | head -c 400`
  enthält `"committedTo"`.
- Browser: Statuszeile „● live · Preis · V · Δ", die laufende Kerze bewegt sich, nach dem
  Minutenwechsel erscheint die neue Kerze ohne Neuladen; Konsole ohne „Abweichung(en) beim Ablösen".
- 5 Tabs von einer IP: der fünfte bekommt 429 (limit_conn 4) und zeigt „getrennt". Achtung: das
  trifft auch mehrere Nutzer hinter derselben NAT-Adresse (Büro, Mobilfunk-CGNAT); bei Beschwerden
  die Grenze im Site-File anheben (`limit_conn orderflow_live_conn …`) statt die Zone zu ändern.

Abschalten (ohne Release): Recorder `OF_LIVE: '0'` in `deploy/compose.prod.yml` + `install-server.sh`
(oder von Hand in `/opt/orderflow-binance/compose.prod.yml`), dann `deploy/recorder.sh stop` +
`start` (`start` erstellt den Container mit der geänderten Konfiguration neu; ein bloßes
`docker restart` übernähme sie nicht) – die API meldet den Clients „Recorder nicht erreichbar",
alles andere läuft wie vorher. Nur die API: dort `OF_API_RECORDER_LIVE_URL` leeren und die API neu
erstellen: `docker compose -p orderflow-binance -f /opt/orderflow-binance/compose.prod.yml --env-file /opt/orderflow-binance/.env up -d --wait api`
(`/api/v1/live` → 503). Wer von Hand auf dem Server ändert, muss beim nächsten Release
`OF_ALLOW_COMPOSE_DIFF=1` setzen (sonst Abbruch) oder die Änderung ins Repo übernehmen.

Rollback: `deploy/release.sh --rollback` (voriges Image + Web; ein laufender Recorder wird dabei
selbst auf das vorige Image umgestellt – alter Recorder ohne Tap, kein `stop`/`start` nötig). Die
`compose.prod.yml` auf dem Server bleibt die neue (die alte API/der alte Recorder ignorieren die
zusätzlichen Variablen). Die nginx-Location kann bleiben (ein 404 der alten API geht
ungepuffert durch); vollständig zurück mit dem nginx-Stand des vorigen Releases und
`deploy/nginx-setup.sh`.

## Historie Big Trades übertragen (Teilübertragung, ohne API-Pause) – vorbereitet, nicht ausgeführt

Ausgangslage: Auf dem Mac sind die finalen Tage nach 0017 neu importiert (Digest-Version 2,
`big_order` gefüllt, `orders_n`/`orders_notional`/`big_floor_n` gesetzt); auf dem Server haben
dieselben Tage noch Version 1 ohne Order-Daten. `transfer-db.sh --replace` ersetzte die ganze DB
(20–25 min API-Pause, überschreibt Recorder-Tage) – stattdessen überträgt
`deploy/transfer-bigtrades.sh` **nur** die Big-Trades-Ergänzung, Tag für Tag, neben laufender API
und laufendem Recorder. Aufbau: `bin/bigtrades-export.sh` (Mac, eine lesende Momentaufnahme,
`sql/bigtrades-export.sql`) → rsync nach `/var/lib/orderflow-binance/transfer/bigtrades-<zeit>/` +
`sha256sum -c` → `bigtrades-apply.sh` aus diesem Verzeichnis (`docker exec orderflow-db psql` als
`of_admin`; Nutzlast in **temporäre** Tabellen der Sitzung, `sql/bigtrades-stage.sql`, dann
`sql/bigtrades-run.sql`) → Verzeichnis löschen. Nichts wird vorher auf dem Server installiert.

Ein Tag wird nur geschrieben, wenn auf dem Server: Zustand `final_ok`/`final_bad` wie lokal, nicht
`stale`, kein offener Import, Digest-Version 1 ohne Ordersummen, gespeicherter Digest **und** neu
berechneter `day_digest_all_v(…, 1)` = lokal berechneter v1-Digest (Beweis: die zwölf
Aggregattabellen sind identisch), gleiche Klassifikation (`quality_digest`), und `symbol.big_floor_n`
= lokal (sonst Abbruch des ganzen Laufs, auch im Probelauf). Dann in **einer** Transaktion:
`data_day`-Zeile `FOR UPDATE` → `symbol` `FOR SHARE` (Reihenfolge von Recorder/Importer) →
`big_order` des Tages ersetzen → Ordersummen, Untergrenze, v2-Digest, `digest_version = 2`,
`version + 1` (neue `dataVersion`/ETags; der API-Katalog sieht es nach ≤ `OF_API_POLL_MS`, Standard
1 s) → Σ Notional = Σ `bar_1m.notional` → `day_digest_all_v(…, 2)` = lokaler v2-Digest, sonst
Rücknahme dieses Tages (`fail`). Bereits v2 (übertragen oder vom Recorder finalisiert) → `same`
bzw. `skip`, nie überschrieben. Sperren: Importer-Advisory-Lock 7042025 für den ganzen Lauf (die
Recorder-Finalisierung meldet solange `lock_busy` und versucht es 15 min später erneut), je Tag
`lock_timeout` 2 s (sonst bzw. bei Deadlock `busy`, Tag unverändert). Chunks: direktes DML wie der Importer im
Online-Betrieb (MVCC-sicher für Leser, kein `convert_to_rowstore`); danach unter dem Lock
`of_recompress_chunk` (ACCESS EXCLUSIVE, je Versuch 500 ms, 10 Versuche) für alle teilweise
komprimierten kalten Chunks und die neu angelegten kalten `big_order`-Chunks; offene Chunks bleiben
im Rowstore (0015). Abbruch vor dem Schreiben: Fenster 05:00–06:00 UTC bzw. ab 06:00, solange der
Vortag nicht final ist (`--ignore-window` übergeht das bewusst), offene komprimierte Chunks
(zuerst `deploy/recorder.sh repair`), laufende Admin-/psql-/Dump-Sitzungen (kein Prüfbericht
parallel), Importer-Lock länger als `--lock-wait` (120 s) belegt.

Probelauf und `--verify` sperren je Tag die Chunks des Tages (ACCESS SHARE, wie die API) und
lesen danach mit frischem Snapshot – eine gleichzeitige Chunk-Konvertierung (Finalisierung,
`recorder.sh repair`) erzeugt so keine falsche Abweichung; ein Tag, dessen Sperre nicht binnen 2 s
kommt, erscheint als `busy`.

**Zeitfenster:** 07:00–12:00 UTC, nachdem der Recorder den Vortag finalisiert hat
(`deploy/recorder.sh health` → `lastFinalisedDay` = gestern). Währenddessen **kein**
`recorder.sh report`/`repair`, kein `transfer-db.sh`, kein zweiter Probelauf/`--verify` parallel.

Befehlsfolge (Mac, Repo-Wurzel; Mac-DB währenddessen nicht ändern):

```bash
deploy/recorder.sh health                       # lastFinalisedDay = gestern, healthy
deploy/transfer-bigtrades.sh --dry-run          # nur lesend; Ergebnis lesen (siehe unten)
deploy/transfer-bigtrades.sh                    # Lauf (Abfrage; OF_YES=1 überspringt); Bericht result-apply.txt AUFHEBEN
deploy/transfer-bigtrades.sh --verify           # nur lesend; „verify: N/N Tage v2 identisch", Exit 0
deploy/recorder.sh hot                          # hot_count|0
deploy/recorder.sh report nach-bigtrades        # digest|…|mismatch=0 bis auf provisorische Tage, digest_version|2|…
deploy/postcheck.sh "$BASE"                     # Nachbarn unverändert, Site 200
```

Erwartung des Probelaufs: idealerweise `would` für alle 340 Tage, Exit 0. Das ist **nicht
gesichert**: vom Recorder auf dem Server finalisierte oder neu importierte Tage sind dort schon v2
(→ `same`, bei anderem Digest `skip`), ein Tag mit anderem Zustand oder anderer Klassifikation →
`skip`. Die `skip`-Gründe im Bericht einmal prüfen, bevor der Lauf startet; der Lauf überträgt nur
die `would`-Tage und lässt alle anderen unverändert.

Bericht je Modus: `~/.cache/orderflow-binance/bigtrades/<name>/result-<modus>.txt` (Zeilen
`day|…`, `verify|…`, `chunk|…`, `partial_chunks|0`, `hot_compressed_chunks|0`) und `.err`
(Zusammenfassung, `ABBRUCH: …`, Schlusszeile `ergebnis|exit=…|fail=…|busy=…|skip=…|partial_chunks=…`).
Exit (Vorrang von oben nach unten):

| Exit | Bedeutung                                                                                              | Handlung                                                                                                                                                |
| ---- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 5    | nichts auf dem Server ausgeführt (Argumente, Vorprüfung, Export, Upload/SHA256, Bestätigung abgelehnt) | Meldung lesen, beheben, erneut                                                                                                                          |
| 3    | Abbruch (`ABBRUCH: …`, SSH weg, Sitzung beendet)                                                       | Meldung lesen; festgeschriebene Tage sind gültig; erneut ausführen                                                                                      |
| 1    | `fail` (Gegenprobe gescheitert, Tag zurückgerollt) bzw. verify-Abweichung                              | nicht übergehen: Tag lokal und auf dem Server prüfen                                                                                                    |
| 4    | Chunks teilweise komprimiert geblieben                                                                 | erneut ausführen; sonst meldet der Recorder nach 1 h `partialChunkAlert`, und die nächste Finalisierung verdichtet sie ohnehin (`PostgresWriter.close`) |
| 6    | `busy`: Tage vorübergehend gesperrt, unverändert                                                       | denselben Befehl erneut ausführen                                                                                                                       |
| 2    | `skip`: Tage passen dauerhaft nicht, unverändert                                                       | Gründe einmal prüfen; Wiederholung ändert daran nichts                                                                                                  |
| 0    | alles übertragen bzw. identisch                                                                        | –                                                                                                                                                       |

Dauer und Menge (gemessen am 2026-11-28 lokal an einer Kopie der Mac-DB in Server-Zustand – alle
340 Tage v1, keine historischen `big_order`-Chunks –, Container mit 2 CPUs/2 GB; 1 305 965 big
orders): Export ≈ 1,5 min je Modus (v1 + v2 aller Tage), Nutzlast 36 MB gzip (118 MB roh; für
`--dry-run`/`--verify` 128 KB); Probelauf ≈ 45 s, Lauf ≈ 90 s (je Tag ≤ 1 s Transaktion, 5 neue
kalte `big_order`-Chunks je ≈ 0,1 s komprimiert, danach `partial_chunks|0`), verify ≈ 45 s;
Wiederholung ≈ 2 s (340 × `same`). Auf dem VPS (2 vCPU, geteilt) mit ≈ 2× rechnen: Lauf
einschließlich Export und Upload ≈ 5–8 min. Der Lauf hält den Importer-Lock die ganze Zeit;
außerhalb des Finalisierungsfensters starten.

**Abbruch** (Strg-C, SSH weg, Exit 3/4): `bigtrades-apply.sh` beendet dann die eigene Server-Sitzung
(`pg_terminate_backend`, sobald die Ausgabe ins Leere geht bzw. bei HUP/INT/TERM) – der laufende
Tag wird zurückgerollt, Lock und temporäre Tabellen verschwinden; festgeschriebene Tage sind
vollständig (v2, geprüft). Während des Wartens auf den Lock gibt es keine Ausgabe; dort kann das
Ende bis zu `--lock-wait` dauern. Prüfen und notfalls von Hand beenden (auf dem Server):
`docker exec orderflow-db psql -U of_admin -d orderflow -Atc "SELECT pid, state FROM pg_stat_activity WHERE application_name = 'orderflow-bigtrades'"`
bzw. `… -c "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'orderflow-bigtrades'"`.
Kalte Chunks können teilweise komprimiert bleiben (lesbar, konsistent; auch wenn vor dem
Chunk-Abschluss eine andere lange Transaktion offen war: `check|chunk_abschluss|zurückgestellt`,
Exit 4; ohne Eingriff meldet der Recorder nach 1 h `partialChunkAlert`, die nächste Finalisierung
räumt auf). Abhilfe: denselben Befehl erneut ausführen – übertragene Tage melden `same`, der Rest wird
übertragen, der Chunk-Abschluss läuft erneut; danach `--verify`. Bleibt ein Transferverzeichnis
liegen: `rm -rf /var/lib/orderflow-binance/transfer/bigtrades-*` auf dem Server.
**Rücknahme** (`--revert`, nur für Tage, die ein Lauf mit `ok` gemeldet hat):

```bash
deploy/transfer-bigtrades.sh --revert ~/.cache/orderflow-binance/bigtrades/<name>/result-apply.txt
deploy/transfer-bigtrades.sh --verify           # zurückgenommene Tage erscheinen als v1
```

Gleiche Vorprüfungen und Sperren wie der Lauf (Importer-Lock 7042025, Fenster, Chunk-Prüfungen).
Je Tag der Liste in einer Transaktion: Chunks des Tages ROW EXCLUSIVE, `data_day` `FOR UPDATE`;
nur wenn der Tag **noch genau den übertragenen Stand** hat (`digest_version = 2` und `digest` =
v2-Digest der Nutzlast, sonst `skip`, unverändert): `DELETE FROM big_order` des Tages,
`UPDATE data_day SET orders_n = NULL, orders_notional = NULL, big_floor_n = NULL, digest = day_digest_all_v(sym_id, day, 1), digest_version = 1, version = version + 1`
und Gegenprobe neuer v1-Digest = v1-Beweis-Schlüssel (sonst zurück, `fail`); danach Chunk-Abschluss
(`of_recompress_chunk` für teilweise komprimierte Chunks). Der Stand entspricht dann wieder dem nach
Migration 0017: der Importer (bzw. ein erneuter Lauf dieses Werkzeugs) würde die Tage regulär neu
in Version 2 schreiben („Digest-Version 1→2"). Die Aggregattabellen werden weder beim Lauf noch bei
der Rücknahme verändert.
`--revert` exportiert dazu frisch die Tagesliste vom Mac und greift nur, solange der lokale Stand
der Tage unverändert ist: wurde ein Tag auf dem Mac inzwischen neu importiert (anderer v2-Digest),
passt er nicht mehr zum Serverstand und wird mit `skip` übergangen – eine Rücknahme also vor einem
Neuimport auf dem Mac ausführen.

## Release Book-Recorder (Etappe A) – vorbereitet, nicht ausgeführt

Neu: eigener Dienst `book-recorder` (Container `orderflow-book-recorder`, Profil `book`, Image wie
alle Node-Dienste), Migration 0018 (Tabellen `book_diff`, `book_snap`, `book_1m`, `liq_event`,
`book_gap`, `book_status`, Rolle `of_book`, Funktion `of_book_set_retention`), Secret
`/etc/orderflow-binance/book.env` (`OF_BOOK_DB_PASSWORD`, erzeugt von `install-server.sh`, nie
ausgegeben), `bin/book-ctl.sh` bzw. `deploy/book.sh`. Vom Trade-Recorder vollständig getrennt: eigene
WebSocket-Verbindungen (`/public` Tiefe, `/market` Liquidationen), eigene DB-Rolle und eigener
Advisory-Lock, REST nur für Schnappschüsse mit eigenem Budget (120/min) und Warten, solange die IP
mehr als 1 200/min verbraucht hat; keine Sperren auf Trade-Tabellen (0018 legt nur neue Objekte an).
Kein Port nach außen (Health im Container auf Port 7702; seit Etappe B im Compose-Netz, nie veröffentlicht). Speicher hart 512 MB
(`mem_limit`/`memswap_limit`), Heap 256 MB. Datenmodell und Grenzen: KONZEPT §13.

Reihenfolge (genau so):

1. Mac: `npm run check` und `npm run test:db:throwaway` grün; `ID=$(deploy/build-release.sh)`.
2. `deploy/preflight.sh` (Baseline der Nachbarn, wie immer).
3. `deploy/install-server.sh` – überträgt `compose.prod.yml` (neuer Dienst im Profil `book`),
   `sql/` (Härtung kennt `of_book`), `bin/` (`book-ctl.sh`, Monitor mit Book-Teil), erzeugt
   `book.env` (nur wenn fehlend, 0600). Startet nur `db` (unverändert ⇒ nichts). Laufende API und
   Recorder bleiben unberührt.
4. **Außerhalb des Finalisierungsfensters** (nicht zwischen 06:00 UTC und dem Abschluss des Vortags;
   `release.sh` fragt sonst nach): `deploy/release.sh "$ID" --migrate 0018`. Ablauf: Härtung vor den
   Migrationen, `cli.ts up` (genau 0018), Härtung danach (verlangt jetzt
   `dbpriv|orderflow|of_book_connect=true|of_book_temp=false|of_book_create=false`), Passwörter von
   of_api, of_recorder und **of_book** (aus `book.env`, nur der SCRAM-Verifier wird gesendet), API neu,
   ein laufender Recorder wird wie bei jedem Release umgestellt. Der Book-Recorder läuft noch nicht
   und wird nicht gestartet.
5. `deploy/book.sh start` – `--profile book up -d book-recorder`, wartet ≤ 5 min auf „healthy"
   (verlangt `book.env` und 0018). Erwartet: nach wenigen Sekunden beide Symbole synchron.

Prüfen (alles nur lesend):

- Sofort: `deploy/book.sh health` → `healthy: true`, je Symbol `state: synced`,
  `lastEventAgeMs` < 1 000, `eventLagMs` ≈ 1–5 (E − T), `writer.errors` 0, `writer.dropped` alles 0,
  `rest.ipWeight1m` weit unter 1 200, `rssMb` ≈ 110–230 (steigt in der ersten halben Stunde auf ein
  Plateau; zstd/Allocator, kein Leck).
- Nach 5–10 min: `checksPassed` ≥ 1 je Symbol, `checksFailed` 0 (Selbstprüfung gegen REST auf
  derselben Update-ID; eine Abweichung führt automatisch zur Neusynchronisation und steht als Lücke
  `check_mismatch` in `book_gap`). `out.viewErrors` 0 (Fensterstrom-Fehler: nie normal, macht den
  Dienst `unhealthy`, Lücke `window_mismatch`).
- Rand-Prüfung (ab dem Release mit 4bbc05c; `book.sh health` zeigt je Symbol `edge` und `prunes`, bei einem älteren
  Recorder `null`): `edge.checks` steigt nur, wenn die Mitte dem Rand des bekannten Bereichs nahekommt;
  `edge.failed` sollte 0 bleiben (jede Abweichung erzwingt eine Neusynchronisation, Lücke in `book_gap`);
  wächst `edge.ineffective` stetig mit `edge.checks`, bringen die Prüfungen keine Reichweite (Backoff greift, kein
  Fehler, aber beobachten). `reachBp` = Reichweite des letzten REST-Schnappschusses, `thresholdBp` = wirksame
  Schwelle (≤ `reachBp`); `thresholdBp` null heißt „noch nicht synchron/gemessen". `prunes` zählt
  Fenster-Beschneidungen des lokalen Buchs (Zunahme normal bei starker Bewegung).
- `deploy/book.sh report nach-start` → `status|…|synced=t`, keine `gap_open|` außer ggf. `liq`,
  `size|…`, `retention|book_diff|14 days`.
- Nach ≥ 30 min: `deploy/book.sh verify 2026-MM-DDTHH:MM:00Z 2026-MM-DDTHH:MM:00Z` (Zeitraum der
  ersten 30 min) → je Symbol `undetectedGaps 0`, `snapshotMismatches 0`, `minutesDiffer 0`,
  `minutesEqual = minutesCompared`, `restChecked` ≥ 1 und `restMismatches 0` (unabhängiger
  Vergleich gegen die gespeicherten REST-Stände der Börse) (Exit 0). Läuft im ops-Container als
  of_admin, nur lesend; prüft alle Symbole und meldet am Ende einen gemeinsamen Exit-Code.
- `deploy/postcheck.sh <baseline>` (prüft jetzt auch `orderflow-book-recorder`: healthy oder gültig
  angehalten, kein veröffentlichter Port; Health 7702 lauscht nur im Container – ein fremder Dienst
  auf Host-Port 7702 stört nicht) und `journalctl -u orderflow-monitor.service -n 3`.
- Trade-Recorder unbeeinflusst: `deploy/recorder.sh health` wie vorher (keine neuen REST-Fehler,
  `restWeightUsed1m` steigt höchstens um ≈ 20 je Selbstprüfung).

Speicher und Platte überwachen:

- `deploy/book.sh report <name>` → `mem|orderflow-book-recorder|<cgroup>|cpu …` und Health `rssMb`.
  Health wird `unhealthy` ab RSS > 450 MB (Monitor meldet es); das harte Limit 512 MB beendet den
  Prozess (Neustart durch Docker, Lücke wird vermerkt).
- Plattenbudget beide Symbole (Probeläufe und Review, eher ruhiger Markt; KONZEPT §13.6):
  - Rohdaten (`book_diff` + `book_snap` inkl. Index) ≈ 0,7–0,85 GB/Tag → bei 14 Tagen
    Aufbewahrung **≈ 10–12 GB** (bei lebhaftem Markt mehr; `OF_BOOK_DIFF_RETENTION_DAYS` senken
    oder `OF_BOOK_DIFF=0`).
  - `book_1m` ≈ 0,45 GB/Tag roh, davon höchstens ≈ 5 Tage ≈ 2,2 GB unkomprimiert (Chunk 1 Tag,
    Columnstore nach 4 Tagen); komprimiert ≈ 57 MB/Tag ≈ 1,7 GB/Monat ≈ **20 GB/Jahr** (dauerhaft;
    späterer Rollup auf gröbere Zeilen ohne Schemaänderung möglich, KONZEPT §13.5).
  - Zusammen im ersten Monat ≈ 15 GB, danach + ≈ 1,7 GB je Monat. Notbremse: unter
    20 GB frei hält der Prozess zuerst die Rohdaten an (`book_gap` stream `diff`, reason `disk_low`),
    unter 12 GB `book_1m`, unter 8 GB die Liquidationen – alles vor der Spool-Grenze des Trade-
    Recorders (5 GB) und gemeldet als `unhealthy` (Monitor-Alarm). Freigabe mit 1 GB Hysterese.

Abschalten / Einstellungen (ohne Release):

- Ganz aus: `deploy/book.sh stop` (Haltemarke `book.stopped`; Monitor und Postcheck melden das als
  Hinweis, nie als Fehler – auch nicht nach 24 h). Wieder an: `deploy/book.sh start`. Beim Stopp
  schreibt der Prozess die offenen Blöcke und die Teilminute und vermerkt eine Lücke ab Stopp; der
  nächste Start schließt sie.
- Nur Rohdaten aus: in `deploy/compose.prod.yml` `OF_BOOK_DIFF: '0'`, `deploy/install-server.sh`,
  dann `deploy/book.sh stop` + `start` (start erstellt den Container mit der neuen Konfiguration
  neu). `book_1m`, `liq_event`, `book_gap` laufen unverändert weiter. Aufbewahrung ändern:
  `OF_BOOK_DIFF_RETENTION_DAYS` (1…365) ebenso; der Prozess setzt die Policy beim Start
  (`of_book_set_retention`), ältere Chunks löscht die Policy beim nächsten Lauf.
- Wer von Hand auf dem Server ändert, braucht beim nächsten Release `OF_ALLOW_COMPOSE_DIFF=1` oder
  überträgt die Änderung ins Repo.
- Teilweise komprimierte Book-Chunks (Health `partialBookChunks`, Grund „teilweise komprimierte
  Book-Chunks"): dürfen nicht entstehen (der Prozess schreibt nie in Chunks, die älter als 3 Tage
  sind). Falls doch: `deploy/book.sh recompress` (nur auflisten), dann `deploy/book.sh recompress
--apply` (je Chunk kurze Sperre, `lock_timeout` 2 s; bei „Sperre nicht erhalten" später erneut).
  Der Trade-Recorder zählt Book-Chunks seit diesem Release nicht mehr mit (nur Trade-Tabellen).
- Absturzschleife: der Prozess wartet ab dem zweiten Start binnen 10 min selbst (10 s, 20 s … höchstens
  5 min, Log `start backoff`), Docker startet ihn neu (`restart: unless-stopped`). Ursache im Journal
  (`docker logs orderflow-book-recorder`), notfalls `deploy/book.sh stop`.
- Release mit laufendem Book-Recorder: wird er nach dem Umstellen nicht binnen 3 min healthy, läuft
  `release.sh` trotzdem zu Ende und endet mit **Exit 2** („Release aktiv – WARNUNG …"); API, Web und
  Trade-Recorder sind dann umgestellt, nur der Book-Recorder braucht einen Blick
  (`deploy/book.sh health`).

Rollback:

- Nur den Dienst: `deploy/book.sh stop` (sofort, ohne Release; alles andere läuft weiter).
- Release: `deploy/release.sh --rollback` – enthält das vorige Image keinen Book-Recorder, hält
  `release.sh` einen laufenden selbst an (Haltemarke); API und Trade-Recorder wie gewohnt.
- Migration 0018 bleibt (die Tabellen stören nichts; ohne laufenden Book-Recorder schreibt niemand
  hinein, die Aufbewahrung räumt `book_diff`/`book_snap` nach 14 Tagen leer). `cli.ts down` verweigert
  die Produktionsdatenbank (Marker); eine vollständige Entfernung wäre eine bewusste, eigene
  Entscheidung (Daten gehen verloren) mit `0018_book.down.sql` von Hand.

## Release Etappe B (Liquidationen im Chart, Live-Tiefenleiste) – vorbereitet, nicht ausgeführt

Neu (KONZEPT §13.11, docs/LIQUIDATIONS-API.md):

- **API:** `GET /api/v1/liquidations` (liest `liq_event`, `book_status`, `book_gap`; `of_api` hat die
  Rechte seit 0018). Dazu erweitert `/api/v1/live` den bestehenden Strom um die optionalen Kanäle
  `ch=bars,liq,depth`. Ohne `ch` ist der Strom exakt der bisherige.
- **Book-Recorder:** Live-Tap `GET /live` auf Port 7702. Sie bindet im Container an `0.0.0.0` und ist
  nur im Compose-Netz erreichbar, **kein** `ports:`-Eintrag. Neue Variablen: `OF_BOOK_LIVE`,
  `OF_BOOK_LIVE_HZ`, `OF_BOOK_LIVE_BP`, `OF_BOOK_LIVE_KBPS`.
- **API:** `OF_API_BOOK_LIVE_URL=http://book-recorder:7702/live`.
- **Web:** Ebenen „Liquidationen" und „Tiefe". Beide sind standardmäßig aus.
- **Migration 0019** (`book_status.liq_written`, Wasserstand der Liquidationen): nur eine neue Spalte
  ohne Sperre auf Trade-Tabellen. Die Rechte aus 0018 gelten (of_book UPDATE, of_api SELECT), deshalb
  `release.sh … --migrate 0019`. Ohne 0019 läuft der neue Book-Recorder weiter (Log „liq watermark
  disabled"); die API fällt dann auf den Rand „jetzt − 3 s" zurück.
- **Keine nginx-Änderung:** `location = /api/v1/live` (eigene Location, ungepuffert, `limit_conn 4`)
  passt nur auf den Pfad, der Query `ch` geht unverändert durch. `/api/v1/liquidations` läuft über die
  bestehende `/api/`-Location.
- **Verbindungen:** Je Browser bleibt es bei höchstens einer SSE-Verbindung je angezeigtem Symbol.

Reihenfolge (genau so):

1. Mac: `npm run check` und `npm run test:db:throwaway` grün; `ID=$(deploy/build-release.sh)`.
2. `deploy/preflight.sh` (Baseline).
3. `deploy/install-server.sh`. Es überträgt `compose.prod.yml`: API mit `OF_API_BOOK_LIVE_URL`,
   Book-Recorder mit `OF_BOOK_HTTP_HOST: 0.0.0.0` und den `OF_BOOK_LIVE*`-Variablen. Außerdem
   überträgt es `bin/book-ctl.sh` (neuer Unterbefehl `live`). Laufende Dienste bleiben unberührt.
4. **Außerhalb des Finalisierungsfensters:** `deploy/release.sh "$ID" --migrate 0019`. Die Migration
   läuft wie bei 0018 zwischen den beiden Härtungen; danach wird die API neu erstellt. Sie versucht
   sofort, die Tap zu erreichen; solange der Book-Recorder noch auf dem alten Stand läuft (Loopback),
   misslingt das leise und wird mit Backoff (1–30 s) wiederholt. Danach folgt der Trade-Recorder.
   Zuletzt wird der laufende **Book-Recorder mit umgestellt** (`up -d --no-deps book-recorder`,
   Neustart ≈ 10–20 s, als Lücke in `book_gap` vermerkt). Erst mit dem neuen Container lauscht er im
   Compose-Netz, dann verbindet die API.
   Läuft der Book-Recorder nicht (Haltemarke), danach `deploy/book.sh start`.

Prüfen (nur lesend):

- `deploy/book.sh health` → healthy wie bisher, beide Symbole `synced`.
- `deploy/book.sh live`:
  - `tap.errors` 0, `tap.clients` 1 (die API);
  - je Symbol `bytesPerS` gemessen ≈ 1–2,5 kB/s und `periodMs` 500. 1 000 heißt: die Drossel hat
    gegriffen, unkritisch;
  - `apiBook.upstreamConnected` true, `upstreamGaps` 0.
- `curl -s https://orderflow.rankyhub.com/api/v1/symbols | jq '.live, [.symbols[].liquidations]'`
  → `{"channels":["bars","liq","depth"]}` und je Symbol `available: true` mit `recordingSince`.
- `curl -s -o /dev/null -w '%{http_code} %{content_type}\n' 'https://orderflow.rankyhub.com/api/v1/liquidations?sym=BTCUSDT&tf=1h&from=<h0>&to=<h1>'`
  → `200 application/octet-stream`. Dabei sind `<h0>` und `<h1>` volle Stunden in ms seit dem Start
  der Aufzeichnung.
- **Browser:**
  - `?lq=1&dp=1` zeigt Dreiecke (magenta ▼ Long, cyan ▲ Short) und die Tiefenleiste rechts.
  - Die Legende enthält „unvollständig laut Börse …".
  - Netzwerk: genau **eine** Anfrage `/api/v1/live?sym=…&ch=bars,liq,depth` je Symbol.
- **Ohne Ebenen** (alte Links): `/api/v1/live?sym=…` ohne `ch`, Verhalten wie vor dem Release.
- `deploy/postcheck.sh <baseline>`: Book-Recorder ohne veröffentlichten Port, API healthy.

Abschalt-Schalter (ohne Release; Wirkung jeweils nach `install-server.sh` und Neustart des Dienstes):

- **Nur die Tap aus:** in `compose.prod.yml` `OF_BOOK_LIVE: '0'`, dann `deploy/install-server.sh` und
  `deploy/book.sh stop` + `start`.
  - Die Aufzeichnung läuft unverändert.
  - Die API meldet den Ebenen „Book-Recorder nicht erreichbar".
  - Liquidations-Historie über `/api/v1/liquidations` bleibt; Trades-Live ist unberührt.
- **Kanäle in der API aus:** `OF_API_BOOK_LIVE_URL: ''`, `install-server.sh`, API neu
  (`deploy/release.sh "$ID"` mit demselben Release oder `docker compose … up -d api`).
  - `/symbols` bietet dann nur `bars` an, Browser fragen kein `ch` mehr an.
  - Die Liquidations-Ebene zeigt weiter die Historie, ohne Live-Ergänzung.
- **Book-Recorder ganz aus:** `deploy/book.sh stop` wie bisher.
  - Die Ebenen melden „Book-Recorder nicht erreichbar" (gemessen: nach ≈ 1 s).
  - Bars/Trades-Live laufen weiter.
  - Nach `start` sind sie in ≈ 4–20 s wieder da (Start-Backoff nach Neustarts in Folge).

Rollback:

- Migration 0019 bleibt bei einem Rollback stehen: Die Spalte stört das alte Image nicht, der alte
  Book-Recorder schreibt sie nur nicht mehr fort.
- **Erneutes Vorwärtsrollen nach einem Rollback:** Während des Rollbacks bleibt `liq_written` auf dem
  alten Stand stehen.
  - Startet der neue Book-Recorder ohne weitere Schritte, beginnt seine Absturzlücke der Liquidationen
    an diesem alten Wasserstand. Die ganze Rollback-Zeit erscheint dann als Lücke – konservativ und
    ohne Datenverlust, aber unnötig.
  - Abhilfe: vor dem Start des neuen Book-Recorders, also vor `release.sh` bzw. `deploy/book.sh start`,
    den Wasserstand zurücksetzen:
    `docker exec orderflow-db psql -X -v ON_ERROR_STOP=1 -U of_admin -d orderflow -c "UPDATE book_status SET liq_written = NULL"`
  - Danach nimmt der Recorder `last_written` (diesen schrieb der alte Book-Recorder weiter), und der
    Wasserstand beginnt beim ersten Schreiben neu.
- `deploy/release.sh --rollback` (voriges Image). Die alte API kennt `ch` nicht und lehnt es mit 400
  ab. Schon geladene Browser bekommen beim nächsten `/symbols` kein `live.channels` mehr. Sie fragen
  dann ohne `ch` an; Trades-Live geht weiter, die neuen Ebenen zeigen „Server ohne Live-Buch".
- Der Book-Recorder des alten Images lauscht wieder nur auf Loopback. Die neue `compose.prod.yml`
  bleibt dabei harmlos: Die Variablen `OF_BOOK_LIVE*` und `OF_API_BOOK_LIVE_URL` kennt das alte Image
  nicht und ignoriert sie.
- Für einen sauberen Stand `compose.prod.yml` des vorigen Commits mit `install-server.sh` übertragen.

## Release B2a (Open-Interest-Daten) – vorbereitet, nicht ausgeführt

Neu (KONZEPT §13.12):

- **Migration 0020:** normale Tabellen `oi_5m`, `oi_day` (keine Hypertables, keine Sperre auf
  bestehenden Tabellen außer dem GRANT auf `symbol`, `lock_timeout` 5 s), Rolle `of_oi`.
- **Dienst `oi-recorder`** (Container `orderflow-oi-recorder`, eigenes Profil `oi`, gleiches Image):
  REST `openInterestHist` je 5 min und Symbol, schreibt nur als `of_oi` in `oi_5m`. Kein Port (Health
  `127.0.0.1:7703` im Container), `mem_limit` 192 MB, `cpus` 0.1. Secret `/etc/orderflow-binance/oi.env`
  (`OF_OI_DB_PASSWORD`, von `install-server.sh` erzeugt, nie ausgegeben), Passwort setzt `release.sh`
  mit `oi-role-password.ts` (nur SCRAM-Verifier).
- **Archivimport:** `importer oi` (Dienst `importer`, ops-Profil, als of_admin, Dateien unter
  `/var/lib/orderflow-binance/data/raw/binance-vision/futures/um/daily/{metrics,markPriceKlines}`).
- Steuerung über `deploy/book.sh oi-start | oi-stop | oi-health | oi-report | oi-import FROM TO [SYM]`
  (Erweiterung von `bin/book-ctl.sh`; kein neues Skript).
- Kein Web/API-Teil (B2b/B2c).

**Ehrlich zu den laufenden Recordern:** Der oi-recorder selbst startet Trade- und Book-Recorder nie neu
(eigener Container, eigenes Profil, `--no-deps`). **`release.sh` erstellt aber bei jedem Release mit
neuem Image einen laufenden Trade-Recorder und einen laufenden Book-Recorder neu** – das ist sein
bestehender Ablauf (gleiche Image-Kennung für alle Dienste) und gilt auch für dieses Release: Trade-
Recorder ≈ Spool-Wiedergabe + REST-Nachholen (Warten ≤ 10 min auf „healthy"), Book-Recorder ≈ 10–20 s
Neustart, als Lücke in `book_gap` vermerkt. Wer das vermeiden will, muss das Release verschieben; einen
Schalter „Recorder nicht umstellen" gibt es bewusst nicht (alte und neue Images dürften sonst
auseinanderlaufen). Die **Schritte nach dem Release** (Import, oi-start) berühren die Recorder nicht.

Reihenfolge (genau so):

1. Mac: `npm run check` und `npm run test:db:throwaway` grün; `ID=$(deploy/build-release.sh)`.
2. `deploy/preflight.sh` (Baseline der Nachbarn).
3. `deploy/install-server.sh` – überträgt `compose.prod.yml` (Dienst `oi-recorder` im Profil `oi`,
   `ops` liest optional `oi.env`), `sql/` (Härtung und Prüfberichte kennen `of_oi`), `bin/`
   (`book-ctl.sh` mit `oi-*`, Monitor und `restore-db.sh` mit oi-Teil), erzeugt `oi.env` (nur wenn
   fehlend, 0600). Startet nur `db` (unverändert ⇒ nichts). API und Recorder bleiben unberührt.
4. **Außerhalb des Finalisierungsfensters** (nicht zwischen 06:00 UTC und dem Abschluss des Vortags):
   `deploy/release.sh "$ID" --migrate 0020`. Ablauf: Härtung vor den Migrationen, `cli.ts up` (genau
   0020; Abbruch nach 5 s Sperrwartezeit, dann einfach wiederholen), Härtung danach (verlangt jetzt
   `dbpriv|orderflow|of_oi_connect=true|of_oi_temp=false|of_oi_create=false`), Passwörter von of_api,
   of_recorder, of_book und **of_oi** (aus `oi.env`), API neu, laufender Trade- und Book-Recorder werden
   umgestellt (siehe oben). Der oi-recorder läuft noch nicht und wird nicht gestartet.
   Bricht die Härtungsprüfung ab („Härtung (…) nicht wie erwartet: <Gründe>"), nennt die Meldung jetzt
   jede verletzte Bedingung mit den gelesenen Werten (z. B. „of_oi (Migration 0020: 1, Rolle: 0) …").
   Vor den Migrationen darf `of_oi` fehlen, solange 0020 nicht angewendet ist und die Rolle nicht
   existiert; existiert sie oder ist 0020 angewendet, wird genau CONNECT verlangt. Nur lesend prüfen:
   `docker exec orderflow-db psql -X -At -U of_admin -d orderflow -c "SELECT version FROM schema_migrations
ORDER BY 1 DESC LIMIT 3" -c "SELECT rolname FROM pg_roles WHERE rolname LIKE 'of_%' ORDER BY 1"`.
   Wurde Schritt 3 vergessen, bricht `release.sh` **nach** dem Anwenden von 0020 ab („oi.env fehlt –
   zuerst deploy/install-server.sh …"); API und Recorder bleiben auf dem bisherigen Release. Dann
   `deploy/install-server.sh` und dasselbe Release erneut **ohne** `--migrate` (0020 ist schon angewendet).
5. **Archivimport** (vor dem Start des oi-recorders, damit dieser nur den laufenden Tag per REST holt):
   `deploy/book.sh oi-import 2025-01-01 <gestern>`. Läuft als `importer` im ops-Profil (of_admin,
   `mem_limit` 1200 MB, `cpus` 1.0), je Symbol nacheinander. Erwartet (gemessen auf dem Mac,
   KONZEPT §13.12): je Symbol ≈ 9 min (Download-gebunden, 4 parallel), ≈ 32 MB Download (metrics
   7,9–8,1 MB + Mark-Preis-Klines 24 MB, beide mit .CHECKSUM geprüft) → zusammen ≈ 18 min und ≈ 64 MB
   unter `/var/lib/orderflow-binance/data/raw/binance-vision` (dürfen danach gelöscht werden; der
   Recorder-Cache-Bereinigung sind sie unbekannt), ≈ 200 980 Zeilen je Symbol, Tabelle ≈ 56 MB. Je Tag
   eine kurze Transaktion, keine Sperre auf fremden Tabellen; Abbruch (Ctrl-C) und Wiederholung sind
   sicher (idempotent). Exit 3 = eine Datei verworfen (Ausgabe `rejected`, z. B. „Zeitbezug unklar oder Datei gemischt"
   oder „widersprüchliche Duplikate"; gemessen: keine) –
   die übrigen Tage sind geschrieben. Erwartete Lücken (fehlende Slots): BTC 44, ETH 48 (Liste
   KONZEPT §13.12); Tage `at` 164 / `shifted` 534 (Stand 2026-11-30 abends – Binance erzeugt das Archiv
   gerade neu, die Aufteilung verschiebt sich).
6. `deploy/book.sh oi-start` – `--profile oi up -d --no-deps oi-recorder`, wartet ≤ 5 min auf
   „healthy" (verlangt `oi.env` und 0020). Er holt die Punkte seit dem Ende des Archivs (heute 00:00 bis
   jetzt, eine Seite je Symbol) und läuft dann im 5-Minuten-Takt (Abruf 60 s nach der Grenze).

Prüfen (alles nur lesend):

- Sofort: `deploy/book.sh oi-health` → `healthy: true`, je Symbol `last` ≤ 10 min alt, `holeSlots` 0,
  `openHoles` leer,
  `archiveNeeded: null`, `errors` 0, `rest.rateLimited` 0, `rssMb` ≈ 60–120 (Grenze 192 MB).
- `deploy/book.sh oi-report` → `oi_hole|Symbol|von|bis|Slots` listet jede Lücke der letzten 30 Tage
  (REST-Bereich und Archiv; erwartet: keine), `oi_rows|…|src1|…` je Monat ab 2025-01, `oi_rows|…|src2` nur heute,
  `oi_day|…|ok|at|…` und `…|ok|shifted|…`, keine `oi_day_bad|`-Zeilen, `oi_gap30|BTCUSDT|0|…` (bzw. die
  bekannten Archivlücken, falls im Fenster), `oi_last|…` jünger als 10 min.
- Nach ≥ 30 min erneut `oi-report`: `oi_gap30` unverändert, `oi_last` aktuell (Naht Archiv → REST
  lückenlos: der erste REST-Punkt ist heute 00:00, der letzte Archivpunkt gestern 23:55).
- `deploy/postcheck.sh <baseline>` (prüft jetzt auch `orderflow-oi-recorder`: healthy oder gültig
  angehalten, kein veröffentlichter Port) und `journalctl -u orderflow-monitor.service -n 3`.
- Trade-/Book-Recorder: `deploy/recorder.sh health`, `deploy/book.sh health` wie nach jedem Release.

Abschalten / Einstellungen (ohne Release):

- Ganz aus: `deploy/book.sh oi-stop` (Haltemarke `oi.stopped`; Monitor und Postcheck melden nur einen
  Hinweis). Wieder an: `deploy/book.sh oi-start` – fehlende Punkte holt er per REST nach (bis ≈ 30 Tage;
  älter → Health `archiveNeeded`, dann `oi-import` für die gemeldeten Tage).
- Schalter im Dienst: `OF_OI: '0'` in `deploy/compose.prod.yml`, `install-server.sh`, dann `oi-stop` +
  `oi-start` – der Prozess läuft untätig weiter (kein REST, keine DB-Schreibzugriffe, Health 200).
- Archiv nachziehen (optional, z. B. monatlich; ergänzt die Verhältnisse und seltene REST-Löcher, ersetzt
  REST-Zeilen nur bei abweichenden Werten und zählt sie in `oi_day.rest_diff`):
  `deploy/book.sh oi-import <von> <gestern>`. Ein nächtlicher Timer ist nicht nötig (REST = Archiv,
  gemessen an 29 Tagen, KONZEPT §13.12).
- Binance erzeugt das metrics-Archiv gerade neu (Zeitbezug, KONZEPT §13.12). Neu importieren mit den
  neuen Dateien: vorher `/var/lib/orderflow-binance/data/raw/binance-vision/futures/um/daily/metrics`
  und `…/markPriceKlines` löschen (vorhandene, geprüfte Dateien werden nie neu geladen), dann
  `oi-import`. Werte gleich → `oi_5m` unverändert.
- Release mit laufendem oi-recorder: `release.sh` stellt ihn zuletzt um (Sekunden; verpasste Punkte holt
  er nach) und endet bei „nicht healthy binnen 3 min" mit **Exit 2** wie beim Book-Recorder.

Rollback:

- Nur den Dienst: `deploy/book.sh oi-stop`.
- Release: `deploy/release.sh --rollback` – enthält das vorige Image keinen oi-recorder, hält
  `release.sh` einen laufenden selbst an (Haltemarke `oi.stopped`).
- Migration 0020 bleibt (ohne oi-recorder schreibt niemand hinein, die API liest die Tabellen noch
  nicht). `cli.ts down` verweigert die Produktionsdatenbank; Entfernen nur bewusst mit
  `0020_oi.down.sql` von Hand (Daten gehen verloren, Archiv ist neu importierbar, REST nur 30 Tage).

## Release LAB-1 (Funding-Sätze, Setup-Labor) – vorbereitet, nicht ausgeführt

Neu (KONZEPT-DAILY-BIAS §5.1, §7.3, §10):

- **Migration 0021:** normale Tabellen `funding_rate` (Schlüssel Symbol + Abrechnungsstunde) und
  `funding_month` (Manifest des Monatsarchivs); keine Hypertables, keine Änderung bestehender Tabellen,
  nur GRANTs an die vorhandenen Rollen `of_oi` (SELECT/INSERT `funding_rate`, SELECT `funding_month`) und
  `of_api` (SELECT), `lock_timeout` 5 s. **Keine neue Rolle, kein neues Secret.**
- **Dienst `funding-recorder`** (Container `orderflow-funding-recorder`, eigenes Profil `funding`, gleiches
  Image): REST `/fapi/v1/fundingRate` stündlich 120 s nach der vollen Stunde (je Symbol eine Anfrage),
  fügt als `of_oi` nur ein (Passwort aus dem vorhandenen `oi.env`). Je Durchgang eine kurze Verbindung
  (of_oi hat CONNECTION LIMIT 2; eine hält der oi-recorder). Kein Port (Health `127.0.0.1:7704` im
  Container), `mem_limit` 192 MB, `cpus` 0.1. **Startet nie von selbst.** Im Code ist `OF_FUNDING`
  standardmäßig 0 (untätig); `compose.prod.yml` setzt 1 für den Fall, dass er gestartet wird.
- **Archivimport:** `importer funding` (Dienst `importer`, ops-Profil, als of_admin, Dateien unter
  `/var/lib/orderflow-binance/data/raw/binance-vision/futures/um/monthly/fundingRate`, je Monat ≈ 1 kB).
- Steuerung über `deploy/book.sh funding-start | funding-stop | funding-health | funding-report |
funding-import FROM TO [SYM]` (Erweiterung von `bin/book-ctl.sh`; kein neues Skript).
- Kein Web/API-Teil. **Für das Labor selbst ist nichts davon nötig:** es läuft auf dem Mac (E8); die
  Funding-Historie für den Mac kommt aus dem Archiv bzw. `funding-sync` gegen eine lokale DB. Der Server
  braucht den Dienst erst für den Tagesplan (LAB-4).

`funding-sync --db` (einmaliges Nachholen) nicht neben dem laufenden Dienst starten: beide nutzen die Rolle
`of_oi` (CONNECTION LIMIT 2, eine Verbindung hält der oi-recorder) – sonst transienter Verbindungsfehler.

Noch **nicht** angepasst (vor einem Dauerbetrieb nachziehen): `release.sh` stellt einen laufenden
funding-recorder bei einem Release nicht um (er bliebe auf dem alten Image), `postcheck.sh` und der
Monitor kennen ihn nicht. `funding-start` gibt das als Hinweis aus; bis es nachgezogen ist, nach jedem
Release `funding-stop` + `funding-start` und `funding-health` selbst prüfen.

Reihenfolge (wie Release B2a; jeder Schritt einzeln freizugeben):

1. Mac: `npm run check` und `npm run test:db:throwaway` grün; `ID=$(deploy/build-release.sh)`.
2. `deploy/preflight.sh`.
3. `deploy/install-server.sh` – überträgt `compose.prod.yml` (Dienst `funding-recorder` im Profil
   `funding`) und `bin/book-ctl.sh` (mit `funding-*`). `oi.env` existiert seit B2a.
4. Außerhalb des Finalisierungsfensters: `deploy/release.sh "$ID" --migrate 0021` (genau 0021; Abbruch nach
   5 s Sperrwartezeit, dann wiederholen). Laufender Trade-/Book-/oi-recorder werden wie bei jedem Release
   umgestellt (siehe B2a).
5. `deploy/book.sh funding-import 2025-01 <Vormonat>` – je Symbol 23 Monate, Sekunden; Exit 3 = eine
   Datei verworfen. Erwartet (gemessen auf dem Mac, 2026-12-02): je Symbol 2 097 Sätze, `missing=0`, nur
   8 h, 22 (BTC) bzw. 28 (ETH) Sätze in Exponentenschreibweise.
6. Optional, erst wenn der Tagesplan (LAB-4) es braucht: `deploy/book.sh funding-start` – holt die Sätze
   seit dem Archivende per REST (≈ 1 Seite je Symbol) und läuft dann stündlich.

Prüfen (nur lesend): `deploy/book.sh funding-report` → `funding_month|…|ok|months=23|…|missing=0|rest_diff=0`,
keine `funding_month_bad|`- und `funding_gap|`-Zeilen, `funding_last|…` jünger als 10 h (nur mit
laufendem Dienst); `deploy/book.sh funding-health` → `healthy: true`, `errors` 0, `gapSettlements` 0.

Abschalten / Rollback: `deploy/book.sh funding-stop` (Haltemarke `funding.stopped`). Migration 0021
bleibt (niemand liest die Tabellen außer `funding-report`); Entfernen nur bewusst mit
`0021_funding.down.sql` von Hand (Archiv und REST sind vollständig neu importierbar).

## Release LAB-1 … LAB-3b (Funding 0021, Laborseite, Laborergebnisse) – vorbereitet, nicht ausgeführt

Gilt für einen Rollout von `main` (mit LAB-3b) auf einen Server mit Release `bcccb54` (B2c). Vollständige
Befehlsfolge mit Vorab-Checks, Abbruchkriterien und Rückweg: Rollout-Plan (Scratch `61-rollout-plan.md`); hier die
Kurzfassung.

**Was das Release mitbringt** (alle Commits seit `bcccb54`, nach Wirkung auf dem Server):

- **Migration 0021** (`funding_rate`, `funding_month`, nur GRANTs an `of_oi`/`of_api`, additiv, `lock_timeout` 5 s) –
  `release.sh … --migrate 0021`. Abschnitt „Release LAB-1" oben.
- **`compose.prod.yml`:** Dienst `funding-recorder` (Profil `funding`, startet nie von selbst) und am `api`-Dienst
  der read-only-Mount `/var/lib/orderflow-binance/lab:/lab:ro` mit `OF_LAB_DIR=/lab/current`,
  `OF_LAB_HEAD=/lab/current/TRIALS-HEAD`. Fehlt `current`, antwortet `/api/v1/lab/results` mit `status: none`; die
  API startet unverändert (lokal nachgestellt). → zuerst `deploy/install-server.sh` (legt auch `…/lab/packs` an).
- **API:** neue, nur lesende Endpunkte `/api/v1/lab/results…` (Dateien, keine DB). Rechenkern lädt erst beim
  ersten Aufruf.
- **Web:** `lab.html` + `assets/lab-*` (eigenes Bundle); im Chart der Menüeintrag „Labor – Setup-Ergebnisse"
  (Menü „⋯"; Chart-Bundle +191 B, gzip +91 B; CSS +264 B). TPO-Rechnung nach `@orderflow/core` umgezogen
  (verhaltensgleich, LAB-2a).
- **nginx-Vorlage:** `location = /lab.html` mit `Cache-Control: no-cache` – wirkt erst mit `deploy/nginx-setup.sh`
  (installiert nur die eigenen Dateien, `nginx -t` vor dem Reload, Rücknahme bei Fehler; Zertifikat vorhanden →
  kein certbot).
- **Recorder/Importer:** Quellcode des Trade-Recorders unverändert; Importer und Book-Recorder nur additiv
  (Funding). Trotzdem erstellt `release.sh` wegen des neuen Images **jeden laufenden Recorder neu** (Abschnitt B2a
  „Ehrlich zu den laufenden Recordern"): Trade-Recorder Spool + REST (keine Datenlücke, ≤ 10 min bis healthy),
  Book-Recorder ≈ 10–20 s (Lücke in `book_gap`, Orderbuch/Liquidationen dieser Sekunden nicht nachholbar),
  oi-recorder Sekunden (verpasste Punkte per REST).
- **Laborergebnisse:** `npm run lab:pack` (Mac) → `deploy/lab.sh push <paket>`; die Arbeit auf dem Server macht
  `bin/lab-ctl.sh` (von `install-server.sh` installiert): Dateien prüfen (Prüfsummen, jede Datei genau ein Eintrag,
  keine `..`/Pfade/Verweise), Rechte 755/644, **vor dem Umschalten** Prüfung des noch inaktiven Pakets im API-Container
  (`apps/api/src/cli/lab-check.ts`), atomares Umschalten des relativen Symlinks `current`, Nachprüfung über die laufende
  API. Abgewiesene Pakete werden sofort gelöscht; bei Fehler bleibt bzw. kommt der vorige Stand. Verlauf
  `…/lab/history` (nur erfolgreich aktive Pakete); `rollback` wählt nur daraus (nach `off` das vor `off` aktive) und
  stellt bei fehlgeschlagener Prüfung zurück. **Abgebrochener push** (Verbindung weg): denselben Befehl wiederholen –
  eine inaktiv liegengebliebene Übertragung derselben ID wird ersetzt und fortgesetzt; ist sie schon aktiv, endet push
  ohne Änderung; `deploy/lab.sh status` zeigt den Stand. Kein Container-Neustart. Mehrfaches `rollback` pendelt zwischen den beiden zuletzt
  aktiven Paketen (jedes `rollback` wird selbst zum jüngsten Verlaufseintrag); weiter zurück geht es nicht. Ein zweiter
  gleichzeitiger ändernder Lauf bricht mit „läuft schon" ab (`flock`, sonst `mkdir`-Sperre). Läuft der API-Container
  nicht, ändern `push`/`rollback` nichts und löschen nichts (nach einem Release-Rollback auf ein Image ohne
  `lab-check.ts` bleibt nur `off`).

Ausgaben aller Befehle, die den Server berühren, laufen durch `deploy/bin/mask.sh <protokoll> <befehl…>`: IPv4/IPv6 →
`<ip>`, Ziel-Host → `<host>`, Kopie ins Protokoll, Exit-Code des Befehls bleibt erhalten.

Reihenfolge (jeder Schritt einzeln freizugeben; vollständige Befehle mit Zustandsdatei
`~/.cache/orderflow-binance/state/rollout-lab3b.env`, erwarteten Ausgaben und Abbruchkriterien im Rollout-Plan). Wie
in „Recorder-Rollout" aus einer **sauberen Arbeitskopie** des freigegebenen Commits
(`git worktree add --detach /Users/ranky/webroot/ofb-rel-<kurzhash> <commit>`, `deploy/.env.deploy` hineinkopieren,
`npm ci`):

1. Mac: `npm run check`, `npm run test:db:throwaway`; `ID=$(deploy/build-release.sh | tail -1)`;
   `PACK=$(npm run -s lab:pack | tail -1)`.
2. Nur lesend: Release `bcccb54`, Migration 0020, kein `…-ops-run-…`/`…-importer-run-…`-Container, Transfer leer,
   Recorder-Health, die vier eigenen nginx-Dateien gleich der Vorlage von `bcccb54`; Uhrzeit 09:00–20:00 UTC.
3. `BASE=$(deploy/preflight.sh | tail -1)`.
4. `deploy/install-server.sh` – wie immer auch `systemctl daemon-reload` (nur eigene Units) und
   `docker compose … up -d --wait db` (Definition unverändert ⇒ kein Neustart); danach
   `deploy/postcheck.sh "$BASE" --neighbours-only`.
5. Außerhalb des Finalisierungsfensters: `deploy/release.sh "$ID" --migrate 0021`.
6. `deploy/postcheck.sh "$BASE"`, Health der Recorder.
7. Optional: `diff` der vier nginx-Dateien gegen die neue Vorlage (nur der `lab.html`-Block), `deploy/nginx-setup.sh`,
   `deploy/postcheck.sh "$BASE"`.
8. `deploy/lab.sh push "$PACK"`; `deploy/lab.sh status`.

Rückweg: Laborseite `deploy/lab.sh off`; Release `deploy/release.sh --rollback` (0021 bleibt, das alte Image
ignoriert Tabellen und `OF_LAB_*`); nginx-Block ist harmlos (bleibt). Lokal (Mac): nach dem Merge den Hauptcheckout
auf `main` ziehen, sonst liest eine lokal gestartete API einen veralteten `setups/TRIALS-HEAD` („Kopf liegt zurück").

## Refill R1 (Nachrechnung nachgeladener Liquidität, Migration 0022) – vorbereitet, nicht ausgeführt

Konzept: `docs/KONZEPT-REFILL.md`. Termin: R1 spätestens **Do 2026-12-11** ausrollen; `book_diff` ab 2026-11-30 fällt
ab 2026-12-14 täglich heraus (Aufbewahrung 14 Tage, wird nicht verlängert). Vollständige Befehlsfolge mit
Zustandsdatei, Abbruchkriterien und Rückweg: Rollout-Plan (Scratch `refill-rollout-r1.md`); hier die Kurzfassung.

**Was das Release mitbringt** (Wirkung auf dem Server):

- **Migration 0022** (additiv, `lock_timeout` 5 s, nur neue Objekte und GRANTs): `refill_episode`, `refill_probe`
  (Hypertables 1 Tag, Columnstore nach 4 Tagen, dauerhaft), `refill_hour`, `refill_gap`, `refill_status`, Funktion
  `of_refill_open_day`, Rolle `of_refill` (liest `symbol`/`book_*`, schreibt nur `refill_*`, CONNECTION LIMIT 3,
  `statement_timeout` 300 s). `release.sh "$ID" --migrate 0022` setzt danach das Passwort aus `refill.env`.
- **`install-server.sh`**: erzeugt `/etc/orderflow-binance/refill.env` (einmalig, 0600, nie ausgegeben) und
  `/var/lib/orderflow-binance/refill` (0700, UID 10001; Zwischendateien und ggf. nachgeladene Vision-Dateien);
  `harden-db.sql`/`verify-db.sql`/`export-roles.sql` kennen `of_refill`.
- **`compose.prod.yml`**: Dienst `refill-batch` im Profil `ops` (startet nie von selbst; `run --rm`): 768 MB hart (gemessen anon ≤ 506 MB am Extremtag im schlimmsten Fall),
  `cpus` 1.0, `oom_score_adj` 1000, `read_only`, Rohdaten `/var/lib/orderflow-binance/data/raw` nur lesend.
- **Image**: zusätzlich `apps/refill`. Wie bei jedem Release erstellt `release.sh` die laufenden Recorder neu
  (Book-Recorder ≈ 10–20 s Lücke in `book_gap`; die Nachrechnung markiert Episoden ±30 s um solche Lücken).

**Bedienung** (alle über `deploy/book.sh`, Ausgaben durch `deploy/bin/mask.sh`):

| Befehl                                                               | Wirkung                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `refill-status [TAGE]`                                               | nur lesend: je Symbol-Tag `state` der gespeicherten Daten (`ok`, `tail_pending`, `none`) und getrennt der letzte Lauf (`run=running\|done\|failed\|refused` mit Grund), Episoden, Stichprobe unter F, Laufzeit, RSS, Prüfwerte (Schnappschuss-/REST-Abweichungen, gekennzeichnete Zeiträume, unentdeckte Lücken, Σ G gegen Σ Trades), Größen, Beginn der Rohdaten, Lücken |
| `refill-measure TAG [SYM]`                                           | Messlauf R0: Verteilungen je Mindestgröße-Kandidat als JSON (stdout), schreibt nichts in die DB                                                                                                                                                                                                                                                                           |
| `refill-day TAG [SYM] [--force] [--allow-degrade]`                   | einen Tag ersetzen (idempotent, eine Transaktion; komprimierte Chunks werden vorher entpackt)                                                                                                                                                                                                                                                                             |
| `refill-backfill VON BIS [SYM] [--redo] [--force] [--allow-degrade]` | Tage aufsteigend, je Tag beide Symbole; `ok`-Tage nur mit `--redo`                                                                                                                                                                                                                                                                                                        |
| `refill-stop`                                                        | laufenden `refill-batch` beenden (SIGTERM, 30 s). **Strg-C am Mac beendet ihn nicht** (ssh ohne Terminal)                                                                                                                                                                                                                                                                 |

Schutz:

- vor **jedem** Symbol-Tag: nicht 07:45–09:30 UTC und nicht, solange Importer/Finalisierung die Sperre 7042025 halten
  (Backfill hält mit Exit 3 an; `--force` übergeht beides – nur nach Prüfung);
- höchstens ein Lauf (Sperre 7042029); schreibende Befehle brechen unter 15 GB freiem Platz ab; `book_diff` wird
  stundenweise mit 500 ms Pause gelesen;
- **Daten**: fehlt die Vision-Datei des Tages, wird nichts geschrieben; ein gespeicherter `ok`/`tail_pending`-Tag wird
  nie durch schlechtere Daten ersetzt (Rohdaten beginnen nach dem Vorlauf, weniger Buchnachrichten, schlechterer
  Zustand) – der Lauf endet mit `run=refused`. Übergehen nur mit `--allow-degrade` und nur bewusst.
  **Kein `--redo` über Tage, deren `book_diff` ganz oder teilweise abgelaufen ist** (`refill-status` zeigt
  `book_diff_from`).

`refill-status` zeigt je Tag den Zustand der gespeicherten Daten (`ok`, `tail_pending`, `none`) und getrennt den letzten
Lauf (`run=running|done|failed|refused`). Nach `refill-stop` bleibt `run=running` stehen, bis der Tag neu gerechnet
wird; die gespeicherten Daten sind unverändert (nachgestellt: Abbruch während der Schreibtransaktion → keine
Sitzung, keine Sperre, keine Zeile bleibt zurück).

**Wiederholung**: Ein Tag mit `run=failed` oder `state=tail_pending` (Vision-Datei des Folgetags fehlte) wird mit
`refill-day TAG` bzw. `refill-backfill … --redo` ersetzt, solange seine Rohdaten noch da sind. Zwischendateien liegen
unter `/var/lib/orderflow-binance/refill`; jeder Lauf löscht Reste abgebrochener Läufe (> 1 h) und nachgeladene
Vision-Dateien, die älter als 3 Tage sind.

**Release-Schritt Passwort**: `release.sh` setzt das Passwort von `of_refill` über den `ops`-Dienst (bindet
`refill.env` ein, nachgestellt mit einer lokalen Compose-Instanz). Scheitert der Schritt nach angewendeter 0022
(z. B. `refill.env` fehlt), bleibt die API auf dem bisherigen Release; nach `install-server.sh` dasselbe Release
**ohne** `--migrate` erneut ausrollen (0022 ist schon angewendet, die ausstehende Liste ist leer).

**Täglicher Lauf**: systemd-Timer `orderflow-refill`, siehe „Refill-Tageslauf (Timer)" unten.

**Rückweg**:

1. Daten eines Tages verwerfen und neu rechnen: `refill-day TAG` (ersetzt).
2. Alle Refill-Daten leeren (behält Schema und Rolle; **nicht wiederherstellbar**, sobald die Rohdaten abgelaufen sind):
   im ops-Container als `of_admin`
   `TRUNCATE refill_episode, refill_probe, refill_hour, refill_gap, refill_status;` (mit 0024 zusätzlich
   `refill_cand, refill_cand_hour, refill_cand_day`).
3. Migration zurück: `… run --rm -T ops node packages/db/src/cli.ts down 3 --yes` (entfernt 0024, 0023 und 0022 samt
   Daten und Rechten; die Rolle bleibt ohne Rechte bestehen). Ohne 0024 `down 2`, ohne 0023 `down 1`. Vorher mit
   `… cli.ts status` prüfen, welche Migration oben liegt – `down 1` nimmt immer nur die oberste zurück.
4. Release zurück: `deploy/release.sh --rollback` – 0022 kann bleiben (das alte Image kennt die Tabellen nicht).

## Refill R3 (Ebene „Refill" im Chart, vorläufig, Migration 0023) – vorbereitet, nicht ausgeführt

Voraussetzung: R1 ausgerollt (0022, `refill_*` gefüllt). Vertrag: `docs/REFILL-API.md`; Regel: `docs/KONZEPT-REFILL.md` §10.
Vollständige Befehlsfolge mit Zustandsdatei, Abbruchkriterien und Rückweg: Rollout-Plan (Scratch `refill-rollout-r3.md`).

**Was das Release mitbringt:**

- **Migration 0023** (nur Rechte, `lock_timeout` 5 s, keine Daten-, Schema- oder Indexänderung): `of_api` liest
  `refill_episode`, `refill_hour`, `refill_gap`, `refill_status` (schon seit 0022 gewährt, hier idempotent);
  `refill_probe` wird `of_api` **entzogen** (die API braucht die Stichprobe nicht).
- **`sql/harden-db.sql`** liefert die Zeile `apirefill|…`; `harden_check` verlangt nach angewendeter 0023 genau
  `apirefill|episode=true|hour=true|gap=true|status=true|probe=false`. **`release.sh` benutzt die Fassung auf dem
  Server** – sie kommt nur mit `install-server.sh` dorthin. `release.sh` bricht deshalb vor allem anderen ab, wenn
  `sql/harden-db.sql` auf dem Server vom Arbeitsbaum abweicht.
- **API**: neuer Endpunkt `GET /api/v1/refills`, `/symbols` je Symbol `refills` und `limits.refills`. Ohne 0023
  funktioniert die Ebene ebenfalls (0022 hat die Leserechte).
- **Web**: Ebene „Refill" (Standard aus). Ein alter Browser ignoriert die neuen Felder; ein neuer Browser gegen einen
  alten Server sperrt den Schalter („Server kündigt die Refill-Ebene nicht an").
- Last: je Anfrage höchstens 2,5 Mio. gelesene Episoden (`refill_hour`), Ortsfilter höchstens über 14 Tage mit
  Refill-Daten (1-min-Bars/Tagesprofile nur dieser Tage), Antwort ≤ 10 000 Kandidaten; gemessen am Mac ohne
  Parallelarbeiter ≤ ≈ 1 s im teuersten Fall (`docs/REFILL-API.md`). **Nach dem Rollout einmal messen**: Log-Feld
  `dbMs` der Zeilen `/api/v1/refills`.

**Ablauf (Reihenfolge wichtig):**

1. `deploy/install-server.sh` – überträgt `sql/harden-db.sql` (und `compose.prod.yml`, `bin/*`); ändert die DB nicht.
2. `deploy/release.sh "$ID" --migrate 0023` – Härtung vor der Migration (0023 offen: keine Prüfung der
   `apirefill`-Zeile), `up 0023_refill_api`, Härtung danach mit der neuen Zeile, Passwörter, API neu.

**Wiederanlauf**, falls 2. nach angewendeter 0023 abbricht (z. B. Schritt 1 ausgelassen, Härtungszeile fehlt): die API
bleibt auf dem bisherigen Release (liest `refill_*` nicht, 0023 schadet ihr nicht). `deploy/install-server.sh`, dann
**dasselbe Release ohne `--migrate`**: `deploy/release.sh "$ID"` (0023 ist angewendet, die ausstehende Liste leer;
`release.sh` bricht sonst selbst ab und nennt die Liste).

**Rückweg**: Release zurück (`deploy/release.sh --rollback`; 0023 kann bleiben – das alte Image liest die Tabellen
nicht, der Rollback prüft die Härtung nicht). Migration zurück: `… run --rm -T ops node packages/db/src/cli.ts down 1
--yes` (nur die oberste, 0023: gibt `of_api` wieder SELECT auf `refill_probe`, Stand nach 0022).
Liegt 0024 schon darüber, zuerst 0024 zurücknehmen (s. R3b), dann `down 1` für 0023.

## Refill R3b (Tagestabelle der Kandidaten, Migration 0024) – vorbereitet, nicht ausgeführt

Voraussetzung: R3 ausgerollt (0023). Vertrag: `docs/REFILL-API.md` („Tagestabelle der Kandidaten"); Konzept:
`docs/KONZEPT-REFILL.md` §11.

- **Migration 0024** (additiv, `lock_timeout` 5 s): neue Tabellen `refill_cand` (Hypertable, Columnstore nach 4 Tagen),
  `refill_cand_hour`, `refill_cand_day`; `of_refill_open_day` öffnet auch komprimierte `refill_cand`-Chunks; Rechte
  `of_refill` schreibt, `of_api` liest. Keine Änderung an bestehenden Tabellen.
- **`sql/harden-db.sql`** liefert `refillcand|…` (alle drei Tabellen: of_api nur lesend, of_refill SELECT/INSERT/
  DELETE und UPDATE auf `refill_cand_day`); `harden_check` verlangt nach 0024
  `refillcand|api_read=true|api_write=false|refill_write=true`.
- **API** liest nur noch `refill_cand`. Tage ohne Ableitung gelten als `not_computed` (Band „nicht berechnet"),
  bis der Nachfüll-Befehl gelaufen ist – zwischen Schritt 2 und 3 zeigt die Ebene daher kurz nichts.
- **Batch** schreibt die Tagestabelle ab jetzt in derselben Transaktion wie den Tag – auch der normale Tageslauf
  (`refill-day`, `refill-backfill`, ein späterer Timer darauf) füllt sie also automatisch mit. Ein Tag, dessen
  Episoden vorhanden, aber nicht (passend) abgeleitet sind (z. B. unter dem R3-Image neu gerechnet, oder nach
  geänderten Symbol-Einheiten), wird vom normalen Lauf **nicht** nachgezogen (`refill-backfill` überspringt ok-Tage):
  dafür `deploy/book.sh refill-cand`. `deploy/book.sh refill-status` zeigt solche Tage als `cand=fehlt` und am Ende
  `cand_missing|N|…`.

**Schritte:**

1. `deploy/install-server.sh` (neue `bin/book-ctl.sh` mit `refill-cand`, neue `sql/harden-db.sql`).
2. `deploy/release.sh "$ID" --migrate 0024` – Härtung vor/nach, `up 0024_refill_cand`, API neu.
3. Nachfüllen aus `refill_episode` (keine Rohdaten nötig, Server 30.11.–06.12.):
   `deploy/book.sh refill-cand` (ohne Argumente: alle gespeicherten Tage, nur fehlende/veraltete; je Tag eine
   Transaktion; nimmt die Refill-Sperre, also nicht parallel zu `refill-day`). **Außerhalb des Ruhefensters
   07:45–09:30 UTC** – im Fenster bzw. bei gehaltener Importer-Sperre hält es vor dem nächsten Tag mit Exit 3 an
   (`--force` übergeht). Erneut aufrufbar. Danach `deploy/book.sh refill-status`: kein `cand=fehlt` mehr.
4. Messen (Mess-URLs im Bericht R3b): `dbMs`, `cache` und `src` stehen je Anfrage im JSON-Log der API
   (`docker logs --since 15m orderflow-api 2>&1 | grep '/api/v1/refills'`); `cache: "miss"` heißt, die DB wurde
   gefragt. Kalt = erste Anfrage nach Neustart von DB bzw. API; warm = dieselbe Anfrage mit `min` um 1 USDT
   verändert (neuer Cache-Schlüssel, praktisch dieselben Zeilen). Erwartet: 1m/5m Standard < 300 ms; volle Stücke
   (15m/1h) warm bis ≈ 0,3 s, kleinste Schwellen bis ≈ 1 s – Hochrechnung, nicht gemessen.

**Wiederanlauf**, falls 2. nach angewendeter 0024 abbricht: `deploy/install-server.sh`, dann dasselbe Release ohne
`--migrate`. Bricht 3. ab (oder Exit 3): erneut aufrufen (fertige Tage werden übersprungen).

**Rückweg** – Reihenfolge einhalten:

1. Release zurück: `deploy/release.sh --rollback` (das R3-Image liest `refill_episode` und ignoriert die neuen
   Tabellen; 0024 kann bleiben).
2. Nur falls 0024 weg soll, **erst danach**: `… cli.ts down 1 --yes` (entfernt die drei Tabellen samt Daten und
   stellt `of_refill_open_day` auf den Stand von 0022 zurück). Umgekehrt (down bei laufendem R3b-Image) scheitert
   jeder `refill-day`/`refill-backfill` vollständig (die Ableitung in derselben Transaktion findet `refill_cand`
   nicht, der ganze Tag wird zurückgerollt) und die API meldet „Refills nicht verfügbar".
3. **Erneuter Rollout von R3b** danach: wie oben (mit `--migrate 0024`, falls zurückgenommen), und **immer**
   `deploy/book.sh refill-cand` – unter dem R3-Image neu gerechnete Tage sind sonst nicht abgeleitet und erscheinen
   als „nicht berechnet" (`refill-status`: `cand=fehlt`).

## Refill-Tageslauf (Timer `orderflow-refill`) – vorbereitet, nicht ausgeführt

Voraussetzung: R1 ausgerollt (0022) und der Rückstand seit 2026-11-30 nachgerechnet (`refill-backfill`); der Timer
holt sonst selbst nach, was noch Rohdaten hat (je Symbol-Tag ≈ 8 min).

**Was läuft:** `orderflow-refill.timer` startet täglich um **10:00, 12:00, …, 22:00 UTC** (± 2 min)
`/opt/orderflow-binance/bin/orderflow-refill`. Das Skript ermittelt die Regelversion des Batches (`book.sh refill-rv`:
`REFILL_RULE_VERSION` im Image des aktuellen Release, je Release in `/run/orderflow-refill.rv` zwischengespeichert),
fragt in der DB je Symbol-Tag der letzten 14 Tage `refill_status` dieser Regelversion und den Beginn von `book_diff`
ab und ruft für jeden fälligen Tag (älteste zuerst) `book-ctl.sh refill-backfill TAG TAG SYMBOL` auf – nie `--redo`,
`--allow-degrade` oder `--force`. Die Ausgabe des Batches läuft laufend ins Journal. Die schreibenden und lesenden
`refill-*`-Aufrufe von `book-ctl.sh` starten den Container mit `--no-deps`: ein unbeaufsichtigter Lauf erstellt den
DB-Container nie neu (ohne laufende DB scheitert er an der Verbindung; das Skript prüft die DB vorher).

| Zustand des Symbol-Tags (Regelversion des Batches)                            | Timer                                                                                             |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `ok`                                                                          | nichts                                                                                            |
| fehlt / `none` (auch nach `failed`)                                           | rechnen, sobald die Vision-Datei des Tages vorliegt                                               |
| `tail_pending`                                                                | erneut rechnen, sobald der Folgetag abgeschlossen ist und seine Vision-Datei vorliegt (dann `ok`) |
| letzter Lauf `refused` (Überschreibschutz)                                    | nichts – Entscheidung von Hand, der Monitor meldet den Tag                                        |
| nur in einer **anderen** Regelversion gerechnet                               | nichts – Neuberechnung nach rv-Wechsel ist ein bewusster Schritt von Hand (unten), kein Befund    |
| heute (UTC) schon 2 Fehlschläge (`OF_REFILL_MAX_FAILS_PER_DAY`)               | nichts bis 00:00 UTC (`/var/lib/orderflow-binance/refill-timer.state`)                            |
| Rohdaten nicht mehr vollständig (`book_diff` beginnt nach Tag − 35 min)       | nichts (nicht mehr nachholbar)                                                                    |
| in `/opt/orderflow-binance/refill.skip` (Zeile `TAG [SYMBOL]`, `#` Kommentar) | nichts (z. B. Tag ohne Buchdaten nach Recorder-Ausfall)                                           |

Normalfall: Tag D wird am Tag D + 1 um 10:00 UTC `tail_pending` und am Tag D + 2 um 10:00 UTC `ok` (≈ 4 Läufe à
≈ 8 min je Tag). „Vision-Datei vorhanden" = im Recorder-Archiv bzw. im Arbeitsverzeichnis, sonst HEAD-Anfrage an
`data.binance.vision`. Uhrzeit: nach dem Ruhefenster 07:45–09:30 UTC (Finalisierung); die Tagesdateien erschienen
2026-10-23…12-06 meist 06:45–08:40 UTC, vereinzelt 09:10–14:53 UTC – die späteren Zeitpunkte holen das nach.

**Fehlerfälle:**

- Batch Exit 3 (Ruhefenster, Importer-/Finalisierungssperre) → Lauf endet ohne Fehler, nächster Zeitpunkt.
- anderer Refill-Lauf (von Hand über `book.sh`: Container `refill-batch` oder Sperre 7042029) → vertagt, kein Fehler.
  Startet jemand von Hand, während der Timer gerade einen Symbol-Tag rechnet, scheitert der Handlauf sofort an der
  Sperre (nichts passiert); gewinnt der Handlauf in den Sekunden zwischen zwei Symbol-Tagen, vertagt der Timer.
- Vision-Datei fehlt → wartet (Journal), nächster Zeitpunkt.
- DB (noch) nicht erreichbar, z. B. direkt nach einem Neustart (`Persistent=true` holt einen verpassten Zeitpunkt
  sofort nach): bis 10 × 30 s warten, dann vertagt (Exit 0). Ein Dauerausfall meldet der DB-Check des Monitors.
- Kandidatenabfrage scheitert bei **erreichbarer** DB (SQL-, Rechte-, Schemafehler; geprüft mit `SELECT 1`) → Exit 1,
  nie still vertagt; `--check` meldet das als Alarm.
- Symbol-Tag `failed`/`refused`, Regelversion nicht ermittelbar → Unit `failed` (Exit 1); die übrigen Tage laufen
  weiter. Höchstens 2 Fehlschläge je Symbol-Tag und UTC-Tag, danach Ruhe bis zum nächsten Tag.
- `systemctl stop orderflow-refill.service` bzw. Zeitlimit (11 h): systemd schickt allen Prozessen SIGTERM, das Skript
  ruft immer `book-ctl.sh refill-stop` (`docker stop -t 30` der `refill-batch`-Container); der Tag bleibt unverändert
  (`run=running` bis zum nächsten Lauf). Ob ein beendeter `…-run-…`-Container liegen bleibt, zeigt `refill-check`
  (Probelauf unten); falls ja: `ssh <host> 'docker rm <name>'`.

**Überwachung** (`orderflow-monitor`, nur solange der Timer eingeschaltet ist). Ein offener Refill-Tag darf den
Gesamtzustand nicht tagelang auf UNHEALTHY halten – sonst bliebe ein neuer Ausfall (Recorder, API) stumm, weil
healthchecks.io nur beim Zustandswechsel benachrichtigt. Daher:

- **Hinweis** (Journalzeile `info: refill: …`, Gesamtzustand bleibt `healthy`): Unit `orderflow-refill.service`
  `failed`; ein Symbol-Tag mit noch vollständigen Rohdaten ist nicht `ok` und älter als 3 Tage
  (`OF_REFILL_GRACE_DAYS`; Tag D ist normal am Tag D + 2 `ok`) oder sein letzter Lauf war `failed`/`refused`.
- **Alarm** (UNHEALTHY, `/fail`): sobald die kürzeste Restzeit bis zum Verfall der Rohdaten ≤ 5 Tage ist
  (`OF_REFILL_ALARM_LEFT_DAYS`; Verfall ≈ D + 14 Tage aus der Retention-Policy von `book_diff`); wenn seit mehr als
  36 h kein Lauf erfolgreich beendet wurde (`OF_REFILL_STALE_H`; „erfolgreich" = alles Fällige gerechnet, nichts
  fällig oder nur Warten auf Vision-Dateien – nicht: vertagt oder Fehler; Zeitpunkt in
  `/var/lib/orderflow-binance/refill-timer.last-ok`, `install-server.sh --enable-refill` legt beim ersten Einschalten
  eine Startmarke an); wenn die Prüfabfrage bei erreichbarer DB scheitert; oder wenn die Regelversion nicht
  ermittelbar ist. So fällt ein Timer, der systematisch nicht durchkommt, auch ohne `HC_REFILL_PING_URL` auf.
  Beispiel: `refill: 1 Symbol-Tag(e) nicht ok (rv 1), kürzeste Restzeit der Rohdaten ≈ 4 Tag(e) – danach …`.
- **Hinweis (R3b):** gespeicherte Tage ohne passende Kandidaten-Tagestabelle (`refill-status`: `cand=fehlt`). Der
  Timer zieht sie **nicht** nach (sein Lauf leitet nur neu geschriebene Tage ab) → `deploy/book.sh refill-cand`.
  `refill-check` zeigt die Zahl als `cand_missing|N|…`. Ein laufendes `refill-cand` ist ein `refill-batch`-Container
  mit der Sperre 7042029: der Timer vertagt sich dann wie bei jedem anderen Handlauf.
- **Optional früh:** eigener healthchecks-Check nur für den Refill – `HC_REFILL_PING_URL=https://hc-ping.com/<uuid>`
  zusätzlich in `/etc/orderflow-binance/healthcheck.env` (eigene UUID, vom Nutzer). Ohne die Variable wird nichts
  gesendet. Ping ohne Refill-Befund, sonst `/fail` mit den Befunden (schon bei Hinweisen).
- Von Hand: `ssh <host> /opt/orderflow-binance/bin/orderflow-refill --check` bzw. `deploy/book.sh refill-check`.
- Jeder Monitor-Befund wird nach 60 s einmal nachgeprüft (`OF_MONITOR_RECHECK_S`), damit der kurze API-Neustart eines
  Rollouts keinen Alarm und kein `failed` hinterlässt.

**Regelversion (rv) wechseln:** Der Timer rechnet nur in der Regelversion des laufenden Images. Tage, die nur in einer
anderen Regelversion gerechnet sind, rechnet er **nicht ungefragt neu** und meldet sie nicht (kein Lauf von ≈ 4 h,
keine Alarmflut). Neue Tage (ohne Zeile) rechnet er ab dem Release in der neuen rv. Neuberechnung alter Tage ist ein
bewusster Schritt: `deploy/book.sh refill-backfill VON BIS` (ohne `--redo`; nur Tage mit vollständigen Rohdaten, siehe
`refill-status` → `book_diff_from`); danach führt der Timer sie wie jeden anderen Tag weiter (`tail_pending` → `ok`).
Achtung: Ein Tag, der beim Wechsel in der alten rv `tail_pending` war, bleibt dort ohne Hinweis liegen (der Timer
rechnet ihn weder in der alten noch ungefragt in der neuen rv). Solche Tage gleich nach dem Release-Wechsel mit
`refill-status` heraussuchen und von Hand in der neuen rv rechnen, solange ihre Rohdaten vollständig sind.

**Einschalten mit Probelauf und Abbruchtest** (außerhalb 07:45–09:30 UTC; ≈ 45 min; nach dem 07.12. gibt es sofort
fällige Tage, z. B. 06.12. `tail_pending` und 07.12. fehlend):

**Zusammen mit R3b** (ein Stand, ein `install-server.sh`): Schritt 0 → R3b-Schritte 1–4 („Refill R3b" oben:
`install-server.sh`, `release.sh "$ID" --migrate 0024`, `refill-cand`, Messung) → hier ab Schritt 2 (Schritt 1 ist mit
R3b-1 erledigt). Der Timer bleibt dabei aus, bis Schritt 11 ihn einschaltet.

| #   | Art     | Befehl (Mac)                                                                                                                                                                                                  | Erwartung / Abbruchkriterium                                                                                                                                                                                                                                                                                                                                                                                        |
| --- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0   | lesend  | „Vorbedingung" unter der Tabelle                                                                                                                                                                              | Arbeitskopie sauber, gleich gemergtem main und dem am Server aktiven Release; nur erwartete Unterschiede, sonst Abbruch                                                                                                                                                                                                                                                                                             |
| 1   | ändernd | `deploy/install-server.sh`                                                                                                                                                                                    | installiert Skript, Units, Monitor; Timer bleibt **aus**                                                                                                                                                                                                                                                                                                                                                            |
| 2   | lesend  | `ssh <host> 'systemd-analyze verify /etc/systemd/system/orderflow-refill.service /etc/systemd/system/orderflow-refill.timer; systemd-analyze calendar --iterations=3 "*-*-* 10,12,14,16,18,20,22:00:00 UTC"'` | keine Meldung zu den Units (Warnungen zu fremden Units ignorieren); nächste 3 Zeitpunkte in UTC                                                                                                                                                                                                                                                                                                                     |
| 3   | lesend  | `deploy/book.sh refill-rv` und `deploy/book.sh refill-check`                                                                                                                                                  | `1 1` (rv, dv); `timer\|disabled`, `container\|keiner`, `lock\|7042029\|frei`, `sessions\|0`                                                                                                                                                                                                                                                                                                                        |
| 4   | lesend  | `ssh <host> /opt/orderflow-binance/bin/orderflow-refill --check`                                                                                                                                              | leer oder `warn: …` mit den erwarteten offenen Tagen                                                                                                                                                                                                                                                                                                                                                                |
| 5   | ändernd | `ssh <host> 'rm -f /run/orderflow-refill.rv && systemctl start --no-block orderflow-refill.service'` (ohne Cache ermittelt die gehärtete Unit die rv selbst)                                                  | startet den ersten Lauf (Härtung der Unit wird hier geprüft)                                                                                                                                                                                                                                                                                                                                                        |
| 6   | lesend  | `ssh <host> 'journalctl -u orderflow-refill.service -n 40 --no-pager'` (nach ≈ 1–2 min, ggf. wiederholen)                                                                                                     | `… – fällig`, `Start BTCUSDT …`, laufende Batch-Zeilen. Abbruch bei `Regelversion nicht ermittelbar`, `permission denied` oder `read-only file system` (Ursache steht dahinter; Diagnose: `ssh <host> 'systemd-run --wait --pipe -p ProtectHome=read-only -p ProtectSystem=full -p PrivateTmp=yes /opt/orderflow-binance/bin/book-ctl.sh refill-rv'`; ggf. `ProtectHome=read-only` aus der Unit nehmen, neu prüfen) |
| 7   | lesend  | `deploy/book.sh refill-check`                                                                                                                                                                                 | `unit\|active=activating`, ein `container\|…-run-…\|Up …`, `lock\|7042029\|gehalten`, `sessions\|2`                                                                                                                                                                                                                                                                                                                 |
| 8   | ändernd | `ssh <host> 'systemctl stop orderflow-refill.service'` (Abbruchtest; ≤ 90 s)                                                                                                                                  | Journal: `SIGTERM – beende laufenden refill-batch`                                                                                                                                                                                                                                                                                                                                                                  |
| 9   | lesend  | `deploy/book.sh refill-check`                                                                                                                                                                                 | `unit\|active=inactive`, `container\|keiner` (sonst Rest notieren, `ssh <host> 'docker rm <name>'`), `lock\|…\|frei`, `sessions\|0`, Status des abgebrochenen Tags unverändert (`run=running`)                                                                                                                                                                                                                      |
| 10  | ändernd | `ssh <host> 'systemctl start orderflow-refill.service'` (blockiert bis zum Ende, ≈ 35 min)                                                                                                                    | Journal `Ende: N von N …, Exit 0`; `refill-check`: 06.12. `ok`, 07.12. `tail_pending`                                                                                                                                                                                                                                                                                                                               |
| 11  | ändernd | `deploy/install-server.sh --enable-refill`                                                                                                                                                                    | `list-timers` zeigt den nächsten Zeitpunkt                                                                                                                                                                                                                                                                                                                                                                          |
| 12  | lesend  | `deploy/book.sh refill-status 3`; nach 5 min `ssh <host> 'journalctl -u orderflow-monitor.service -n 3 --no-pager'`                                                                                           | `timer\|enabled\|next=…`; Monitor `healthy`; optional `HC_REFILL_PING_URL` einrichten                                                                                                                                                                                                                                                                                                                               |

**Vorbedingung (Schritt 0, nur lesend):** `install-server.sh` überträgt `compose.prod.yml`, `sql/` und `bin/` aus dem
**lokalen Arbeitsbaum** und führt `compose up -d --wait db` aus (vorhandene DB: `--no-recreate`). Ein abweichender
Stand würde Dateien am Server zurückdrehen; eine abweichende db-Konfiguration wird nicht angewendet, sperrt aber
`release.sh` bis `deploy/db.sh apply`. Deshalb nur aus einer
sauberen Arbeitskopie des gemergten main: entweder gleich dem am Server aktiven Release, oder genau der Commit, der
direkt danach mit `release.sh` ausgerollt wird. Einen eigenen Wrapper für diesen Vergleich gibt es nicht (`release.sh`
macht ihn nur im Rahmen eines Releases); von Hand:

```bash
git status --short                      # leer
ssh <host> "sed -n 's/^OF_RELEASE=//p' /opt/orderflow-binance/.env"   # …-<SRV>: Commit des aktiven Release
F="compose.prod.yml sql/*.sql bin/restore-db.sh bin/orderflow-monitor bin/hot-chunks.sh bin/recorder-ctl.sh bin/book-ctl.sh bin/lab-ctl.sh bin/orderflow-refill bin/db-ctl.sh"
diff <(cd deploy && shasum -a 256 $F) <(ssh <host> "cd /opt/orderflow-binance && sha256sum $F 2>&1")
git diff --name-only <SRV> HEAD -- deploy/compose.prod.yml deploy/sql deploy/bin   # erwartete Unterschiede
```

Erwartet: Der `diff` zeigt genau die Dateien aus `git diff --name-only` (soweit installiert; neue wie
`bin/orderflow-refill` fehlen am Server). Insbesondere `compose.prod.yml` ohne Unterschied, wenn sie dort nicht
steht. Jeder andere Unterschied (am Server von Hand geändert, oder ein
Stand aus einem anderen Zweig) → abbrechen und klären.

Am Server ändert das: `/opt/orderflow-binance/bin/{orderflow-refill,orderflow-monitor,book-ctl.sh}`,
`/etc/systemd/system/orderflow-refill.{service,timer}` und `orderflow-monitor.service` (Zeitlimit 180 s),
`systemctl daemon-reload`, `systemctl enable --now orderflow-refill.timer` (Symlink in `timers.target.wants`), zur
Laufzeit `/run/orderflow-refill.rv`, `/run/lock/orderflow-refill.lock`, `/var/lib/orderflow-binance/refill-timer.state`
und `refill-timer.last-ok`.
Kein Paket, keine Firewall, nichts an fremden Units.

**Abschalten / Rückweg:**

1. `ssh <host> 'systemctl disable --now orderflow-refill.timer'` – keine weiteren Läufe; ein laufender bleibt
   (zusätzlich `systemctl stop orderflow-refill.service` beendet ihn samt Container). Der Monitor prüft den Refill
   dann nicht mehr. Wieder an: `install-server.sh --enable-refill`.
2. Ganz entfernen: zusätzlich `rm /etc/systemd/system/orderflow-refill.{service,timer} && systemctl daemon-reload &&
systemctl reset-failed orderflow-refill.service`. Die Refill-Daten bleiben unverändert.
3. Einen Tag dauerhaft auslassen: Zeile in `/opt/orderflow-binance/refill.skip` (Timer und Monitor ignorieren ihn).

## DB-Limits anheben (6 GiB, 2 CPU, `shared_buffers` 1,5 GB) – vorbereitet, nicht ausgeführt

**Was:** Dienst `db` in `compose.prod.yml`:

- `mem_limit`/`memswap_limit` 2g → 6g, `cpus` 1.5 → 2
- `shared_buffers` 512MB → 1536MB, `effective_cache_size` 1280MB → 4GB
- `stop_grace_period` 60s → 120s (mehr schmutzige Puffer im Abschluss-Checkpoint)
- `shm_size` 256mb → 512mb (Parallel Hash: bis 128 MB je Hash-Knoten; zwei Knoten erreichten 256 MB)

Alles andere bleibt (`work_mem`, `maintenance_work_mem`, `max_connections`, parallele Worker, `random_page_cost`,
`timescaledb.max_background_workers`). `NO_TS_TUNE` bleibt gesetzt; `timescaledb-tune` läuft ohnehin nur bei der
Erstinitialisierung, und `-c` auf der Befehlszeile hat Vorrang vor `postgresql.conf`/`ALTER SYSTEM` – `db.sh apply`
prüft das (`source = command line`). Summe der Limits: README „Datenbank".

**Wie es wirksam wird:** nur durch Neuerstellen des Containers.

- `install-server.sh` überträgt die Datei, lässt eine vorhandene DB aber laufen (`--no-recreate`, Zeitlimit 120 s).
- Danach sperren `release.sh` und jeder Compose-Aufruf ohne `--no-deps` in `recorder-ctl.sh` (`start`, `catchup*`,
  `repair*`, `require-zero`) und `book-ctl.sh` (`verify`, `oi-import`, `funding-import`): Abbruch mit Verweis auf
  `db.sh apply` (gemeinsame Prüfung `bin/db-ctl.sh guard`). Ohne die Sperre würde jeder dieser Befehle die DB
  nebenbei ungeprüft neu erstellen. Die Refill-Wege und der Timer laufen mit `--no-deps` und sind nicht betroffen.
- Der einzige vorgesehene Weg ist `deploy/db.sh apply` (`bin/db-ctl.sh`):
  1. Vorbedingungen prüfen.
  2. `CHECKPOINT`.
  3. `up -d --no-deps --wait -t 120 db`.
  4. Nachprüfung (Exit-Codes siehe Kopf von `bin/db-ctl.sh`).
- API und Recorder werden **nicht** neu gestartet, sie verbinden sich selbst neu.
- `apply` läuft am Server **abgekoppelt** (setsid/nohup, Log `/var/lib/orderflow-binance/db-apply.log`, Rechte
  0640); der Aufruf am Mac verfolgt nur das Log (höchstens 30 min, dann Exit 5 – der Lauf geht weiter).
  - Gleichzeitige Läufe schließt eine Sperre aus (`flock`, Paket util-linux, auf `/run/orderflow-db-apply.lock`;
    fällt mit dem Ende des Laufs, auch bei `kill -9` oder Reboot). Die PID-Datei daneben dient nur der Anzeige.
  - `check` prüft vorab, ob `flock` vorhanden ist, und gleicht den **Soll-Befehl** aus `compose.prod.yml` mit
    `pg_settings` ab (unbekannte Einstellung, Speicherwert ohne Einheit, keine Zahl) – solche Fehler fallen also
    vor dem Neustart auf, nicht erst danach.
  - Reißt die SSH-Verbindung ab (Exit 255) oder wird Strg-C gedrückt, läuft der Lauf am Server zu Ende →
    `deploy/db.sh log`.
  - Ein erneuter `deploy/db.sh apply` verfolgt einen noch laufenden Lauf. Sonst prüft er den Endzustand nach und
    startet eine gestoppte DB, statt „nichts zu tun" zu melden.

**Sperre fälschlich aktiv?** Der Hash (`docker compose … config --hash db` gegen das Label
`com.docker.compose.config-hash` des Containers) ändert sich außer durch `compose.prod.yml` auch durch eine
geänderte `/etc/orderflow-binance/db.env` und durch ein Compose-Update, das anders rechnet (unattended-upgrades). In
beiden Fällen würde Compose die DB beim nächsten `up` ebenfalls neu erstellen – die Sperre ist also treu, aber
überraschend. Ausweg: `deploy/db.sh check` + `apply` im Zeitfenster.

**Notweg:** `OF_ALLOW_DB_RECREATE=1` vor `deploy/release.sh` (laute Warnung + Rückfrage), `deploy/recorder.sh`,
`deploy/book.sh` (Warnung im Log). Dann kann der Befehl die DB ohne Vorbedingungen, CHECKPOINT und Nachprüfung neu
erstellen. Nur für den Notfall (z. B. Rollback der API bei abweichender DB-Konfiguration im Zeitfenster
05:30–09:30). Danach `deploy/db.sh apply` für die Nachprüfung. Die sauberere Alternative ist, die alte
`compose.prod.yml` per `install-server.sh` zurückzuspielen; dann ist der Hash wieder gleich.

**Was während des Ausfalls (erwartet ≈ 15–60 s, Stopp ≤ 120 s) mit den Daten passiert:**

- **Trades:** keine Lücke im Normalfall.
  - Der Recorder bleibt mit Binance verbunden und spoolt weiter auf die Platte.
  - Die Minuten bleiben in seiner Schreib-Warteschlange und werden alle 2 s erneut versucht; Verbindungsfehler und
    `ENOTFOUND` gelten als vorübergehend.
  - Nach dem Neustart schreibt er sie in Reihenfolge nach; `db.sh apply` wartet, bis `unwritten_minutes` ≤ 1 ist.
  - Sichtbar ist nur, dass Chart/API die letzte Minute 1–2 min später zeigen.
- **Ist die DB länger als ≈ 10 s weg** (Notweg, abgebrochener Lauf, DB kommt nicht hoch): Solange der Container
  fehlt oder steht, löst der Name `db` im Docker-Netz nicht auf.
  - Liefert Node dabei `EAI_AGAIN` statt `ENOTFOUND` (abhängig vom Upstream-DNS, nicht geprüft), zählt der Recorder
    das als **dauerhaften** Fehler.
  - Nach 5 Versuchen (≈ 10 s) friert er den laufenden Tag ein (`data_day.live_frozen`). Ab dann schreibt er keine
    Live-Minuten mehr bis zur Finalisierung am Folgetag; die Rohdaten bleiben in der Spool, verloren geht nichts
    endgültig.
  - `db.sh apply` meldet einen neu eingefrorenen Tag (`frozen|…`, Exit 2).
  - Folgepunkt (eigene Änderung, nicht Teil dieses Schritts): `EAI_*` in `isTransientDbError`
    (`apps/recorder/src/recorder.ts`) aufnehmen.
  - Im normalen `apply` liegen zwischen Stopp und Start nur Sekunden.
- **Orderbuch:** Der Book-Recorder bleibt synchron.
  - Diff-Blöcke, Minuten und Liquidationen bleiben in seiner Warteschlange: Grenze 48 MB, normal < 1 MB.
  - Wiederholung mit Backoff 1–30 s, nach dem Neustart also bis ≈ 30 s Verzug.
  - Eine Lücke in `book_gap` entsteht nur, wenn die Warteschlange 48 MB übersteigt oder der Prozess neu startet.
  - `db.sh apply` listet die `book_gap`-Zeilen um den Neustart.
- **API:** Anfragen, die die DB brauchen, scheitern während des Ausfalls (503); zwischengespeicherte Antworten und
  der Live-Strom laufen weiter. Der Katalog (Pool `orderflow-api-catalog`, jede Sekunde) aktualisiert sich danach
  selbst.
- **TimescaleDB-Hintergrundjobs** (Kompression, Aufbewahrung) bricht der Fast Shutdown ab. Das ist transaktional;
  der Scheduler wiederholt sie. Danach `deploy/recorder.sh hot` (keine offenen komprimierten Chunks erwartet).
- **Monitor:** prüft alle 5 min mit einer Nachprüfung nach 60 s. Fällt der Lauf genau in den Ausfall, ist eine
  „failed"-Ausführung möglich; der nächste Lauf ist wieder `healthy`.
- **Refill-Timer:** `db.sh` verweigert 15 min vor bis 5 min nach einem Timer-Zeitpunkt und während eines Laufs.

**Zeitfenster:** nicht 05:30–09:30 UTC (Finalisierung, Refill-Ruhefenster), nicht während eines Refill-Laufs
(10:00, dann alle 2 h bis 22:00 UTC, je bis ≈ 35 min). Gut sind z. B. 10:45–11:40 oder 12:45–13:40 UTC, wenn
`refill-check` keinen Lauf zeigt. Schritte 10–13 ohne Pause hintereinander: Zwischen 10 (Installation) und 13
(`apply`) sind Release und die ctl-Befehle gesperrt.

**Schritt 0 – vor dem Merge nach main und vor jedem Release aus einem Stand mit diesen Commits (lesend):** Die Sperre
in `release.sh` wirkt ab dem ersten Release aus einem solchen Stand, auch ohne `install-server.sh`. Deshalb zuerst,
noch mit der alten Datei am Server:

```bash
ssh <host> 'cd /opt/orderflow-binance && docker compose version --short && docker compose -p orderflow-binance -f compose.prod.yml --env-file .env config --hash db && docker inspect -f "{{index .Config.Labels \"com.docker.compose.config-hash\"}}" orderflow-db'
```

Erwartet: Compose-Version (notieren), `db <H>`, `<H>` – **beide Hashes gleich**. Ungleich → **nicht mergen, kein
Release**: Server-Datei, `db.env` oder Compose-Version weichen schon jetzt vom laufenden Container ab. Die Sperre
griffe sofort, und `apply` meldete später „Hash ≠ Soll". Erst klären.

| #   | Art     | Befehl                                                                                                                                                                                                               | Erwartung / Abbruch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | lesend  | `git status --short`; `git log --oneline -5`                                                                                                                                                                         | leer; die drei Commits (cd5cec9, c1cc0c3 und die zweite Korrektur) bzw. ihr Merge sind enthalten                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 2   | lesend  | `ssh <host> "sed -n 's/^OF_RELEASE=//p' /opt/orderflow-binance/.env"` (→ `<SRV>`); Dateivergleich wie „Refill-Tageslauf", Schritt 0 (`F` samt `bin/db-ctl.sh`)                                                       | Unterschiede nur `compose.prod.yml`, `bin/recorder-ctl.sh`, `bin/book-ctl.sh`, `bin/db-ctl.sh` (fehlt am Server) bzw. was `git diff --name-only <SRV> HEAD -- deploy/compose.prod.yml deploy/sql deploy/bin` zusätzlich nennt                                                                                                                                                                                                                                                                                                                       |
| 3   | lesend  | `git diff <SRV> HEAD -- deploy/compose.prod.yml`                                                                                                                                                                     | nur der db-Block und Kommentare; ändert sich ein anderer Dienst: klären                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| 4   | lesend  | Kommando aus Schritt 0 erneut                                                                                                                                                                                        | beide Hashes weiterhin gleich, sonst Abbruch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 5   | lesend  | `BASE=$(deploy/preflight.sh \| tail -1)`                                                                                                                                                                             | „Preflight bestanden"                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| 6   | lesend  | `ssh <host> 'free -m; docker stats --no-stream --format "{{.Name}} {{.MemUsage}}"; ps -eo rss=,comm= --sort=-rss \| head -8'`                                                                                        | Spalte `available` **≥ 6144** MB (Zuwachs 4096 + 2048 Reserve), sonst **Abbruch**. Größte Prozesse notieren; mongod nimmt ohne `cacheSizeGB` bis ≈ 50 % von (RAM − 1 GB) – ist es > 4 GB, Reserve neu bewerten                                                                                                                                                                                                                                                                                                                                      |
| 7   | lesend  | `ssh <host> 'busctl get-property org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager KillUserProcesses; command -v flock'`                                                                 | `b false` und `/usr/bin/flock`. **`b true` → Abbruch:** systemd beendete dann den abgekoppelten `apply` mit der SSH-Sitzung; ein Start über `systemd-run` ist nicht vorbereitet und nicht getestet – erst klären. Fehlt `flock`: Abbruch (`check` meldet es ebenfalls)                                                                                                                                                                                                                                                                              |
| 8   | lesend  | `date -u +%H:%M`; `deploy/book.sh refill-check`                                                                                                                                                                      | im Fenster; `unit\|active=inactive`, `container\|keiner`, `lock\|7042029\|frei`, `sessions\|0`                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 9   | lesend  | `deploy/recorder.sh health`; `deploy/book.sh health`; `deploy/book.sh oi-health`; `deploy/book.sh funding-health`                                                                                                    | alle healthy; Recorder: gestern final, `dbWriteErrors` stabil, keine `frozenDays`; Book `dropped` 0                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 10  | ändernd | `deploy/install-server.sh`                                                                                                                                                                                           | Dateien installiert; Zeile `!!! db-Konfiguration in compose.prod.yml geändert, laufende DB unverändert …`; `db ok: …`. DB läuft weiter                                                                                                                                                                                                                                                                                                                                                                                                              |
| 11  | lesend  | `deploy/postcheck.sh "$BASE"`                                                                                                                                                                                        | Exit 0                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 12  | lesend  | `deploy/db.sh check`                                                                                                                                                                                                 | `hash\|…\|abweichend`, `container\|healthy\|mem=2147483648\|…\|nanocpus=1500000000\|shm=268435456\|stop_timeout=60`, `limit_soll\|mem=6442450944`, `setting\|shared_buffers\|512MB\|command line`, keine `problem\|`-Zeile (auch nicht zu `flock` oder zum Soll-Befehl), `status\|apply jetzt erlaubt`, Exit 0. Exit 3 nur mit `fremde DB-Sitzung … psql …` (Monitor, alle 5 min für Sekunden): 1 min warten, wiederholen; sonst Hindernis beheben bzw. später                                                                                      |
| 13  | ändernd | `deploy/db.sh apply` (Rückfrage `y`; `OF_YES=1` überspringt)                                                                                                                                                         | `apply gestartet …`, `CHECKPOINT`, `DB neu erstellen …`, `DB healthy nach N s`, `jetzt: DB healthy, mem=6442450944\|memswap=6442450944\|nanocpus=2000000000\|shm=536870912\|stop_timeout=120`, alle `setting\|…\|command line\|true` bzw. `-` (u. a. `timezone\|UTC\|command line\|-`), `show\|shared_buffers\|1536MB`, `show\|effective_cache_size\|4GB`, „API/Recorder/Book-Recorder wieder verbunden", „oi-/funding-recorder healthy", `frozen\|keiner` (bzw. nur vorher schon eingefrorene Tage), `book_gap\|keine Lücke …`, `fertig …`, Exit 0 |
| 14  | lesend  | `deploy/db.sh show`                                                                                                                                                                                                  | `hash\|…\|aktuell`; `usage\|orderflow-db\|… / 6GiB`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| 15  | lesend  | `deploy/recorder.sh health`; `deploy/recorder.sh hot`; `deploy/book.sh health`; `deploy/book.sh oi-health`; `deploy/book.sh funding-health`                                                                          | alle healthy; keine neuen `frozenDays`, `dbWriteErrors` steigt nicht mehr; keine offenen komprimierten Chunks; Book `dropped` 0                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 16  | lesend  | `deploy/postcheck.sh "$BASE"`                                                                                                                                                                                        | Exit 0 (Nachbarn unverändert)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 17  | lesend  | nach ≥ 10 min `ssh <host> 'journalctl -u orderflow-monitor.service -n 3 --no-pager'`; nach dem nächsten Refill-Zeitpunkt `deploy/book.sh refill-check`; am Folgetag `deploy/db.sh show`, `deploy/recorder.sh health` | Monitor `healthy` (ein „failed"-Lauf während 13 möglich); Refill normal; Finalisierung ok; `usage` < 6 GiB, `mem_available_mb` > 500                                                                                                                                                                                                                                                                                                                                                                                                                |

**Wenn Schritt 13 nicht mit Exit 0 endet:**

- **Exit 3:** nichts geändert; Hindernis beheben, wiederholen.
- **Exit 255 (SSH weg), Strg-C oder Exit 5 (Verfolgen nach 30 min beendet):** Der Lauf am Server läuft weiter.
  `deploy/db.sh log` zeigt `status|läuft (pid N)` bzw. `status|beendet, Exit N`. Danach `deploy/db.sh apply`: Es
  verfolgt einen laufenden Lauf, prüft sonst nach und startet ggf. eine gestoppte DB.
- **Lauf hängt** (`db.sh log` zeigt minutenlang `läuft` ohne neue Logzeilen):
  1. `ssh <host> 'cat /run/orderflow-db-apply.pid; ps -o pid,args -p "$(cat /run/orderflow-db-apply.pid)"; pgrep -af "__run-apply|compose.*up -d --no-deps"'`.
  2. Gehört die PID zu `db-ctl.sh __run-apply`: `ssh <host> 'kill <pid>'`, ggf. auch den hängenden
     `docker compose …`-Prozess.
  3. Die Sperre (`/run/orderflow-db-apply.lock`) fällt mit dem letzten Prozess von selbst; eine veraltete PID-Datei
     stört nicht (maßgeblich ist die Sperre).
  4. Dann `deploy/db.sh show` und `deploy/db.sh apply` (prüft nach bzw. startet die DB).
- **Exit 2** (DB mit neuen Werten healthy, ein Client nach 300 s nicht wieder da, oder ein Recorder-Tag neu
  eingefroren):
  - Nachsehen: `deploy/recorder.sh health`, `deploy/book.sh health`/`oi-health`/`funding-health`,
    `ssh <host> 'docker logs --since 10m orderflow-recorder'`.
  - Im Zweifel den Dienst neu starten: `deploy/recorder.sh stop` + `start` bzw. `deploy/book.sh stop` + `start`.
  - Ein eingefrorener Tag wird erst mit der Finalisierung am Folgetag vollständig.
  - Danach `deploy/db.sh apply` (prüft nur nach).
- **Exit 1:** Ausgabe lesen. DB healthy, aber Einstellung nicht wirksam → Rückweg. DB nicht healthy →
  `deploy/db.sh apply` erneut (Wiederanlauf), sonst Notweg unten.

**Rückweg auf die alten Werte** (2g / 1.5 / 512MB / 1280MB / 60s / 256mb); das Werkzeug bleibt. Im Arbeitsbaum des
gemergten main:

```bash
git revert --no-commit <commit>…     # Merge: git revert -m 1 --no-commit <merge>; Einzelcommits: alle drei
git checkout HEAD -- deploy/bin/db-ctl.sh deploy/bin/recorder-ctl.sh deploy/bin/book-ctl.sh deploy/db.sh \
  deploy/recorder.sh deploy/book.sh deploy/install-server.sh deploy/release.sh apps/api/test/deploy-db-ctl*.test.ts
git diff --cached --stat             # nur compose.prod.yml + Doku/preflight zurück
git commit -m "Revert DB limits to 2 GiB"
deploy/install-server.sh             # Hinweis „db-Konfiguration … geändert"
deploy/db.sh check                   # Senkung: verlangt nur 1 GiB frei
deploy/db.sh apply
deploy/postcheck.sh "$BASE"
```

**Notweg, falls die DB auch nach einem zweiten `apply` nicht healthy wird:**

1. Alte Datei wie oben committen und mit `deploy/install-server.sh` übertragen. Es endet nach höchstens 120 s
   Warten auf die DB mit Fehler; die Dateien sind dann schon installiert.
2. `deploy/db.sh apply` – bei gestoppter DB startet es ohne weitere Vorbedingungen (Wiederanlauf).
3. Hilft das nicht: `ssh <host> 'docker logs --tail 100 orderflow-db'` sichern und
   `ssh <host> 'docker compose -p orderflow-binance -f /opt/orderflow-binance/compose.prod.yml --env-file /opt/orderflow-binance/.env up -d --no-deps --wait --wait-timeout 300 db'`.

Recorder und Book-Recorder puffern solange weiter. Ab ≈ 10 s Ausfall gilt der Hinweis oben zu `EAI_AGAIN`
(eingefrorener Tag); beim Orderbuch entstehen ab 48 MB Warteschlange Lücken in `book_gap`.

## Refill R2 – Export der Episoden für die Kalibrierung (nur lesend)

Vorab festgelegte Auswertung: `docs/REFILL-KALIBRIERUNG.md` (§8). Der Export ändert auf dem Server nichts (keine
Datei, keine Tabelle, kein Release, kein Compose-Aufruf – `db-ctl.sh guard` bleibt unberührt): je Symbol-Tag eine
psql-Sitzung als `of_api` (nur lesend) mit einer READ-ONLY-Momentaufnahme `deploy/sql/refill-export.sql`, ohne
Sortierung auf dem Server; Ausgabe gzip über ssh, sortiert und gespeichert nur auf dem Mac.

```
deploy/bin/mask.sh ~/.cache/orderflow-binance/state/refill-export.log \
  deploy/refill-export.sh 2026-11-30 2026-12-07        # [--symbol S[,S]] [--out DIR]
```

- Vor jedem Symbol-Tag geprüft, sonst Exit 3 (später erneut aufrufen): 07:40–09:30 UTC, 5 min vor einem
  Refill-Timerlauf (10:00–22:00 UTC alle 2 h) oder während er läuft (Dienst, Sperre 7042029), ≥ 14 Verbindungen von
  `of_api` belegt. Exit 1: ein Tag nicht gespeichert oder Zeilenzahl ≠ Zähler (Datei verworfen).
- Vorher `deploy/book.sh refill-status 10`: alle gewünschten Tage `ok`.
- Erwartet ≈ 60–110 MB für 16 Symbol-Tage unter `~/.cache/orderflow-binance/refill-export/` (mit `SHA256SUMS`).
- Auswertung danach nur lokal: `node apps/refill/src/main.ts calib --phase tech|tune|test|followup …`
  (Dokument §12).

## Nach dem Rollout – wichtig

- `deploy/recorder.sh report <name>` ist der **volle Prüfbericht** aus dem DB-Transfer (`sql/verify-db.sql`:
  `count(*)` über alle Hypertables, Digest jedes Tages, md5 der kleinen Tabellen; eine lange READ-ONLY-Transaktion
  ohne Zeitlimit, hält Sperren auf allen Chunks bis zum Ende). Gemessen ≈ 17 min am 2026-12-02; die Ausgabe
  erscheint erst am Ende in der Berichtsdatei. Für reine Umfangsfragen nicht gedacht – dafür
  `deploy/book.sh oi-report` bzw. `deploy/book.sh report`.
- **Niemand wird alarmiert.** Der Monitor schreibt nur ins Journal (und markiert die Unit als
  „failed"). Der externe Totmann (healthchecks.io, E-Mail an den Nutzer, KONZEPT §2.5) ist
  vorbereitet, aber **aus**, bis der Nutzer eine Ping-URL gibt; dann auf dem Server:
  `umask 077; echo 'HC_PING_URL=https://hc-ping.com/<uuid>' > /etc/orderflow-binance/healthcheck.env`
  (der nächste Timer-Lauf pingt).
- Rate-Limit je IPv6-Adresse auf /128 (ein Client mit /64 kann es umgehen; später per `map` auf
  /64 kürzen, falls nötig).
- Die Daten enden am 2026-11-23; ergänzen siehe Schritt 3 („Daten später ergänzen").

## Alle zustandsändernden Befehle auf dem Server (zur Freigabe)

| Schritt | Befehl(e)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2       | `groupadd --system --gid 10001 orderflow`; `useradd --system --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin orderflow`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 2       | `install -d` `/opt/orderflow-binance{,/bin,/sql,/releases}`, `/var/www/orderflow-acme` (0755), `/etc/orderflow-binance`, `/var/lib/orderflow-binance{,/transfer}` (0700); Kopien nach `/opt/orderflow-binance/{compose.prod.yml,sql/*,bin/*}`, `.env` (`OF_RELEASE=none`); Staging `/root/.orderflow-binance-stage` (danach gelöscht)                                                                                                                                                                                                                                                                                                                         |
| 2       | Secrets erzeugen (nur wenn fehlend): `/etc/orderflow-binance/db.env`, `api.env` (0600, `openssl rand`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| 2       | `install` `/etc/systemd/system/orderflow-monitor.{service,timer}`; `systemctl daemon-reload`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| 2       | `docker compose -p orderflow-binance … pull db`; `… up -d --wait db` (legt Netz `orderflow-binance_net`, Volume `orderflow-binance_pgdata`, Container `orderflow-db` an; vorhandene DB: `--no-recreate`)                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 3       | `mkdir /var/lib/orderflow-binance/transfer/<dump>`; `rsync` dorthin                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 3       | `restore-db.sh`: `psql` roles.sql + roles-source.sql (`CREATE ROLE of_api`, `ALTER ROLE of_api …`), `CREATE EXTENSION IF NOT EXISTS timescaledb`, `timescaledb_pre_restore()`, `pg_restore`, `alter_job(…, scheduled => false)` für die Policies, post-restore.sql (`timescaledb_post_restore()`, `GRANT CONNECT`), `vacuumdb --analyze-only`, nach dem Bericht `alter_job(…, scheduled => true)`; nur bei `--replace`: `DROP DATABASE orderflow WITH (FORCE)`, `CREATE DATABASE orderflow`                                                                                                                                                                   |
| 3       | `psql` harden-db.sql (`REVOKE CONNECT, TEMPORARY ON DATABASE orderflow/postgres/template1 FROM PUBLIC`, `GRANT …` an of_admin/of_api); `rm -rf /var/lib/orderflow-binance/transfer/<dump>`                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| 4       | nur lesend vorab: Prüfsummen von `compose.prod.yml`/`sql/*`/`bin/*`, Recorder-Image/-Hash, `data_day` (Finalisierung fällig?); `mkdir` + `rsync` `/opt/orderflow-binance/releases/<id>/` (nur das Release, nie `compose.prod.yml`); `docker load`; `rm api-image.tar.gz`                                                                                                                                                                                                                                                                                                                                                                                      |
| 4       | `docker compose … run --rm ops node packages/db/src/cli.ts status` (nur mit `--migrate <Liste>` und genau dieser Menge ausstehend: `… up`); `… run --rm ops node apps/api/src/cli/api-role-password.ts` (`ALTER ROLE of_api PASSWORD …`)                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 4       | `.env` schreiben; `docker compose … up -d --wait api` (Container `orderflow-api`, 127.0.0.1:8780; neu erstellt bei geändertem Image/Konfiguration); läuft der Recorder: `--profile recorder up -d recorder` (wie R4); `ln -sfn` + `mv -Tf` `/opt/orderflow-binance/current`; Aufräumen alter Releases/Images `orderflow-api:<alt>`                                                                                                                                                                                                                                                                                                                            |
| R2      | Recorder-Rollout Schritt 2 (`install-server.sh` erneut): wie Schritt 2 oben, zusätzlich `/etc/orderflow-binance/recorder.env` erzeugen (nur wenn fehlend, 0600), `bin/recorder-ctl.sh`, `bin/hot-chunks.sh`, erweiterter `orderflow-monitor`, neue `compose.prod.yml` (Dienste `importer`, `recorder` in Profilen), `COMMENT ON DATABASE orderflow IS 'orderflow:production'`                                                                                                                                                                                                                                                                                 |
| R4      | `release.sh … --migrate 0013,0014,0015,0016`: Marker-Prüfung, `harden-db.sql` vor und nach `cli.ts up`, `cli.ts up` (genau die Liste), `api-role-password.ts`, `recorder-role-password.ts` (ALTER ROLE of_recorder PASSWORD, SCRAM-Verifier), API-Neustart; läuft ein Recorder: Image-Probe `docker run --rm --network none --entrypoint test orderflow-api:<id> -f apps/recorder/src/main.ts`; mit Recorder `--profile recorder up -d recorder` und bis zu 10 min Warten auf „healthy" (sonst lauter Fehler, API/Web sind dann schon umgestellt), ohne Recorder `stop recorder` + Haltemarke `/opt/orderflow-binance/recorder.stopped`                       |
| R5      | `recorder-ctl.sh prepare`: `install -d` `/var/lib/orderflow-binance/data{,/raw,/raw/binance-vision,/live}` (UID 10001), Markierung `raw/binance-vision/.of-recorder-raw-cache`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| R8      | `recorder-ctl.sh repair`: `importer repair-open-chunks --lock-timeout-ms 500` (je offenem komprimiertem Chunk `LOCK … ACCESS EXCLUSIVE` + `convert_to_rowstore`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| R11     | `recorder-ctl.sh catchup-range FROM TO`: `importer download` (aggTrades, Klines) nach `/var/lib/orderflow-binance/data/raw`, `importer import … --db --online`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| R12     | `recorder-ctl.sh start`: `--profile recorder up -d recorder` (Container `orderflow-recorder`, kein Host-Port), entfernt die Haltemarke                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| –       | `recorder-ctl.sh stop` (Rücknahme): `--profile recorder stop recorder`, schreibt die Haltemarke `/opt/orderflow-binance/recorder.stopped`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| B3      | `install-server.sh` (wie 2): zusätzlich `/etc/orderflow-binance/book.env` erzeugen (nur wenn fehlend, 0600), `bin/book-ctl.sh`, neue `compose.prod.yml` (Dienst `book-recorder` im Profil `book`)                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| B4      | `release.sh … --migrate 0018`: wie R4, zusätzlich `book-role-password.ts` (ALTER ROLE of_book PASSWORD, SCRAM-Verifier); läuft ein Book-Recorder: `--profile book up -d book-recorder` bzw. ohne Book-Recorder im Ziel-Image `stop book-recorder` + Haltemarke `/opt/orderflow-binance/book.stopped`                                                                                                                                                                                                                                                                                                                                                          |
| B5      | `book-ctl.sh start`: `--profile book up -d book-recorder` (Container `orderflow-book-recorder`, kein Port), entfernt die Haltemarke; der Prozess setzt beim Start die Aufbewahrung (`of_book_set_retention`) und schreibt nur in die Tabellen aus 0018                                                                                                                                                                                                                                                                                                                                                                                                        |
| –       | `book-ctl.sh stop` (Rücknahme): `--profile book stop book-recorder`, schreibt die Haltemarke `/opt/orderflow-binance/book.stopped`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| O3      | `install-server.sh` (wie 2): zusätzlich `/etc/orderflow-binance/oi.env` erzeugen (nur wenn fehlend, 0600), neue `compose.prod.yml` (Dienst `oi-recorder` im Profil `oi`), `bin/book-ctl.sh` mit `oi-*`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| O4      | `release.sh … --migrate 0020`: wie B4, zusätzlich `oi-role-password.ts` (ALTER ROLE of_oi PASSWORD, SCRAM-Verifier); läuft ein oi-recorder: `--profile oi up -d --no-deps oi-recorder` bzw. ohne oi im Ziel-Image `stop oi-recorder` + Haltemarke `/opt/orderflow-binance/oi.stopped`                                                                                                                                                                                                                                                                                                                                                                         |
| O5      | `book-ctl.sh oi-import FROM TO`: `run --rm importer … importer oi --db` (Download nach `/var/lib/orderflow-binance/data/raw/binance-vision/futures/um/daily/{metrics,markPriceKlines}`, je Tag `INSERT`/`UPDATE`/`DELETE` in `oi_5m` des Tages, Upsert `oi_day`)                                                                                                                                                                                                                                                                                                                                                                                              |
| O6      | `book-ctl.sh oi-start`: `--profile oi up -d --no-deps oi-recorder` (Container `orderflow-oi-recorder`, kein Port), entfernt die Haltemarke; der Prozess fügt nur in `oi_5m` ein                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| –       | `book-ctl.sh oi-stop` (Rücknahme): `--profile oi stop oi-recorder`, schreibt die Haltemarke `/opt/orderflow-binance/oi.stopped`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| F3      | `install-server.sh` (wie 2): neue `compose.prod.yml` (Dienst `funding-recorder` im Profil `funding`), `bin/book-ctl.sh` mit `funding-*`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| F4      | `release.sh … --migrate 0021`: wie B4 (Migration 0021: `CREATE TABLE funding_rate, funding_month`, `GRANT` an of_oi/of_api)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| F5      | `book-ctl.sh funding-import FROM TO`: `run --rm importer … importer funding --db` (Download nach `/var/lib/orderflow-binance/data/raw/binance-vision/futures/um/monthly/fundingRate`, je Monat `INSERT`/`UPDATE`/`DELETE` in `funding_rate` des Monats, Upsert `funding_month`)                                                                                                                                                                                                                                                                                                                                                                               |
| F6      | `book-ctl.sh funding-start`: `--profile funding up -d --no-deps funding-recorder` (Container `orderflow-funding-recorder`, kein Port), entfernt die Haltemarke; der Prozess fügt nur in `funding_rate` ein                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| –       | `book-ctl.sh funding-stop` (Rücknahme): `--profile funding stop funding-recorder`, schreibt die Haltemarke `/opt/orderflow-binance/funding.stopped`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| –       | Jeder Restore (`restore-db.sh`, auch `transfer-db.sh --replace`): `post-restore.sql` setzt den Produktionsmarker neu; `--replace` verlangt gestoppte API, gestoppten Recorder, gestoppten Book-Recorder **und** gestoppten oi-recorder                                                                                                                                                                                                                                                                                                                                                                                                                        |
| L1      | `install-server.sh` (wie 2): zusätzlich `install -d -m 755` `/var/lib/orderflow-binance/lab{,/packs}`; neue `compose.prod.yml` (api: Mount `…/lab:/lab:ro`, `OF_LAB_DIR`, `OF_LAB_HEAD`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| L2      | `lab.sh push <paket>` → `bin/lab-ctl.sh prepare` (`mkdir` `/var/lib/orderflow-binance/lab/packs/<id>.part`), `rsync --no-links` dorthin, `lab-ctl.sh activate`: `sha256sum -c`, `chown -R root:root`, `chmod` 755/644, `mv -T` → `packs/<id>`, Prüfung `docker exec orderflow-api node apps/api/src/cli/lab-check.ts /lab/packs/<id>` (lesend), `ln -sfn packs/<id> current.new` + `mv -Tf current.new current`, Prüfung `docker exec orderflow-api node -e <fetch /api/v1/lab/results>`; bei Fehler Symlink zurück und `rm -rf packs/<id>` (neues Paket); Zeile in `lab/history`; Aufräumen (letzte 3 erfolgreich aktive, liegengebliebene `.part`)          |
| L3      | `lab.sh rollback` → `lab-ctl.sh rollback`: Ziel aus `lab/history`, Prüfung vorher, `ln -sfn` + `mv -Tf`, Prüfung nachher, bei Fehler zurück; `lab.sh off` → `rm -f current`, Zeile `off` in `lab/history`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| 5       | `install` `/etc/nginx/conf.d/orderflow-binance.conf`, `/etc/nginx/snippets/orderflow-binance-headers.conf`, `/etc/nginx/snippets/orderflow-binance-proxy.conf`, `/etc/nginx/sites-available/orderflow.rankyhub.com` (erst Bootstrap, dann endgültig), `ln -sfn` nach `sites-enabled/zz-orderflow.rankyhub.com`; Probe-Datei im ACME-Webroot (wieder gelöscht)                                                                                                                                                                                                                                                                                                 |
| 5       | `nginx -t && systemctl reload nginx` (zweimal)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 5       | `certbot certonly --account <id aus renewal/*.conf> --webroot -w /var/www/orderflow-acme -d orderflow.rankyhub.com --cert-name orderflow.rankyhub.com --non-interactive --keep-until-expiring --deploy-hook 'nginx -t && systemctl reload nginx'` (legt `/etc/letsencrypt/{live,archive,renewal}/orderflow.rankyhub.com*` an)                                                                                                                                                                                                                                                                                                                                 |
| 6       | `systemctl enable --now orderflow-monitor.timer`; `systemctl start orderflow-monitor.service`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| RT      | `install-server.sh --enable-refill`: wie 2, zusätzlich `systemctl enable --now orderflow-refill.timer`; danach startet der Timer täglich 10–22 UTC `book-ctl.sh refill-backfill TAG TAG SYM` (schreibt `refill_*`)                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| DB      | `db.sh apply`: abgekoppelter Lauf (`setsid nohup … db-ctl.sh __run-apply`, Sperre per `flock` auf `/run/orderflow-db-apply.lock`, PID `/run/orderflow-db-apply.pid`, Log/Ergebnis `/var/lib/orderflow-binance/db-apply.{log,rc}`, Log 0640); `psql` als of_admin `CHECKPOINT`; `docker compose -p orderflow-binance … up -d --no-deps --wait --wait-timeout 300 -t 120 db` (stoppt `orderflow-db` per Fast Shutdown, ≤ 120 s, und erstellt ihn mit der Server-`compose.prod.yml` neu bzw. startet eine gestoppte DB; Volume bleibt). Sonst nur lesend (`pg_settings`, `pg_stat_activity`, `pg_locks`, `ingest_status`, `book_status`, `book_gap`, `data_day`) |
| BT      | `transfer-bigtrades.sh` (nicht mit `--dry-run`/`--verify`, die nur lesen und nur Sitzungs-temporäre Tabellen/Funktionen anlegen): `mkdir` + `rsync` `/var/lib/orderflow-binance/transfer/bigtrades-<zeit>/`, `chmod` 0700/0600 dort; `psql` als of_admin: `pg_advisory_lock(7042025)` (Importer-Lock), je Tag `LOCK` der Chunks des Tages, `DELETE`/`INSERT` `big_order` des Tages und `UPDATE data_day SET orders_n, orders_notional, big_floor_n, digest, digest_version = 2, version + 1`; `of_recompress_chunk(…)` für teilweise komprimierte bzw. neu angelegte kalte Chunks; `rm -rf` des Transferverzeichnisses                                        |
| BT-R    | `transfer-bigtrades.sh --revert <result-apply.txt>`: wie BT, je Tag der Liste (nur bei unverändertem übertragenem Stand) `DELETE` `big_order` des Tages und `UPDATE data_day SET orders_n = NULL, orders_notional = NULL, big_floor_n = NULL, digest = day_digest_all_v(…, 1), digest_version = 1, version + 1`; `of_recompress_chunk(…)`                                                                                                                                                                                                                                                                                                                     |

## Risiken für die Nachbardienste und Schutz

| Risiko                                                         | Schutz                                                                                                                                                                                                                            |
| -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Speicher: kein Swap, globaler OOM könnte genius/mongod treffen | harte Limits (DB 6 GiB, API 600 MB, Recorder 2 GB; Summe in README „Datenbank"), `oom_score_adj` 300–1000 für unsere Container, Preflight ≥ 3,5 GB verfügbar, `db.sh apply` verlangt Zuwachs + 1 GiB frei, Monitor warnt < 500 MB |
| CPU (4 Kerne geteilt)                                          | `cpus` DB 2, sonst ≤ 1.0 je Dienst, parallele Worker begrenzt; Prüfbericht/Restore sind kurz                                                                                                                                      |
| Offene Ports (UFW aus)                                         | alle Docker-Ports an 127.0.0.1; Postcheck prüft das                                                                                                                                                                               |
| nginx-Reload trifft alle Sites                                 | vorher immer `nginx -t`, bei Fehler eigene Dateien zurück und kein Reload; kein Neustart; Master-PID im Postcheck                                                                                                                 |
| Standardserver kippt                                           | kein `default_server`, kein server-Block in conf.d, Symlink `zz-orderflow.rankyhub.com` sortiert zuletzt; Postcheck prüft unbekannten Host                                                                                        |
| HTTP/2 oder Socket-Optionen ändern Nachbarn                    | bewusst nicht gesetzt (Entscheidung offen)                                                                                                                                                                                        |
| certbot fasst andere Zertifikate an                            | nur `certonly --cert-name orderflow…`, Webroot, Deploy-Hook in der eigenen Renewal-Datei; Postcheck vergleicht Renewal-Dateien und Ablaufdaten                                                                                    |
| Docker-Namenskonflikte                                         | eigener Projektname, Präfix `orderflow-` für Container/Netz/Volume; Preflight prüft                                                                                                                                               |
| Docker-Logs füllen die Platte                                  | journald-Treiber nur für unsere Container (daemon.json unverändert)                                                                                                                                                               |
| Platte                                                         | Dump ≈ 0,85 GB, DB ≈ 1,2 GB, Image-Pull ≈ 1 GB; Preflight ≥ 15 GB; Dumps werden gelöscht                                                                                                                                          |
| Node 20 von PulseBot                                           | kein Node auf dem Host installiert, API im Container                                                                                                                                                                              |
| Unattended-Upgrades starten Docker/nginx neu                   | außerhalb unserer Kontrolle; Postcheck zeigt es (Startzeitpunkte) – dann nicht uns zuschreiben, sondern im Journal prüfen                                                                                                         |
