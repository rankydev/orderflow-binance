#!/usr/bin/env bash
# Refill-Episoden für die Kalibrierung R2 vom Server auf den Mac holen – NUR LESEND (docs/REFILL-KALIBRIERUNG.md §8).
# Je Symbol-Tag EINE psql-Sitzung als Rolle of_api (nur Leserechte, Rollen-Standard default_transaction_read_only = on,
# zusätzlich in der Sitzung gesetzt) mit EINER Transaktion REPEATABLE READ READ ONLY (deploy/sql/refill-export.sql):
# Metadaten, Zähler und Episoden stammen aus derselben Momentaufnahme. Die Ausgabe kommt gzip-komprimiert über ssh
# zurück und wird nur auf dem Mac zerlegt, sortiert und gespeichert. Auf dem Server wird nichts geschrieben: keine
# Datei, keine Tabelle, keine Installation, kein Release, kein Compose-Aufruf (die Sperre `db-ctl.sh guard` wird nicht
# berührt); der Server sortiert nicht (keine Sortier-Temp-Dateien).
#
#   deploy/refill-export.sh [root@host] VON BIS [--symbol S[,S]] [--out DIR]
#     VON/BIS  UTC-Tage YYYY-MM-DD (höchstens 31 Tage), Standard-Symbole BTCUSDT,ETHUSDT
#     --out    Zielverzeichnis (Standard $OF_RELEASE_DIR/refill-export bzw. ~/.cache/orderflow-binance/refill-export)
#   Ausgabe je Symbol-Tag: <SYM>-<TAG>.episodes.csv.gz (nach t0, Seite, Preis sortiert), <SYM>-<TAG>.meta.txt;
#   dazu SHA256SUMS. Empfohlen über deploy/bin/mask.sh (maskiert Adressen und Host in der Ausgabe):
#     deploy/bin/mask.sh ~/.cache/orderflow-binance/state/refill-export.log deploy/refill-export.sh 2026-11-30 2026-12-07
#
# Schutz des Betriebs – geprüft VOR JEDEM Symbol-Tag; Exit 3 (später erneut aufrufen; fertige Tage bleiben liegen):
#   - 07:40–09:30 UTC (Finalisierung ab 07:45, 5 min Abstand)
#   - in den 5 min vor einem Refill-Timerlauf (10:00, 12:00, …, 22:00 UTC) oder während er läuft
#     (orderflow-refill.service aktiv bzw. Sperre 7042029 gehalten)
#   - mindestens 14 von 16 Verbindungen der Rolle of_api belegt (die API hat Vorrang)
# Exit 1 bei Fehlern (Zeilenzahl ≠ Zähler, psql-Fehler, Tag nicht gespeichert); unvollständige lokale *.tmp werden beim
# Abbruch entfernt (trap). Bricht die Verbindung ab, endet die Abfrage am Server spätestens nach statement_timeout 120 s.
# Für Tests: OF_REFILL_EXPORT_DBC (DB-Container, Standard orderflow-db), OF_REFILL_EXPORT_DB (Datenbank, Standard
# orderflow), OF_REFILL_EXPORT_NOW (UTC-Uhrzeit HH:MM statt der Serveruhr).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
FROM=${1:-}
TO=${2:-}
[ $# -ge 2 ] && shift 2 || die "Verwendung: deploy/refill-export.sh [root@host] VON BIS [--symbol S[,S]] [--out DIR]"
SYMS=BTCUSDT,ETHUSDT
OUT="${OF_RELEASE_DIR:-$HOME/.cache/orderflow-binance}/refill-export"
while [ $# -gt 0 ]; do
  case "$1" in
    --symbol) SYMS=${2:?}; shift ;;
    --out) OUT=${2:?}; shift ;;
    *) die "unbekanntes Argument: $1" ;;
  esac
  shift
