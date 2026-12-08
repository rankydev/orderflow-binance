// VA-Ausbruch (va-breakout.ts, va-breakout-run.ts): Ausbruchserkennung (Scharfschalten, erster/Wiederholung, kein
// Zukunftswissen), Volumen-Quotient, Ergebnisgrößen an handgebauten Kerzenreihen, Sperre.
import { emptyLabDay, LockedPeriodError, type LabData, type LabDay } from '@orderflow/core/lab';
import { describe, expect, it } from 'vitest';
import { assertDevRange, corr, sliceStats, vaByDay } from '../src/va-breakout-run.ts';
import {
  atr1m,
  barAt,
  bootIndices,
  bootRatios,
  detectBreakouts,
  evaluate,
  outcomeOf,
  tierOf,
  volRatio,
  type MinuteSeries,
  type Va,
  type VbEvent,
} from '../src/va-breakout.ts';

const VA: Va = { val: 90, vah: 110 };

/** Reihe über `days` Tage ab Tag 0; jede Minute Schluss 100, Spanne 2, Volumen 10, Delta 0 – dann `set` je Minute. */
function series(days = 2, endIdx?: number): MinuteSeries {
  const n = days * 1440;
  const s: MinuteSeries = {
    firstDay: 0,
    h: new Float64Array(n).fill(101),
    l: new Float64Array(n).fill(99),
    c: new Float64Array(n).fill(100),
    v: new Float64Array(n).fill(10),
    delta: new Float64Array(n).fill(0),
    endIdx: endIdx ?? n,
  };
  return s;
}
function set(
  s: MinuteSeries,
  i: number,
  c: number,
  o: { v?: number; delta?: number; h?: number; l?: number } = {},
) {
  s.c[i] = c;
  s.h[i] = o.h ?? c + 1;
  s.l[i] = o.l ?? c - 1;
  if (o.v !== undefined) s.v[i] = o.v;
  if (o.delta !== undefined) s.delta[i] = o.delta;
}
const D1 = 1440; // Beginn Tag 1

describe('detectBreakouts', () => {
  it('scharf erst nach einem Schluss innerhalb; erster und Wiederholung je Kante', () => {
    const s = series();
    // Tag 1 beginnt außerhalb: Minuten 0–4 über VAH → kein Ausbruch (nicht scharf)
    for (let i = 0; i < 5; i++) set(s, D1 + i, 115);
    // 5–9 innerhalb (Standard 100), 10 Ausbruch oben, 11 noch draußen (kein neuer), 12 innen, 13 Ausbruch oben (Wdh.)
    for (let i = 5; i < 10; i++) set(s, D1 + i, 100);
    set(s, D1 + 10, 112);
    set(s, D1 + 11, 113);
    set(s, D1 + 12, 105);
    set(s, D1 + 13, 111);
    set(s, D1 + 14, 100);
    set(s, D1 + 15, 85); // unten, erster an dieser Kante
    const bs = detectBreakouts(s, 1, VA, 1);
    expect(bs.map((b) => [b.bar.start - D1, b.edge, b.rep])).toEqual([
      [10, 'up', 0],
      [13, 'up', 1],
      [15, 'down', 0],
    ]);
  });

  it('Kante selbst zählt als innerhalb; fehlende Minute entschärft', () => {
    const s = series();
    for (let i = 0; i < 1440; i++) set(s, D1 + i, 120); // alles draußen
    set(s, D1 + 3, 110); // Schluss genau VAH = innerhalb → scharf
    s.c[D1 + 4] = NaN; // Lücke entschärft
    set(s, D1 + 5, 120);
    expect(detectBreakouts(s, 1, VA, 1)).toEqual([]);
    set(s, D1 + 4, 110);
    expect(detectBreakouts(s, 1, VA, 1).map((b) => b.bar.start - D1)).toEqual([5]);
  });

  it('5-min-Kerzen: Schluss = letzte Minute, Raster ab 00:00', () => {
    const s = series();
    set(s, D1 + 7, 115); // Docht in Kerze 1 schließt nicht draußen
    set(s, D1 + 14, 115); // Kerze 2 (Minuten 10–14) schließt draußen
    const bs = detectBreakouts(s, 1, VA, 5);
    expect(bs.map((b) => [b.bar.start - D1, b.bar.c, b.bar.h])).toEqual([[10, 115, 116]]);
    expect(barAt(s, D1 + 10, 5)!.v).toBe(50);
  });

  it('kein Zukunftswissen: Daten nach dem Schluss der Ausbruchskerze ändern Erkennung und Merkmale nicht', () => {
    const s = series();
    set(s, D1 + 100, 112, { v: 40, delta: 5 });
    const meta = { sym: 'X', variant: 'vp' as const, tail: false };
    const b0 = detectBreakouts(s, 1, VA, 1)[0]!;
    const e0 = evaluate(s, b0, VA, 1, meta) as VbEvent;
    expect([e0.tClose, e0.vah, e0.val, e0.atr]).toEqual([(D1 + 101) * 60_000, 110, 90, 2]);
    const t = series();
    t.c.set(s.c);
    t.h.set(s.h);
    t.l.set(s.l);
    t.v.set(s.v);
    t.delta.set(s.delta);
    for (let i = D1 + 101; i < 2 * 1440; i++) set(t, i, 50 + (i % 7), { v: 999, delta: -9 });
    const b1 = detectBreakouts(t, 1, VA, 1)[0]!;
    expect(b1).toEqual(b0);
    const e1 = evaluate(t, b1, VA, 1, meta) as VbEvent;
    for (const k of ['volRatio', 'deltaWith', 'sizeAtr', 'distAtr', 'rep', 'edge'] as const)
      expect(e1[k]).toEqual(e0[k]);
  });
});

