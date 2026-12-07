#!/usr/bin/env bash
# Rollt ein mit build-release.sh gebautes Release auf dem VPS aus bzw. zurück.
#
#   deploy/release.sh [root@host] <release-id>               ausrollen (nichts ausstehend)
#   deploy/release.sh [root@host] <release-id> --migrate 0013,0014,0015,0016
#        ausrollen und genau diese ausstehenden Migrationen anwenden (andere Menge → Abbruch)
#   deploy/release.sh [root@host] <release-id> --allow-pending-migrations 0013,0014
#        ausrollen, obwohl genau diese Migrationen ausstehen; es wird NICHTS migriert (für ein
#        Release, dessen API das alte Schema verträgt; nicht zusammen mit --migrate)
#   deploy/release.sh [root@host] --rollback                  auf das vorige Release zurück
#
# Überträgt NUR das Release-Verzeichnis (Image, Web, RELEASE). compose.prod.yml, sql/ und bin/ auf
# dem Server aktualisiert ausschließlich deploy/install-server.sh; release.sh benutzt die dortige
# Fassung und bricht vorher ab, wenn compose.prod.yml vom Arbeitsbaum abweicht (Vorprüfung unten;
# OF_ALLOW_COMPOSE_DIFF=1 übergeht das bewusst). Container: `up -d api` erstellt die API neu, wenn
# sich Image (OF_RELEASE) oder ihre Compose-Konfiguration geändert haben, sonst bleibt sie laufen;
# ein LAUFENDER Recorder wird genauso auf das Release umgestellt (`up -d recorder`), ein angehaltener
# bleibt stehen (dann deploy/recorder.sh start). Die Vorprüfung warnt (mit Bestätigung, OF_YES=1),
# wenn das den Recorder während einer fälligen Finalisierung neu erstellen würde. Ebenso der
# Orderbuch-Recorder (Dienst book-recorder, Profil „book"): läuft er, wird er nach dem Recorder auf das
# Release umgestellt (Neustart ≈ 10–20 s, als Lücke in book_gap vermerkt) bzw. angehalten, wenn das
# Ziel-Image ihn nicht enthält; ein angehaltener bleibt stehen (dann deploy/book.sh start). Wird er
# danach nicht binnen 3 min healthy, läuft das Release trotzdem zu Ende (Rauchtest, Aufräumen) und
# endet mit Exit 2 („Release aktiv, Book-Recorder ungesund"); Exit 1 bleibt für echte Fehler.
# Ebenso der oi-recorder (Dienst oi-recorder, Profil „oi", Etappe B2a): läuft er, wird er zuletzt auf das
# Release umgestellt (Neustart ≈ Sekunden; verpasste 5-Minuten-Punkte holt er per REST nach) bzw.
# angehalten, wenn das Ziel-Image ihn nicht enthält; ein angehaltener bleibt stehen (deploy/book.sh
# oi-start); nicht binnen 3 min healthy → Exit 2 wie beim Book-Recorder.
#
# Ablauf: Upload nach /opt/orderflow-binance/releases/<id>/ → sha256sum -c → docker load →
# Migrationsstand prüfen (ausstehende Migrationen nur mit --migrate) → Passwort der API-Rolle aus
# api.env setzen → .env (OF_RELEASE) umstellen → API neu starten und auf „healthy" warten
# (sonst automatisch zurück auf das vorige Release) → Symlink current atomar umstellen (Web) →
# Rauchtest → alte Releases aufräumen (die letzten 3 bleiben).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
ID=
MIGRATE=
ROLLBACK=0
ALLOW=
while [ $# -gt 0 ]; do
  case "$1" in
    --migrate)
      [ $# -ge 2 ] || die "--migrate braucht die erwartete Liste, z. B. 0013,0014,0015,0016"
      MIGRATE="$2"
      shift
      grep -qE '^[0-9]{4}(,[0-9]{4})*$' <<<"$MIGRATE" || die "Liste ungültig: $MIGRATE (Form 0013,0014)"
      ;;
    --rollback) ROLLBACK=1 ;;
    --allow-pending-migrations)
      [ $# -ge 2 ] || die "--allow-pending-migrations braucht eine Liste, z. B. 0013,0014"
      ALLOW="$2"
      shift
      grep -qE '^[0-9]{4}(,[0-9]{4})*$' <<<"$ALLOW" || die "Liste ungültig: $ALLOW (Form 0013,0014)"
      ;;
    -*) die "unbekanntes Argument: $1" ;;
    *) ID="$1" ;;
  esac
  shift
done
[ -z "$ALLOW" ] || [ -z "$MIGRATE" ] || die "--allow-pending-migrations und --migrate schließen sich aus"
[ -z "$MIGRATE" ] || [ "$ROLLBACK" = 0 ] || die "--migrate und --rollback schließen sich aus"
[ -z "$ALLOW" ] || [ "$ROLLBACK" = 0 ] || die "--allow-pending-migrations und --rollback schließen sich aus"

if [ "$ROLLBACK" = 0 ]; then
  [ -n "$ID" ] || die "Release-ID fehlt (Ausgabe von deploy/build-release.sh)"
  SRC="${OF_RELEASE_DIR:-$HOME/.cache/orderflow-binance}/releases/$ID"
  [ -f "$SRC/SHA256SUMS" ] || die "kein Release unter $SRC"
  (cd "$SRC" && shasum -a 256 -c --quiet SHA256SUMS) || die "lokale Prüfsummen falsch"
fi

