// VA-Ausbruch mit/ohne erhöhtes Volumen – kleine, beschreibende Auswertung (docs/KONZEPT-DAILY-BIAS.md §17).
// Frage des Nutzers: „Preis bricht aus der VA aus, mit erhöhtem Volumen verglichen mit den vorherigen n Kerzen → bleibt er
// dabei eher draußen, als wenn ohne erhöhtes Volumen ausgebrochen wird?" Zusatz: Delta der Ausbruchskerze (Gegenseite).
//
// Rein, ohne I/O: Kerzen eines Zeitrahmens aus 1-min-Spalten, Ausbruchserkennung (Scharfschalten, erster/Wiederholung),
// Merkmale zum Ausbruchszeitpunkt, Ergebnisgrößen im 60-min-Fenster danach, Gruppen und Block-Bootstrap über Tage.
// Laden und Bericht: va-breakout-run.ts. Kein Labor-Versuch, kein Eintrag in trials.jsonl.
//
// Die Konstanten VB sind vor dem ersten Lauf festgeschrieben (Commit im Bericht) und werden danach nicht verändert.
import { DEV_FROM, DEV_TO, LAB_SEED, MIN_BLOCK_DAYS, rng } from '@orderflow/core/lab';

export const VB = {
  symbols: ['BTCUSDT', 'ETHUSDT'],
  /** Zeitrahmen in Minuten, Raster ab 00:00 UTC */
  tfs: [1, 5],
  /** VA des UTC-Vortags: vp = Volumenprofil, tpo = TPO (sessionLevels des Labors, VA 70 %, Zeilenmitte) */
  variants: ['vp', 'tpo'],
  /** nur freier Entwicklungszeitraum; Vorlauf davor nur für Vortageswerte */
  from: DEV_FROM,
  to: DEV_TO,
  /** zweite Hälfte ab (je 274 Tage) */
  halfFrom: '2025-12-01',
  /** Volumen-Quotient: Volumen der Ausbruchskerze ÷ Median der n Kerzen davor (gleicher Zeitrahmen) */
  volLookback: 20,
  /** „erhöht" ab diesem Quotienten */
  elevated: 1.5,
  /** feste Stufen: < 1,0 / 1,0–1,5 / 1,5–2,5 / ≥ 2,5 */
  tiers: [1.0, 1.5, 2.5],
  /** Schluss noch außerhalb nach h Minuten */
  horizons: [15, 30, 60],
  /** Fenster der Ergebnisgrößen in Minuten (ab Schluss der Ausbruchskerze) */
  windowMin: 60,
  /** 1-min-ATR: mittlere 1-min-Spanne (Hoch − Tief) der 60 Minuten vor Beginn der Ausbruchskerze, ≥ 30 Kerzen */
  atrMin: 60,
  atrMinBars: 30,
  /** Gruppen darunter: „zu wenige Fälle" */
  minGroup: 30,
  /** Block-Bootstrap wie im Labor: stationär, Blocklänge 10 Tage, 10 000 Ziehungen, fester Startwert, 90-%-Bereich */
  bootDraws: 10_000,
  blockLen: MIN_BLOCK_DAYS,
  seed: LAB_SEED,
} as const;

export type Variant = 'vp' | 'tpo';
export type Edge = 'up' | 'down';

/**
 * Durchgehende 1-min-Reihe eines Symbols: Index i = Minute ab `firstDay` 00:00 UTC. NaN = Minute fehlt.
 * `endIdx` (exklusiv) = erste Minute, die nicht gelesen werden darf (Sperre: Tage ab 2026-09-01).
 */
export interface MinuteSeries {
  firstDay: number;
  h: Float64Array;
  l: Float64Array;
  c: Float64Array;
  /** Volumen (Kline) */
  v: Float64Array;
  /** Taker-Kauf − Taker-Verkauf (Kline) */
  delta: Float64Array;
  endIdx: number;
}

export interface Va {
  vah: number;
  val: number;
}

export interface Bar {
  /** erste Minute (Index in der Reihe) */
  start: number;
  h: number;
  l: number;
  c: number;
  v: number;
  delta: number;
}

