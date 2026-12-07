#!/usr/bin/env bash
# Orderbuch-Recorder (Etappe A) auf dem VPS – installiert unter /opt/orderflow-binance/bin/, vom Mac
# über deploy/book.sh aufgerufen. Jeder Unterbefehl ist genau eine Handlung; schreibende markiert.
#
#   start [MIN]      [schreibt] Dienst book-recorder (Profil „book") starten, Haltemarke entfernen und
#                               bis „healthy" warten (Standard ≤ 5 min). Verlangt book.env und 0018.
#   stop             [schreibt] anhalten (Container bleibt), Haltemarke /opt/orderflow-binance/book.stopped
#                               (Monitor/Postcheck melden das als Hinweis, nicht als Fehler)
#   health           [liest]    Health-Auszug (Synchronität, Alter, Lücken, Rückstand, RSS, Platte)
#   report           [liest]    Status je Symbol, offene/letzte Lücken, Größen je Tabelle,
#                               Zeilen je Tag, Aufbewahrung, Speicher des Containers
#   recompress [--apply]
#                    [liest | mit --apply schreibt] teilweise komprimierte Chunks von book_1m und
#                               liq_event (dürfen nie entstehen; Health partialBookChunks) auflisten bzw.
#                               je Chunk unter kurzer Sperre (lock_timeout 2 s) vollständig neu
#                               komprimieren – nur kalte Chunks (range_end ≤ now() − of_hot_margin()),
#                               nur diese beiden Tabellen, als of_admin
#   live             [liest]    Live-Tap (Etappe B): Clients, Bytes/s und Takt je Symbol beim Book-Recorder,
#                               Book-Verteiler der API (verbunden, Clients, Bytes Tiefe/Liquidationen)
#   verify FROM TO [SYM]
#                    [liest]    book-check verify (book_1m aus book_diff nachrechnen, Schnappschuss-
#                               und Ketten-Probe) im ops-Container; FROM/TO ISO-UTC, Standard beide Symbole
#
# Open Interest (Etappe B2a, eigener Dienst oi-recorder im Profil „oi", KONZEPT §13.12):
#   oi-start [MIN]   [schreibt] Dienst oi-recorder starten, Haltemarke oi.stopped entfernen, bis „healthy"
#                               warten (Standard ≤ 5 min). Verlangt oi.env und Migration 0020. Book- und
#                               Trade-Recorder bleiben unberührt (--no-deps, eigenes Profil).
#   oi-stop          [schreibt] anhalten (Container bleibt), Haltemarke /opt/orderflow-binance/oi.stopped
#   oi-health        [liest]    Health-Auszug (jüngster Punkt je Symbol, Löcher, „Archivimport nötig",
#                               REST-Anfragen/429, RSS)
#   oi-report        [liest]    Zeilen je Quelle und Monat, Archiv-Tage je Status und Zeitbezug, Lücken
#                               (fehlende Slots) der letzten 30 Tage, letzte Punkte, Speicher des Containers
#   oi-import FROM TO [SYM]
#                    [schreibt] Archivimport (importer oi --db) im ops-Profil (Dienst importer, of_admin,
#                               /data); FROM/TO YYYY-MM-DD, TO höchstens gestern; Standard beide Symbole
#
# Funding (Setup-Labor LAB-1, eigener Dienst funding-recorder im Profil „funding", Migration 0021):
#   funding-start [MIN] [schreibt] Dienst funding-recorder starten, Haltemarke funding.stopped entfernen,
#                               bis „healthy" warten (Standard ≤ 5 min). Verlangt oi.env (Rolle of_oi)
#                               und Migration 0021. Andere Dienste bleiben unberührt (--no-deps).
#   funding-stop     [schreibt] anhalten (Container bleibt), Haltemarke /opt/orderflow-binance/funding.stopped
#   funding-health   [liest]    Health-Auszug (jüngster Satz je Symbol, Lücken, REST-Anfragen)
#   funding-report   [liest]    Zeilen je Quelle und Monat, Archiv-Monate je Status, Abstände ≠ Intervall,
#                               letzte Sätze, Speicher des Containers
#   funding-import FROM TO [SYM]
#                    [schreibt] Archivimport (importer funding --db) im ops-Profil (Dienst importer,
#                               of_admin, /data); FROM/TO YYYY-MM, TO höchstens Vormonat; Standard beide
#
# Refill R1 (Nachrechnung, Dienst refill-batch im Profil „ops", Rolle of_refill, Migration 0022, docs/KONZEPT-REFILL.md):
#   refill-status [TAGE]
#                    [liest]    Zeile timer| (Tageslauf orderflow-refill.timer: an/aus, nächster/letzter Lauf, Ergebnis),
#                               Status je Symbol-Tag (Zustand, Episoden, Laufzeit, RSS, Prüfwerte), Größen der Tabellen,
#                               Beginn der Buch-Rohdaten, Lücken der letzten TAGE (Standard 20)
#   refill-measure TAG [SYM]
#                    [liest]    Messlauf R0 für einen Symbol-Tag (Standard beide): Verteilungen je Mindestgröße-Kandidat
#                               als JSON auf stdout, schreibt NICHTS in die DB (Rohdaten lesend, Vision-Dateien ggf. nach
#                               /var/lib/orderflow-binance/refill geladen)
#   refill-day TAG [SYM] [--force] [--allow-degrade]
#                    [schreibt] einen Tag ersetzen (idempotent: Löschen + Schreiben in einer Transaktion)
#   refill-backfill VON BIS [SYM] [--redo] [--force] [--allow-degrade]
#                    [schreibt] Tage aufsteigend (älteste zuerst), je Tag beide Symbole; ok-Tage nur mit --redo.
#                               Ein gespeicherter ok/tail_pending-Tag wird nie durch schlechtere Daten ersetzt
#                               (Rohdaten teilweise abgelaufen u. a.), außer mit --allow-degrade
#   refill-cand [VON BIS] [SYM] [--all] [--force]
#                    [schreibt] Tagestabelle der Kandidaten (R3b, Migration 0024) aus den gespeicherten Episoden ableiten –
#                               ohne Rohdaten; je fehlendem, veraltetem oder nach einer Wiederholung nicht mehr passendem
#                               Symbol-Tag eine Transaktion (Standard: alle gespeicherten Tage); --all leitet alle Tage im
#                               Bereich neu ab. Ein neu geschriebener Tag (refill-day/-backfill) leitet selbst ab; ein Tag,
#                               dessen Episoden schon da, aber nicht (passend) abgeleitet sind, wird NUR hier nachgezogen
#                               (refill-status zeigt ihn als cand=fehlt). Ruhefenster/Importer-Sperre wie refill-day
#                               (Exit 3, später erneut aufrufen; --force übergeht)
#   refill-check     [liest]    Timer/Unit-Zustand, refill-batch-Container (auch beendete), Sperre 7042029, DB-Sitzungen
#                               orderflow-refill*, refill_status der letzten 3 Tage, cand_missing (Probelauf/Abbruchtest)
#   refill-rv        [liest]    „<rv> <dv>": Regelversion (REFILL_RULE_VERSION) und Ableitungsversion der Kandidaten-
#                               Tagestabelle (RFL_CAND_DV, „-" ohne R3b) des Images im aktuellen Release
#   refill-stop      [schreibt] laufende refill-batch-Container beenden (SIGTERM, 30 s): die DB-Verbindung endet,
#                               eine offene Schreibtransaktion wird zurückgerollt, die Sperre 7042029 fällt; der Tag
#                               bleibt unverändert (Status run=running bis zum nächsten Lauf). Strg-C am Mac reicht
#                               NICHT (ssh ohne -t beendet den Container nicht)
#   Alle verlangen refill.env und Migration 0022; nicht im Finalisierungsfenster 07:45–09:30 UTC und nicht, solange
#   Importer/Finalisierung ihre Sperre halten (--force übergeht beides); schreibende brechen unter 15 GB freiem Platz ab.
#
# verify, oi-import und funding-import (compose `run` ohne --no-deps) prüfen vorher `db-ctl.sh guard`: Abbruch, solange
# die db-Konfiguration abweicht (sonst erstellte `run` die DB ungeprüft neu). Alle übrigen Compose-Aufrufe hier laufen
# mit --no-deps.
#
# Pfade/Namen für lokale Tests überschreibbar: OF_ROOT, OF_COMPOSE, OF_DB_CONTAINER, OF_DB_NAME,
# OF_BOOK_CONTAINER, OF_OI_CONTAINER, OF_FUNDING_CONTAINER, OF_COMPOSE_PROJECT, OF_DB_CTL.
set -euo pipefail
R=${OF_ROOT:-/opt/orderflow-binance}
C=${OF_COMPOSE:-docker compose -p orderflow-binance -f $R/compose.prod.yml --env-file $R/.env}
DBC=${OF_DB_CONTAINER:-orderflow-db}
DBN=${OF_DB_NAME:-orderflow}
BKC=${OF_BOOK_CONTAINER:-orderflow-book-recorder}
APIC=${OF_API_CONTAINER:-orderflow-api}
OIC=${OF_OI_CONTAINER:-orderflow-oi-recorder}
FDC=${OF_FUNDING_CONTAINER:-orderflow-funding-recorder}
PRJ=${OF_COMPOSE_PROJECT:-orderflow-binance}
say() { printf '[book-ctl %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
psql_admin() { docker exec -i "$DBC" psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d "$DBN" "$@"; }
book_health() {
  docker exec "$BKC" node -e "fetch('http://127.0.0.1:7702/health').then(async r=>{const j=await r.json();const s={};for(const[k,v]of Object.entries(j.symbols||{}))s[k]={state:v.state,lastEventAgeMs:v.lastEventAgeMs,eventLagMs:v.eventLagMs,gapOpenSince:v.bookGapOpenSince,resyncs:v.sync.resyncs,gaps:v.sync.gaps,checksPassed:v.sync.checksPassed,checksFailed:v.sync.checksFailed,lastCheck:v.out&&v.out.lastCheck&&v.out.lastCheck.status,windowLevels:v.windowLevels,bookLevels:v.bookLevels,liq:v.liq&&v.liq.count,edge:v.edge??null,prunes:v.out&&v.out.prunes!==undefined?v.out.prunes:null};console.log(JSON.stringify({status:r.status,healthy:j.healthy,reasons:j.reasons,diffEnabled:j.diffEnabled,rssMb:j.rssMb,heapUsedMb:j.heapUsedMb,diskFreeGb:j.diskFreeGb,brake:j.brake,depthWs:j.depthWs,liqWs:j.liqWs,rest:j.rest,writer:{queued:j.writer.queued,queueBytes:j.writer.queueBytes,oldestQueuedAgeMs:j.writer.oldestQueuedAgeMs,errors:j.writer.errors,lastError:j.writer.lastError,dropped:j.writer.dropped},symbols:s}))},e=>{console.log(JSON.stringify({status:0,error:String(e)}));process.exit(1)})" </dev/null
}
# Abbruch, solange die db-Konfiguration der compose.prod.yml von der laufenden DB abweicht (bin/db-ctl.sh guard;
# Notweg OF_ALLOW_DB_RECREATE=1, laut gewarnt)
db_guard() {
  local g=${OF_DB_CTL:-$R/bin/db-ctl.sh} rc=0
  [ -x "$g" ] || { say "$g fehlt – zuerst deploy/install-server.sh"; exit 1; }
  "$g" guard || rc=$?
  [ "$rc" = 0 ] || exit "$rc"
}
migrated() { [ "$(psql_admin -c "SELECT count(*) FROM schema_migrations WHERE version = '${1:-0018}'" </dev/null)" = 1 ]; }
oi_health() {
  docker exec "$OIC" node -e "fetch('http://127.0.0.1:7703/health').then(async r=>{const j=await r.json();console.log(JSON.stringify({status:r.status,...j}))},e=>{console.log(JSON.stringify({status:0,error:String(e)}));process.exit(1)})" </dev/null
}
funding_health() {
  docker exec "$FDC" node -e "fetch('http://127.0.0.1:7704/health').then(async r=>{const j=await r.json();console.log(JSON.stringify({status:r.status,...j}))},e=>{console.log(JSON.stringify({status:0,error:String(e)}));process.exit(1)})" </dev/null
}

cmd=${1:-}
[ $# -gt 0 ] && shift
case "$cmd" in
  start)
    [ -f /etc/orderflow-binance/book.env ] || [ -n "${OF_ROOT:-}" ] || { say "book.env fehlt – zuerst install-server.sh"; exit 1; }
    migrated || { say "Migration 0018 fehlt – zuerst release.sh … --migrate 0018"; exit 1; }
    wait_min=${1:-5}
    grep -qE '^[0-9]+$' <<<"$wait_min" && [ "$wait_min" -ge 1 ] || { say "start [MIN]: MIN ≥ 1"; exit 2; }
    rm -f "$R/book.stopped"
    $C --profile book up -d --no-deps book-recorder </dev/null
    st=missing
    for _ in $(seq 1 $(( wait_min * 6 ))); do
      st=$(docker inspect -f '{{.State.Health.Status}}' "$BKC" 2>/dev/null || echo missing)
      [ "$st" = healthy ] && break
      [ "$(docker inspect -f '{{.State.Running}}' "$BKC" 2>/dev/null)" = true ] || { say "Book-Recorder läuft nicht"; docker logs --tail 30 "$BKC" >&2; exit 1; }
      sleep 10
    done
    book_health || true
    [ "$st" = healthy ] || { say "Book-Recorder nach $wait_min min nicht healthy (Status $st) – Health/Logs prüfen; er läuft weiter"; exit 1; }
    say "Book-Recorder healthy"
    ;;
  stop)
    $C --profile book stop book-recorder </dev/null
    date -u +%FT%TZ > "$R/book.stopped"
    say "Book-Recorder angehalten: $(docker inspect -f '{{.State.Status}}' "$BKC" 2>/dev/null || echo fehlt)"
    ;;
  health) book_health ;;
  live)
    docker exec "$BKC" node -e "fetch('http://127.0.0.1:7702/health').then(async r=>{const j=await r.json();console.log(JSON.stringify({tap:j.live}))},e=>{console.log(JSON.stringify({tap:null,error:String(e)}));process.exit(1)})" </dev/null || true
    docker exec "$APIC" node -e "fetch('http://127.0.0.1:8781/health').then(async r=>{const j=await r.json();console.log(JSON.stringify({apiBook:j.book??null,apiLiveClients:j.live&&j.live.clients}))},e=>{console.log(JSON.stringify({apiBook:null,error:String(e)}));process.exit(1)})" </dev/null
    ;;
  report)
    psql_admin <<'SQL'
