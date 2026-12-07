// Refill-Kern (Regelversion 1): konstruierte Bücher für alle vier Klassen, Rangfolge, Randfälle, Eigenschaften
// (Nachschub ≥ 0, Zusammenfassen rechnet exakt auf, Determinismus unabhängig von der Stückelung).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  CLS,
  classify,
  decideMinNotional,
  derive,
  FLAG,
  mergeEpisodes,
  probeSlot,
  RefillEngine,
  RefillMeasure,
  sampledBelowF,
  RULE,
  type EpisodeRow,
  type MeasureResult,
} from '../src/refill/index.ts';
import {
  BA,
  BB,
  baseLevels,
  cfg,
  D0,
  mulberry,
  run,
  Script,
  TICK,
  type In,
} from './refill-helpers.ts';

const T0 = D0 + 60_000;
const END = D0 + 3_600_000 + 200_000;
const ask = (px: number, q: number) => ({ side: 2 as const, px, q });
const bid = (px: number, q: number) => ({ side: 1 as const, px, q });

function lv(qAsk: number) {
  return baseLevels(50).map((l) => (l.side === 2 && l.px === BA ? { ...l, q: qAsk } : l));
}

function one(s: Script, over = {}) {
  const r = run(s.build(), cfg(over), END);
  return r;
}

const at = (eps: EpisodeRow[], px: number, side = 2) =>
  eps.filter((e) => e.px === px && e.side === side);

describe('Klassen (Standardwerte s = 1 s, W = 10 s, X = 10 Ticks)', () => {
  it('Wand hält: G < V0, Stufe steht', () => {
    const s = new Script().reset(D0, lv(500)).pulse(D0 + 50, T0 + 40_000);
    s.buy(T0, BA, 60).msg(T0 + 50, [ask(BA, 440)]);
    s.buy(T0 + 200, BA, 60).msg(T0 + 250, [ask(BA, 380)]);
    const { episodes } = one(s, { minNotional: 9e8 });
    const [e] = at(episodes, BA);
    expect(e).toBeDefined();
    expect(e!.g).toBe(120);
    expect(e!.v0).toBe(500);
    expect(e!.v1[RULE.V1_STD]).toBe(380);
    expect(derive(e!.g, e!.v0!, 380)).toEqual({ r: 120, n: 0, c: 0 });
    expect(e!.dec).toBe(120);
    expect(e!.inc).toBe(0);
    expect(e!.nMsg).toBe(2);
    expect(e!.xmax[RULE.X_STD]).toBe(0);
    expect(e!.cls).toBe(CLS.HOLD);
    // Stufe liegt seit dem Startschnappschuss (60 s vor t0) – Alter zensiert, sonst keine Kennzeichen
    // Trades erst seit t0 im Strom: Rückblick g_small_between kürzer als 31 min (LOOKBACK_SHORT)
    expect(e!.flags).toBe(FLAG.AGE_CENSORED | FLAG.LOOKBACK_SHORT);
    expect(e!.ageMs).toBe(60_000);
    expect(e!.nTrades).toBe(2);
    expect(e!.tLast - e!.t0).toBe(200);
  });

  it('Refill: Market-Maker-Muster, sichtbar bleibt 50, gehandelt 100', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, T0 + 50_000);
    for (let i = 0; i < 10; i++) {
      const t = T0 + i * 400;
      s.buy(t, BA, 10)
        .msg(t + 50, [ask(BA, 40)])
        .msg(t + 80, [ask(BA, 50)]);
    }
    const { episodes } = one(s, { minNotional: 9e8 });
    const [e] = at(episodes, BA);
    expect(e!.g).toBe(100);
    expect(e!.v0).toBe(50);
    expect(e!.v1[RULE.V1_STD]).toBe(50);
    expect(e!.vmax).toBe(50);
    expect(e!.inc).toBe(100);
    expect(e!.dec).toBe(100);
    expect(e!.nMsg).toBe(20);
    expect(derive(e!.g, 50, 50).n).toBe(100);
    expect(e!.cls).toBe(CLS.REFILL);
    expect(e!.u0).not.toBeNull();
    expect(e!.u1!).toBeGreaterThan(e!.u0!);
  });

  it('Durchbruch: Stufe geleert, Handel 10 Ticks darüber', () => {
    const s = new Script().reset(D0, lv(120)).pulse(D0 + 50, T0 + 40_000);
    s.buy(T0, BA, 120).msg(T0 + 50, [ask(BA, 0)]);
    s.buy(T0 + 3_000, BA + 10 * TICK, 5);
    const { episodes } = one(s, { minNotional: 9e8 });
    const [e] = at(episodes, BA);
    expect(e!.v1[RULE.V1_STD]).toBe(0);
    expect(e!.xmax).toEqual([0, 10, 10, 10]);
    expect(e!.cls).toBe(CLS.BREAK);
  });

  it('Rückzug: 200 sichtbar, 10 gehandelt, danach 20', () => {
    const s = new Script().reset(D0, lv(200)).pulse(D0 + 50, T0 + 40_000);
    s.buy(T0, BA, 10).msg(T0 + 50, [ask(BA, 20)]);
    const { episodes } = one(s, { minNotional: 9e7 });
    const [e] = at(episodes, BA);
    expect(derive(e!.g, e!.v0!, e!.v1[RULE.V1_STD]!)).toEqual({ r: 180, n: 0, c: 170 });
    expect(e!.cls).toBe(CLS.PULL);
  });

  it('Rangfolge: Refill-Muster mit Ausbruch danach ist Durchbruch', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, T0 + 50_000);
    for (let i = 0; i < 10; i++) {
      const t = T0 + i * 400;
      s.buy(t, BA, 10)
        .msg(t + 50, [ask(BA, 40)])
        .msg(t + 80, [ask(BA, 50)]);
    }
    s.buy(T0 + 3_600 + 8_000, BA + 12 * TICK, 1);
    const { episodes } = one(s, { minNotional: 9e8 });
    const [e] = at(episodes, BA);
    expect(e!.xmax[RULE.X_STD]).toBe(12);
    expect(e!.xmax[0]).toBe(0);
    expect(e!.cls).toBe(CLS.BREAK);
  });

  it('classify: Grenzen exakt (2C = V0, N = V0, F als Notional)', () => {
    const b = { px: 100, v1: [null, null, 10, null, null], xmax: [0, 0, 0, 0] };
    // V0 = 20, V1 = 10, G = 0 → C = 10, 2C = 20 ≥ 20 → Rückzug, wenn C·P ≥ F
    expect(classify({ ...b, g: 0, v0: 20 }, 1000)).toBe(CLS.PULL);
    expect(classify({ ...b, g: 0, v0: 20 }, 1001)).toBe(CLS.HOLD);
    // V0 = 10, V1 = 10, G = 10 → N = 10 = V0 → Refill
    expect(classify({ ...b, g: 10, v0: 10 }, 1000)).toBe(CLS.REFILL);
    expect(classify({ ...b, g: 9, v0: 10 }, 0)).toBe(CLS.HOLD);
    // V1 = 0 und C < V0/2 → Durchbruch
    expect(classify({ ...b, v1: [null, null, 0, null, null], g: 10, v0: 12 }, 0)).toBe(CLS.BREAK);
    expect(classify({ ...b, v0: null, g: 1 }, 0)).toBe(CLS.NONE);
  });
});