describe('Volumen-Quotient und ATR', () => {
  it('Volumen ÷ Median der 20 Kerzen davor; fehlt eine → null', () => {
    const s = series();
    for (let j = 1; j <= 20; j++) s.v[D1 + 100 - j] = j; // Median von 1…20 = 10,5
    const b = barAt(s, D1 + 100, 1)!;
    s.v[D1 + 100] = 21;
    expect(volRatio(s, barAt(s, D1 + 100, 1)!, 1)).toBeCloseTo(2);
    expect(b.v).toBe(10);
    s.c[D1 + 80] = NaN;
    expect(volRatio(s, b, 1)).toBeNull();
    expect(tierOf(0.99)).toBe(0);
    expect(tierOf(1)).toBe(1);
    expect(tierOf(1.5)).toBe(2);
    expect(tierOf(2.5)).toBe(3);
  });

  it('5-min: Median über die 20 vorherigen 5-min-Kerzen (auch aus dem Vortag)', () => {
    const s = series();
    const b = barAt(s, D1 + 10, 5)!; // Kerze 2 des Tages; 18 der 20 Kerzen davor liegen im Vortag
    expect(volRatio(s, b, 5)).toBe(1);
  });

  it('ATR = mittlere 1-min-Spanne der 60 min vor der Kerze, mindestens 30', () => {
    const s = series();
    expect(atr1m(s, D1 + 100)).toBe(2);
    for (let i = D1 + 40; i < D1 + 71; i++) s.c[i] = NaN; // 29 vorhanden
    expect(atr1m(s, D1 + 100)).toBeNull();
  });
});

describe('Ergebnisgrößen', () => {
  it('Schluss draußen nach 15/30/60, bleibt draußen, Zeit draußen, Bewegung mit/gegen', () => {
    const s = series();
    const end = D1 + 200;
    for (let i = end; i < end + 60; i++) set(s, i, 115);
    set(s, end + 20, 108, { l: 100 }); // eine Minute innen (1-min-Schluss)
    set(s, end + 40, 130, { h: 135 });
    const o1 = outcomeOf(s, end, 112, VA, 'up', 1);
    expect(o1).toEqual({
      outAt: [true, true, true],
      staysOut: false,
      timeOut: 59 / 60,
      mfe: 23,
      mae: 12,
    });
    // 5-min: Minute 20 ist nicht die letzte ihrer Kerze (20–24) → bleibt draußen
    const o5 = outcomeOf(s, end, 112, VA, 'up', 5);
    expect(o5 !== 'luecke' && o5 !== 'gesperrt' && o5.staysOut).toBe(true);
    set(s, end + 29, 100); // Schluss nach 30 min innen
    const o = outcomeOf(s, end, 112, VA, 'up', 5);
    expect(o !== 'luecke' && o !== 'gesperrt' && [o.outAt, o.staysOut]).toEqual([
      [true, false, true],
      false,
    ]);
  });

  it('unten gespiegelt', () => {
    const s = series();
    const end = D1 + 300;
    for (let i = end; i < end + 60; i++) set(s, i, 85);
    const o = outcomeOf(s, end, 88, VA, 'down', 1);
    expect(o).toEqual({ outAt: [true, true, true], staysOut: true, timeOut: 1, mfe: 4, mae: 0 });
  });

  it('Fenster darf in den Folgetag laufen, aber nie über die Sperre; Lücke → Ausfall', () => {
    const s = series(2, 2 * 1440 - 30); // ab Minute 1410 von Tag 1 gesperrt
    expect(outcomeOf(s, D1 + 1350, 100, VA, 'up', 1)).not.toBe('gesperrt');
    expect(outcomeOf(s, D1 + 1351, 100, VA, 'up', 1)).toBe('gesperrt');
    const t = series(3);
    expect(typeof outcomeOf(t, D1 + 1430, 100, VA, 'up', 1)).toBe('object'); // in Tag 2 hinein
    t.c[D1 + 1450] = NaN;
    expect(outcomeOf(t, D1 + 1430, 100, VA, 'up', 1)).toBe('luecke');
    // Kerzen hinter der Sperre gibt es nicht
    expect(barAt(s, 2 * 1440 - 30, 1)).toBeNull();
  });
});

