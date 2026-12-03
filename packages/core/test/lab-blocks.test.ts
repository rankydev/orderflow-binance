// Bausteine LAB-2b (KONZEPT-DAILY-BIAS §2.2–§2.6, Testkriterien §7.1): je Bedingung ein Fall, der genau an ihr
// scheitert; Quantile nur aus abgeschlossenen Sitzungen; Mindestabstand und jede Rückfallregel der Invalidierungen
// (b), (c) und des Ziels next_level; Zusatz-Ausstieg acceptance; Kontextfilter mit Totzone, Lesarten und
// Verfügbarkeit; Long ist die Spiegelung von Short. Handgebaute Kerzenfolgen.
import { describe, expect, it } from 'vitest';
import {
  buildZones,
  composeBars,
  contextAllows,
  contextValues,
  deltaSinceHigh,
  deltaThreshold,
  emptyLabDay,
  evaluateScenario,
  f3At,
  framedSession,
  memoryView,
  neighbours,
  oiAt,
  parseDay,
  rng,
  setupHash,
  validateSetup,
  type Bar as CoreBar,
  type ContextFilter,
  type FramedCandles,
  type FundingPoint,
  type LabDay,
  type OiPoint,
  type Plan,
  type ScenarioAux,
  type Setup,
  type TradeSide,
  type ZoneLevel,
} from './lab-all.ts';
import { data, DAYMS, flatBars, labDay, MIN, series, type Bar, type Flow } from './lab-helpers.ts';

const D = parseDay('2025-06-02');
const S = D * DAYMS;
const P = 1_000_000; // P_ref
const ATR = 100_000; // Band ±10 000
const L = 1_050_000; // Zone [1 040 000, 1 060 000], Short
const BRK = 1_085_000; // ferne Kante + 0,25 × ATR
const BASE = 1_030_000;

const base = {
  id: 'b',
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
};
const setup = (x: object = {}): Setup => validateSetup({ ...base, ...x });
const ABS = { kind: 'absorption', windowMin: 30, quantile: 0.8 };
const REV = { kind: 'delta_reversal', windowMin: 30, quantile: 0.8 };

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

const day = (over: Record<number, Partial<Bar>>, b0 = BASE): Bar[] => {
  const b = flatBars(b0);
  for (const [m, x] of Object.entries(over)) b[+m] = { ...b[+m]!, ...x };
  return b;
};

/** Orderflow: Standard ausgeglichen (10/10), einzelne Minuten überschrieben. */
const flow =
  (over: Record<number, Flow> = {}) =>
  (i: number): Flow =>
    over[i] ?? { buy: 10, sell: 10 };

function run(
  bars: Bar[],
  o: {
    s?: Setup;
    p?: Plan;
    fl?: Record<number, Flow>;
    side?: TradeSide;
    aux?: ScenarioAux;
    asOf?: number;
  } = {},
) {
  const d = data(series('BTCUSDT', D, [labDay(bars, { flow: flow(o.fl) })], []));
  const view = memoryView(d, o.asOf ?? S + 2 * DAYMS);
  const p = o.p ?? plan();
  const z = buildZones(p.levels, p.atr).find((x) =>
    x.levels.some((y) => y.kind === 'vp_val' || y.kind === 'vp_vah'),
  )!;
  const side = o.side ?? (p.pRef < z.lo ? 'short' : 'long');
  return evaluateScenario(
    view,
    p,
    z,
    side,
    o.s ?? setup(),
    framedSession(view, 'BTCUSDT', D, side),
    undefined,
    { absDeltaMin: 100, ...o.aux },
  );
}

// Berührung in Minute 100 (Hoch = nahe Kante), 5-min-Kerze 100–104 schließt mit Minute 104 (Schluss = BASE < L*)
const TOUCH = { 100: { h: 1_040_000 } };
const BUYERS = { 102: { buy: 200, sell: 50 } }; // Delta der Kerze +150 ≥ 100

