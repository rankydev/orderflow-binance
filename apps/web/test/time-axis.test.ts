// Etappe 3: Zeit ↔ logische Position (gemeinsames Modul für Profil und Zeichnungen).
import { describe, expect, it } from 'vitest';
import { axisMapOf, edgeLogical, fracLogical, timeOfFracLogical } from '../src/lib/time-axis.ts';

const T0 = 1_795_000_000 - (1_795_000_000 % 86_400); // Tagesbeginn (s)
const bars = (from: number, n: number, tf: number) =>
  Array.from({ length: n }, (_, i) => ({ time: from + i * tf }));

describe('fracLogical: Anteil innerhalb des Bars', () => {
  const m1 = bars(T0, 3 * 1440, 60);
  const TFS = [60, 900, 3600, 86_400];
  it('ein in 1m gesetzter Punkt liegt in 15m/1h/1d an derselben Zeit (Bar + Anteil)', () => {
    const t = T0 + 86_400 + 10 * 3600 + 7 * 60 + 30; // Tag 2, 10:07:30
    for (const tf of TFS) {
      const items = bars(T0, (3 * 86_400) / tf, tf);
      const L = fracLogical(items, t, tf)!;
      const i = Math.floor(L);
      // Bar, der t enthält, und Anteil (t − Beginn)/tf
      expect(items[i]!.time).toBeLessThanOrEqual(t);
      expect(items[i]!.time + tf).toBeGreaterThan(t);
      expect(L - i).toBeCloseTo((t - items[i]!.time) / tf, 12);
      // Umkehrung: exakt dieselbe Zeit
      expect(timeOfFracLogical(items, L, tf)).toBeCloseTo(t, 6);
    }
    // Bar-Beginn liegt auf der Bar-Mitte (ganzzahlig)
    expect(fracLogical(m1, T0 + 600, 60)).toBe(10);
  });
  it('Zeitrahmenwechsel 1m → 15m → 1h → 1d → 1m: Zeit unverändert (keine Drift)', () => {
    let t = T0 + 86_400 + 13 * 3600 + 41 * 60 + 12;
    const t0 = t;
    for (const tf of [60, 900, 3600, 86_400, 60]) {
      const items = bars(T0, (3 * 86_400) / tf, tf);
      t = timeOfFracLogical(items, fracLogical(items, t, tf)!, tf)!;
    }
    expect(t).toBeCloseTo(t0, 6);
  });
  it('außerhalb der Daten linear mit tf fortgesetzt (Historie und Zukunft)', () => {
    const items = bars(T0, 10, 60);
    expect(fracLogical(items, T0 - 120, 60)).toBe(-2);
    expect(fracLogical(items, T0 - 30, 60)).toBe(-0.5);
    expect(fracLogical(items, T0 + 9 * 60 + 600, 60)).toBe(19); // 10 Bars nach dem letzten
    expect(timeOfFracLogical(items, -2.5, 60)).toBe(T0 - 150);
    expect(timeOfFracLogical(items, 19.5, 60)).toBe(T0 + 9 * 60 + 630);
    expect(fracLogical([], T0, 60)).toBeNull();
    expect(timeOfFracLogical([], 1, 60)).toBeNull();
  });
  it('Nachladen der Historie verschiebt die Zeit nicht (nur die Indizes)', () => {
    const t = T0 + 3600 + 1234;
    const a = bars(T0 + 3600, 100, 60);
    const b = bars(T0, 160, 60); // 60 ältere Bars davor geladen
    expect(fracLogical(b, t, 60)! - fracLogical(a, t, 60)!).toBeCloseTo(60, 12);
    // auch ein Punkt in der (vorher ungeladenen) Historie
    const old = T0 + 600 + 15;
    expect(fracLogical(b, old, 60)! - fracLogical(a, old, 60)!).toBeCloseTo(60, 12);
  });
  it('Lücken in den Bars: Zeiten in der Lücke auf den nächsten Bar, monoton, umkehrbar', () => {
    const items = [{ time: T0 }, { time: T0 + 60 }, { time: T0 + 600 }, { time: T0 + 660 }];
    expect(fracLogical(items, T0 + 90, 60)).toBe(1.5);
    expect(fracLogical(items, T0 + 300, 60)).toBe(2); // in der Lücke
    expect(fracLogical(items, T0 + 599, 60)).toBe(2);
    expect(fracLogical(items, T0 + 630, 60)).toBe(2.5);
    let last = -Infinity;
    for (let t = T0 - 100; t < T0 + 900; t += 7) {
      const L = fracLogical(items, t, 60)!;
      expect(L).toBeGreaterThanOrEqual(last);
      last = L;
    }
    expect(timeOfFracLogical(items, 1.5, 60)).toBe(T0 + 90);
    expect(timeOfFracLogical(items, 2.25, 60)).toBe(T0 + 615);
  });
});

describe('edgeLogical (Profil, Verhalten unverändert)', () => {
  const items = bars(T0, 48, 3600);
  it('erster Bar ≥ t, außerhalb linear', () => {
    expect(edgeLogical(items, T0, 3600)).toBe(0);
    expect(edgeLogical(items, T0 + 1800, 3600)).toBe(1);
    expect(edgeLogical(items, T0 - 86_400, 3600)).toBe(-24);
    expect(edgeLogical(items, T0 + 3 * 86_400, 3600)).toBe(72);
    expect(edgeLogical([], T0, 60)).toBeNull();
  });
});

describe('axisMapOf', () => {
  it('lineare Abbildung aus zwei Stützstellen; leere Achse → null', () => {
    expect(axisMapOf((l) => 100 + 8 * l)).toEqual({ x0: 100, bs: 8 });
    expect(axisMapOf(() => null)).toBeNull();
  });
});
