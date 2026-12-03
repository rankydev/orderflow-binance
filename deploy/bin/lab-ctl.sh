#!/usr/bin/env bash
# Laborergebnisse auf dem Server (LAB-3b) – Server-Seite, aufgerufen von deploy/lab.sh (Mac) über ssh, als root.
# Installiert von deploy/install-server.sh nach /opt/orderflow-binance/bin/lab-ctl.sh.
#
#   lab-ctl.sh prepare <id>                Upload-Ziel packs/<id>.part anlegen; meldet state|new|inactive|active
#   lab-ctl.sh activate <id> <N> <last>    packs/<id>.part prüfen und aktivieren (s. u.)
#   lab-ctl.sh status                      aktives Paket, Verlauf, Pakete, Prüfung über die API (nur lesend)
#   lab-ctl.sh rollback                    auf das zuletzt erfolgreich aktive frühere Paket zurück (mit Prüfung)
#   lab-ctl.sh off                         current entfernen („Keine Laborergebnisse"); Pakete bleiben
#
# Layout: /var/lib/orderflow-binance/lab/{packs/<id>/, current -> packs/<id> (relativ), history}. `history` hält je
# Zeile „<UTC> active <id>" bzw. „<UTC> off" – nur Pakete, die beide Prüfungen bestanden haben und aktiv waren; nur
# sie kommen für rollback in Frage. Abgewiesene Pakete werden sofort gelöscht.
#
# activate: (1) Dateien: sha256sum -c; jede Datei genau ein Eintrag in SHA256SUMS und umgekehrt; Einträge nur
# `./<pfad>` ohne `..`, ohne absolute Pfade, ohne Steuerzeichen; keine Verweise/Sonderdateien; root, 755/644.
# (2) VOR dem Umschalten Prüfung im API-Container gegen das noch inaktive Verzeichnis (/lab/packs/<id>, read-only
# gemountet): dieselbe Prüfung wie die Seite (apps/api/src/cli/lab-check.ts), N und letzter Kettenhash wie im Manifest.
# (3) atomar umschalten (`ln -sfn packs/<id> current.new && mv -Tf current.new current`). (4) Nachprüfung über die
# laufende API; schlägt sie fehl: zurück auf den vorigen Stand, Paket gelöscht. Liegt packs/<id> schon inaktiv da (Abbruch
# zwischen Umbenennen und Umschalten), wird es durch die neue Übertragung ersetzt und normal fortgesetzt.
# Berührt nur /var/lib/orderflow-binance/lab; kein Neustart, kein nginx, keine Pakete.
set -euo pipefail
LAB=/var/lib/orderflow-binance/lab
API=orderflow-api
ID_RE='^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$'
say() { printf '[lab %s] %s\n' "$(date -u +%H:%M:%S)" "$*" >&2; }
die() {
  say "FEHLER: $*"
  exit 1
}
[ -d "$LAB/packs" ] || die "$LAB/packs fehlt – erst deploy/install-server.sh"
cd "$LAB"

# Sperre gegen gleichzeitige ändernde Läufe (status bleibt frei): flock (util-linux, auf Ubuntu Standard), sonst eine
# mkdir-Sperre, die beim Beenden wieder entfernt wird
lock() {
  if command -v flock >/dev/null 2>&1; then
    exec 9>"$LAB/.lock"
    flock -n 9 || die "lab-ctl.sh läuft schon (Sperre $LAB/.lock) – später erneut versuchen"
  else
    mkdir "$LAB/.lock.d" 2>/dev/null || die "lab-ctl.sh läuft schon (Sperre $LAB/.lock.d) – später erneut versuchen"
    trap 'rmdir "$LAB/.lock.d" 2>/dev/null || true' EXIT
  fi
}
api_running() { [ "$(docker inspect -f '{{.State.Running}}' "$API" 2>/dev/null)" = true ]; }
need_api() {
  api_running || die "API-Container $API läuft nicht – nichts geprüft, nichts umgeschaltet, nichts gelöscht ($1)"
}