describe('Randfälle', () => {
  it('gleiche T in Buch und Trade: V0 ist der Stand streng vor t0', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, T0 + 40_000);
    s.msg(T0, [ask(BA, 44)]).buy(T0, BA, 6);
    const [e] = at(one(s, { minNotional: 0 }).episodes, BA);
    expect(e!.v0).toBe(50);
    expect(e!.dec).toBe(6);
  });

  it('Neuanlage im selben Takt: V0 = 0 → v0_null', () => {
    const lv2 = baseLevels(50).filter((l) => !(l.side === 2 && l.px === BA + 3 * TICK));
    const s = new Script().reset(D0, lv2).pulse(D0 + 50, T0 + 40_000);
    s.msg(T0, [ask(BA + 3 * TICK, 4)]).buy(T0, BA + 3 * TICK, 6);
    const [e] = at(one(s, { minNotional: 0 }).episodes, BA + 3 * TICK);
    expect(e!.v0).toBe(0);
    expect(e!.vmax).toBe(4);
    expect(e!.ageMs).toBe(0);
    expect(e!.flags & FLAG.V0_NULL).toBe(FLAG.V0_NULL);
  });

  it('aggTrade über mehrere Preise mit gleichem T: je Preis eine Episode, Band zählt alle Fills bis t_last', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, T0 + 40_000);
    s.buy(T0, BA, 50)
      .buy(T0, BA + TICK, 20)
      .buy(T0, BA + 2 * TICK, 5);
    const eps = one(s, { minNotional: 0 }).episodes;
    expect(eps.filter((e) => e.t0 === T0).map((e) => [e.px - BA, e.g])).toEqual([
      [0, 50],
      [TICK, 20],
      [2 * TICK, 5],
    ]);
    const [e] = at(eps, BA);
    expect(e!.gBand).toBe(75);
    expect(e!.gRow).toBe(75);
    expect(e!.xmax[0]).toBe(2);
    // Vorgänger der Nachbarstufen: die frühere Episode gleichen T gibt es nicht (t0 gleich) → keiner
    expect(at(eps, BA + TICK)[0]!.predDtMs).toBeNull();
  });

  it('Pause und Höchstdauer: > 1 s trennt, 60 s teilt mit Kette', () => {
    const s = new Script().reset(D0, lv(5000)).pulse(D0 + 50, T0 + 200_000);
    for (let t = T0; t <= T0 + 61_000; t += 500) s.buy(t, BA, 1);
    s.buy(T0 + 61_000 + 1_001, BA, 1); // Pause 1,001 s → neue Episode
    s.buy(T0 + 61_000 + 2_001, BA, 1); // Pause genau 1 s → Fortsetzung
    const eps = at(one(s, { minNotional: 0 }).episodes, BA);
    expect(
      eps.map((e) => [e.t0 - T0, e.tLast - T0, e.g, e.flags & (FLAG.SPLIT | FLAG.SPLIT_CONT)]),
    ).toEqual([
      [0, 59_500, 120, FLAG.SPLIT],
      [60_000, 61_000, 3, FLAG.SPLIT_CONT],
      [62_001, 63_001, 2, 0],
    ]);
    expect([eps[1]!.predDtMs, eps[1]!.predDpx]).toEqual([60_000, 0]);
    expect([eps[2]!.predDtMs, eps[2]!.predDpx]).toEqual([2_001, 0]);
  });

  it('Stufe wandert einen Tick nach vorn: neue Episode bei P − 1 mit Vorgänger', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, T0 + 60_000);
    s.buy(T0, BA + TICK, 30).msg(T0 + 50, [ask(BA + TICK, 20)]);
    s.buy(T0 + 5_000, BA, 30);
    const eps = one(s, { minNotional: 0 }).episodes;
    const [e] = at(eps, BA);
    expect([e!.predDtMs, e!.predDpx]).toEqual([5_000, 1]);
    // Band der Episode bei BA + 1 Tick enthält die Stufen dahinter
    expect(at(eps, BA + TICK)[0]!.bandV0).toBe(150);
  });

  it('Episode über Tagesgrenze gehört zum Tag von t0', () => {
    const end = D0 + 3_600_000;
    const s = new Script().reset(D0, lv(500)).pulse(D0 + 50, end + 60_000);
    s.buy(end - 500, BA, 5).buy(end + 300, BA, 5);
    s.buy(end + 2_000, BA, 5);
    const r = one(s, { minNotional: 0 });
    const eps = at(r.episodes, BA);
    expect(eps.map((e) => [e.t0 - end, e.tLast - end, e.g])).toEqual([[-500, 300, 10]]);
    const h = r.res.hours.find((x) => x.hour === 0 && x.side === 2)!;
    expect(h.nStored).toBe(1);
    expect(h.qTrades).toBe(5);
  });

  it('Lücke im Buch ±30 s: Kennzeichen, Buchwerte fehlen; außerhalb gültig', () => {
    const s = new Script().reset(D0, lv(500)).pulse(D0 + 50, T0 + 10_000);
    s.buy(T0, BA, 5);
    s.invalid(T0 + 10_000);
    s.reset(T0 + 20_000, lv(500), true).pulse(T0 + 20_050, T0 + 120_000);
    s.buy(T0 + 45_000, BA, 5); // [15 s, …] schneidet die Lücke
    s.buy(T0 + 60_000, BA, 5); // [30 s, …] nicht
    const r = one(s, { minNotional: 0 });
    const eps = at(r.episodes, BA);
    expect(eps.map((e) => [e.t0 - T0, e.flags & (FLAG.GAP_BOOK | FLAG.NO_BOOK)])).toEqual([
      [0, FLAG.GAP_BOOK | FLAG.NO_BOOK],
      [45_000, FLAG.GAP_BOOK],
      [60_000, 0],
    ]);
    expect(eps[1]!.v0).toBe(500); // Stand aus dem neuen Schnappschuss
    expect(r.res.gaps.map((g) => [g.from - T0, g.to - T0, g.reason])).toContainEqual([
      10_000,
      20_000,
      'book_invalid',
    ]);
  });

  it('Resync ohne vermerkte Lücke (Schnappschuss mit gap) markiert ±30 s', () => {
    const s = new Script().reset(D0, lv(500)).pulse(D0 + 50, T0 + 100_000);
    s.reset(T0 + 20_000, lv(500), true);
    s.buy(T0, BA, 5).buy(T0 + 55_000, BA, 5);
    const eps = at(one(s, { minNotional: 0 }).episodes, BA);
    expect(eps.map((e) => e.flags & FLAG.GAP_BOOK)).toEqual([FLAG.GAP_BOOK, 0]);
  });

  it('unvollständige Coverage und Stufe außerhalb ±10 Bp → coverage_out', () => {
    const cov = { bidLo: 0, askHi: BA + 5 * TICK };
    const s = new Script().reset(D0, baseLevels(50), false, cov).pulse(D0 + 50, T0 + 40_000);
    s.buy(T0, BA + 8 * TICK, 5).buy(T0, BA, 5);
    const eps = one(s, { minNotional: 0 }).episodes;
    expect(at(eps, BA + 8 * TICK)[0]!.flags & FLAG.COVERAGE_OUT).toBe(FLAG.COVERAGE_OUT);
    expect(at(eps, BA)[0]!.flags & FLAG.COVERAGE_OUT).toBe(0);
    const far = new Script()
      .reset(D0, [...baseLevels(50), ask(BA + 1_000 * TICK, 7)])
      .pulse(D0 + 50, T0 + 40_000);
    far.buy(T0, BA + 1_000 * TICK, 1);
    expect(
      at(one(far, { minNotional: 0 }).episodes, BA + 1_000 * TICK)[0]!.flags & FLAG.COVERAGE_OUT,
    ).toBe(FLAG.COVERAGE_OUT);
  });

  it('leeres Buch: keine Mitte → coverage_out, V0 = 0', () => {
    const s = new Script().reset(D0, []).pulse(D0 + 50, T0 + 40_000);
    s.buy(T0, BA, 5);
    const [e] = at(one(s, { minNotional: 0 }).episodes, BA);
    expect(e!.v0).toBe(0);
    expect(e!.depthAsk0).toBe(0);
    expect(e!.flags & (FLAG.COVERAGE_OUT | FLAG.V0_NULL)).toBe(FLAG.COVERAGE_OUT | FLAG.V0_NULL);
  });

  it('Trade-Lücke (aggId-Sprung) markiert ±30 s', () => {
    const s = new Script().reset(D0, lv(500)).pulse(D0 + 50, T0 + 100_000);
    s.buy(T0, BA, 5)
      .skipIds(3)
      .buy(T0 + 10_000, BA, 5)
      .buy(T0 + 80_000, BA, 5);
    const eps = at(one(s, { minNotional: 0 }).episodes, BA);
    expect(eps.map((e) => e.flags & FLAG.GAP_TRADES)).toEqual([
      FLAG.GAP_TRADES,
      FLAG.GAP_TRADES,
      0,
    ]);
  });

  it('Datenende vor dem letzten Messpunkt → tail_open, fehlende Werte NULL', () => {
    const s = new Script().reset(D0, lv(500)).pulse(D0 + 50, T0 + 20_000);
    s.buy(T0, BA, 5);
    const r = run(s.build(), cfg({ minNotional: 0 }), T0 + 7_000);
    const [e] = at(r.episodes, BA);
    expect(e!.flags & FLAG.TAIL_OPEN).toBe(FLAG.TAIL_OPEN);
    expect(e!.xmax).toEqual([0, 0, null, null]);
    expect(e!.v1[4]).toBeNull();
    expect(e!.cls).toBe(CLS.NONE);
    expect(r.res.gaps.map((g) => g.reason)).toEqual(['tail_open', 'no_data']);
  });

  it('Alter der Stufe: seit Neuanlage, Deckel 30 min, zensiert nach Start', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, D0 + 2_000_000);
    s.msg(D0 + 100_000, [ask(BA + 4 * TICK, 0)]).msg(D0 + 200_000, [ask(BA + 4 * TICK, 9)]);
    s.buy(D0 + 260_000, BA + 4 * TICK, 1); // Alter 60 s
    s.buy(D0 + 300_000, BA, 1); // seit Start (zensiert), 300 s
    s.buy(D0 + 1_900_000, BA + TICK, 1); // seit Start > 30 min → Deckel, nicht zensiert
    const eps = one(s, { minNotional: 0 }).episodes;
    expect([
      at(eps, BA + 4 * TICK)[0]!.ageMs,
      at(eps, BA + 4 * TICK)[0]!.flags & FLAG.AGE_CENSORED,
    ]).toEqual([60_000, 0]);
    expect([at(eps, BA)[0]!.ageMs, at(eps, BA)[0]!.flags & FLAG.AGE_CENSORED]).toEqual([
      300_000,
      FLAG.AGE_CENSORED,
    ]);
    expect([
      at(eps, BA + TICK)[0]!.ageMs,
      at(eps, BA + TICK)[0]!.flags & FLAG.AGE_CENSORED,
    ]).toEqual([RULE.AGE_CAP_MS, 0]);
  });

  it('Mindestgröße: kleine Episoden nur in Stundenzählern und g_small_between', () => {
    const s = new Script().reset(D0, lv(5000)).pulse(D0 + 50, T0 + 100_000);
    s.buy(T0, BA, 200); // gespeichert (200 · 9 000 010 ≥ 9e8)
    s.buy(T0 + 5_000, BA, 3).buy(T0 + 10_000, BA, 4); // klein
    s.buy(T0 + 20_000, BA, 150); // gespeichert
    const r = one(s, { minNotional: 9e8 });
    const eps = at(r.episodes, BA);
    expect(eps.map((e) => [e.g, e.gSmallBetween, e.prevStoredDtMs])).toEqual([
      [200, 0, null],
      [150, 7, 20_000],
    ]);
    const h = r.res.hours.find((x) => x.side === 2)!;
    expect([h.nAll, h.gAll, h.nStored, h.gStored, h.qTrades]).toEqual([4, 357, 2, 350, 357]);
  });

  it('Bid-Seite gespiegelt: Verkäufer greifen das Gebot an', () => {
    const s = new Script().reset(D0, baseLevels(50)).pulse(D0 + 50, T0 + 40_000);
    s.sell(T0, BB, 50)
      .msg(T0 + 50, [bid(BB, 0)])
      .sell(T0 + 2_000, BB - 10 * TICK, 1);
    const [e] = at(one(s, { minNotional: 0 }).episodes, BB, 1);
    expect(e!.xmax[1]).toBe(10);
    expect(e!.cls).toBe(CLS.BREAK);
    expect(e!.bandV0).toBe(150);
  });

  it('Stichprobe: ein Zeitpunkt je 10 s, Seite und Versatz fest, Stufe = bestes Angebot der Seite', () => {
    const s = new Script().reset(D0 - 1_000, baseLevels(50)).pulse(D0 - 900, D0 + 3_700_000);
    const r = run(s.build(), cfg({ minNotional: 0, probes: true }), END);
    expect(r.probes).toHaveLength(360);
    const p = r.probes[7]!;
    const sl = probeSlot(1, cfg().dayIndex, 7);
    expect(p.ts).toBe(D0 + 70_000 + sl.offsetMs);
    expect(p.side).toBe(sl.side);
    expect(p.px).toBe(sl.side === 1 ? BB : BA);
    expect(p.v0).toBe(50);
    expect(p.flags & ~FLAG.AGE_CENSORED).toBe(0);
    const sides = new Set(r.probes.map((x) => x.side));
    expect(sides.size).toBe(2);
  });
});

