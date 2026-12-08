// VA-Folgeverlauf (va-followup.ts): Zustandsfolge Ausbruch → Rückkehr → zweiter Ausbruch / Gegenkante / Balance,
// Spiegelung, Fenstergrenzen, Sperre, Zwischenmarken und p₀ an handgebauten 1-min-Reihen.
import { describe, expect, it } from 'vitest';
import { detectBreakouts, type MinuteSeries, type Va } from '../src/va-breakout.ts';
import {
  counterRace,
  followUp,
  posFn,
  pxOf,
  ruinP0,
  type FuRecord,
  type Stage2,
} from '../src/va-followup.ts';

const VA: Va = { val: 90, vah: 110 };
const D1 = 1440;

function series(days = 3, endIdx?: number): MinuteSeries {
  const n = days * 1440;
  return {
    firstDay: 0,
    h: new Float64Array(n).fill(101),
    l: new Float64Array(n).fill(99),
    c: new Float64Array(n).fill(100),
    v: new Float64Array(n).fill(10),
    delta: new Float64Array(n).fill(0),
    endIdx: endIdx ?? n,
  };
}
const set = (s: MinuteSeries, i: number, c: number, h = c + 1, l = c - 1) => {
  s.c[i] = c;
  s.h[i] = h;
  s.l[i] = l;
};
/** an 100 gespiegelt (Abwärtsfall) */
function mirror(s: MinuteSeries): MinuteSeries {
  return {
    ...s,
    c: s.c.map((x) => 200 - x),
    h: s.l.map((x) => 200 - x),
    l: s.h.map((x) => 200 - x),
  };
}
const meta = { sym: 'X', variant: 'vp' as const, tail: false, poc: null };
function run(s: MinuteSeries, window: '24h' | 'tag' = '24h', poc: number | null = null) {
  const e1 = detectBreakouts(s, 1, VA, 1).find((b) => b.rep === 0)!;
  return followUp(s, e1, VA, 1, { ...meta, poc }, window);
}
const st2 = (r: ReturnType<typeof run>) => (r as FuRecord).s2 as Stage2;

/** Ausbruch oben (Minute 100), 4 Minuten draußen, Rückkehr (105, x 0,9), Eindringen bis x 0,65, zweiter Ausbruch (110) */
function pathSecond(): MinuteSeries {
  const s = series();
  set(s, D1 + 100, 112);
  for (let i = 101; i < 105; i++) set(s, D1 + i, 115);
  set(s, D1 + 105, 108);
  for (let i = 106; i < 110; i++) set(s, D1 + i, 104);
  set(s, D1 + 110, 113);
  set(s, D1 + 111, 115);
  set(s, D1 + 112, 108);
  set(s, D1 + 113, 112);
  return s;
}