# Vorprüfung vor jedem schreibenden Schritt (auf dem Server nur lesend):
#  1. compose.prod.yml, sql/*.sql und bin/* überträgt NUR install-server.sh; release.sh benutzt die
#     Fassung auf dem Server. Weicht compose.prod.yml von deploy/compose.prod.yml dieses
#     Arbeitsbaums ab → Abbruch („erst install-server.sh"); OF_ALLOW_COMPOSE_DIFF=1 übergeht das
#     bewusst (z. B. OF_LIVE=0 von Hand auf dem Server). Beim Rollback und für sql/bin nur Warnung.
#  2. Läuft der Recorder und wird das Release ihn neu erstellen (anderes Image oder geänderte
#     Compose-Konfiguration des Dienstes), während eine Finalisierung fällig ist oder es bis zum
#     Umstellen wird (je aufgezeichnetem Symbol ein Tag nach dem letzten finalen nicht final, auch
#     ohne data_day-Zeile, und 05:30 UTC des Folgetags vorbei – 30 min Marge vor 06:00) bzw. das nicht
#     prüfbar ist → Warnung + Bestätigung (OF_YES=1 überspringt sie). Ein Neustart mitten in der
#     Finalisierung bricht diese ab.
#  3. Weicht die db-Konfiguration der Server-compose.prod.yml von der laufenden DB ab (Hash) oder ist der Soll-Hash
#     nicht ermittelbar, bricht es ab (Notweg OF_ALLOW_DB_RECREATE=1: laute Warnung + Bestätigung) – auch
#     beim Rollback: `up -d api` würde die DB sonst ungeprüft mit neu erstellen. Anwenden: deploy/db.sh apply.
PRE_FILES=compose.prod.yml
for f in "$DEPLOY_DIR"/sql/*.sql; do PRE_FILES="$PRE_FILES sql/${f##*/}"; done
for f in restore-db.sh orderflow-monitor hot-chunks.sh recorder-ctl.sh book-ctl.sh lab-ctl.sh orderflow-refill db-ctl.sh; do PRE_FILES="$PRE_FILES bin/$f"; done
# shellcheck disable=SC2086
PRE=$(remote "$ID" "$ROLLBACK" $PRE_FILES <<'EOF'
set -uo pipefail
ID=$1 ROLLBACK=$2
shift 2
R=/opt/orderflow-binance
for f in "$@"; do
  if [ -f "$R/$f" ]; then printf 'sha|%s|%s\n' "$f" "$(sha256sum < "$R/$f" | cut -d' ' -f1)"; else printf 'sha|%s|missing\n' "$f"; fi
done
[ -f "$R/compose.prod.yml" ] && [ -f "$R/.env" ] || exit 0
C="docker compose -p orderflow-binance -f $R/compose.prod.yml --env-file $R/.env"
if [ "$ROLLBACK" = 1 ]; then # Ziel wie im Rollback unten bestimmen
  PREV=$(sed -n 's/^OF_RELEASE=//p' "$R/.env")
  ID=$(ls -1 "$R/releases" 2>/dev/null | grep -E '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]+$' | sort | awk -v cur="$PREV" '$0 < cur' | tail -1)
  printf 'target|id|%s\n' "${ID:-none}"
fi
# db-Konfiguration: weicht die Server-compose.prod.yml von der laufenden DB ab, würde jedes `up`/`run` ohne --no-deps
# (API, Recorder, ops) die DB ungeprüft mit neu erstellen
printf 'db|want|%s\n' "$($C config --hash db 2>/dev/null </dev/null | awk '$1 == "db" {print $2}')"
printf 'db|have|%s\n' "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' orderflow-db 2>/dev/null)"
printf 'db|exists|%s\n' "$(docker inspect orderflow-db >/dev/null 2>&1 && echo yes || echo no)"
bk=$(docker inspect -f '{{.State.Running}}' orderflow-book-recorder 2>/dev/null || echo false)
printf 'bk|running|%s\n' "$bk"
oi=$(docker inspect -f '{{.State.Running}}' orderflow-oi-recorder 2>/dev/null || echo false)
printf 'oi|running|%s\n' "$oi"
if [ "$oi" = true ] && [ -n "$ID" ] && docker image inspect "orderflow-api:$ID" >/dev/null 2>&1; then
  if docker run --rm --network none --entrypoint test "orderflow-api:$ID" -f apps/book-recorder/src/oi/main.ts </dev/null; then
    printf 'target|oi|yes\n'
  else
    printf 'target|oi|no\n'
  fi
fi
if [ "$bk" = true ] && [ -n "$ID" ] && docker image inspect "orderflow-api:$ID" >/dev/null 2>&1; then
  if docker run --rm --network none --entrypoint test "orderflow-api:$ID" -f apps/book-recorder/src/main.ts </dev/null; then
    printf 'target|book|yes\n'
  else
    printf 'target|book|no\n'
  fi
fi
running=$(docker inspect -f '{{.State.Running}}' orderflow-recorder 2>/dev/null || echo false)
printf 'rec|running|%s\n' "$running"
[ "$running" = true ] && [ -n "$ID" ] || exit 0
printf 'rec|image|%s\n' "$(docker inspect -f '{{.Config.Image}}' orderflow-recorder)"
printf 'rec|imageid|%s\n' "$(docker inspect -f '{{.Image}}' orderflow-recorder)"
printf 'rec|hash|%s\n' "$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' orderflow-recorder)"
if tid=$(docker image inspect -f '{{.Id}}' "orderflow-api:$ID" 2>/dev/null); then
  printf 'target|imageid|%s\n' "$tid"
  if docker run --rm --network none --entrypoint test "orderflow-api:$ID" -f apps/recorder/src/main.ts </dev/null; then
    printf 'target|recorder|yes\n'
  else
    printf 'target|recorder|no\n'
  fi
fi
printf 'target|hash|%s\n' "$(OF_RELEASE=$ID $C --profile recorder config --hash recorder 2>/dev/null </dev/null | awk '$1 == "recorder" {print $2}')"
# Finalisierung fällig? Wie finaliseDue im Recorder: je aufgezeichnetem Symbol (Umgebung des laufenden
# Containers; nicht lesbar → alle Symbole) jeder Tag nach dem letzten finalen bis gestern (ohne finalen
# Tag: gestern), auch ohne data_day-Zeile (Recorder war aus), höchstens 14 Tage zurück. Fällig ab
# 06:00 UTC des Folgetags – mit 30 min Marge (05:30), weil zwischen Prüfung und Umstellen Upload und
# docker load liegen. OF_RECORDER_FINALISE=0 im Container → keine Finalisierung im Prozess.
env=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' orderflow-recorder 2>/dev/null) || env=
syms=$(printf '%s\n' "$env" | sed -n 's/^OF_RECORDER_SYMBOLS=//p' | head -1)
[ -n "$env" ] && [ -z "$syms" ] && syms=BTCUSDT,ETHUSDT # Standard des Recorders (main.ts)
grep -qE '^[A-Z0-9]+(,[A-Z0-9]+)*$' <<<"$syms" || syms= # unlesbar → alle Symbole
if [ -n "$env" ] && [ "$(printf '%s\n' "$env" | sed -n 's/^OF_RECORDER_FINALISE=//p' | head -1)" = 0 ]; then
  fin='0|'
else
  fin=$(docker exec orderflow-db psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d orderflow -c "
  WITH t AS (SELECT (now() AT TIME ZONE 'UTC')::date AS today),
  f AS (SELECT s.sym_id, s.name,
               (SELECT max(day) FROM data_day d
                 WHERE d.sym_id = s.sym_id AND d.state IN ('final_ok', 'final_bad')) AS last_final
          FROM symbol s
         WHERE '$syms' = '' OR s.name = ANY (string_to_array('$syms', ','))),
  due AS (SELECT f.name, g::date AS day, coalesce(d.state, 'ohne Zeile') AS st
            FROM f CROSS JOIN t
            CROSS JOIN LATERAL generate_series(greatest(coalesce(f.last_final + 1, t.today - 1), t.today - 14),
                                               t.today - 1, interval '1 day') g
            LEFT JOIN data_day d ON d.sym_id = f.sym_id AND d.day = g::date
           WHERE coalesce(d.state, '') NOT IN ('final_ok', 'final_bad')
             AND g::date + 1 + interval '5 hours 30 minutes' <= now() AT TIME ZONE 'UTC')
  SELECT count(*) || '|' || coalesce(string_agg(name || ' ' || day || ' (' || st || ')', ', ' ORDER BY day, name), '')
    FROM due" </dev/null 2>/dev/null) || fin=unknown
fi
printf 'fin|%s\n' "${fin:-unknown}"
EOF
) || die "Vorprüfung auf dem Server fehlgeschlagen"
pre() { printf '%s\n' "$PRE" | awk -v k="$1|" 'index($0, k) == 1 { print substr($0, length(k) + 1); exit }'; }
short() { printf '%.12s' "$1"; }

loc=$(shasum -a 256 < "$DEPLOY_DIR/compose.prod.yml" | cut -d' ' -f1)
srv=$(pre 'sha|compose.prod.yml')
if [ "$srv" != "$loc" ]; then
  if [ -z "$srv" ] || [ "$srv" = missing ]; then
    msg="auf dem Server fehlt $SRV_ROOT/compose.prod.yml – erst deploy/install-server.sh"
  else
    msg="$SRV_ROOT/compose.prod.yml auf dem Server ($(short "$srv")…) weicht von deploy/compose.prod.yml im Arbeitsbaum ($(short "$loc")…) ab. release.sh überträgt sie NICHT – erst deploy/install-server.sh (überträgt compose.prod.yml, sql/, bin/), dann dieses Release"
  fi
  if [ "$ROLLBACK" = 1 ]; then
    warn "$msg (Rollback: fortgesetzt, es gilt die Fassung auf dem Server)"
  elif [ "${OF_ALLOW_COMPOSE_DIFF:-0}" = 1 ]; then
    warn "$msg (OF_ALLOW_COMPOSE_DIFF=1: fortgesetzt, es gilt die Fassung auf dem Server)"
  else
    die "$msg. Bewusst mit der Server-Fassung: OF_ALLOW_COMPOSE_DIFF=1"
  fi
fi
dbw=$(pre 'db|want') dbh=$(pre 'db|have')
if [ "$(pre 'db|exists')" = yes ] && { [ -z "$dbw" ] || [ "$dbw" != "$dbh" ]; }; then
  if [ -z "$dbw" ]; then
    msg="Soll-Hash der db-Konfiguration auf dem Server nicht ermittelbar (docker compose … config --hash db)"
  else
    msg="db-Konfiguration auf dem Server (compose.prod.yml, $(short "$dbw")…) ≠ laufende DB ($(short "$dbh")…): das Release würde die DB ungeprüft neu erstellen. Zuerst deploy/db.sh check, dann deploy/db.sh apply (RUNBOOK „DB-Limits anheben\"), dann dieses Release"
  fi
  if [ "${OF_ALLOW_DB_RECREATE:-0}" = 1 ]; then
    warn "$msg"
    warn "!!! OF_ALLOW_DB_RECREATE=1: fortgesetzt – das Release kann die DB OHNE Vorbedingungen, CHECKPOINT und Nachprüfung neu erstellen (Notweg, RUNBOOK „DB-Limits anheben\")"
    confirm "Trotzdem ausrollen?"
  else
    die "$msg. Notweg: OF_ALLOW_DB_RECREATE=1 (RUNBOOK „DB-Limits anheben\")"
  fi
fi
other=
for f in $PRE_FILES; do
  [ "$f" = compose.prod.yml ] && continue
  [ "$(pre "sha|$f")" = "$(shasum -a 256 < "$DEPLOY_DIR/$f" | cut -d' ' -f1)" ] || other="$other $f"
done
[ -z "$other" ] || warn "auf dem Server anders als im Arbeitsbaum:$other – release.sh überträgt sie nicht (deploy/install-server.sh) und benutzt selbst $SRV_ROOT/sql/harden-db.sql"
# Die Härtungsprüfung läuft mit der Server-Fassung von harden-db.sql. Weicht sie ab (z. B. fehlt die Zeile apirefill|
# ab 0023), bräche harden_check erst NACH der Migration ab – deshalb hier vorher hart (Review R3, H1). Kein Rollback:
# das Rollback-Image prüft die Härtung nicht.
if [ "$ROLLBACK" = 0 ]; then
  case " $other " in
    *" sql/harden-db.sql "*) die "sql/harden-db.sql auf dem Server veraltet – zuerst deploy/install-server.sh, dann dieses Release erneut" ;;
  esac