/** Zufälliges, aber gültiges Geschehen: Buch im 100-ms-Takt nahe der Mitte, Trades an den besten Stufen. */
function randomScript(seed: number, ms = 120_000): In[] {
  const rnd = mulberry(seed);
  const s = new Script().reset(D0, baseLevels(40));
  const book = new Map<number, number>();
  for (const l of baseLevels(40)) book.set(l.px * 2 + l.side, l.q);
  for (let t = D0 + 100; t < D0 + ms; t += 100) {
    const diffs: { side: 1 | 2; px: number; q: number }[] = [];
    for (let k = 0; k < 3; k++) {
      const side = rnd() < 0.5 ? 1 : 2;
      const px = side === 1 ? BB - Math.floor(rnd() * 6) * TICK : BA + Math.floor(rnd() * 6) * TICK;
      const q = rnd() < 0.15 ? 0 : 1 + Math.floor(rnd() * 80);
      if (!diffs.some((d) => d.side === side && d.px === px))
        diffs.push({ side: side as 1 | 2, px, q });
    }
    s.msg(t, diffs);
    if (rnd() < 0.6) {
      const n = 1 + Math.floor(rnd() * 3);
      for (let i = 0; i < n; i++) {
        const buy = rnd() < 0.5;
        const px = buy ? BA + Math.floor(rnd() * 3) * TICK : BB - Math.floor(rnd() * 3) * TICK;
        const T = t + (i === 0 ? 0 : Math.floor(rnd() * 90));
        if (buy) s.buy(T, px, 1 + Math.floor(rnd() * 30));
        else s.sell(T, px, 1 + Math.floor(rnd() * 30));
      }
    }
  }
  return s.build();
}

