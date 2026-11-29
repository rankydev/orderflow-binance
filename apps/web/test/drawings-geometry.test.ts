// Etappe 3: Geometrie der Zeichnungen (Treffertest, Winkel, Magnet).
import { describe, expect, it } from 'vitest';
import {
  footprintSnap,
  placeBar,
  constrainAngle,
  constrainSquare,
  hitTest,
  HIT_PX,
  rayEnd,
  shapeVisible,
  snap,
  type ScreenShape,
} from '../src/lib/drawings/geometry.ts';

const sh = (id: string, kind: ScreenShape['kind'], pts: [number, number][], locked = false) => ({
  id,
  kind,
  pts: pts.map(([x, y]) => ({ x, y })),
  locked,
});

describe('Treffertest', () => {
  const shapes = [
    sh('h', 'hline', [[100, 200]]),
    sh('v', 'vline', [[300, 50]]),
    sh('t', 'trend', [
      [10, 10],
      [110, 110],
    ]),
    sh('r', 'ray', [
      [400, 400],
      [450, 350],
    ]),
    sh('q', 'rect', [
      [500, 100],
      [600, 160],
    ]),
  ];
  it('Linien ≤ 6 px, sonst nichts', () => {
    expect(hitTest(shapes, { x: 700, y: 200 + HIT_PX }, null)).toEqual({ id: 'h', part: 'body' });
    expect(hitTest(shapes, { x: 700, y: 200 + HIT_PX + 1 }, null)).toBeNull();
    expect(hitTest(shapes, { x: 304, y: 500 }, null)?.id).toBe('v');
    expect(hitTest(shapes, { x: 60, y: 64 }, null)?.id).toBe('t');
    // Strecke endet: hinter dem Endpunkt kein Treffer
    expect(hitTest(shapes, { x: 130, y: 130 }, null)).toBeNull();
    // Strahl läuft über den zweiten Punkt hinaus, aber nicht vor den ersten
    expect(hitTest(shapes, { x: 550, y: 250 }, null)?.id).toBe('r');
    expect(hitTest(shapes, { x: 380, y: 420 }, null)).toBeNull();
  });
  it('Rechteck: Kante und Fläche; Kante vor Fläche eines anderen', () => {
    expect(hitTest(shapes, { x: 550, y: 103 }, null)).toEqual({ id: 'q', part: 'body' });
    expect(hitTest(shapes, { x: 550, y: 130 }, null)).toEqual({ id: 'q', part: 'body' });
    expect(hitTest(shapes, { x: 650, y: 130 }, null)).toBeNull();
    const over = [
      sh('big', 'rect', [
        [0, 0],
        [1000, 1000],
      ]),
      sh('h2', 'hline', [[10, 500]]),
    ];
    expect(hitTest(over, { x: 300, y: 502 }, null)?.id).toBe('h2');
  });
  it('Griffe nur an der ausgewählten Zeichnung; Ecken des Rechtecks 0…3', () => {
    expect(hitTest(shapes, { x: 12, y: 9 }, null)).toEqual({ id: 't', part: 'body' });
    expect(hitTest(shapes, { x: 12, y: 9 }, 't')).toEqual({ id: 't', part: 'handle', index: 0 });
    expect(hitTest(shapes, { x: 108, y: 112 }, 't')).toEqual({ id: 't', part: 'handle', index: 1 });
    expect(hitTest(shapes, { x: 501, y: 158 }, 'q')).toEqual({ id: 'q', part: 'handle', index: 2 });
    expect(hitTest(shapes, { x: 598, y: 101 }, 'q')).toEqual({ id: 'q', part: 'handle', index: 3 });
  });
  it('oberste (zuletzt gezeichnete) zuerst', () => {
    const two = [sh('a', 'hline', [[0, 100]]), sh('b', 'hline', [[0, 102]])];
    expect(hitTest(two, { x: 5, y: 101 }, null)?.id).toBe('b');
  });
});