SELECT 'status|' || s.name || '|since=' || coalesce(b.recording_since::text, '-') || '|last_written=' || coalesce(b.last_written::text, '-')
       || '|liq_written=' || coalesce(to_jsonb(b) ->> 'liq_written', '-')
       || '|synced=' || b.synced || '|diff=' || coalesce(b.diff_enabled::text, '-') || '|updated=' || b.updated_at
  FROM book_status b JOIN symbol s USING (sym_id) ORDER BY s.name;
SELECT 'gap_open|' || s.name || '|' || g.stream || '|' || g.from_ts || '|' || g.reason
  FROM book_gap g JOIN symbol s USING (sym_id) WHERE g.to_ts IS NULL ORDER BY g.from_ts;
SELECT 'gap|' || s.name || '|' || g.stream || '|' || g.from_ts || '|' || g.to_ts || '|' || g.reason
  FROM (SELECT * FROM book_gap WHERE to_ts IS NOT NULL ORDER BY from_ts DESC LIMIT 20) g JOIN symbol s USING (sym_id) ORDER BY g.from_ts;
SELECT 'size|' || hypertable_name || '|' || pg_size_pretty(hypertable_size(format('%I', hypertable_name)::regclass))
  FROM timescaledb_information.hypertables WHERE hypertable_name IN ('book_diff', 'book_snap', 'book_1m', 'liq_event') ORDER BY 1;