describe('Eigenschaften', () => {
  it('Determinismus: gleiche Eingabe → bitgleiche Ausgabe, unabhängig von Stückelung und Verschränkung', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1e9 }),
        fc.integer({ min: 1, max: 1e9 }),
        (seed, chunkSeed) => {
          const ev = randomScript(seed, 40_000);
          const c = cfg({ minNotional: 5e7, probes: true, dayEnd: D0 + 60_000 });
          const a = run(ev, c, D0 + 200_000);
          const b = run(ev, c, D0 + 200_000, mulberry(chunkSeed));
          expect(JSON.stringify(b)).toBe(JSON.stringify(a));
          expect(a.episodes.length).toBeGreaterThan(0);
        },
      ),
      { numRuns: 15 },
    );
  });

  it('Nachschub und Rückzug ≥ 0, höchstens einer > 0; Σ G aller Episoden = Σ Trades je Seite', () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 1e9 }), (seed) => {
        const ev = randomScript(seed, 60_000);
        const r = run(ev, cfg({ minNotional: 0 }), D0 + 300_000);
        for (const e of r.episodes) {
          if (e.v0 === null || e.v1[RULE.V1_STD] === null) continue;
          const d = derive(e.g, e.v0, e.v1[RULE.V1_STD]!);
          expect(d.n).toBeGreaterThanOrEqual(0);
          expect(d.c).toBeGreaterThanOrEqual(0);
          expect(d.n * d.c).toBe(0);
          expect(e.vmax!).toBeGreaterThanOrEqual(e.v0);
        }
        for (const side of [1, 2] as const) {
          const hs = r.res.hours.filter((h) => h.side === side);
          const g = hs.reduce((s, h) => s + h.gAll, 0);
          const q = hs.reduce((s, h) => s + h.qTrades, 0);
          expect(g).toBe(q);
          expect(r.episodes.filter((e) => e.side === side).reduce((s, e) => s + e.g, 0)).toBe(g);
        }
      }),
      { numRuns: 15 },
    );
  });

  it('Zusammenfassen: N = ΣG − V0_erste + V1_letzte exakt, mit nicht gespeicherten dazwischen', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            g: fc.integer({ min: 1, max: 1000 }),
            v0: fc.integer({ min: 0, max: 1000 }),
            v1: fc.integer({ min: 0, max: 1000 }),
            small: fc.integer({ min: 0, max: 50 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        (parts) => {
          const rows = parts.map((p, i) => ({
            t0: i * 2_000,
            tLast: i * 2_000 + 500,
            g: p.g,
            v0: p.v0,
            v1: [null, null, p.v1, null, null],
            gSmallBetween: i === 0 ? 0 : p.small,
          }));
          const m = mergeEpisodes(rows);
          const sumG = parts.reduce((s, p, i) => s + p.g + (i === 0 ? 0 : p.small), 0);
          expect(m.g).toBe(sumG);
          expect(m.v0).toBe(parts[0]!.v0);
          expect(m.v1).toBe(parts[parts.length - 1]!.v1);
          const n = sumG - parts[0]!.v0 + parts[parts.length - 1]!.v1;
          expect(m.n).toBe(Math.max(0, n));
          expect(m.c).toBe(Math.max(0, -n));
          expect(m.approx).toBe(parts.slice(1).some((p) => p.small > 0));
        },
      ),
    );
  });
});