describe('Auslöser absorption (§2.4)', () => {
  const s = setup({ trigger: ABS });
  it('greift: Einstieg am Markt zur Eröffnung der Minute nach dem Kerzenschluss', () => {
    const r = run(day({ ...TOUCH, 105: { o: 1_031_000 }, 300: { l: 900_000 } }), { s, fl: BUYERS });
    expect(r).toMatchObject({
      state: 'entered',
      entryMin: 105,
      entry: 1_031_000,
      entryExec: 'market',
    });
    expect(r.r).toBe(BRK - 1_031_000);
    expect(r.exit).toBe('target');
    // Markt rein (5 Bp + 1 Bp Slippage), Limit raus
    expect(r.cost!.slipR).toBeCloseTo((1 * 1_031_000) / 10_000 / r.r!, 12);
  });
  it('(3) Delta der Kerze ≤ 0 → kein Auslöser, nach dem Fenster no_trigger', () => {
    const r = run(day(TOUCH), { s, fl: { 102: { buy: 50, sell: 200 } } });
    expect(r).toMatchObject({ state: 'no_entry', noEntry: 'no_trigger' });
  });
  it('(4) |Delta| unter der Schwelle → kein Auslöser', () => {
    expect(run(day(TOUCH), { s, fl: { 102: { buy: 109, sell: 10 } } }).state).toBe('no_entry');
    expect(run(day(TOUCH), { s, fl: { 102: { buy: 110, sell: 10 } } }).state).toBe('entered');
  });
  it('(2) Schluss nicht unter L* → diese Kerze zählt nicht; die nächste mit (1)–(4) schon', () => {
    const r = run(day({ ...TOUCH, 104: { c: L, h: L } }), { s, fl: BUYERS });
    expect(r.state).toBe('no_entry');
    const q = run(day({ ...TOUCH, 104: { c: L, h: L }, 107: { h: 1_041_000 } }), {
      s,
      fl: { ...BUYERS, 108: { buy: 300, sell: 0 } },
    });
    expect(q).toMatchObject({ state: 'entered', entryMin: 110 });
  });
  it('(1) Hoch der Kerze unter der nahen Kante → zählt nicht', () => {
    const r = run(day(TOUCH), { s, fl: { 108: { buy: 300, sell: 0 } } });
    expect(r.state).toBe('no_entry');
  });
  it('Fenster: nur Kerzen, die in (Berührung, Berührung + Fenster] schließen', () => {
    const s15 = setup({ trigger: { ...ABS, windowMin: 15 } });
    // Kerze 110–114 schließt mit 115 = 100 + 15 → im Fenster
    const ok = run(day({ ...TOUCH, 111: { h: 1_041_000 } }), {
      s: s15,
      fl: { 112: { buy: 300, sell: 0 } },
    });
    expect(ok).toMatchObject({ state: 'entered', entryMin: 115 });
    // Kerze 115–119 schließt mit 120 > 115 → außerhalb
    const no = run(day({ ...TOUCH, 116: { h: 1_041_000 } }), {
      s: s15,
      fl: { 117: { buy: 300, sell: 0 } },
    });
    expect(no).toMatchObject({ state: 'no_entry', noEntry: 'no_trigger' });
    // Berührung mitten in einer Kerze (103): Kerze 100–104 schließt mit 105 > 103 → zählt
    const mid = run(day({ 103: { h: 1_040_000 } }), { s: s15, fl: { 101: { buy: 300, sell: 0 } } });
    expect(mid).toMatchObject({ state: 'entered', entryMin: 105, touchMin: 103 });
  });
  it('Zone vor dem Auslöser gebrochen (auch innerhalb der Auslöserkerze) → broken', () => {
    expect(run(day({ ...TOUCH, 102: { h: BRK } }), { s, fl: BUYERS })).toMatchObject({
      state: 'no_entry',
      noEntry: 'broken',
    });
    // Eröffnung der Einstiegsminute schon auf der Bruchstelle
    expect(run(day({ ...TOUCH, 105: { o: BRK, h: BRK } }), { s, fl: BUYERS })).toMatchObject({
      noEntry: 'broken',
    });
  });
  it('ohne |Delta|-Schwelle → no_threshold', () => {
    expect(run(day(TOUCH), { s, fl: BUYERS, aux: { absDeltaMin: null } })).toMatchObject({
      state: 'no_entry',
      noEntry: 'no_threshold',
    });
  });
  it('Markteinstieg zur Eröffnung: Einstiegsminute wird wie jede spätere geprüft (nicht mehrdeutig)', () => {
    const a = run(day({ ...TOUCH, 105: { h: BRK } }), { s, fl: BUYERS });
    expect(a).toMatchObject({ exit: 'invalidated', exitMin: 105, ambiguous: null });
    const t = BASE - (BRK - BASE);
    const b = run(day({ ...TOUCH, 105: { l: t - 10 } }), { s, fl: BUYERS });
    expect(b).toMatchObject({ exit: 'target', exitMin: 105, ambiguous: null });
  });
  it('fehlende Minute in der Kerze → gap', () => {
    const b = day(TOUCH) as (Bar | null)[];
    b[103] = null;
    const d = data(series('BTCUSDT', D, [labDay(b, { flow: flow(BUYERS) })], []));
    const v = memoryView(d, S + 2 * DAYMS);
    const z = buildZones(plan().levels, ATR)[0]!;
    const r = evaluateScenario(
      v,
      plan(),
      z,
      'short',
      s,
      framedSession(v, 'BTCUSDT', D, 'short'),
      undefined,
      {
        absDeltaMin: 100,
      },
    );
    expect(r).toMatchObject({ state: 'gap', gapMin: 103 });
  });
});