SELECT 'rows|' || t || '|' || s.name || '|' || day || '|' || n
  FROM (SELECT 'book_1m' AS t, sym_id, ts::date AS day, count(*) AS n FROM book_1m WHERE ts > now() - interval '3 days' GROUP BY 1, 2, 3
        UNION ALL SELECT 'book_diff', sym_id, ts::date, count(*) FROM book_diff WHERE ts > now() - interval '3 days' GROUP BY 1, 2, 3
        UNION ALL SELECT 'liq_event', sym_id, ts::date, count(*) FROM liq_event WHERE ts > now() - interval '3 days' GROUP BY 1, 2, 3) x
  JOIN symbol s USING (sym_id) ORDER BY 1;
SELECT 'retention|' || hypertable_name || '|' || (config->>'drop_after')
  FROM timescaledb_information.jobs WHERE proc_name = 'policy_retention' ORDER BY 1;
SQL
    docker stats --no-stream --format 'mem|{{.Name}}|{{.MemUsage}}|cpu {{.CPUPerc}}' "$BKC" 2>/dev/null || echo "mem|$BKC|nicht laufend"
    ;;
  recompress)
    list=$(psql_admin -c "SELECT format('%I.%I', c.chunk_schema, c.chunk_name) || '|' || c.hypertable_name || '|'
                                || CASE WHEN c.range_end <= now() - of_hot_margin() THEN 'cold' ELSE 'hot' END
                            FROM timescaledb_information.chunks c
                            JOIN _timescaledb_catalog.chunk k ON k.relid = format('%I.%I', c.chunk_schema, c.chunk_name)::regclass
                           WHERE c.hypertable_schema = 'public' AND c.hypertable_name IN ('book_1m', 'liq_event')
                             AND (k.status & 8) <> 0 AND (k.status & 4) = 0 AND NOT k.osm_chunk
                           ORDER BY 1" </dev/null)
    n=$(printf '%s' "$list" | grep -c . || true)
    printf 'partial_count|%s\n' "$n"
    [ -z "$list" ] || printf '%s\n' "$list" | sed 's/^/partial|/'
    [ "${1:-}" = --apply ] || exit 0
    rc=0
    for line in $list; do
      ch=${line%%|*}
      case "$line" in *'|hot') say "$ch ist noch offen (Marge) – übersprungen"; rc=1; continue ;; esac
      if psql_admin -c "BEGIN" -c "SET LOCAL lock_timeout = '2s'" -c "LOCK TABLE $ch IN ACCESS EXCLUSIVE MODE" \
           -c "CALL convert_to_columnstore('$ch'::regclass, if_not_columnstore => true, recompress => true)" -c "COMMIT" </dev/null >/dev/null; then
        say "neu komprimiert: $ch"
      else
        say "$ch: Sperre nicht erhalten oder Fehler – später erneut"; rc=1
      fi
    done
    exit $rc
    ;;
  verify)
    from=${1:?verify FROM TO [SYM]} to=${2:?verify FROM TO [SYM]}
    db_guard
    rc=0
    for sym in ${3:-BTCUSDT ETHUSDT}; do
      $C run --rm -T ops node apps/book-recorder/src/cli/book-check.ts verify --symbol "$sym" --from "$from" --to "$to" </dev/null || rc=1
    done
    exit $rc
    ;;
  oi-start)
    [ -f /etc/orderflow-binance/oi.env ] || [ -n "${OF_ROOT:-}" ] || { say "oi.env fehlt – zuerst install-server.sh"; exit 1; }
    migrated 0020 || { say "Migration 0020 fehlt – zuerst release.sh … --migrate 0020"; exit 1; }
    wait_min=${1:-5}
    grep -qE '^[0-9]+$' <<<"$wait_min" && [ "$wait_min" -ge 1 ] || { say "oi-start [MIN]: MIN ≥ 1"; exit 2; }
    rm -f "$R/oi.stopped"
    $C --profile oi up -d --no-deps oi-recorder </dev/null
    st=missing
    for _ in $(seq 1 $(( wait_min * 6 ))); do
      st=$(docker inspect -f '{{.State.Health.Status}}' "$OIC" 2>/dev/null || echo missing)
      [ "$st" = healthy ] && break
      # Neustart durch Docker (restart: unless-stopped) ist kein Abbruchgrund, weiter warten
      case "$(docker inspect -f '{{.State.Running}}/{{.State.Restarting}}' "$OIC" 2>/dev/null)" in
        true/*|*/true) ;;
        *) say "oi-recorder läuft nicht"; docker logs --tail 30 "$OIC" >&2; exit 1 ;;
      esac
      sleep 10
    done
    oi_health || true
    [ "$st" = healthy ] || { say "oi-recorder nach $wait_min min nicht healthy (Status $st) – oi-health/Logs prüfen; er läuft weiter"; exit 1; }
    say "oi-recorder healthy"
    ;;
  oi-stop)
    $C --profile oi stop oi-recorder </dev/null
    date -u +%FT%TZ > "$R/oi.stopped"
    say "oi-recorder angehalten: $(docker inspect -f '{{.State.Status}}' "$OIC" 2>/dev/null || echo fehlt)"
    ;;
  oi-health) oi_health ;;
  oi-report)
    psql_admin <<'SQL'
