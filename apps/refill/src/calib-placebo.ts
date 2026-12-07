// Placebo der Kalibrierung R2 (Dokument §7.6): rein synthetische Irrfahrt-Tage durch den ECHTEN Ablauf
// (evaluateSymDay: Ereignisbildung, Rollen, Entclusterung, Zielgröße, Kontrollen A und B, Zählung). „Nachschub" wird
// zufällig zugeteilt – absichtlich abhängig vom Startabstand (Fall „Kurs steht bei Messbeginn schon auf der
// Halte-Seite" wird eher Refill-Ereignis), wie es auf echten Daten zu sehen war. Ohne Vorhersagekraft müssen Δ_A und
// Δ_B je Horizont bei 0 liegen; eine Abweichung ist eine Verzerrung der Methode.
import {
  blocksOfDays,
  buildEvents,
  CALIB,
  calibCells,
  compare,
  newCellTallies,
  rng32,
  SecondBars,
  type CalibCell,
  type CalibEpisode,
  type CellTallies,
  type Comparison,
} from '@orderflow/core/refill';
import { evaluateSymDay } from './calib.ts';

const DAY = 86_400_000;
const TICK = 10;
const SPEC = { name: 'BTCUSDT', symId: 1, priceDecimals: 2, qtyDecimals: 3, tickRefUnits: TICK };

export interface PlaceboResult {
  days: number;
  cells: {
    id: string;
    horizons: {
      minutes: number;
      cmp: Comparison;
      /** Standardfehler (Jackknife über Tage) in Anteilen */
      seA: number;
      seB: number;
    }[];
  }[];
  ms: number;
}

/** Ein synthetischer Tag: Irrfahrt in Ticks, `perDay` Episoden mit zufälligem Nachschub (abhängig vom Startabstand). */
function day(
  d0: number,
  rnd: () => number,
  perDay: number,
): { bars: SecondBars; eps: CalibEpisode[] } {
  const from = d0 - 2 * 3_600_000;
  const to = d0 + DAY;
  const bars = new SecondBars(from, to);
  bars.markAvailable(from, to);
  let p = 9_000_000;
  for (let t = from; t < to; t += 1000) {
    p += (Math.floor(rnd() * 7) - 3) * TICK;
    bars.add(t, p, 1);
    bars.add(t + 500, p + (rnd() < 0.5 ? -TICK : TICK), 1);
  }
  bars.finish();
  const t0s: number[] = [];
  for (let k = 0; k < perDay; k++) t0s.push(d0 + Math.floor(rnd() * (DAY - 2 * 3_600_000)));
  t0s.sort((a, b) => a - b);
  const eps: CalibEpisode[] = t0s.map((t0) => {
    const side = (rnd() < 0.5 ? 1 : 2) as 1 | 2;
    const px = bars.priceAt(t0);
    // Kurs 5 s vor der Erkennung: der Nachschub (Rolle) kommt im echten Ablauf aus Buchwerten bis 1 s nach Episodenende,
    // nicht vom Kurs der Erkennungssekunde (die Bedingung „Preis hält" schließt diese Sekunde ein; gemessen wird danach)
    const sDec = bars.priceAt(t0 + 1000 + CALIB.GAP_MS + CALIB.EPISODE_MAX_MS - 5000);
    const onHoldSide = side === 1 ? sDec > px : sDec < px;
    const refill = rnd() < (onHoldSide ? 0.8 : 0.2);
    // Refill: G 1000, V0 500, V1 400 → N 900 ≥ V0; Kontrolle A: G 1000 = V0, V1 0 → N 0 (gleiche Größenklasse)
    return refill
      ? { t0, tLast: t0 + 1000, side, px, g: 1000, v0: 500, v1: 400, x10: 0, nTrades: 1, flags: 0 }
      : { t0, tLast: t0 + 1000, side, px, g: 1000, v0: 1000, v1: 0, x10: 0, nTrades: 1, flags: 0 };
  });
  return { bars, eps };
}

export function runPlacebo(opt: {
  days: number;
  perDay?: number;
  seed?: number;
  cells?: CalibCell[];
}): PlaceboResult {
  const t0 = performance.now();
  const rnd = rng32(opt.seed ?? 20261207);
  const cells =
    opt.cells ?? calibCells().filter((c) => c.sizeRel === 1e-3 && c.v0Share === 0.1 && c.nK === 1);
  const tallies = new Map<string, CellTallies[]>(
    cells.map((c) => [c.id, CALIB.HORIZONS_MS.map(() => newCellTallies())]),
  );
  const split = new Map<string, CellTallies[]>();
  const dayList: string[] = [];
  for (let i = 0; i < opt.days; i++) {
    const d0 = Date.UTC(2030, 0, 1) + i * DAY;
    const ds = new Date(d0).toISOString().slice(0, 10);
    dayList.push(ds);
    const { bars, eps } = day(d0, rnd, opt.perDay ?? 600);
    evaluateSymDay(
      {
        spec: SPEC,
        day: ds,
        all: buildEvents(eps),
        hasPrev: true,
        bars,
        gaps: [],
        episodes: eps.length,
        dataHours: 24,
        trades: 0,
        tradeFiles: '',
      },
      cells,
      tallies,
      split,
      false,
    );
  }
  const blocks = blocksOfDays(dayList);
  const se = (c: CellTallies, k: 'deltaA' | 'deltaB') => {
    const jk = dayList.map(
      (d) =>
        compare(
          c,
          blocks.filter((b) => !b.startsWith(`${d}#`)),
        )[k] ?? 0,
    );
    const m = jk.reduce((s, v) => s + v, 0) / jk.length;
    return Math.sqrt(((jk.length - 1) / jk.length) * jk.reduce((s, v) => s + (v - m) ** 2, 0));
  };
  return {
    days: opt.days,
    cells: cells.map((c) => ({
      id: c.id,
      horizons: tallies.get(c.id)!.map((t, i) => ({
        minutes: CALIB.HORIZONS_MS[i]! / 60_000,
        cmp: compare(t, blocks),
        seA: se(t, 'deltaA'),
        seB: se(t, 'deltaB'),
      })),
    })),
    ms: Math.round(performance.now() - t0),
  };
}