describe('Auslöser delta_reversal (§2.4)', () => {
  const s = setup({ trigger: REV });
  it('Delta seit dem Kerzenhoch = composeBars(…).dFromHigh der 5-min-Kerze (Short und Long)', () => {
    const r = rng(5);
    for (let n = 0; n < 300; n++) {
      const bars: CoreBar[] = [];
      for (let i = 0; i < 5; i++) {
        const lo = 100 + Math.floor(r() * 20);
        const hi = lo + Math.floor(r() * 10);
        const bq = Math.floor(r() * 50);
        const sq = Math.floor(r() * 50);
        bars.push({
          ts: i * MIN,
          open: lo,
          high: hi,
          low: lo,
          close: hi,
          buyQ: bq,
          sellQ: sq,
          buyA: 1,
          sellA: 1,
          notional: 0n,
          firstAggId: 0,
          lastAggId: 0,
          firstTradeMs: 0,
          lastTradeMs: 0,
          runMax: 0,
          runMin: 0,
          dFromLow: Math.floor(r() * 60) - 30,
          dFromHigh: Math.floor(r() * 60) - 30,
        });
      }
      const c = composeBars(0, bars);
      const col = (f: (b: CoreBar) => number) => Float64Array.from(bars, f);
      const short: FramedCandles = {
        o: col((b) => b.open),
        h: col((b) => b.high),
        l: col((b) => b.low),
        c: col((b) => b.close),
        delta: col((b) => b.buyQ - b.sellQ),
        aggH: col((b) => b.high),
        dFromHigh: col((b) => b.dFromHigh),
        aggDelta: col((b) => b.buyQ - b.sellQ),
      };
      expect(deltaSinceHigh(short, 0)).toBe(c.dFromHigh);
      const long: FramedCandles = {
        ...short,
        aggH: col((b) => -b.low),
        dFromHigh: col((b) => -b.dFromLow),
        aggDelta: col((b) => b.sellQ - b.buyQ),
      };
      expect(deltaSinceHigh(long, 0)! + 0).toBe(-c.dFromLow + 0);
    }
  });
  it('greift bei negativem Delta seit dem Hoch; positiv → nicht', () => {
    // Hoch der Kerze in Minute 100 (Berührung), danach Verkäufer
    const sell = { 100: { buy: 200, sell: 10, dFromHigh: -5 }, 101: { buy: 0, sell: 40 } };
    expect(run(day(TOUCH), { s, fl: sell })).toMatchObject({ state: 'entered', entryMin: 105 });
    const buy = { 100: { buy: 200, sell: 10, dFromHigh: 5 }, 101: { buy: 40, sell: 0 } };
    expect(run(day(TOUCH), { s, fl: buy }).state).toBe('no_entry');
  });
  it('(4) bleibt das |Delta| der ganzen Kerze', () => {
    const weak = { 100: { buy: 60, sell: 10, dFromHigh: -5 }, 101: { buy: 0, sell: 1 } };
    expect(run(day(TOUCH), { s, fl: weak }).state).toBe('no_entry');
  });
});

describe('|Delta|-Schwelle: nur abgeschlossene Vorsitzungen (§2.4, §6.1)', () => {
  const mk = (n: number, today: (i: number) => Flow) => {
    const days: LabDay[] = [];
    for (let k = 0; k < n; k++)
      days.push(
        labDay(flatBars(BASE), {
          flow: k === n - 1 ? today : (i) => ({ buy: 10 + (i % 7), sell: 10 }),
        }),
      );
    return data(series('BTCUSDT', D - n + 1, days, []));
  };
  it('Quantil der 5-min-Beträge aus d−30 … d−1; Sitzung d ändert nichts', () => {
    const a = mk(31, () => ({ buy: 10, sell: 10 }));
    const b = mk(31, () => ({ buy: 999, sell: 0 }));
    const qa = deltaThreshold(memoryView(a, S + DAYMS), 'BTCUSDT', D, 0.8);
    const qb = deltaThreshold(memoryView(b, S + DAYMS), 'BTCUSDT', D, 0.8);
    expect(qa).not.toBeNull();
    expect(qb).toBe(qa);
    // direkt nachgerechnet: Delta je Minute i % 7, Kerze = Summe über 5 Minuten
    const xs: number[] = [];
    for (let k = 0; k < 30; k++)
      for (let j = 0; j < 288; j++) {
        let d = 0;
        for (let i = j * 5; i < j * 5 + 5; i++) d += i % 7;
        xs.push(d);
      }
    xs.sort((x, y) => x - y);
    const pos = 0.8 * (xs.length - 1);
    const i = Math.floor(pos);
    expect(qa).toBeCloseTo(xs[i]! * (1 - (pos - i)) + xs[i + 1]! * (pos - i), 9);
  });
  it('zu wenige Sitzungen → null', () => {
    expect(
      deltaThreshold(
        memoryView(
          mk(10, () => ({ buy: 1, sell: 0 })),
          S + DAYMS,
        ),
        'BTCUSDT',
        D,
        0.8,
      ),
    ).toBeNull();
  });
});