now() { date -u +%FT%TZ; }
cur() { { readlink current 2>/dev/null || true; } | sed -n 's#^packs/##p'; }
# Prüfung über die laufende API (fetch im Container): status ok, keine Befunde, N und Hash (optional)
api_check() {
  docker exec "$API" node -e 'const [n,last]=process.argv.slice(1);fetch("http://127.0.0.1:8780/api/v1/lab/results").then(r=>r.json()).then(j=>{const bad=j.integrity.problems.filter(p=>p.level!=="info");const t=j.trials.filter(t=>!t.integrity.ok).length;const ok=j.status==="ok"&&j.integrity.ok&&!bad.length&&t===0&&j.orphans.length===0&&(!n||(String(j.chain.n)===n&&j.chain.last===last));console.log(`lab|api|status|${j.status}|n|${j.chain?j.chain.n:"-"}|problems|${bad.map(p=>p.code).join(",")||"-"}|trials_bad|${t}|ok|${ok}`);process.exit(ok?0:1)},e=>{console.log("lab|api|error|"+e.message);process.exit(1)})' "$@" </dev/null
}
# dieselbe Prüfung gegen ein (noch inaktives) Verzeichnis im Mount
dir_check() { # $1 = id, $2 = N, $3 = last
  docker exec "$API" node apps/api/src/cli/lab-check.ts "/lab/packs/$1" "${2:-}" "${3:-}" </dev/null
}
switch_to() { # $1 = id oder leer (= aus)
  if [ -n "$1" ]; then
    ln -sfn "packs/$1" current.new && mv -Tf current.new current
  else
    rm -f current
  fi
}
# Dateien eines Paketverzeichnisses prüfen (Mengenvergleich, Pfadregeln, Prüfsummen, Dateitypen)
files_check() { # $1 = Verzeichnis
  local d=$1 listed present
  [ -f "$d/SHA256SUMS" ] && [ -f "$d/MANIFEST.json" ] || return 1
  # nur „<64 hex>  ./<pfad>" mit erlaubten Zeichen, kein .. als Pfadteil
  if LC_ALL=C grep -vE '^[0-9a-f]{64}  \./[A-Za-z0-9._/-]+$' "$d/SHA256SUMS" | grep -q .; then
    say "SHA256SUMS enthält ungültige Zeilen"
    return 1
  fi
  if grep -qE '(^|/)\.\.(/|$)' <(sed 's/^[0-9a-f]*  \.\///' "$d/SHA256SUMS"); then
    say "SHA256SUMS enthält .."
    return 1
  fi
  [ -z "$(cd "$d" && find . ! -type f ! -type d)" ] || {
    say "Verweise oder Sonderdateien im Paket"
    return 1
  }
  listed=$(sed 's/^[0-9a-f]*  \.\///' "$d/SHA256SUMS" | LC_ALL=C sort)
  present=$(cd "$d" && find . -type f ! -path ./SHA256SUMS | sed 's#^\./##' | LC_ALL=C sort)
  [ "$listed" = "$present" ] || {
    say "Dateien und Einträge in SHA256SUMS sind nicht dieselbe Menge"
    return 1
  }
  [ "$(printf '%s\n' "$listed" | uniq -d | grep -c .)" = 0 ] || {
    say "doppelte Einträge in SHA256SUMS"
    return 1
  }
  (cd "$d" && sha256sum --quiet --strict -c SHA256SUMS) || {
    say "Prüfsummen falsch"
    return 1
  }
}
# die letzten 3 erfolgreich aktiven Pakete behalten (laut history), dazu das aktive; alles andere unter packs/ weg
cleanup() {
  local keep d
  keep=$(grep -E ' active ' history 2>/dev/null | awk '{print $3}' | tac | awk '!s[$0]++' | head -3)
  for d in $(ls -1 packs); do
    # liegengebliebene Upload-Ziele (prepare ohne activate) gehören zu keinem Paket
    if [[ $d == *.part ]] && [[ ${d%.part} =~ $ID_RE ]]; then
      rm -rf -- "packs/$d"
      continue
    fi
    [[ $d =~ $ID_RE ]] || continue
    if ! grep -qx "$d" <<<"$keep" && [ "$d" != "$(cur)" ]; then
      rm -rf -- "packs/$d"
      say "entfernt: $d"
    fi
  done
}

sub=${1:-}
shift || true
case "$sub" in
  prepare | activate | rollback | off) lock ;;
