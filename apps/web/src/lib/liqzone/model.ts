// Geschätzte Liquidationszonen (Etappe B2c, KONZEPT §13.14): reine Teile ohne DOM/Chart – URL-Parameter
// (Namensraum lqz…), Hebelprofil, Blöcke und Vorlauf, Zeilen der Darstellung, Farbskala „Glut" (OKLCH →
// LUT), Intensitätsbezug (p99 mit Hysterese), Zonen und Labels am rechten Rand, Formate. Getestet in
// test/liqzone.test.ts.
//
// Es ist eine SCHÄTZUNG (Modell LZ1, docs/LIQZONES-API.md): keine Börsendaten über Positionen oder Hebel.
import {
  LZ_DAY_MS,
  LZ_DEFAULT_LOOKBACK_DAYS,
  LZ_HALF_LIFE_DAYS,
  LZ_LEVELS,
  LZ_LOOKBACK_DAYS,
  LZ_NL,
} from '@orderflow/core/browser';

export const LQZ_NOTE = 'geschätzt – Modell LZ1, keine Börsendaten';

// ---------------------------------------------------------------- URL

export type LqzScale = 'sqrt' | 'lin';

export interface LqzParams {
  /** Ebene an (lqz=1); Standard aus */
  on: boolean;
  /** Hebelprofil: Gewicht in Prozent je Stufe (Index wie LZ_LEVELS) */
  lev: number[];
  /** Rückblick W in Tagen (lqzlb) */
  lb: number;
  /** Schwelle in Prozent des Intensitätsbezugs (lqzmin) */
  min: number;
  /** Skala der Intensität (lqzs) */
  scale: LqzScale;
  /** Deckkraft in Prozent (lqzo) */
  opacity: number;
  /** Labels je Seite (lqzn) */
  n: number;
  /** Halbwertszeit in Tagen, 0 = aus (lqzhl) */
  hl: number;
}

/** Standardprofil: 10×, 25×, 50×, 100× je 25 % (wie LZ_DEFAULT_WEIGHTS). */
export const LQZ_DEFAULT_LEV: readonly number[] = LZ_LEVELS.map((L) =>
  L === 10 || L === 25 || L === 50 || L === 100 ? 25 : 0,
);

export const LQZ_DEFAULT: Readonly<LqzParams> = Object.freeze({
  on: false,
  lev: [...LQZ_DEFAULT_LEV],
  lb: LZ_DEFAULT_LOOKBACK_DAYS,
  min: 10,
  scale: 'sqrt',
  opacity: 70,
  n: 3,
  hl: 0,
});

export const LQZ_MIN_MAX = 50;
export const LQZ_OPACITY_MIN = 10;
export const LQZ_N_MAX = 10;
/** Wählbare Werte im Menü. */
export const LQZ_MIN_STEPS: readonly number[] = [0, 5, 10, 15, 20, 30, 50];
export const LQZ_OPACITY_STEPS: readonly number[] = [30, 50, 70, 85, 100];
export const LQZ_LEV_STEPS: readonly number[] = [0, 5, 10, 15, 20, 25, 30, 40, 50, 60, 75, 100];

const INT_RE = /^(0|[1-9]\d{0,2})$/;
const int = (v: string | null, lo: number, hi: number): number | null =>
  v !== null && INT_RE.test(v) && Number(v) >= lo && Number(v) <= hi ? Number(v) : null;

/** Hebelprofil aus `10:25,25:25,…` (Stufe:Prozent); null = ungültig (unbekannte/doppelte Stufe, Summe 0). */
export function parseLev(v: string | null): number[] | null {
  if (v === null || v === '') return null;
  const out = new Array<number>(LZ_NL).fill(0);
  const seen = new Set<number>();
  for (const part of v.split(',')) {
    const m = /^(\d{1,3}):(\d{1,3})$/.exec(part);
    if (!m) return null;
    const i = LZ_LEVELS.indexOf(Number(m[1]));
    const p = int(m[2]!, 0, 100);
    if (i < 0 || p === null || seen.has(i)) return null;
    seen.add(i);
    out[i] = p;
  }
  return out.some((x) => x > 0) ? out : null;
}

