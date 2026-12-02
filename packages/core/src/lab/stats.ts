// Statistik und Leitplanken (KONZEPT-DAILY-BIAS §3.1, §3.3, §3.4): stationärer Block-Bootstrap über Tage
// (alle Ereignisse beider Coins eines Tages zusammen; 10 000 Ziehungen; fester Startwert), Blocklänge,
// Zufallsschwelle, Etiketten. Rein, deterministisch.
import { LAB_SEED, rng } from './rng.ts';

export const BOOT_DRAWS = 10_000;
export const MIN_BLOCK_DAYS = 10;
export const MIN_EVENTS = 30;
export const MIN_EVENT_DAYS = 20;
export const MIN_EVENTS_LOCKED = 10;
export const ALPHA_FAMILY = 0.05;

/** Tagesreihe für den Bootstrap: Summen der echten Ereignisse und Placebo-Vorsprung D_t des Tages. */
export interface DayRow {
  day: number;
  n: number;
  sumGross: number;
  sumNet: number;
  /** Summe R nach Kosten mit Slippage ×2 bzw. ×4 */
  sumNetStress: [number, number];
  /**
   * D_t = Mittel über die Coins des Tages von D_t,c = mittleres R (nach Kosten) der echten − der Placebo-Ereignisse
   * des Coins; null, wenn an keinem Coin beides vorliegt
   */
  d: number | null;
}

/** Blocklänge (§3.1): max(10, aufgerundete mittlere Lauflänge der Filterseite); ohne Kontextfilter 10. */
export function blockLength(filterSide: readonly (string | null)[] | null): number {
  if (!filterSide || !filterSide.length) return MIN_BLOCK_DAYS;
  let runs = 0;
  for (let i = 0; i < filterSide.length; i++)
    if (i === 0 || filterSide[i] !== filterSide[i - 1]) runs++;
  return Math.max(MIN_BLOCK_DAYS, Math.ceil(filterSide.length / runs));
}

/**
 * Inverse der Standardnormalverteilung (Acklam, relativer Fehler < 1,2·10⁻⁹).
 */