fi
GIT=
if [ "$ROLLBACK" = 0 ]; then
  GIT=$(kv "$SRC/RELEASE" git)
  if [ -n "$GIT" ] && git -C "$REPO_DIR" cat-file -e "$GIT:deploy/compose.prod.yml" 2>/dev/null; then
    [ "$(git -C "$REPO_DIR" show "$GIT:deploy/compose.prod.yml" | shasum -a 256 | cut -d' ' -f1)" = "$loc" ] \
      || warn "deploy/compose.prod.yml im Arbeitsbaum ≠ Stand des Release-Commits $(short "$GIT") (install-server.sh überträgt den Arbeitsbaum)"
  fi
fi

if [ "$(pre 'rec|running')" = true ]; then
  TID=$ID
  [ "$ROLLBACK" = 0 ] || TID=$(pre 'target|id')
  has=$(pre 'target|recorder') # nur bekannt, wenn das Ziel-Image schon geladen ist
  if [ -z "$has" ] && [ -n "$GIT" ] && git -C "$REPO_DIR" cat-file -e "$GIT^{commit}" 2>/dev/null; then
    if git -C "$REPO_DIR" cat-file -e "$GIT:apps/recorder/src/main.ts" 2>/dev/null; then has=yes; else has=no; fi
  fi
  if [ "$has" = no ]; then
    action="ANHALTEN (Ziel-Image ohne Recorder)"
  elif [ "$(pre 'rec|image')" = "orderflow-api:$TID" ] && [ "$(pre 'target|imageid')" = "$(pre 'rec|imageid')" ] \
    && [ -n "$(pre 'target|hash')" ] && [ "$(pre 'target|hash')" = "$(pre 'rec|hash')" ]; then
    action=
  else
    if [ "$(pre 'rec|image')" = "orderflow-api:$TID" ]; then why="gleiches Image-Tag, aber anderes Image bzw. geänderte Compose-Konfiguration"; else why="$(pre 'rec|image') → orderflow-api:$TID"; fi
    action="NEU ERSTELLEN ($why; Spool-Wiedergabe + REST, Warten auf „healthy\" ≤ 10 min)"
  fi
  fin=$(pre fin)
  if [ -z "$action" ]; then
    log "Recorder läuft; Image und Compose-Konfiguration unverändert – das Release lässt ihn laufen"
  elif [ "${fin%%|*}" = 0 ]; then
    log "Recorder läuft; das Release wird ihn $action – keine Finalisierung fällig"
  else
    if [ "${fin%%|*}" = unknown ] || [ -z "$fin" ]; then
      warn "Das Release wird den laufenden Recorder $action. Ob gerade eine Finalisierung fällig ist, ließ sich nicht prüfen (DB-Abfrage fehlgeschlagen)."
    else
      warn "Das Release wird den laufenden Recorder $action – und die Finalisierung ist fällig bzw. läuft (nicht final: ${fin#*|}). Ein Neustart bricht sie ab (sie beginnt beim nächsten Durchgang von vorn). Besser erst nach dem Abschluss ausrollen oder den Recorder vorher bewusst anhalten (deploy/recorder.sh stop; das Release lässt einen angehaltenen Recorder stehen, danach deploy/recorder.sh start)."
    fi
    confirm "Trotzdem ausrollen?"
  fi