describe('Messlauf R0', () => {
  it('zählt je Kandidat und schlägt das kleinste F im Budget vor', () => {
    const ev = randomScript(7, 60_000);
    const m = new RefillMeasure({
      symId: 1,
      symbol: 'BTCUSDT',
      day: '2026-12-03',
      notionalPerUsdt: 1e5,
      lotsPerUnit: 1000,
    });
    const r = run(
      ev,
      { ...cfg({ minNotional: 1_000 * 1e5 }), onEnded: (e) => m.ended(e) },
      D0 + 300_000,
    );
    for (const e of r.episodes) m.episode(e);
    const res = m.result();
    expect(res.perF[0]!.rows).toBe(r.episodes.length);
    expect(res.perF.map((x) => x.rows)).toEqual(
      [...res.perF.map((x) => x.rows)].sort((a, b) => b - a),
    );
    const fake = (symbol: string, rows: number[]): MeasureResult => ({
      ...res,
      symbol,
      perF: rows.map((n, i) => ({
        fUsdt: [1_000, 2_000, 5_000, 10_000, 20_000, 50_000, 100_000][i]!,
        rows: n,
        estCompressedMb: 0,
      })),
    });
    const d = decideMinNotional(
      [
        fake('BTCUSDT', [900_000, 400_000, 200_000, 100_000, 50_000, 10_000, 1_000]),
        fake('ETHUSDT', [100_000, 50_000, 20_000, 5_000, 1_000, 100, 10]),
      ],
      {
        compressedRowBytes: 70,
      },
    );
    // 15 MB je Symbol: BTC (200 000 + 8 640) · 70 B = 13,9 MB → 5 000 USDT; ETH 1 000 USDT
    expect(d.perSymbol.map((x) => [x.symbol, x.fUsdt])).toEqual([
      ['BTCUSDT', 5_000],
      ['ETHUSDT', 1_000],
    ]);
    expect(d.fits).toBe(true);
  });
});

