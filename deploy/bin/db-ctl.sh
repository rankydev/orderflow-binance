#!/usr/bin/env bash
# Datenbank-Container (Dienst db) auf dem VPS – installiert unter /opt/orderflow-binance/bin/, vom Mac über
# deploy/db.sh aufgerufen. Einziger vorgesehener Weg, eine geänderte db-Konfiguration aus compose.prod.yml
# (Limits, `command`-Einstellungen, Image) auf die DB anzuwenden: install-server.sh erstellt eine vorhandene DB nicht
# neu; release.sh, recorder-ctl.sh und book-ctl.sh brechen ab, solange die db-Konfiguration abweicht (`guard`).
#
#   show                [liest]    Soll-/Ist-Hash der db-Konfiguration, Container-Limits, Speicher, Einstellungen
#   check [--ignore-window]
#                       [liest]    show + Vorbedingungen für apply (eine Zeile `problem|…` je Hindernis); Exit 0 =
#                                  apply wäre jetzt erlaubt, 3 = Hindernis, 4 = Konfiguration aktuell (apply prüft nur nach)
#   apply [--ignore-window]
#                       [schreibt] Läuft abgekoppelt von der SSH-Sitzung (setsid/nohup, Ausgabe nach
#                                  /var/lib/orderflow-binance/db-apply.log); der Aufruf verfolgt das Log und endet mit dem
#                                  Exit-Code des Laufs. Reißt die Verbindung ab, läuft apply am Server zu Ende; ein erneuter
#                                  `apply` verfolgt einen laufenden Lauf bzw. prüft den Endzustand nach. Je Zustand:
#                                  - Konfiguration weicht ab, DB healthy: Vorbedingungen, CHECKPOINT,
#                                    `up -d --no-deps --wait -t 120 db` (Fast Shutdown ≤ 120 s, neu erstellen, healthy)
#                                  - Konfiguration weicht ab, DB gestoppt/fehlt (z. B. abgebrochener Lauf): nur
#                                    Speicherprüfung, dann `up` (Wiederanlauf mit der neuen Konfiguration)
#                                  - Konfiguration aktuell, DB gestoppt/fehlt: `up` (Wiederanlauf); DB healthy: nichts
#                                  - DB startet gerade: bis 300 s warten; läuft sie ungesund weiter: Exit 1, nichts geändert
#                                  danach immer die Nachprüfung: Hash = Soll, jede `-c`-Einstellung mit source „command
#                                  line" und (Speicherwerte) gleichem Wert, Wiederverbindung von API, Recorder,
#                                  Book-, oi- und funding-Recorder (soweit sie laufen), kein neu eingefrorener Recorder-Tag,
#                                  book_gap-Zeilen um den Neustart. Exit 0 ok · 1 Fehler (DB nicht healthy, Einstellung
#                                  nicht wirksam, DB nicht abfragbar, apply-Prozess ohne Ergebnis) · 2 DB ok, aber ein
#                                  Client nicht binnen OF_DBCTL_RECONNECT_S wieder da bzw. Recorder-Tag neu eingefroren ·
#                                  3 Vorbedingung verletzt (nichts geändert) · 5 Verfolgen nach OF_DBCTL_FOLLOW_MAX_S
#                                  (1800 s) beendet, der Lauf am Server läuft weiter (deploy/db.sh log)
#                                  Gleichzeitige Läufe schließt eine Sperre aus (flock auf /run/orderflow-db-apply.lock,
#                                  fällt mit dem Ende des Laufs); die PID-Datei daneben dient nur der Anzeige. Log 0640.
#   log                 [liest]    Ergebnis und Log des letzten apply (läuft er noch: Hinweis)
#   guard               [liest]    Exit 0, wenn die db-Konfiguration der compose.prod.yml der laufenden DB entspricht (oder
#                                  es noch keine DB gibt); sonst Meldung und Exit 3; Soll-Hash nicht ermittelbar: Exit 1.
#                                  Notweg: OF_ALLOW_DB_RECREATE=1 lässt mit lauter Warnung durch. Aufgerufen vor jedem
#                                  `compose up`/`run` ohne --no-deps (recorder-ctl.sh, book-ctl.sh)
#
# Vorbedingungen (check/apply bei abweichender Konfiguration): db-Container healthy; kein Refill-Lauf
# (orderflow-refill.service aktiv, refill-batch-Container), kein Importer-/ops-Container, keine Sperre 7042024
# (Migration), 7042025 (Importer/Finalisierung), 7042029 (Refill/oi-Import), 7042030 (Funding-Import); keine fremde
# Client-Sitzung (erlaubt nur die Dauerverbindungen der Dienste, SERVICE_APPS); genug freier Speicher für die Anhebung
# (MemAvailable ≥ Zuwachs des Limits + 1 GiB); Zeitfenster: nicht 05:30–09:30 UTC (Finalisierung, Refill-Ruhefenster)
# und – solange orderflow-refill.timer aktiv ist – nicht 15 min vor bis 5 min nach einem Timer-Zeitpunkt
# (REFILL_HOURS, RandomizedDelaySec 2 min). --ignore-window übergeht nur das Zeitfenster.
#
# Pfade/Namen für lokale Tests überschreibbar: OF_ROOT, OF_COMPOSE, OF_DB_CONTAINER, OF_DB_NAME, OF_COMPOSE_PROJECT,
# OF_API_CONTAINER, OF_REC_CONTAINER, OF_BOOK_CONTAINER, OF_OI_CONTAINER, OF_FUNDING_CONTAINER, OF_BOOK_CTL,
# OF_API_URL, OF_DBCTL_STATE, OF_DBCTL_NOW (Epoch-Sekunden), OF_DBCTL_MEMINFO, OF_DBCTL_RECONNECT_S,
# OF_DBCTL_SLEEP_S, OF_DBCTL_FOLLOW_S, OF_DBCTL_FOLLOW_MAX_S, OF_DBCTL_START_WAIT_S, OF_DBCTL_RUN.
set -euo pipefail
R=${OF_ROOT:-/opt/orderflow-binance}
C=${OF_COMPOSE:-docker compose -p orderflow-binance -f $R/compose.prod.yml --env-file $R/.env}
DBC=${OF_DB_CONTAINER:-orderflow-db}
DBN=${OF_DB_NAME:-orderflow}
PRJ=${OF_COMPOSE_PROJECT:-orderflow-binance}
APIC=${OF_API_CONTAINER:-orderflow-api}
RECC=${OF_REC_CONTAINER:-orderflow-recorder}
BKC=${OF_BOOK_CONTAINER:-orderflow-book-recorder}
OIC=${OF_OI_CONTAINER:-orderflow-oi-recorder}
FDC=${OF_FUNDING_CONTAINER:-orderflow-funding-recorder}
BOOK_CTL=${OF_BOOK_CTL:-$R/bin/book-ctl.sh}
API_URL=${OF_API_URL:-http://127.0.0.1:8780/api/v1/symbols}
STATE=${OF_DBCTL_STATE:-/var/lib/orderflow-binance}
RUNDIR=${OF_DBCTL_RUN:-/run}
# Log und Ergebnis bleiben über einen Neustart erhalten; Sperre und PID liegen in /run (tmpfs, beim Reboot weg)
LOG=$STATE/db-apply.log RCF=$STATE/db-apply.rc
LOCKF=$RUNDIR/orderflow-db-apply.lock PIDF=$RUNDIR/orderflow-db-apply.pid
FOLLOW_MAX_S=${OF_DBCTL_FOLLOW_MAX_S:-1800}
MEMINFO=${OF_DBCTL_MEMINFO:-/proc/meminfo}
RECONNECT_S=${OF_DBCTL_RECONNECT_S:-300}
SLEEP_S=${OF_DBCTL_SLEEP_S:-5}
FOLLOW_S=${OF_DBCTL_FOLLOW_S:-1}
START_WAIT_S=${OF_DBCTL_START_WAIT_S:-300}
RESERVE_MB=1024
# Dauerverbindungen der Dienste (application_name; Abgleich mit dem Code: apps/api/test/deploy-db-ctl.test.ts)
SERVICE_APPS="'orderflow-api', 'orderflow-api-catalog', 'orderflow-recorder', 'orderflow-book-recorder', 'orderflow-oi-recorder', 'orderflow-funding-recorder'"
# Zeitpunkte von orderflow-refill.timer (OnCalendar, UTC; Abgleich: apps/api/test/deploy-db-ctl.test.ts)
REFILL_HOURS="10 12 14 16 18 20 22"
UP="up -d --no-deps --wait --wait-timeout 300 -t 120 db"

say() { printf '[db-ctl %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
# ohne PGTZ/PGOPTIONS aus der Container-Umgebung: libpq schickte sie als Sitzungswerte (source „client") und
# verdeckte so, ob ein -c-Wert der Befehlszeile wirkt (timezone=UTC mit PGTZ=UTC im Container)
psql_admin() { docker exec -i "$DBC" env -u PGTZ -u PGOPTIONS psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d "$DBN" "$@"; }
q() { psql_admin -c "$1" </dev/null; }
running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo missing; }
# Zustand des DB-Containers: healthy | starting | unhealthy | stopped | missing
dbstate() {
  local s
  s=$(docker inspect -f '{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}' "$DBC" 2>/dev/null) || {
    echo missing
    return
  }
  case "$s" in
    'running|healthy') echo healthy ;;
    'running|starting' | restarting\|*) echo starting ;;
    running\|*) echo unhealthy ;;
    *) echo stopped ;;
  esac
}
# leer, wenn compose scheitert (nie Abbruch durch set -e/pipefail – die Aufrufer melden „nicht ermittelbar")
want_hash() { { $C config --hash db </dev/null 2>/dev/null || true; } | awk '$1 == "db" { print $2 }' || true; }
cur_hash() { docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$DBC" 2>/dev/null || true; }
# Soll-Limit (Bytes) aus der Compose-Datei; `config` normalisiert mem_limit auf Bytes
want_mem() { { $C config db </dev/null 2>/dev/null || true; } | sed -n 's/^    mem_limit: "\{0,1\}\([0-9][0-9]*\)"\{0,1\}$/\1/p' | head -1 || true; }
# -c-Einstellungen des SOLL-Befehls (compose config, Liste unter `command:`), eine je Zeile, name=wert
want_cmd_settings() {
  { $C config db </dev/null 2>/dev/null || true; } | awk '
    /^    command:/ { inc = 1; next }
    inc && /^    [^ ]/ { inc = 0 }
    inc && /^      - / { v = substr($0, 9); gsub(/"/, "", v); gsub(/\047/, "", v); if (p) { print v; p = 0 } else if (v == "-c") p = 1 }' || true
}
limits() { docker inspect -f 'mem={{.HostConfig.Memory}}|memswap={{.HostConfig.MemorySwap}}|nanocpus={{.HostConfig.NanoCpus}}|shm={{.HostConfig.ShmSize}}|stop_timeout={{.Config.StopTimeout}}' "$DBC" 2>/dev/null || echo missing; }
# Alter (ms) der letzten erfolgreichen Katalog-Aktualisierung der API (Detail-Health im Container; -1 = unbekannt).
# Der Katalog fragt die DB jede Sekunde (eigener Pool orderflow-api-catalog) – ein Alter jünger als der Start heißt:
# die API hat wieder eine funktionierende Verbindung.
api_catalog_age() {
  docker exec "$APIC" node -e "fetch('http://127.0.0.1:8781/health').then(r=>r.json()).then(j=>console.log(j.catalog&&j.catalog.ageMs!=null?j.catalog.ageMs:-1),()=>console.log(-1))" </dev/null 2>/dev/null || echo -1
}
# -c-Einstellungen des laufenden Containers (eine je Zeile, name=wert), aus seinem Befehl
cmd_settings() {
  docker inspect -f '{{range .Config.Cmd}}{{println .}}{{end}}' "$DBC" 2>/dev/null | awk 'p { print; p = 0; next } $0 == "-c" { p = 1 }'
}

# ---- SQL (je eine Funktion; apps/api/test/deploy-db-ctl.int.test.ts lässt sie gegen ein echtes Postgres laufen) ----
# Je -c-Einstellung: name|aktuell|source|gleich (Speicherwerte über pg_size_bytes, ganze/reelle Zahlen ohne Einheit
# numerisch, Zeitwerte und Aufzählungen „-": z. B. wal_compression=on zeigt pglz)
# name=wert-Zeilen (stdin) → VALUES-Liste ('name','wert'),…; Zeichen streng begrenzt (kein Anführungszeichen → SQL-sicher)
values_list() {
  local vals= n v l
  while IFS= read -r l; do
    [ -n "$l" ] || continue
    n=${l%%=*} v=${l#*=}
    [[ $n =~ ^[A-Za-z_.]+$ && $v =~ ^[A-Za-z0-9._,-]+$ ]] || { say "unerwartete Einstellung im Befehl: $l"; return 1; }
    vals="$vals${vals:+,}('$n','$v')"
  done
  [ -n "$vals" ] || { say "keine -c-Einstellungen im Befehl"; return 1; }
  printf '%s' "$vals"
}
settings_sql() {
  local vals
  vals=$(values_list) || return 1
  cat <<SQL
SELECT v.n || '|' || coalesce(current_setting(v.n, true), '?') || '|' || coalesce(s.source, '?') || '|' ||
       CASE WHEN s.name IS NULL THEN 'unbekannt'
            WHEN s.unit IN ('B', 'kB', '8kB', 'MB') THEN (pg_size_bytes(current_setting(v.n)) = pg_size_bytes(v.w))::text
            WHEN s.unit IS NULL AND s.vartype IN ('integer', 'real') THEN (s.setting::numeric = v.w::numeric)::text
            ELSE '-' END
  FROM (VALUES $vals) v(n, w) LEFT JOIN pg_settings s ON lower(s.name) = lower(v.n) -- z. B. timezone → TimeZone
 ORDER BY v.n;
SQL
}
# Vorab (check, vor dem Neustart): ist jede -c-Einstellung des SOLL-Befehls prüfbar? name|ok bzw. name|Grund.
# Speicherwerte brauchen eine Einheit (eine nackte Zahl hieße 8-kB-Blöcke o. ä. und würde nachher falsch verglichen)
presettings_sql() {
  local vals
  vals=$(values_list) || return 1
  cat <<SQL
SELECT v.n || '|' ||
       CASE WHEN s.name IS NULL THEN 'unbekannte Einstellung'
            WHEN s.context = 'internal' THEN 'nicht setzbar'
            WHEN s.unit IN ('B', 'kB', '8kB', 'MB') AND v.w !~ '^(-1|[0-9]+(B|kB|MB|GB|TB))\$' THEN 'Speicherwert ohne Einheit oder ungültig'
            WHEN s.unit IS NULL AND s.vartype IN ('integer', 'real') AND v.w !~ '^-?[0-9]+(\.[0-9]+)?\$' THEN 'keine Zahl'
            ELSE 'ok' END
  FROM (VALUES $vals) v(n, w) LEFT JOIN pg_settings s ON lower(s.name) = lower(v.n)
 ORDER BY v.n;
SQL
}
sql_show() {
  echo "SELECT 'setting|' || name || '|' || current_setting(name) || '|' || source FROM pg_settings
         WHERE name IN ('shared_buffers', 'effective_cache_size', 'work_mem', 'maintenance_work_mem', 'max_connections',
                        'max_parallel_workers', 'random_page_cost', 'timescaledb.max_background_workers') ORDER BY name"
}
sql_locks() {
  echo "SELECT coalesce(string_agg(objid::text || ' pid=' || pid, ', ' ORDER BY objid), '')
          FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objsubid = 1 AND granted
           AND objid IN (7042024, 7042025, 7042029, 7042030)"
}
sql_sessions() {
  echo "SELECT coalesce(string_agg(coalesce(nullif(application_name, ''), '(ohne Namen)') || ' pid=' || pid || ' '
                                   || coalesce(usename, '?') || ' ' || coalesce(state, '?'), ', ' ORDER BY pid), '')
          FROM pg_stat_activity
         WHERE backend_type = 'client backend' AND pid <> pg_backend_pid() AND application_name NOT IN ($SERVICE_APPS)"
}
sql_now() { echo "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')"; }
sql_start() { echo "SELECT to_char(pg_postmaster_start_time() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') || '|' || extract(epoch FROM pg_postmaster_start_time())::bigint"; }
# Recorder/Book-Recorder wieder verbunden ($1 = Zeitpunkt vor dem Eingriff, $2 = Start von Postgres): Sitzung da und
# Statuszeilen (alle 10 s geschrieben) nach dem Start; nur Zeilen, die bis 10 min vor $1 aktuell waren (alte Symbole
# zählen nicht). Recorder zusätzlich: Rückstand ≤ 1 Minute (die gepufferten Minuten sind geschrieben).
sql_rec_ok() {
  echo "SELECT (SELECT count(*) > 0 FROM pg_stat_activity WHERE application_name = 'orderflow-recorder')
           AND coalesce((SELECT min(updated_at) > '$2'::timestamptz AND max(unwritten_minutes) <= 1 FROM ingest_status
                          WHERE component = 'recorder' AND updated_at > '$1'::timestamptz - interval '10 minutes'), false)"
}
sql_book_ok() {
  echo "SELECT (SELECT count(*) > 0 FROM pg_stat_activity WHERE application_name = 'orderflow-book-recorder')
           AND coalesce((SELECT min(updated_at) > '$2'::timestamptz FROM book_status
                          WHERE updated_at > '$1'::timestamptz - interval '10 minutes'), false)"
}
# Live eingefrorene Recorder-Tage (data_day.live_frozen, z. B. nach dauerhaftem Schreibfehler), einer je Zeile
sql_frozen() {
  echo "SELECT s.name || ' ' || d.day || ': ' || d.live_frozen
          FROM data_day d JOIN symbol s USING (sym_id) WHERE d.state = 'provisional' AND d.live_frozen IS NOT NULL
         ORDER BY d.day, s.name"
}
sql_ingest() {
  echo "SELECT 'ingest|' || s.name || '|updated=' || i.updated_at || '|last_committed=' || coalesce(i.last_committed_minute::text, '-')
               || '|unwritten=' || i.unwritten_minutes || '|open_gaps=' || i.open_gaps
          FROM ingest_status i JOIN symbol s USING (sym_id) WHERE i.component = 'recorder' ORDER BY s.name"
}
# Orderbuch-Lücken, die bis 2 min vor $1 noch offen waren oder danach begannen
sql_gaps() {
  echo "SELECT 'book_gap|' || s.name || '|' || g.stream || '|' || g.from_ts || '|' || coalesce(g.to_ts::text, 'offen') || '|' || g.reason
          FROM book_gap g JOIN symbol s USING (sym_id)
         WHERE coalesce(g.to_ts, now()) >= '$1'::timestamptz - interval '2 minutes' ORDER BY g.from_ts, s.name, g.stream"
}

show() {
  local w c
  w=$(want_hash) c=$(cur_hash)
  printf 'hash|soll=%s|ist=%s|%s\n' "${w:-?}" "${c:-?}" "$([ -n "$w" ] && [ "$w" = "$c" ] && echo aktuell || echo abweichend)"
  printf 'container|%s|%s\n' "$(dbstate)" "$(limits)"
  printf 'limit_soll|mem=%s\n' "$(want_mem)"
  printf 'mem_available_mb|%s\n' "$(awk '/^MemAvailable:/ { print int($2 / 1024) }' "$MEMINFO" 2>/dev/null)"
  docker stats --no-stream --format 'usage|{{.Name}}|{{.MemUsage}}|cpu={{.CPUPerc}}' "$DBC" 2>/dev/null || true
  if running "$DBC"; then q "$(sql_show)" || true; fi
}

# Speicher: der Zuwachs des Limits muss mit 1 GiB Reserve in MemAvailable passen (Senkung: nur die Reserve).
# Gibt eine problem-Zeile aus oder nichts.
mem_problem() {
  local avail cur want need
  avail=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' "$MEMINFO" 2>/dev/null || true)
  cur=$(docker inspect -f '{{.HostConfig.Memory}}' "$DBC" 2>/dev/null || true)
  [[ $cur =~ ^[0-9]+$ ]] || cur=0 # kein Container: Zuwachs = ganzes Limit
  want=$(want_mem)
  if [[ $avail =~ ^[0-9]+$ && $want =~ ^[0-9]+$ ]]; then
    need=$(((want - cur) / 1048576))
    [ "$need" -gt 0 ] || need=0
    need=$((need + RESERVE_MB))
    [ "$avail" -ge "$need" ] || echo "problem|zu wenig freier Speicher: MemAvailable $avail MB < $need MB (Zuwachs des Limits + $RESERVE_MB MB Reserve)"
  else
    echo "problem|Speicherprüfung nicht möglich (MemAvailable '$avail', Limit ist '$cur', soll '$want')"
  fi
}

# Hindernisse für apply, eine Zeile `problem|…` je Befund auf stdout; Rückgabe 0 = keine
problems() {
  local ign=$1 out= now mod h t ids s held sess st pre res bad
  add() { out="${out}problem|$*"$'\n'; }
  $C config -q </dev/null 2>/dev/null || add "compose.prod.yml ungültig ($C config -q)"
  [ -n "$(want_hash)" ] || add "Soll-Hash der db-Konfiguration nicht ermittelbar ($C config --hash db)"
  command -v flock >/dev/null || add "flock fehlt (Paket util-linux) – apply braucht es für die Sperre"
  st=$(dbstate)
  [ "$st" = healthy ] || add "$DBC nicht healthy ($st)"
  if [ "$ign" != 1 ]; then
    now=${OF_DBCTL_NOW:-$(date -u +%s)}
    mod=$(((now % 86400) / 60))
    if [ "$mod" -ge $((5 * 60 + 30)) ] && [ "$mod" -lt $((9 * 60 + 30)) ]; then
      add "Zeitfenster 05:30–09:30 UTC (Finalisierung, Refill-Ruhefenster) – später oder --ignore-window"
    fi
    if command -v systemctl >/dev/null && systemctl is-active --quiet orderflow-refill.timer 2>/dev/null; then
      for h in $REFILL_HOURS; do
        t=$((h * 60))
        if [ "$mod" -ge $((t - 15)) ] && [ "$mod" -lt $((t + 5)) ]; then
          add "Refill-Timer-Zeitpunkt $h:00 UTC in Reichweite (−15/+5 min) – später oder --ignore-window"
        fi
      done
    fi
  fi
  if command -v systemctl >/dev/null && systemctl is-active --quiet orderflow-refill.service 2>/dev/null; then
    add "Refill-Lauf aktiv (orderflow-refill.service) – Ende abwarten oder systemctl stop orderflow-refill.service"
  fi
  for s in refill-batch importer ops; do
    ids=$(docker ps -q --filter "label=com.docker.compose.project=$PRJ" --filter "label=com.docker.compose.service=$s" 2>/dev/null || true)
    [ -z "$ids" ] || add "Container des Dienstes $s läuft: $(printf '%s' "$ids" | tr '\n' ' ')"
  done
  if [ "$st" = healthy ]; then
    held=$(q "$(sql_locks)" 2>/dev/null) || held='Abfrage fehlgeschlagen'
    [ -z "$held" ] || add "Sperre gehalten (7042024 Migration, 7042025 Importer/Finalisierung, 7042029 Refill/oi-Import, 7042030 Funding-Import): $held"
    sess=$(q "$(sql_sessions)" 2>/dev/null) || sess='Abfrage fehlgeschlagen'
    [ -z "$sess" ] || add "fremde DB-Sitzung (Finalisierung, Importer, Werkzeug, Monitor-psql, Tunnel? – ggf. kurz warten und wiederholen): $sess"
    # Soll-Befehl schon jetzt prüfen: was hier nicht prüfbar ist, fiele sonst erst nach dem Neustart auf
    if ! pre=$(want_cmd_settings | presettings_sql 2>&1); then
      add "Soll-Befehl (command: in compose.prod.yml) nicht prüfbar: ${pre##*] }"
    elif ! res=$(printf '%s\n' "$pre" | psql_admin 2>&1); then
      add "Vorabprüfung des Soll-Befehls fehlgeschlagen: $res"
    else
      bad=$(printf '%s\n' "$res" | grep -v '|ok$' | grep . || true)
      [ -z "$bad" ] || add "Soll-Befehl: Einstellung nicht prüfbar: $(printf '%s' "$bad" | tr '\n' ' ')"
    fi
  fi
  s=$(mem_problem)
  [ -z "$s" ] || out="$out$s"$'\n'
  printf '%s' "$out"
  [ -z "$out" ]
}

# ---- apply: Lauf am Server (abgekoppelt) und Verfolgen seines Logs ----
# Läuft ein apply? Maßgeblich ist die Sperre (fällt mit dem Ende des Laufs von selbst), nicht die PID-Datei
alive() { [ -f "$LOCKF" ] && ! flock -n "$LOCKF" true 2>/dev/null; }
# PID des laufenden Laufs zur Anzeige – nur, wenn sie plausibel ist (Prozess mit __run-apply)
run_pid() {
  local p
  p=$(cat "$PIDF" 2>/dev/null || true)
  [[ $p =~ ^[0-9]+$ ]] || { echo unbekannt; return; }
  if [ -r "/proc/$p/cmdline" ]; then
    tr '\0' ' ' <"/proc/$p/cmdline" | grep -q -- '__run-apply' || { echo "unbekannt (PID-Datei veraltet)"; return; }
  fi
  echo "$p"
}
# Log von Anfang an ausgeben, bis der Lauf sein Ergebnis geschrieben hat; Rückgabe = dessen Exit-Code
follow() {
  local shown=0 n rc gone=0 t0
  t0=$(date +%s)
  while :; do
    if [ -f "$LOG" ]; then
      n=$(wc -l <"$LOG" | tr -d ' ')
      if [ "$n" -gt "$shown" ]; then
        sed -n "$((shown + 1)),${n}p" "$LOG"
        shown=$n
      fi
    fi
    if [ -f "$RCF" ]; then
      if [ -f "$LOG" ]; then
        n=$(wc -l <"$LOG" | tr -d ' ')
        [ "$n" -le "$shown" ] || sed -n "$((shown + 1)),${n}p" "$LOG"
      fi
      alive || rm -f "$PIDF" # der Starter schreibt die PID ggf. erst nach dem Ende eines sehr kurzen Laufs
      rc=$(cat "$RCF")
      [[ $rc =~ ^[0-9]+$ ]] || rc=1
      say "apply beendet mit Exit $rc (Log $LOG)"
      return "$rc"
    fi
    if alive; then
      gone=0
    else
      gone=$((gone + 1))
      if [ "$gone" -ge 10 ]; then
        say "!!! apply-Prozess beendet ohne Ergebnis – Zustand unklar: deploy/db.sh show, dann deploy/db.sh apply (prüft nach)"
        return 1
      fi
    fi
    if [ $(($(date +%s) - t0)) -ge "$FOLLOW_MAX_S" ]; then
      say "!!! Verfolgen nach $FOLLOW_MAX_S s beendet – der Lauf am Server läuft weiter (pid $(run_pid)): deploy/db.sh log; hängt er, RUNBOOK „DB-Limits anheben\" (Exit 5)"
      return 5
    fi
    sleep "$FOLLOW_S"
  done
}

# Nachprüfung nach (Neu-)Start oder bei aktueller Konfiguration. $1 = Zeitpunkt vor dem Eingriff (ISO, UTC; leer =
# Start von Postgres), $2 = vorher eingefrorene Recorder-Tage (nur neue gelten als Fehler; „?" = unbekannt),
# $3–$6 = vorher liefen Recorder/Book/oi/funding (0/1)
verify() {
  local t0=$1 frozen0=$2 rec=$3 bk=$4 oi=$5 fd=$6 w st t1 t1e sql res bad= n v src eq waited=0 age frozen gaps new
  local ok_api=0 ok_rec ok_bk ok_oi ok_fd
  w=$(want_hash)
  st=$(dbstate)
  say "jetzt: DB $st, $(limits)"
  [ "$st" = healthy ] || {
    say "!!! DB nicht healthy ($st)"
    docker logs --tail 50 "$DBC" >&2 || true
    return 1
  }
  st=$(q "$(sql_start)") || { say "!!! DB nicht abfragbar"; return 1; }
  t1=${st%%|*} t1e=${st#*|}
  say "Postgres läuft seit $t1"
  [ -n "$t0" ] || t0=$t1
  [ "$(cur_hash)" = "$w" ] || bad="$bad; Konfigurations-Hash ≠ Soll"
  sql=$(cmd_settings | settings_sql) || { say "!!! Einstellungen des Containers nicht lesbar"; return 1; }
  res=$(printf '%s\n' "$sql" | psql_admin) || { say "!!! Prüfabfrage der Einstellungen fehlgeschlagen"; return 1; }
  printf '%s\n' "$res" | sed 's/^/setting|/'
  while IFS='|' read -r n v src eq; do
    [ -n "$n" ] || continue
    [ "$src" = 'command line' ] || bad="$bad; $n=$v nicht aus der Befehlszeile (source $src)"
    [ "$eq" != false ] || bad="$bad; $n=$v ≠ Befehl"
    [ "$eq" != unbekannt ] || bad="$bad; $n unbekannt"
  done <<<"$res"
  for n in shared_buffers effective_cache_size; do
    printf 'show|%s|%s\n' "$n" "$(q "SHOW $n" || echo '?')"
  done
  [ -z "$bad" ] || { say "!!! nicht wie erwartet:${bad#;}"; return 1; }
  # Wiederverbindung: API (Rauchtest 200, healthy, Katalog nach dem Start aktualisiert); Recorder und Book-Recorder,
  # soweit sie laufen (Sitzung, Statuszeile nach dem Start, healthy; Recorder: gepufferte Minuten geschrieben);
  # oi-/funding-Recorder nur healthy (sie fragen alle 5 min bzw. stündlich ab)
  ok_rec=$((1 - rec)) ok_bk=$((1 - bk)) ok_oi=$((1 - oi)) ok_fd=$((1 - fd))
  say "warte auf Wiederverbindung (≤ $RECONNECT_S s)"
  while :; do
    if [ "$ok_api" = 0 ] && [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$API_URL" 2>/dev/null)" = 200 ] \
      && [ "$(health "$APIC")" = healthy ]; then
      age=$(api_catalog_age)
      if [[ $age =~ ^[0-9]+$ ]] && [ "$age" -lt $((($(date +%s) - t1e) * 1000)) ]; then
        ok_api=1
        say "API wieder verbunden (Katalog nach dem Start aktualisiert)"
      fi
    fi
    if [ "$ok_rec" = 0 ] && [ "$(health "$RECC")" = healthy ] && [ "$(q "$(sql_rec_ok "$t0" "$t1")" 2>/dev/null)" = t ]; then
      ok_rec=1
      say "Recorder wieder verbunden, Minuten-Rückstand abgebaut"
    fi
    if [ "$ok_bk" = 0 ] && [ "$(health "$BKC")" = healthy ] && [ "$(q "$(sql_book_ok "$t0" "$t1")" 2>/dev/null)" = t ]; then
      ok_bk=1
      say "Book-Recorder wieder verbunden"
    fi
    if [ "$ok_oi" = 0 ] && [ "$(health "$OIC")" = healthy ]; then
      ok_oi=1
      say "oi-recorder healthy"
    fi
    if [ "$ok_fd" = 0 ] && [ "$(health "$FDC")" = healthy ]; then
      ok_fd=1
      say "funding-recorder healthy"
    fi
    [ "$ok_api$ok_rec$ok_bk$ok_oi$ok_fd" = 11111 ] && break
    [ "$waited" -lt "$RECONNECT_S" ] || break
    sleep "$SLEEP_S"
    waited=$((waited + SLEEP_S))
  done
  # Bericht: Recorder-Stand, eingefrorene Tage, Orderbuch-Lücken um den Neustart, Book-Health
  q "$(sql_ingest)" 2>/dev/null || true
  frozen=$(q "$(sql_frozen)" 2>/dev/null) || frozen='?'
  if [ -z "$frozen" ]; then echo 'frozen|keiner'; else printf '%s\n' "$frozen" | sed 's/^/frozen|/'; fi
  gaps=$(q "$(sql_gaps "$t0")" 2>/dev/null) || gaps='book_gap|Abfrage fehlgeschlagen'
  printf '%s\n' "${gaps:-book_gap|keine Lücke um den Neustart (ab $t0 − 2 min)}"
  if [ "$bk" = 1 ] && [ -x "$BOOK_CTL" ]; then "$BOOK_CTL" health || true; fi
  if [ "$ok_api$ok_rec$ok_bk$ok_oi$ok_fd" != 11111 ]; then
    say "!!! DB healthy mit der Soll-Konfiguration, aber nicht alle Clients binnen $RECONNECT_S s wieder da (API=$ok_api Recorder=$ok_rec Book=$ok_bk oi=$ok_oi funding=$ok_fd; 1 = ok) – deploy/recorder.sh health, deploy/book.sh health/oi-health/funding-health, docker logs"
    return 2
  fi
  # neu = eingefroren jetzt, aber nicht vorher (je Tag verglichen; ein inzwischen finalisierter Tag zählt nicht)
  if [ "$frozen0" != '?' ] && [ "$frozen" != '?' ] && [ -n "$frozen" ]; then
    new=$(printf '%s\n' "$frozen" | grep -vxF -f <(printf '%s\n' "$frozen0") || true)
    if [ -n "$new" ]; then
      say "!!! Recorder-Tag neu eingefroren: $(printf '%s' "$new" | tr '\n' ';') – RUNBOOK „DB-Limits anheben\", Folgepunkt EAI_AGAIN"
      return 2
    fi
  fi
  say "fertig: DB healthy mit der Soll-Konfiguration (Postgres seit $t1); Clients verbunden"
}

# Der eigentliche apply-Lauf (abgekoppelt gestartet, Ausgabe im Log)
run_apply() {
  local ign=$1 w st have t0= frozen0='?' rec=0 bk=0 oi=0 fd=0 p waited=0 s0 rc=0
  trap '' HUP PIPE
  umask 027
  # Sperre: vom Starter geerbt (fd 9, DBCTL_LOCKED=1) oder hier genommen (direkter Aufruf)
  if [ "${DBCTL_LOCKED:-0}" != 1 ]; then
    exec 9>>"$LOCKF"
    flock -n 9 || { say "!!! ein anderer apply hält die Sperre $LOCKF – nichts geändert"; exit 1; }
  fi
  echo $$ >"$PIDF"
  trap 'rc=$?; printf "%s\n" "$rc" >"$RCF.tmp" && mv -f "$RCF.tmp" "$RCF"; rm -f "$PIDF"' EXIT
  say "apply gestartet (pid $$)"
  w=$(want_hash)
  [ -n "$w" ] || { say "!!! Soll-Hash nicht ermittelbar ($C config --hash db) – nichts geändert"; exit 1; }
  st=$(dbstate)
  while [ "$st" = starting ] && [ "$waited" -lt "$START_WAIT_S" ]; do
    [ "$waited" != 0 ] || say "DB startet gerade – warte bis $START_WAIT_S s"
    sleep "$SLEEP_S"
    waited=$((waited + SLEEP_S))
    st=$(dbstate)
  done
  have=$(cur_hash)
  running "$RECC" && rec=1
  running "$BKC" && bk=1
  running "$OIC" && oi=1
  running "$FDC" && fd=1
  say "vorher: DB $st, $(limits); laufen: Recorder=$rec Book=$bk oi=$oi funding=$fd"
  case "$st" in
    starting | unhealthy)
      say "!!! DB läuft, ist aber $st – nichts geändert (docker logs $DBC; Notweg im RUNBOOK)"
      docker logs --tail 30 "$DBC" >&2 || true
      exit 1
      ;;
    healthy)
      if [ "$have" = "$w" ]; then
        say "db-Konfiguration aktuell, DB healthy – keine Änderung, nur Nachprüfung"
      else
        if ! p=$(problems "$ign"); then
          printf '%s' "$p"
          say "Vorbedingungen nicht erfüllt – nichts geändert"
          exit 3
        fi
        show
        t0=$(q "$(sql_now)") || { say "!!! DB nicht abfragbar – nichts geändert"; exit 1; }
        frozen0=$(q "$(sql_frozen)") || { say "!!! DB nicht abfragbar – nichts geändert"; exit 1; }
        say "CHECKPOINT (verkürzt den Abschluss-Checkpoint beim Stoppen)"
        q "CHECKPOINT" >/dev/null || { say "!!! CHECKPOINT fehlgeschlagen – nichts geändert"; exit 1; }
        say "DB neu erstellen: $UP (Fast Shutdown ≤ 120 s, dann Start bis healthy)"
        s0=$(date +%s)
        if ! $C $UP </dev/null; then
          say "!!! DB nach dem Neuerstellen nicht healthy – Logs:"
          docker logs --tail 50 "$DBC" >&2 || true
          exit 1
        fi
        say "DB healthy nach $(($(date +%s) - s0)) s"
      fi
      ;;
    *)
      # gestoppt oder fehlt: keine Sitzungen mehr zu schützen, nur der Speicher muss reichen
      if [ "$have" = "$w" ]; then
        say "!!! DB $st, Konfiguration aktuell – Wiederanlauf: $UP"
      else
        say "!!! DB $st, Konfiguration weicht ab (z. B. abgebrochener Lauf) – Wiederanlauf mit der neuen Konfiguration: $UP"
        p=$(mem_problem)
        [ -z "$p" ] || {
          printf '%s\n' "$p"
          say "Vorbedingung nicht erfüllt – nichts geändert"
          exit 3
        }
      fi
      if ! $C $UP </dev/null; then
        say "!!! DB nicht healthy – Logs:"
        docker logs --tail 50 "$DBC" >&2 || true
        exit 1
      fi
      ;;
  esac
  verify "$t0" "$frozen0" "$rec" "$bk" "$oi" "$fd" || rc=$?
  exit "$rc"
}

