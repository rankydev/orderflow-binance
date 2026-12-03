#!/usr/bin/env bash
# Laborergebnisse (Setup-Labor, LAB-3b) auf den Server bringen bzw. umschalten – Mac-Seite, nach dem Muster der
# übrigen deploy-Skripte (lib.sh: Host aus Argument oder deploy/.env.deploy, remote() per ssh).
#
#   deploy/lab.sh [root@host] push <paket-verzeichnis>   Paket (npm run lab:pack) übertragen, auf dem Server prüfen
#                                                       (sha256sum -c, keine Symlinks, Manifest), atomar umschalten,
#                                                       über die laufende API prüfen; bei Fehler zurückschalten
#   deploy/lab.sh [root@host] status                    aktives Paket, vorhandene Pakete, Antwort der API (nur lesend)
#   deploy/lab.sh [root@host] rollback                  auf das vorige Paket umschalten (mit Prüfung)
#   deploy/lab.sh [root@host] off                       Seite zeigt „Keine Laborergebnisse" (Symlink entfernt,
#                                                       Pakete bleiben; wieder an: rollback bzw. push)
#
# Server-Layout: /var/lib/orderflow-binance/lab/packs/<id>/ (root, Verzeichnisse 755, Dateien 644) und der RELATIVE
# Symlink /var/lib/orderflow-binance/lab/current → packs/<id>. Der api-Dienst mountet …/lab read-only nach /lab
# (compose.prod.yml, OF_LAB_DIR=/lab/current); ein relatives Ziel bleibt im Container gültig, ein absolutes nicht.
# Umschalten = `ln -sfn packs/<id> current.new && mv -Tf current.new current` (atomar); die API liest beim nächsten
# Aufruf den neuen Stand (Datei-Stempel), ohne Neustart. Es bleiben die letzten 3 Pakete (nie das aktive).
# Berührt nichts außer /var/lib/orderflow-binance/lab; kein Container-Neustart, kein nginx, keine Pakete.
set -euo pipefail
. "$(dirname "$0")/lib.sh"
resolve_host "${1:-}"
[ "$SHIFTED" = 1 ] && shift
sub=${1:?Unterbefehl fehlt (push <paket>|status|rollback|off)}
shift
# OF_DEPLOY_LAB_DIR nur für den lokalen Trockenlauf (Verzeichnis statt /var/lib/orderflow-binance/lab)
LAB="${OF_DEPLOY_LAB_DIR:-$SRV_VAR/lab}"

# Prüfung über die laufende API (im Container, kein node auf dem Host nötig): status ok, Integrität ohne Fehler,
# N und letzter Kettenhash wie im Manifest (leer = nur status/Integrität)
CHECK_JS='const [n,last]=process.argv.slice(1);fetch("http://127.0.0.1:8780/api/v1/lab/results").then(r=>r.json()).then(j=>{const bad=j.integrity.problems.filter(p=>p.level!=="info");const t=j.trials.filter(t=>!t.integrity.ok).length;const ok=j.status==="ok"&&j.integrity.ok&&!bad.length&&t===0&&(!n||(String(j.chain.n)===n&&j.chain.last===last));console.log(`lab|status|${j.status}|n|${j.chain?j.chain.n:"-"}|unlocks|${j.chain?j.chain.unlocksUsed:"-"}|problems|${bad.map(p=>p.code).join(",")||"-"}|trials_bad|${t}|ok|${ok}`);process.exit(ok?0:1)},e=>{console.log("lab|error|"+e.message);process.exit(1)})'

