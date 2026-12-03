// Kontextfilter `funding_sign` und `funding_extreme` (KONZEPT-DAILY-BIAS §2.2). F3 = Mittel der letzten drei
// abgerechneten Sätze, verfügbar zum Zeitpunkt (Abrechnung + 5 min ≤ t, §6.1).
//   funding_sign     Seite nach Vorzeichen von F3 und Lesart (sentiment: negativ → short, positiv → long; contra:
//                    umgekehrt; F3 = 0 → none)
//   funding_extreme  z-Wert von F3 gegen die F3-Werte zu Beginn der 60 Vorsitzungen (S_{d−60} … S_{d−1}; Mittel und
//                    Stichproben-Standardabweichung, ohne den heutigen Wert); nur bei |zF| ≥ 1,5 eine Seite – nach dem
//                    Vorzeichen von zF und der Lesart (zF ≥ +1,5 = Funding ungewöhnlich hoch = „Longs überfüllt";
//                    sentiment → long, contra → short), sonst none. LAB-2b-Festlegung (Konzept nennt die Richtung nicht).
//                    Weniger als 50 der 60 Vergleichswerte: unknown.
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
    side: Math.abs(z) >= FUNDING_EXTREME_Z ? readingSide(z, f.reading) : 'none',
    value: z,
  };
};
