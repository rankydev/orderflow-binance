// Gemeinsame Typen der Kontextfilter (KONZEPT-DAILY-BIAS §2.2). Jeder Filter liefert je (Symbol, Sitzung) eine Seite
// zum Zeitpunkt S_d – gerechnet nur mit Daten, die zu S_d verfügbar sind (die Funktion verengt die Sicht selbst).
import type { ContextFilter } from '../setup.ts';
import type { PointInTimeView } from '../view.ts';
import type { Plan } from '../zones.ts';

/** Seite eines Filters; `unknown` = Eingaben fehlen (passt zu keiner Forderung, auch nicht zu `none`). */
export type ContextSide = 'long' | 'short' | 'none' | 'unknown';

export interface ContextValue {
  side: ContextSide;
  /** Kennzahl des Filters (K4, F3, zF, z der OI-Änderung, Lage); null, wenn nicht berechenbar */
  value: number | null;
}

export type ContextFn = (view: PointInTimeView, plan: Plan, f: ContextFilter) => ContextValue;

export const UNKNOWN: ContextValue = { side: 'unknown', value: null };

/** Mittel und Stichproben-Standardabweichung; null bei weniger als zwei Werten. */
export function meanSd(xs: readonly number[]): { mean: number; sd: number } | null {
  if (xs.length < 2) return null;
  const mean = xs.reduce((a, x) => a + x, 0) / xs.length;
  const sd = Math.sqrt(xs.reduce((a, x) => a + (x - mean) * (x - mean), 0) / (xs.length - 1));
  return { mean, sd };
}

/** Seite aus einem Vorzeichen nach Lesart (sentiment: + → long, − → short; contra: umgekehrt; 0 → none). */
export function readingSide(x: number, reading: 'sentiment' | 'contra' | undefined): ContextSide {
  if (x === 0) return 'none';
  const pos = x > 0;
  const long = reading === 'contra' ? !pos : pos;
  return long ? 'long' : 'short';
}
