// Messwerkzeug (Etappe 4): Werte einer Messung von Punkt A nach B – rein, ohne DOM, getestet in
// test/measure.test.ts.
//
// Regeln (alle so gewählt, dass die Karte EXAKT zu den angezeigten Daten passt):
//  - Preis: Ganzzahl-Einheiten wie Bars/Achse; Δ und von/bis exakt (exactDecimal), % = Δ / Preis(A).
//  - Zeit: jeder Punkt gehört zu dem Bar, über dem er im Chart liegt – mit genau der Rundung, mit der
//    lightweight-charts einen Klick einem Bar zuordnet (Bar-Mitte ± ½ Bar-Abstand, Gleichstand links).
//    So ergibt „als Bereichsprofil anzeigen" (rangeFromBars über beide Bars) dieselbe Spanne wie zwei
//    Klicks mit „Bereichsprofil" an denselben Stellen. Bars, Dauer, von/bis und die Summen beziehen sich
//    auf genau diese Spanne [Beginn Bar A, Ende Bar B).
//  - Volumen und Delta: Summen von v bzw. b − s der Bars in der Spanne (Lots, ganzzahlig, exakt) –
//    dieselben Werte und Formate wie Hover/Stats. Präfixsummen je Datenstand (rev): je Abfrage
//    O(log n), neu aufgebaut nur, wenn sich die Bars ändern (Fenster, Live-Update).
//  - Teilweise geladen (Spanne ragt aus dem geladenen Fenster, innerhalb der Daten): keine Summe,
//    sondern „–" mit Hinweis, wie viele Bars geladen sind. Spannen über das Datenende (rechts vom
//    Live-Rand) bzw. vor den Datenanfang zählen nur die vorhandenen Bars, mit Hinweis.
//  - Live-Bars (vorläufig) zählen mit und sind gekennzeichnet; die Karte rechnet bei jedem neuen
//    Datenstand neu.
import { exactDecimal, fmtQty, groupDecimal } from '../format.ts';
import { rangeFromBars } from '../profile/model.ts';
import { fracLogical } from '../time-axis.ts';
import { displayZone, fmtShown, zoneLabel } from '../time-format.ts';

import type { MeasureMode } from './model.ts';
export type { MeasureMode } from './model.ts';

/**
 * Art der Messung aus der Geste (Pixel von A nach B): fast waagrecht (≤ 7° bzw. höchstens 4 px
 * senkrecht) = Zeit, fast senkrecht = Preis, sonst beides. Mit Umschalt ist die Geste exakt 0/45/90°.
 */
export const MEASURE_AXIS_PX = 4;
export const MEASURE_AXIS_SLOPE = 0.12;
export function classifyGesture(dx: number, dy: number): MeasureMode {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (ax <= MEASURE_AXIS_PX && ay <= MEASURE_AXIS_PX) return 'both';
  if (ay <= Math.max(MEASURE_AXIS_PX, ax * MEASURE_AXIS_SLOPE)) return 'time';
  if (ax <= Math.max(MEASURE_AXIS_PX, ay * MEASURE_AXIS_SLOPE)) return 'price';
  return 'both';
}

// ------------------------------------------------------------------ Bars

/** Was die Messung von einem Bar braucht (BarItem). */
export interface MeasureBar {
  readonly time: number;
  /** Volumen, Käufer, Verkäufer (Lots) */
  readonly v: number;
  readonly b: number;
  readonly s: number;
  readonly live?: boolean;
}

/** Bars der aktuellen Ansicht (Datenfenster des Charts) und ihr Umfang. */
export interface MeasureData {
  items: readonly MeasureBar[];
  tfSec: number;
  /** Datenstand: ändert sich mit jedem Fensterwechsel und Live-Update */
  rev: number;
  /** vom Fenster abgedeckte Zeit [from, to) in s (geladene Abschnitte) */
  cover: [number, number];
  /** Datenbereich [from, to) in s (Ende = Live-Rand) */
  data: [number, number];
}

