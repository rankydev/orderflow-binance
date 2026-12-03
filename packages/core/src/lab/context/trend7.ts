// Kontextfilter `trend7` (KONZEPT-DAILY-BIAS §2.2): K4 = ln(C_{d−1}/C_{d−8}) / (√7 · A_d/C_{d−1}); long ab +0,5, short
// ab −0,5 (Totzone dazwischen: none). C = Schluss der Sitzung (letzte vorhandene 1-min-Kerze), A_d = ATR des Plans.
// Fehlt die Sitzung d−8 (keine Kerze): unknown.
import { ohlcOf, sessionCandles, sessionStart } from '../session.ts';
import { UNKNOWN, type ContextFn } from './types.ts';

/** Totzone von trend7 (fest, §2.2). */
export const TREND7_DEADBAND = 0.5;

export const trend7: ContextFn = (view, plan) => {
  const v = view.at(sessionStart(plan.day));
  const c1 = ohlcOf(sessionCandles(v, plan.sym, plan.day - 1))?.c;
  const c8 = ohlcOf(sessionCandles(v, plan.sym, plan.day - 8))?.c;
  if (c1 === undefined || c8 === undefined || !(c1 > 0) || !(c8 > 0)) return UNKNOWN;
  const k4 = Math.log(c1 / c8) / ((Math.sqrt(7) * plan.atr) / c1);
  return {
    side: k4 >= TREND7_DEADBAND ? 'long' : k4 <= -TREND7_DEADBAND ? 'short' : 'none',
    value: k4,
  };
};
