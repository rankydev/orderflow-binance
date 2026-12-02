#!/usr/bin/env bash
# Setup-Labor LAB-2a, Gleichheit Rohdatei ↔ DB, Weg (a) (KONZEPT-DAILY-BIAS §5.2, §10): lädt die Gleichheitstage
# mit dem unveränderten Importer in eine Wegwerf-DB (scripts/test-db-throwaway.sh: eigener Container, danach
# samt Volume entfernt) und vergleicht fp_1d_b100/bar_1d mit der Forschungsbasis (research equality --db).
# Liest die Rohdateien nur; schreibt nichts außer in die Wegwerf-DB.
#   scripts/lab-equality-throwaway.sh <data-dir mit raw/binance-vision> [<research-dir, Standard data/research>]
set -euo pipefail
RAW=${1:?data-dir mit raw/binance-vision angeben}
OUT=${2:-data/research}
cd "$(dirname "$0")/.."
exec scripts/test-db-throwaway.sh bash -c '
set -euo pipefail
RAW=$1 OUT=$2
node packages/db/src/cli.ts up >/dev/null
imp() { node apps/importer/src/main.ts import --symbol "$1" --from "$2" --to "$3" --db --backfill --data-dir "$RAW" --quiet; }
for s in BTCUSDT ETHUSDT; do
  imp $s 2026-06-10 2026-06-10
  imp $s 2026-06-30 2026-07-01
  imp $s 2026-08-15 2026-08-15
  imp $s 2026-08-31 2026-09-01
  imp $s 2026-10-26 2026-10-26
  imp $s 2026-11-21 2026-11-21
done
imp BTCUSDT 2026-10-30 2026-11-01
imp ETHUSDT 2026-10-31 2026-11-01
node apps/research/src/main.ts equality --db --out "$OUT"
' lab-equality "$RAW" "$OUT"
