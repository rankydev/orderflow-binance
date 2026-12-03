// Labor-Engine (KONZEPT-DAILY-BIAS §7.1, Testkriterien engine.ts): je Ausgang eine handkonstruierte
// Kerzenfolge; Grenzfälle Bandkante, L* ohne Tick, 00:04/00:05, P_ref auf der Bandkante, Einstieg und
// Invalidierung in derselben Minute, Zone vor dem Auslöser gebrochen, Zeit-Ausstieg 23:58, Kosten,
// Funding; Long ist die exakte Spiegelung von Short.
import { describe, expect, it } from 'vitest';
import {
  buildZones,
  DEFAULT_COSTS,
  evaluateScenario,
  framedSession,
  memoryView,
  parseDay,
  scenarioLevel,
  sideOf,
  TRIGGERS,
  validateSetup,
  type FundingPoint,
  type Plan,
  type Setup,
  type TradeSide,
  type TriggerStep,
  type Zone,
  type ZoneLevel,
} from './lab-all.ts';
import { data, DAYMS, flatBars, labDay, MIN, series, type Bar } from './lab-helpers.ts';

const D = parseDay('2025-06-02');
const S = D * DAYMS;
const P = 1_000_000; // P_ref
const ATR = 100_000; // Band ±10 000
const L = 1_050_000; // Zone [1 040 000, 1 060 000], Short
const N = 1_085_000; // ferne Kante + 0,25 × ATR
const R = N - L; // 35 000
const T = L - R; // 1 015 000

export const SETUP: Setup = validateSetup({
  id: 't',
  version: 1,
  symbols: ['BTCUSDT'],
  context: [],
  zone: { kinds: ['vp_val', 'vp_vah'], minConfluence: 1 },
  approach: 'both',
  trigger: { kind: 'touch' },
  invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
  extraExit: null,
  target: { kind: 'r', r: 1 },
  watch: false,
  chart: false,
});

const plan = (
  levels: ZoneLevel[] = [{ kind: 'vp_val', price: L, tail: false }],
  pRef = P,
): Plan => ({
  sym: 'BTCUSDT',
  day: D,
  pRef,
  atr: ATR,
  levels,
});

function run(
  bars: Bar[],
  o: { side?: TradeSide; funding?: FundingPoint[]; asOf?: number; setup?: Setup; p?: Plan } = {},
) {
  const d = data(series('BTCUSDT', D, [labDay(bars)], o.funding ?? []));
  const view = memoryView(d, o.asOf ?? S + 2 * DAYMS);
  const p = o.p ?? plan();
  const z = buildZones(p.levels, p.atr)[0]!;
  const side = o.side ?? sideOf(z, p.pRef)!;
  return evaluateScenario(
    view,
    p,
    z,
    side,
    o.setup ?? SETUP,
    framedSession(view, 'BTCUSDT', D, side),
  );
}

/** flacher Tag zwischen Ziel und Zone (1 030 000) mit überschriebenen Minuten */
const day = (over: Record<number, Partial<Bar>>, base = 1_030_000): Bar[] => {
  const b = flatBars(base);
  for (const [m, x] of Object.entries(over)) b[+m] = { ...b[+m]!, ...x };
  return b;
};

