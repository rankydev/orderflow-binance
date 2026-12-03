#!/usr/bin/env bash
# Mac-Hilfe für Befehle, die den Server berühren (Rollout-Plan): führt den Befehl aus, maskiert in seiner Ausgabe
# (stdout und stderr zusammen) IPv4- und IPv6-Adressen als <ip> und den Ziel-Host aus deploy/.env.deploy als <host>,
# zeigt sie an und hängt sie an eine Protokolldatei an. Der Exit-Code ist der des Befehls (unabhängig von der
# aufrufenden Shell, bash oder zsh). Eingaben (Rückfragen wie in release.sh) gehen unverändert an den Befehl; eine
# Rückfrage ohne Zeilenende erscheint nach 0,3 s Ruhe.
#
#   deploy/bin/mask.sh <protokolldatei> <befehl> [argumente…]
#
# IPv4 nur mit genau vier Oktetten 0–255 (Versionsnummern wie 1.2.3 bleiben); IPv6 als volle acht Gruppen oder mit
# „::" (Uhrzeiten wie 12:00:00 und Hashes bleiben). OF_MASK_HOST überschreibt den Host (für Tests).
set -uo pipefail
[ $# -ge 2 ] || {
  echo "Verwendung: deploy/bin/mask.sh <protokolldatei> <befehl> [argumente…]" >&2
  exit 2
}
LOG=$1
shift
HOST=${OF_MASK_HOST-}
if [ -z "${OF_MASK_HOST+x}" ]; then
  ENVF="$(cd "$(dirname "$0")/.." && pwd)/.env.deploy"
  [ -f "$ENVF" ] && HOST=$(sed -n 's/^OF_DEPLOY_HOST=//p' "$ENVF" | head -1 | tr -d "\"' " | sed 's/^.*@//')
fi
mkdir -p "$(dirname "$LOG")"
"$@" 2>&1 | MASK_HOST="$HOST" perl -e '
  use strict; use warnings; use IO::Select;
  $| = 1;
  my $host = $ENV{MASK_HOST} // "";
  my $o = qr/(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)/;
  my $h = qr/[0-9A-Fa-f]{1,4}/;
  sub mask {
    my ($s) = @_;
    $s =~ s/\Q$host\E/<host>/g if length($host) >= 3;
    $s =~ s/(?<![\d.])$o\.$o\.$o\.$o(?![\d.]*\d)/<ip>/g;
    $s =~ s/(?<![0-9A-Fa-f:])(?:(?:$h:){7}$h|(?:$h:){0,6}$h?::(?:$h:){0,6}$h?)(?![0-9A-Fa-f:])/<ip>/g;
    return $s;
  }
  my $sel = IO::Select->new(\*STDIN);
  my $buf = "";
  while (1) {
    if (!$sel->can_read(length($buf) ? 0.3 : undef)) {
      print mask($buf); $buf = ""; next;
    }
    my $n = sysread(STDIN, my $chunk, 65536);
    last if !$n;
    $buf .= $chunk;
    while ($buf =~ s/^([^\n]*\n)//) { print mask($1); }
  }
  print mask($buf) if length $buf;
' | tee -a "$LOG"
exit "${PIPESTATUS[0]}"