/** Erster Index mit time ≥ t. */
function lowerBound(items: readonly MeasureBar[], t: number): number {
  let lo = 0;
  let hi = items.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (items[m]!.time < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/**
 * Beginn (s) des Bars, über dem die Zeit tSec im Chart liegt: logische Position wie die Zeichnungen
 * (fracLogical: Bar-Beginn = Bar-Mitte), dann die Klick-Rundung der Bibliothek (Index = ⌈L − ½⌉, auf
 * 10⁻⁶ geglättet). Außerhalb der Bars linear mit tf fortgesetzt; ohne Bars die Epoche-Raster-Mitte.
 */
export function barUnder(items: readonly MeasureBar[], tSec: number, tfSec: number): number {
  const n = items.length;
  const L = fracLogical(items, tSec, tfSec);
  if (L === null) return Math.ceil(Math.round((tSec / tfSec - 0.5) * 1e6) / 1e6) * tfSec;
  const i = Math.ceil(Math.round((L - 0.5) * 1e6) / 1e6);
  if (i < 0) return items[0]!.time + i * tfSec;
  if (i >= n) return items[n - 1]!.time + (i - (n - 1)) * tfSec;
  return items[i]!.time;
}

/** Präfixsummen über v, b − s und die Zahl der Live-Bars; neu nur bei neuem Datenstand. */
export class BarSums {
  private rev = Number.NaN;
  private ref: readonly MeasureBar[] | null = null;
  private n = -1;
  private cv = new Float64Array(1);
  private cd = new Float64Array(1);
  private cl = new Int32Array(1);
  /** Neuaufbauten (Messung/Tests) */
  builds = 0;

  sync(items: readonly MeasureBar[], rev: number): void {
    if (rev === this.rev && items === this.ref && items.length === this.n) return;
    const n = items.length;
    if (this.cv.length < n + 1) {
      this.cv = new Float64Array(n + 1);
      this.cd = new Float64Array(n + 1);
      this.cl = new Int32Array(n + 1);
    }
    for (let i = 0; i < n; i++) {
      const it = items[i]!;
      this.cv[i + 1] = this.cv[i]! + it.v;
      this.cd[i + 1] = this.cd[i]! + (it.b - it.s);
      this.cl[i + 1] = this.cl[i]! + (it.live ? 1 : 0);
    }
    this.rev = rev;
    this.ref = items;
    this.n = n;
    this.builds++;
  }

  /** Summen über die Indizes [i0, i1) */
  range(i0: number, i1: number): { v: number; d: number; live: number } {
    return {
      v: this.cv[i1]! - this.cv[i0]!,
      d: this.cd[i1]! - this.cd[i0]!,
      live: this.cl[i1]! - this.cl[i0]!,
    };
  }
}

// ------------------------------------------------------------------ Werte

export interface MeasurePoint {
  /** ms */
  t: number;
  /** Einheiten */
  p: number;
}

export interface PriceValues {
  /** Einheiten */
  from: number;
  to: number;
  delta: number;
  /** Δ / from · 100 (null bei from = 0) */
  pct: number | null;
}

export interface TimeValues {
  /** Spanne [from, to) in ms: Beginn von Bar A bis Ende von Bar B (wie das Bereichsprofil) */
  from: number;
  to: number;
  /** Zahl der Bars (tf-Intervalle) der Spanne */
  bars: number;
  /** Lots; null = nicht exakt bestimmbar (teilweise geladen, außerhalb der Daten) */
  vol: number | null;
  delta: number | null;
  /** geladene Bars in der Spanne */
  loaded: number;
  /** enthält vorläufige Live-Bars */
  live: boolean;
  /** Spanne ragt aus dem geladenen Fenster (innerhalb der Daten) */
  partial: boolean;
  /** Spanne reicht über das Datenende bzw. vor den Datenanfang */
  beyondEnd: boolean;
  beforeStart: boolean;
  /** Spanne liegt ganz außerhalb der Daten */
  outside: boolean;
}

export interface MeasureResult {
  mode: MeasureMode;
  price: PriceValues | null;
  time: TimeValues | null;
}

/** Preiswerte von A nach B (exakt in Einheiten). */
export function priceValues(a: number, b: number): PriceValues {
  const delta = b - a;
  return { from: a, to: b, delta, pct: a === 0 ? null : (delta / a) * 100 };
}

/** Zeitspanne [from, to) in ms der Bars unter A und B (= rangeFromBars wie das Bereichsprofil). */
export function measureSpan(
  items: readonly MeasureBar[],
  tA: number,
  tB: number,
  tfSec: number,
): [number, number] {
  return rangeFromBars(barUnder(items, tA / 1000, tfSec), barUnder(items, tB / 1000, tfSec), tfSec);
}

/** Zeitwerte der Spanne aus den Bars (Summen über Präfixsummen). */
export function timeValues(d: MeasureData, sums: BarSums, tA: number, tB: number): TimeValues {
  const tf = d.tfSec;
  const [from, to] = measureSpan(d.items, tA, tB, tf);
  const fs = from / 1000;
  const ts = to / 1000;
  const bars = Math.max(1, Math.round((ts - fs) / tf));
  const lo = Math.max(fs, d.data[0]);
  const hi = Math.min(ts, d.data[1]);
  const outside = !(lo < hi);
  const beyondEnd = ts > d.data[1];
  const beforeStart = fs < d.data[0];
  sums.sync(d.items, d.rev);
  const i0 = lowerBound(d.items, fs);
  const i1 = lowerBound(d.items, ts);
  const loaded = Math.max(0, i1 - i0);
  // nur der Teil innerhalb der Daten muss geladen sein
  const partial = !outside && (lo < d.cover[0] || hi > d.cover[1]);
  const r = sums.range(i0, Math.max(i0, i1));
  const exact = !outside && !partial;
  return {
    from,
    to,
    bars,
    vol: exact ? r.v : null,
    delta: exact ? r.d : null,
    loaded,
    live: r.live > 0,
    partial,
    beyondEnd,
    beforeStart,
    outside,
  };
}

/**
 * Alle Werte einer Messung. data = null (z. B. TPO-Ansicht ohne Chart-Bars): Zeitwerte null, der
 * Preis bleibt exakt.
 */
export function measureValues(
  a: MeasurePoint,
  b: MeasurePoint,
  mode: MeasureMode,
  data: MeasureData | null,
  sums: BarSums,
): MeasureResult {
  return {
    mode,
    price: mode === 'time' ? null : priceValues(a.p, b.p),
    time:
      mode === 'price' || !data || data.items.length === 0
        ? null
        : timeValues(data, sums, a.t, b.t),
  };
}

// ------------------------------------------------------------------ Text

/** Dauer in Tagen/Stunden/Minuten, z. B. „2 d 3 h 15 min", „45 min", „1 h". */
export function fmtDuration(ms: number): string {
  let m = Math.round(Math.abs(ms) / 60_000);
  const d = Math.floor(m / 1440);
  m -= d * 1440;
  const h = Math.floor(m / 60);
  m -= h * 60;
  const parts = [d ? `${d} d` : '', h ? `${h} h` : '', m ? `${m} min` : ''].filter(Boolean);
  return parts.length ? parts.join(' ') : '0 min';
}

/** Prozent mit zwei Stellen und Vorzeichen („+0.52 %", „−1.20 %", „0.00 %"). */
export function fmtPct(pct: number | null): string {
  if (pct === null || !Number.isFinite(pct)) return '–';
  const r = Math.round(pct * 100) / 100;
  if (r === 0) return '0.00 %';
  return `${r > 0 ? '+' : '-'}${Math.abs(r).toFixed(2)} %`;
}

export interface MeasureSym {
  name: string;
  priceDecimals: number;
  qtyDecimals: number;
}

/** Anzeige-Texte der Karte (gleiche Formate wie Hover/Stats/Bereichskarte). */
export interface MeasureText {
  mode: MeasureMode;
  /** +1 steigend, −1 fallend, 0 gleich/ohne Preis */
  dir: 1 | 0 | -1;
  price: null | { delta: string; pct: string; from: string; to: string };
  time: null | {
    bars: string;
    dur: string;
    range: string;
    vol: string;
    delta: string;
    /** Vorzeichen des Deltas für die Farbe */
    deltaDir: 1 | 0 | -1;
    note: string;
  };
  /** Zeitwerte gewollt, aber ohne Bars dieser Ansicht (TPO) */
  timeNote: string;
}

/** Zeitspanne wie die Bereichskarte: Zone einmal, an beiden Enden nur bei einem Wechsel. */
export function fmtSpan(a: number, b: number): string {
  const za = zoneLabel(a, displayZone());
  const zb = zoneLabel(b, displayZone());
  return za === zb
    ? `${fmtShown(a)} – ${fmtShown(b)} ${za}`
    : `${fmtShown(a)} ${za} – ${fmtShown(b)} ${zb}`;
}

export function measureText(r: MeasureResult, s: MeasureSym, timeless = ''): MeasureText {
  const quote = s.name.endsWith('USDT') ? 'USDT' : '';
  const base = s.name.replace(/USDT$/, '');
  const px = (u: number) => exactDecimal(u, s.priceDecimals);
  const q = (lots: number, signed = false) => `${fmtQty(lots, s.qtyDecimals, signed)} ${base}`;
  const p = r.price;
  const dir: 1 | 0 | -1 = !p ? 0 : p.delta > 0 ? 1 : p.delta < 0 ? -1 : 0;
  let time: MeasureText['time'] = null;
  const t = r.time;
  if (t) {
    const notes: string[] = [];
    if (t.outside) notes.push('außerhalb der Daten');
    else if (t.partial)
      notes.push(
        `nur teilweise geladen (${t.loaded} Bars geladen) – Ansicht verschieben lädt nach`,
      );
    else {
      if (t.beforeStart) notes.push('beginnt vor dem Datenanfang');
      if (t.beyondEnd) notes.push('reicht über das Datenende (bis jetzt)');
    }
    if (t.live && t.vol !== null) notes.push('mit vorläufigem Live-Bar');
    time = {
      bars: `${t.bars} ${t.bars === 1 ? 'Bar' : 'Bars'}`,
      dur: fmtDuration(t.to - t.from),
      range: fmtSpan(t.from, t.to),
      vol: t.vol === null ? '–' : q(t.vol),
      delta: t.delta === null ? '–' : q(t.delta, true),
      deltaDir: t.delta === null || t.delta === 0 ? 0 : t.delta > 0 ? 1 : -1,
      note: notes.join(' · '),
    };
  }
  return {
    mode: r.mode,
    dir,
    price: p
      ? {
          delta: `${groupDecimal(px(p.delta), true)}${quote ? ` ${quote}` : ''}`,
          pct: fmtPct(p.pct),
          from: px(p.from),
          to: px(p.to),
        }
      : null,
    time,
    timeNote: r.mode !== 'price' && !t ? timeless : '',
  };
}

/** Eine Zeile für eine angeheftete Messung im Chart (Canvas-Etikett). */
export function measureLabel(t: MeasureText): string {
  const parts: string[] = [];
  if (t.price) parts.push(`${t.price.delta} (${t.price.pct})`);
  if (t.time) parts.push(`${t.time.bars} · ${t.time.dur}`);
  else if (t.timeNote) parts.push('Zeit –');
  return parts.join(' · ');
}
