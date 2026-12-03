// Labor: Sitzung, Level, Zonen, Plan (KONZEPT-DAILY-BIAS §2.1, §2.3) und Setup-Datei (§2.1).
import { describe, expect, it } from 'vitest';
import {
  atrOf,
  buildZones,
  computePlan,
  familyHash,
  memoryView,
  neighbours,
  parseDay,
  referencePrice,
  scenarioLevel,
  SetupError,
  setupHash,
  validateSetup,
  vpLevelPrices,
  zoneEdges,
  type ZoneLevel,
} from './lab-all.ts';
import { data, DAYMS, flatBars, labDay, MIN, series, type Bar } from './lab-helpers.ts';

const D0 = parseDay('2025-05-01');

/** n Tage, Tag i: Spanne um 1 000 000 + i·1000, Hoch +h, Tief −h */
function days(n: number, o: { h?: number; gap?: number[]; tail?: Record<number, number> } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const base = 1_000_000 + i * 1000;
    const b: Bar[] = flatBars(base);
    b[600] = { o: base, h: base + (o.h ?? 20_000), l: base, c: base };
    b[900] = { o: base, h: base, l: base - (o.h ?? 20_000), c: base };
    return labDay(b, { usable: !(o.gap ?? []).includes(i), tailLossPct: o.tail?.[i] ?? 0 });
  });
}

describe('Sitzung', () => {
  it('P_ref = Schluss der letzten Kerze vor S_d, sonst letzte der 5 min davor, sonst null', () => {
    const ds = days(3);
    const d = data(series('BTCUSDT', D0, ds, []));
    const S = (D0 + 2) * DAYMS;
    const v = memoryView(d, S);
    expect(referencePrice(v, 'BTCUSDT', D0 + 2)).toBe(1_001_000);
    const day1 = ds[1]!;
    day1.c[1439] = NaN;
    day1.c[1438] = 7;
    expect(referencePrice(v, 'BTCUSDT', D0 + 2)).toBe(7);
    for (let m = 1435; m < 1440; m++) day1.c[m] = NaN;
    expect(referencePrice(v, 'BTCUSDT', D0 + 2)).toBeNull();
  });

  it('ATR = Mittel der True Range der 14 Vorsitzungen; verlangt d−15 … d−1 nutzbar', () => {
    const d = data(series('BTCUSDT', D0, days(17), []));
    const v = memoryView(d, (D0 + 16) * DAYMS);
    // jede Sitzung: H − L = 40 000, Vortagesschluss im Band → TR 40 000
    expect(atrOf(v, 'BTCUSDT', D0 + 16)).toBe(40_000);
    expect(atrOf(v, 'BTCUSDT', D0 + 14)).toBeNull(); // braucht D0−1
    const g = data(series('BTCUSDT', D0, days(17, { gap: [1] }), []));
    expect(atrOf(memoryView(g, (D0 + 16) * DAYMS), 'BTCUSDT', D0 + 16)).toBeNull();
    expect(atrOf(memoryView(g, (D0 + 17) * DAYMS), 'BTCUSDT', D0 + 17)).not.toBeNull();
  });
});