export function invNorm(p: number): number {
  if (!(p > 0 && p < 1)) throw new RangeError(`invNorm: p = ${p}`);
  const a = [
    -39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716,
    2.506628277459239,
  ];
  const b = [
    -54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972,
    -13.28068155288572,
  ];
  const c = [
    -0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734,
    4.374664141464968, 2.938163982698783,
  ];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const pl = 0.02425;
  let x: number;
  if (p < pl) {
    const q = Math.sqrt(-2 * Math.log(p));
    x =
      (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  } else if (p <= 1 - pl) {
    const q = p - 0.5;
    const r = q * q;
    x =
      ((((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q) /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
  } else {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x =
      -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) /
      ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  }
  return x;
}

/** Zufallsschwelle in Standardfehlern: Φ⁻¹(1 − 0,05/N) (§3.3). */
export function chanceZ(n: number): number {
  return invNorm(1 - ALPHA_FAMILY / Math.max(1, n));
}

const quantile = (sorted: Float64Array, q: number): number => {
  const pos = q * (sorted.length - 1);
  const i = Math.floor(pos);
  const f = pos - i;
  return i + 1 < sorted.length ? sorted[i]! * (1 - f) + sorted[i + 1]! * f : sorted[i]!;
};

export interface Interval {
  lo: number;
  hi: number;
}

export interface BootResult {
  blockLen: number;
  draws: number;
  /** 90-%-Bereiche (5./95. Perzentil) */
  gross: Interval | null;
  net: Interval | null;
  netStress: [Interval | null, Interval | null];
  d: Interval | null;
  /** Standardfehler von mean(D) (Streuung über die Ziehungen) */
  seD: number | null;
  /** Ziehungen ohne Ereignis bzw. ohne D (nicht gezählt) */
  emptyDraws: number;
  emptyDrawsD: number;
}

/**
 * Stationärer Block-Bootstrap (Politis/Romano) über die Tagesreihe (zirkulär; mittlere Blocklänge L):
 * Start gleichverteilt, mit Wahrscheinlichkeit 1/L neuer Block, sonst nächster Tag.
 */
export function bootstrap(
  rows: readonly DayRow[],
  blockLen: number,
  draws = BOOT_DRAWS,
  seed = LAB_SEED,
): BootResult {
  const n = rows.length;
  const empty: BootResult = {
    blockLen,
    draws,
    gross: null,
    net: null,
    netStress: [null, null],
    d: null,
    seD: null,
    emptyDraws: 0,
    emptyDrawsD: 0,
  };
  if (!n) return empty;
  const rand = rng(seed);
  const g: number[] = [];
  const nt: number[] = [];
  const s2: number[] = [];
  const s4: number[] = [];
  const dd: number[] = [];
  let emptyDraws = 0;
  let emptyDrawsD = 0;
  const p = 1 / blockLen;
  for (let b = 0; b < draws; b++) {
    let cnt = 0;
    let sg = 0;
    let sn = 0;
    let x2 = 0;
    let x4 = 0;
    let dn = 0;
    let ds = 0;
    let i = Math.floor(rand() * n);
    for (let k = 0; k < n; k++) {
      if (k > 0) i = rand() < p ? Math.floor(rand() * n) : (i + 1) % n;
      const r = rows[i]!;
      cnt += r.n;
      sg += r.sumGross;
      sn += r.sumNet;
      x2 += r.sumNetStress[0];
      x4 += r.sumNetStress[1];
      if (r.d !== null) {
        dn++;
        ds += r.d;
      }
    }
    if (cnt) {
      g.push(sg / cnt);
      nt.push(sn / cnt);
      s2.push(x2 / cnt);
      s4.push(x4 / cnt);
    } else emptyDraws++;
    if (dn) dd.push(ds / dn);
    else emptyDrawsD++;
  }
  const iv = (xs: number[]): Interval | null => {
    if (!xs.length) return null;
    const s = Float64Array.from(xs).sort();
    return { lo: quantile(s, 0.05), hi: quantile(s, 0.95) };
  };
  let seD: number | null = null;
  if (dd.length > 1) {
    const m = dd.reduce((a, x) => a + x, 0) / dd.length;
    seD = Math.sqrt(dd.reduce((a, x) => a + (x - m) * (x - m), 0) / (dd.length - 1));
  }
  return {
    blockLen,
    draws,
    gross: iv(g),
    net: iv(nt),
    netStress: [iv(s2), iv(s4)],
    d: iv(dd),
    seD,
    emptyDraws,
    emptyDrawsD,
  };
}

export type Label = 'zu wenige Fälle' | 'unauffällig' | 'auffällig – Kandidat';

/** Etikett (§3.4). */
export function labelOf(o: {
  events: number;
  eventDays: number;
  meanNet: number | null;
  meanD: number | null;
  threshold: number | null;
}): Label {
  if (o.events < MIN_EVENTS || o.eventDays < MIN_EVENT_DAYS) return 'zu wenige Fälle';
  if (o.meanNet === null || o.meanD === null || o.threshold === null) return 'unauffällig';
  return o.meanD > o.threshold && o.meanNet > 0 ? 'auffällig – Kandidat' : 'unauffällig';
}

export type LockedLabel =
  | 'gesperrter Zeitraum: verträglich'
  | 'gesperrter Zeitraum: Zusammenbruch'
  | 'zu wenige Fälle im gesperrten Zeitraum';

/** Zusatz nach dem Öffnen (§3.4): mindestens 10 Ereignisse, mittleres R nach Kosten > 0 und über Placebo. */
export function lockedLabelOf(o: {
  events: number;
  meanNet: number | null;
  meanD: number | null;
}): LockedLabel {
  if (o.events < MIN_EVENTS_LOCKED) return 'zu wenige Fälle im gesperrten Zeitraum';
  return o.meanNet !== null && o.meanNet > 0 && o.meanD !== null && o.meanD > 0
    ? 'gesperrter Zeitraum: verträglich'
    : 'gesperrter Zeitraum: Zusammenbruch';
}

/** Median (Mittel der mittleren beiden); null bei leerer Liste. */
export function median(xs: readonly number[]): number | null {
  if (!xs.length) return null;
  const s = Float64Array.from(xs).sort();
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

export function quantileOf(xs: readonly number[], q: number): number | null {
  if (!xs.length) return null;
  return quantile(Float64Array.from(xs).sort(), q);
}