esac
case "$sub" in
  prepare)
    ID=${1:-}
    [[ $ID =~ $ID_RE ]] || die "ungültige Paket-ID"
    if [ "$(cur)" = "$ID" ]; then
      echo "state|active"
      exit 0
    fi
    rm -rf -- "packs/$ID.part"
    mkdir -p "packs/$ID.part"
    if [ -d "packs/$ID" ]; then echo "state|inactive"; else echo "state|new"; fi
    ;;
  activate)
    ID=${1:-} N=${2:-} LAST=${3:-}
    [[ $ID =~ $ID_RE ]] || die "ungültige Paket-ID"
    [[ $N =~ ^[0-9]+$ ]] && [[ $LAST =~ ^[0-9a-f]{64}$ ]] || die "N/Kettenhash ungültig"
    [ "$(cur)" != "$ID" ] || die "Paket $ID ist schon aktiv"
    P="packs/$ID.part"
    [ -d "$P" ] || die "$P fehlt (zuerst prepare + Upload)"
    files_check "$P" || {
      rm -rf -- "$P"
      die "Paket abgewiesen (Dateien) – gelöscht"
    }
    need_api "das Upload-Ziel $P bleibt; denselben push wiederholen, wenn die API läuft"
    chown -R root:root "$P"
    find "$P" -type d -exec chmod 755 {} +
    find "$P" -type f -exec chmod 644 {} +
    # eine inaktiv liegengebliebene frühere Übertragung derselben ID ersetzen (Fortsetzen statt Verweigern)
    [ ! -d "packs/$ID" ] || {
      rm -rf -- "packs/$ID"
      say "inaktive frühere Übertragung von $ID ersetzt"
    }
    mv -T "$P" "packs/$ID"
    if ! dir_check "$ID" "$N" "$LAST"; then
      rm -rf -- "packs/$ID"
      die "Paket abgewiesen (Prüfung im API-Container vor dem Umschalten) – gelöscht, nichts umgeschaltet"
    fi
    PREV=$(cur)
    switch_to "$ID"
    say "current → packs/$ID (vorher: ${PREV:-keins})"
    if ! api_check "$N" "$LAST"; then
      switch_to "$PREV"
      # ein früher schon erfolgreich aktives Paket bleibt als Rückweg-Ziel liegen, ein neues wird gelöscht
      if grep -qE " active $ID\$" history 2>/dev/null; then
        die "Nachprüfung über die API fehlgeschlagen – zurück auf ${PREV:-keins} (Paket bleibt, war früher gut)"
      fi
      rm -rf -- "packs/$ID"
      die "Nachprüfung über die API fehlgeschlagen – zurück auf ${PREV:-keins}, Paket gelöscht"
    fi
    printf '%s active %s\n' "$(now)" "$ID" >>history
    cleanup
    say "Paket $ID aktiv"
    ;;
  rollback)
    CUR=$(cur)
    # zuletzt erfolgreich aktives Paket vor dem jetzigen (nach off: das vor off aktive), das noch vorhanden ist
    TARGET=$(grep -E ' active ' history 2>/dev/null | awk '{print $3}' | tac | awk -v c="$CUR" '$0 != c' |
      while read -r x; do [[ $x =~ $ID_RE ]] && [ -d "packs/$x" ] && { echo "$x"; break; }; done || true)
    [ -n "$TARGET" ] || die "kein früher erfolgreich aktives Paket vorhanden"
    need_api "current bleibt ${CUR:-leer}"
    dir_check "$TARGET" || die "Ziel $TARGET besteht die Prüfung nicht – nichts umgeschaltet"
    switch_to "$TARGET"
    say "current → packs/$TARGET (vorher: ${CUR:-keins})"
    if ! api_check; then
      switch_to "$CUR"
      die "Nachprüfung über die API fehlgeschlagen – zurück auf ${CUR:-keins}"
    fi
    printf '%s active %s\n' "$(now)" "$TARGET" >>history
    say "Rollback auf $TARGET"
    ;;
  off)
    switch_to ""
    printf '%s off\n' "$(now)" >>history
    say "current entfernt – /api/v1/lab/results meldet status none"
    ;;
  status)
    printf 'current|%s\n' "$(cur || true)"
    tail -n 10 history 2>/dev/null | sed 's/^/history|/' || true
    ls -1 packs | sed 's/^/pack|/'
    api_check || true
    ;;
  *) die "Unterbefehl: prepare|activate|status|rollback|off" ;;
esac
