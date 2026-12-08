#!/usr/bin/env bash
# Spool-Dateien des Trade-Recorders (Live-aggTrades im Vision-CSV-Format, je Symbol/UTC-Tag/Stunde
# `<SYM>/<TAG>/<HH>.csv.zst` und `<HH>.rest`, apps/recorder/src/spool.ts) vom Server auf den Mac holen – NUR LESEND.
# Zweck: Testdaten für den Wiedergabe-Test der Refill-Live-Erkennung (docs/KONZEPT-REFILL-LIVE.md, R4-0) sichern,
# bevor der Recorder sie nach OF_SPOOL_KEEP_DAYS (7) Tagen löscht (Tag X fällt in der ersten Stunde von X + 8 Tagen).
#
#   deploy/spool-export.sh [root@host] VON BIS [--symbol S[,S]] [--out DIR] [--dry-run] [--kbps N] [--pause-ms N]
#     VON/BIS    UTC-Tage YYYY-MM-DD (höchstens 14 Tage); dazu die Vorlaufstunde VON − 1 Tag 23 Uhr und die
#                Nachlaufstunde BIS + 1 Tag 00 Uhr (soweit vorhanden). Standard-Symbole BTCUSDT,ETHUSDT
#     --out      Zielverzeichnis (Standard $OF_RELEASE_DIR/spool-export bzw. ~/.cache/orderflow-binance/spool-export)
#     --dry-run  nur Dateiliste mit Größe und Summe (ein ssh-Aufruf, ohne Hashen, nichts wird übertragen)
#     --kbps     Bandbreitengrenze in kB/s (Standard 4096; wirkt nur, wenn `pv` auf dem Mac installiert ist)
#     --pause-ms Pause zwischen zwei Dateien (Standard 200)
#   Ausgabe: <out>/<SYM>/<TAG>/<HH>.csv.zst|.rest (Struktur wie auf dem Server), MANIFEST.server (SHA-256 laut Server,
#   über alle Läufe fortgeschrieben), SHA256SUMS (lokal nachgerechnet). Empfohlen über deploy/bin/mask.sh (maskiert Adressen und Host):
#     deploy/bin/mask.sh ~/.cache/orderflow-binance/state/spool-export.log deploy/spool-export.sh 2026-12-03 2026-12-08 --dry-run
#
# Lesen: direkt aus dem Host-Verzeichnis des Volumes (/var/lib/orderflow-binance/data/live, Mount /data/live des
# Recorders) als root über ssh – kein `docker exec`/`docker cp` in den laufenden Recorder, kein Compose-Aufruf. Auf dem
# Server wird NICHTS geschrieben (keine Datei, auch keine Temp-Datei – die Gegenseite benutzt keine Here-Strings, die
# bash < 5.1 als Temp-Datei anlegt): nur Glob/wc/sha256sum/cat, gedrosselt mit nice 19 und ionice idle (falls
# vorhanden). Gehasht wird der Bestand einmal (in der Liste des echten Laufs), der Trockenlauf hasht nicht. Die Stunde, in die der Recorder gerade schreibt, und die vorige Stunde in
# den ersten 5 min nach dem Stundenwechsel werden ausgelassen (Zeile `offen`); ändert sich eine ältere Datei trotzdem
# zwischen Liste und Kopie (Anhängen nach einem Ausfall), wird sie einmal neu gehasht und neu geholt.
#
# Wiederaufsetzen: lokal vorhandene Dateien mit passender Prüfsumme werden übersprungen; jede Datei wird erst als
# *.tmp geholt, gegen die Server-Prüfsumme verglichen und dann umbenannt (trap entfernt nur die eigene *.tmp).
# Jede Zeile der Serverliste wird lokal streng geprüft (festes Namensmuster, bekanntes Symbol, Größe Ziffern, Hash
# 64 Hex-Zeichen) – ein Name aus der Liste kann nie außerhalb von --out schreiben.
# Schutz des Betriebs – geprüft vor der Liste und vor jeder Datei (Serveruhr): nicht 05:30–09:30 UTC
# (Finalisierung, Importer).
# Exit-Codes: 0 fertig; 1 Fehler (Datei fehlt/abweichend, keine Dateien, Spool-Wurzel fehlt oder unlesbar – auch im
# Trockenlauf); 3 Ruhefenster; 4 ssh-Verbindung abgebrochen (Exit 255 von ssh). Bei 3 und 4 denselben Befehl später
# erneut aufrufen – Fertiges wird übersprungen.
# Für Tests: OF_SPOOL_EXPORT_DIR (Spool-Wurzel auf dem Server), OF_SPOOL_EXPORT_NOW (UTC YYYY-MM-DDTHH:MM statt der
# Serveruhr).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
FROM=${1:-}
TO=${2:-}
USAGE="Verwendung: deploy/spool-export.sh [root@host] VON BIS [--symbol S[,S]] [--out DIR] [--dry-run] [--kbps N] [--pause-ms N]"
[ $# -ge 2 ] && shift 2 || die "$USAGE"
SYMS=BTCUSDT,ETHUSDT
OUT="${OF_RELEASE_DIR:-$HOME/.cache/orderflow-binance}/spool-export"
DRY=0
KBPS=4096
PAUSE_MS=200
while [ $# -gt 0 ]; do
  case "$1" in
    --symbol) SYMS=${2:?}; shift ;;
    --out) OUT=${2:?}; shift ;;
    --dry-run) DRY=1 ;;
    --kbps) KBPS=${2:?}; shift ;;
    --pause-ms) PAUSE_MS=${2:?}; shift ;;
    *) die "unbekanntes Argument: $1" ;;
  esac
  shift