describe('Wächter der Regelversion', () => {
  it('eingefrorener Ergebnis-Hash für rv 1 (ändert sich die Ausgabe, muss REFILL_RULE_VERSION steigen)', async () => {
    const { createHash } = await import('node:crypto');
    const { REFILL_RULE_VERSION } = await import('../src/refill/index.ts');
    const ev = randomScript(42, 90_000);
    const r = run(ev, cfg({ minNotional: 5e7, probes: true, dayEnd: D0 + 120_000 }), D0 + 400_000);
    const h = createHash('sha256').update(JSON.stringify(r)).digest('hex').slice(0, 16);
    expect(REFILL_RULE_VERSION).toBe(1);
    // Neu eingefroren 2026-12-07 (Review-Korrekturen vor jedem Rollout, rv bleibt 1, da noch nichts gespeichert
    // ist): neue Felder v_first/cov_*, Kennzeichen *_PARTIAL/SAMPLED_BELOW_F/LOOKBACK_SHORT, Stichprobe unter F,
    // Band/Zeile mit früheren Trades gleichen T, V0 = V1 = 0 → nicht klassifizierbar
    // 2026-12-07 (Nachreview N2): nur der neue Zähler stats.pastGaps kam hinzu; ohne ihn ergibt dieselbe Ausgabe
    // weiter 3cc9e2cbcf066408 (geprüft) – Episoden, Stichproben, Stunden und Lücken unverändert
    expect(h).toBe('850740b5e3ceb5ee');
  });
});

describe('LogHist (Messlauf mit konstantem Speicher)', () => {
  it('Quantile innerhalb 1,1 % der exakten, Nullen exakt', async () => {
    const { LogHist, quantiles } = await import('../src/refill/index.ts');
    const rnd = mulberry(3);
    const xs = Array.from({ length: 20_000 }, () => (rnd() < 0.2 ? 0 : Math.exp(rnd() * 12)));
    const h = new LogHist();
    for (const x of xs) h.add(x);
    const a = h.quantiles()!;
    const b = quantiles(xs)!;
    for (const k of ['p10', 'p25', 'p50', 'p75', 'p90', 'p95', 'p99']) {
      if (b[k] === 0) expect(a[k]).toBe(0);
      else expect(Math.abs(a[k]! / b[k]! - 1)).toBeLessThan(0.012);
    }
    expect(a.n).toBe(20_000);
  });
});

