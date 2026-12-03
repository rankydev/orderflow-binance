// Ziel (KONZEPT-DAILY-BIAS §2.6): Register kind → Funktion; Preise im Short-Rahmen (Ziel unter dem Einstieg).
// Erreicht, wenn 1 Tick darüber hinaus gehandelt (engine.ts); Füllung zum Ziel (Limit).
//   r           Einstieg − k × R (k = 1 / 1,5 / 2 / 3)
//   next_level  nächstes Level des Plans in Zielrichtung (alle Arten; gleiche Preise zählen einmal), mindestens 0,5 R
//               entfernt, sonst das übernächste. Rückfall (ausgewiesen): gibt es keines oder liegt auch das
//               übernächste näher als 0,5 R, gilt Ziel r mit k = 1
//   none        kein Ziel, nur Zeit-Ausstieg 23:58 (und Invalidierung, Zusatz-Ausstieg); price = −∞ im Rahmen
import type { Target } from './setup.ts';

export const NEXT_LEVEL_MIN_R = 0.5;

export interface TargetResult {
  price: number;
  fallback: boolean;
}

export type TargetFn = (
  entry: number,
  r: number,
  p: Target,
  levels: readonly number[],
) => TargetResult;

export const targetR: TargetFn = (entry, r, p) => ({
  price: entry - (p.kind === 'r' ? p.r : 1) * r,
  fallback: false,
});

export const targetNextLevel: TargetFn = (entry, r, _p, levels) => {
  const below = [...new Set(levels.filter((L) => L < entry))].sort((a, b) => b - a);
  for (const L of below.slice(0, 2))
    if (entry - L >= NEXT_LEVEL_MIN_R * r) return { price: L, fallback: false };
  return { price: entry - r, fallback: true };
};

export const targetNone: TargetFn = () => ({ price: -Infinity, fallback: false });

export const TARGETS: Readonly<Record<Target['kind'], TargetFn>> = {
  r: targetR,
  next_level: targetNextLevel,
  none: targetNone,
};
