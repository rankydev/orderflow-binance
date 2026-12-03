// Kontextfilter `funding_sign` und `funding_extreme` (KONZEPT-DAILY-BIAS §2.2). F3 = Mittel der letzten drei
// abgerechneten Sätze, verfügbar zum Zeitpunkt (Abrechnung + 5 min ≤ t, §6.1).
//   funding_sign     Seite nach Vorzeichen von F3 und Lesart (sentiment: negativ → short, positiv → long; contra:
//                    umgekehrt; F3 = 0 → none)
//   funding_extreme  absolute Lesart (Nutzerentscheidung 2026-12-03, Kern lab-2b.2): z-Wert zF von F3 gegen die F3-Werte
//                    zu Beginn der 60 Vorsitzungen (S_{d−60} … S_{d−1}; Mittel und Stichproben-Standardabweichung, ohne
//                    den heutigen Wert). Die Seite folgt dem Vorzeichen von F3 selbst, „extrem" heißt ungewöhnlich stark
//                    in diese Richtung: F3 > 0 und zF ≥ +1,5 → „Longs überfüllt"; F3 < 0 und zF ≤ −1,5 → „Shorts
//                    überfüllt"; sonst (auch F3 = 0) none. Darauf die Lesart wie bei funding_sign (sentiment: Longs
//                    überfüllt → long; contra → short). Weniger als 50 der 60 Vergleichswerte: unknown.
//                    (lab-2b.1: Seite nach dem Vorzeichen von zF – zF ≤ −1,5 bei noch positivem F3 galt als „Shorts
//                    überfüllt".)
import { DAY_MS } from '../../constants.ts';
import { sessionStart } from '../session.ts';
import type { FundingPoint, PointInTimeView } from '../view.ts';
import { meanSd, readingSide, UNKNOWN, type ContextFn } from './types.ts';

export const FUNDING_EXTREME_Z = 1.5;
export const FUNDING_Z_SESSIONS = 60;
export const FUNDING_Z_MIN = 50;

/** F3 zum Zeitpunkt t aus aufsteigend sortierten Sätzen (nur availableAt ≤ t); null mit weniger als drei. */
export function f3At(points: readonly FundingPoint[], t: number): number | null {
  const xs: number[] = [];
  for (let i = points.length - 1; i >= 0 && xs.length < 3; i--)
    if (points[i]!.availableAt <= t) xs.push(points[i]!.rate);
  return xs.length === 3 ? (xs[0]! + xs[1]! + xs[2]!) / 3 : null;
}

function points(view: PointInTimeView, sym: string, S: number, days: number): FundingPoint[] {
  return [...view.at(S).funding(sym, S - days * DAY_MS, S)];
}

export const fundingSign: ContextFn = (view, plan, f) => {
  const S = sessionStart(plan.day);
  const x = f3At(points(view, plan.sym, S, 3), S);
  return x === null ? UNKNOWN : { side: readingSide(x, f.reading), value: x };
};

export const fundingExtreme: ContextFn = (view, plan, f) => {
  const S = sessionStart(plan.day);
  const ps = points(view, plan.sym, S, FUNDING_Z_SESSIONS + 3);
  const x = f3At(ps, S);
  if (x === null) return UNKNOWN;
  const hist: number[] = [];
  for (let j = 1; j <= FUNDING_Z_SESSIONS; j++) {
    const y = f3At(ps, S - j * DAY_MS);
    if (y !== null) hist.push(y);
  }
  const ms = meanSd(hist);
  if (hist.length < FUNDING_Z_MIN || !ms || !(ms.sd > 0)) return UNKNOWN;
  const z = (x - ms.mean) / ms.sd;
  return {
    side:
      x > 0 && z >= FUNDING_EXTREME_Z
        ? readingSide(1, f.reading)
        : x < 0 && z <= -FUNDING_EXTREME_Z
          ? readingSide(-1, f.reading)
          : 'none',
    value: z,
  };
};