describe('Korrekturen nach Review (H1–H3, L1, L3, L4)', () => {
  it('H1: Coverage bei t0/t1 als Ticks zu P; Tiefe, Band, Zeile über die bekannte Grenze → Kennzeichen', async () => {
    const { WindowedBook } = await import('../src/book/index.ts');
    void WindowedBook;
    // Angebote nur bis BA + 3 Ticks vollständig bekannt: P = BA liegt drin, Band (BA … BA + 2) auch,
    // Zeile und ±10 Bp (≈ 900 Ticks) nicht
    const cov = { bidLo: 0, askHi: BA + 3 * TICK };
    const s = new Script().reset(D0, baseLevels(50), false, cov).pulse(D0 + 50, T0 + 40_000);
    s.buy(T0, BA, 5);
    const [e] = at(one(s, { minNotional: 0 }).episodes, BA);
    expect([e!.covLo0, e!.covHi0, e!.covLo1, e!.covHi1]).toEqual([
      -((BA - 8_910_000) / TICK),
      3,
      -((BA - 8_910_000) / TICK),
      3,
    ]);
    expect(e!.flags & FLAG.COVERAGE_OUT).toBe(0);
    expect(e!.flags & FLAG.BAND_PARTIAL).toBe(0);
    expect(e!.flags & (FLAG.ROW_PARTIAL | FLAG.DEPTH0_PARTIAL | FLAG.DEPTH1_PARTIAL)).toBe(
      FLAG.ROW_PARTIAL | FLAG.DEPTH0_PARTIAL | FLAG.DEPTH1_PARTIAL,
    );
    // Band reicht über die Grenze: P = BA + 2 → Band bis BA + 4
    const s2 = new Script().reset(D0, baseLevels(50), false, cov).pulse(D0 + 50, T0 + 40_000);
    s2.buy(T0, BA + 2 * TICK, 5);
    const [e2] = at(one(s2, { minNotional: 0 }).episodes, BA + 2 * TICK);
    expect(e2!.flags & FLAG.BAND_PARTIAL).toBe(FLAG.BAND_PARTIAL);
    expect(e2!.covHi0).toBe(1);
    // voll bekannt: keine Teil-Kennzeichen
    const s3 = new Script().reset(D0, baseLevels(50)).pulse(D0 + 50, T0 + 40_000);
    s3.buy(T0, BA, 5);
    const [e3] = at(one(s3, { minNotional: 0 }).episodes, BA);
    expect(e3!.flags & (FLAG.BAND_PARTIAL | FLAG.ROW_PARTIAL)).toBe(0);
  });

  it('H2: v_first = Stand nach der ersten Nachricht ab t0 (N′ ableitbar)', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, T0 + 40_000);
    // Neuanlage 10 im Takt des Trades, Käufer nehmen 6, danach 54
    s.msg(T0, [ask(BA, 60)])
      .buy(T0, BA, 6)
      .msg(T0 + 100, [ask(BA, 54)]);
    const [e] = at(one(s, { minNotional: 0 }).episodes, BA);
    expect([e!.v0, e!.vFirst, e!.v1[RULE.V1_STD]]).toEqual([50, 60, 54]);
    // N = G − (V0 − V1) = 6 − (−4) = 10; N′ = G − (max(V0, v_first) − V1) = 6 − 6 = 0
    expect(derive(e!.g, e!.v0!, 54).n).toBe(10);
    expect(Math.max(0, e!.g - (Math.max(e!.v0!, e!.vFirst!) - 54))).toBe(0);
  });

  it('H3: Stichprobe unter F reproduzierbar, gekennzeichnet, in den Stundenzählern getrennt', () => {
    const ev = randomScript(5, 120_000);
    const a = run(ev, cfg({ minNotional: 5e8 }), D0 + 400_000);
    const sampled = a.episodes.filter((e) => e.flags & FLAG.SAMPLED_BELOW_F);
    const stored = a.episodes.filter((e) => !(e.flags & FLAG.SAMPLED_BELOW_F));
    expect(sampled.length).toBeGreaterThan(0);
    for (const e of sampled) {
      expect(e.g * e.px).toBeLessThan(5e8);
      expect(sampledBelowF(1, e.t0, e.side, e.px)).toBe(true);
      expect(e.v0).not.toBeNull();
    }
    for (const e of stored) expect(e.g * e.px).toBeGreaterThanOrEqual(5e8);
    const hs = a.res.hours;
    expect(hs.reduce((x, h) => x + h.nSampled, 0)).toBe(sampled.length);
    expect(hs.reduce((x, h) => x + h.nStored, 0)).toBe(stored.length);
    // Anteil ≈ 1/32 der Episoden unter F (kleine Stichprobe: weite Grenzen; Gleichverteilung des Hashs gesondert)
    const below = hs.reduce((x, h) => x + h.nAll - h.nStored, 0);
    expect(sampled.length / below).toBeGreaterThan(1 / 100);
    expect(sampled.length / below).toBeLessThan(1 / 10);
    let k = 0;
    for (let i = 0; i < 64_000; i++)
      if (sampledBelowF(1, D0 + i * 137, 1 + (i % 2), BA + (i % 7) * TICK)) k++;
    expect(Math.abs(k / 2_000 - 1)).toBeLessThan(0.06);
    // gleiche Auswahl bei anderer Stückelung
    const b = run(ev, cfg({ minNotional: 5e8 }), D0 + 400_000, mulberry(9));
    expect(JSON.stringify(b.episodes)).toBe(JSON.stringify(a.episodes));
  });

  it('L1: Band/Zeile enthalten Trades gleichen T, die vor dem Entstehen der Episode kamen', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, T0 + 40_000);
    // Fegen nach unten in der Reihenfolge der aggIds: erst BA + 1, dann BA (Episode bei BA entsteht später)
    s.buy(T0, BA + TICK, 20).buy(T0, BA, 50);
    const [e] = at(one(s, { minNotional: 0 }).episodes, BA);
    expect([e!.g, e!.gBand, e!.gRow]).toEqual([50, 70, 70]);
  });

  it('L3: V0 = V1 = 0 ist nicht „Wand hält", sondern nicht klassifizierbar', () => {
    const b = { px: 100, v1: [null, null, 0, null, null], xmax: [0, 0, 0, 0] };
    expect(classify({ ...b, g: 5, v0: 0 }, 0)).toBe(CLS.NONE);
  });

  it('Unabhängigkeit vom Startpunkt: Tag D gleich, ob ab D − 35 min oder ab Datenbeginn gerechnet', async () => {
    const { WindowedBook } = await import('../src/book/index.ts');
    const ev = randomScript(17, 3 * 3_600_000);
    const day = { dayStart: D0 + 2 * 3_600_000, dayEnd: D0 + 3 * 3_600_000, probes: true };
    const full = run(ev, cfg({ minNotional: 5e7, ...day }), D0 + 3 * 3_600_000 + 200_000);
    // Stand bei S aus den Nachrichten nachbauen, dann nur ab S einspeisen
    const S = day.dayStart - 35 * 60_000;
    const wb = new WindowedBook();
    let lastT = 0;
    let lastU = 0;
    const tail: typeof ev = [];
    for (const x of ev) {
      if ('b' in x && x.b.k === 'reset') wb.load(x.b.snap);
      else if ('b' in x && x.b.k === 'msg' && x.b.m.T < S) {
        wb.apply(x.b.m);
        lastT = x.b.m.T;
        lastU = x.b.m.u;
      } else if (('b' in x && x.b.k === 'msg') || ('t' in x && x.t.T >= S)) tail.push(x);
    }
    const snap = wb.snapshot(lastT, lastU, { bidLo: 0, askHi: Number.MAX_SAFE_INTEGER });
    const late = run(
      [{ b: { k: 'reset', snap, gap: false } }, ...tail],
      cfg({ minNotional: 5e7, ...day }),
      D0 + 3 * 3_600_000 + 200_000,
    );
    expect(full.episodes.length).toBeGreaterThan(100);
    expect(JSON.stringify(late.episodes)).toBe(JSON.stringify(full.episodes));
    expect(JSON.stringify(late.probes)).toBe(JSON.stringify(full.probes));
    expect(JSON.stringify(late.res.hours)).toBe(JSON.stringify(full.res.hours));
  });
});

