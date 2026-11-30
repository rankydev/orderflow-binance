// Tiefenleiste (Etappe B): reine Teile – URL-Parameter, Skalierung, Zeilen im sichtbaren Preisbereich,
// kumulierte Mengen und Hover-Text. Der Stand kommt aus dem Live-Strom (book-wire.ts, DepthBook) und wird
// mit depthView aufs Zeilenraster des Charts verdichtet. Nur der AKTUELLE Stand (keine Historie; die
// Heatmap aus book_1m folgt in Etappe C).
import type { DepthRow, DepthView } from '@orderflow/core/browser';

export type DepthScale = 'lin' | 'sqrt';

export interface DepthParams {
  /** Tiefenleiste an (dp=1); Standard aus */
  on: boolean;
  /** Breite in CSS-px (dpw) */
  w: number;
  /** Skalierung relativ zum sichtbaren Maximum (dps) */
  scale: DepthScale;
}

export const DEPTH_W_DEFAULT = 90;
export const DEPTH_W_MIN = 40;
export const DEPTH_W_MAX = 240;
export const DEPTH_WIDTHS: readonly number[] = [60, 90, 120, 160, 200];
export const DEPTH_DEFAULT: DepthParams = { on: false, w: DEPTH_W_DEFAULT, scale: 'sqrt' };

export function parseDepthParams(q: URLSearchParams): DepthParams {
  const w = Number(q.get('dpw'));
  const s = q.get('dps');
  return {
    on: q.get('dp') === '1',
    w: Number.isInteger(w) && w >= DEPTH_W_MIN && w <= DEPTH_W_MAX ? w : DEPTH_W_DEFAULT,
    scale: s === 'lin' ? 'lin' : 'sqrt',
  };
}

/** Query-Teil (mit &): nur wenn an; Breite/Skalierung nur abweichend vom Standard. */
export function depthParamsQuery(p: DepthParams): string {
  if (!p.on) return '';
  let q = '&dp=1';
  if (p.w !== DEPTH_W_DEFAULT) q += `&dpw=${p.w}`;
  if (p.scale !== DEPTH_DEFAULT.scale) q += `&dps=${p.scale}`;
  return q;
}

/** Balkenlänge (0…1) einer Menge relativ zum sichtbaren Maximum. */
export function barFrac(q: number, max: number, scale: DepthScale): number {
  if (!(max > 0) || !(q > 0)) return 0;
  const f = scale === 'sqrt' ? Math.sqrt(q / max) : q / max;
  return Math.min(1, f);
}

/** Zeilen, die den Preisbereich [lo, hi) (price_unit) berühren, und ihr größter Einzelwert. */
export function visibleRows(
  v: DepthView,
  lo: number,
  hi: number,
): { rows: DepthRow[]; max: number } {
  const rows = v.rows.filter((r) => r.px + v.h > lo && r.px < hi);
  let max = 0;
  for (const r of rows) max = Math.max(max, r.bid, r.ask);
  return { rows, max };
}

/** Kumuliert ab best bid (abwärts) bzw. best ask (aufwärts) bis einschließlich der Zeile px. */
export function cumulative(v: DepthView, px: number): { bid: number; ask: number } {
  let bid = 0;
  let ask = 0;
  for (const r of v.rows) {
    if (r.px >= px) bid += r.bid;
    if (r.px <= px) ask += r.ask;
  }
  return { bid, ask };
}

export const DEPTH_NOTE = 'nur sichtbare Limit-Orders (L2), ohne versteckte/Iceberg-Anteile';