describe('Invalidierung next_level und trigger_extreme (§2.5)', () => {
  const nl = setup({ invalidation: { kind: 'next_level' } });
  const touch = { 100: { h: L + 10 } };
  it('next_level: nächstes Level jenseits der Zone + 0,15 × ATR', () => {
    const p = plan([
      { kind: 'vp_val', price: L, tail: false },
      { kind: 'pdh', price: 1_100_000, tail: false },
    ]);
    expect(run(day({ ...touch, 600: { h: 1_114_990 } }), { s: nl, p })).toMatchObject({
      inval: 1_115_000,
      invalFallback: 'none',
      r: 65_000,
      exit: 'time',
    });
  });
  it('Rückfall auf zone_edge 0,25: weiter als 1,0 × ATR vom Einstieg bzw. kein Level jenseits', () => {
    const far = plan([
      { kind: 'vp_val', price: L, tail: false },
      { kind: 'pdh', price: 1_150_000, tail: false },
    ]);
    expect(run(day(touch), { s: nl, p: far })).toMatchObject({
      inval: BRK,
      invalFallback: 'too_far',
    });
    expect(run(day(touch), { s: nl })).toMatchObject({ inval: BRK, invalFallback: 'no_level' });
  });
  it('vor dem Einstieg gilt die Bruchstelle zone_edge 0,25 (nicht die weitere Stelle)', () => {
    const p = plan([
      { kind: 'vp_val', price: L, tail: false },
      { kind: 'pdh', price: 1_100_000, tail: false },
    ]);
    expect(
      run(day({ ...TOUCH, 102: { h: BRK } }), {
        s: setup({ trigger: ABS, invalidation: { kind: 'next_level' } }),
        p,
        fl: BUYERS,
      }),
    ).toMatchObject({
      noEntry: 'broken',
      inval: BRK,
    });
  });
  it('trigger_extreme: Kerzenhoch + 0,05 × ATR, mindestens 0,25 × ATR vom Einstieg', () => {
    const te = setup({ trigger: ABS, invalidation: { kind: 'trigger_extreme' } });
    // Kerzenhoch 1 040 000 → 1 045 000 < Einstieg 1 030 000 + 25 000 → Mindestabstand
    expect(run(day(TOUCH), { s: te, fl: BUYERS })).toMatchObject({
      inval: 1_055_000,
      invalFallback: 'min_distance',
      r: 25_000,
    });
    // Kerzenhoch 1 058 000 → 1 063 000
    expect(run(day({ ...TOUCH, 101: { h: 1_058_000 } }), { s: te, fl: BUYERS })).toMatchObject({
      inval: 1_063_000,
      invalFallback: 'none',
    });
  });
});

describe('Ziel next_level und none (§2.6)', () => {
  const tn = setup({ target: { kind: 'next_level' } });
  const touch = { 100: { h: L + 10 } };
  const R = BRK - L; // 35 000; 0,5 R = 17 500
  it('nächstes Level ≥ 0,5 R', () => {
    const p = plan([
      { kind: 'vp_val', price: L, tail: false },
      { kind: 'vp_poc', price: 1_020_000, tail: false },
    ]);
    expect(run(day({ ...touch, 300: { l: 1_019_990 } }), { s: tn, p })).toMatchObject({
      target: 1_020_000,
      targetFallback: false,
      exit: 'target',
      exitPx: 1_020_000,
    });
  });
  it('nächstes näher als 0,5 R → übernächstes; beide näher → 1 R (ausgewiesen); gleiche Preise zählen einmal', () => {
    const second = plan([
      { kind: 'pdl', price: 1_045_000, tail: false },
      { kind: 'vp_val', price: L, tail: false },
      { kind: 'vp_poc', price: 1_020_000, tail: false },
    ]);
    expect(run(day(touch), { s: tn, p: second })).toMatchObject({
      target: 1_020_000,
      targetFallback: false,
    });
    const fallback = plan([
      { kind: 'tpo_val', price: 1_042_000, tail: false },
      { kind: 'pdl', price: 1_045_000, tail: false },
      { kind: 'vp_val', price: L, tail: false },
      { kind: 'vp_poc', price: 1_000_000, tail: false },
    ]);
    expect(run(day(touch), { s: tn, p: fallback })).toMatchObject({
      target: L - R,
      targetFallback: true,
    });
    const dup = plan([
      { kind: 'pdl', price: 1_045_000, tail: false },
      { kind: 'tpo_vah', price: 1_045_000, tail: false },
      { kind: 'vp_val', price: L, tail: false },
      { kind: 'vp_poc', price: 1_020_000, tail: false },
    ]);
    expect(run(day(touch), { s: tn, p: dup })).toMatchObject({ target: 1_020_000 });
  });
  it('ohne Level in Zielrichtung → 1 R', () => {
    expect(run(day(touch), { s: tn })).toMatchObject({ target: L - R, targetFallback: true });
  });
  it('none: kein Ziel, Ausgang nur über Invalidierung oder Zeit', () => {
    const r = run(day({ ...touch, 300: { l: 500_000 } }), {
      s: setup({ target: { kind: 'none' } }),
    });
    expect(r).toMatchObject({ target: null, exit: 'time', exitMin: 1438 });
  });
});