cmd=${1:-}
[ $# -gt 0 ] && shift
IGN=0
for a in "$@"; do
  case "$a" in
    --ignore-window) IGN=1 ;;
    *)
      say "unbekanntes Argument: $a"
      exit 64
      ;;
  esac
done
case "$cmd" in
  show)
    show
    ;;
  check)
    show
    rc=0
    problems "$IGN" || rc=3
    w=$(want_hash)
    if [ -n "$w" ] && [ "$w" = "$(cur_hash)" ]; then
      echo "status|Konfiguration aktuell (apply würde nur nachprüfen)"
      [ "$rc" = 0 ] && rc=4
    elif [ "$rc" = 0 ]; then
      echo "status|apply jetzt erlaubt"
    else
      echo "status|apply jetzt NICHT erlaubt"
    fi
    exit "$rc"
    ;;
  apply)
    command -v flock >/dev/null || { say "flock fehlt (Paket util-linux) – nichts geändert"; exit 1; }
    umask 027
    mkdir -p "$STATE" "$RUNDIR"
    exec 9>>"$LOCKF"
    if ! flock -n 9; then
      exec 9>&-
      say "apply läuft bereits (pid $(run_pid)) – verfolge $LOG"
    else
      [ ! -f "$LOG" ] || mv -f "$LOG" "$LOG.prev"
      rm -f "$RCF" "$PIDF"
      : >"$LOG"
      # Abgekoppelt: eigene Sitzung (setsid), SIGHUP ignoriert, Ausgabe nur in die Datei – ein Abriss der SSH-Verbindung
      # (geschlossene Pipe, Strg-C am Mac) beendet nur das Verfolgen unten, nie compose. Die Sperre (fd 9) erbt der Lauf;
      # der Starter gibt seine Kopie danach ab, sie fällt erst mit dem Ende des Laufs.
      a=__run-apply
      if command -v setsid >/dev/null; then
        if [ "$IGN" = 1 ]; then DBCTL_LOCKED=1 setsid nohup bash "$0" $a --ignore-window >>"$LOG" 2>&1 </dev/null & else DBCTL_LOCKED=1 setsid nohup bash "$0" $a >>"$LOG" 2>&1 </dev/null & fi
      else
        if [ "$IGN" = 1 ]; then DBCTL_LOCKED=1 nohup bash "$0" $a --ignore-window >>"$LOG" 2>&1 </dev/null & else DBCTL_LOCKED=1 nohup bash "$0" $a >>"$LOG" 2>&1 </dev/null & fi
      fi
      echo $! >"$PIDF"
      exec 9>&-
      say "apply gestartet (pid $!), Log $LOG – bricht die Verbindung ab, läuft es am Server weiter (deploy/db.sh log)"
    fi
    rc=0
    follow || rc=$?
    exit "$rc"
    ;;
  __run-apply)
    run_apply "$IGN"
    ;;
  log)
    if alive; then
      echo "status|läuft (pid $(run_pid))"
    elif [ -f "$RCF" ]; then
      echo "status|beendet, Exit $(cat "$RCF")"
    else
      echo "status|kein Ergebnis"
    fi
    [ ! -f "$LOG" ] || cat "$LOG"
    ;;
  guard)
    # Erstinstallation: ohne Container legt `up` die DB an
    docker inspect "$DBC" >/dev/null 2>&1 || exit 0
    w=$(want_hash)
    h=$(cur_hash)
    [ -z "$w" ] || [ "$w" != "$h" ] || exit 0
    if [ "${OF_ALLOW_DB_RECREATE:-0}" = 1 ]; then
      say "!!! WARNUNG: OF_ALLOW_DB_RECREATE=1 – db-Konfiguration (soll ${w:-unbekannt}, ist ${h:-?}) wird NICHT geprüft; der folgende Befehl kann die DB ungeprüft neu erstellen"
      exit 0
    fi
    if [ -z "$w" ]; then
      say "Soll-Hash der db-Konfiguration nicht ermittelbar ($C config --hash db) – Abbruch. Notweg: OF_ALLOW_DB_RECREATE=1"
      exit 1
    fi
    say "db-Konfiguration in compose.prod.yml ($w) ≠ laufende DB ($h): dieser Befehl würde die DB ungeprüft neu erstellen – Abbruch. Zuerst deploy/db.sh check, dann deploy/db.sh apply (RUNBOOK „DB-Limits anheben\"). Notweg: OF_ALLOW_DB_RECREATE=1"
    exit 3
    ;;
  *)
    say "Unterbefehl fehlt oder unbekannt: show | check [--ignore-window] | apply [--ignore-window] | log | guard"
    exit 64
    ;;
esac
