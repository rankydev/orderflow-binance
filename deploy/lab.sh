#!/usr/bin/env bash
# Laborergebnisse (Setup-Labor, LAB-3b) auf den Server bringen bzw. umschalten – Mac-Seite, nach dem Muster der
# übrigen deploy-Skripte (lib.sh: Host aus Argument oder deploy/.env.deploy, remote() per ssh). Die Arbeit auf dem
# Server macht /opt/orderflow-binance/bin/lab-ctl.sh (deploy/bin/lab-ctl.sh, installiert von install-server.sh).
#
#   deploy/lab.sh [root@host] push <paket-verzeichnis>   Paket (npm run lab:pack) lokal prüfen, übertragen, auf dem
#                                                       Server prüfen (Dateien, dann im API-Container VOR dem
#                                                       Umschalten), atomar umschalten, über die API nachprüfen;
#                                                       abgewiesene Pakete werden gelöscht, bei Fehler bleibt bzw.
#                                                       kommt der vorige Stand
#   deploy/lab.sh [root@host] status                    aktives Paket, Verlauf, Pakete, Antwort der API (nur lesend)
#   deploy/lab.sh [root@host] rollback                  auf das zuletzt erfolgreich aktive frühere Paket (mit Prüfung;
#                                                       nach off: das vor off aktive)
#   deploy/lab.sh [root@host] off                       Seite zeigt „Keine Laborergebnisse" (Pakete bleiben)
#
# Ein abgebrochener push (z. B. Verbindung weg) wird mit demselben Befehl wiederholt: eine inaktiv liegengebliebene
# Übertragung derselben ID wird ersetzt und fortgesetzt; ist das Paket schon aktiv, endet push ohne Änderung.
# Berührt auf dem Server nur /var/lib/orderflow-binance/lab; kein Container-Neustart, kein nginx, keine Pakete.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
sub=${1:?Unterbefehl fehlt (push <paket>|status|rollback|off)}
shift
CTL="$SRV_ROOT/bin/lab-ctl.sh"

ctl() { # lab-ctl.sh auf dem Server mit Argumenten
  remote "$CTL" "$@" <<'EOF'
set -euo pipefail
ctl=$1
shift
[ -x "$ctl" ] || { echo "$ctl fehlt – erst deploy/install-server.sh" >&2; exit 1; }
"$ctl" "$@"
EOF
}

# lokale Prüfung eines Paketverzeichnisses (wie lab-ctl.sh files_check, mit macOS-Werkzeugen)
local_check() {
  local d=$1 listed present
  [ -f "$d/SHA256SUMS" ] && [ -f "$d/MANIFEST.json" ] || die "SHA256SUMS/MANIFEST.json fehlen in $d"
  if LC_ALL=C grep -vE '^[0-9a-f]{64}  \./[A-Za-z0-9._/-]+$' "$d/SHA256SUMS" | grep -q .; then die "SHA256SUMS enthält ungültige Zeilen"; fi
  if sed 's/^[0-9a-f]*  \.\///' "$d/SHA256SUMS" | grep -qE '(^|/)\.\.(/|$)'; then die "SHA256SUMS enthält .."; fi
  [ -z "$(cd "$d" && find . ! -type f ! -type d)" ] || die "Paket enthält Verweise oder Sonderdateien"
  listed=$(sed 's/^[0-9a-f]*  \.\///' "$d/SHA256SUMS" | LC_ALL=C sort)
  present=$(cd "$d" && find . -type f ! -path ./SHA256SUMS | sed 's#^\./##' | LC_ALL=C sort)
  [ "$listed" = "$present" ] || die "Dateien und Einträge in SHA256SUMS sind nicht dieselbe Menge"
  [ -z "$(printf '%s\n' "$listed" | uniq -d)" ] || die "doppelte Einträge in SHA256SUMS"
  (cd "$d" && shasum -a 256 -c --quiet SHA256SUMS) || die "lokale Prüfsummen falsch"
}

case "$sub" in
  push)
    PACK=${1:?Paket-Verzeichnis fehlt (Ausgabe von npm run lab:pack)}
    PACK=$(cd "$PACK" && pwd)
    NAME=$(basename "$PACK")
    ID=${NAME#lab-pack-}
    grep -qE '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$' <<<"$ID" || die "kein Paket-Verzeichnis: $NAME (erwartet lab-pack-<id>)"
    local_check "$PACK"
    grep -q '"format": "ofb-lab-pack"' "$PACK/MANIFEST.json" || die "MANIFEST.json ist kein Labor-Paket"
    N=$(sed -n 's/^    "n": \([0-9]*\),*$/\1/p' "$PACK/MANIFEST.json" | head -1)
    LAST=$(sed -n 's/^    "last": "\([0-9a-f]\{64\}\)".*$/\1/p' "$PACK/MANIFEST.json" | head -1)
    LOCKED=$(sed -n 's/^  "lockedContent": "\([a-z-]*\)".*$/\1/p' "$PACK/MANIFEST.json")
    [ -n "$N" ] && [ -n "$LAST" ] && [ -n "$LOCKED" ] || die "MANIFEST.json unvollständig (n/last/lockedContent)"
    log "Paket $ID: N = $N, Kettenkopf ${LAST:0:12}…, gesperrter Zeitraum: $LOCKED, $(du -sh "$PACK" | cut -f1)"
    [ "$LOCKED" = none ] || confirm "Das Paket enthält geöffnete Ergebnisse des gesperrten Zeitraums (laut Kette geöffnet). Trotzdem veröffentlichen?"
    state=$(ctl prepare "$ID" | sed -n 's/^state|//p')
    case "$state" in
      active)
        log "Paket $ID ist bereits aktiv – nichts zu tun"
        exit 0
        ;;
      inactive) warn "Paket $ID liegt inaktiv auf dem Server (früherer Abbruch) – wird ersetzt und fortgesetzt" ;;
      new) ;;
      *) die "Server meldet keinen Zustand für $ID" ;;
    esac
    log "Upload nach $SRV_VAR/lab/packs/$ID.part"
    rsync -a --no-links -e "ssh ${SSH_OPTS[*]}" "$PACK/" "$DEPLOY_HOST:$SRV_VAR/lab/packs/$ID.part/"
    ctl activate "$ID" "$N" "$LAST"
    ;;
  status) ctl status ;;
  rollback) ctl rollback ;;
  off)
    confirm "Laborseite auf dem Server leeren (current entfernen; Pakete bleiben)?"
    ctl off
    ;;
  *) die "unbekannter Unterbefehl: $sub" ;;
esac
log "fertig"