describe('Sperre', () => {
  it('verweigert Tage ab 2026-09-01 und vor dem Entwicklungszeitraum', () => {
    expect(() => assertDevRange('2025-03-02', '2026-08-31')).not.toThrow();
    expect(() => assertDevRange('2025-03-02', '2026-09-01')).toThrow(LockedPeriodError);
    expect(() => assertDevRange('2025-03-02', '2026-12-05')).toThrow(LockedPeriodError);
    expect(() => assertDevRange('2025-03-01', '2026-08-31')).toThrow(LockedPeriodError);
  });
});

describe('Bootstrap und Gruppen', () => {
  it('Bereich eines Anteils enthält den Punktwert; Unterschied gleicher Gruppen = 0', () => {
    const rows = Array.from({ length: 50 }, (_, i) =>
      Float64Array.from([i % 3 === 0 ? 1 : 0, 1, i % 3 === 0 ? 1 : 0, 1]),
    );
    const idx = bootIndices(50, 500);
    const [a, d] = bootRatios(rows, idx, [{ ratio: 0 }, { diff: [0, 1] }]);
    expect(a!.lo).toBeLessThan(17 / 50);
    expect(a!.hi).toBeGreaterThan(17 / 50);
    expect(d).toEqual({ lo: 0, hi: 0 });
  });

  it('sliceStats: Gruppen, zu wenige Fälle, Unterschied erhöht − nicht', () => {
    const ev = (day: number, vr: number, stays: boolean, rep = 0): VbEvent => ({
      sym: 'BTCUSDT',
      tf: 1,
      variant: 'vp',
      day,
      edge: 'up',
      rep,
      tail: false,
      tClose: 0,
      vah: 110,
      val: 90,
      atr: 1,
      volRatio: vr,
      deltaWith: true,
      sizeAtr: 1,
      distAtr: 0.5,
      outAt: [stays, stays, stays],
      staysOut: stays,
      timeOut: stays ? 1 : 0.5,
      mfeAtr: 1,
      maeAtr: 1,
    });
    const evs: VbEvent[] = [];
    for (let d = 0; d < 40; d++)
      evs.push(ev(d, 2, true), ev(d, 1, d % 2 === 0), ev(d, 1, false, 1));
    const s = sliceStats(evs, 0, 39, [0.5, 2]);
    expect(s.groups.elev!.n).toBe(40);
    expect(s.groups.elev!.share.stays).toBe(1);
    expect(s.groups.not!.share.stays).toBe(0.5);
    expect(s.groups.repNot!.n).toBe(40);
    expect(s.groups.tier0!.few).toBe(true);
    expect(s.diffs['elev-not:stays']!.value).toBe(0.5);
    expect(s.diffs['elev-not:stays']!.range!.lo).toBeGreaterThan(0.2);
  });
});

describe('VA des Vortags (vaByDay)', () => {
  /** Tag um `p`: alle Minuten Schluss p, Profilzeilen p − 20 … p + 20 (Zeilengröße 10) mit Spitze bei p. */
  const day = (p: number): LabDay => {
    const d = emptyLabDay(10);
    for (const k of ['o', 'c', 'buy', 'sell'] as const) d[k].fill(k === 'o' || k === 'c' ? p : 5);
    d.h.fill(p + 1);
    d.l.fill(p - 1);
    return {
      ...d,
      usable: true,
      tailLossPct: 0,
      vp: {
        rowPx: 10,
        px: [p - 20, p - 10, p, p + 10, p + 20],
        buy: [1, 2, 10, 2, 1],
        sell: [0, 0, 0, 0, 0],
      },
    };
  };
  const D0 = 20_000;
  const data: LabData = {
    series: new Map([
      [
        'X',
        {
          sym: 'X',
          units: { tick: 1, rowPx: 10 },
          firstDay: D0,
          days: [day(1000), day(2000)],
          funding: [],
        },
      ],
    ]),
  };
  it('Tag d bekommt die VA aus Tag d − 1 (VP und TPO), nie aus dem Tag selbst', () => {
    const m = vaByDay(data, 'X', D0 + 1, D0 + 2);
    const in1000 = (va: { val: number; vah: number } | null) =>
      !!va && va.val >= 980 && va.vah <= 1030;
    const in2000 = (va: { val: number; vah: number } | null) =>
      !!va && va.val >= 1980 && va.vah <= 2030;
    expect(in1000(m.get(D0 + 1)!.vp)).toBe(true);
    expect(in1000(m.get(D0 + 1)!.tpo)).toBe(true);
    expect(in2000(m.get(D0 + 2)!.vp)).toBe(true);
    expect(in2000(m.get(D0 + 2)!.tpo)).toBe(true);
    // erster Tag hat keinen Vortag → keine VA
    expect(vaByDay(data, 'X', D0, D0).has(D0)).toBe(false);
  });

  it('corr', () => {
    expect(corr([1, 2, 3], [2, 4, 6])).toBeCloseTo(1);
    expect(corr([1, 2, 3], [3, 2, 1])).toBeCloseTo(-1);
    expect(corr([1], [1])).toBeNaN();
  });
});
