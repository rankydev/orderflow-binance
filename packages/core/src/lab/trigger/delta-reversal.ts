// Auslöser `delta_reversal` (KONZEPT-DAILY-BIAS §2.4), Short-Fall: wie `absorption`, statt (3) Delta **seit dem Hoch**
// der Kerze negativ. Aus `d_from_high` je Minute (aggTrades, bar_1m): Wert der ersten Minute der Kerze, in der das
// Kerzenhoch gehandelt wurde, plus Delta der Folgeminuten der Kerze – genau `composeBars(…).dFromHigh` der 5-min-Kerze
// aus den aggTrades-Minuten (Test: gleich). Hoch und Deltas dafür aus den aggTrades (wie bar_5m im Chart); Minuten ohne
// Trades tragen nichts bei; ohne Trades in der Kerze keine Auslösung. Bedingung (4) bleibt das |Delta| der Kerze
// (Kline), wie bei absorption (das Konzept ersetzt nur (3)).
import { candleTrigger, CANDLE_MIN } from './candle.ts';
import type { FramedCandles } from './types.ts';

/** Delta seit dem Hoch der 5-min-Kerze ab Minute m0 im Rahmen; null ohne Trades. */
export function deltaSinceHigh(k: FramedCandles, m0: number): number | null {
  let hi = -Infinity;
  let j = -1;
  for (let i = m0; i < m0 + CANDLE_MIN; i++) {
    const h = k.aggH[i]!;
    if (!Number.isNaN(h) && h > hi) {
      hi = h;
      j = i;
    }
  }
  if (j < 0) return null;
  let d = k.dFromHigh[j]!;
  for (let i = j + 1; i < m0 + CANDLE_MIN; i++) {
    const x = k.aggDelta[i]!;
    if (!Number.isNaN(x)) d += x;
  }
  return d;
}

export const deltaReversal = candleTrigger((ctx, c) => {
  const d = deltaSinceHigh(ctx.k, c.m0);
  return d !== null && d < 0;
});
