#!/usr/bin/env bash
# Einmalige (idempotente) Grundeinrichtung auf dem VPS. Verändert NUR eigene Pfade:
#   /opt/orderflow-binance, /etc/orderflow-binance, /var/lib/orderflow-binance, /var/www/orderflow-acme,
#   Systembenutzer orderflow (UID 10001), Docker-Projekt orderflow-binance (Netz/Volume mit Präfix),
#   systemd-Units orderflow-monitor.{service,timer} und orderflow-refill.{service,timer}.
# Nichts an nginx, certbot, anderen Containern oder Diensten.
#
#   deploy/install-server.sh [root@host]                 Dateien, Secrets, DB-Container starten (eine vorhandene DB
#                                                        wird nie neu erstellt – dafür deploy/db.sh apply)
#   deploy/install-server.sh [root@host] --enable-monitor  zusätzlich Monitor-Timer einschalten
#   deploy/install-server.sh [root@host] --enable-refill   zusätzlich Refill-Timer einschalten (verlangt R1/0022)
#   (beide Schalter kombinierbar; ein eingeschalteter Timer bleibt bei späteren Aufrufen ohne Schalter an)
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
MON=0 RFL=0
for a in "$@"; do
  case "$a" in
    --enable-monitor) MON=1 ;;
    --enable-refill) RFL=1 ;;
    *) die "unbekanntes Argument: $a" ;;
  esac
done

log "Dateien übertragen ($DEPLOY_HOST)"
STAGE=/root/.orderflow-binance-stage
remote "$STAGE" <<'EOF'
set -euo pipefail
rm -rf -- "$1" && mkdir -p -m 700 "$1"
EOF
rsync -a -e "ssh ${SSH_OPTS[*]}" \
  "$DEPLOY_DIR/compose.prod.yml" "$DEPLOY_DIR/sql" "$DEPLOY_DIR/bin" "$DEPLOY_DIR/systemd" \
  "$DEPLOY_HOST:$STAGE/"