SELECT 'oi_rows|' || s.name || '|' || to_char(date_trunc('month', o.ts), 'YYYY-MM') || '|src' || o.src || '|' || count(*)
  FROM oi_5m o JOIN symbol s USING (sym_id) GROUP BY s.name, date_trunc('month', o.ts), o.src ORDER BY 1;
SELECT 'oi_last|' || s.name || '|' || max(o.ts) || '|src' || (array_agg(o.src ORDER BY o.ts DESC))[1]
  FROM oi_5m o JOIN symbol s USING (sym_id) GROUP BY s.name ORDER BY 1;
SELECT 'oi_day|' || s.name || '|' || d.status || '|' || coalesce(d.time_ref, '-') || '|days=' || count(*)
       || '|' || min(d.day) || '…' || max(d.day) || '|missing_slots=' || sum(d.missing_slots) || '|rest_diff=' || sum(d.rest_diff)
  FROM oi_day d JOIN symbol s USING (sym_id) GROUP BY s.name, d.status, d.time_ref ORDER BY 1;
SELECT 'oi_day_bad|' || s.name || '|' || d.day || '|' || d.status || '|' || left(coalesce(d.note, ''), 160)
  FROM oi_day d JOIN symbol s USING (sym_id) WHERE d.status <> 'ok' ORDER BY d.day DESC LIMIT 20;