describe('Sichtbarkeit und Strahl', () => {
  it('Auslassen außerhalb der Fläche', () => {
    expect(shapeVisible(sh('h', 'hline', [[0, -50]]), 800, 600)).toBe(false);
    expect(shapeVisible(sh('h', 'hline', [[-9999, 50]]), 800, 600)).toBe(true);
    expect(
      shapeVisible(
        sh('t', 'trend', [
          [-100, -100],
          [-50, -20],
        ]),
        800,
        600,
      ),
    ).toBe(false);
    expect(
      shapeVisible(
        sh('t', 'trend', [
          [-100, 300],
          [900, 300],
        ]),
        800,
        600,
      ),
    ).toBe(true);
    // Strahl links außerhalb, zeigt aber ins Bild
    expect(
      shapeVisible(
        sh('r', 'ray', [
          [-100, 300],
          [-90, 300],
        ]),
        800,
        600,
      ),
    ).toBe(true);
    expect(
      shapeVisible(
        sh('r', 'ray', [
          [-100, 300],
          [-110, 300],
        ]),
        800,
        600,
      ),
    ).toBe(false);
  });
  it('rayEnd: bis an den Rand', () => {
    const e = rayEnd({ x: 100, y: 100 }, { x: 110, y: 100 }, 800, 600);
    expect(e.x).toBeGreaterThanOrEqual(800);
    expect(e.y).toBe(100);
  });
});

describe('Umschalt: Winkel und Quadrat (Bildschirmraum)', () => {
  const a = { x: 100, y: 100 };
  it('0/45/90°', () => {
    expect(constrainAngle(a, { x: 200, y: 108 })).toEqual({ x: 200, y: 100 });
    expect(constrainAngle(a, { x: 106, y: 20 })).toEqual({ x: 100, y: 20 });
    expect(constrainAngle(a, { x: 190, y: 10 })).toEqual({ x: 190, y: 10 });
    expect(constrainAngle(a, { x: 180, y: 25 })).toEqual({ x: 180, y: 20 });
    expect(constrainAngle(a, { x: 30, y: 160 })).toEqual({ x: 30, y: 170 });
    expect(constrainAngle(a, a)).toEqual(a);
  });
  it('Rechteck als Quadrat, Richtung bleibt', () => {
    expect(constrainSquare(a, { x: 160, y: 120 })).toEqual({ x: 160, y: 160 });
    expect(constrainSquare(a, { x: 80, y: 20 })).toEqual({ x: 20, y: 20 });
  });
});

