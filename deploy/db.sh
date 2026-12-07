#!/usr/bin/env bash
# Mac-Seite des Datenbank-Containers: ruft /opt/orderflow-binance/bin/db-ctl.sh auf dem Server auf
# (Unterbefehle, Vorbedingungen und Exit-Codes siehe dort bzw. RUNBOOK.md, „DB-Limits anheben").
#
#   deploy/db.sh [root@host] show                         [liest]    Soll/Ist der db-Konfiguration, Limits, Einstellungen
#   deploy/db.sh [root@host] check [--ignore-window]      [liest]    dazu die Vorbedingungen für apply
#   deploy/db.sh [root@host] apply [--ignore-window]      [schreibt] DB geordnet neu erstellen (≈ 1–2 min Ausfall) bzw.
#                                                                    Endzustand nachprüfen; läuft am Server abgekoppelt
#   deploy/db.sh [root@host] log                          [liest]    Ergebnis und Log des letzten apply
#
# Exit 255 = SSH-Verbindung verloren, Exit 5 = Verfolgen nach 30 min beendet: apply läuft am Server weiter → deploy/db.sh log bzw. erneut deploy/db.sh apply
# (verfolgt einen laufenden Lauf oder prüft den Endzustand nach). compose.prod.yml und bin/db-ctl.sh überträgt nur
# deploy/install-server.sh (erstellt eine laufende DB nicht neu).
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
sub=${1:?Unterbefehl fehlt (show|check|apply|log)}
shift
case "$sub" in
  show | check | log) ;;
  apply) confirm "DB-Container auf dem Server neu erstellen bzw. nachprüfen (Ausfall der DB ≈ 1–2 min, falls die Konfiguration abweicht)?" ;;
  *) die "unbekannter Unterbefehl: $sub (show|check|apply|log)" ;;
esac
rc=0
remote "$sub" "$@" <<'EOF' || rc=$?
set -euo pipefail
/opt/orderflow-binance/bin/db-ctl.sh "$@"
EOF
[ "$rc" != 255 ] && [ "$rc" != 5 ] || warn "Verbindung verloren bzw. Verfolgen beendet – ein apply läuft am Server weiter: deploy/db.sh log, danach ggf. deploy/db.sh apply (prüft nach)"
exit "$rc"