-- fehlende 5-Minuten-Slots der letzten 30 Tage (REST-Bereich, bis vor 15 min) je Symbol: Anzahl und
-- die jüngsten 20 Lücken als Bereiche (oi_hole|Symbol|von|bis|Slots); Archivlücken desselben Zeitraums
-- erscheinen ebenso (Ursache: oi_day.note bzw. Health holes/openHoles des oi-recorders)
WITH g AS (
  SELECT s.sym_id, s.name, g.t
    FROM symbol s
   CROSS JOIN generate_series(date_trunc('hour', now() - interval '30 days'), now() - interval '15 minutes', interval '5 minutes') g(t)
   WHERE s.name IN ('BTCUSDT', 'ETHUSDT')
     AND NOT EXISTS (SELECT 1 FROM oi_5m o WHERE o.sym_id = s.sym_id AND o.ts = g.t)
), r AS (
  SELECT name, t, t - (row_number() OVER (PARTITION BY name ORDER BY t)) * interval '5 minutes' AS grp FROM g
), h AS (
  SELECT name, min(t) AS von, max(t) AS bis, count(*) AS n FROM r GROUP BY name, grp
)
SELECT line FROM (
  SELECT 'oi_gap30|' || s.name || '|' || coalesce((SELECT sum(n) FROM h WHERE h.name = s.name), 0) AS line, s.name, 0 AS o, NULL::timestamptz AS v
    FROM symbol s WHERE s.name IN ('BTCUSDT', 'ETHUSDT')
  UNION ALL
  SELECT 'oi_hole|' || name || '|' || von || '|' || bis || '|' || n, name, 1, von
    FROM (SELECT h.*, row_number() OVER (PARTITION BY name ORDER BY von DESC) AS k FROM h) x WHERE k <= 20
) y ORDER BY name, o, v;
SELECT 'oi_size|' || pg_size_pretty(pg_total_relation_size('oi_5m')) || '|' || pg_size_pretty(pg_total_relation_size('oi_day'));
SQL
    docker stats --no-stream --format 'mem|{{.Name}}|{{.MemUsage}}|cpu {{.CPUPerc}}' "$OIC" 2>/dev/null || echo "mem|$OIC|nicht laufend"
    ;;
  oi-import)
    from=${1:?oi-import FROM TO [SYM]} to=${2:?oi-import FROM TO [SYM]}
    migrated 0020 || { say "Migration 0020 fehlt"; exit 1; }
    db_guard
    rc=0
    for sym in ${3:-BTCUSDT ETHUSDT}; do
      $C run --rm -T importer node apps/importer/src/main.ts oi --symbol "$sym" --from "$from" --to "$to" --db --quiet </dev/null || rc=$?
    done
    exit $rc
    ;;
  funding-start)
    [ -f /etc/orderflow-binance/oi.env ] || [ -n "${OF_ROOT:-}" ] || { say "oi.env fehlt – zuerst install-server.sh"; exit 1; }
    migrated 0021 || { say "Migration 0021 fehlt – zuerst release.sh … --migrate 0021"; exit 1; }
    wait_min=${1:-5}
    grep -qE '^[0-9]+$' <<<"$wait_min" && [ "$wait_min" -ge 1 ] || { say "funding-start [MIN]: MIN ≥ 1"; exit 2; }
    say "Hinweis: release.sh stellt den funding-recorder bei einem Release NICHT um (er bliebe auf dem alten Image), postcheck.sh und der Monitor überwachen ihn nicht – bis das nachgezogen ist (LAB-4), nach jedem Release funding-stop + funding-start und funding-health selbst prüfen"
    rm -f "$R/funding.stopped"
    $C --profile funding up -d --no-deps funding-recorder </dev/null
    st=missing
    for _ in $(seq 1 $(( wait_min * 6 ))); do
      st=$(docker inspect -f '{{.State.Health.Status}}' "$FDC" 2>/dev/null || echo missing)
      [ "$st" = healthy ] && break
      case "$(docker inspect -f '{{.State.Running}}/{{.State.Restarting}}' "$FDC" 2>/dev/null)" in
        true/*|*/true) ;;
        *) say "funding-recorder läuft nicht"; docker logs --tail 30 "$FDC" >&2; exit 1 ;;
      esac
      sleep 10
    done
    funding_health || true
    [ "$st" = healthy ] || { say "funding-recorder nach $wait_min min nicht healthy (Status $st) – funding-health/Logs prüfen; er läuft weiter"; exit 1; }
    say "funding-recorder healthy"
    ;;
  funding-stop)
    $C --profile funding stop funding-recorder </dev/null
    date -u +%FT%TZ > "$R/funding.stopped"
    say "funding-recorder angehalten: $(docker inspect -f '{{.State.Status}}' "$FDC" 2>/dev/null || echo fehlt)"
    ;;
  funding-health) funding_health ;;
  funding-report)
    migrated 0021 || { say "Migration 0021 fehlt"; exit 1; }
    psql_admin <<'SQL'