fi

if [ "$(pre 'bk|running')" = true ]; then
  bhas=$(pre 'target|book')
  if [ -z "$bhas" ] && [ -n "$GIT" ] && git -C "$REPO_DIR" cat-file -e "$GIT^{commit}" 2>/dev/null; then
    if git -C "$REPO_DIR" cat-file -e "$GIT:apps/book-recorder/src/main.ts" 2>/dev/null; then bhas=yes; else bhas=no; fi
  fi
  if [ "$bhas" = no ]; then
    warn "Book-Recorder läuft; das Ziel-Image enthält ihn nicht – das Release wird ihn ANHALTEN (Haltemarke book.stopped; Orderbuch-Lücke bis zum nächsten Release mit Book-Recorder)"
  else
    log "Book-Recorder läuft; das Release stellt ihn nach dem Recorder um (Neustart ≈ 10–20 s, als Lücke in book_gap vermerkt)"
  fi
fi

if [ "$(pre 'oi|running')" = true ]; then
  ohas=$(pre 'target|oi')
  if [ -z "$ohas" ] && [ -n "$GIT" ] && git -C "$REPO_DIR" cat-file -e "$GIT^{commit}" 2>/dev/null; then
    if git -C "$REPO_DIR" cat-file -e "$GIT:apps/book-recorder/src/oi/main.ts" 2>/dev/null; then ohas=yes; else ohas=no; fi
  fi
  if [ "$ohas" = no ]; then
    warn "oi-recorder läuft; das Ziel-Image enthält ihn nicht – das Release wird ihn ANHALTEN (Haltemarke oi.stopped; fehlende Punkte holt er nach dem Wiederstart ≤ 30 Tage per REST nach)"
  else
    log "oi-recorder läuft; das Release stellt ihn zuletzt um (Neustart ≈ Sekunden, verpasste Punkte per REST nachgeholt)"
  fi