/** Kerze des Zeitrahmens tf ab Minute `start`; null, wenn eine Minute fehlt oder hinter `endIdx` läge. */
export function barAt(s: MinuteSeries, start: number, tf: number): Bar | null {
  if (start < 0 || start + tf > s.endIdx || start + tf > s.c.length) return null;
  let h = -Infinity;
  let l = Infinity;
  let v = 0;
  let delta = 0;
  for (let i = start; i < start + tf; i++) {
    const c = s.c[i]!;
    if (Number.isNaN(c) || Number.isNaN(s.v[i]!) || Number.isNaN(s.delta[i]!)) return null;
    if (s.h[i]! > h) h = s.h[i]!;
    if (s.l[i]! < l) l = s.l[i]!;
    v += s.v[i]!;
    delta += s.delta[i]!;
  }
  return { start, h, l, c: s.c[start + tf - 1]!, v, delta };
}

export const inside = (c: number, va: Va): boolean => c >= va.val && c <= va.vah;
export const outsideOn = (c: number, va: Va, edge: Edge): boolean =>
  edge === 'up' ? c > va.vah : c < va.val;

export interface Breakout {
  day: number;
  edge: Edge;
  /** 0 = erster des Tages an dieser Kante, 1, 2, … = Wiederholungen */
  rep: number;
  bar: Bar;
}

/**
 * Ausbrüche eines Tages (Kerzen mit Beginn im Tag, Raster ab 00:00). Ausbruch = erste Kerze, die über VAH bzw. unter VAL
 * schließt, nachdem zuvor (am selben Tag) mindestens eine Kerze innerhalb [VAL, VAH] geschlossen hat. Jeder Ausbruch und
 * jede fehlende Kerze entschärft; scharf erst wieder nach einem Schluss innerhalb. Nur Kerzen bis zum Ausbruch werden
 * gelesen (kein Zukunftswissen).
 */
export function detectBreakouts(s: MinuteSeries, day: number, va: Va, tf: number): Breakout[] {
  const out: Breakout[] = [];
  const base = (day - s.firstDay) * 1440;
  let armed = false;
  const reps = { up: 0, down: 0 };
  for (let k = 0; k < 1440 / tf; k++) {
    const b = barAt(s, base + k * tf, tf);
    if (!b) {
      armed = false;
      continue;
    }
    if (inside(b.c, va)) {
      armed = true;
      continue;
    }
    if (!armed) continue;
    const edge: Edge = b.c > va.vah ? 'up' : 'down';
    out.push({ day, edge, rep: reps[edge]++, bar: b });
    armed = false;
  }
  return out;
}

const median = (xs: number[]): number => {
  const a = [...xs].sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m]! : (a[m - 1]! + a[m]!) / 2;
};

/** Volumen der Kerze ÷ Median der n vollständigen Kerzen davor; null, wenn eine fehlt oder der Median 0 ist. */
export function volRatio(s: MinuteSeries, bar: Bar, tf: number, n = VB.volLookback): number | null {
  const vs: number[] = [];
  for (let j = 1; j <= n; j++) {
    const b = barAt(s, bar.start - j * tf, tf);
    if (!b) return null;
    vs.push(b.v);
  }
  const m = median(vs);
  return m > 0 ? bar.v / m : null;
}

/** 1-min-ATR vor Beginn der Kerze: mittlere Spanne der vorhandenen Minuten in [start − 60, start); null unter 30. */
export function atr1m(s: MinuteSeries, start: number): number | null {
  let sum = 0;
  let n = 0;
  for (let i = Math.max(0, start - VB.atrMin); i < start; i++) {
    if (Number.isNaN(s.c[i]!)) continue;
    sum += s.h[i]! - s.l[i]!;
    n++;
  }
  return n >= VB.atrMinBars && sum > 0 ? sum / n : null;
}