SELECT 'funding_rows|' || s.name || '|' || to_char(date_trunc('month', f.ts), 'YYYY-MM') || '|src' || f.src || '|' || count(*)
  FROM funding_rate f JOIN symbol s USING (sym_id) GROUP BY s.name, date_trunc('month', f.ts), f.src ORDER BY 1;
SELECT 'funding_last|' || s.name || '|' || max(f.ts) || '|' || (array_agg(f.rate::text ORDER BY f.ts DESC))[1]
       || '|' || (array_agg(f.interval_h ORDER BY f.ts DESC))[1] || 'h|src' || (array_agg(f.src ORDER BY f.ts DESC))[1]
  FROM funding_rate f JOIN symbol s USING (sym_id) GROUP BY s.name ORDER BY 1;
SELECT 'funding_month|' || s.name || '|' || m.status || '|months=' || count(*) || '|' || min(m.month) || '…' || max(m.month)
       || '|rows=' || sum(m.rows) || '|missing=' || sum(m.missing) || '|rest_diff=' || sum(m.rest_diff)
  FROM funding_month m JOIN symbol s USING (sym_id) GROUP BY s.name, m.status ORDER BY 1;
SELECT 'funding_month_bad|' || s.name || '|' || m.month || '|' || m.status || '|' || left(coalesce(m.note, ''), 160)
  FROM funding_month m JOIN symbol s USING (sym_id) WHERE m.status <> 'ok' OR m.missing > 0 ORDER BY m.month DESC LIMIT 20;
-- Abstände zwischen aufeinanderfolgenden Sätzen, die nicht dem Intervall des späteren entsprechen (Lücken)
SELECT 'funding_gap|' || s.name || '|' || prev || '|' || ts || '|' || (ts - prev)
  FROM (SELECT sym_id, ts, interval_h, lag(ts) OVER (PARTITION BY sym_id ORDER BY ts) AS prev FROM funding_rate) x
  JOIN symbol s USING (sym_id)
 WHERE prev IS NOT NULL AND ts - prev <> make_interval(hours => interval_h) ORDER BY ts DESC LIMIT 20;
SELECT 'funding_size|' || pg_size_pretty(pg_total_relation_size('funding_rate')) || '|' || pg_size_pretty(pg_total_relation_size('funding_month'));
SQL
    docker stats --no-stream --format 'mem|{{.Name}}|{{.MemUsage}}|cpu {{.CPUPerc}}' "$FDC" 2>/dev/null || echo "mem|$FDC|nicht laufend"
    ;;
  funding-import)
    from=${1:?funding-import FROM TO [SYM]} to=${2:?funding-import FROM TO [SYM]}
    migrated 0021 || { say "Migration 0021 fehlt"; exit 1; }
    db_guard
    rc=0
    for sym in ${3:-BTCUSDT ETHUSDT}; do
      $C run --rm -T importer node apps/importer/src/main.ts funding --symbol "$sym" --from "$from" --to "$to" --db --quiet </dev/null || rc=$?
    done
    exit $rc
    ;;
  refill-rv)
    # Regel- und Ableitungsversion des Batches im aktuellen Release (dieselbe Quelle wie beim Rechnen: Konstanten im Image
    # orderflow-api:$OF_RELEASE). Eigener Wegwerf-Container ohne Netz, Secrets und Schreibrechte – bewusst nicht der
    # Dienst refill-batch (dessen Container gelten dem Timer als „Lauf aktiv")
    rel=$(sed -n 's/^OF_RELEASE=//p' "$R/.env")
    grep -qE '^[A-Za-z0-9._-]+$' <<<"$rel" && [ "$rel" != none ] || { say "OF_RELEASE in $R/.env fehlt"; exit 1; }
    exec docker run --rm --pull never --network none --read-only --cap-drop ALL --security-opt no-new-privileges:true --memory 256m \
      --entrypoint node "orderflow-api:$rel" -e \
      "import('@orderflow/core/refill').then(m=>console.log(m.REFILL_RULE_VERSION+' '+(m.RFL_CAND_DV??'-')),e=>{console.error(String(e));process.exit(1)})" </dev/null
    ;;
  refill-check)
    # nur lesend: Tageslauf (Timer/Unit), refill-batch-Container (auch beendete), Sperre 7042029, DB-Sitzungen des
    # Batches, refill_status der letzten 3 Tage – für Probelauf und Abbruchtest
    if command -v systemctl >/dev/null && systemctl cat orderflow-refill.timer >/dev/null 2>&1; then
      printf 'timer|%s|active=%s|next=%s|last=%s\n' "$(systemctl is-enabled orderflow-refill.timer 2>/dev/null)" \
        "$(systemctl is-active orderflow-refill.timer 2>/dev/null)" \
        "$(systemctl show -p NextElapseUSecRealtime --value orderflow-refill.timer)" \
        "$(systemctl show -p LastTriggerUSec --value orderflow-refill.timer)"
      printf 'unit|active=%s|result=%s|since=%s\n' "$(systemctl show -p ActiveState --value orderflow-refill.service)" \
        "$(systemctl show -p Result --value orderflow-refill.service)" \
        "$(systemctl show -p StateChangeTimestamp --value orderflow-refill.service)"
    else
      echo 'timer|nicht installiert'
    fi
    c=$(docker ps -a --filter "label=com.docker.compose.project=$PRJ" --filter label=com.docker.compose.service=refill-batch \
          --format '{{.Names}}|{{.Status}}')
    if [ -n "$c" ]; then printf '%s\n' "$c" | sed 's/^/container|/'; else echo 'container|keiner'; fi
    psql_admin <<'SQL'