done
# Datum echt prüfen (macOS- und GNU-date): Muster und Rundweg
day_ok() {
  printf '%s' "$1" | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' || return 1
  local r
  r=$(date -u -j -f %Y-%m-%d "$1" +%Y-%m-%d 2>/dev/null || date -u -d "$1" +%Y-%m-%d 2>/dev/null) || return 1
  [ "$r" = "$1" ]
}
for d in "$FROM" "$TO"; do day_ok "$d" || die "kein gültiges Datum YYYY-MM-DD: $d"; done
printf '%s' "$SYMS" | grep -qE '^[A-Z0-9]+(,[A-Z0-9]+)*$' || die "--symbol: S[,S]"
DBC=${OF_REFILL_EXPORT_DBC:-orderflow-db}
printf '%s' "$DBC" | grep -qE '^[A-Za-z0-9_.-]+$' || die "OF_REFILL_EXPORT_DBC ungültig"
DBN=${OF_REFILL_EXPORT_DB:-orderflow}
printf '%s' "$DBN" | grep -qE '^[a-z_][a-z0-9_]*$' || die "OF_REFILL_EXPORT_DB ungültig"
NOW=${OF_REFILL_EXPORT_NOW:-now}
[ "$NOW" = now ] || printf '%s' "$NOW" | grep -qE '^[0-2][0-9]:[0-5][0-9]$' || die "OF_REFILL_EXPORT_NOW: HH:MM"
# SQL als base64 (eine Zeile ohne Sonderzeichen) – kein Quoting-Risiko auf dem Weg über ssh
SQL=$(base64 < "$DEPLOY_DIR/sql/refill-export.sql" | tr -d '\n')