export interface Outcome {
  /** Schluss nach 15/30/60 min noch außerhalb (auf der Ausbruchsseite) */
  outAt: boolean[];
  /** keine Kerze des Zeitrahmens schließt binnen 60 min wieder innerhalb */
  staysOut: boolean;
  /** Anteil der 60 1-min-Schlüsse außerhalb (Ausbruchsseite) */
  timeOut: number;
  /** größte Bewegung in Ausbruchsrichtung bzw. dagegen ab Schluss, in Preis-Einheiten */
  mfe: number;
  mae: number;
}

export type OutcomeFail = 'gesperrt' | 'luecke';

/** Ergebnisgrößen ab Minute `end` (= Schluss der Ausbruchskerze); darf in den Folgetag laufen, nie über endIdx. */
export function outcomeOf(
  s: MinuteSeries,
  end: number,
  close: number,
  va: Va,
  edge: Edge,
  tf: number,
): Outcome | OutcomeFail {
  const W = VB.windowMin;
  if (end + W > s.endIdx) return 'gesperrt';
  if (end + W > s.c.length) return 'luecke';
  for (let i = end; i < end + W; i++) if (Number.isNaN(s.c[i]!)) return 'luecke';
  let nOut = 0;
  let hi = -Infinity;
  let lo = Infinity;
  for (let i = end; i < end + W; i++) {
    if (outsideOn(s.c[i]!, va, edge)) nOut++;
    if (s.h[i]! > hi) hi = s.h[i]!;
    if (s.l[i]! < lo) lo = s.l[i]!;
  }
  let staysOut = true;
  for (let j = 0; j < W / tf; j++) if (inside(s.c[end + j * tf + tf - 1]!, va)) staysOut = false;
  const up = edge === 'up';
  return {
    outAt: VB.horizons.map((h) => outsideOn(s.c[end + h - 1]!, va, edge)),
    staysOut,
    timeOut: nOut / W,
    mfe: Math.max(0, up ? hi - close : close - lo),
    mae: Math.max(0, up ? close - lo : hi - close),
  };
}

export interface VbEvent {
  sym: string;
  tf: number;
  variant: Variant;
  day: number;
  edge: Edge;
  rep: number;
  /** VP-Level des Vortags mit Tail-Verlust > 0,1 % (Labor-Markierung) */
  tail: boolean;
  /** Schluss der Ausbruchskerze (ms UTC) = Beginn des Ergebnisfensters (nur Ausgabe) */
  tClose: number;
  /** VA des Vortags und 1-min-ATR zum Ausbruch, in Preis-Einheiten des Symbols (nur Ausgabe) */
  vah: number;
  val: number;
  atr: number;
  volRatio: number;
  /** Delta der Ausbruchskerze in Ausbruchsrichtung (> 0); 0 zählt als „gegen" */
  deltaWith: boolean;
  /** Spanne der Ausbruchskerze ÷ ATR */
  sizeAtr: number;
  /** Abstand des Schlusses zur Kante ÷ ATR */
  distAtr: number;
  outAt: boolean[];
  staysOut: boolean;
  timeOut: number;
  mfeAtr: number;
  maeAtr: number;
}

export type DropReason = 'keine_volumenbasis' | 'keine_atr' | 'fenster_luecke' | 'fenster_gesperrt';

/** Merkmale und Ergebnisgrößen eines Ausbruchs; Merkmale nur aus Minuten < Schluss der Ausbruchskerze. */
export function evaluate(
  s: MinuteSeries,
  b: Breakout,
  va: Va,
  tf: number,
  meta: { sym: string; variant: Variant; tail: boolean },
): VbEvent | DropReason {
  const vr = volRatio(s, b.bar, tf);
  if (vr === null) return 'keine_volumenbasis';
  const atr = atr1m(s, b.bar.start);
  if (atr === null) return 'keine_atr';
  const end = b.bar.start + tf;
  const o = outcomeOf(s, end, b.bar.c, va, b.edge, tf);
  if (o === 'gesperrt') return 'fenster_gesperrt';
  if (o === 'luecke') return 'fenster_luecke';
  const dir = b.edge === 'up' ? 1 : -1;
  return {
    ...meta,
    tf,
    day: b.day,
    edge: b.edge,
    rep: b.rep,
    tClose: (s.firstDay * 1440 + end) * 60_000,
    vah: va.vah,
    val: va.val,
    atr,
    volRatio: vr,
    deltaWith: dir * b.bar.delta > 0,
    sizeAtr: (b.bar.h - b.bar.l) / atr,
    distAtr: (b.edge === 'up' ? b.bar.c - va.vah : va.val - b.bar.c) / atr,
    outAt: o.outAt,
    staysOut: o.staysOut,
    timeOut: o.timeOut,
    mfeAtr: o.mfe / atr,
    maeAtr: o.mae / atr,
  };
}

