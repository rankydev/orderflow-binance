// Gemeinsamer Rahmen der Kerzen-Auslöser `absorption` und `delta_reversal` (KONZEPT-DAILY-BIAS §2.4), Short-Fall:
// 5-min-Kerzen im Raster ab S_d (Minuten 5j … 5j+4). Geprüft wird jede Kerze, die im Fenster nach der Berührung
// schließt: Schluss (Minute 5j+5) in (Berührungsminute, Berührungsminute + Fenster] – so sind es immer Fenster/5
// Kerzen, die erste enthält die Berührung. Die erste Kerze, die alle Bedingungen erfüllt, zählt:
//   (1) Hoch ≥ nahe Bandkante   (2) Schluss < L*   (3) Orderflow-Bedingung des Auslösers
//   (4) |Delta der Kerze| ≥ Quantil der 5-min-Beträge der letzten 30 abgeschlossenen Sitzungen (deltaThreshold)
// Einstieg: Markt zur Eröffnung der nächsten Minute (5j+5). Ausgewertet wird mit dem Schluss der Minute 5j+4, also
// nur mit abgeschlossenen Kerzen. Delta = Taker-Kauf − Verkauf der Kline (Forschungsbasis §5.2).
import { MINUTE_MS } from '../../constants.ts';
import { sessionStart } from '../session.ts';
import type { PointInTimeView } from '../view.ts';
import type { TriggerContext, TriggerEntry, TriggerStep } from './types.ts';

export const CANDLE_MIN = 5;
/** Sitzungen für die |Delta|-Schwelle */
export const DELTA_Q_SESSIONS = 30;
/** Mindestzahl vollständiger 5-min-Kerzen für eine Schwelle (die Hälfte von 30 · 288) */
export const DELTA_Q_MIN_CANDLES = (DELTA_Q_SESSIONS * 288) / 2;

export interface Candle5 {
  /** erste Minute der Kerze */
  m0: number;
  high: number;
  close: number;
  delta: number;
}

/** Die 5-min-Kerze, die mit Minute m schließt (m = 5j + 4); null sonst oder wenn eine Minute fehlt. */
export function candleEndingAt(ctx: TriggerContext, m: number): Candle5 | null {
  if ((m + 1) % CANDLE_MIN !== 0) return null;
  const m0 = m + 1 - CANDLE_MIN;
  let high = -Infinity;
  let delta = 0;
  for (let i = m0; i <= m; i++) {
    const h = ctx.k.h[i]!;
    if (Number.isNaN(h) || Number.isNaN(ctx.k.delta[i]!)) return null;
    if (h > high) high = h;
    delta += ctx.k.delta[i]!;
  }
  return { m0, high, close: ctx.k.c[m]!, delta };
}

/** Kerzen-Auslöser aus seiner Orderflow-Bedingung (3). */
export function candleTrigger(cond: (ctx: TriggerContext, c: Candle5) => boolean): TriggerStep {
  const step = (ctx: TriggerContext, m: number): TriggerEntry | 'expired' | null => {
    // Schluss dieser Minute = m + 1; Fenster (touchMin, touchMin + W]
    if (m + 1 > ctx.touchMin + ctx.windowMin) return 'expired';
    const c = candleEndingAt(ctx, m);
    if (!c || m + 1 <= ctx.touchMin) return null;
    if (ctx.absDeltaMin === null) return null;
    if (
      c.high >= ctx.near &&
      c.close < ctx.lStar &&
      cond(ctx, c) &&
      Math.abs(c.delta) >= ctx.absDeltaMin
    )
      return { m: m + 1, exec: 'market', candleHigh: c.high };
    return null;
  };
  return Object.assign(step, { fillsInMinute: false });
}

/**
 * |Delta|-Schwelle zur Sitzung `day`: Quantil q (linear interpoliert) der Beträge aller vollständigen 5-min-Kerzen
 * (Raster ab Sitzungsbeginn) der Sitzungen day−30 … day−1; gerechnet mit asOf = S_d. null bei weniger als
 * DELTA_Q_MIN_CANDLES Kerzen. Delta aus der Kline (Kauf − Verkauf).
 */
export function deltaThreshold(
  view: PointInTimeView,
  sym: string,
  day: number,
  q: number,
): number | null {
  const S = sessionStart(day);
  const k = view.at(S).candles1m(sym, S - DELTA_Q_SESSIONS * 1440 * MINUTE_MS, S);
  const xs: number[] = [];
  for (let i = 0; i + CANDLE_MIN <= k.length; i += CANDLE_MIN) {
    let d = 0;
    let ok = true;
    for (let j = i; j < i + CANDLE_MIN; j++) {
      const b = k.buy[j]!;
      const s = k.sell[j]!;
      if (Number.isNaN(b) || Number.isNaN(s)) {
        ok = false;
        break;
      }
      d += b - s;
    }
    if (ok) xs.push(Math.abs(d));
  }
  if (xs.length < DELTA_Q_MIN_CANDLES) return null;
  const s = Float64Array.from(xs).sort();
  const pos = q * (s.length - 1);
  const i = Math.floor(pos);
  const f = pos - i;
  return i + 1 < s.length ? s[i]! * (1 - f) + s[i + 1]! * f : s[i]!;
}