describe('Zustandsfolge', () => {
  it('Ausbruch → Rückkehr → zweiter Ausbruch → erneute Rückkehr → dritter', () => {
    const r = run(pathSecond()) as FuRecord;
    expect(r.s1).toEqual({
      ret: true,
      rStart: D1 + 105,
      rEnd: D1 + 106,
      retMin: 5,
      excess: expect.closeTo(0.3),
    });
    const s = st2(r);
    expect([s.race, s.raceBreak, s.b2]).toEqual(['second', 'second', { start: D1 + 110 }]);
    expect(s.depthBefore2).toBeCloseTo(0.35);
    // Zwischenmarke 25 %: ausgelöst in Minute 106 (Tief x 0,65), Start danach, p₀ = Schluss x 0,7, Ausbruchskante zuerst
    expect(s.cond.d25).toEqual({ state: 'race', start: D1 + 107, p0: expect.closeTo(0.7), res: 1 });
    expect(s.cond.d50).toEqual({ state: 'none' });
    expect(s.cond.poc).toEqual({ state: 'na' });
    expect(s.touch).toEqual({ p0: expect.closeTo(0.9), res: 1 });
    expect(r.s3).toEqual({ ret: true, third: true });
    expect(typeof r.b2).toBe('object');
  });

  it('Rückkehr → Gegenkante berührt → Schluss jenseits bzw. zurück zur Mitte', () => {
    const s = series();
    set(s, D1 + 100, 112);
    set(s, D1 + 101, 108); // Rückkehr sofort
    set(s, D1 + 102, 100); // Tief 99 → x 0,45: 25 % und 50 % ausgelöst, p₀ 0,5
    set(s, D1 + 103, 92); // Tief 91 → x 0,05: 75 % ausgelöst, p₀ 0,1
    set(s, D1 + 104, 90); // Tief 89 → Gegenkante berührt
    set(s, D1 + 105, 88); // Schluss jenseits der Gegenkante
    const r = run(s) as FuRecord;
    const x = st2(r);
    expect([x.race, x.counterAt, x.after, x.raceBreak, x.b2]).toEqual([
      'counter',
      D1 + 104,
      'break',
      'counterBreak',
      null,
    ]);
    expect(x.cond.d50).toEqual({ state: 'race', start: D1 + 103, p0: expect.closeTo(0.5), res: 0 });
    expect(x.cond.d75).toEqual({ state: 'race', start: D1 + 104, p0: expect.closeTo(0.1), res: 0 });
    expect(x.touch.res).toBe(0);
    expect(r.s3).toBeNull();
    set(s, D1 + 105, 101); // Hoch 102 → x 0,6 ≥ Mitte
    expect(st2(run(s)).after).toBe('mid');
  });

  it('Balance: weder noch; Schluss der Rückkehr schon tief → Rennen ab Schluss der Rückkehr; POC', () => {
    const s = series();
    set(s, D1 + 100, 112);
    set(s, D1 + 101, 99); // Rückkehr bis x 0,45
    const r = run(s, '24h', 98) as FuRecord;
    const x = st2(r);
    expect([x.race, x.raceBreak, x.touch.res]).toEqual(['neither', 'neither', null]);
    expect(x.cond.d50).toEqual({
      state: 'race',
      start: D1 + 102,
      p0: expect.closeTo(0.45),
      res: null,
    });
    expect(x.cond.d75).toEqual({ state: 'none' });
    // POC bei 98 (x 0,4): Minute 102 hat Tief 99 (x 0,45) → noch nicht; Minute mit Tief 97 löst aus
    expect(x.cond.poc).toEqual({ state: 'none' });
    set(s, D1 + 300, 98);
    expect(st2(run(s, '24h', 98)).cond.poc).toEqual({
      state: 'race',
      start: D1 + 301,
      p0: expect.closeTo(0.4),
      res: null,
    });
  });

  it('auslösende Minute berührt selbst eine Kante → ambig', () => {
    const s = series();
    set(s, D1 + 100, 112);
    set(s, D1 + 101, 108);
    set(s, D1 + 102, 95, 100, 89); // Tief jenseits der Gegenkante in derselben Minute
    const x = st2(run(s));
    expect([x.cond.d25.state, x.cond.d50.state, x.cond.d75.state, x.race]).toEqual([
      'ambig',
      'ambig',
      'ambig',
      'counter',
    ]);
  });

  it('keine Rückkehr: läuft weg, Weite jenseits der Kante', () => {
    const s = series();
    set(s, D1 + 100, 112);
    for (let i = D1 + 101; i < 3 * 1440; i++) set(s, i, 120);
    const r = run(s) as FuRecord;
    expect(r.s1).toEqual({ ret: false, excess: expect.closeTo(0.55) });
    expect(r.s2).toBeNull();
  });
});

describe('Spiegelung', () => {
  it('Abwärtsausbruch an 100 gespiegelt ergibt dieselben Stufen', () => {
    const up = run(pathSecond()) as FuRecord;
    const dn = run(mirror(pathSecond())) as FuRecord;
    expect(dn.edge).toBe('down');
    expect(dn.s1).toEqual(up.s1);
    expect(dn.s2).toEqual(up.s2);
    expect(dn.s3).toEqual(up.s3);
    expect(posFn(VA, 'down')(90)).toBe(1);
    expect(posFn(VA, 'down')(110)).toBe(0);
  });
});