describe('Magnet', () => {
  const bar = { t: 1_000_000, o: 100, h: 150, l: 80, c: 120 };
  const yOf = (u: number) => 1000 - u * 2; // 2 px je Einheit
  it('Preis auf den nächsten von O/H/L/C innerhalb 8 px, Zeit auf den Bar-Beginn', () => {
    expect(snap({ x: 50, y: yOf(148), bar, xOfBar: 40, yOfPrice: yOf })).toEqual({
      t: 1_000_000,
      p: 150,
    });
    expect(snap({ x: 50, y: yOf(121), bar, xOfBar: 40, yOfPrice: yOf })).toEqual({
      t: 1_000_000,
      p: 120,
    });
  });
  it('kein Preis in Reichweite: Zeit nur nah am Bar, Preis frei', () => {
    expect(snap({ x: 45, y: yOf(135), bar, xOfBar: 40, yOfPrice: yOf })).toEqual({
      t: 1_000_000,
      p: null,
    });
    expect(snap({ x: 70, y: yOf(135), bar, xOfBar: 40, yOfPrice: yOf })).toEqual({
      t: null,
      p: null,
    });
  });
  it('Footprint: POC rastet wie O/H/L/C', () => {
    expect(
      snap({ x: 40, y: yOf(133), bar: { ...bar, poc: 135 }, xOfBar: 40, yOfPrice: yOf }),
    ).toEqual({
      t: 1_000_000,
      p: 135,
    });
  });
  it('Footprint: Zeilenmitte nur ohne OHLC-Treffer, nur bei Zeilen ≥ 12 px und nur ±4 px – sonst frei', () => {
    const fb = { ...bar, rowMid: 135, rowPx: 20 };
    // 3 px neben der Zeilenmitte: rastet (Zeit nur, wenn nah am Bar)
    expect(snap({ x: 70, y: yOf(133.5), bar: fb, xOfBar: 40, yOfPrice: yOf })).toEqual({
      t: null,
      p: 135,
    });
    // 6 px daneben: frei setzbar ohne Zusatztaste
    expect(snap({ x: 70, y: yOf(132), bar: fb, xOfBar: 40, yOfPrice: yOf })).toEqual({
      t: null,
      p: null,
    });
    // niedrige Zeilen: nie
    expect(
      snap({ x: 70, y: yOf(135), bar: { ...fb, rowPx: 8 }, xOfBar: 40, yOfPrice: yOf }),
    ).toEqual({
      t: null,
      p: null,
    });
    // OHLC in Reichweite gewinnt immer
    expect(
      snap({ x: 70, y: yOf(147), bar: { ...fb, rowMid: 146 }, xOfBar: 40, yOfPrice: yOf }).p,
    ).toBe(150);
  });
  it('footprintSnap: POC- und Zeilenmitte aus der Kachel, Zeilenhöhe in px', () => {
    expect(footprintSnap(12, 50, 637, 0.4)).toEqual({ poc: 625, rowMid: 625, rowPx: 20 });
    expect(footprintSnap(-1, 50, null, 0.4)).toEqual({});
    expect(footprintSnap(3, 5, 17.9, 2)).toEqual({ poc: 18, rowMid: 18, rowPx: 10 });
  });
  it('ohne Bar: nichts', () => {
    expect(snap({ x: 0, y: 0, bar: null, xOfBar: null, yOfPrice: yOf })).toEqual({
      t: null,
      p: null,
    });
  });
});

describe('Eigenschaften-Leiste: Lage neben der Zeichnung', () => {
  const W = 1000;
  const H = 600;
  const over = (
    p: { x: number; y: number },
    b: { x0: number; y0: number; x1: number; y1: number },
  ) => p.x < b.x1 && p.x + 200 > b.x0 && p.y < b.y1 && p.y + 30 > b.y0;
  it('oberhalb, sonst unterhalb, sonst seitlich – nie über dem Rahmen, immer im Chart', () => {
    const mid = { x0: 400, y0: 200, x1: 600, y1: 300 };
    expect(placeBar(mid, 'rect', 200, 30, W, H)).toEqual({ x: 400, y: 158 });
    const top = { x0: 400, y0: 10, x1: 600, y1: 300 };
    expect(placeBar(top, 'trend', 200, 30, W, H)).toEqual({ x: 400, y: 312 });
    const tall = { x0: 300, y0: 5, x1: 500, y1: 595 };
    const p = placeBar(tall, 'rect', 200, 30, W, H);
    expect(p.x).toBe(512);
    expect(over(p, tall)).toBe(false);
  });
  it('horizontale Linie: über der Linie; vertikale Linie: daneben', () => {
    const h = { x0: 500, y0: 300, x1: 500, y1: 300 };
    expect(over(placeBar(h, 'hline', 200, 30, W, H), h)).toBe(false);
    const v = { x0: 500, y0: 300, x1: 500, y1: 300 };
    const pv = placeBar(v, 'vline', 200, 30, W, H);
    expect(pv.x).toBe(512);
    const vr = { x0: 950, y0: 300, x1: 950, y1: 300 };
    expect(placeBar(vr, 'vline', 200, 30, W, H).x).toBe(738);
  });
});