describe('Engine: Zustände', () => {
  it('Hoch genau auf der nahen Bandkante ist eine Berührung; Hoch = L* ohne Tick füllt nicht → no_entry', () => {
    const r = run(day({ 100: { h: 1_040_000 }, 200: { h: L } }));
    expect(r.state).toBe('no_entry');
    expect(r.noEntry).toBe('not_filled');
    expect(r.touchMin).toBe(100);
  });

  it('Berührung 00:04 → early; 00:05 → gültige Berührung', () => {
    expect(run(day({ 4: { h: 1_040_000 } })).state).toBe('early');
    const r = run(day({ 5: { h: 1_040_000 } }));
    expect(r.state).toBe('no_entry');
    expect(r.touchMin).toBe(5);
  });

  it('keine Berührung bis 23:58 → untouched (Minute 1438 zählt nicht)', () => {
    expect(run(day({ 1438: { h: 1_070_000 } })).state).toBe('untouched');
  });

  it('P_ref auf der Bandkante → Zone für die Sitzung nicht definiert', () => {
    const z: Zone = buildZones(plan().levels, ATR)[0]!;
    expect(sideOf(z, 1_040_000)).toBeNull();
    expect(sideOf(z, 1_039_999)).toBe('short');
    expect(sideOf(z, 1_060_001)).toBe('long');
  });

  it('Zone vor dem Auslöser gebrochen → no_entry (broken), mit einem Auslöser, der nie auslöst', () => {
    const reg = TRIGGERS as Record<string, TriggerStep>;
    reg.never = Object.assign(() => null, { fillsInMinute: true });
    try {
      const s = { ...SETUP, trigger: { kind: 'never' } } as unknown as Setup;
      const r = run(day({ 100: { h: 1_040_000 }, 300: { h: N } }), { setup: s });
      expect(r.state).toBe('no_entry');
      expect(r.noEntry).toBe('broken');
    } finally {
      delete reg.never;
    }
  });

  it('touch füllt immer vor dem Bruch: Hoch ≥ N in der Berührungsminute = Einstieg + Invalidierung', () => {
    const r = run(day({ 100: { h: N } }));
    expect(r.state).toBe('entered');
    expect(r.exit).toBe('invalidated');
    expect(r.ambiguous).toBe('entry_inval');
    expect(r.entryMin).toBe(100);
  });
});

describe('L* nur aus den Level-Arten des Setups (Review E2)', () => {
  it('fremdes Level näher an P_ref verbreitert die Zone, ist aber nicht L*', () => {
    // vp_poc 1 045 000 (fremd, näher) und vp_val 1 050 000 → eine Zone [1 035 000, 1 060 000]
    const p = plan([
      { kind: 'vp_poc', price: 1_045_000, tail: false },
      { kind: 'vp_val', price: L, tail: false },
    ]);
    const z = buildZones(p.levels, ATR)[0]!;
    expect(z.levels).toHaveLength(2);
    expect(scenarioLevel(z, 'short').kind).toBe('vp_poc'); // ohne kinds: nächstes Level
    expect(scenarioLevel(z, 'short', SETUP.zone.kinds).kind).toBe('vp_val');
    const r = run(day({ 100: { h: L + 10 }, 200: { l: T - 10 } }), { p });
    expect(r.levelKind).toBe('vp_val');
    expect(r.entry).toBe(L);
    expect(r.inval).toBe(N); // ferne Hüllkante + Puffer
    // Berührung an der nahen Hüllkante (1 035 000) ohne Füllung bei L* → no_entry
    expect(run(day({ 100: { h: 1_045_010 } }), { p }).state).toBe('no_entry');
  });
});

describe('Engine: fehlende Minuten', () => {
  const withGap = (over: Record<number, Partial<Bar>>, gapAt: number) => {
    const b = day(over) as (Bar | null)[];
    b[gapAt] = null;
    const d = data(series('BTCUSDT', D, [labDay(b)], []));
    const v = memoryView(d, S + 2 * DAYMS);
    const z = buildZones(plan().levels, ATR)[0]!;
    return evaluateScenario(v, plan(), z, 'short', SETUP, framedSession(v, 'BTCUSDT', D, 'short'));
  };
  it('offenes Szenario bei fehlender Minute → gap (unbekannt statt 0), vor/nach der Entscheidung', () => {
    expect(withGap({}, 2)).toMatchObject({ state: 'gap', gapMin: 2 });
    expect(withGap({ 100: { h: 1_040_000 } }, 50)).toMatchObject({ state: 'gap', gapMin: 50 });
    expect(withGap({ 100: { h: L + 10 }, 400: { h: N } }, 300)).toMatchObject({
      state: 'gap',
      touchMin: 100,
    });
    // nach dem Ausgang stört die Lücke nicht
    expect(withGap({ 100: { h: L + 10 }, 400: { h: N } }, 500)).toMatchObject({
      state: 'entered',
      exit: 'invalidated',
    });
    expect(withGap({ 4: { h: 1_040_000 } }, 10)).toMatchObject({ state: 'early' });
  });
});