describe('Level und Plan', () => {
  it('vp-Level in der Zeilenmitte; VA 70 % aus value-area.ts', () => {
    const vp = {
      rowPx: 1000,
      px: [0, 1000, 2000, 3000, 4000],
      buy: [1, 1, 10, 1, 1],
      sell: [0, 0, 0, 0, 0],
    };
    // gesamt 14; POC Zeile 2 (10); 70 % = 9,8 → POC allein reicht
    expect(vpLevelPrices(vp)).toEqual({ poc: 2500, val: 2500, vah: 2500 });
  });

  it('Plan: alle acht Arten; Vortag lückenhaft → prev_gap; ohne ATR → no_atr', () => {
    const d = data(series('BTCUSDT', D0, days(17), []));
    const v = memoryView(d, (D0 + 17) * DAYMS);
    const p = computePlan(v, 'BTCUSDT', D0 + 16);
    if (typeof p === 'string') throw new Error(p);
    expect(p.levels.map((l) => l.kind).sort()).toEqual(
      ['pdh', 'pdl', 'tpo_poc', 'tpo_val', 'tpo_vah', 'vp_poc', 'vp_val', 'vp_vah'].sort(),
    );
    const pdh = p.levels.find((l) => l.kind === 'pdh')!;
    expect(pdh.price).toBe(1_015_000 + 20_000);
    expect(computePlan(v, 'BTCUSDT', D0 + 3)).toBe('no_atr');
    const g = data(series('BTCUSDT', D0, days(17, { gap: [15] }), []));
    expect(computePlan(memoryView(g, (D0 + 17) * DAYMS), 'BTCUSDT', D0 + 16)).toBe('prev_gap');
  });

  it('Tail-Verlust > 0,1 % am Vortag: vp_vah/vp_val markiert, vp_poc entfällt; ≤ 0,1 % unverändert', () => {
    const t = data(series('BTCUSDT', D0, days(17, { tail: { 15: 0.2, 14: 0.1 } }), []));
    const v = memoryView(t, (D0 + 17) * DAYMS);
    const p = computePlan(v, 'BTCUSDT', D0 + 16);
    if (typeof p === 'string') throw new Error(p);
    expect(p.levels.filter((l) => l.kind.startsWith('vp_')).map((l) => [l.kind, l.tail])).toEqual(
      expect.arrayContaining([
        ['vp_vah', true],
        ['vp_val', true],
      ]),
    );
    expect(p.levels.some((l) => l.kind === 'vp_poc')).toBe(false);
    const q = computePlan(v, 'BTCUSDT', D0 + 15);
    if (typeof q === 'string') throw new Error(q);
    expect(q.levels.some((l) => l.kind === 'vp_poc')).toBe(true); // Vortag genau 0,1 %: unverändert
    expect(q.levels.every((l) => !l.tail)).toBe(true);
  });

  it('Plan sieht nur Daten vor S_d (Sicht wird auf S_d verengt)', () => {
    const d = data(series('BTCUSDT', D0, days(17), []));
    const v = memoryView(d, (D0 + 17) * DAYMS);
    const p1 = computePlan(v, 'BTCUSDT', D0 + 16);
    d.series.get('BTCUSDT')!.days[16]!.h.fill(9e9);
    expect(computePlan(v, 'BTCUSDT', D0 + 16)).toEqual(p1);
    expect(() => computePlan(memoryView(d, (D0 + 16) * DAYMS - MIN), 'BTCUSDT', D0 + 16)).toThrow();
  });
});

describe('Zonen', () => {
  const lv = (kind: ZoneLevel['kind'], price: number): ZoneLevel => ({ kind, price, tail: false });
  it('Band ±0,10 × ATR; überlappende Bänder werden zur Hülle; Konfluenz zählt alle Level', () => {
    const z = buildZones(
      [lv('vp_val', 1000), lv('pdl', 1150), lv('vp_vah', 2000), lv('tpo_val', 1190)],
      1000,
    );
    expect(z).toHaveLength(2);
    expect(z[0]!.lo).toBe(900);
    expect(z[0]!.hi).toBe(1290);
    expect(z[0]!.levels.map((l) => l.kind)).toEqual(['vp_val', 'pdl', 'tpo_val']);
    // berührende Bänder (Kante = Kante) zählen als überlappend
    expect(buildZones([lv('vp_val', 1000), lv('pdl', 1200)], 1000)).toHaveLength(1);
    expect(buildZones([lv('vp_val', 1000), lv('pdl', 1201)], 1000)).toHaveLength(2);
  });

  it('L* = Level nächst P_ref; nahe/ferne Kante von P_ref aus', () => {
    const z = buildZones([lv('vp_val', 1000), lv('pdl', 1150)], 1000)[0]!;
    expect(scenarioLevel(z, 'short').price).toBe(1000);
    expect(scenarioLevel(z, 'long').price).toBe(1150);
    expect(zoneEdges(z, 'short')).toEqual({ near: 900, far: 1250 });
    expect(zoneEdges(z, 'long')).toEqual({ near: 1250, far: 900 });
  });
});