case "$sub" in
  push)
    PACK=${1:?Paket-Verzeichnis fehlt (Ausgabe von npm run lab:pack)}
    PACK=$(cd "$PACK" && pwd)
    NAME=$(basename "$PACK")
    ID=${NAME#lab-pack-}
    grep -qE '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$' <<<"$ID" || die "kein Paket-Verzeichnis: $NAME (erwartet lab-pack-<id>)"
    [ -f "$PACK/SHA256SUMS" ] && [ -f "$PACK/MANIFEST.json" ] || die "SHA256SUMS/MANIFEST.json fehlen in $PACK"
    (cd "$PACK" && shasum -a 256 -c --quiet SHA256SUMS) || die "lokale Prüfsummen falsch"
    [ -z "$(find "$PACK" -type l)" ] || die "Paket enthält symbolische Verweise"
    # jede Datei steht in SHA256SUMS (nichts Zusätzliches)
    n_files=$(cd "$PACK" && find . -type f ! -name SHA256SUMS | wc -l | tr -d ' ')
    n_sums=$(grep -c . "$PACK/SHA256SUMS")
    [ "$n_files" = "$n_sums" ] || die "Paket enthält Dateien ohne Prüfsumme ($n_files ≠ $n_sums)"
    grep -q '"format": "ofb-lab-pack"' "$PACK/MANIFEST.json" || die "MANIFEST.json ist kein Labor-Paket"
    N=$(sed -n 's/^    "n": \([0-9]*\),*$/\1/p' "$PACK/MANIFEST.json" | head -1)
    LAST=$(sed -n 's/^    "last": "\([0-9a-f]\{64\}\)".*$/\1/p' "$PACK/MANIFEST.json" | head -1)
    LOCKED=$(sed -n 's/^  "lockedContent": "\([a-z-]*\)".*$/\1/p' "$PACK/MANIFEST.json")
    [ -n "$N" ] && [ -n "$LAST" ] && [ -n "$LOCKED" ] || die "MANIFEST.json unvollständig (n/last/lockedContent)"
    log "Paket $ID: N = $N, Kettenkopf ${LAST:0:12}…, gesperrter Zeitraum: $LOCKED, $(du -sh "$PACK" | cut -f1)"
    [ "$LOCKED" = none ] || confirm "Das Paket enthält geöffnete Ergebnisse des gesperrten Zeitraums (laut Kette geöffnet). Trotzdem veröffentlichen?"
    remote "$LAB" "$ID" <<'EOF'
set -euo pipefail
LAB=$1 ID=$2
[ -d "$LAB/packs" ] || { echo "$LAB/packs fehlt – erst deploy/install-server.sh" >&2; exit 1; }
[ ! -e "$LAB/packs/$ID" ] || { echo "Paket $ID liegt schon auf dem Server" >&2; exit 1; }
rm -rf -- "$LAB/packs/$ID.part"
mkdir -p "$LAB/packs/$ID.part"
EOF
    log "Upload nach $LAB/packs/$ID.part"
    rsync -a --no-links -e "ssh ${SSH_OPTS[*]}" "$PACK/" "$DEPLOY_HOST:$LAB/packs/$ID.part/"
    remote "$LAB" "$ID" "$N" "$LAST" "$CHECK_JS" <<'EOF'
set -euo pipefail
LAB=$1 ID=$2 N=$3 LAST=$4 JS=$5
say() { printf '[lab %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
P="$LAB/packs/$ID.part"
cd "$P"
sha256sum --quiet -c SHA256SUMS || { say "Prüfsummen auf dem Server falsch – Abbruch"; rm -rf -- "$P"; exit 1; }
[ -z "$(find . -type l -o ! -type f ! -type d)" ] || { say "Paket enthält Verweise/Sonderdateien – Abbruch"; rm -rf -- "$P"; exit 1; }
[ "$(find . -type f ! -name SHA256SUMS | wc -l)" = "$(grep -c . SHA256SUMS)" ] || { say "Dateien ohne Prüfsumme – Abbruch"; rm -rf -- "$P"; exit 1; }
chown -R root:root .
find . -type d -exec chmod 755 {} +
find . -type f -exec chmod 644 {} +
cd "$LAB"
mv -T "packs/$ID.part" "packs/$ID"
PREV=$(readlink current 2>/dev/null || true)
ln -sfn "packs/$ID" current.new && mv -Tf current.new current
say "current → $(readlink current) (vorher: ${PREV:-keins})"
if ! docker exec orderflow-api node -e "$JS" "$N" "$LAST" </dev/null; then
  say "Prüfung über die API fehlgeschlagen – zurück auf ${PREV:-keins}"
  if [ -n "$PREV" ]; then ln -sfn "$PREV" current.new && mv -Tf current.new current; else rm -f current; fi
  exit 1
fi
# Aufräumen: die letzten 3 Pakete behalten, nie das aktive
keep=$(ls -1 packs | grep -E '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$' | sort | tail -3)
for d in $(ls -1 packs | grep -E '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$'); do
  if ! grep -qx "$d" <<<"$keep" && [ "packs/$d" != "$(readlink current)" ]; then rm -rf -- "packs/$d"; say "entfernt: $d"; fi
done
say "Paket $ID aktiv"
EOF
    ;;
  status)
    remote "$LAB" "$CHECK_JS" <<'EOF'
set -uo pipefail
LAB=$1 JS=$2
printf 'current|%s\n' "$(readlink "$LAB/current" 2>/dev/null || echo none)"
ls -1 "$LAB/packs" 2>/dev/null | sed 's/^/pack|/'
docker exec orderflow-api node -e "$JS" </dev/null || true
EOF
    ;;
  rollback)
    remote "$LAB" "$CHECK_JS" <<'EOF'
set -euo pipefail
LAB=$1 JS=$2
cd "$LAB"
CUR=$(readlink current 2>/dev/null || true)
PREV=$(ls -1 packs | grep -E '^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$' | sort | awk -v cur="${CUR#packs/}" 'cur == "" || $0 < cur' | tail -1)
[ -n "$PREV" ] || { echo "kein älteres Paket" >&2; exit 1; }
ln -sfn "packs/$PREV" current.new && mv -Tf current.new current
echo "current → packs/$PREV (vorher: ${CUR:-keins})" >&2
docker exec orderflow-api node -e "$JS" </dev/null
EOF
    ;;
  off)
    confirm "Laborseite auf dem Server leeren (Symlink current entfernen; Pakete bleiben)?"
    remote "$LAB" <<'EOF'
set -euo pipefail
rm -f -- "$1/current"
echo "current entfernt – /api/v1/lab/results meldet status none" >&2
EOF
    ;;
  *) die "unbekannter Unterbefehl: $sub" ;;
esac
log "fertig"
