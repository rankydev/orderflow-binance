// Klassenregel Regelversion 1 (Festlegung §1.6): vier Ausgänge, vollständig und überschneidungsfrei, die
// Reihenfolge entscheidet. Nur aus gespeicherten Feldern – später mit anderen Schwellen neu rechenbar.
// Ganzzahlig: Vergleiche mit F als Notional (Menge · P ≥ F), 0,5 · V0 als 2 · C ≥ V0.
import { CLS, FLAG, RULE } from './types.ts';

export interface ClassInput {
  px: number;
  g: number;
  v0: number | null;
  v1: (number | null)[];
  xmax: (number | null)[];
}

export interface Derived {
  /** Rückgang des Sichtbaren V0 − V1(1 s) */
  r: number;
  /** Nachschub (Untergrenze) max(0, G − R) */
  n: number;
  /** Rückzug ohne Trades max(0, R − G) */
  c: number;
}

export function derive(g: number, v0: number, v1: number): Derived {
  const r = v0 - v1;
  return { r, n: Math.max(0, g - r), c: Math.max(0, r - g) };
}

/** X-Schwelle der Standardklassen in Ticks (eine Zeile). */
export const X_TICKS = 10;

export function classify(e: ClassInput, minNotional: number): number {
  const v1 = e.v1[RULE.V1_STD];
  const x10 = e.xmax[RULE.X_STD];
  if (e.v0 === null || v1 === null || v1 === undefined || x10 === null || x10 === undefined)
    return CLS.NONE;
  // vorher und nachher nichts sichtbar: weder Wand noch Nachschub messbar (nicht „Wand hält")
  if (e.v0 === 0 && v1 === 0) return CLS.NONE;
  const { n, c } = derive(e.g, e.v0, v1);
  if (x10 >= X_TICKS || (v1 === 0 && 2 * c < e.v0)) return CLS.BREAK;
  if (2 * c >= e.v0 && c * e.px >= minNotional) return CLS.PULL;
  if (v1 > 0 && n >= e.v0 && n * e.px >= minNotional) return CLS.REFILL;
  return CLS.HOLD;
}

export interface MergeInput {
  /** Kennzeichen; Zeilen der Stichprobe unter F (SAMPLED_BELOW_F) sind nicht zusammenfassbar */
  flags?: number;
  t0: number;
  tLast: number;
  g: number;
  v0: number | null;
  v1: (number | null)[];
  gSmallBetween: number;
}

/**
 * Nachträgliches Zusammenfassen aufeinanderfolgender gespeicherter Episoden derselben Stufe (Pause > 1 s, Festlegung
 * §1.3): G = Σ G plus die dazwischen gehandelte Menge nicht gespeicherter Episoden (g_small_between), V0 der ersten,
 * V1(1 s) der letzten. Der Nachschub teleskopiert damit exakt: N = ΣG − V0_erste + V1_letzte (abgeschnitten bei 0).
 * approx: es lagen nicht gespeicherte Episoden dazwischen (deren Buchwerte unbekannt, ihre Menge ist enthalten).
 */
export function mergeEpisodes(rows: readonly MergeInput[]): {
  t0: number;
  tLast: number;
  g: number;
  v0: number | null;
  v1: number | null;
  n: number | null;
  c: number | null;
  approx: boolean;
} {
  if (!rows.length) throw new Error('mergeEpisodes: leer');
  // Stichprobe unter F steckt schon in g_small_between der nächsten gespeicherten Episode: mitzählen hieße G doppelt
  if (rows.some((r) => ((r.flags ?? 0) & FLAG.SAMPLED_BELOW_F) !== 0))
    throw new Error(
      'mergeEpisodes: Zeilen der Stichprobe unter F (SAMPLED_BELOW_F) nicht zusammenfassen',
    );
  const first = rows[0]!;
  const last = rows[rows.length - 1]!;
  let g = 0;
  let approx = false;
  rows.forEach((r, i) => {
    g += r.g;
    if (i > 0) {
      g += r.gSmallBetween;
      if (r.gSmallBetween > 0) approx = true;
    }
  });
  const v1 = last.v1[RULE.V1_STD] ?? null;
  const d = first.v0 !== null && v1 !== null ? derive(g, first.v0, v1) : null;
  return {
    t0: first.t0,
    tLast: last.tLast,
    g,
    v0: first.v0,
    v1,
    n: d ? d.n : null,
    c: d ? d.c : null,
    approx,
  };
}