remote "$STAGE" "$MON" "$RFL" <<'EOF'
set -euo pipefail
STAGE=$1 MON=$2 RFL=$3
R=/opt/orderflow-binance E=/etc/orderflow-binance V=/var/lib/orderflow-binance
# Systembenutzer für den API-Prozess (UID im Container = 10001; reserviert die UID auf dem Host)
getent group orderflow >/dev/null || groupadd --system --gid 10001 orderflow
getent passwd orderflow >/dev/null || useradd --system --uid 10001 --gid 10001 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin orderflow
install -d -m 755 -o root -g root "$R" "$R/bin" "$R/sql" "$R/releases" /var/www/orderflow-acme
install -d -m 700 -o root -g root "$E" "$V" "$V/transfer"
# Laborergebnisse (LAB-3b, deploy/lab.sh): für die API (UID 10001) lesbar, read-only gemountet. Der Mount zeigt
# direkt auf dieses Verzeichnis; dass $V selbst 700 ist, stört nicht (Pfadprüfung beginnt im Container am Mount).
install -d -m 755 -o root -g root "$V/lab" "$V/lab/packs"
# Refill-Nachrechnung (R1, Dienst refill-batch): Arbeitsverzeichnis für Zwischendateien je Symbol-Tag und ggf.
# nachgeladene Vision-Tagesdateien; nur für den Container (UID 10001) beschreibbar
install -d -m 700 -o 10001 -g 10001 "$V/refill"
install -m 644 "$STAGE/compose.prod.yml" "$R/compose.prod.yml"
install -m 644 "$STAGE"/sql/*.sql "$R/sql/"
install -m 755 "$STAGE/bin/restore-db.sh" "$STAGE/bin/orderflow-monitor" "$STAGE/bin/hot-chunks.sh" "$STAGE/bin/recorder-ctl.sh" "$STAGE/bin/book-ctl.sh" "$STAGE/bin/lab-ctl.sh" "$STAGE/bin/orderflow-refill" "$STAGE/bin/db-ctl.sh" "$R/bin/"
[ -f "$R/.env" ] || printf 'OF_RELEASE=none\n' > "$R/.env"
chmod 644 "$R/.env"

# Secrets: nur hier erzeugt, nie übertragen oder ausgegeben (root, 0600)
gen() { openssl rand -base64 64 | tr -dc 'A-Za-z0-9' | head -c 40; }
umask 077
if [ ! -f "$E/db.env" ]; then
  pw=$(gen); printf 'POSTGRES_PASSWORD=%s\nOF_DB_PASSWORD=%s\n' "$pw" "$pw" > "$E/db.env"; unset pw
  echo "db.env erzeugt"
fi
if [ ! -f "$E/api.env" ]; then
  printf 'OF_API_DB_PASSWORD=%s\n' "$(gen)" > "$E/api.env"
  echo "api.env erzeugt"
fi
if [ ! -f "$E/recorder.env" ]; then
  # Passwort der Rolle of_recorder (Migration 0013); gesetzt wird es von release.sh nach den
  # Migrationen, gelesen vom Recorder-Container
  printf 'OF_RECORDER_DB_PASSWORD=%s\n' "$(gen)" > "$E/recorder.env"
  echo "recorder.env erzeugt"
fi
if [ ! -f "$E/book.env" ]; then
  # Passwort der Rolle of_book (Migration 0018, Orderbuch-Recorder); gesetzt von release.sh nach
  # den Migrationen, gelesen vom Container book-recorder
  printf 'OF_BOOK_DB_PASSWORD=%s\n' "$(gen)" > "$E/book.env"
  echo "book.env erzeugt"
fi
if [ ! -f "$E/oi.env" ]; then
  # Passwort der Rolle of_oi (Migration 0020, oi-recorder); gesetzt von release.sh nach den
  # Migrationen, gelesen vom Container oi-recorder
  printf 'OF_OI_DB_PASSWORD=%s\n' "$(gen)" > "$E/oi.env"
  echo "oi.env erzeugt"
fi
if [ ! -f "$E/refill.env" ]; then
  # Passwort der Rolle of_refill (Migration 0022, refill-batch); gesetzt von release.sh nach den Migrationen,
  # gelesen vom Dienst refill-batch
  printf 'OF_REFILL_DB_PASSWORD=%s\n' "$(gen)" > "$E/refill.env"
  echo "refill.env erzeugt"
fi
chmod 600 "$E/db.env" "$E/api.env" "$E/recorder.env" "$E/book.env" "$E/oi.env" "$E/refill.env"

# systemd-Units (nur eigene Dateien)
install -m 644 "$STAGE/systemd/orderflow-monitor.service" "$STAGE/systemd/orderflow-monitor.timer" \
  "$STAGE/systemd/orderflow-refill.service" "$STAGE/systemd/orderflow-refill.timer" /etc/systemd/system/
systemctl daemon-reload
rm -rf -- "$STAGE"

C="docker compose -p orderflow-binance -f $R/compose.prod.yml --env-file $R/.env"
$C config -q </dev/null
$C pull -q db </dev/null
# Eine vorhandene DB wird hier NIE neu erstellt (--no-recreate): geänderte Limits/Einstellungen/Image wendet nur
# bin/db-ctl.sh apply an (deploy/db.sh apply: Vorbedingungen, CHECKPOINT, Nachprüfung). Bis dahin läuft die DB mit
# der alten Konfiguration weiter; release.sh bricht in dieser Lage ab.
if docker inspect orderflow-db >/dev/null 2>&1; then
  # Zeitlimit: kommt eine (z. B. nach einem abgebrochenen apply) gestoppte DB nicht hoch, endet das Skript hier mit
  # Fehler – die Dateien oben sind dann schon installiert (Notweg im RUNBOOK „DB-Limits anheben")
  $C up -d --no-recreate --wait --wait-timeout 120 db </dev/null
  want=$($C config --hash db </dev/null | awk '$1 == "db" { print $2 }')
  have=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.config-hash"}}' orderflow-db)
  if [ -z "$want" ]; then
    echo "!!! Soll-Hash der db-Konfiguration nicht ermittelbar (config --hash db) – release.sh und die ctl-Skripte verweigern, bis das geklärt ist" >&2
  elif [ "$want" != "$have" ]; then
    echo "!!! db-Konfiguration in compose.prod.yml geändert, laufende DB unverändert – anwenden mit: deploy/db.sh check, dann deploy/db.sh apply (RUNBOOK „DB-Limits anheben\")" >&2
  fi
else
  $C up -d --wait db </dev/null
fi
# Produktionsmarker: reset/down des Migrationswerkzeugs verweigern diese Datenbank (guard.ts)
docker exec orderflow-db psql -X -q -U of_admin -d orderflow -c "COMMENT ON DATABASE orderflow IS 'orderflow:production'" </dev/null
docker exec orderflow-db psql -X -At -U of_admin -d orderflow -c "SELECT 'db ok: ' || version()" -c "SELECT 'timescaledb ' || extversion FROM pg_extension WHERE extname='timescaledb'"
if [ "$MON" = 1 ]; then
  systemctl enable --now orderflow-monitor.timer
  systemctl start orderflow-monitor.service || true
  journalctl -u orderflow-monitor.service -n 20 --no-pager
fi
if [ "$RFL" = 1 ]; then
  # Refill-Tageslauf (R4): verlangt Migration 0022 (refill_status); läuft ab dem nächsten Zeitpunkt des Timers
  [ "$(docker exec orderflow-db psql -X -At -U of_admin -d orderflow -c "SELECT to_regclass('public.refill_status') IS NOT NULL" </dev/null)" = t ] \
    || { echo "refill_status fehlt (Migration 0022) – Refill-Timer NICHT eingeschaltet" >&2; exit 1; }
  # Startmarke für die Überwachung „seit > 36 h kein erfolgreicher Lauf" (nur wenn noch kein Lauf erfolgreich war)
  [ -f "$V/refill-timer.last-ok" ] || date -u +%s > "$V/refill-timer.last-ok"
  systemctl enable --now orderflow-refill.timer
  systemctl list-timers orderflow-refill.timer --no-pager
fi
EOF
log "fertig"
