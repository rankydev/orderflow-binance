#!/usr/bin/env bash
# Datenbank-Container (Dienst db) auf dem VPS – installiert unter /opt/orderflow-binance/bin/, vom Mac über
# deploy/db.sh aufgerufen. Einziger vorgesehener Weg, eine geänderte db-Konfiguration aus compose.prod.yml
# (Limits, `command`-Einstellungen, Image) auf die LAUFENDE Datenbank anzuwenden: install-server.sh erstellt
# eine vorhandene DB nicht mehr neu, release.sh bricht ab, solange die db-Konfiguration abweicht.
#
#   show                [liest]    Soll-/Ist-Hash der db-Konfiguration, Container-Limits, Speicher, Einstellungen
#   check [--ignore-window]
#                       [liest]    show + Vorbedingungen für apply (eine Zeile `problem|…` je Hindernis); Exit 0 =
#                                  apply wäre jetzt erlaubt, 3 = Hindernis, 4 = nichts zu tun (Konfiguration aktuell)
#   apply [--ignore-window]
#                       [schreibt] Vorbedingungen wie check, dann CHECKPOINT, `up -d --no-deps --wait db` (stoppt die
#                                  DB mit stop_grace_period per Fast Shutdown, erstellt sie neu, wartet auf „healthy"),
#                                  danach Nachprüfung: Hash = Soll, jede `-c`-Einstellung mit source „command line" und
#                                  (Speicherwerte) gleichem Wert, Wiederverbindung von API, Recorder und Book-Recorder
#                                  (Sitzung + frische Statuszeile, Recorder-Rückstand abgebaut), neue book_gap-Zeilen.
#                                  Exit 0 ok · 1 Fehler (DB nicht healthy, Einstellung nicht wirksam) · 2 DB ok, aber ein
#                                  Client nicht binnen OF_DBCTL_RECONNECT_S wieder verbunden · 3 Vorbedingung verletzt
#
# Vorbedingungen (check/apply): db-Container läuft und ist healthy; kein Refill-Lauf (orderflow-refill.service aktiv,
# refill-batch-Container), kein Importer-/ops-Container, keine Sperre 7042024 (Migration), 7042025 (Importer/
# Finalisierung), 7042029 (Refill/oi-Import), 7042030 (Funding-Import); keine fremde Client-Sitzung (nur API und die
# Recorder dürfen verbunden sein); genug freier Speicher für die Anhebung (MemAvailable ≥ Zuwachs des Limits + 1 GiB);
# Zeitfenster: nicht 05:30–09:30 UTC (Finalisierung, Refill-Ruhefenster) und – solange orderflow-refill.timer aktiv
# ist – nicht 15 min vor bis 5 min nach einem Timer-Zeitpunkt (10, 12, …, 22 Uhr UTC; RandomizedDelaySec 2 min).
# --ignore-window übergeht nur das Zeitfenster, nie die übrigen Prüfungen.
#
# Pfade/Namen für lokale Tests überschreibbar: OF_ROOT, OF_COMPOSE, OF_DB_CONTAINER, OF_DB_NAME, OF_COMPOSE_PROJECT,
# OF_API_CONTAINER, OF_REC_CONTAINER, OF_BOOK_CONTAINER, OF_BOOK_CTL, OF_API_URL, OF_DBCTL_NOW (Epoch-Sekunden),
# OF_DBCTL_MEMINFO, OF_DBCTL_RECONNECT_S, OF_DBCTL_SLEEP_S.
set -euo pipefail
R=${OF_ROOT:-/opt/orderflow-binance}
C=${OF_COMPOSE:-docker compose -p orderflow-binance -f $R/compose.prod.yml --env-file $R/.env}
DBC=${OF_DB_CONTAINER:-orderflow-db}
DBN=${OF_DB_NAME:-orderflow}
PRJ=${OF_COMPOSE_PROJECT:-orderflow-binance}
APIC=${OF_API_CONTAINER:-orderflow-api}
RECC=${OF_REC_CONTAINER:-orderflow-recorder}
BKC=${OF_BOOK_CONTAINER:-orderflow-book-recorder}
BOOK_CTL=${OF_BOOK_CTL:-$R/bin/book-ctl.sh}
API_URL=${OF_API_URL:-http://127.0.0.1:8780/api/v1/symbols}
MEMINFO=${OF_DBCTL_MEMINFO:-/proc/meminfo}
RECONNECT_S=${OF_DBCTL_RECONNECT_S:-300}
SLEEP_S=${OF_DBCTL_SLEEP_S:-5}
RESERVE_MB=1024
say() { printf '[db-ctl %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
psql_admin() { docker exec -i "$DBC" psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d "$DBN" "$@"; }
running() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
health() { docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' "$1" 2>/dev/null || echo missing; }
want_hash() { $C config --hash db </dev/null 2>/dev/null | awk '$1 == "db" { print $2 }'; }
cur_hash() { docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' "$DBC" 2>/dev/null || true; }
# Soll-Limit (Bytes) aus der Compose-Datei; `config` normalisiert mem_limit auf Bytes
want_mem() { $C config db </dev/null 2>/dev/null | sed -n 's/^    mem_limit: "\{0,1\}\([0-9][0-9]*\)"\{0,1\}$/\1/p' | head -1; }
limits() { docker inspect -f 'mem={{.HostConfig.Memory}}|memswap={{.HostConfig.MemorySwap}}|nanocpus={{.HostConfig.NanoCpus}}|shm={{.HostConfig.ShmSize}}|stop_timeout={{.Config.StopTimeout}}' "$DBC" 2>/dev/null || echo missing; }
# Alter (ms) der letzten erfolgreichen Katalog-Aktualisierung der API (Detail-Health im Container; -1 = unbekannt).
# Der Katalog fragt die DB je festgeschriebener Recorder-Minute und periodisch ab – ein Alter jünger als der
# Neustart heißt: die API hat wieder eine funktionierende Verbindung.
api_catalog_age() {
  docker exec "$APIC" node -e "fetch('http://127.0.0.1:8781/health').then(r=>r.json()).then(j=>console.log(j.catalog&&j.catalog.ageMs!=null?j.catalog.ageMs:-1),()=>console.log(-1))" </dev/null 2>/dev/null || echo -1
}
# -c-Einstellungen des laufenden Containers (eine je Zeile, name=wert), aus seinem Befehl
cmd_settings() {
  docker inspect -f '{{range .Config.Cmd}}{{println .}}{{end}}' "$DBC" 2>/dev/null | awk 'p { print; p = 0; next } $0 == "-c" { p = 1 }'
}
# Je -c-Einstellung: name|aktuell|source|gleich (Speicherwerte über pg_size_bytes, Werte ohne Einheit als Text,
# Zeitwerte und Aufzählungen „-": z. B. wal_compression=on zeigt pglz)
settings_sql() {
  local vals= n v l
  while IFS= read -r l; do
    [ -n "$l" ] || continue
    n=${l%%=*} v=${l#*=}
    [[ $n =~ ^[a-z_.]+$ && $v =~ ^[A-Za-z0-9._]+$ ]] || { say "unerwartete Einstellung im Befehl: $l"; return 1; }
    vals="$vals${vals:+,}('$n','$v')"
  done
  [ -n "$vals" ] || { say "keine -c-Einstellungen im Befehl des Containers"; return 1; }
  cat <<SQL
SELECT v.n || '|' || coalesce(current_setting(v.n, true), '?') || '|' || coalesce(s.source, '?') || '|' ||
       CASE WHEN s.name IS NULL THEN 'unbekannt'
            WHEN s.unit IN ('B', 'kB', '8kB', 'MB') THEN (pg_size_bytes(current_setting(v.n)) = pg_size_bytes(v.w))::text
            WHEN s.unit IS NULL AND s.vartype IN ('integer', 'real') THEN (s.setting::numeric = v.w::numeric)::text
            ELSE '-' END
  FROM (VALUES $vals) v(n, w) LEFT JOIN pg_settings s ON s.name = v.n
 ORDER BY v.n;
SQL
}

show() {
  local w c
  w=$(want_hash) c=$(cur_hash)
  printf 'hash|soll=%s|ist=%s|%s\n' "${w:-?}" "${c:-?}" "$([ -n "$w" ] && [ "$w" = "$c" ] && echo aktuell || echo abweichend)"
  printf 'container|%s|%s\n' "$(health "$DBC")" "$(limits)"
  printf 'limit_soll|mem=%s\n' "$(want_mem)"
  printf 'mem_available_mb|%s\n' "$(awk '/^MemAvailable:/ { print int($2 / 1024) }' "$MEMINFO" 2>/dev/null)"
  docker stats --no-stream --format 'usage|{{.Name}}|{{.MemUsage}}|cpu={{.CPUPerc}}' "$DBC" 2>/dev/null || true
  if running "$DBC"; then
    psql_admin -c "SELECT 'setting|' || name || '|' || current_setting(name) || '|' || source FROM pg_settings
                    WHERE name IN ('shared_buffers', 'effective_cache_size', 'work_mem', 'maintenance_work_mem',
                                   'max_connections', 'max_parallel_workers', 'random_page_cost',
                                   'timescaledb.max_background_workers') ORDER BY name" </dev/null || true
  fi
}

# Hindernisse für apply, eine Zeile `problem|…` je Befund auf stdout; Rückgabe 0 = keine
problems() {
  local ign=$1 out= now mod h t ids s held sess avail cur want need
  add() { out="${out}problem|$*"$'\n'; }
  $C config -q </dev/null 2>/dev/null || add "compose.prod.yml ungültig ($C config -q)"
  [ "$(health "$DBC")" = healthy ] || add "$DBC nicht healthy ($(health "$DBC"))"
  if [ "$ign" != 1 ]; then
    now=${OF_DBCTL_NOW:-$(date -u +%s)}
    mod=$(((now % 86400) / 60))
    if [ "$mod" -ge $((5 * 60 + 30)) ] && [ "$mod" -lt $((9 * 60 + 30)) ]; then
      add "Zeitfenster 05:30–09:30 UTC (Finalisierung, Refill-Ruhefenster) – später oder --ignore-window"
    fi
    if command -v systemctl >/dev/null && systemctl is-active --quiet orderflow-refill.timer 2>/dev/null; then
      for h in 10 12 14 16 18 20 22; do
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
  if [ "$(health "$DBC")" = healthy ]; then
    held=$(psql_admin -c "SELECT coalesce(string_agg(objid::text || ' pid=' || pid, ', ' ORDER BY objid), '')
                            FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objsubid = 1 AND granted
                             AND objid IN (7042024, 7042025, 7042029, 7042030)" </dev/null 2>/dev/null) || held='Abfrage fehlgeschlagen'
    [ -z "$held" ] || add "Sperre gehalten (7042024 Migration, 7042025 Importer/Finalisierung, 7042029 Refill/oi-Import, 7042030 Funding-Import): $held"
    sess=$(psql_admin -c "SELECT coalesce(string_agg(coalesce(nullif(application_name, ''), '(ohne Namen)') || ' pid=' || pid
                                                     || ' ' || coalesce(usename, '?') || ' ' || coalesce(state, '?'), ', ' ORDER BY pid), '')
                            FROM pg_stat_activity
                           WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
                             AND application_name NOT IN ('orderflow-api', 'orderflow-recorder', 'orderflow-book-recorder',
                                                          'orderflow-oi-recorder', 'orderflow-funding-recorder')" </dev/null 2>/dev/null) \
      || sess='Abfrage fehlgeschlagen'
    [ -z "$sess" ] || add "fremde DB-Sitzung (Finalisierung, Importer, Werkzeug, Tunnel?): $sess"
  fi
  # Speicher: der Zuwachs des Limits muss mit 1 GiB Reserve in MemAvailable passen (Senkung: nur die Reserve)
  avail=$(awk '/^MemAvailable:/ { print int($2 / 1024) }' "$MEMINFO" 2>/dev/null || true)
  cur=$(docker inspect -f '{{.HostConfig.Memory}}' "$DBC" 2>/dev/null || true)
  want=$(want_mem)
  if [[ $avail =~ ^[0-9]+$ && $cur =~ ^[0-9]+$ && $want =~ ^[0-9]+$ ]]; then
    need=$(((want - cur) / 1048576))
    [ "$need" -gt 0 ] || need=0
    need=$((need + RESERVE_MB))
    [ "$avail" -ge "$need" ] || add "zu wenig freier Speicher: MemAvailable $avail MB < $need MB (Zuwachs des Limits + $RESERVE_MB MB Reserve)"
  else
    add "Speicherprüfung nicht möglich (MemAvailable '$avail', Limit ist '$cur', soll '$want')"
  fi
  printf '%s' "$out"
  [ -z "$out" ]
}

cmd=${1:-}
[ $# -gt 0 ] && shift
IGN=0
for a in "$@"; do
  case "$a" in
    --ignore-window) IGN=1 ;;
    *) say "unbekanntes Argument: $a"; exit 64 ;;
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
      echo "status|nichts zu tun: db-Konfiguration aktuell"
      [ "$rc" = 0 ] && rc=4
    elif [ "$rc" = 0 ]; then
      echo "status|apply jetzt erlaubt"
    else
      echo "status|apply jetzt NICHT erlaubt"
    fi
    exit "$rc"
    ;;
  apply)
    w=$(want_hash)
    [ -n "$w" ] || { say "Soll-Hash nicht ermittelbar ($C config --hash db)"; exit 1; }
    if [ "$w" = "$(cur_hash)" ]; then
      say "db-Konfiguration bereits aktuell – nichts zu tun"
      show
      exit 0
    fi
    if ! p=$(problems "$IGN"); then
      printf '%s' "$p"
      say "Vorbedingungen nicht erfüllt – nichts geändert"
      exit 3
    fi
    # Wer läuft vorher? Nur diese müssen sich danach wieder verbinden
    rec=0 bk=0
    running "$RECC" && rec=1
    running "$BKC" && bk=1
    say "vorher: $(limits); Recorder läuft=$rec, Book-Recorder läuft=$bk"
    show >&2
    t0=$(psql_admin -c "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')" </dev/null)
    say "CHECKPOINT (verkürzt den Abschluss-Checkpoint beim Stoppen)"
    psql_admin -c "CHECKPOINT" </dev/null >/dev/null
    say "DB neu erstellen: up -d --no-deps --wait db (Stopp ≤ stop_grace_period, dann Start bis healthy)"
    s0=$(date +%s)
    if ! $C up -d --no-deps --wait --wait-timeout 300 db </dev/null; then
      say "!!! DB nach dem Neuerstellen nicht healthy – Logs:"
      docker logs --tail 50 "$DBC" >&2 || true
      exit 1
    fi
    say "DB healthy nach $(($(date +%s) - s0)) s; jetzt: $(limits)"
    t1=$(psql_admin -c "SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')" </dev/null)
    t1e=$(psql_admin -c "SELECT extract(epoch FROM now())::bigint" </dev/null)
    bad=
    [ "$(cur_hash)" = "$w" ] || bad="$bad; Konfigurations-Hash ≠ Soll"
    sql=$(cmd_settings | settings_sql) || { say "Einstellungen des Containers nicht lesbar"; exit 1; }
    res=$(printf '%s\n' "$sql" | psql_admin) || { say "Prüfabfrage der Einstellungen fehlgeschlagen"; exit 1; }
    printf '%s\n' "$res" | sed 's/^/setting|/'
    while IFS='|' read -r n v src eq; do
      [ -n "$n" ] || continue
      [ "$src" = 'command line' ] || bad="$bad; $n=$v nicht aus der Befehlszeile (source $src)"
      [ "$eq" != false ] || bad="$bad; $n=$v ≠ Befehl"
      [ "$eq" != unbekannt ] || bad="$bad; $n unbekannt"
    done <<<"$res"
    for n in shared_buffers effective_cache_size; do
      printf 'show|%s|%s\n' "$n" "$(psql_admin -c "SHOW $n" </dev/null)"
    done
    [ -z "$bad" ] || { say "!!! nicht wie erwartet:${bad#;}"; exit 1; }
    # Wiederverbindung: API (Rauchtest 200, healthy, Katalog nach dem Neustart aktualisiert); Recorder und Book-Recorder,
    # sofern sie vorher liefen (Sitzung, Statuszeile nach dem Neustart – alle 10 s geschrieben, betrachtet werden nur
    # Zeilen, die schon vor dem Stopp aktuell waren –, Container healthy); Recorder zusätzlich
    # Rückstand der Minuten abgebaut (unwritten ≤ 1 je Symbol = die während des Ausfalls gepufferten Minuten sind drin)
    say "warte auf Wiederverbindung (≤ $RECONNECT_S s)"
    ok_api=0 ok_rec=$((1 - rec)) ok_bk=$((1 - bk)) waited=0
    while :; do
      if [ "$ok_api" = 0 ] && [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$API_URL" 2>/dev/null)" = 200 ] \
        && [ "$(health "$APIC")" = healthy ]; then
        age=$(api_catalog_age)
        if [[ $age =~ ^[0-9]+$ ]] && [ "$age" -lt $((($(date +%s) - t1e) * 1000)) ]; then
          ok_api=1
          say "API wieder verbunden (Katalog nach dem Neustart aktualisiert)"
        fi
      fi
      if [ "$ok_rec" = 0 ] && [ "$(health "$RECC")" = healthy ] \
        && [ "$(psql_admin -c "SELECT (SELECT count(*) > 0 FROM pg_stat_activity WHERE application_name = 'orderflow-recorder')
                                  AND coalesce((SELECT min(updated_at) > '$t1'::timestamptz AND max(unwritten_minutes) <= 1
                                                  FROM ingest_status WHERE component = 'recorder'
                                                   AND updated_at > '$t0'::timestamptz - interval '10 minutes'), false)" </dev/null 2>/dev/null)" = t ]; then
        ok_rec=1
        say "Recorder wieder verbunden, Minuten-Rückstand abgebaut"
      fi
      if [ "$ok_bk" = 0 ] && [ "$(health "$BKC")" = healthy ] \
        && [ "$(psql_admin -c "SELECT (SELECT count(*) > 0 FROM pg_stat_activity WHERE application_name = 'orderflow-book-recorder')
                                  AND coalesce((SELECT min(updated_at) > '$t1'::timestamptz FROM book_status
                                                 WHERE updated_at > '$t0'::timestamptz - interval '10 minutes'), false)" </dev/null 2>/dev/null)" = t ]; then
        ok_bk=1
        say "Book-Recorder wieder verbunden"
      fi
      [ "$ok_api$ok_rec$ok_bk" = 111 ] && break
      [ "$waited" -lt "$RECONNECT_S" ] || break
      sleep "$SLEEP_S"
      waited=$((waited + SLEEP_S))
    done
    # Bericht: Recorder-Stand, neue Lücken im Orderbuch seit kurz vor dem Stopp, Book-Health
    psql_admin -c "SELECT 'ingest|' || s.name || '|updated=' || i.updated_at || '|last_committed=' || coalesce(i.last_committed_minute::text, '-')
                          || '|unwritten=' || i.unwritten_minutes || '|open_gaps=' || i.open_gaps
                     FROM ingest_status i JOIN symbol s USING (sym_id) WHERE i.component = 'recorder' ORDER BY s.name" </dev/null 2>/dev/null || true
    gaps=$(psql_admin -c "SELECT 'book_gap|' || s.name || '|' || g.stream || '|' || g.from_ts || '|' || coalesce(g.to_ts::text, 'offen')
                                 || '|' || g.reason
                            FROM book_gap g JOIN symbol s USING (sym_id)
                           WHERE g.from_ts >= '$t0'::timestamptz - interval '2 minutes' ORDER BY g.from_ts, s.name, g.stream" </dev/null 2>/dev/null) \
      || gaps='book_gap|Abfrage fehlgeschlagen'
    printf '%s\n' "${gaps:-book_gap|keine neue Lücke seit $t0 − 2 min}"
    if [ "$bk" = 1 ] && [ -x "$BOOK_CTL" ]; then "$BOOK_CTL" health || true; fi
    if [ "$ok_api$ok_rec$ok_bk" != 111 ]; then
      say "!!! DB mit neuen Werten aktiv, aber nicht alle Clients binnen $RECONNECT_S s wieder da (API=$ok_api Recorder=$ok_rec Book=$ok_bk; 1 = ok) – deploy/recorder.sh health, deploy/book.sh health, docker logs"
      exit 2
    fi
    say "fertig: DB mit neuen Werten aktiv, Stopp ab $t0, wieder bereit $t1; API, Recorder und Book-Recorder verbunden"
    ;;
  *)
    say "Unterbefehl fehlt oder unbekannt: show | check [--ignore-window] | apply [--ignore-window]"
    exit 64
    ;;
esac
