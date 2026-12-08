// „Echte Rückkehr" (va-followup2.ts): Auslöser T und Z, Rennen mit p₀, erneuter Ausbruch auf dem Raster, Treffer-Skizze,
// Placebo-Bänder, Spiegelung, Fenster und Sperre – an handgebauten 1-min-Reihen.
import { describe, expect, it } from 'vitest';
import { detectBreakouts, type MinuteSeries, type Va } from '../src/va-breakout.ts';
import { pxOf } from '../src/va-followup.ts';
import {
  bracket,
  followUp2,
  placeboBands,
  reBreak,
  touchRace,
  trigger,
  type F2Rec,
} from '../src/va-followup2.ts';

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
const mirror = (s: MinuteSeries): MinuteSeries => ({
  ...s,
  c: s.c.map((x) => 200 - x),
  h: s.l.map((x) => 200 - x),
  l: s.h.map((x) => 200 - x),
});
const meta = { sym: 'X', variant: 'vp' as const, kind: 'echt' as const };
const run = (s: MinuteSeries, tf = 1) => {
  const e1 = detectBreakouts(s, 1, VA, tf).find((b) => b.rep === 0)!;
  return followUp2(s, e1, VA, tf, meta);
};

/**
 * E1 (Minute 100), draußen bis 109, Minute 110 Tief 104 (x 0,7 → T), Schluss 106 (x 0,8); 15 Schlüsse innen bis 124 (Z);
 * B bei 130; danach draußen bis 199, ab 200 wieder Mitte der VA
 */
function path(): MinuteSeries {
  const s = series();
  set(s, D1 + 100, 112);
  for (let i = 101; i < 110; i++) set(s, D1 + i, 115);
  set(s, D1 + 110, 106, 107, 104);
  for (let i = 111; i < 130; i++) set(s, D1 + i, 108);
  set(s, D1 + 130, 113);
  for (let i = 131; i < 200; i++) set(s, D1 + i, 116); // nach B: läuft weiter (Ziel + 3 ATR = 113 + 6)
  set(s, D1 + 150, 128); // Hoch 129: Ziel bei k 3 (≈ 119) und k 6 (≈ 125)
  return s;
}

describe('Auslöser', () => {
  it('T: erste Minute mit Tief bei x ≤ 0,75; Z: 15 aufeinanderfolgende 1-min-Schlüsse innen', () => {
    const s = path();
    const px = pxOf(s, VA, 'up');
    expect(trigger(px, 'T', D1 + 101, D1 + 1541, 1)).toEqual({
      at: D1 + 110,
      x: expect.closeTo(0.8),
    });
    // Schlüsse innen ab Minute 110 (106 → x 0,8): 110 … 124 = 15
    expect(trigger(px, 'Z', D1 + 101, D1 + 1541, 1)).toEqual({
      at: D1 + 124,
      x: expect.closeTo(0.9),
    });
    // ein Schluss draußen unterbricht die Folge
    set(s, D1 + 120, 111);
    expect(trigger(px, 'Z', D1 + 101, D1 + 1541, 1)!.at).toBe(D1 + 214); // erst wieder ab Minute 200
  });

  it('Z bei 5 min: 3 Kerzenschlüsse innen', () => {
    const s = series();
    set(s, D1 + 104, 112); // E1 Kerze 100–104
    for (let i = 105; i < 110; i++) set(s, D1 + i, 115);
    // Kerzen 110–114, 115–119, 120–124 schließen innen (Standard 100)
    const px = pxOf(s, VA, 'up');
    expect(trigger(px, 'Z', D1 + 105, D1 + 1545, 5)).toEqual({ at: D1 + 124, x: 0.5 });
  });
});