fi

if [ "$ROLLBACK" = 0 ]; then
  log "Upload $ID"
  remote "$SRV_ROOT/releases/$ID" <<'EOF'
set -euo pipefail
mkdir -p "$1"
EOF
  rsync -a --partial -e "ssh ${SSH_OPTS[*]}" "$SRC/" "$DEPLOY_HOST:$SRV_ROOT/releases/$ID/"
fi

rc=0
remote "$ID" "$MIGRATE" "$ROLLBACK" "$ALLOW" <<'EOF' || rc=$?
set -euo pipefail
ID=$1 MIGRATE=$2 ROLLBACK=$3 ALLOW=$4
R=/opt/orderflow-binance
C="docker compose -p orderflow-binance -f $R/compose.prod.yml --env-file $R/.env"
say() { printf '[release %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
PREV=$(sed -n 's/^OF_RELEASE=//p' "$R/.env")
dbq() { docker exec orderflow-db psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d orderflow -c "$1" </dev/null; }
# Produktionsmarker (install-server.sh / post-restore.sql); ohne ihn kein Release
marker_ok() { [ "$(dbq "SELECT coalesce(shobj_description(oid, 'pg_database') LIKE '%orderflow:production%', false) FROM pg_database WHERE datname = 'orderflow'")" = t ]; }
# Härtung ausführen und prüfen. Je Anwendungsrolle gilt: ist ihre Migration angewendet (of_recorder
# 0013, of_book 0018, of_oi 0020, of_refill 0022) ODER existiert die Rolle, muss sie genau CONNECT auf orderflow haben
# (sonst darf sie fehlen – vor den Migrationen eines Releases). Jede verletzte Bedingung wird einzeln
# mit den gelesenen Werten gemeldet, damit ein Abbruch ohne Nachfragen erklärbar ist.
harden_check() { # $1 = Bezeichnung (vor/nach den Migrationen)
  # Keine Pipes in `grep -q` (unter pipefail könnte der Schreiber SIGPIPE bekommen, wenn grep beim ersten
  # Treffer endet): grep liest aus Here-Strings bzw. Zwischenvariablen.
  local h bad role ver applied exists line other
  say "Härtung ($1): sql/harden-db.sql"
  h=$(docker exec -i orderflow-db psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d orderflow < "$R/sql/harden-db.sql") \
    || { say "Härtung ($1): harden-db.sql fehlgeschlagen – Abbruch, API bleibt auf dem bisherigen Release"; exit 1; }
  printf '%s\n' "$h" >&2
  bad=
  grep -qx 'prodmarker|true' <<<"$h" || bad="$bad; Produktionsmarker fehlt"
  grep -qx 'dbpriv|orderflow|of_api_connect=true|of_api_temp=false|of_api_create=false' <<<"$h" \
    || bad="$bad; of_api ohne genau CONNECT auf orderflow"
  # dbpriv-Zeilen anderer Datenbanken (grep -v ohne Treffer = Status 1, daher || true)
  other=$(grep -E '^dbpriv[|]' <<<"$h" | grep -v '^dbpriv|orderflow|' || true)
  ! grep -q 'connect=true' <<<"$other" || bad="$bad; Anwendungsrolle darf sich mit einer anderen Datenbank verbinden"
  ! grep -q '_temp=true' <<<"$h" || bad="$bad; TEMPORARY für eine Anwendungsrolle"
  ! grep -q '_create=true' <<<"$h" || bad="$bad; CREATE für eine Anwendungsrolle"
  grep -q '^public_connect|false|public_temp|false|' <<<"$h" || bad="$bad; PUBLIC darf verbinden"
  for role in of_recorder:0013 of_book:0018 of_oi:0020 of_refill:0022; do
    ver=${role#*:} role=${role%%:*}
    applied=$(dbq "SELECT count(*) FROM schema_migrations WHERE version = '$ver'") \
      || { say "Härtung ($1): Abfrage schema_migrations ($ver) fehlgeschlagen – Abbruch"; exit 1; }
    exists=$(dbq "SELECT count(*) FROM pg_roles WHERE rolname = '$role'") \
      || { say "Härtung ($1): Abfrage pg_roles ($role) fehlgeschlagen – Abbruch"; exit 1; }
    [[ $applied =~ ^[0-9]+$ && $exists =~ ^[0-9]+$ ]] \
      || { say "Härtung ($1): unerwartete Antwort für $role/$ver: '$applied' / '$exists' – Abbruch"; exit 1; }
    line="dbpriv|orderflow|${role}_connect=true|${role}_temp=false|${role}_create=false"
    if [ "$applied" = 0 ] && [ "$exists" = 0 ]; then continue; fi
    if [ "$applied" != 0 ] && [ "$exists" = 0 ]; then
      bad="$bad; Migration $ver angewendet, aber Rolle $role fehlt"
    elif ! grep -qx "$line" <<<"$h"; then
      bad="$bad; $role (Migration $ver: $applied, Rolle: $exists) ohne genau CONNECT auf orderflow"
    fi
  done
  # Leserechte der API auf die Refill-Tabellen (ab 0023, Ebene „Refill" R3): genau Episoden, Stunden, Lücken,
  # Status; die Stichprobe refill_probe nicht
  applied=$(dbq "SELECT count(*) FROM schema_migrations WHERE version = '0023'") \
    || { say "Härtung ($1): Abfrage schema_migrations (0023) fehlgeschlagen – Abbruch"; exit 1; }
  [[ $applied =~ ^[0-9]+$ ]] \
    || { say "Härtung ($1): unerwartete Antwort für 0023: '$applied' – Abbruch"; exit 1; }
  if [ "$applied" != 0 ] \
    && ! grep -qx 'apirefill|episode=true|hour=true|gap=true|status=true|probe=false' <<<"$h"; then
    line=$(grep -E '^apirefill[|]' <<<"$h" || true)
    bad="$bad; of_api-Leserechte auf refill_* nicht wie nach Migration 0023 (${line:-keine apirefill-Zeile})"
  fi
  # Tagestabelle der Kandidaten (ab 0024, Refill R3b): API liest nur, refill-batch schreibt
  applied=$(dbq "SELECT count(*) FROM schema_migrations WHERE version = '0024'") \
    || { say "Härtung ($1): Abfrage schema_migrations (0024) fehlgeschlagen – Abbruch"; exit 1; }
  [[ $applied =~ ^[0-9]+$ ]] \
    || { say "Härtung ($1): unerwartete Antwort für 0024: '$applied' – Abbruch"; exit 1; }
  if [ "$applied" != 0 ] \
    && ! grep -qx 'refillcand|api_read=true|api_write=false|refill_write=true' <<<"$h"; then
    line=$(grep -E '^refillcand[|]' <<<"$h" || true)
    bad="$bad; Rechte auf refill_cand* nicht wie nach Migration 0024 (${line:-keine refillcand-Zeile})"
  fi
  [ -z "$bad" ] || { say "Härtung ($1) nicht wie erwartet:${bad#;} – Abbruch, API bleibt auf dem bisherigen Release"; exit 1; }
}
cd "$R/releases"

if [ "$ROLLBACK" = 1 ]; then
  ID=$(ls -1 | grep -E '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]+$' | sort | awk -v cur="$PREV" '$0 < cur' | tail -1)
  [ -n "$ID" ] || { say "kein älteres Release vorhanden"; exit 1; }
  docker image inspect "orderflow-api:$ID" >/dev/null || { say "Image orderflow-api:$ID fehlt"; exit 1; }
  say "Rollback $PREV → $ID"
else
  cd "$ID"
  sha256sum --quiet -c SHA256SUMS
  say "Prüfsummen ok; docker load"
  gunzip -c api-image.tar.gz | docker load -q
  rm -f api-image.tar.gz
  cd ..
  marker_ok || { say "Datenbank ohne Produktionsmarker – zuerst deploy/install-server.sh (setzt ihn); Abbruch"; exit 1; }
  harden_check "vor den Migrationen"
  # Migrationsstand mit dem NEUEN Image prüfen (Migrationsdateien liegen im Image)
  # Das Skript kommt als Argument von bash -c (lib.sh remote), stdin der Gegenseite ist /dev/null.
  # Die </dev/null hier sind eine zweite Sicherung: `compose run` liest stdin und hatte, als das
  # Skript noch über stdin kam, dessen Rest verschluckt (beim Rollout so geschehen).
  st=$(OF_RELEASE=$ID $C run --rm -T ops node packages/db/src/cli.ts status </dev/null)
  printf '%s\n' "$st" >&2
  pending=$(printf '%s\n' "$st" | sed -n 's/^ausstehend *\([0-9]\{4\}\)_.*/\1/p' | sort | paste -sd, -)
  # jede „ausstehend"-Zeile muss eine erkannte Nummer liefern (sonst wäre die Liste unvollständig)
  n_lines=$(printf '%s\n' "$st" | grep -c '^ausstehend' || true)
  n_ids=$(printf '%s' "$pending" | tr ',' '\n' | grep -c . || true)
  [ "$n_lines" = "$n_ids" ] || { say "Migrationsstatus nicht lesbar ($n_lines ausstehend-Zeilen, $n_ids Nummern) – Abbruch"; exit 1; }
  if [ -n "$ALLOW" ]; then
    want=$(printf '%s' "$ALLOW" | tr ',' '\n' | sort | paste -sd, -)
    say "ausstehend: ${pending:-keine}; erlaubt (ohne Anwendung): $want"
    [ "$pending" = "$want" ] || { say "ausstehende Migrationen ≠ erlaubte Liste – Abbruch"; exit 1; }
  elif [ -n "$MIGRATE" ]; then
    want=$(printf '%s' "$MIGRATE" | tr ',' '\n' | sort | paste -sd, -)
    say "ausstehend: ${pending:-keine}; anzuwenden laut --migrate: $want"
    [ "$pending" = "$want" ] || { say "ausstehende Migrationen ≠ --migrate-Liste – Abbruch"; exit 1; }
    say "Migrationen anwenden"
    OF_RELEASE=$ID $C run --rm -T ops node packages/db/src/cli.ts up </dev/null
    # Härtung nach den Migrationen erneut (neue Rollen/Rechte, z. B. 0013 of_recorder)
    harden_check "nach den Migrationen"
  elif [ -n "$pending" ]; then
    say "ausstehende Migrationen ($pending) – erneut mit --migrate $pending (nach Prüfung)"; exit 1
  fi
  say "Passwort der Rolle of_api aus api.env setzen"
  OF_RELEASE=$ID $C run --rm -T ops node apps/api/src/cli/api-role-password.ts </dev/null
  # Rolle of_recorder (ab 0013): Passwort aus recorder.env mit dem Werkzeug des Recorders
  # (e938c31, sendet nur den SCRAM-Verifier).
  # Ab Migration 0013 (Schema) ist das Passwort Pflicht: fehlen recorder.env oder das Werkzeug → Abbruch
  if [ "$(dbq "SELECT count(*) FROM schema_migrations WHERE version = '0013'")" = 1 ]; then
    [ -f /etc/orderflow-binance/recorder.env ] || { say "recorder.env fehlt – zuerst deploy/install-server.sh; Abbruch"; exit 1; }
    OF_RELEASE=$ID $C run --rm -T ops test -f apps/recorder/src/cli/recorder-role-password.ts </dev/null \
      || { say "Release enthält recorder-role-password nicht, Schema ist ab 0013 – Abbruch"; exit 1; }
    say "Passwort der Rolle of_recorder aus recorder.env setzen"
    OF_RELEASE=$ID $C run --rm -T ops node apps/recorder/src/cli/recorder-role-password.ts </dev/null
  fi
  # Rolle of_book (ab 0018, Orderbuch-Recorder): Passwort aus book.env, gleiches Verfahren
  if [ "$(dbq "SELECT count(*) FROM schema_migrations WHERE version = '0018'")" = 1 ]; then
    [ -f /etc/orderflow-binance/book.env ] || { say "book.env fehlt – zuerst deploy/install-server.sh; Abbruch"; exit 1; }
    OF_RELEASE=$ID $C run --rm -T ops test -f apps/book-recorder/src/cli/book-role-password.ts </dev/null \
      || { say "Release enthält book-role-password nicht, Schema ist ab 0018 – Abbruch"; exit 1; }
    say "Passwort der Rolle of_book aus book.env setzen"
    OF_RELEASE=$ID $C run --rm -T ops node apps/book-recorder/src/cli/book-role-password.ts </dev/null
  fi
  # Rolle of_oi (ab 0020, oi-recorder): Passwort aus oi.env, gleiches Verfahren
  if [ "$(dbq "SELECT count(*) FROM schema_migrations WHERE version = '0020'")" = 1 ]; then
    [ -f /etc/orderflow-binance/oi.env ] || {
      say "Abbruch: Migration 0020 ist angewendet, aber /etc/orderflow-binance/oi.env fehlt – zuerst deploy/install-server.sh ausführen (erzeugt oi.env), dann dieses Release erneut OHNE --migrate (0020 ist schon da). API und Recorder laufen unverändert auf dem bisherigen Release."
      exit 1
    }
    OF_RELEASE=$ID $C run --rm -T ops test -f apps/book-recorder/src/cli/oi-role-password.ts </dev/null \
      || { say "Release enthält oi-role-password nicht, Schema ist ab 0020 – Abbruch"; exit 1; }
    say "Passwort der Rolle of_oi aus oi.env setzen"
    OF_RELEASE=$ID $C run --rm -T ops node apps/book-recorder/src/cli/oi-role-password.ts </dev/null
  fi
  # Rolle of_refill (ab 0022, refill-batch): Passwort aus refill.env, gleiches Verfahren
  if [ "$(dbq "SELECT count(*) FROM schema_migrations WHERE version = '0022'")" = 1 ]; then
    [ -f /etc/orderflow-binance/refill.env ] || {
      say "Abbruch: Migration 0022 ist angewendet, aber /etc/orderflow-binance/refill.env fehlt – zuerst deploy/install-server.sh ausführen (erzeugt refill.env), dann dieses Release erneut OHNE --migrate (0022 ist schon da). API und Recorder laufen unverändert auf dem bisherigen Release."
      exit 1
    }
    OF_RELEASE=$ID $C run --rm -T ops test -f apps/refill/src/cli/refill-role-password.ts </dev/null \
      || { say "Release enthält refill-role-password nicht, Schema ist ab 0022 – Abbruch"; exit 1; }
    say "Passwort der Rolle of_refill aus refill.env setzen"
    OF_RELEASE=$ID $C run --rm -T ops node apps/refill/src/cli/refill-role-password.ts </dev/null
  fi
fi

printf 'OF_RELEASE=%s\n' "$ID" > "$R/.env.new" && mv -f "$R/.env.new" "$R/.env"
if ! $C up -d --wait --wait-timeout 120 api </dev/null; then
  say "API $ID nicht healthy – Logs:"
  docker logs --tail 30 orderflow-api >&2 || true
  if [ -n "$PREV" ] && [ "$PREV" != none ]; then
    say "zurück auf $PREV"
    printf 'OF_RELEASE=%s\n' "$PREV" > "$R/.env"
    $C up -d --wait --wait-timeout 120 api </dev/null || true
  else
    $C stop api </dev/null || true
  fi
  exit 1
fi
ln -sfn "releases/$ID" "$R/current.new" && mv -Tf "$R/current.new" "$R/current"
# Läuft der Recorder bereits, bekommt er dasselbe Release (startet neu: Spool + REST ab letzter ID).
# Gestartet wird er hier nie erstmals – das ist recorder.sh start. Enthält das Ziel-Image keinen
# Recorder (z. B. Rollback auf ein älteres Release), wird er geordnet angehalten statt in eine
# Neustartschleife zu laufen.
if [ "$(docker inspect -f '{{.State.Running}}' orderflow-recorder 2>/dev/null)" = true ]; then
  if docker run --rm --network none --entrypoint test "orderflow-api:$ID" -f apps/recorder/src/main.ts </dev/null; then
    say "Recorder läuft – auf $ID umstellen"
    $C --profile recorder up -d recorder </dev/null
    rst=missing
    for _ in $(seq 1 60); do # ≤ 10 min: Spool-Wiedergabe + REST ab der letzten ID
      rst=$(docker inspect -f '{{.State.Health.Status}}' orderflow-recorder 2>/dev/null || echo missing)
      [ "$rst" = healthy ] && break
      sleep 10
    done
    [ "$rst" = healthy ] || { say "!!! Recorder nach dem Umstellen auf $ID nicht healthy (Status $rst) – Logs prüfen; API/Web sind umgestellt"; exit 1; }
    say "Recorder healthy auf $ID"
  else
    say "!!! Release $ID enthält keinen Recorder – Recorder wird ANGEHALTEN (keine Live-Daten, bis ein Release mit Recorder läuft)"
    $C --profile recorder stop recorder </dev/null
    date -u +%FT%TZ > "$R/recorder.stopped"
  fi
fi
# Orderbuch-Recorder: nur wenn er läuft – auf das Release umstellen bzw. anhalten (ohne Book-Recorder
# im Image). Erst nach dem Trade-Recorder: der hat Vorrang, beide teilen die IP.
if [ "$(docker inspect -f '{{.State.Running}}' orderflow-book-recorder 2>/dev/null)" = true ]; then
  if docker run --rm --network none --entrypoint test "orderflow-api:$ID" -f apps/book-recorder/src/main.ts </dev/null; then
    say "Book-Recorder läuft – auf $ID umstellen"
    $C --profile book up -d --no-deps book-recorder </dev/null
    bst=missing
    for _ in $(seq 1 18); do # ≤ 3 min: Verbindung + REST-Schnappschüsse
      bst=$(docker inspect -f '{{.State.Health.Status}}' orderflow-book-recorder 2>/dev/null || echo missing)
      [ "$bst" = healthy ] && break
      sleep 10
    done
    # optionaler Dienst: nur warnen, das Release läuft bis Rauchtest und Aufräumen durch (Exit 2 am Ende)
    if [ "$bst" = healthy ]; then
      say "Book-Recorder healthy auf $ID"
    else
      BOOK_WARN="Book-Recorder nach dem Umstellen auf $ID nicht healthy (Status $bst) – deploy/book.sh health / report; er läuft weiter, alles andere ist umgestellt"
      say "!!! $BOOK_WARN"
    fi
  else
    say "!!! Release $ID enthält keinen Book-Recorder – er wird ANGEHALTEN"
    $C --profile book stop book-recorder </dev/null
    date -u +%FT%TZ > "$R/book.stopped"
  fi
fi
# oi-recorder (Etappe B2a): nur wenn er läuft – zuletzt umstellen bzw. anhalten (ohne oi im Image).
# Unabhängig von Trade-/Book-Recorder (eigenes Profil, --no-deps).
if [ "$(docker inspect -f '{{.State.Running}}' orderflow-oi-recorder 2>/dev/null)" = true ]; then
  if docker run --rm --network none --entrypoint test "orderflow-api:$ID" -f apps/book-recorder/src/oi/main.ts </dev/null; then
    say "oi-recorder läuft – auf $ID umstellen"
    $C --profile oi up -d --no-deps oi-recorder </dev/null
    ost=missing
    for _ in $(seq 1 18); do # ≤ 3 min
      ost=$(docker inspect -f '{{.State.Health.Status}}' orderflow-oi-recorder 2>/dev/null || echo missing)
      [ "$ost" = healthy ] && break
      sleep 10
    done
    if [ "$ost" = healthy ]; then
      say "oi-recorder healthy auf $ID"
    else
      OI_WARN="oi-recorder nach dem Umstellen auf $ID nicht healthy (Status $ost) – deploy/book.sh oi-health; er läuft weiter, alles andere ist umgestellt"
      say "!!! $OI_WARN"
    fi
  else
    say "!!! Release $ID enthält keinen oi-recorder – er wird ANGEHALTEN"
    $C --profile oi stop oi-recorder </dev/null
    date -u +%FT%TZ > "$R/oi.stopped"
  fi
fi
say "current → $(readlink "$R/current")"

code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 http://127.0.0.1:8780/api/v1/symbols)
[ "$code" = 200 ] || { say "Rauchtest /api/v1/symbols: $code"; exit 1; }
if [ -e /etc/nginx/sites-enabled/zz-orderflow.rankyhub.com ]; then
  for p in / /api/v1/symbols; do
    printf '[release] https://orderflow.rankyhub.com%s → %s\n' "$p" "$(curl -sk -o /dev/null -w '%{http_code}' --max-time 10 --resolve orderflow.rankyhub.com:443:127.0.0.1 "https://orderflow.rankyhub.com$p")" >&2
  done
fi

# Aufräumen: letzte 3 Release-Verzeichnisse und ihre Images behalten (nie das laufende)
keep=$(ls -1 | grep -E '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]+$' | sort | tail -3)
for d in $(ls -1 | grep -E '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]+$'); do
  if ! grep -qx "$d" <<<"$keep" && [ "$d" != "$ID" ]; then
    rm -rf -- "$R/releases/$d"
    docker image rm "orderflow-api:$d" >/dev/null 2>&1 || true
    say "entfernt: $d"
  fi
done
if [ -n "${BOOK_WARN:-}${OI_WARN:-}" ]; then
  say "Release $ID aktiv – WARNUNG (optionaler Dienst): ${BOOK_WARN:-}${BOOK_WARN:+${OI_WARN:+ / }}${OI_WARN:-}"
  exit 2
fi
say "Release $ID aktiv"
EOF
# Exit 2 = Release aktiv, nur ein optionaler Dienst (Book-Recorder, oi-recorder) ist ungesund (Meldung
# oben); sonst Fehler
if [ "$rc" = 2 ]; then
  warn "Release aktiv, optionaler Dienst ungesund (siehe oben) – deploy/book.sh health bzw. oi-health"
  log "fertig (Exit 2)"
  exit 2
fi
[ "$rc" = 0 ] || exit "$rc"
log "fertig"