describe('Zusatz-Ausstieg acceptance (§2.6)', () => {
  const touch = { 100: { h: L + 10 } };
  const beyond = (m: number) => ({ [m]: { c: 1_061_000, h: 1_061_000 } });
  it('n = 1: erste 15-min-Kerze nach dem Einstieg schließt jenseits der fernen Kante → Markt zur nächsten Eröffnung', () => {
    const s = setup({ extraExit: { kind: 'acceptance', candleMin: 15, n: 1 } });
    const r = run(day({ ...touch, ...beyond(119) }), { s });
    expect(r).toMatchObject({ exit: 'acceptance', exitMin: 120, exitPx: BASE });
    expect(r.cost!.slipR).toBeCloseTo((1 * BASE) / 10_000 / r.r!, 12); // Markt raus, 1 Bp
    // Kerze 90–104 beginnt vor dem Einstieg → zählt nicht
    expect(run(day({ ...touch, ...beyond(104) }), { s }).exit).toBe('time');
  });
  it('n = 2: zwei aufeinanderfolgende Kerzen; Unterbrechung setzt zurück', () => {
    const s = setup({ extraExit: { kind: 'acceptance', candleMin: 15, n: 2 } });
    expect(run(day({ ...touch, ...beyond(119) }), { s }).exit).toBe('time');
    expect(run(day({ ...touch, ...beyond(119), ...beyond(134) }), { s })).toMatchObject({
      exit: 'acceptance',
      exitMin: 135,
    });
    expect(run(day({ ...touch, ...beyond(119), ...beyond(149) }), { s }).exit).toBe('time');
  });
  it('30-min-Kerzen; Schluss genau auf der Kante zählt nicht; letzte Kerze vor 23:58 → Zeit-Ausstieg', () => {
    const s = setup({ extraExit: { kind: 'acceptance', candleMin: 30, n: 1 } });
    expect(run(day({ ...touch, ...beyond(119) }), { s }).exit).toBe('time');
    expect(run(day({ ...touch, ...beyond(149) }), { s })).toMatchObject({
      exit: 'acceptance',
      exitMin: 150,
    });
    expect(run(day({ ...touch, 149: { c: 1_060_000 } }), { s }).exit).toBe('time');
    expect(run(day({ ...touch, ...beyond(1437) }), { s }).exit).toBe('time');
  });
});

describe('Long ist die Spiegelung von Short (neue Bausteine)', () => {
  it('absorption, delta_reversal, next_level, trigger_extreme, Ziel next_level, acceptance', () => {
    const C = 2_000_000;
    const mirrorBars = (b: Bar[]) =>
      b.map((x) => ({ o: 2 * C - x.o, h: 2 * C - x.l, l: 2 * C - x.h, c: 2 * C - x.c }));
    const mirrorFlow = (f: Record<number, Flow>) =>
      Object.fromEntries(
        Object.entries(f).map(([k, v]) => [
          k,
          {
            buy: v.sell,
            sell: v.buy,
            dFromLow: -(v.dFromHigh ?? 0),
            dFromHigh: -(v.dFromLow ?? 0),
          },
        ]),
      );
    const levels: ZoneLevel[] = [
      { kind: 'pdl', price: 1_045_000, tail: false },
      { kind: 'vp_val', price: L, tail: false },
      { kind: 'vp_poc', price: 1_020_000, tail: false },
      { kind: 'pdh', price: 1_100_000, tail: false },
    ];
    const mLevels = levels.map((x) => ({
      ...x,
      kind: x.kind === 'vp_val' ? ('vp_vah' as const) : x.kind,
      price: 2 * C - x.price,
    }));
    const cases: { s: Setup; b: Bar[]; f: Record<number, Flow> }[] = [
      { s: setup({ trigger: ABS }), b: day({ ...TOUCH, 300: { l: 900_000 } }), f: BUYERS },
      {
        s: setup({ trigger: REV, invalidation: { kind: 'trigger_extreme' } }),
        b: day({ ...TOUCH, 101: { h: 1_058_000 }, 500: { h: 1_070_000 } }),
        f: {
          100: { buy: 200, sell: 10, dFromHigh: -5 },
          101: { buy: 0, sell: 40, dFromHigh: -40 },
        },
      },
      {
        s: setup({ invalidation: { kind: 'next_level' }, target: { kind: 'next_level' } }),
        b: day({ 100: { h: L + 10 }, 400: { l: 1_019_990 } }),
        f: {},
      },
      {
        s: setup({ trigger: ABS, extraExit: { kind: 'acceptance', candleMin: 15, n: 1 } }),
        b: day({ ...TOUCH, 119: { c: 1_061_000, h: 1_061_000 } }),
        f: BUYERS,
      },
    ];
    for (const c of cases) {
      const sh = run(c.b, { s: c.s, p: plan(levels), fl: c.f });
      const lo = run(mirrorBars(c.b), {
        s: c.s,
        p: plan(mLevels, 2 * C - P),
        fl: mirrorFlow(c.f),
        side: 'long',
      });
      expect(sh.state).toBe('entered');
      expect(lo.side).toBe('long');
      for (const k of [
        'state',
        'exit',
        'exitMin',
        'entryMin',
        'rGross',
        'r',
        'invalFallback',
        'targetFallback',
        'ambiguous',
      ] as const)
        expect(lo[k]).toBe(sh[k]);
      expect(lo.entry).toBe(2 * C - sh.entry!);
      expect(lo.inval).toBe(2 * C - sh.inval);
    }
  });
});

