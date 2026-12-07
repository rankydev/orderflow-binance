#!/usr/bin/env bash
# Refill-Episoden für die Kalibrierung R2 vom Server auf den Mac holen – NUR LESEND (docs/REFILL-KALIBRIERUNG.md §8).
# Je Symbol-Tag eine lesende Abfrage (deploy/sql/refill-export.sql, Transaktion READ ONLY, als Text über ssh
# übergeben): Ausgabe kommt gzip-komprimiert über ssh zurück und wird nur auf dem Mac gespeichert. Auf dem Server
# wird nichts geschrieben (keine Datei, keine Tabelle, keine Installation; kein Release nötig).
#
#   deploy/refill-export.sh [root@host] VON BIS [--symbol S[,S]] [--out DIR] [--force]
#     VON/BIS  UTC-Tage YYYY-MM-DD (höchstens 31 Tage), Standard-Symbole BTCUSDT,ETHUSDT
#     --out    Zielverzeichnis (Standard $OF_RELEASE_DIR/refill-export bzw. ~/.cache/orderflow-binance/refill-export)
#     --force  Ruhefenster und laufenden Refill-Lauf nicht abwarten (nicht empfohlen)
#   Ausgabe je Symbol-Tag: <SYM>-<TAG>.episodes.csv.gz, <SYM>-<TAG>.meta.txt; dazu SHA256SUMS.
#   Empfohlen über deploy/bin/mask.sh (maskiert Adressen und Host in der Ausgabe):
#     deploy/bin/mask.sh ~/.cache/orderflow-binance/state/refill-export.log deploy/refill-export.sh 2026-11-30 2026-12-07
#
# Schutz des Betriebs: bricht ab (Exit 3, später erneut aufrufen), wenn es auf dem Server 07:45–09:30 UTC ist
# (Finalisierung), der Refill-Tageslauf (orderflow-refill.service) gerade läuft oder die Sperre 7042029 eines
# Refill-Laufs gehalten wird. Exit 1 bei Fehlern (Zeilenzahl ≠ Zähler, psql-Fehler, Tag nicht gespeichert).
# Für Tests: OF_REFILL_EXPORT_DBC (DB-Container, Standard orderflow-db), OF_REFILL_EXPORT_DB (Datenbank, Standard
# orderflow), OF_REFILL_EXPORT_NOW (UTC-Uhrzeit HH:MM statt der Serveruhr für die Ruhefenster-Prüfung).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
FROM=${1:-}
TO=${2:-}
[ $# -ge 2 ] && shift 2 || die "Verwendung: deploy/refill-export.sh [root@host] VON BIS [--symbol S[,S]] [--out DIR] [--force]"
SYMS=BTCUSDT,ETHUSDT
OUT="${OF_RELEASE_DIR:-$HOME/.cache/orderflow-binance}/refill-export"
FORCE=0
while [ $# -gt 0 ]; do
  case "$1" in
    --symbol) SYMS=${2:?}; shift ;;
    --out) OUT=${2:?}; shift ;;
    --force) FORCE=1 ;;
    *) die "unbekanntes Argument: $1" ;;
  esac
  shift
done
for d in "$FROM" "$TO"; do
  printf '%s' "$d" | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' || die "Datum YYYY-MM-DD: $d"
done
printf '%s' "$SYMS" | grep -qE '^[A-Z0-9]+(,[A-Z0-9]+)*$' || die "--symbol: S[,S]"
DBC=${OF_REFILL_EXPORT_DBC:-orderflow-db}
printf '%s' "$DBC" | grep -qE '^[A-Za-z0-9_.-]+$' || die "OF_REFILL_EXPORT_DBC ungültig"
DBN=${OF_REFILL_EXPORT_DB:-orderflow}
printf '%s' "$DBN" | grep -qE '^[a-z_][a-z0-9_]*$' || die "OF_REFILL_EXPORT_DB ungültig"
NOW=${OF_REFILL_EXPORT_NOW:-}
[ -z "$NOW" ] || printf '%s' "$NOW" | grep -qE '^[0-2][0-9]:[0-5][0-9]$' || die "OF_REFILL_EXPORT_NOW: HH:MM"
# SQL als base64 (eine Zeile ohne Sonderzeichen) – kein Quoting-Risiko auf dem Weg über ssh
SQL=$(base64 < "$DEPLOY_DIR/sql/refill-export.sql" | tr -d '\n')

# Tage (macOS- und GNU-date)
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
log "Export ${#DAYS[@]} Tage ($FROM … $TO), Symbole $SYMS → $OUT (nur lesend)"