describe('Engine: Ausgänge', () => {
  it('Ziel: Tief ≤ Ziel − 1 Tick, Füllung zum Ziel, +1 R; Ziel genau ohne Tick zählt nicht', () => {
    const r = run(day({ 100: { h: L + 10 }, 150: { l: T }, 200: { l: T - 10 } }));
    expect(r.state).toBe('entered');
    expect(r.entry).toBe(L);
    expect(r.inval).toBe(N);
    expect(r.r).toBe(R);
    expect(r.exit).toBe('target');
    expect(r.exitMin).toBe(200);
    expect(r.exitPx).toBe(T);
    expect(r.rGross).toBe(1);
    // Limit rein, Limit raus: 2 + 2 Bp
    expect(r.cost!.feeR).toBeCloseTo((2 * L + 2 * T) / 10_000 / R, 12);
    expect(r.cost!.slipR).toBe(0);
    expect(r.rNet).toBeCloseTo(1 - r.cost!.feeR, 12);
    expect(r.mfeR).toBeCloseTo((L - (T - 10)) / R, 12);
  });

  it('Invalidierung: Füllung N + 1 Tick, Taker + 2 Bp Slippage', () => {
    const r = run(day({ 100: { h: L + 10 }, 400: { h: N } }));
    expect(r.exit).toBe('invalidated');
    expect(r.exitPx).toBe(N + 10);
    expect(r.rGross).toBeCloseTo(-(R + 10) / R, 12);
    expect(r.cost!.feeR).toBeCloseTo((2 * L + 5 * (N + 10)) / 10_000 / R, 12);
    expect(r.cost!.slipR).toBeCloseTo((2 * (N + 10)) / 10_000 / R, 12);
    expect(r.ambiguous).toBeNull();
  });

  it('Invalidierung und Ziel in derselben Minute → Invalidierung zählt (mehrdeutig)', () => {
    const r = run(day({ 100: { h: L + 10 }, 400: { h: N, l: T - 10 } }));
    expect(r.exit).toBe('invalidated');
    expect(r.ambiguous).toBe('inval_target');
  });

  it('Ziel schon in der Einstiegsminute wird nicht gezählt, aber ausgewiesen', () => {
    const r = run(day({ 100: { h: L + 10, l: T - 10 } }));
    expect(r.ambiguous).toBe('target_in_entry_minute');
    expect(r.exit).toBe('time');
  });

  it('Zeit-Ausstieg zur Eröffnung der Minute 23:58 (Markt, 1 Bp Slippage)', () => {
    const r = run(
      day({ 100: { h: L + 10 }, 1437: { c: 1_030_000 }, 1438: { o: 1_031_000 } }, 1_030_000),
    );
    expect(r.exit).toBe('time');
    expect(r.exitMin).toBe(1438);
    expect(r.exitPx).toBe(1_031_000);
    expect(r.rGross).toBeCloseTo((L - 1_031_000) / R, 12);
    expect(r.cost!.slipR).toBeCloseTo((1 * 1_031_000) / 10_000 / R, 12);
  });

  it('Zeit-Ausstieg: fehlt Minute 1438, gilt der Schluss der letzten Kerze davor', () => {
    const b = day({ 100: { h: L + 10 }, 1437: { c: 1_020_000 } }, 1_030_000) as (Bar | null)[];
    b[1438] = null;
    const d = data(series('BTCUSDT', D, [labDay(b)], []));
    const v = memoryView(d, S + 2 * DAYMS);
    const z = buildZones(plan().levels, ATR)[0]!;
    const r = evaluateScenario(
      v,
      plan(),
      z,
      'short',
      SETUP,
      framedSession(v, 'BTCUSDT', D, 'short'),
    );
    expect(r.exitPx).toBe(1_020_000);
  });

  it('Funding zählt je Abrechnung in (Einstiegsminute, Ausgangsminute]; Short erhält positiven Satz', () => {
    const f: FundingPoint[] = [8, 16].map((h) => ({
      ts: S + h * 3_600_000,
      rate: 0.0001,
      availableAt: S + h * 3_600_000 + 5 * MIN,
    }));
    const a = run(day({ 100: { h: L + 10 }, 480: { h: N } }), { funding: f });
    expect(a.fundingN).toBe(1); // 08:00 liegt in Minute 480 = Ausgangsminute
    expect(a.cost!.fundR).toBeCloseTo((-0.0001 * L) / R, 12);
    const b = run(day({ 100: { h: L + 10 }, 479: { h: N } }), { funding: f });
    expect(b.fundingN).toBe(0);
    const c = run(day({ 480: { h: L + 10 } }), { funding: f });
    expect(c.fundingN).toBe(1); // Einstieg 08:00 (Minute 480): nur 16:00
    expect(c.finalAt).toBe(S + 1439 * MIN + 5 * MIN);
  });

  it('ohne genug Daten (Stand vor dem Ausgang) → pending', () => {
    const bars = day({ 100: { h: L + 10 }, 400: { h: N } });
    expect(run(bars, { asOf: S + 300 * MIN }).state).toBe('pending');
    expect(run(bars, { asOf: S + 401 * MIN }).state).toBe('pending'); // Funding-Verfügbarkeit
    expect(run(bars, { asOf: S + 406 * MIN }).exit).toBe('invalidated');
  });
});

