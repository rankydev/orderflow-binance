// Kopplung im Chart (Etappe 6): reine Abbildungen für Controller.syncRange/showSync, getestet in
// test/sync-geometry.test.ts. Zeit ↔ logische Lage über lib/time-axis.ts (Bruchteil innerhalb des Bars,
// außerhalb linear) – Quelle und Ziel benutzen dieselbe Abbildung, der Bereich ist deckungsgleich.
import { fracLogical, timeOfFracLogical, type TimedBars } from './time-axis.ts';

/** Sichtbarer logischer Bereich → Zeiten (s, mit Bruchteil). */
export function rangeTimes(
  items: TimedBars,
  lr: { from: number; to: number },
  tfSec: number,
): [number, number] | null {
  const a = timeOfFracLogical(items, lr.from, tfSec);
  const b = timeOfFracLogical(items, lr.to, tfSec);
  return a === null || b === null || !(b > a) ? null : [a, b];
}

export type RangePlan =
  | { kind: 'set'; from: number; to: number; spacing: number }
  | { kind: 'anchor'; centerSec: number; logicalWidth: number };

/**
 * Zeitbereich [fromSec, toSec) im Ziel: beginnt er in den geladenen Bars (das Ende darf beliebig weit
 * hinter dem letzten Bar liegen, z. B. Startansicht mit Platz am rechten Rand), wird der logische Bereich
 * samt Bruchteil gesetzt (Bar-Abstand = Breite / Bars), sonst muss das Fenster dort neu aufgebaut
 * werden (Anker).
 */
export function syncRangePlan(
  items: TimedBars,
  tfSec: number,
  fromSec: number,
  toSec: number,
  paneW: number,
): RangePlan | null {
  const n = items.length;
  if (n === 0 || !(toSec > fromSec) || !(tfSec > 0)) return null;
  const first = items[0]!.time;
  // rechts ohne Grenze: hinter dem letzten Bar liegt die Zukunft (Startansicht, Live-Rand) – logisch
  // fortgesetzt; nur ein Anfang vor dem Fenster braucht einen Neuaufbau
  if (fromSec >= first && toSec > first) {
    const a = fracLogical(items, fromSec, tfSec)!;
    const b = fracLogical(items, toSec, tfSec)!;
    return { kind: 'set', from: a, to: b, spacing: Math.max(0.1, paneW / Math.max(1e-6, b - a)) };
  }
  return {
    kind: 'anchor',
    centerSec: (fromSec + toSec) / 2,
    logicalWidth: (toSec - fromSec) / tfSec,
  };
}

export interface CrossPlan {
  /** Bar-Zeit (s), an die das Fadenkreuz gesetzt wird */
  time: number;
  /** Preis (Anzeigeeinheit) */
  price: number;
  /** waagrechte Linie ausblenden (anderes Symbol: nur die Zeit) */
  hidePrice: boolean;
}

/**
 * Fadenkreuz im Ziel: der Bar, der die Zeit enthält (anderer Zeitrahmen: der umfassende); Preis aus der
 * Quelle (gleiches Symbol), sonst der Schlusskurs des Bars bei ausgeblendeter waagrechter Linie. null =
 * Zeit außerhalb der Bars bzw. nur Preis.
 */
export function crossPlan(
  items: readonly { time: number; close: number }[],
  tfSec: number,
  tMs: number | null,
  pUnits: number | null,
  priceScale: number,
): CrossPlan | null {
  if (tMs === null || items.length === 0) return null;
  const t = tMs / 1000;
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (items[m]!.time <= t) lo = m + 1;
    else hi = m;
  }
  const it = items[lo - 1];
  if (!it || t >= it.time + tfSec) return null;
  return {
    time: it.time,
    price: pUnits !== null ? pUnits / priceScale : it.close,
    hidePrice: pUnits === null,
  };
}