describe('Fenster und Sperre', () => {
  it('Variante „tag" endet um 24:00 UTC des E1-Tages, 24 h läuft in den Folgetag', () => {
    const s = series();
    set(s, D1 + 1430, 112);
    set(s, D1 + 1432, 105);
    set(s, 2 * 1440 + 10, 112); // zweiter Ausbruch erst am Folgetag
    expect(st2(run(s, 'tag')).race).toBe('neither');
    expect(st2(run(s, '24h')).race).toBe('second');
  });

  it('Fenster in gesperrte Tage → Ausfall; fehlende Minute → Lücke; Stufe 2 getrennt', () => {
    const lk = pathSecond();
    lk.endIdx = 2 * 1440 + 50; // 24-h-Fenster ab Schluss E1 (D1 + 101) reicht bis 2·1440 + 101
    expect(run(lk)).toBe('fenster_gesperrt');
    expect(typeof run(lk, 'tag')).toBe('object');
    const s = pathSecond();
    s.endIdx = 2 * 1440 + 101; // Stufe 1 reicht genau, Stufe 2 (ab 106) nicht
    expect((run(s) as FuRecord).s2).toBe('gesperrt');
    expect((run(s, 'tag') as FuRecord).s2).not.toBe('gesperrt');
    const g = pathSecond();
    g.c[D1 + 500] = NaN;
    expect(run(g)).toBe('fenster_luecke');
  });
});

describe('p₀', () => {
  it('Ruin-Formel: Abstand zur Gegenkante ÷ VA-Breite, begrenzt auf [0, 1]', () => {
    expect(ruinP0(0.3)).toBe(0.3);
    expect(ruinP0(-0.2)).toBe(0);
    expect(ruinP0(1.4)).toBe(1);
    expect(posFn(VA, 'up')(104)).toBeCloseTo(0.7);
  });
});

describe('5-min-Raster und Stufe 2b als Berührungsrennen', () => {
  it('5 min: nur Kerzenschlüsse auf dem Raster zählen; zweiter Ausbruch = Kerze 115–119', () => {
    const s = series();
    set(s, D1 + 104, 112); // E1: Kerze 100–104
    set(s, D1 + 109, 108); // Rückkehr: Kerze 105–109
    set(s, D1 + 112, 113); // Minute mitten in der Kerze 110–114 – kein Kerzenschluss
    set(s, D1 + 114, 105);
    set(s, D1 + 119, 112); // Kerze 115–119 schließt jenseits
    const e1 = detectBreakouts(s, 1, VA, 5).find((b) => b.rep === 0)!;
    expect(e1.bar.start).toBe(D1 + 100);
    const r = followUp(s, e1, VA, 5, meta, '24h') as FuRecord;
    expect(r.s1).toMatchObject({ ret: true, rStart: D1 + 105, rEnd: D1 + 110, retMin: 5 });
    const x = r.s2 as Stage2;
    expect([x.race, x.b2]).toEqual(['second', { start: D1 + 115 }]);
    expect(r.s2b).toBeNull();
  });

  it('Mitte (x 0,5) gegen x −0,5 ab Schluss der Berührungsminute; p₀ = x + 0,5; ambig', () => {
    const s = series();
    const at = D1 + 500;
    for (let i = at; i < at + 3; i++) set(s, i, 90); // an der Gegenkante (x 0), Spanne ± 1 → kein Rand erreicht
    set(s, at + 3, 101); // Hoch 102 → x 0,6
    const px = pxOf(s, VA, 'up');
    expect(counterRace(px, at, at + 100)).toEqual({ p0: 0.5, res: 1 });
    set(s, at + 2, 85, 86, 79); // Tief 79 → x −0,55 zuerst
    expect(counterRace(px, at, at + 100)).toEqual({ p0: 0.5, res: 0 });
    set(s, at, 90, 101, 89); // Berührungsminute reicht selbst bis zur Mitte
    expect(counterRace(px, at, at + 100)).toBe('ambig');
  });
});