SELECT 'lock|7042029|' || CASE WHEN count(*) = 0 THEN 'frei' ELSE 'gehalten pid=' || string_agg(pid::text, ',') END
  FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = 7042029 AND objsubid = 1 AND granted;
SELECT 'session|' || pid || '|' || application_name || '|' || coalesce(state, '-') || '|' || coalesce(now() - xact_start, interval '0')::text
  FROM pg_stat_activity WHERE application_name LIKE 'orderflow-refill%' ORDER BY pid;
SELECT 'sessions|' || count(*) FROM pg_stat_activity WHERE application_name LIKE 'orderflow-refill%';
SELECT 'status|' || s.name || '|' || r.day || '|rv' || r.rv || '|' || r.state || '|run=' || r.run_state || '@' || r.run_started
       || '|' || left(coalesce(r.run_note, ''), 120)
  FROM refill_status r JOIN symbol s USING (sym_id) WHERE r.day >= current_date - 3 ORDER BY r.day, s.name, r.rv;
SQL
    # R3b: gespeicherte Tage ohne passende Kandidaten-Tagestabelle (wie refill-status „cand=fehlt", alle Tage). rv/dv aus
    # dem Zwischenspeicher des Timers (/run/orderflow-refill.rv, vom aktuellen Release), sonst die jüngsten in der DB
    rel=$(sed -n 's/^OF_RELEASE=//p' "$R/.env" 2>/dev/null)
    rc=$(cat "${OF_REFILL_RV_CACHE:-/run/orderflow-refill.rv}" 2>/dev/null || true)
    if [ -n "$rel" ] && [ "${rc%% *}" = "$rel" ] && grep -qE '^[^ ]+ [0-9]+ [0-9]+$' <<<"$rc"; then
      # shellcheck disable=SC2086
      set -- $rc
      crv=$2 cdv=$3 csrc=cache
    else
      crv=0 cdv=0 csrc=db
    fi
    psql_admin -v rv="$crv" -v dv="$cdv" -v src="$csrc" <<'SQL'
SELECT CASE WHEN to_regclass('public.refill_cand_day') IS NULL THEN 'x' END AS none \gset c_
\if :{?c_none}
SELECT 'cand_missing|-|Tagestabelle fehlt (vor Migration 0024)';
\else
WITH v AS (
  SELECT CASE WHEN :rv::int > 0 THEN :rv::int ELSE (SELECT coalesce(max(rv), 1) FROM refill_status) END AS rv,
         CASE WHEN :dv::int > 0 THEN :dv::int ELSE (SELECT coalesce(max(dv), 1) FROM refill_cand_day) END AS dv
)
SELECT 'cand_missing|' || count(r.*) || '|rv' || v.rv || '/dv' || v.dv || '(' || :'src' || ')'
       || CASE WHEN count(r.*) > 0 THEN '|deploy/book.sh refill-cand' ELSE '' END
  FROM v
  LEFT JOIN refill_status r ON r.rv = v.rv AND r.state IN ('ok', 'tail_pending')
   AND NOT EXISTS (SELECT 1 FROM refill_cand_day c JOIN symbol s ON s.sym_id = c.sym_id
                    WHERE c.sym_id = r.sym_id AND c.day = r.day AND c.rv = r.rv AND c.dv = v.dv
                      AND c.src_finished IS NOT DISTINCT FROM r.finished_at AND c.tick_ref = s.tick_ref_units
                      AND c.units = s.price_unit * s.qty_unit)
 GROUP BY v.rv, v.dv;
