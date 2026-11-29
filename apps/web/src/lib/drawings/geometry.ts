// Geometrie der Zeichnungen im Bildschirmraum (CSS-px der Chart-Pane): Treffertest, Griffe,
// Winkelbeschränkung, Magnet. Reine Funktionen, getestet in test/drawings-geometry.test.ts.
import type { DrawKind } from './model.ts';

export interface Pt {
  x: number;
  y: number;
}

/** Zeichnung in Pixeln für einen Frame (x/y null = über die ganze Breite/Höhe, z. B. hline/vline). */
export interface ScreenShape {
  id: string;
  kind: DrawKind;
  /** Ankerpunkte in Pixeln (hline: y gültig, x = Lage des Griffs; vline: x gültig, y = Griff) */
  pts: Pt[];
  locked: boolean;
  /**
   * Gezeichnete Fläche, wenn sie über die Punkte hinausgeht (Zeitmessung: Band über die ganze Höhe,
   * Preismessung: über die ganze Breite) – für Sichtbarkeit und den Klick in die flüchtige Messung.
   */
  band?: { x0: number; y0: number; x1: number; y1: number };
}

/** Größter Abstand eines Treffers (Linie, Kante, Griff) in CSS-px. */
export const HIT_PX = 6;
/** Magnet: größter Abstand zu einem Rastpunkt (CSS-px). */
export const SNAP_PX = 8;

/** Abstand des Punkts p zur Strecke a–b (b = a: Punktabstand). */
export function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  let u = l2 === 0 ? 0 : ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2;
  u = Math.max(0, Math.min(1, u));
  return Math.hypot(p.x - (a.x + u * dx), p.y - (a.y + u * dy));
}

/** Abstand zum Strahl ab a durch b (über b hinaus unbegrenzt). */
export function distToRay(p: Pt, a: Pt, b: Pt): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (l2 === 0) return Math.hypot(p.x - a.x, p.y - a.y);
  const u = Math.max(0, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2);
  return Math.hypot(p.x - (a.x + u * dx), p.y - (a.y + u * dy));
}

/**
 * Endpunkt eines Strahls ab a durch b am Rand des Rechtecks [0, W] × [0, H] (oder b selbst, falls der
 * Strahl das Rechteck nicht weiter durchläuft). Etwas über den Rand hinaus, damit die Linie bis an den
 * Rand gezeichnet wird.
 */
export function rayEnd(a: Pt, b: Pt, W: number, H: number): Pt {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 && dy === 0) return b;
  const ts: number[] = [];
  if (dx > 0) ts.push((W + 2 - a.x) / dx);
  else if (dx < 0) ts.push((-2 - a.x) / dx);
  if (dy > 0) ts.push((H + 2 - a.y) / dy);
  else if (dy < 0) ts.push((-2 - a.y) / dy);
  const t = Math.max(1, Math.min(...ts));
  return { x: a.x + t * dx, y: a.y + t * dy };
}

/** Ecken eines Rechtecks aus zwei gegenüberliegenden Punkten, in der Reihenfolge der Griffe 0…3. */
export function rectCorners(a: Pt, b: Pt): [Pt, Pt, Pt, Pt] {
  // 0 = a, 1 = b, 2 = (a.x, b.y), 3 = (b.x, a.y)
  return [a, b, { x: a.x, y: b.y }, { x: b.x, y: a.y }];
}

/** Griffe einer Zeichnung (Pixel); die Messung hat zwei (A und B). */
export function handlesOf(s: ScreenShape): Pt[] {
  if (s.kind === 'rect') return rectCorners(s.pts[0]!, s.pts[1]!);
  return s.pts;
}

/** Rechteckige Fläche (Rechteck, Messung): Treffer auch innen. */
const hasArea = (k: DrawKind) => k === 'rect' || k === 'measure';

export type Hit = { id: string; part: 'handle'; index: number } | { id: string; part: 'body' };

/**
 * Treffertest: oberste Zeichnung zuerst (Ende der Liste = zuletzt gezeichnet). Griffe der ausgewählten
 * Zeichnung haben Vorrang, dann Linien und Rechteckkanten (≤ HIT_PX), zuletzt Rechteckflächen.
 */