describe('Rennen, erneuter Ausbruch, Treffer-Skizze', () => {
  it('Ablauf echt: Rennen ab Start mit p₀, B auf dem Raster, L-Treffer, S-Treffer', () => {
    const r = run(path()) as F2Rec;
    const t = r.trig.T!;
    expect([t.at, t.fail]).toEqual([D1 + 110, null]);
    expect(t.race).toEqual({ p0: expect.closeTo(0.8), res: 1 });
    expect(t.b).toBe(D1 + 130);
    // L: Einstieg 113, ATR = mittlere Spanne der 60 min vor Minute 131 = 2 → Ziel 119 (k 3) vor Stopp 107
    expect(t.L).toEqual([1, 1]);
    // S: Einstieg 106 Richtung Gegenkante (abwärts), ATR 2 → Stopp 112 (k 3) zuerst (Minute 130 Hoch 114)
    expect(t.S![0]).toBe(0);
    const z = r.trig.Z!;
    expect([z.at, z.b, z.race]).toEqual([D1 + 124, D1 + 130, { p0: expect.closeTo(0.9), res: 1 }]);
    expect(typeof t.bEval).toBe('object');
    expect(t.again).toBe(true); // ab Minute 200 wieder in der VA
  });

  it('Spiegelung: Abwärtsausbruch ergibt dieselben Ergebnisse', () => {
    const up = run(path()) as F2Rec;
    const dn = run(mirror(path())) as F2Rec;
    expect(dn.edge).toBe('down');
    for (const k of ['T', 'Z'] as const) {
      expect({ ...dn.trig[k]!, bEval: null }).toEqual({ ...up.trig[k]!, bEval: null });
      expect(typeof dn.trig[k]!.bEval).toBe('object');
    }
  });

  it('touchRace, reBreak (Kerze mit dem Startminute zählt, wenn ihr Schluss danach liegt), bracket', () => {
    const s = series();
    const px = pxOf(s, VA, 'up');
    set(s, D1 + 12, 100, 111, 99);
    expect(touchRace(px, D1 + 10, D1 + 20)).toBe(1);
    set(s, D1 + 11, 100, 101, 89);
    expect(touchRace(px, D1 + 10, D1 + 20)).toBe(0);
    set(s, D1 + 11, 100, 111, 89);
    expect(touchRace(px, D1 + 10, D1 + 20)).toBe(0.5);
    expect(touchRace(px, D1 + 13, D1 + 20)).toBeNull();
    set(s, D1 + 14, 112);
    expect(reBreak(px, D1 + 12, D1 + 100, 5)).toBe(D1 + 10); // Kerze 10–14 schließt nach Minute 12
    expect(reBreak(px, D1 + 14, D1 + 100, 5)).toBeNull(); // Schluss der Kerze 10–14 gehört nicht mehr dazu
    expect(bracket(s, D1 + 10, D1 + 20, 100, 1, 10)).toBe(0.5); // Minute 11: Hoch 111 und Tief 89
  });

  it('bracket: Ziel/Stopp je Richtung, beide in einer Minute = ½', () => {
    const s = series();
    set(s, D1 + 5, 100, 104, 99);
    expect(bracket(s, D1, D1 + 10, 100, 1, 3)).toBe(1);
    expect(bracket(s, D1, D1 + 10, 100, -1, 3)).toBe(0);
    set(s, D1 + 5, 100, 104, 96);
    expect(bracket(s, D1, D1 + 10, 100, 1, 3)).toBe(0.5);
    expect(bracket(s, D1, D1 + 10, 100, 1, 30)).toBeNull();
  });
});

describe('Placebo, Fenster, Sperre', () => {
  it('P1 = VA von vor zwei Tagen, P2 = ± eine VA-Breite', () => {
    const b = placeboBands(VA, { val: 50, vah: 60 });
    expect(b).toEqual([
      { kind: 'echt', va: VA, shift: 0 },
      { kind: 'p1', va: { val: 50, vah: 60 }, shift: 0 },
      { kind: 'p2', va: { val: 110, vah: 130 }, shift: 20 },
      { kind: 'p2', va: { val: 70, vah: 90 }, shift: -20 },
    ]);
    expect(placeboBands(null, VA).map((x) => x.kind)).toEqual(['p1']);
  });

  it('Stufe-1-Fenster in gesperrte Tage → Ausfall; Fenster ab Start gesperrt → nur „erreicht"', () => {
    const s = path();
    s.endIdx = 2 * 1440 + 50;
    expect(run(s)).toBe('fenster_gesperrt');
    const t = path();
    t.endIdx = 2 * 1440 + 101; // Stufe 1 reicht genau, das Fenster ab Start (111) nicht
    const r = run(t) as F2Rec;
    expect([r.trig.T!.fail, r.trig.T!.race]).toEqual(['gesperrt', null]);
    const g = path();
    g.c[D1 + 900] = NaN;
    expect(run(g)).toBe('fenster_luecke');
  });
});