\endif
SQL
    ;;
  refill-stop)
    ids=$(docker ps -q --filter "label=com.docker.compose.project=$PRJ" --filter label=com.docker.compose.service=refill-batch)
    [ -n "$ids" ] || { say "kein refill-batch-Container läuft"; exit 0; }
    # shellcheck disable=SC2086
    docker stop -t 30 $ids >/dev/null
    say "refill-batch beendet: $(printf '%s' "$ids" | tr '\n' ' ')"
    ;;
  refill-cand)
    [ -f /etc/orderflow-binance/refill.env ] || [ -n "${OF_ROOT:-}" ] || { say "refill.env fehlt – zuerst install-server.sh"; exit 1; }
    migrated 0024 || { say "Migration 0024 fehlt – zuerst release.sh … --migrate 0024"; exit 1; }
    isday() { grep -qE '^20[0-9]{2}-[01][0-9]-[0-3][0-9]$' <<<"${1:-}"; }
    issym() { grep -qE '^(BTCUSDT|ETHUSDT)(,(BTCUSDT|ETHUSDT))?$' <<<"${1:-}"; }
    args=(cand)
    if [ $# -ge 2 ] && isday "$1"; then
      isday "$2" || { say "refill-cand [VON BIS] [SYM] [--all] [--force]"; exit 2; }
      args+=(--from "$1" --to "$2"); shift 2
    fi
    sym=BTCUSDT,ETHUSDT
    for a in "$@"; do
      case "$a" in
        --all|--force) args+=("$a") ;;
        *) issym "$a" || { say "unbekanntes Argument: $a"; exit 2; }; sym=$a ;;
      esac
    done
    say "Refill: ${args[*]} $sym"
    $C run --rm -T --no-deps refill-batch node apps/refill/src/main.ts "${args[@]}" --symbol "$sym" </dev/null
    ;;
  refill-status | refill-measure | refill-day | refill-backfill)
    [ -f /etc/orderflow-binance/refill.env ] || [ -n "${OF_ROOT:-}" ] || { say "refill.env fehlt – zuerst install-server.sh"; exit 1; }
    migrated 0022 || { say "Migration 0022 fehlt – zuerst release.sh … --migrate 0022"; exit 1; }
    isday() { grep -qE '^20[0-9]{2}-[01][0-9]-[0-3][0-9]$' <<<"${1:-}"; }
    issym() { grep -qE '^(BTCUSDT|ETHUSDT)(,(BTCUSDT|ETHUSDT))?$' <<<"${1:-}"; }
    RB=(node apps/refill/src/main.ts)
    extra=()
    case "$cmd" in
      refill-status)
        n=${1:-20}; grep -qE '^[0-9]{1,3}$' <<<"$n" || { say "refill-status [TAGE]"; exit 2; }
        # Tageslauf (orderflow-refill.timer): eingeschaltet?, nächster/letzter Lauf, Ergebnis der Unit
        if command -v systemctl >/dev/null && systemctl cat orderflow-refill.timer >/dev/null 2>&1; then
          printf 'timer|%s|next=%s|last=%s|result=%s|%s\n' "$(systemctl is-enabled orderflow-refill.timer 2>/dev/null)" \
            "$(systemctl show -p NextElapseUSecRealtime --value orderflow-refill.timer)" \
            "$(systemctl show -p LastTriggerUSec --value orderflow-refill.timer)" \
            "$(systemctl show -p Result --value orderflow-refill.service)" "$(systemctl show -p ActiveState --value orderflow-refill.service)"
        else
          echo 'timer|nicht installiert'
        fi
        exec $C run --rm -T --no-deps refill-batch "${RB[@]}" status --days "$n" </dev/null ;;
      refill-measure)
        isday "${1:-}" || { say "refill-measure TAG [SYM]"; exit 2; }
        [ -z "${2:-}" ] || issym "$2" || { say "Symbol BTCUSDT/ETHUSDT"; exit 2; }
        exec $C run --rm -T --no-deps refill-batch "${RB[@]}" measure --date "$1" --symbol "${2:-BTCUSDT,ETHUSDT}" </dev/null ;;
    esac
    free=$(df -BG --output=avail / | tail -1 | tr -dc 0-9)
    [ "$free" -ge 15 ] || { say "nur $free GB frei (< 15) – Abbruch"; exit 1; }
    if [ "$cmd" = refill-day ]; then
      isday "${1:-}" || { say "refill-day TAG [SYM] [--force]"; exit 2; }
      args=(day --date "$1"); shift
    else
      isday "${1:-}" && isday "${2:-}" || { say "refill-backfill VON BIS [SYM] [--redo] [--force] [--allow-degrade]"; exit 2; }
      args=(backfill --from "$1" --to "$2"); shift 2
    fi
    sym=BTCUSDT,ETHUSDT
    for a in "$@"; do
      case "$a" in
        --force|--redo|--allow-degrade) extra+=("$a") ;;
        *) issym "$a" || { say "unbekanntes Argument: $a"; exit 2; }; sym=$a ;;
      esac
    done
    say "Refill: ${args[*]} $sym ${extra[*]:-} (Platz frei $free GB)"
    $C run --rm -T --no-deps refill-batch "${RB[@]}" "${args[@]}" --symbol "$sym" ${extra[@]+"${extra[@]}"} </dev/null
    ;;
  *) sed -n '2,/^set -euo/p' "$0" | sed '$d' >&2; exit 2 ;;
esac