/** Volumenstufe 0 … 3 (< 1,0 / 1,0–1,5 / 1,5–2,5 / ≥ 2,5). */
export const tierOf = (vr: number): number => VB.tiers.filter((t) => vr >= t).length;
export const isElevated = (e: Pick<VbEvent, 'volRatio'>): boolean => e.volRatio >= VB.elevated;

// ------------------------------------------------------------------------------------- Bootstrap über Tage

/** Quantil mit linearer Interpolation (wie lab/stats.ts). */
export function quantile(sorted: ArrayLike<number>, q: number): number {
  if (!sorted.length) return NaN;
  const pos = q * (sorted.length - 1);
  const i = Math.floor(pos);
  const f = pos - i;
  return i + 1 < sorted.length ? sorted[i]! * (1 - f) + sorted[i + 1]! * f : sorted[i]!;
}

/**
 * Indexfolgen des stationären Block-Bootstraps (Politis/Romano, zirkulär, mittlere Blocklänge L) über n Tage: je
 * Ziehung n Tagesindizes; gleiche Folge wie lab/stats.ts bootstrap.
 */
export function bootIndices(
  n: number,
  draws: number = VB.bootDraws,
  blockLen: number = VB.blockLen,
  seed: number = VB.seed,
): Int32Array {
  const rand = rng(seed);
  const out = new Int32Array(draws * n);
  const p = 1 / blockLen;
  for (let b = 0; b < draws; b++) {
    let i = Math.floor(rand() * n);
    for (let k = 0; k < n; k++) {
      if (k > 0) i = rand() < p ? Math.floor(rand() * n) : (i + 1) % n;
      out[b * n + k] = i;
    }
  }
  return out;
}

export interface Interval {
  lo: number;
  hi: number;
}

/**
 * Anteile (Summe Zähler ÷ Summe Nenner je Ziehung) und Unterschiede zweier Anteile, 90-%-Bereich (5./95. Perzentil).
 * `rows[day][2q]` = Zähler, `rows[day][2q + 1]` = Nenner der Größe q. Ziehungen mit Nenner 0 zählen nicht.
 */
export function bootRatios(
  rows: readonly Float64Array[],
  idx: Int32Array,
  specs: readonly ({ ratio: number } | { diff: [number, number] })[],
): (Interval | null)[] {
  const n = rows.length;
  const cols = rows[0]?.length ?? 0;
  const draws = n ? idx.length / n : 0;
  const vals = specs.map(() => [] as number[]);
  const acc = new Float64Array(cols);
  // nur Tage mit Ereignissen tragen bei
  const nz = rows.map((r) => r.some((x) => x !== 0));
  for (let b = 0; b < draws; b++) {
    acc.fill(0);
    for (let k = 0; k < n; k++) {
      const i = idx[b * n + k]!;
      if (!nz[i]) continue;
      const r = rows[i]!;
      for (let c = 0; c < cols; c++) acc[c]! += r[c]!;
    }
    const ratio = (q: number) => (acc[2 * q + 1]! > 0 ? acc[2 * q]! / acc[2 * q + 1]! : NaN);
    specs.forEach((sp, j) => {
      const x = 'ratio' in sp ? ratio(sp.ratio) : ratio(sp.diff[0]) - ratio(sp.diff[1]);
      if (Number.isFinite(x)) vals[j]!.push(x);
    });
  }
  return vals.map((xs) => {
    if (!xs.length) return null;
    const s = Float64Array.from(xs).sort();
    return { lo: quantile(s, 0.05), hi: quantile(s, 0.95) };
  });
}
