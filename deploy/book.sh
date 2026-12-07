#!/usr/bin/env bash
# Mac-Seite des Orderbuch-Recorders: ruft /opt/orderflow-binance/bin/book-ctl.sh auf dem Server auf
# (Unterbefehle und welche davon schreiben: siehe dort bzw. RUNBOOK.md, „Release Book-Recorder").
#
#   deploy/book.sh [root@host] start [MIN] | stop | health | live | recompress [--apply] | verify FROM TO [SYM]
#   deploy/book.sh [root@host] report <name>   → Bericht nach $OF_RELEASE_DIR/state/book-<name>.txt
#   Open Interest (oi-recorder, Etappe B2a): oi-start [MIN] | oi-stop | oi-health | oi-report | oi-import FROM TO [SYM]
#   Refill R1 (refill-batch): refill-status [TAGE] | refill-check | refill-rv | refill-measure TAG [SYM] |
#                             refill-day TAG [SYM] [--force] [--allow-degrade] |
#                             refill-backfill VON BIS [SYM] [--redo] [--force] [--allow-degrade] |
#                             refill-cand [VON BIS] [SYM] [--all] [--force] | refill-stop
#   Funding (funding-recorder, LAB-1): funding-start [MIN] | funding-stop | funding-health | funding-report |
#                                      funding-import FROM TO [SYM]   (FROM/TO YYYY-MM)
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
sub=${1:?Unterbefehl fehlt (start|stop|health|live|report|recompress|verify|oi-start|oi-stop|oi-health|oi-report|oi-import|funding-start|funding-stop|funding-health|funding-report|funding-import|refill-status|refill-check|refill-rv|refill-measure|refill-day|refill-backfill|refill-cand|refill-stop)}
shift
if [ "$sub" = report ]; then
  name=${1:?report braucht einen Namen, z. B. nach-start}
  STATE="${OF_RELEASE_DIR:-$HOME/.cache/orderflow-binance}/state"
  mkdir -p "$STATE"
  out="$STATE/book-$name.txt"
  remote <<'EOF' > "$out"
set -euo pipefail
/opt/orderflow-binance/bin/book-ctl.sh report
EOF
  log "Bericht → $out ($(wc -l < "$out") Zeilen)"
  grep -E '^(status|gap_open|size|retention|mem)\|' "$out" >&2 || true
  exit 0
fi
# OF_ALLOW_DB_RECREATE=1 (Notweg der DB-Sperre, db-ctl.sh guard) wird an den Server durchgereicht
remote "${OF_ALLOW_DB_RECREATE:-0}" "$sub" "$@" <<'EOF'
set -euo pipefail
allow=$1
shift
OF_ALLOW_DB_RECREATE=$allow /opt/orderflow-binance/bin/book-ctl.sh "$@"
EOF