# Vorprüfung auf dem Server (nur lesend): DB bereit, kein Ruhefenster, kein laufender Refill-Lauf
pre=$(remote "$DBC" "$DBN" "$FORCE" "${NOW:-now}" <<'EOF'
set -euo pipefail
dbc=$1
dbn=$2
force=$3
now=$4
[ "$now" != now ] || now=$(date -u +%H:%M)
[ "$(docker inspect -f '{{.State.Health.Status}}' "$dbc" 2>/dev/null)" = healthy ] || { echo "db_not_healthy"; exit 0; }
if [ "$force" != 1 ]; then
  m=$(( 10#${now%%:*} * 60 + 10#${now##*:} ))
  [ "$m" -ge 465 ] && [ "$m" -lt 570 ] && { echo "quiet"; exit 0; }
  if command -v systemctl >/dev/null 2>&1 && [ "$(systemctl is-active orderflow-refill.service 2>/dev/null)" = active ]; then
    echo "refill_running"; exit 0
  fi
  l=$(docker exec -i "$dbc" psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d "$dbn" \
      -c "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory' AND classid = 0 AND objid = 7042029 AND objsubid = 1 AND granted" </dev/null)
  [ "$l" = 0 ] || { echo "refill_lock"; exit 0; }
fi
echo ok
EOF
) || die "Vorprüfung auf dem Server fehlgeschlagen"
case "$pre" in
  ok) ;;
  quiet) warn "Ruhefenster 07:45–09:30 UTC (Finalisierung) – später erneut aufrufen"; exit 3 ;;
  refill_running | refill_lock) warn "ein Refill-Lauf ist aktiv ($pre) – nach seinem Ende erneut aufrufen"; exit 3 ;;
  db_not_healthy) die "Datenbank auf dem Server nicht healthy" ;;
  *) die "Vorprüfung: unerwartete Antwort" ;;
esac

rc=0
t_all=$(date +%s)
IFS=, read -r -a SYMA <<<"$SYMS"
for day in "${DAYS[@]}"; do
  for sym in "${SYMA[@]}"; do
    base="$OUT/$sym-$day"
    t1=$(date +%s)
    remote "$DBC" "$DBN" "$sym" "$day" meta "$SQL" <<'EOF' > "$base.meta.tmp" || { warn "$sym $day: Metadaten fehlgeschlagen"; rm -f "$base.meta.tmp"; rc=1; continue; }
set -euo pipefail
printf '%s' "$6" | base64 -d | docker exec -i "$1" psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d "$2" -v sym="$3" -v day="$4" -v part="$5"
EOF
    st=$(sed -n 's/^status|[^|]*|\([^|]*\)|.*/\1/p' "$base.meta.tmp")
    n=$(sed -n 's/^count|//p' "$base.meta.tmp")
    if [ "$st" != ok ] && [ "$st" != tail_pending ]; then
      warn "$sym $day: Tag nicht gespeichert (state ${st:-?}) – übersprungen"
      rm -f "$base.meta.tmp"
      rc=1
      continue
    fi
    remote "$DBC" "$DBN" "$sym" "$day" episodes "$SQL" <<'EOF' > "$base.episodes.tmp" || { warn "$sym $day: Episoden fehlgeschlagen"; rm -f "$base.episodes.tmp" "$base.meta.tmp"; rc=1; continue; }
set -euo pipefail
printf '%s' "$6" | base64 -d | docker exec -i "$1" psql -X -At -v ON_ERROR_STOP=1 -U of_admin -d "$2" -v sym="$3" -v day="$4" -v part="$5" | gzip -6
EOF
    got=$(( $(gzip -dc "$base.episodes.tmp" | wc -l) - 1 ))
    if [ "$got" != "$n" ]; then
      warn "$sym $day: $got Zeilen, Zähler $n – verworfen"
      rm -f "$base.episodes.tmp" "$base.meta.tmp"
      rc=1
      continue
    fi
    mv "$base.episodes.tmp" "$base.episodes.csv.gz"
    mv "$base.meta.tmp" "$base.meta.txt"
    log "$sym $day: $n Episoden ($st), $(du -k "$base.episodes.csv.gz" | cut -f1) KB, $(( $(date +%s) - t1 )) s"
  done
done
(cd "$OUT" && find . -maxdepth 1 -type f \( -name '*.episodes.csv.gz' -o -name '*.meta.txt' \) -print0 | sort -z | xargs -0 shasum -a 256 > SHA256SUMS)
log "fertig in $(( $(date +%s) - t_all )) s, $(du -sh "$OUT" | cut -f1) in $OUT (Exit $rc)"
exit "$rc"