describe('Long ist die Spiegelung von Short', () => {
  it('gespiegelte Kerzen und Level → gleiche R, Ausgänge und Minuten', () => {
    const C = 2_000_000; // Spiegel um C: x → 2C − x
    const cases: Record<number, Partial<Bar>>[] = [
      { 100: { h: L + 10 }, 200: { l: T - 10 } },
      { 100: { h: L + 10 }, 400: { h: N } },
      { 100: { h: N } },
      { 100: { h: L + 10 }, 400: { h: N, l: T - 10 } },
      { 100: { h: L + 10 }, 1438: { o: 1_031_000 } },
      { 4: { h: 1_040_000 } },
      { 100: { h: 1_040_000 } },
    ];
    for (const c of cases) {
      const b = day(c);
      const mb = b.map((x) => ({ o: 2 * C - x.o, h: 2 * C - x.l, l: 2 * C - x.h, c: 2 * C - x.c }));
      const s = run(b);
      const lp = plan([{ kind: 'vp_vah', price: 2 * C - L, tail: false }], 2 * C - P);
      const l = run(mb, { p: lp });
      expect(l.side).toBe('long');
      expect(l.state).toBe(s.state);
      expect(l.exit).toBe(s.exit);
      expect(l.exitMin).toBe(s.exitMin);
      expect(l.entryMin).toBe(s.entryMin);
      expect(l.ambiguous).toBe(s.ambiguous);
      expect(l.rGross).toBe(s.rGross);
      expect(l.r).toBe(s.r);
      if (s.entry !== undefined) {
        expect(l.entry).toBe(2 * C - s.entry);
        expect(l.inval).toBe(2 * C - s.inval);
      }
    }
  });
});

describe('Kosten', () => {
  it('Standard: Maker 2, Taker 5, Slippage 1/2 Bp', () => {
    expect(DEFAULT_COSTS).toEqual({ makerBp: 2, takerBp: 5, slipMarketBp: 1, slipInvalBp: 2 });
  });
});