day_add() { date -u -j -v+"$2"d -f %Y-%m-%d "$1" +%Y-%m-%d 2>/dev/null || date -u -d "$1 + $2 day" +%Y-%m-%d; }
DAYS=()
d=$FROM
while [ "$d" \< "$TO" ] || [ "$d" = "$TO" ]; do
  DAYS+=("$d")
  [ ${#DAYS[@]} -le 31 ] || die "höchstens 31 Tage je Aufruf"
  d=$(day_add "$d" 1)
done
[ ${#DAYS[@]} -gt 0 ] || die "BIS vor VON"

mkdir -p "$OUT"
cleanup() { rm -f "$OUT"/*.tmp "$OUT"/*.tmp.* 2>/dev/null || true; }
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM
log "Export ${#DAYS[@]} Tage ($FROM … $TO), Symbole $SYMS → $OUT (nur lesend, Rolle of_api)"

# Vorprüfung (nur lesend) – vor jedem Symbol-Tag
precheck() {
  local pre
  pre=$(remote "$DBC" "$DBN" "$NOW" <<'EOF'
set -euo pipefail
dbc=$1
dbn=$2
now=$3
[ "$now" != now ] || now=$(date -u +%H:%M)
[ "$(docker inspect -f '{{.State.Health.Status}}' "$dbc" 2>/dev/null)" = healthy ] || { echo db_not_healthy; exit 0; }
m=$(( 10#${now%%:*} * 60 + 10#${now##*:} ))
[ "$m" -ge 460 ] && [ "$m" -lt 570 ] && { echo quiet; exit 0; }
for h in 10 12 14 16 18 20 22; do
  [ "$m" -ge $(( h * 60 - 5 )) ] && [ "$m" -lt $(( h * 60 )) ] && { echo timer_soon; exit 0; }
done
if command -v systemctl >/dev/null 2>&1 && [ "$(systemctl is-active orderflow-refill.service 2>/dev/null)" = active ]; then
  echo refill_running; exit 0
fi
r=$(docker exec -i "$dbc" psql -X -At -v ON_ERROR_STOP=1 -U of_api -d "$dbn" -c "SELECT (SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = 7042029 AND objsubid = 1 AND granted) || '|' || (SELECT count(*) FROM pg_stat_activity WHERE usename = 'of_api')" </dev/null)
[ "${r%%|*}" = 0 ] || { echo refill_lock; exit 0; }
[ "${r##*|}" -lt 14 ] || { echo api_busy; exit 0; }
echo ok
EOF
) || die "Vorprüfung auf dem Server fehlgeschlagen"
  case "$pre" in
    ok) return 0 ;;
    quiet) warn "Ruhefenster 07:40–09:30 UTC (Finalisierung) – später erneut aufrufen"; exit 3 ;;
    timer_soon | refill_running | refill_lock) warn "Refill-Lauf steht an oder läuft ($pre) – nach seinem Ende erneut aufrufen"; exit 3 ;;
    api_busy) warn "die API nutzt fast alle Verbindungen von of_api – später erneut aufrufen"; exit 3 ;;
    db_not_healthy) die "Datenbank auf dem Server nicht healthy" ;;
    *) die "Vorprüfung: unerwartete Antwort" ;;
  esac
}

rc=0
t_all=$(date +%s)
IFS=, read -r -a SYMA <<<"$SYMS"
for day in "${DAYS[@]}"; do
  for sym in "${SYMA[@]}"; do
    precheck
    base="$OUT/$sym-$day"
    t1=$(date +%s)
    remote "$DBC" "$DBN" "$sym" "$day" "$SQL" <<'EOF' > "$base.tmp" || { warn "$sym $day: Abfrage fehlgeschlagen"; rm -f "$base.tmp"; rc=1; continue; }
set -euo pipefail
printf '%s' "$5" | base64 -d | docker exec -i "$1" psql -X -At -v ON_ERROR_STOP=1 -U of_api -d "$2" -v sym="$3" -v day="$4" | gzip -6
EOF
    # lokal zerlegen: Metadaten (Zeilen key|…) und CSV (Kopfzeile + Zeilen, nach t0, Seite, Preis sortiert)
    gzip -dc "$base.tmp" | grep -E '^(format|symbol|status|gap|count)\|' > "$base.meta.tmp" || true
    st=$(sed -n 's/^status|[^|]*|\([^|]*\)|.*/\1/p' "$base.meta.tmp")
    n=$(sed -n 's/^count|//p' "$base.meta.tmp")
    if [ "$st" != ok ] && [ "$st" != tail_pending ]; then
      warn "$sym $day: Tag nicht gespeichert (state ${st:-?}) – übersprungen"
      rm -f "$base.tmp" "$base.meta.tmp"
      rc=1
      continue
    fi
    {
      echo 't0,t_last,side,px,g,v0,v1,x10,n_trades,flags'
      gzip -dc "$base.tmp" | grep -vE '^(format|symbol|status|gap|count)\|' | grep -v '^t0,' | LC_ALL=C sort -t, -k1,1n -k3,3n -k4,4n || true
    } | gzip -6 > "$base.csv.tmp"
    rm -f "$base.tmp"
    got=$(( $(gzip -dc "$base.csv.tmp" | wc -l) - 1 ))
    if [ "$got" != "$n" ]; then
      warn "$sym $day: $got Zeilen, Zähler $n – verworfen"
      rm -f "$base.csv.tmp" "$base.meta.tmp"
      rc=1
      continue
    fi
    mv "$base.csv.tmp" "$base.episodes.csv.gz"
    mv "$base.meta.tmp" "$base.meta.txt"
    log "$sym $day: $n Episoden ($st), $(du -k "$base.episodes.csv.gz" | cut -f1) KB, $(( $(date +%s) - t1 )) s"
  done
done
(cd "$OUT" && find . -maxdepth 1 -type f \( -name '*.episodes.csv.gz' -o -name '*.meta.txt' \) -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS)
log "fertig in $(( $(date +%s) - t_all )) s, $(du -sh "$OUT" | cut -f1) in $OUT (Exit $rc)"
exit "$rc"
