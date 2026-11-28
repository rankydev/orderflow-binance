// Zeit ↔ logische Position auf der indexbasierten Zeitachse von lightweight-charts (Etappe 3). Gemeinsam
// für Profil (Tagesgrenzen, Bereich) und Zeichnungen; reine Funktionen über die Bars des Datenfensters
// (aufsteigend nach Beginn in s), getestet in test/time-axis.test.ts und test/profile.test.ts.
//
// Die Bibliothek kennt nur Bar-Indizes (logical, ganzzahlig = Bar-Mitte). Zwei Abbildungen:
//  - edgeLogical (Profil, unverändert seit P3): Index des ersten Bars mit Beginn ≥ t – die linke Kante
//    erhält der Aufrufer mit x − barSpacing/2. Zeiten innerhalb eines Bars rasten auf den nächsten Bar.
//  - fracLogical (Zeichnungen): Index des Bars, der t enthält, plus Anteil innerhalb des Bars
//    (idx + (t − Beginn)/tf); der Bar-Beginn liegt also auf der Bar-Mitte. In einer Lücke zwischen zwei
//    Bars bleibt der Anteil bei 1 (= nächster Bar). Vor/hinter den Daten linear mit tf fortgesetzt –
//    auch rechts vom Live-Rand und in noch nicht geladene Historie. Ein in 1m gesetzter Punkt liegt so
//    in 15m/1h/1d an derselben Stelle relativ zu den Bars (Anteil innerhalb des größeren Bars).
/** Bars des Fensters (BarItem): nur der Beginn (s) wird gebraucht. */
export type TimedBars = readonly { readonly time: number }[];

/** Erster Index mit time ≥ t (n, wenn keiner). */
function lowerBound(items: TimedBars, t: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (items[m]!.time < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Letzter Index mit time ≤ t (−1, wenn keiner). */
function lastAtOrBefore(items: TimedBars, t: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (items[m]!.time <= t) lo = m + 1;
    else hi = m;
  }
  return lo - 1;
}

/**
 * Profil: logische Position des ersten Bars mit Beginn ≥ tSec; außerhalb der Daten linear mit tf
 * fortgesetzt; null ohne Bars.
 */
export function edgeLogical(items: TimedBars, tSec: number, tfSec: number): number | null {
  const n = items.length;
  if (n === 0) return null;
  const lo = lowerBound(items, tSec);
  if (lo >= n) return n - 1 + (tSec - items[n - 1]!.time) / tfSec;
  if (lo === 0) return (tSec - items[0]!.time) / tfSec;
  return lo;
}

/**
 * Zeichnungen: logische Position der Zeit tSec mit Anteil innerhalb des Bars (Bar-Beginn = Bar-Mitte),
 * Lücken auf den nächsten Bar, außerhalb der Daten linear mit tf; null ohne Bars.
 */
export function fracLogical(items: TimedBars, tSec: number, tfSec: number): number | null {
  const n = items.length;
  if (n === 0) return null;
  const i = lastAtOrBefore(items, tSec);
  if (i < 0) return (tSec - items[0]!.time) / tfSec;
  const f = (tSec - items[i]!.time) / tfSec;
  if (i === n - 1) return i + f;
  return i + Math.min(1, f);
}

/** Umkehrung von fracLogical: Zeit (s) an der logischen Position L; null ohne Bars. */
export function timeOfFracLogical(items: TimedBars, L: number, tfSec: number): number | null {
  const n = items.length;
  if (n === 0) return null;
  if (L < 0) return items[0]!.time + L * tfSec;
  if (L >= n - 1) return items[n - 1]!.time + (L - (n - 1)) * tfSec;
  const i = Math.floor(L);
  return items[i]!.time + (L - i) * tfSec;
}

/**
 * Lineare Abbildung logical → x (CSS-px) eines Frames: x = x0 + L · bs (die Bibliothek bildet
 * linear ab; einmal je Frame aus zwei Stützstellen bestimmt statt je Punkt nachzufragen).
 */
export interface AxisMap {
  /** x der Bar-Mitte von logical 0 */
  x0: number;
  /** Bar-Abstand (CSS-px) */
  bs: number;
}

/** AxisMap aus logicalToCoordinate (null, solange die Zeitachse leer ist). */
export function axisMapOf(logicalToCoordinate: (l: number) => number | null): AxisMap | null {
  const a = logicalToCoordinate(0);
  const b = logicalToCoordinate(1);
  if (a === null || b === null || !(b > a)) return null;
  return { x0: a, bs: b - a };
}