/** `10:25,25:25,50:25,100:25`: nur Stufen mit Gewicht, aufsteigend. */
export function levQuery(lev: readonly number[]): string {
  return LZ_LEVELS.map((L, i) => [L, lev[i] ?? 0] as const)
    .filter(([, p]) => p > 0)
    .map(([L, p]) => `${L}:${p}`)
    .join(',');
}

export function sameLev(a: readonly number[], b: readonly number[]): boolean {
  for (let i = 0; i < LZ_NL; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return false;
  return true;
}

export function parseLqzParams(q: URLSearchParams): LqzParams {
  const lb = int(q.get('lqzlb'), 1, 999);
  const hl = int(q.get('lqzhl'), 0, 999);
  const s = q.get('lqzs');
  return {
    on: q.get('lqz') === '1',
    lev: parseLev(q.get('lqzlev')) ?? [...LQZ_DEFAULT_LEV],
    lb: lb !== null && LZ_LOOKBACK_DAYS.includes(lb) ? lb : LQZ_DEFAULT.lb,
    min: int(q.get('lqzmin'), 0, LQZ_MIN_MAX) ?? LQZ_DEFAULT.min,
    scale: s === 'lin' ? 'lin' : 'sqrt',
    opacity: int(q.get('lqzo'), LQZ_OPACITY_MIN, 100) ?? LQZ_DEFAULT.opacity,
    n: int(q.get('lqzn'), 0, LQZ_N_MAX) ?? LQZ_DEFAULT.n,
    hl: hl !== null && LZ_HALF_LIFE_DAYS.includes(hl) ? hl : LQZ_DEFAULT.hl,
  };
}

/** Query-Teil (mit &): nur wenn an; jeder Wert nur, wenn er vom Standard abweicht. */
export function lqzParamsQuery(p: LqzParams): string {
  if (!p.on) return '';
  let q = '&lqz=1';
  if (!sameLev(p.lev, LQZ_DEFAULT_LEV)) q += `&lqzlev=${levQuery(p.lev)}`;
  if (p.lb !== LQZ_DEFAULT.lb) q += `&lqzlb=${p.lb}`;
  if (p.min !== LQZ_DEFAULT.min) q += `&lqzmin=${p.min}`;
  if (p.scale !== LQZ_DEFAULT.scale) q += `&lqzs=${p.scale}`;
  if (p.opacity !== LQZ_DEFAULT.opacity) q += `&lqzo=${p.opacity}`;
  if (p.n !== LQZ_DEFAULT.n) q += `&lqzn=${p.n}`;
  if (p.hl !== LQZ_DEFAULT.hl) q += `&lqzhl=${p.hl}`;
  return q;
}

/** Gewichte für das Auslesen: Profil auf Summe 1 normiert (Index wie LZ_LEVELS). */
export function normWeights(lev: readonly number[]): Float64Array {
  const w = new Float64Array(LZ_NL);
  let s = 0;
  for (let i = 0; i < LZ_NL; i++) s += Math.max(0, lev[i] ?? 0);
  if (s <= 0) return normWeights(LQZ_DEFAULT_LEV);
  for (let i = 0; i < LZ_NL; i++) w[i] = Math.max(0, lev[i] ?? 0) / s;
  return w;
}

// ---------------------------------------------------------------- Blöcke, Vorlauf, Zeilen

export const LQZ_BLOCK_DAYS = 7;

/** Beginn des Blocks (an UTC-Tagen, Vielfache von blockDays seit der Epoche), der t enthält. */
export function blockOf(t: number, blockDays = LQZ_BLOCK_DAYS): number {
  const span = blockDays * LZ_DAY_MS;
  return Math.floor(t / span) * span;
}

/**
 * Rechenbeginn für Spalten ab `from` bei Rückblick W: ein Blockbeginn S ≤ from − (W + 1) Tage
 * (LIQZONES-API: Zustand zum Zeitpunkt t ist ab S ≤ Tagesbeginn(Tag(t) − W) − 30 min unabhängig vom
 * Rechenbeginn; mit Tagesgrenzen heißt das W + 1 Tage), nie vor dem Block des Datenbeginns.
 */
export function freshStart(
  from: number,
  W: number,
  dataStart: number,
  blockDays = LQZ_BLOCK_DAYS,
): number {
  const need = Math.floor(from / LZ_DAY_MS) * LZ_DAY_MS - (W + 1) * LZ_DAY_MS;
  return Math.max(blockOf(dataStart, blockDays), blockOf(need, blockDays));
}

/**
 * Ist der Zustand zum Zeitpunkt t (Tagesgrenze oder später) bei Rechenbeginn S exakt, also derselbe wie
 * bei einem beliebig früheren Beginn? Ja, wenn S ≤ Tagesbeginn(Tag(t) − W) − 30 min – mit S an einer
 * Tagesgrenze: S ≤ Tagesbeginn(t) − (W + 1) Tage – oder S der Datenbeginn ist (früher gibt es nichts).
 */
export function exactAt(t: number, S: number, W: number, firstBlock: number): boolean {
  if (S <= firstBlock) return true;
  return S <= Math.floor(t / LZ_DAY_MS) * LZ_DAY_MS - (W + 1) * LZ_DAY_MS;
}

/**
 * Zeilenhöhe der Darstellung (price_unit): die Chart-Zeile, wenn sie ein Vielfaches des Modellrasters G
 * ist; feiner als G → G (Hinweis „Raster"); gröber, aber kein Vielfaches → nächstes Vielfaches von G.
 */
export function displayRowUnits(chartRow: number, G: number): { D: number; coarser: boolean } {
  if (!(chartRow > 0) || chartRow <= G) return { D: G, coarser: chartRow < G };
  if (chartRow % G === 0) return { D: chartRow, coarser: false };
  return { D: Math.ceil(chartRow / G) * G, coarser: true };
}

// ---------------------------------------------------------------- Farbskala „Glut"

/** OKLab → sRGB (0…255, gekappt). */
export function oklabToRgb(L: number, a: number, b: number): [number, number, number] {
  const l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = L - 0.0894841775 * a - 1.291485548 * b;
  const l = l_ ** 3;
  const m = m_ ** 3;
  const s = s_ ** 3;
  const r = 4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const g = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const bb = -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s;
  const enc = (x: number) => {
    const c = Math.min(1, Math.max(0, x));
    return Math.round(255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055));
  };
  return [enc(r), enc(g), enc(bb)];
}