export function hitTest(
  shapes: readonly ScreenShape[],
  p: Pt,
  selected: string | null,
): Hit | null {
  if (selected) {
    const s = shapes.find((x) => x.id === selected);
    if (s) {
      const hs = handlesOf(s);
      let best = -1;
      let bd = HIT_PX + 0.001;
      for (let i = 0; i < hs.length; i++) {
        const d = Math.hypot(p.x - hs[i]!.x, p.y - hs[i]!.y);
        if (d < bd) {
          bd = d;
          best = i;
        }
      }
      if (best >= 0) return { id: s.id, part: 'handle', index: best };
    }
  }
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i]!;
    if (edgeDistance(s, p) <= HIT_PX) return { id: s.id, part: 'body' };
  }
  for (let i = shapes.length - 1; i >= 0; i--) {
    const s = shapes[i]!;
    if (!hasArea(s.kind)) continue;
    const [a, b] = s.pts as [Pt, Pt];
    if (
      p.x >= Math.min(a.x, b.x) &&
      p.x <= Math.max(a.x, b.x) &&
      p.y >= Math.min(a.y, b.y) &&
      p.y <= Math.max(a.y, b.y)
    )
      return { id: s.id, part: 'body' };
  }
  return null;
}

/** Abstand zur Linie bzw. zum Rand einer Zeichnung (Pixel). */
export function edgeDistance(s: ScreenShape, p: Pt): number {
  switch (s.kind) {
    case 'hline':
      return Math.abs(p.y - s.pts[0]!.y);
    case 'vline':
      return Math.abs(p.x - s.pts[0]!.x);
    case 'trend':
      return distToSegment(p, s.pts[0]!, s.pts[1]!);
    case 'ray':
      return distToRay(p, s.pts[0]!, s.pts[1]!);
    case 'rect':
    case 'measure': {
      const [a, b, c, d] = rectCorners(s.pts[0]!, s.pts[1]!);
      return Math.min(
        distToSegment(p, a, d),
        distToSegment(p, d, b),
        distToSegment(p, b, c),
        distToSegment(p, c, a),
      );
    }
  }
}

/** Liegt die Zeichnung (mit Rand m) im Rechteck [0, W] × [0, H]? Für das Auslassen beim Zeichnen. */
export function shapeVisible(s: ScreenShape, W: number, H: number, m = 8): boolean {
  if (s.band) return s.band.x1 >= -m && s.band.x0 <= W + m && s.band.y1 >= -m && s.band.y0 <= H + m;
  const inX = (x: number) => x >= -m && x <= W + m;
  const inY = (y: number) => y >= -m && y <= H + m;
  switch (s.kind) {
    case 'hline':
      return inY(s.pts[0]!.y);
    case 'vline':
      return inX(s.pts[0]!.x);
    case 'trend':
    case 'rect':
    case 'measure': {
      const [a, b] = s.pts as [Pt, Pt];
      return (
        Math.max(a.x, b.x) >= -m &&
        Math.min(a.x, b.x) <= W + m &&
        Math.max(a.y, b.y) >= -m &&
        Math.min(a.y, b.y) <= H + m
      );
    }
    case 'ray': {
      const a = s.pts[0]!;
      const e = rayEnd(a, s.pts[1]!, W, H);
      return (
        Math.max(a.x, e.x) >= -m &&
        Math.min(a.x, e.x) <= W + m &&
        Math.max(a.y, e.y) >= -m &&
        Math.min(a.y, e.y) <= H + m
      );
    }
  }
}

/**
 * Umschalt bei Trendlinie/Strahl: Winkel im Bildschirmraum auf Vielfache von 45° (0/45/90°) runden,
 * Länge bleibt (bei 0°/90° die Projektion auf die Achse).
 */
export function constrainAngle(a: Pt, b: Pt): Pt {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 && dy === 0) return b;
  const step = Math.PI / 4;
  const ang = Math.round(Math.atan2(dy, dx) / step) * step;
  const ux = Math.round(Math.cos(ang) * 1e9) / 1e9;
  const uy = Math.round(Math.sin(ang) * 1e9) / 1e9;
  if (ux === 0 || uy === 0) return { x: a.x + ux * Math.abs(dx), y: a.y + uy * Math.abs(dy) };
  // Diagonale: gleich große Ausdehnung in x und y (größere der beiden)
  const m = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: a.x + Math.sign(ux) * m, y: a.y + Math.sign(uy) * m };
}

