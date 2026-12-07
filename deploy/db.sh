#!/usr/bin/env bash
# Mac-Seite des Datenbank-Containers: ruft /opt/orderflow-binance/bin/db-ctl.sh auf dem Server auf
# (Unterbefehle, Vorbedingungen und Exit-Codes siehe dort bzw. RUNBOOK.md, „DB-Limits anheben").
#
#   deploy/db.sh [root@host] show                         [liest]    Soll/Ist der db-Konfiguration, Limits, Einstellungen
#   deploy/db.sh [root@host] check [--ignore-window]      [liest]    dazu die Vorbedingungen für apply
#   deploy/db.sh [root@host] apply [--ignore-window]      [schreibt] DB geordnet neu erstellen (≈ 1–2 min Ausfall)
#
# compose.prod.yml und bin/db-ctl.sh überträgt nur deploy/install-server.sh (erstellt eine laufende DB nicht neu).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
sub=${1:?Unterbefehl fehlt (show|check|apply)}
shift
case "$sub" in
  show | check) ;;
  apply) confirm "DB-Container auf dem Server neu erstellen (Ausfall der DB ≈ 1–2 min)?" ;;
  *) die "unbekannter Unterbefehl: $sub (show|check|apply)" ;;
esac
remote "$sub" "$@" <<'EOF'
set -euo pipefail
/opt/orderflow-binance/bin/db-ctl.sh "$@"
EOF