/** sRGB (0…255) → OKLab. */
export function rgbToOklab(c: readonly number[]): [number, number, number] {
  const lin = (v: number) => {
    const x = v / 255;
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  const [r, g, b] = [lin(c[0]!), lin(c[1]!), lin(c[2]!)];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

/**
 * Stützstellen der Skala „Glut" in OKLCH (Position, L, C, h): dunkles Indigo → gedämpftes Violett →
 * Bernstein → helles Gold. Dazwischen linear in OKLab (der Übergang Violett → Bernstein läuft so über ein
 * entsättigtes Mauve, nie über ein kräftiges Magenta – das bleibt den gemeldeten Long-Liquidationen).
 */
export const GLOW_STOPS: readonly (readonly [number, number, number, number])[] = [
  [0, 0.22, 0.05, 280],
  [0.4, 0.38, 0.11, 305],
  [0.75, 0.64, 0.14, 62],
  [1, 0.8, 0.13, 88],
];
export const LUT_SIZE = 256;
/** Deckkraft der Stufe i (0…1) vor der eingestellten Deckkraft: schwache Zonen durchscheinend. */
export const lutAlpha = (i: number) => 0.3 + 0.7 * i;

/** Farbe der Skala an der Stelle i ∈ [0, 1] (sRGB 0…255). */
export function glowColor(i: number): [number, number, number] {
  const x = Math.min(1, Math.max(0, i));
  let k = 0;
  while (k < GLOW_STOPS.length - 2 && x > GLOW_STOPS[k + 1]![0]) k++;
  const A = GLOW_STOPS[k]!;
  const B = GLOW_STOPS[k + 1]!;
  const f = (x - A[0]) / (B[0] - A[0]);
  const lab = (s: readonly number[]) => [
    s[1]!,
    s[2]! * Math.cos((s[3]! * Math.PI) / 180),
    s[2]! * Math.sin((s[3]! * Math.PI) / 180),
  ];
  const a = lab(A);
  const b = lab(B);
  return oklabToRgb(
    a[0]! + (b[0]! - a[0]!) * f,
    a[1]! + (b[1]! - a[1]!) * f,
    a[2]! + (b[2]! - a[2]!) * f,
  );
}

/** LUT (RGBA, LUT_SIZE Einträge, nicht vormultipliziert) der Skala mit Deckkraft je Stufe. */
export function glowLut(): Uint8ClampedArray {
  const out = new Uint8ClampedArray(LUT_SIZE * 4);
  for (let k = 0; k < LUT_SIZE; k++) {
    const i = k / (LUT_SIZE - 1);
    const [r, g, b] = glowColor(i);
    out[4 * k] = r;
    out[4 * k + 1] = g;
    out[4 * k + 2] = b;
    out[4 * k + 3] = Math.round(255 * lutAlpha(i));
  }
  return out;
}

/** Relative Leuchtdichte (WCAG) einer sRGB-Farbe. */
export function relLum(c: readonly number[]): number {
  const lin = (v: number) => {
    const x = v / 255;
    return x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * lin(c[0]!) + 0.7152 * lin(c[1]!) + 0.0722 * lin(c[2]!);
}
export const contrast = (a: readonly number[], b: readonly number[]) => {
  const x = relLum(a);
  const y = relLum(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
/** fg mit Deckkraft a über bg (sRGB, wie der Canvas mischt). */
export const over = (fg: readonly number[], a: number, bg: readonly number[]) =>
  [0, 1, 2].map((i) => fg[i]! * a + bg[i]! * (1 - a));

/**
 * Dämpfung unter Footprint-Zahlen: Deckkraft, mit der der Chart-Hintergrund über die Zonen in den
 * Preisspannen der Bars gelegt wird, wenn der Footprint Zahlen zeigt – so klein wie möglich, aber so,
 * dass die Zellschrift (#eef1f5) über jeder Zellfarbe (Palette bis 0,62 Deckkraft) und über der Zone
 * allein ≥ 4,5 : 1 behält (wie der W9-Test). Hängt von der eingestellten Deckkraft ab.
 */
export function fpDampAlpha(
  opacity: number,
  cells: readonly (readonly number[])[],
  cellAlphas: readonly number[],
  text: readonly number[],
  bg: readonly number[],
  lut: Uint8ClampedArray = glowLut(),
): number {
  const ok = (d: number) => {
    for (let k = 0; k < LUT_SIZE; k += 1) {
      const c = [lut[4 * k]!, lut[4 * k + 1]!, lut[4 * k + 2]!];
      const heat = over(c, (lut[4 * k + 3]! / 255) * opacity, bg);
      const damped = over(bg, d, heat);
      if (contrast(text, damped) < 4.5) return false;
      for (const cell of cells)
        for (const a of cellAlphas) if (contrast(text, over(cell, a, damped)) < 4.5) return false;
    }
    return true;
  };
  for (let d = 0; d <= 1.0001; d += 0.02) if (ok(d)) return Math.min(1, d);
  return 1;
}

// ---------------------------------------------------------------- Intensität

/** Hysterese des Intensitätsbezugs: neu erst, wenn p99 um mehr als 15 % abweicht. */
export const LQZ_REF_HYST = 0.15;
export const LQZ_REF_PERCENTILE = 0.99;

/**
 * p-Quantil der positiven Werte (values[0…n)) über ein logarithmisches Histogramm (O(n), ohne
 * Sortieren; relative Auflösung ≈ 1 %). 0 bei keinem positiven Wert.
 */
export function quantileLog(values: ArrayLike<number>, n: number, p = LQZ_REF_PERCENTILE): number {
  let max = 0;
  let cnt = 0;
  for (let i = 0; i < n; i++) {
    const v = values[i]!;
    if (v > 0) {
      cnt++;
      if (v > max) max = v;
    }
  }
  if (cnt === 0) return 0;
  const BINS = 1024;
  const SPAN = 12; // Dekaden unter dem Maximum
  const h = new Uint32Array(BINS);
  const k = BINS / SPAN;
  const lm = Math.log10(max);
  for (let i = 0; i < n; i++) {
    const v = values[i]!;
    if (!(v > 0)) continue;
    const b = Math.floor((lm - Math.log10(v)) * k);
    h[Math.min(BINS - 1, Math.max(0, b))]!++;
  }
  // Rang von oben: (1 − p) · cnt Werte liegen darüber
  const above = Math.floor((1 - p) * cnt);
  let acc = 0;
  for (let b = 0; b < BINS; b++) {
    acc += h[b]!;
    if (acc > above) return 10 ** (lm - (b + 0.5) / k);
  }
  return max;
}

/** Bezug mit Hysterese: bleibt, solange p höchstens 15 % abweicht (kein Flackern beim Scrollen). */
export function refHyst(prev: number | null, p: number, h = LQZ_REF_HYST): number {
  if (!(p > 0)) return prev ?? 0;
  if (prev === null || !(prev > 0)) return p;
  return p > prev * (1 + h) || p < prev / (1 + h) ? p : prev;
}

/**
 * LUT-Index einer Zelle oder −1 (durchsichtig): unter der Schwelle (Anteil `thr` des Bezugs) nichts;
 * sonst Intensität v/ref (gekappt), bei 'sqrt' die Wurzel daraus.
 */
export function lutIndex(v: number, ref: number, scale: LqzScale, thr: number): number {
  if (!(v > 0) || !(ref > 0) || v < thr * ref) return -1;
  const x = Math.min(1, v / ref);
  const i = scale === 'sqrt' ? Math.sqrt(x) : x;
  return Math.round(i * (LUT_SIZE - 1));
}

// ---------------------------------------------------------------- Zonen und Labels

export interface LqzZone {
  side: 0 | 1;
  /** Zeilen der Darstellung [r0, r1] und Zeile des Maximums */
  r0: number;
  r1: number;
  peak: number;
  /** Notional (USDT) der Zone */
  notional: number;
  /** größter Zeilenwert (zum Zusammenfassen) */
  peakV: number;
}

/** Täler zwischen zwei Gipfeln trennen Zonen erst, wenn sie unter 70 % des kleineren Gipfels liegen. */
export const LQZ_VALLEY = 0.7;

/**
 * Zonen einer Seite aus den Zeilenwerten (Zeile r0 + i, Werte v[i] ≥ 0, Notional n[i]): zusammenhängende
 * Zeilen mit Wert > 0, an lokalen Minima geteilt; benachbarte Teile werden wieder verbunden, solange das
 * Tal zwischen ihnen ≥ 70 % des kleineren Gipfels ist (Rauschen des Kerns teilt keine Zone).
 */
export function zonesOf(
  side: 0 | 1,
  r0: number,
  v: ArrayLike<number>,
  notional: ArrayLike<number>,
): LqzZone[] {
  const out: LqzZone[] = [];
  const n = v.length;
  let i = 0;
  while (i < n) {
    while (i < n && !(v[i]! > 0)) i++;
    if (i >= n) break;
    const a = i;
    while (i < n && v[i]! > 0) i++;
    const z = i - 1;
    // Teile an lokalen Minima
    const segs: { a: number; z: number; peak: number; valley: number }[] = [];
    let s0 = a;
    for (let k = a + 1; k < z; k++)
      if (v[k]! < v[k - 1]! && v[k]! <= v[k + 1]!) {
        segs.push({ a: s0, z: k - 1, peak: -1, valley: v[k]! });
        s0 = k;
      }
    segs.push({ a: s0, z, peak: -1, valley: 0 });
    for (const s of segs) {
      let p = s.a;
      for (let k = s.a; k <= s.z; k++) if (v[k]! > v[p]!) p = k;
      s.peak = p;
    }
    // verbinden, solange ein Tal hoch genug ist (größtes Verhältnis zuerst)
    for (;;) {
      let best = -1;
      let bestR = LQZ_VALLEY;
      for (let k = 0; k + 1 < segs.length; k++) {
        const m = Math.min(v[segs[k]!.peak]!, v[segs[k + 1]!.peak]!);
        const r = segs[k]!.valley / m;
        if (r >= bestR) {
          bestR = r;
          best = k;
        }
      }
      if (best < 0) break;
      const A = segs[best]!;
      const B = segs[best + 1]!;
      segs.splice(best, 2, {
        a: A.a,
        z: B.z,
        peak: v[A.peak]! >= v[B.peak]! ? A.peak : B.peak,
        valley: B.valley,
      });
    }
    for (const s of segs) {
      let sum = 0;
      for (let k = s.a; k <= s.z; k++) sum += notional[k]!;
      out.push({
        side,
        r0: r0 + s.a,
        r1: r0 + s.z,
        peak: r0 + s.peak,
        notional: sum,
        peakV: v[s.peak]!,
      });
    }
  }
  return out;
}

/** Die stärksten n Zonen (nach Notional), absteigend. */
export function topZones(zones: readonly LqzZone[], n: number): LqzZone[] {
  return [...zones]
    .sort((a, b) => b.notional - a.notional || a.peak - b.peak)
    .slice(0, Math.max(0, n));
}

/**
 * Labels ohne Überlappung: Wunschpositionen y (Mitte, CSS-px), Höhe h, Abstand gap, innerhalb [top,
 * bottom]. Reihenfolge nach y bleibt; jedes Label so nah wie möglich an seinem Wunsch. Passen nicht alle,
 * fallen die mit dem niedrigsten Rang (größerer Index in `rank`) weg. Liefert je Eingabe y oder null.
 */
export function placeLabels(
  ys: readonly number[],
  h: number,
  gap: number,
  top: number,
  bottom: number,
  rank: readonly number[] = ys.map((_, i) => i),
): (number | null)[] {
  const step = h + gap;
  const cap = Math.max(0, Math.floor((bottom - top + gap) / step));
  let keep = ys.map((_, i) => i);
  if (keep.length > cap) keep = [...keep].sort((a, b) => rank[a]! - rank[b]!).slice(0, cap);
  keep.sort((a, b) => ys[a]! - ys[b]! || a - b);
  const pos = keep.map((i) => Math.min(bottom - h / 2, Math.max(top + h / 2, ys[i]!)));
  // Gruppen zusammenschieben (je Gruppe um den Mittelwert der Wünsche), bis nichts mehr überlappt
  const groups = pos.map((y, k) => ({ start: k, n: 1, sum: y }));
  const place = (g: { start: number; n: number; sum: number }) => {
    let y0 = g.sum / g.n - ((g.n - 1) * step) / 2;
    y0 = Math.max(top + h / 2, Math.min(bottom - h / 2 - (g.n - 1) * step, y0));
    return y0;
  };
  for (let changed = true; changed;) {
    changed = false;
    for (let k = 0; k + 1 < groups.length; k++) {
      const A = groups[k]!;
      const B = groups[k + 1]!;
      if (place(A) + A.n * step > place(B) + 1e-9) {
        groups.splice(k, 2, { start: A.start, n: A.n + B.n, sum: A.sum + B.sum });
        changed = true;
        break;
      }
    }
  }
  const out: (number | null)[] = ys.map(() => null);
  for (const g of groups) {
    const y0 = place(g);
    for (let j = 0; j < g.n; j++) out[keep[g.start + j]!] = y0 + j * step;
  }
  return out;
}

// ---------------------------------------------------------------- Formate

const deNum = (v: number, d: number) =>
  v.toLocaleString('de-DE', { minimumFractionDigits: d, maximumFractionDigits: d });

/** Notional kurz und deutsch: „161,0 Mio.", „1,25 Mrd.", „850 Tsd.", „920". */
export function fmtNotionalDe(v: number): string {
  const a = Math.abs(v);
  if (a >= 1e9) return `${deNum(v / 1e9, 2)} Mrd.`;
  if (a >= 1e6) return `${deNum(v / 1e6, 1)} Mio.`;
  if (a >= 1e3) return `${deNum(v / 1e3, 0)} Tsd.`;
  return deNum(v, 0);
}

/** Label am rechten Rand: „S ≈161,0 Mio." (Short, oberhalb) bzw. „L ≈256,5 Mio." (Long, unterhalb). */
export function zoneLabel(side: 0 | 1, notional: number): string {
  return `${side === 0 ? 'L' : 'S'} ≈${fmtNotionalDe(notional)}`;
}

export const LQZ_REASON_TEXT: Record<string, string> = {
  oi_gap: 'OI-Lücke (keine Zugänge)',
  bars_missing: 'Kerzen fehlen',
  not_available: 'keine Daten',
};

/** CSS-Verlauf der Skala (Legende, Menü). */
export function glowCss(): string {
  const stops = [0, 0.2, 0.4, 0.6, 0.75, 0.9, 1].map((i) => {
    const [r, g, b] = glowColor(i);
    return `rgba(${r}, ${g}, ${b}, ${lutAlpha(i).toFixed(2)}) ${Math.round(i * 100)}%`;
  });
  return `linear-gradient(90deg, ${stops.join(', ')})`;
}

/** „erklärt" als Anteil kurz: 0,44 */
export function fmtShare(v: number | null): string {
  return v === null
    ? '–'
    : v.toLocaleString('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
