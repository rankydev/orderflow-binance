// DrawHost-Adapter der TPO-Ansicht (Etappe 5): Zeichnungen auf dem TPO-Canvas. Rein, ohne DOM,
// getestet in test/tpo-host.test.ts.
//
//  - y exakt über den Preis (gleiche lineare Preisskala wie die TPO-Zeilen).
//  - x angenähert: Tag(t) → Spalte (Tagesgrenze mit Sitzungs-Offset offsetH, wie die TPO-Tage), Anteil
//    des Tages → Lage innerhalb der Spalte. Eine TPO-Spalte hat keine lineare Zeitachse (ihre Breite
//    ist die TPO-Anzahl), daher ist jede Zeitlage innerhalb der Spalte nur eine Näherung (approx).
//  - Rechteck als Preisband über die ganzen Spalten der überstrichenen Tage (bandOf).
import type { DrawHost } from './host.ts';
import { exactDecimal } from '../format.ts';
import { fmtShown } from '../time-format.ts';

export const TPO_DAY_MS = 86_400_000;

/** Geometrie der TPO-Ansicht eines Frames (CSS-px des Canvas). */
export interface TpoGeom {
  /** Breite der Zeichenfläche (ohne Preisachse) */
  pw: number;
  /** Höhe der Preisfläche (ohne Kopf/Fuß) und Höhe des Kopfs */
  ph: number;
  headerH: number;
  /** Spaltenbreite je Tag und Verschiebung (px) */
  colW: number;
  scrollPx: number;
  /** letzter Profiltag mit Daten (Tagesnummer) */
  dLast: number;
  /** Tagesgrenze in Stunden (Sitzungs-Offset) */
  offsetH: number;
  /** sichtbarer Preisbereich (Einheiten) */
  pTop: number;
  pBot: number;
  priceDecimals: number;
}

/** Tag (Nummer) eines Zeitpunkts mit Sitzungs-Offset (= tpoDayOf). */
export function dayOf(tMs: number, offsetH: number): number {
  return Math.floor((tMs - offsetH * 3_600_000) / TPO_DAY_MS);
}

/** Beginn (ms) des Tages d mit Sitzungs-Offset (= tpoDayStart). */
export function dayStart(d: number, offsetH: number): number {
  return d * TPO_DAY_MS + offsetH * 3_600_000;
}

/** Linke Kante (px) der Spalte des Tages d (wie TpoView.dayX). */
export function columnX(g: TpoGeom, d: number): number {
  return g.pw - (g.dLast - d + 1) * g.colW + g.scrollPx;
}

/** x einer Zeit: Spalte ihres Tages + Anteil des Tages · Spaltenbreite (Näherung). */
export function tpoXOfTime(g: TpoGeom, tMs: number): number {
  const d = dayOf(tMs, g.offsetH);
  const f = (tMs - dayStart(d, g.offsetH)) / TPO_DAY_MS;
  return columnX(g, d) + f * g.colW;
}

/** Umkehrung: Zeit an x (Tag der Spalte unter x, Anteil = Lage in der Spalte). */
export function tpoTimeOfX(g: TpoGeom, x: number): number {
  const q = (x - g.pw - g.scrollPx) / g.colW + g.dLast + 1;
  const d = Math.floor(q);
  return dayStart(d, g.offsetH) + (q - d) * TPO_DAY_MS;
}

/**
 * Spalten der Spanne [t0, t1): von der linken Kante des Tages von t0 bis zur rechten Kante des Tages,
 * der t1 − 1 ms enthält (ein Rechteck bis genau zur Tagesgrenze endet in der Spalte davor).
 */
export function tpoBand(g: TpoGeom, t0: number, t1: number): [number, number] {
  const a = dayOf(t0, g.offsetH);
  const b = Math.max(a, dayOf(Math.max(t0, t1 - 1), g.offsetH));
  return [columnX(g, a), columnX(g, b) + g.colW];
}

/**
 * Zeitanker eines im TPO gezeichneten Rechtecks: Tagesgrenzen der überstrichenen Spalten – Beginn des
 * ersten bis Beginn des Tages nach dem letzten (im Chart genau diese Tage).
 */
export function tpoBandAnchors(g: TpoGeom, tA: number, tB: number): [number, number] {
  const a = dayOf(Math.min(tA, tB), g.offsetH);
  const b = dayOf(Math.max(tA, tB), g.offsetH);
  return [dayStart(a, g.offsetH), dayStart(b + 1, g.offsetH)];
}

export function tpoYOfPrice(g: TpoGeom, u: number): number {
  return g.headerH + ((g.pTop - u) / (g.pTop - g.pBot)) * g.ph;
}

export function tpoPriceOfY(g: TpoGeom, y: number): number {
  return g.pTop - ((y - g.headerH) / g.ph) * (g.pTop - g.pBot);
}

/** DrawHost der TPO-Ansicht für einen Frame. */
export function tpoDrawHost(g: TpoGeom): DrawHost {
  return {
    xOfTime: (t) => tpoXOfTime(g, t),
    timeOfX: (x) => tpoTimeOfX(g, x),
    yOfPrice: (u) => tpoYOfPrice(g, u),
    priceOfY: (y) => tpoPriceOfY(g, y),
    size: () => ({ w: g.pw, h: g.headerH + g.ph }),
    fmtPrice: (u) => exactDecimal(Math.round(u), g.priceDecimals),
    fmtTime: (t) => fmtShown(t),
    approx: true,
    bandOf: (t0, t1) => tpoBand(g, t0, t1),
    bandAnchors: (a, b) => tpoBandAnchors(g, a, b),
    top: g.headerH,
  };
}
