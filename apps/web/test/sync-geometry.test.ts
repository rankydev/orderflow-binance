// Kopplung im Chart (Etappe 6): Zeitbereich deckungsgleich samt Bruchteil, anderer Zeitrahmen beim
// Fadenkreuz, außerhalb des Fensters → Anker.
import { describe, expect, it } from 'vitest';
import { crossPlan, rangeTimes, syncRangePlan } from '../src/lib/sync-geometry.ts';

const bars = (t0: number, n: number, tf: number) =>
  Array.from({ length: n }, (_, i) => ({ time: t0 + i * tf, close: 100 + i }));

describe('syncRangePlan / rangeTimes', () => {
  it('Rundlauf: Quelle → Zeiten → Ziel ergibt denselben logischen Bereich (mit Bruchteil)', () => {
    const items = bars(1_000_000, 500, 60);
    const lr = { from: 123.37, to: 187.81 };
    const t = rangeTimes(items, lr, 60)!;
    const p = syncRangePlan(items, 60, t[0], t[1], 800)!;
    expect(p.kind).toBe('set');
    if (p.kind !== 'set') return;
    expect(p.from).toBeCloseTo(123.37, 9);
    expect(p.to).toBeCloseTo(187.81, 9);
    expect(p.spacing).toBeCloseTo(800 / (187.81 - 123.37), 9);
  });

  it('andere Fenster (Ziel lädt anderen Ausschnitt): gleiche Zeiten, eigene Indizes', () => {
    const src = bars(1_000_000, 500, 60);
    const dst = bars(1_000_000 + 100 * 60, 500, 60); // beginnt 100 Bars später
    const t = rangeTimes(src, { from: 200.5, to: 260.25 }, 60)!;
    const p = syncRangePlan(dst, 60, t[0], t[1], 1000)!;
    expect(p.kind === 'set' && [p.from, p.to]).toEqual([100.5, 160.25]);
  });

  it('Bereich weit hinter dem letzten Bar (Zukunft): direkt gesetzt, logisch fortgesetzt', () => {
    const items = bars(1_000_000, 100, 60);
    const last = 1_000_000 + 99 * 60;
    const p = syncRangePlan(items, 60, last - 30 * 60, last + 20 * 60, 600)!;
    expect(p).toEqual({ kind: 'set', from: 69, to: 119, spacing: 12 });
  });

  it('Startansicht (rechter Rand 2–6 Bars hinter dem letzten Bar, auch mit Bruchteil): „set"', () => {
    const items = bars(1_000_000, 4262, 60);
    for (const pad of [2, 3.5, 5.6, 6]) {
      const lr = { from: 4261 + pad - 32, to: 4261 + pad };
      const t = rangeTimes(items, lr, 60)!;
      const p = syncRangePlan(items, 60, t[0], t[1], 1000)!;
      expect(p.kind).toBe('set');
      if (p.kind === 'set') {
        expect(p.from).toBeCloseTo(lr.from, 9);
        expect(p.to).toBeCloseTo(lr.to, 9);
      }
    }
  });

  it('Anfang vor den geladenen Bars → Anker (Mitte, Breite in Bars); ungültig → null', () => {
    const items = bars(1_000_000, 100, 60);
    const p = syncRangePlan(items, 60, 1_000_000 - 3600, 1_000_000 - 1800, 800);
    expect(p).toEqual({ kind: 'anchor', centerSec: 1_000_000 - 2700, logicalWidth: 30 });
    expect(syncRangePlan(items, 60, 5, 5, 800)).toBeNull();
    expect(syncRangePlan([], 60, 1, 5, 800)).toBeNull();
  });
});

describe('crossPlan', () => {
  const items5m = bars(3_000_000, 10, 300);
  it('anderer Zeitrahmen: der Bar, der die Zeit enthält; Preis der Quelle bei gleichem Symbol', () => {
    const t = (3_000_000 + 2 * 300 + 120) * 1000; // in Bar 2
    expect(crossPlan(items5m, 300, t, 12345, 100)).toEqual({
      time: 3_000_600,
      price: 123.45,
      hidePrice: false,
    });
  });
  it('anderes Symbol: Schlusskurs, waagrechte Linie aus; außerhalb bzw. nur Preis → null', () => {
    expect(crossPlan(items5m, 300, 3_000_000 * 1000, null, 100)).toEqual({
      time: 3_000_000,
      price: 100,
      hidePrice: true,
    });
    expect(crossPlan(items5m, 300, (3_000_000 + 10 * 300) * 1000, 1, 100)).toBeNull();
    expect(crossPlan(items5m, 300, (3_000_000 - 1) * 1000, 1, 100)).toBeNull();
    expect(crossPlan(items5m, 300, null, 1, 100)).toBeNull();
  });
});