describe('Nachreview (N2, N4)', () => {
  it('N4: mergeEpisodes verweigert Zeilen der Stichprobe unter F (sonst G doppelt)', () => {
    const r = { t0: 0, tLast: 10, g: 5, v0: 1, v1: [null, null, 1, null, null], gSmallBetween: 0 };
    expect(() => mergeEpisodes([r, { ...r, t0: 2_000, flags: FLAG.SAMPLED_BELOW_F }])).toThrow(
      /SAMPLED_BELOW_F/,
    );
    expect(mergeEpisodes([r, { ...r, t0: 2_000, flags: FLAG.GAP_BOOK }]).g).toBe(10);
  });

  it('N2: nachträglich gemeldete Lücke zählt als pastGaps, nicht als lateEvents', () => {
    const s = new Script().reset(D0, lv(50)).pulse(D0 + 50, T0 + 40_000);
    s.buy(T0, BA, 5);
    const ev: In[] = [...s.build()];
    // Lücke mit Beginn in der Vergangenheit, eingeordnet nach T0 + 20 s (wie eine abweichende Probe)
    const i = ev.findIndex((x) => 'b' in x && x.b.k === 'msg' && x.b.m.T >= T0 + 20_000);
    ev.splice(i, 0, {
      b: { k: 'gap', from: T0 - 10_000, to: T0 + 20_000, reason: 'snapshot_mismatch', book: true },
    });
    // Einordnung bei from (< aktueller Stand) – im Merger nach Klammerung; direkt in die Engine
    const eps: EpisodeRow[] = [];
    const eng = new RefillEngine(cfg({ minNotional: 0 }), {
      episode: (r) => eps.push(r),
      probe: () => {},
    });
    for (const x of ev)
      if ('b' in x) eng.book(x.b);
      else eng.trade(x.t);
    const res = eng.finish(END);
    expect([res.stats.pastGaps, res.stats.lateEvents]).toEqual([1, 0]);
    expect(at(eps, BA)[0]!.flags & FLAG.GAP_BOOK).toBe(FLAG.GAP_BOOK);
  });
});