done
day_ok() {
  printf '%s' "$1" | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}$' || return 1
  local r
  r=$(date -u -j -f %Y-%m-%d "$1" +%Y-%m-%d 2>/dev/null || date -u -d "$1" +%Y-%m-%d 2>/dev/null) || return 1
  [ "$r" = "$1" ]
}
day_add() { date -u -j -v"$2"d -f %Y-%m-%d "$1" +%Y-%m-%d 2>/dev/null || date -u -d "$1 $2 day" +%Y-%m-%d; }
for d in "$FROM" "$TO"; do day_ok "$d" || die "kein gültiges Datum YYYY-MM-DD: $d"; done
printf '%s' "$SYMS" | grep -qE '^[A-Z0-9]+(,[A-Z0-9]+)*$' || die "--symbol: S[,S]"
printf '%s' "$KBPS" | grep -qE '^[1-9][0-9]{0,6}$' || die "--kbps: ganze Zahl ≥ 1"
printf '%s' "$PAUSE_MS" | grep -qE '^[0-9]{1,6}$' || die "--pause-ms: ganze Zahl ≥ 0"
ROOT=${OF_SPOOL_EXPORT_DIR:-$SRV_VAR/data/live}
printf '%s' "$ROOT" | grep -qE '^/[A-Za-z0-9_./-]+$' || die "OF_SPOOL_EXPORT_DIR ungültig"
# Uhr: Serveruhr (now) oder für Tests vorgegeben – dann hier fertig ausgerechnet (aktuelle Stunde, vorige Stunde,
# Minute des Tages, Minute der Stunde), damit die Gegenseite kein GNU-date braucht
NOWSPEC=now
if [ -n "${OF_SPOOL_EXPORT_NOW:-}" ]; then
  printf '%s' "$OF_SPOOL_EXPORT_NOW" | grep -qE '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-2][0-9]:[0-5][0-9]$' ||
    die "OF_SPOOL_EXPORT_NOW: YYYY-MM-DDTHH:MM"
  nd=${OF_SPOOL_EXPORT_NOW%T*}
  nhm=${OF_SPOOL_EXPORT_NOW#*T}
  nh=${nhm%:*}
  nm=${nhm#*:}
  if [ "$nh" = 00 ]; then ph="$(day_add "$nd" -1)/23"; else ph="$nd/$(printf '%02d' $((10#$nh - 1)))"; fi
  NOWSPEC="$nd/$nh,$ph,$((10#$nh * 60 + 10#$nm)),$((10#$nm))"
fi

# Liste der Stunden: SYM|TAG|STUNDEN (all, 23, 00)
SPECS=()
IFS=, read -r -a SYMA <<<"$SYMS"
n=0
d=$FROM
while [ "$d" \< "$TO" ] || [ "$d" = "$TO" ]; do
  n=$((n + 1))
  [ "$n" -le 14 ] || die "höchstens 14 Tage je Aufruf"
  d=$(day_add "$d" +1)
done
[ "$n" -gt 0 ] || die "BIS vor VON"
for sym in "${SYMA[@]}"; do
  SPECS+=("$sym|$(day_add "$FROM" -1)|23")
  d=$FROM
  while [ "$d" \< "$TO" ] || [ "$d" = "$TO" ]; do
    SPECS+=("$sym|$d|all")
    d=$(day_add "$d" +1)
  done
  SPECS+=("$sym|$(day_add "$TO" +1)|00")
done

# Gegenseite: Uhr prüfen (Ruhefenster), Dateien auflisten bzw. eine Datei ausgeben. Nur lesend.
# shellcheck disable=SC2016
REMOTE_PRE='
set -euo pipefail
nowspec=$1
if [ "$nowspec" = now ]; then
  cur=$(date -u +%Y-%m-%d/%H)
  prev=$(date -u -d "1 hour ago" +%Y-%m-%d/%H)
  mod=$(( 10#$(date -u +%H) * 60 + 10#$(date -u +%M) ))
  min=$(( 10#$(date -u +%M) ))
else
  cur=${nowspec%%,*}; r=${nowspec#*,}
  prev=${r%%,*}; r=${r#*,}
  mod=${r%%,*}; min=${r#*,}
fi
if [ "$mod" -ge 330 ] && [ "$mod" -lt 570 ]; then echo quiet; exit 3; fi
slow() { if command -v ionice >/dev/null 2>&1; then nice -n 19 ionice -c 3 "$@"; else nice -n 19 "$@"; fi; }
sha() { if command -v sha256sum >/dev/null 2>&1; then slow sha256sum; else slow shasum -a 256; fi; }
okrel() { [[ "$1" =~ ^[A-Z0-9]+/[0-9]{4}-[0-9]{2}-[0-9]{2}/[0-2][0-9]\.(csv\.zst|rest)$ ]]; }
isopen() { # $1 = TAG/HH
  [[ ! "$1" < "$cur" ]] && return 0
  [ "$1" = "$prev" ] && [ "$min" -lt 5 ] && return 0
  return 1
}
'
# shellcheck disable=SC2016
REMOTE_LIST="$REMOTE_PRE"'
root=$2
mode=$3
shift 3
if [ ! -d "$root" ] || [ ! -r "$root" ] || [ ! -x "$root" ]; then echo noroot; exit 6; fi
for spec in "$@"; do
  sym=${spec%%|*}; r=${spec#*|}
  day=${r%%|*}; hours=${r#*|}
  dir="$root/$sym/$day"
  if [ ! -d "$dir" ]; then echo "nodir|$sym/$day"; continue; fi
  for f in "$dir"/[0-2][0-9].csv.zst "$dir"/[0-2][0-9].rest; do
    [ -f "$f" ] || continue
    name=${f##*/}
    hh=${name%%.*}
    [ "$hours" = all ] || [ "$hours" = "$hh" ] || continue
    rel="$sym/$day/$name"
    okrel "$rel" || continue
    if isopen "$day/$hh"; then echo "open|$rel"; continue; fi
    size=$(wc -c < "$f" | tr -d " ")
    if [ "$mode" = sha ]; then h=$(sha < "$f"); h=${h%% *}; else h=-; fi
    echo "file|$rel|$size|$h"
  done
done
echo end
'
# shellcheck disable=SC2016
REMOTE_CAT="$REMOTE_PRE"'
root=$2
rel=$3
mode=$4
okrel "$rel" || { echo badpath >&2; exit 9; }
[ -f "$root/$rel" ] || exit 8
if [ "$mode" = sha ]; then h=$(sha < "$root/$rel"); echo "${h%% *}"; else slow cat "$root/$rel"; fi
'

# Lokale Prüfung jeder Listenzeile: festes Muster, bekanntes Symbol – nie ein Pfad außerhalb von --out
REL_RE='^[A-Z0-9]+/[0-9]{4}-[0-9]{2}-[0-9]{2}/[0-2][0-9]\.(csv\.zst|rest)$'
symok() { case ",$SYMS," in *",${1%%/*},"*) return 0 ;; *) return 1 ;; esac; }
relok() { [[ "$1" =~ $REL_RE ]] && symok "$1"; }
HEX_RE='^[0-9a-f]{64}$'
conn_lost() { warn "ssh-Verbindung abgebrochen (Exit 255) – denselben Befehl später erneut aufrufen (Fertiges bleibt)"; exit 4; }

LMODE=sha
[ "$DRY" = 1 ] && LMODE=size
rc=0
LIST=$(remote "$NOWSPEC" "$ROOT" "$LMODE" "${SPECS[@]}" <<<"$REMOTE_LIST") || rc=$?
case "$rc" in
  0) ;;
  3) warn "Ruhefenster 05:30–09:30 UTC (Finalisierung) – später erneut aufrufen"; exit 3 ;;
  6) die "Spool-Wurzel am Server fehlt oder ist nicht lesbar: $ROOT" ;;
  255) conn_lost ;;
  *) die "Dateiliste auf dem Server fehlgeschlagen (Exit $rc)" ;;
esac
FILES=""
nfiles=0
total=0
ended=0
while IFS= read -r line; do
  [ -n "$line" ] || continue
  [ "$ended" = 0 ] || die "Dateiliste: Zeilen nach dem Ende"
  IFS='|' read -r k a b c extra <<<"$line"
  case "$k" in
    end) [ -z "$a" ] || die "Dateiliste: ungültige Endzeile"; ended=1 ;;
    file)
      [ -z "${extra:-}" ] || die "Dateiliste: ungültige Zeile"
      relok "$a" || die "Dateiliste: ungültiger Dateiname vom Server (abgebrochen)"
      [[ "$b" =~ ^[0-9]{1,12}$ ]] || die "Dateiliste: ungültige Größe für $a"
      if [ "$LMODE" = sha ]; then [[ "$c" =~ $HEX_RE ]] || die "Dateiliste: ungültige Prüfsumme für $a"
      else [ "$c" = - ] || die "Dateiliste: unerwartete Prüfsumme"; fi
      FILES+="$a|$b|$c"$'\n'
      nfiles=$((nfiles + 1))
      total=$((total + 10#$b))
      ;;
    open)
      { [ -z "$b" ] && relok "$a"; } || die "Dateiliste: ungültige Zeile"
      warn "offen (wird gerade geschrieben, ausgelassen): $a" ;;
    nodir)
      { [ -z "$b" ] && [[ "$a" =~ ^[A-Z0-9]+/[0-9]{4}-[0-9]{2}-[0-9]{2}$ ]] && symok "$a"; } || die "Dateiliste: ungültige Zeile"
      warn "kein Spool-Verzeichnis (gelöscht oder nie geschrieben): $a" ;;
    *) die "Dateiliste: unbekannte Zeile vom Server" ;;
  esac
done <<<"$LIST"
[ "$ended" = 1 ] || die "Dateiliste unvollständig"
mb() { awk -v b="$1" 'BEGIN {printf "%.1f MB", b / 1048576}'; }
if [ "$DRY" = 1 ]; then
  printf '%s' "$FILES" | awk -F'|' 'NF >= 3 {printf "%12d  %s\n", $2, $1}'
  [ "$nfiles" -gt 0 ] || die "Trockenlauf: keine Dateien im Zeitraum"
  log "Trockenlauf: $nfiles Dateien, $(mb "$total") (nichts übertragen, nicht gehasht); Ziel wäre $OUT"
  exit 0
fi
[ "$nfiles" -gt 0 ] || die "keine Dateien im Zeitraum"

mkdir -p "$OUT"
CTL=$(mktemp -d "${TMPDIR:-/tmp}/ofb-spool-ssh.XXXXXX")
SSH_OPTS+=(-o ControlMaster=auto -o "ControlPath=$CTL/c" -o ControlPersist=60)
CURTMP=""
cleanup() {
  [ -z "$CURTMP" ] || rm -f "$CURTMP"
  rm -f "$OUT/MANIFEST.server.tmp.$$"
  ssh -o "ControlPath=$CTL/c" -O exit "$DEPLOY_HOST" >/dev/null 2>&1 || true
  rm -rf "$CTL"
}
trap cleanup EXIT
trap 'cleanup; exit 130' INT TERM
# Manifest fortschreiben: Einträge dieses Laufs ersetzen gleichnamige, ältere bleiben
manifest_put() { # stdin: "<sha>  ./<rel>"-Zeilen
  local new="$OUT/MANIFEST.server.tmp.$$"
  {
    cat
    [ ! -f "$OUT/MANIFEST.server" ] || cat "$OUT/MANIFEST.server"
  } | awk '!seen[$2]++' | LC_ALL=C sort -k2,2 > "$new"
  mv "$new" "$OUT/MANIFEST.server"
}
printf '%s' "$FILES" | awk -F'|' 'NF >= 3 {print $3 "  ./" $1}' | manifest_put
log "Export $nfiles Dateien, $(mb "$total"), Symbole $SYMS, $(day_add "$FROM" -1) 23 Uhr … $(day_add "$TO" +1) 00 Uhr → $OUT (nur lesend)"
lsha() { shasum -a 256 "$1" | cut -c1-64; }
throttle() { if command -v pv >/dev/null 2>&1; then pv -q -L "${KBPS}k"; else cat; fi; }
command -v pv >/dev/null 2>&1 || warn "pv nicht installiert – keine Bandbreitengrenze auf dem Mac (nur nice/ionice am Server, Pause ${PAUSE_MS} ms)"

fetch() { # $1 rel → $OUT/$1.tmp; Exit der Gegenseite (3 Ruhefenster, 8 Datei fehlt, 255 ssh)
  local rel=$1 rc=0
  mkdir -p "$OUT/${rel%/*}"
  CURTMP="$OUT/$rel.tmp"
  remote "$NOWSPEC" "$ROOT" "$rel" cat <<<"$REMOTE_CAT" | throttle > "$CURTMP" || rc=$?
  return "$rc"
}
rc=0
done_n=0
skip_n=0
bytes=0
t_all=$(date +%s)
while IFS='|' read -r rel size want; do
  [ -n "$rel" ] || continue
  relok "$rel" || die "interner Fehler: Dateiname"
  if [ -f "$OUT/$rel" ] && [ "$(lsha "$OUT/$rel")" = "$want" ]; then
    skip_n=$((skip_n + 1))
    continue
  fi
  ok=0
  why="Prüfsumme weicht ab"
  for attempt in 1 2; do
    frc=0
    fetch "$rel" || frc=$?
    case "$frc" in
      3) warn "Ruhefenster 05:30–09:30 UTC erreicht – abgebrochen; später erneut aufrufen (Fertiges bleibt)"; exit 3 ;;
      255) conn_lost ;;
      8) why="am Server nicht mehr vorhanden (gelöscht?)"; rm -f "$CURTMP"; CURTMP=""; break ;;
    esac
    if [ "$frc" = 0 ] && [ "$(lsha "$CURTMP")" = "$want" ]; then
      mv "$CURTMP" "$OUT/$rel"
      CURTMP=""
      ok=1
      break
    fi
    rm -f "$CURTMP"
    CURTMP=""
    [ "$attempt" = 1 ] || break
    # Datei hat sich geändert (oder Übertragung gestört): einmal neu hashen und erneut holen
    src=0
    srv=$(remote "$NOWSPEC" "$ROOT" "$rel" sha <<<"$REMOTE_CAT") || src=$?
    case "$src" in
      0) ;;
      3) warn "Ruhefenster 05:30–09:30 UTC erreicht – abgebrochen"; exit 3 ;;
      255) conn_lost ;;
      8) why="am Server nicht mehr vorhanden (gelöscht?)"; break ;;
      *) break ;;
    esac
    [[ "$srv" =~ $HEX_RE ]] || { why="ungültige Prüfsumme vom Server"; break; }
    warn "$rel: Prüfsumme weicht ab – neu gehasht, zweiter Versuch"
    want=$srv
    printf '%s  ./%s\n' "$srv" "$rel" | manifest_put
  done
  if [ "$ok" = 1 ]; then
    done_n=$((done_n + 1))
    bytes=$((bytes + $(wc -c < "$OUT/$rel" | tr -d ' ')))
  else
    warn "$rel: nicht übertragen ($why)"
    rc=1
  fi
  [ "$PAUSE_MS" = 0 ] || sleep "$(awk -v m="$PAUSE_MS" 'BEGIN {printf "%.3f", m / 1000}')"
done <<<"$FILES"
# Gegenprobe: alle Dateien dieses Laufs laut Server-Manifest lokal vorhanden und gleich
while IFS='|' read -r rel _ _; do
  [ -n "$rel" ] || continue
  want=$(awk -v r="./$rel" '$2 == r {print $1}' "$OUT/MANIFEST.server")
  if [ ! -f "$OUT/$rel" ] || [ "$(lsha "$OUT/$rel")" != "$want" ]; then rc=1; fi
done <<<"$FILES"
[ "$rc" = 0 ] || warn "Gegenprobe gegen MANIFEST.server: Abweichungen bzw. fehlende Dateien (siehe oben)"
(cd "$OUT" && find . -type f \( -name '*.csv.zst' -o -name '*.rest' \) -print0 | LC_ALL=C sort -z | xargs -0 shasum -a 256 > SHA256SUMS)
log "fertig in $(($(date +%s) - t_all)) s: $done_n geholt ($(mb "$bytes")), $skip_n schon vorhanden, $(du -sh "$OUT" | cut -f1) in $OUT (Exit $rc)"
exit "$rc"
