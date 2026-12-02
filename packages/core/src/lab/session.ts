// Sitzung, Referenzpreis, Gültigkeit und ATR (KONZEPT-DAILY-BIAS §2.1, E6). Rein; Daten nur über die Sicht.
//
//   Sitzung d     [S_d, S_d + 24 h), S_d = 00:00 UTC (Tagesindex d · 86 400 000)
//   P_ref         Schluss der letzten 1-min-Kerze vor S_d; fehlt sie: letzte der vorangehenden 5 min
//   Gültigkeit    ab S_d + 5 min (Minute 5); Zeit-Ausstieg zur Eröffnung der Minute 23:58 (Minute 1438)
//   A_d (ATR)     Mittel der True Range der 14 abgeschlossenen Vorsitzungen d−14 … d−1
//                 (TR = max(H − L, |H − C_vor|, |L − C_vor|)); verlangt, dass d−15 … d−1 nutzbar sind
//                 (Lückenregel, LAB-2a-Festlegung: keine Ersatzwerte für lückenhafte Sitzungen)
import { DAY_MS, MINUTE_MS } from '../constants.ts';
import type { CandleCols, PointInTimeView } from './view.ts';

export const VALID_FROM_MIN = 5;
/** Minute, zu deren Eröffnung der Zeit-Ausstieg erfolgt (23:58 UTC). */
export const TIME_EXIT_MIN = 1438;
export const ATR_SESSIONS = 14;
export const PREF_LOOKBACK_MIN = 5;

export const sessionStart = (day: number): number => day * DAY_MS;

export interface SessionOhlc {
  o: number;
  h: number;
  l: number;
  c: number;
}

/** OHLC einer Sitzung aus 1-min-Kerzen (fehlende Minuten übersprungen); null ohne Kerzen. */
export function ohlcOf(k: CandleCols): SessionOhlc | null {
  let o = NaN;
  let h = -Infinity;
  let l = Infinity;
  let c = NaN;
  for (let i = 0; i < k.length; i++) {
    if (Number.isNaN(k.o[i]!)) continue;
    if (Number.isNaN(o)) o = k.o[i]!;
    if (k.h[i]! > h) h = k.h[i]!;
    if (k.l[i]! < l) l = k.l[i]!;
    c = k.c[i]!;
  }
  return Number.isNaN(o) ? null : { o, h, l, c };
}

/** Kerzen der abgeschlossenen Sitzung `day` (wirft, wenn sie zu view.asOf nicht abgeschlossen ist). */
export function sessionCandles(view: PointInTimeView, sym: string, day: number): CandleCols {
  return view.candles1m(sym, sessionStart(day), sessionStart(day + 1));
}

/** P_ref zur Sitzung `day` (Sicht muss bis S_d reichen); null, wenn in den 5 min davor keine Kerze liegt. */
export function referencePrice(view: PointInTimeView, sym: string, day: number): number | null {
  const s = sessionStart(day);
  const k = view.candles1m(sym, s - PREF_LOOKBACK_MIN * MINUTE_MS, s);
  for (let i = k.length - 1; i >= 0; i--) if (!Number.isNaN(k.c[i]!)) return k.c[i]!;
  return null;
}

/**
 * ATR zur Sitzung `day` aus den 14 Vorsitzungen; null, wenn eine der Sitzungen d−15 … d−1 nicht nutzbar
 * ist oder keine Kerzen hat.
 */
export function atrOf(view: PointInTimeView, sym: string, day: number): number | null {
  const ohlc: SessionOhlc[] = [];
  for (let j = day - ATR_SESSIONS - 1; j < day; j++) {
    if (!view.sessionQuality(sym, j).usable) return null;
    const x = ohlcOf(sessionCandles(view, sym, j));
    if (!x) return null;
    ohlc.push(x);
  }
  let sum = 0;
  for (let i = 1; i < ohlc.length; i++) {
    const a = ohlc[i]!;
    const pc = ohlc[i - 1]!.c;
    sum += Math.max(a.h - a.l, Math.abs(a.h - pc), Math.abs(a.l - pc));
  }
  return sum / ATR_SESSIONS;
}