// ---------------------------------------------------------------- Kontextfilter (§2.2)

/** Sitzungen D−n … D (flach je Tag zum Preis px(k)), Funding und OI nach Wunsch. */
function ctxData(o: {
  n: number;
  px: (k: number) => number;
  funding?: FundingPoint[];
  oi?: OiPoint[];
  vpPrev?: LabDay['vp'];
}) {
  const first = D - o.n;
  const days: LabDay[] = [];
  for (let k = 0; k <= o.n; k++) {
    const d = labDay(flatBars(o.px(k)));
    days.push(k === o.n - 1 && o.vpPrev ? { ...d, vp: o.vpPrev } : d);
  }
  return data(series('BTCUSDT', first, days, o.funding ?? [], o.oi));
}
const ctx = (d: ReturnType<typeof ctxData>, f: ContextFilter, p: Partial<Plan> = {}) =>
  contextValues(memoryView(d, S + DAYMS), { ...plan(), atr: 20_000, ...p }, [f])[0]!;

describe('Kontextfilter trend7', () => {
  const f: ContextFilter = { kind: 'trend7', is: 'with' };
  const run7 = (c8: number) => ctx(ctxData({ n: 10, px: (k) => (k === 2 ? c8 : 1_000_000) }), f);
  it('K4 mit Totzone ±0,5', () => {
    expect(run7(970_000)).toMatchObject({ side: 'long' });
    expect(run7(970_000).value).toBeCloseTo(
      Math.log(1_000_000 / 970_000) / ((Math.sqrt(7) * 20_000) / 1_000_000),
      12,
    );
    expect(run7(980_000).side).toBe('none');
    expect(run7(1_030_000).side).toBe('short');
  });
  it('Sitzung d−8 fehlt → unknown; die laufende Sitzung zählt nicht', () => {
    const d = ctxData({ n: 10, px: () => 1_000_000 });
    const s = d.series.get('BTCUSDT')! as unknown as { days: (LabDay | null)[] };
    s.days[2] = null;
    expect(ctx(d, f).side).toBe('unknown');
    const e = ctxData({ n: 10, px: (k) => (k === 10 ? 2_000_000 : 1_000_000) });
    expect(ctx(e, f)).toMatchObject({ side: 'none', value: 0 });
  });
});