/** Umschalt beim Rechteck: Quadrat im Bildschirmraum (Seite = größere Ausdehnung). */
export function constrainSquare(a: Pt, b: Pt): Pt {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const m = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: a.x + (dx < 0 ? -m : m), y: a.y + (dy < 0 ? -m : m) };
}

// ------------------------------------------------------------------ Magnet

/** Magnet: Zeilenmitte nur innerhalb dieses Abstands (CSS-px) und nur bei Zeilen ab ROW_SNAP_MIN_PX. */
export const ROW_SNAP_PX = 4;
export const ROW_SNAP_MIN_PX = 12;

/** Bar unter dem Zeiger für den Magneten (Preise in Ganzzahl-Einheiten). */
export interface SnapBar {
  /** Beginn (ms) */
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  /** Footprint: POC-Mitte der Bar (rastet wie O/H/L/C) */
  poc?: number;
  /** Footprint: Mitte der Zeile unter dem Zeiger und Zeilenhöhe (CSS-px) */
  rowMid?: number;
  rowPx?: number;
}

export interface SnapInput {
  /** Zeiger (Pixel) */
  x: number;
  y: number;
  bar: SnapBar | null;
  /** x der Bar-Mitte (= Bar-Beginn) des Bars, y je Preis */
  xOfBar: number | null;
  yOfPrice: (u: number) => number | null;
}

export interface SnapResult {
  /** Zeit gerastet auf den Bar-Beginn (ms) oder null (frei) */
  t: number | null;
  /** Preis gerastet (Einheiten) oder null (frei) */
  p: number | null;
}

/**
 * Magnet: Preis rastet auf den nächsten von O/H/L/C (und POC) innerhalb SNAP_PX. Greift keiner, rastet
 * er im Footprint auf die Mitte der Zeile unter dem Zeiger – nur bei Zeilen ab ROW_SNAP_MIN_PX Höhe und
 * nur innerhalb ROW_SNAP_PX um die Mitte (dazwischen bleibt freies Setzen ohne Zusatztaste möglich).
 * Zeit rastet auf den Bar-Beginn (gezeichnet auf der Bar-Mitte), wenn der Zeiger höchstens SNAP_PX
 * davon entfernt ist oder ein O/H/L/C-Preis rastet.
 */
export function snap(s: SnapInput): SnapResult {
  if (!s.bar) return { t: null, p: null };
  let p: number | null = null;
  let bd = SNAP_PX + 0.001;
  const b = s.bar;
  const cands = b.poc === undefined ? [b.o, b.h, b.l, b.c] : [b.o, b.h, b.l, b.c, b.poc];
  for (const u of cands) {
    const y = s.yOfPrice(u);
    if (y === null) continue;
    const d = Math.abs(y - s.y);
    if (d < bd) {
      bd = d;
      p = u;
    }
  }
  const ohlc = p !== null;
  if (!ohlc && b.rowMid !== undefined && (b.rowPx ?? 0) >= ROW_SNAP_MIN_PX) {
    const y = s.yOfPrice(b.rowMid);
    if (y !== null && Math.abs(y - s.y) <= ROW_SNAP_PX) p = b.rowMid;
  }
  const nearX = s.xOfBar !== null && Math.abs(s.xOfBar - s.x) <= SNAP_PX;
  return { t: ohlc || nearX ? b.t : null, p };
}

/**
 * Footprint-Rastpreise eines Bars aus der Kachel: POC-Mitte (pocRow) und Mitte der Zeile, die den Preis
 * u (Einheiten, unter dem Zeiger) enthält; Zeilenbreite w (Einheiten), Pixel je Einheit pxPerUnit.
 */
export function footprintSnap(
  pocRow: number,
  w: number,
  u: number | null,
  pxPerUnit: number,
): Pick<SnapBar, 'poc' | 'rowMid' | 'rowPx'> {
  const out: Pick<SnapBar, 'poc' | 'rowMid' | 'rowPx'> = {};
  if (pocRow >= 0) out.poc = Math.round((pocRow + 0.5) * w);
  if (u !== null && Number.isFinite(u)) {
    out.rowMid = Math.round((Math.floor(u / w) + 0.5) * w);
    out.rowPx = Math.abs(w * pxPerUnit);
  }
  return out;
}

// ------------------------------------------------------------------ Eigenschaften-Leiste

export interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/**
 * Lage der Eigenschaften-Leiste (bw × bh) zur ausgewählten Zeichnung mit Pixel-Rahmen box, ganz in der
 * Fläche W × H und möglichst ohne die Zeichnung zu verdecken: oberhalb, unterhalb, rechts, links des
 * Rahmens (Abstand gap); vertikale Linie: neben der Linie. Passt nichts, die Ecke oben links.
 */
export function placeBar(
  box: Box,
  kind: DrawKind,
  bw: number,
  bh: number,
  W: number,
  H: number,
  gap = 12,
): Pt {
  const m = 4;
  const clampX = (x: number) => Math.max(m, Math.min(W - bw - m, x));
  const clampY = (y: number) => Math.max(m, Math.min(H - bh - m, y));
  const fits = (x: number, y: number) => x >= m && y >= m && x + bw <= W - m && y + bh <= H - m;
  const cx = clampX((Math.max(0, box.x0) + Math.min(W, box.x1)) / 2 - bw / 2);
  const cy = clampY((Math.max(0, box.y0) + Math.min(H, box.y1)) / 2 - bh / 2);
  const cands: Pt[] =
    kind === 'vline'
      ? [
          { x: box.x1 + gap, y: clampY(box.y0 - bh / 2) },
          { x: box.x0 - gap - bw, y: clampY(box.y0 - bh / 2) },
        ]
      : [
          { x: cx, y: box.y0 - gap - bh },
          { x: cx, y: box.y1 + gap },
          { x: box.x1 + gap, y: cy },
          { x: box.x0 - gap - bw, y: cy },
        ];
  for (const c of cands) if (fits(c.x, c.y)) return c;
  return { x: m, y: m };
}

/** Überlappungsfläche zweier Rahmen (px²). */
export function overlapArea(a: Box, b: Box): number {
  const w = Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0);
  const h = Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0);
  return w > 0 && h > 0 ? w * h : 0;
}

/**
 * Lage der Messkarte (bw × bh) am gemessenen Bereich box, ganz in der Fläche W × H: rechts, links,
 * unterhalb, oberhalb des Bereichs, sonst in einer Ecke der Fläche – jeweils die erste Lage, die keine
 * der anderen Überlagerungen (avoid: Bereichskarte, Legende, Eigenschaften-Leiste, …) schneidet; passt
 * keine frei, die mit der kleinsten Überdeckung. Ändert nie das Layout (nur die Lage).
 */
export function placeCard(
  box: Box,
  bw: number,
  bh: number,
  W: number,
  H: number,
  avoid: readonly Box[] = [],
  gap = 10,
): Pt {
  const m = 4;
  const clampX = (x: number) => Math.max(m, Math.min(W - bw - m, x));
  const clampY = (y: number) => Math.max(m, Math.min(H - bh - m, y));
  const x0 = Math.max(0, box.x0);
  const x1 = Math.min(W, box.x1);
  const y0 = Math.max(0, box.y0);
  const y1 = Math.min(H, box.y1);
  const cx = clampX((x0 + x1) / 2 - bw / 2);
  const cy = clampY((y0 + y1) / 2 - bh / 2);
  const inside = (x: number, y: number) => x >= m && y >= m && x + bw <= W - m && y + bh <= H - m;
  const cands: Pt[] = [
    { x: box.x1 + gap, y: cy },
    { x: box.x0 - gap - bw, y: cy },
    { x: cx, y: box.y1 + gap },
    { x: cx, y: box.y0 - gap - bh },
    { x: W - bw - m, y: m },
    { x: W - bw - m, y: H - bh - m },
    { x: m, y: H - bh - m },
    { x: m, y: m },
  ].filter((c) => inside(c.x, c.y));
  const self: Box = { x0: box.x0, y0: box.y0, x1: box.x1, y1: box.y1 };
  const cost = (c: Pt) => {
    const r: Box = { x0: c.x, y0: c.y, x1: c.x + bw, y1: c.y + bh };
    let o = 0;
    for (const a of avoid) o += overlapArea(r, a) * 4;
    return o + overlapArea(r, self);
  };
  let best: Pt | null = null;
  let bc = Infinity;
  for (const c of cands) {
    const k = cost(c);
    if (k === 0) return c;
    if (k < bc) {
      bc = k;
      best = c;
    }
  }
  return best ?? { x: clampX(box.x1 + gap), y: clampY(box.y0) };
}