describe('Setup-Datei', () => {
  const base = {
    id: 'va-edge-touch',
    version: 1,
    symbols: ['ETHUSDT', 'BTCUSDT'],
    context: [],
    zone: { kinds: ['tpo_val', 'vp_vah', 'vp_val', 'tpo_vah'], minConfluence: 1 },
    approach: 'both',
    trigger: { kind: 'touch' },
    invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
    extraExit: null,
    target: { kind: 'r', r: 1 },
    watch: false,
    chart: false,
  };

  it('normalisiert Mengen; Hash ohne id/version/watch/chart und unabhängig von der Reihenfolge', () => {
    const s = validateSetup(base);
    expect(s.symbols).toEqual(['BTCUSDT', 'ETHUSDT']);
    expect(s.zone.kinds).toEqual(['vp_vah', 'vp_val', 'tpo_vah', 'tpo_val']);
    const t = validateSetup({
      ...base,
      id: 'anders',
      version: 7,
      watch: true,
      chart: true,
      symbols: ['BTCUSDT', 'ETHUSDT'],
    });
    expect(setupHash(t)).toBe(setupHash(s));
    expect(setupHash(s)).toMatch(/^[0-9a-f]{64}$/);
    const u = validateSetup({ ...base, invalidation: { kind: 'zone_edge', bufferAtr: 0.15 } });
    expect(setupHash(u)).not.toBe(setupHash(s));
    expect(familyHash(u)).toBe(familyHash(s)); // nur eine Stufe anders → gleiche Familie
    const w = validateSetup({ ...base, approach: 'from_below' });
    expect(familyHash(w)).not.toBe(familyHash(s));
  });

  it('weist ab: leere kinds, Werte außerhalb der Stufen, unbekannte Felder, spätere Bausteine', () => {
    const bad = (x: object) => {
      try {
        validateSetup({ ...base, ...x });
      } catch (e) {
        expect(e).toBeInstanceOf(SetupError);
        return (e as SetupError).problems.join('\n');
      }
      throw new Error('nicht abgewiesen');
    };
    expect(bad({ zone: { kinds: [], minConfluence: 1 } })).toMatch(/kinds/);
    expect(bad({ zone: { kinds: ['vp_val', 'vp_val'], minConfluence: 1 } })).toMatch(/doppelt/);
    expect(bad({ zone: { kinds: ['vp_val'], minConfluence: 3 } })).toMatch(/minConfluence/);
    expect(bad({ invalidation: { kind: 'zone_edge', bufferAtr: 0.2 } })).toMatch(/bufferAtr/);
    expect(bad({ target: { kind: 'r', r: 1.2 } })).toMatch(/target\.r/);
    expect(bad({ trigger: { kind: 'zone_delta' } })).toMatch(/LAB-5/);
    expect(bad({ zone: { kinds: ['naked'], minConfluence: 1 } })).toMatch(/LAB-5/);
    // Stufen der LAB-2b-Bausteine
    const abs = { kind: 'absorption', windowMin: 30, quantile: 0.8 };
    expect(bad({ trigger: { ...abs, windowMin: 20 } })).toMatch(/windowMin/);
    expect(bad({ trigger: { ...abs, quantile: 0.75 } })).toMatch(/quantile/);
    expect(bad({ trigger: { kind: 'absorption' } })).toMatch(/Feld "windowMin" fehlt/);
    expect(bad({ extraExit: { kind: 'acceptance', candleMin: 5, n: 1 } })).toMatch(/candleMin/);
    expect(bad({ extraExit: { kind: 'acceptance', candleMin: 15, n: 3 } })).toMatch(/extraExit\.n/);
    expect(bad({ target: { kind: 'next_level', r: 1 } })).toMatch(/unbekanntes Feld "r"/);
    expect(bad({ invalidation: { kind: 'next_level', bufferAtr: 0.15 } })).toMatch(
      /unbekanntes Feld "bufferAtr"/,
    );
    expect(bad({ context: [{ kind: 'trend7', is: 'mit' }] })).toMatch(/is/);
    expect(bad({ context: [{ kind: 'trend7', is: 'with', reading: 'contra' }] })).toMatch(
      /unbekanntes Feld "reading"/,
    );
    expect(bad({ context: [{ kind: 'funding_sign', is: 'with' }] })).toMatch(/reading/);
    expect(bad({ context: [{ kind: 'vwap', is: 'with' }] })).toMatch(/unbekannt/);
    // ungültige Kombinationen (§2.1)
    expect(bad({ invalidation: { kind: 'trigger_extreme' } })).toMatch(/Kerzen-Auslöser/);
    expect(
      bad({
        trigger: abs,
        invalidation: { kind: 'trigger_extreme' },
        extraExit: { kind: 'acceptance', candleMin: 15, n: 1 },
      }),
    ).toMatch(/acceptance zusammen mit invalidation trigger_extreme/);
    expect(
      bad({
        context: [
          { kind: 'trend7', is: 'with' },
          { kind: 'open_location', is: 'with' },
          { kind: 'oi_price', is: 'none' },
        ],
      }),
    ).toMatch(/höchstens 2/);
    expect(
      bad({
        context: [
          { kind: 'funding_sign', is: 'with', reading: 'sentiment' },
          { kind: 'funding_sign', is: 'with', reading: 'contra' },
        ],
      }),
    ).toMatch(/doppelt/);
    expect(
      bad({
        context: [
          { kind: 'trend7', is: 'with' },
          { kind: 'trend7', is: 'with' },
        ],
      }),
    ).toMatch(/doppelt/);
    expect(bad({ foo: 1 })).toMatch(/unbekanntes Feld/);
    expect(bad({ symbols: ['SOLUSDT'] })).toMatch(/symbols/);
  });

  it('Nachbar-Setups: in LAB-2a weder „ohne Filter" noch „ohne Auslöser"', () => {
    expect(neighbours(validateSetup(base))).toEqual({ noFilter: null, noTrigger: null });
  });
});