describe('Kontextfilter funding_sign und funding_extreme', () => {
  const pts = (rates: number[]): FundingPoint[] =>
    rates.map((rate, i) => {
      const ts = S - (rates.length - i) * 8 * 3_600_000; // letzte = D−1 16:00
      return { ts, rate, availableAt: ts + 5 * MIN };
    });
  it('F3 = Mittel der letzten drei verfügbaren Sätze; Abrechnung 00:00 der Sitzung ist zu S_d noch nicht verfügbar', () => {
    const f = [
      ...pts([0.0003, 0.0001, -0.0002, -0.0004]),
      { ts: S, rate: 0.01, availableAt: S + 5 * MIN },
    ];
    expect(f3At(f, S)).toBeCloseTo((0.0001 - 0.0002 - 0.0004) / 3, 15);
    const d = ctxData({ n: 3, px: () => P, funding: f });
    expect(ctx(d, { kind: 'funding_sign', is: 'with', reading: 'sentiment' }).side).toBe('short');
    expect(ctx(d, { kind: 'funding_sign', is: 'with', reading: 'contra' }).side).toBe('long');
    expect(
      ctx(ctxData({ n: 3, px: () => P, funding: pts([0.001, 0.001]) }), {
        kind: 'funding_sign',
        is: 'with',
        reading: 'sentiment',
      }).side,
    ).toBe('unknown');
    expect(
      ctx(ctxData({ n: 3, px: () => P, funding: pts([0, 0, 0]) }), {
        kind: 'funding_sign',
        is: 'with',
        reading: 'sentiment',
      }).side,
    ).toBe('none');
  });
  it('funding_extreme (absolute Lesart, lab-2b.2): Seite nach Vorzeichen von F3, extrem nur in dieser Richtung', () => {
    const r = rng(3);
    const base = Array.from({ length: 63 * 3 }, () => 0.0001 + (r() - 0.5) * 0.00002);
    const hi = [...base.slice(0, -3), 0.0005, 0.0005, 0.0005];
    const lo = [...base.slice(0, -3), -0.0003, -0.0003, -0.0003];
    const d = (x: number[]) => ctxData({ n: 3, px: () => P, funding: pts(x) });
    expect(ctx(d(hi), { kind: 'funding_extreme', is: 'with', reading: 'sentiment' }).side).toBe(
      'long',
    );
    expect(ctx(d(hi), { kind: 'funding_extreme', is: 'with', reading: 'contra' }).side).toBe(
      'short',
    );
    expect(ctx(d(lo), { kind: 'funding_extreme', is: 'with', reading: 'contra' }).side).toBe(
      'long',
    );
    const mid = [...base.slice(0, -3), 0.0001, 0.0001, 0.0001];
    expect(ctx(d(mid), { kind: 'funding_extreme', is: 'with', reading: 'contra' }).side).toBe(
      'none',
    );
    // F3 noch positiv, aber zF ≤ −1,5 (ungewöhnlich niedrig): keine Seite (lab-2b.1 las das als „Shorts überfüllt")
    const lowPos = [...base.slice(0, -3), 0.00002, 0.00002, 0.00002];
    const lp = ctx(d(lowPos), { kind: 'funding_extreme', is: 'with', reading: 'contra' });
    expect(lp.value!).toBeLessThan(-1.5);
    expect(lp.side).toBe('none');
    // F3 negativ, aber nicht extrem niedrig gegen eine negative Historie: keine Seite
    const negBase = base.map((x) => -x);
    const negMild = [...negBase.slice(0, -3), -0.0001, -0.0001, -0.0001];
    expect(ctx(d(negMild), { kind: 'funding_extreme', is: 'with', reading: 'contra' }).side).toBe(
      'none',
    );
    // F3 negativ und zF ≥ +1,5 (weniger negativ als üblich): keine Seite
    const negHigh = [...negBase.slice(0, -3), -0.00002, -0.00002, -0.00002];
    const nh = ctx(d(negHigh), { kind: 'funding_extreme', is: 'with', reading: 'sentiment' });
    expect(nh.value!).toBeGreaterThan(1.5);
    expect(nh.side).toBe('none');
    // F3 genau 0: keine Seite
    const zero = [...base.slice(0, -3), 0, 0, 0];
    expect(ctx(d(zero), { kind: 'funding_extreme', is: 'with', reading: 'contra' }).side).toBe(
      'none',
    );
    // zu kurze Historie
    expect(
      ctx(d(hi.slice(-30)), { kind: 'funding_extreme', is: 'with', reading: 'contra' }).side,
    ).toBe('unknown');
  });
});

describe('Kontextfilter oi_price', () => {
  const oiPts = (last: number, extra: OiPoint[] = []) => {
    const r = rng(9);
    const out: OiPoint[] = [];
    for (let t = S - 63 * DAYMS; t < S; t += 5 * MIN)
      out.push({ ts: t, oi: 1_000_000 + Math.round((r() - 0.5) * 20_000) });
    out[out.length - 1] = { ts: S - 5 * MIN, oi: last };
    return [...out, ...extra].sort((a, b) => a.ts - b.ts);
  };
  const f: ContextFilter = { kind: 'oi_price', is: 'with' };
  // P_ref(d) aus Sitzung d−1 (Schluss), P_ref(d−1) aus Sitzung d−2
  const d = (last: number, up: boolean, extra: OiPoint[] = []) =>
    ctxData({
      n: 64,
      px: (k) => (k === 63 ? (up ? 1_010_000 : 990_000) : 1_000_000),
      oi: oiPts(last, extra),
    });
  it('OI-Anstieg mit z ≥ 0,5 → Seite der 24-h-Rendite; sonst none', () => {
    expect(ctx(d(1_200_000, true), f).side).toBe('long');
    expect(ctx(d(1_200_000, false), f).side).toBe('short');
    expect(ctx(d(800_000, true), f).side).toBe('none');
  });
  it('Verfügbarkeit ts + 5 min: der Punkt zu S_d zählt nicht, S_d − 5 min schon', () => {
    const a = ctx(d(1_200_000, true), f);
    const b = ctx(d(1_200_000, true, [{ ts: S, oi: 5_000_000 }]), f);
    expect(b).toEqual(a);
    expect(oiAt([{ ts: S - 30 * MIN, oi: 1 }], S - 5 * MIN)).toBeNull(); // > 15 min alt
    expect(oiAt([{ ts: S - 20 * MIN, oi: 1 }], S - 5 * MIN)).toBe(1);
  });
});

describe('Kontextfilter open_location und Forderungen', () => {
  const vp = {
    rowPx: 1000,
    px: [999_000, 1_000_000, 1_001_000],
    buy: [5, 50, 5],
    sell: [5, 50, 5],
  };
  it('P_ref über/unter/in der VP-Value-Area des Vortags (Level-Preise = Zeilenmitte)', () => {
    const at = (pRef: number) =>
      ctx(
        ctxData({ n: 2, px: () => P, vpPrev: vp }),
        { kind: 'open_location', is: 'with' },
        { pRef },
      );
    expect(at(1_000_600).side).toBe('long');
    expect(at(1_000_400).side).toBe('short');
    expect(at(1_000_500).side).toBe('none');
  });
  it('with / against / none; unknown erfüllt nichts', () => {
    const fs: ContextFilter[] = [{ kind: 'trend7', is: 'with' }];
    expect(contextAllows([{ side: 'short', value: 1 }], fs, 'short')).toBe(true);
    expect(contextAllows([{ side: 'long', value: 1 }], fs, 'short')).toBe(false);
    expect(
      contextAllows([{ side: 'long', value: 1 }], [{ kind: 'trend7', is: 'against' }], 'short'),
    ).toBe(true);
    expect(
      contextAllows([{ side: 'none', value: 0 }], [{ kind: 'trend7', is: 'none' }], 'long'),
    ).toBe(true);
    for (const is of ['with', 'against', 'none'] as const)
      expect(
        contextAllows([{ side: 'unknown', value: null }], [{ kind: 'trend7', is }], 'long'),
      ).toBe(false);
    // UND-Verknüpfung
    expect(
      contextAllows(
        [
          { side: 'short', value: 1 },
          { side: 'long', value: 1 },
        ],
        [
          { kind: 'trend7', is: 'with' },
          { kind: 'open_location', is: 'with' },
        ],
        'short',
      ),
    ).toBe(false);
  });
});

describe('Setup-Datei LAB-2b', () => {
  it('Kontextfilter normalisiert (Reihenfolge), Lesart im Hash und in der Familie; Nachbar-Setups', () => {
    const a = setup({
      context: [
        { kind: 'funding_sign', is: 'with', reading: 'sentiment' },
        { kind: 'trend7', is: 'with' },
      ],
      trigger: REV,
      invalidation: { kind: 'trigger_extreme' },
    });
    const b = setup({
      context: [
        { kind: 'trend7', is: 'with' },
        { kind: 'funding_sign', is: 'with', reading: 'sentiment' },
      ],
      trigger: REV,
      invalidation: { kind: 'trigger_extreme' },
    });
    expect(setupHash(a)).toBe(setupHash(b));
    expect(a.context.map((c) => c.kind)).toEqual(['trend7', 'funding_sign']);
    const c = setup({ ...a, context: [{ kind: 'funding_sign', is: 'with', reading: 'contra' }] });
    expect(setupHash(c)).not.toBe(setupHash(a));
    const nb = neighbours(a);
    expect(nb.noFilter!.context).toEqual([]);
    expect(nb.noFilter!.id).toBe('b-ohne-filter');
    expect(nb.noTrigger!).toMatchObject({
      id: 'b-touch',
      trigger: { kind: 'touch' },
      invalidation: { kind: 'zone_edge', bufferAtr: 0.25 },
      context: a.context,
    });
    // der touch-Nachbar von absorption ohne Filter ist das touch-Setup selbst (gleicher Hash)
    const abs = setup({ trigger: ABS });
    expect(setupHash(neighbours(abs).noTrigger!)).toBe(setupHash(setup()));
    expect(neighbours(setup())).toEqual({ noFilter: null, noTrigger: null });
  });
  it('va-edge-touch behält seinen Setup-Hash (LAB-2a)', () => {
    const s = validateSetup({
      ...base,
      id: 'va-edge-touch',
      symbols: ['BTCUSDT', 'ETHUSDT'],
      zone: { kinds: ['vp_vah', 'vp_val', 'tpo_vah', 'tpo_val'], minConfluence: 1 },
    });
    expect(setupHash(s)).toMatch(/^5c4832bf/);
  });
});

// Hilfsdaten nicht als leer missverstehen
it('emptyLabDay hat alle Spalten', () => {
  const d = emptyLabDay(1000);
  expect(d.aggH.length + d.aggL.length + d.aggBuy.length + d.aggSell.length).toBe(4 * 1440);
});
