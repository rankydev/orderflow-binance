// Kalibrierung R2 (packages/core/src/refill/calib.ts): Ereignisbildung, Preisverlauf, Zielgröße (symmetrisch um den
// Preis bei Messbeginn), Kontrollen, Entclusterung, Bootstrap, Auswahl- und Entscheidungsregel – mit den Randfällen
// der Präregistrierung (docs/REFILL-KALIBRIERUNG.md), dem durchgerechneten Beispiel §10 und einem Placebo-Test.
import { describe, expect, it } from 'vitest';
import {
  addOutcome,
  blockOf,
  blocksOfDays,
  bootstrap,
  buildEvents,
  BusyIndex,
  CALIB,
  CALIB_FOLLOWUP_DAYS,
  CALIB_GRID,
  CALIB_TEST_DAYS,
  CALIB_TUNE_DAYS,
  calibCells,
  compare,
  consistentSymDays,
  decide,
  decisionTime,
  Declusterer,
  drawControlB,
  emptyTally,
  eventContext,
  eventsOfDay,
  excursionBeyond,
  firstPassage,
  FLAG,
  holdRate,
  minConsistent,
  moveDistance,
  newCellTallies,
  rng32,
  roleIn,
  SecondBars,
  selectCell,
  seedOf,
  sizeStratum,
  spanUnits,
  startOffset,
  tallyA,
  tallyEvent,
  tallyPairB,
  type BootResult,
  type CalibCell,
  type CalibEpisode,
  type CalibEvent,
  type CellSummary,
  type Comparison,
  type Outcome,
} from '../src/refill/index.ts';

const D = Date.UTC(2026, 11, 3);
const P = 9_000_000; // 90 000,00 USDT in price_unit 0,01
const TICK = 10;

function ep(o: Partial<CalibEpisode> & { t0: number; px: number }): CalibEpisode {
  return {
    tLast: o.t0 + 500,
    side: 1,
    g: 100,
    v0: 50,
    v1: 40,
    x10: 0,
    nTrades: 3,
    flags: 0,
    ...o,
  };
}

describe('Zellenraster und Tage', () => {
  it('24 Zellen, eindeutige Kennungen', () => {
    const c = calibCells();
    expect(c).toHaveLength(
      CALIB_GRID.sizeRel.length *
        CALIB_GRID.v0Share.length *
        CALIB_GRID.nK.length *
        CALIB_GRID.xAtr.length,
    );
    expect(new Set(c.map((x) => x.id)).size).toBe(c.length);
  });
  it('Einstell-, Prüf- und Nachmessungstage getrennt; 3.12./6.12. sind Einstelltage; Nachmessung 8.–21.12. lückenlos', () => {
    const tune = new Set<string>(CALIB_TUNE_DAYS);
    for (const d of [...CALIB_TEST_DAYS, ...CALIB_FOLLOWUP_DAYS]) expect(tune.has(d)).toBe(false);
    for (const d of CALIB_FOLLOWUP_DAYS)
      expect((CALIB_TEST_DAYS as readonly string[]).includes(d)).toBe(false);
    expect(tune.has('2026-12-03') && tune.has('2026-12-06')).toBe(true);
    expect(CALIB_FOLLOWUP_DAYS).toHaveLength(14);
    expect(CALIB_FOLLOWUP_DAYS[0]).toBe('2026-12-08');
    expect(CALIB_FOLLOWUP_DAYS.at(-1)).toBe('2026-12-21');
  });
});

describe('Ereignisbildung', () => {
  it('fasst benachbarte Stufen und kurz aufeinanderfolgende Episoden derselben Seite zusammen', () => {
    const evs = buildEvents([
      ep({ t0: D + 1000, px: P, g: 100, v0: 50, v1: 40 }), // N = 90
      ep({ t0: D + 5000, px: P - TICK, g: 300, v0: 20, v1: 0 }), // N = 280, neue Stufe
      ep({ t0: D + 20_000, px: P, g: 50, v0: 40, v1: 60 }), // N = 70, Stufe schon gezählt
    ]);
    expect(evs).toHaveLength(1);
    const e = evs[0]!;
    expect(e).toMatchObject({
      nEp: 3,
      g: 450,
      n: 440,
      v0: 70,
      pCore: P - TICK,
      pMin: P - TICK,
      pMax: P,
    });
    expect(decisionTime(e)).toBe(D + 20_500 + 30_000 + 61_000);
  });

  it('N je Episode wird bei 0 abgeschnitten', () => {
    const [e] = buildEvents([
      ep({ t0: D, px: P, g: 10, v0: 100, v1: 0 }),
      ep({ t0: D + 1000, px: P, g: 10, v0: 0, v1: 5 }),
    ]);
    expect(e!.n).toBe(15);
  });

  it('trennt bei Pause > 30 s, Breite > 2 Bp und nach Seite; keine Höchstdauer', () => {
    const span = spanUnits(P);
    expect(span).toBe(1800);
    const evs = buildEvents([
      ep({ t0: D, px: P }),
      ep({ t0: D + 500 + CALIB.GAP_MS + 1, px: P }),
      ep({ t0: D + 500 + CALIB.GAP_MS + 2, px: P + span + TICK }),
      ep({ t0: D + 500 + CALIB.GAP_MS + 3, px: P, side: 2 }),
    ]);
    expect(evs).toHaveLength(4);
    expect(
      buildEvents([ep({ t0: D, px: P }), ep({ t0: D + 500 + CALIB.GAP_MS, px: P })]),
    ).toHaveLength(1);
    // Angriffe alle 20 s über eine Stunde: ein Ereignis, Erkennung erst nach dem letzten (nie mitten im Angriff)
    const long: CalibEpisode[] = [];
    for (let t = 0; t <= 3_600_000; t += 20_000) long.push(ep({ t0: D + t, px: P }));
    const l = buildEvents(long);
    expect(l).toHaveLength(1);
    expect(decisionTime(l[0]!)).toBe(D + 3_600_000 + 500 + 91_000);
  });

  it('eine ungültige Episode macht das ganze Ereignis ungültig', () => {
    for (const bad of [
      { flags: FLAG.GAP_BOOK },
      { flags: FLAG.COVERAGE_OUT },
      { flags: FLAG.TAIL_OPEN },
      { v1: null },
      { v0: null },
    ]) {
      const [e] = buildEvents([ep({ t0: D, px: P }), ep({ t0: D + 2000, px: P + TICK, ...bad })]);
      expect(e!.invalid).toBe(true);
    }
    expect(
      buildEvents([ep({ t0: D, px: P, flags: FLAG.SPLIT | FLAG.AGE_CENSORED })])[0]!.invalid,
    ).toBe(false);
  });

  it('verlangt nach t0 sortierte Eingabe; wählt bei mehreren offenen das mit dem spätesten t_last', () => {
    expect(() => buildEvents([ep({ t0: D + 10, px: P }), ep({ t0: D, px: P })])).toThrow(
      /sortiert/,
    );
    const span = spanUnits(P);
    const evs = buildEvents([
      ep({ t0: D, px: P, tLast: D + 100 }),
      ep({ t0: D + 1000, px: P + span + TICK, tLast: D + 3000 }),
      ep({ t0: D + 4000, px: P + span / 2 }),
    ]);
    expect(evs.find((e) => e.pMin === P)!.nEp).toBe(1);
    expect(evs.find((e) => e.pMax === P + span + TICK)!.nEp).toBe(2);
  });
});

describe('Tagesgrenzen', () => {
  const day1 = D + 86_400_000;
  const mk = (t: number) => buildEvents([ep({ t0: t, px: P })])[0]!;
  it('andere Tage, ohne Vortag die ersten 30 s, Messfenster über Mitternacht', () => {
    const late = day1 - 91_500 - 3_600_000; // Erkennung + 60 min genau am Tagesende
    const evs = [
      mk(D - 5000),
      mk(D + 1000),
      mk(D + 60_000),
      mk(late),
      mk(late + 1),
      mk(day1 + 1000),
    ];
    const a = eventsOfDay(evs, D, day1, true);
    expect(a.events.map((e) => e.tFirst)).toEqual([D + 1000, D + 60_000, late]);
    expect(a).toMatchObject({ otherDay: 2, boundary: 0, windowEnd: 1 });
    const b = eventsOfDay(evs, D, day1, false);
    expect(b.boundary).toBe(1);
    expect(b.events.map((e) => e.tFirst)).toEqual([D + 60_000, late]);
  });
  it('ein Ereignis über Mitternacht gehört zum Tag seiner ersten Episode', () => {
    const evs = buildEvents([ep({ t0: day1 - 2000, px: P }), ep({ t0: day1 + 10_000, px: P })]);
    expect(evs).toHaveLength(1);
    expect(eventsOfDay(evs, day1, day1 + 86_400_000, true).events).toHaveLength(0);
  });
});

describe('Sekunden-Preisverlauf', () => {
  it('Bereichsabfragen stimmen mit der direkten Rechnung überein', () => {
    const b = new SecondBars(D, D + 5_000_000);
    b.markAvailable(D, D + 5_000_000);
    const rnd = rng32(7);
    for (let i = 0; i < 5000; i++)
      if (rnd() < 0.7) b.add(D + i * 1000 + 5, Math.floor(rnd() * 1000), 1);
    b.finish();
    for (let k = 0; k < 300; k++) {
      const a = Math.floor(rnd() * 5000);
      const c = Math.min(4999, a + Math.floor(rnd() * 800));
      const thr = Math.floor(rnd() * 1000);
      let fh = -1;
      let fl = -1;
      let mx = -Infinity;
      let mn = Infinity;
      for (let i = a; i <= c; i++) {
        if (fh < 0 && b.hi[i]! >= thr) fh = i;
        if (fl < 0 && b.lo[i]! <= thr) fl = i;
        mx = Math.max(mx, b.hi[i]!);
        mn = Math.min(mn, b.lo[i]!);
      }
      expect(b.firstHiAtLeast(a, c, thr)).toBe(fh);
      expect(b.firstLoAtMost(a, c, thr)).toBe(fl);
      expect(b.rangeMax(a, c)).toBe(mx);
      expect(b.rangeMin(a, c)).toBe(mn);
    }
  });
  it('letzter Preis wird vorwärts aufgefüllt', () => {
    const b = new SecondBars(D, D + 10_000);
    b.markAvailable(D, D + 10_000);
    b.add(D + 2100, 5, 1);
    b.add(D + 2900, 7, 1);
    b.finish();
    expect(Number.isNaN(b.priceAt(D + 1000))).toBe(true);
    expect(b.priceAt(D + 2000)).toBe(7);
    expect(b.priceAt(D + 8000)).toBe(7);
  });
  it('ATR und Volumen nur mit voller Abdeckung und genug Minuten mit Handel', () => {
    const from = D - 7_200_000;
    const b = new SecondBars(from, D + 3_600_000);
    b.markAvailable(from, D + 3_600_000);
    for (let t = from; t < D + 3_600_000; t += 30_000) {
      b.add(t, P, 1);
      b.add(t + 1000, P + 100, 1);
    }
    b.finish();
    expect(b.atrBefore(D, 60, 30)).toBe(100);
    expect(b.volumeBefore(D, 3_600_000)).toBe((120 * 2 * (P + P + 100)) / 2);
    expect(b.atrBefore(from + 30 * 60_000, 60, 30)).toBeNull();
    const h = new SecondBars(from, D);
    h.markAvailable(from, D - 1_800_000);
    for (let t = from; t < D; t += 10_000) h.add(t, P, 1);
    h.finish();
    expect(h.atrBefore(D, 60, 30)).toBeNull();
    expect(h.volumeBefore(D, 3_600_000)).toBeNull();
  });
});

describe('Zielgröße: symmetrisch um den Preis bei Messbeginn', () => {
  const H = 300_000;
  function path(
    moves: [number, number][],
    avail: [number, number] = [D, D + 7_200_000],
  ): SecondBars {
    const b = new SecondBars(D, D + 7_200_000);
    b.markAvailable(avail[0], avail[1]);
    for (const [t, p] of moves) b.add(t, p, 1);
    b.finish();
    return b;
  }
  it('Halt/Durchbruch ab S, je Seite; der Abstand zur Stufe spielt keine Rolle', () => {
    const up = path([
      [D + 10_000, P + 500],
      [D + 20_000, P + 950],
    ]);
    expect(firstPassage(up, 1, D + 10_000, H, 400)).toBe('hold');
    expect(firstPassage(up, 2, D + 10_000, H, 400)).toBe('break');
    expect(firstPassage(up, 1, D + 10_000, H, 500)).toBe('open');
    const dn = path([
      [D + 10_000, P + 500],
      [D + 20_000, P + 50],
    ]);
    expect(firstPassage(dn, 1, D + 10_000, H, 400)).toBe('break');
    expect(firstPassage(dn, 2, D + 10_000, H, 400)).toBe('hold');
  });
  it('was zuerst kommt zählt; gleichzeitig zählt halb', () => {
    const b = path([
      [D, P],
      [D + 10_000, P - 500],
      [D + 20_000, P + 500],
    ]);
    expect(firstPassage(b, 1, D, H, 400)).toBe('break');
    const t = path([
      [D, P],
      [D + 10_000, P - 500],
      [D + 10_400, P + 500],
    ]);
    expect(firstPassage(t, 1, D, H, 400)).toBe('tie');
    const x = emptyTally();
    for (const o of ['tie', 'hold', 'open'] as Outcome[]) addOutcome(x, o);
    expect(holdRate(x)).toBe(0.75);
  });
  it('Startsekunde zählt nicht; Treffer nach dem Horizont → offen', () => {
    const b = path([
      [D, P],
      [D + 400, P + 500],
      [D + H + 2000, P + 2000],
    ]);
    expect(firstPassage(b, 1, D, H, 400)).toBe('open');
  });
  it('Datenende, fehlende Datei oder kein Preis bei Messbeginn → nodata', () => {
    const end = path([[D, P]], [D, D + 200_000]);
    expect(firstPassage(end, 1, D, H, 400)).toBe('nodata');
    const hole = new SecondBars(D, D + 7_200_000);
    hole.markAvailable(D, D + 100_000);
    hole.markAvailable(D + 150_000, D + 7_200_000);
    hole.add(D, P, 1);
    hole.finish();
    expect(firstPassage(hole, 1, D, H, 400)).toBe('nodata');
    const none = path([[D + 50_000, P]]);
    expect(firstPassage(none, 1, D, H, 400)).toBe('nodata');
  });
  it('Ausschlag, Betrag d, Startabstand', () => {
    const b = path([
      [D + 1000, P - 300],
      [D + 2000, P + 900],
    ]);
    expect(excursionBeyond(b, 1, P, D, D + 5000)).toBe(300);
    expect(excursionBeyond(b, 2, P, D, D + 5000)).toBe(900);
    expect(moveDistance(100, 60_000, TICK)).toBe(50);
    expect(moveDistance(1, 60_000, TICK)).toBe(CALIB.D_MIN_TICKS * TICK);
    expect(startOffset(b, 1, P, D + 3000, 300)).toBe(3);
    expect(startOffset(b, 2, P, D + 3000, 300)).toBe(-3);
  });
});

describe('Rollen, Entclusterung, Kontrolle B', () => {
  const cell: CalibCell = { id: 't', sizeRel: 1e-4, v0Share: 0.1, nK: 1, xAtr: 0.5 };
  const base = (o: Partial<CalibEvent>): CalibEvent => ({
    ...buildEvents([ep({ t0: D, px: P })])[0]!,
    ...o,
  });
  const ctx = { atr: 1000, vol: 1e12, exc: 0 };
  it('Ereignis und Kontrolle A verlangen beide G ≥ V0', () => {
    expect(roleIn(base({ g: 100, notional: 1e9, v0: 50, n: 60 }), ctx, cell)).toBe('event');
    expect(roleIn(base({ g: 100, notional: 1e9, v0: 50, n: 10 }), ctx, cell)).toBe('ctrlA');
    expect(roleIn(base({ g: 100, notional: 1e9, v0: 50, n: 30 }), ctx, cell)).toBeNull();
    expect(roleIn(base({ g: 40, notional: 1e9, v0: 50, n: 0 }), ctx, cell)).toBeNull();
    expect(roleIn(base({ g: 40, notional: 1e9, v0: 50, n: 60 }), ctx, cell)).toBeNull();
    expect(roleIn(base({ g: 100, notional: 1e7, v0: 50, n: 60 }), ctx, cell)).toBeNull();
    expect(roleIn(base({ g: 100, notional: 1e9, v0: 5, n: 60 }), ctx, cell)).toBeNull();
    expect(
      roleIn(base({ g: 100, notional: 1e9, v0: 50, n: 60 }), { ...ctx, exc: 600 }, cell),
    ).toBeNull();
    expect(roleIn(base({ notional: 1e9, v0: 50, n: 60, invalid: true }), ctx, cell)).toBeNull();
  });
  it('Größenklasse', () => {
    expect(sizeStratum(10_000 * 1e5, 1e5)).toBe(0);
    expect(sizeStratum(40_000 * 1e5, 1e5)).toBe(2);
  });
  it('Entclusterung: je Schlüssel und Horizont höchstens ein Fall je Horizontlänge, der erste gewinnt', () => {
    const d = new Declusterer();
    expect(d.take('BTC|ev', D, 900_000)).toBe(true);
    expect(d.take('BTC|ev', D + 899_999, 900_000)).toBe(false);
    expect(d.take('BTC|ev', D + 899_999, 300_000)).toBe(true);
    expect(d.take('BTC|a', D + 1, 900_000)).toBe(true);
    expect(d.take('BTC|ev', D + 900_000, 900_000)).toBe(true);
  });

  function walk(from: number, to: number, p0 = P): SecondBars {
    const bars = new SecondBars(from, to);
    bars.markAvailable(from, to);
    for (let t = from; t < to; t += 1000) {
      bars.add(t, p0 - 100, 1);
      bars.add(t + 1, p0 + 100, 1);
    }
    bars.finish();
    return bars;
  }
  it('Kontrolle B: deterministisch, ohne Überschneidung der Messfenster, im Tag, nicht in belegten Fenstern', () => {
    const bars = walk(D - 3_600_000 - 600_000, D + 86_400_000);
    const tF = D + 12 * 3_600_000;
    const ev = base({ tFirst: tF, tLast: tF + 1000, pCore: P, pMin: P, pMax: P });
    expect(eventContext(bars, ev).atr).toBe(200);
    const busy = new BusyIndex([ev]);
    const seed = seedOf(1, ev.tFirst, ev.side, ev.pCore);
    const bounds = { from: D, to: D + 86_400_000 };
    const a = drawControlB(bars, ev, cell, busy, seed, bounds);
    expect(a).toEqual(drawControlB(bars, ev, cell, busy, seed, bounds));
    expect(a).toHaveLength(CALIB.B_PER_EVENT);
    const evDec = decisionTime(ev);
    for (const d of a) {
      expect(d.tDec - d.tau).toBe(evDec - ev.tFirst);
      expect(d.tDec + 3_600_000 <= ev.tFirst || d.tau >= evDec + 3_600_000).toBe(true);
      expect(Math.abs(d.tau - tF)).toBeLessThanOrEqual(CALIB.B_WINDOW_MS);
    }
    expect(drawControlB(bars, { ...ev, pCore: P + 5000 }, cell, busy, seed, bounds)).toEqual([]);
    const wide = base({ tFirst: D, tLast: D + 86_000_000, pMin: P, pMax: P });
    expect(drawControlB(bars, ev, cell, new BusyIndex([wide]), seed, bounds)).toEqual([]);
    expect(
      drawControlB(
        bars,
        ev,
        cell,
        new BusyIndex([], [{ from: D, to: D + 86_400_000 }]),
        seed,
        bounds,
      ),
    ).toEqual([]);
    const evLate = base({
      tFirst: D + 86_400_000 - 1_800_000,
      tLast: D + 86_400_000 - 1_799_000,
      pCore: P,
      pMin: P,
      pMax: P,
    });
    for (const d of drawControlB(bars, evLate, cell, busy, seed, bounds))
      expect(d.tDec + 3_600_000).toBeLessThanOrEqual(bounds.to);
  });
  it('Kontrolle B auf der Ask-Seite und Ablehnung über den Ausschlag', () => {
    const bars = walk(D - 4_200_000, D + 86_400_000);
    const tF = D + 12 * 3_600_000;
    const ask = base({ side: 2, tFirst: tF, tLast: tF + 1000, pCore: P, pMin: P, pMax: P });
    const seed = seedOf(1, tF, 2, P);
    const bounds = { from: D, to: D + 86_400_000 };
    expect(drawControlB(bars, ask, cell, new BusyIndex([ask]), seed, bounds)).toHaveLength(3);
    const strict = { ...cell, xAtr: 0.25 }; // Ausschlag 100 > 0,25 · ATR 200
    expect(drawControlB(bars, ask, strict, new BusyIndex([ask]), seed, bounds)).toEqual([]);
  });
});

describe('Vergleich, Bootstrap, Konsistenz', () => {
  it('Kontrolle A wird auf die Schichten der Ereignisse standardisiert', () => {
    const c = newCellTallies();
    for (let i = 0; i < 8; i++) tallyEvent(c, 'b', 'x', 'hold');
    for (let i = 0; i < 2; i++) tallyEvent(c, 'b', 'x', 'break');
    tallyA(c, 'b', 'x', 'hold');
    tallyA(c, 'b', 'x', 'break');
    for (let i = 0; i < 50; i++) tallyA(c, 'b', 'y', 'break');
    tallyEvent(c, 'b', 'z', 'break');
    const r = compare(c, ['b']);
    expect(r.rateA).toBe(0.5);
    expect(r.deltaA).toBeCloseTo(0.3);
    expect(r.evNoA).toBe(1);
  });
  it('Kontrolle B gepaart: nur entschiedene Paare, Gewicht über die entschiedenen Ziehungen', () => {
    const c = newCellTallies();
    expect(tallyPairB(c, 'b', 'x', 'open', ['hold'])).toBe(false);
    expect(tallyPairB(c, 'b', 'x', 'break', ['open', 'nodata'])).toBe(false);
    expect(tallyPairB(c, 'b', 'x', 'break', ['hold', 'open', 'break'])).toBe(true);
    const r = compare(c, ['b']);
    expect(r.nEvB).toBe(1);
    expect(r.rateB).toBeCloseTo(0.5);
    expect(r.deltaB).toBeCloseTo(-0.5);
  });
  it('Bootstrap deterministisch; nicht bestimmbares Δ zählt −1; feste Blöcke', () => {
    const c = newCellTallies();
    const blocks = blocksOfDays(['2026-12-02', '2026-12-04']);
    expect(blocks).toHaveLength(12);
    for (const blk of blocks)
      for (let i = 0; i < 10; i++) {
        tallyEvent(c, blk, 's', i < 7 ? 'hold' : 'break');
        tallyA(c, blk, 's', i < 5 ? 'hold' : 'break');
        tallyPairB(c, blk, 's', i < 7 ? 'hold' : 'break', [i < 5 ? 'hold' : 'break']);
      }
    const a = bootstrap(c, blocks, 300);
    expect(a).toEqual(bootstrap(c, blocks, 300));
    expect(a.deltaA![0]).toBeCloseTo(0.2);
    const one = newCellTallies();
    tallyEvent(one, '2026-12-02#0', 's', 'hold');
    tallyA(one, '2026-12-02#0', 's', 'break');
    expect(bootstrap(one, blocks, 300).deltaA![0]).toBe(-1);
    expect(blockOf(D + 86_400_000 - 1)).toBe('2026-12-03#5');
  });
  it('Konsistenz je Symbol-Tag; Mindestzahl ⌈¾ n⌉', () => {
    const c = newCellTallies();
    const sd = [
      { symbol: 'BTCUSDT', day: '2026-12-02' },
      { symbol: 'ETHUSDT', day: '2026-12-02' },
    ];
    tallyEvent(c, '2026-12-02#1', 'BTCUSDT|1|3', 'hold');
    tallyA(c, '2026-12-02#1', 'BTCUSDT|1|3', 'break');
    tallyPairB(c, '2026-12-02#1', 'BTCUSDT|1|3', 'hold', ['break']);
    tallyEvent(c, '2026-12-02#1', 'ETHUSDT|1|3', 'break');
    tallyA(c, '2026-12-02#1', 'ETHUSDT|1|3', 'hold');
    expect(consistentSymDays(c, sd).positive).toBe(1);
    expect(minConsistent(8)).toBe(6);
    expect(minConsistent(28)).toBe(21);
    expect(minConsistent(4)).toBe(3);
  });
});

// ---------------------------------------------------------------- Auswahl und Entscheidung je Bedingung

function cmp(dA: number | null, dB: number | null, n = 1000): Comparison {
  return {
    nEvents: n,
    nA: n,
    nEvB: n,
    rateEv: 0.6,
    rateA: dA === null ? null : 0.6 - dA,
    rateB: dB === null ? null : 0.6 - dB,
    deltaA: dA,
    deltaB: dB,
    evNoA: 0,
    open: { ev: 0, a: 0 },
    ties: { ev: 0, a: 0 },
  };
}
function boot(dA: number, dB: number, lo: number, n = 1000): BootResult {
  return {
    point: cmp(dA, dB, n),
    deltaA: [lo, dA + 0.05],
    deltaB: [lo, dB + 0.05],
    blocks: 24,
    reps: 10,
  };
}
const ok3 = () => [boot(0.08, 0.08, 0.02), boot(0.08, 0.08, 0.02), boot(0.08, 0.08, 0.02)];
function summ(o: Partial<CellSummary> = {}): CellSummary {
  return {
    cell: calibCells()[0]!,
    boot: ok3(),
    eventsPerSymDay: 40,
    markersPerSymDay: 100,
    aPerSymDay: 30,
    evBPerSymDay: 30,
    consistent: 8,
    symDays: 8,
    ...o,
  };
}
const good = {
  perSymbol: { BTCUSDT: cmp(0.07, 0.06), ETHUSDT: cmp(0.09, 0.1) },
  leaveOneOut: { '2026-12-02': cmp(0.07, 0.07), '2026-12-04': cmp(0.08, 0.09) },
};
const failed = (x: ReturnType<typeof decide>) => x.checks.filter((c) => !c.ok).map((c) => c.name);
const withPrimary = (b: BootResult) => [boot(0.08, 0.08, 0.02), b, boot(0.08, 0.08, 0.02)];

describe('Auswahl (§7.1)', () => {
  it('Wählbarkeit je Bedingung, Gleichstand → mehr Ereignisse, ≤ 0 → keine Zelle', () => {
    const c = calibCells();
    expect(selectCell([summ()]).cell).not.toBeNull();
    expect(selectCell([summ({ eventsPerSymDay: 19.9 })]).cell).toBeNull();
    expect(selectCell([summ({ markersPerSymDay: 501 })]).cell).toBeNull();
    expect(selectCell([summ({ aPerSymDay: 9.9 })]).cell).toBeNull();
    expect(selectCell([summ({ evBPerSymDay: 9.9 })]).cell).toBeNull();
    expect(selectCell([summ({ consistent: 5 })]).cell).toBeNull();
    const low = boot(0.08, 0.08, 0);
    expect(selectCell([summ({ boot: [low, low, low] })]).reason).toMatch(/≤ 0/);
    const tie = selectCell([summ({ cell: c[0]! }), summ({ cell: c[1]!, eventsPerSymDay: 50 })]);
    expect(tie.cell!.id).toBe(c[1]!.id);
    const hi = boot(0.1, 0.1, 0.04);
    const better = selectCell([summ({ cell: c[0]! }), summ({ cell: c[2]!, boot: [hi, hi, hi] })]);
    expect(better.cell!.id).toBe(c[2]!.id);
  });
});

describe('Entscheidung (§7.2) je Bedingung', () => {
  it('alles erfüllt → Standard', () => {
    expect(decide({ sum: summ(), ...good }).standard).toBe(true);
  });
  it('Anzahl: 160 nötig bei 8 Symbol-Tagen', () => {
    expect(
      failed(decide({ sum: summ({ boot: withPrimary(boot(0.08, 0.08, 0.02, 159)) }), ...good })),
    ).toEqual(['Anzahl']);
    expect(
      decide({ sum: summ({ boot: withPrimary(boot(0.08, 0.08, 0.02, 160)) }), ...good }).standard,
    ).toBe(true);
  });
  it('Abstand 4,9 pp reicht nicht, 5 pp schon', () => {
    expect(
      failed(decide({ sum: summ({ boot: withPrimary(boot(0.049, 0.08, 0.02)) }), ...good })),
    ).toEqual(['Abstand']);
    expect(
      decide({ sum: summ({ boot: withPrimary(boot(0.05, 0.05, 0.02)) }), ...good }).standard,
    ).toBe(true);
  });
  it('Unsicherheit: 5.-Perzentil 0 reicht nicht', () => {
    expect(
      failed(decide({ sum: summ({ boot: withPrimary(boot(0.08, 0.08, 0)) }), ...good })),
    ).toEqual(['Unsicherheit']);
  });
  it('Kontrollen, beide Symbole, Symbol-Tage, ohne einzelnen Tag, Nebenhorizont', () => {
    const fewA: BootResult = { ...boot(0.08, 0.08, 0.02), point: { ...cmp(0.08, 0.08), nA: 79 } };
    expect(failed(decide({ sum: summ({ boot: withPrimary(fewA) }), ...good }))).toEqual([
      'Kontrollen',
    ]);
    expect(
      failed(
        decide({
          sum: summ(),
          ...good,
          perSymbol: { BTCUSDT: cmp(0.07, 0.06), ETHUSDT: cmp(0.09, -0.01) },
        }),
      ),
    ).toEqual(['beide Symbole']);
    expect(failed(decide({ sum: summ({ consistent: 5 }), ...good }))).toEqual(['Symbol-Tage']);
    expect(
      failed(
        decide({ sum: summ(), ...good, leaveOneOut: { a: cmp(0.07, 0.07), b: cmp(0, 0.09) } }),
      ),
    ).toEqual(['ohne einzelnen Tag']);
    const neg = [boot(-0.001, 0.08, 0.02), boot(0.08, 0.08, 0.02), boot(0.08, 0.08, 0.02)];
    expect(failed(decide({ sum: summ({ boot: neg }), ...good }))).toEqual(['Nebenhorizont 5 min']);
  });
});

// ---------------------------------------------------------------- Beispiel §10

describe('durchgerechnetes Beispiel (Dokument §10)', () => {
  it('Ereignis, Zellen, d, Messfenster, Halt', () => {
    const t10 = D + 10 * 3_600_000;
    const evs = buildEvents([
      ep({ t0: t10 + 5_000, tLast: t10 + 6_000, px: 9_000_000, g: 2000, v0: 1500, v1: 1200 }),
      ep({ t0: t10 + 20_000, tLast: t10 + 22_000, px: 8_999_850, g: 3000, v0: 500, v1: 800 }),
      ep({ t0: t10 + 40_000, tLast: t10 + 41_000, px: 9_000_000, g: 1500, v0: 1200, v1: 1000 }),
    ]);
    expect(evs).toHaveLength(1);
    const ev = evs[0]!;
    expect(ev).toMatchObject({ pCore: 8_999_850, pMin: 8_999_850, g: 6500, n: 6300, v0: 2000 });
    expect(ev.notional / 1e5).toBeCloseTo(584_995.5, 1);
    const tDec = decisionTime(ev);
    expect(new Date(tDec).toISOString().slice(11, 19)).toBe('10:02:12');
    const ctx = { atr: 6000, vol: 250e6 * 1e5, exc: 850 };
    const cells = calibCells();
    const roles = cells.map((c) => roleIn(ev, ctx, c));
    expect(roles.filter((r) => r === 'event')).toHaveLength(16);
    expect(cells.filter((_, i) => roles[i] === 'event').every((c) => c.sizeRel <= 0.002)).toBe(
      true,
    );
    const d = moveDistance(6000, 900_000, 10);
    expect(d / 100).toBeCloseTo(116.19, 2);
    // Kurs: 90 010 zur Erkennung, 90 126,30 um 10:07:30 → Halt (S + d = 90 126,19)
    const bars = new SecondBars(t10, t10 + 3_600_000);
    bars.markAvailable(t10, t10 + 3_600_000);
    bars.add(tDec, 9_001_000, 1);
    bars.add(t10 + 450_000, 9_012_630, 1);
    bars.finish();
    expect(startOffset(bars, 1, ev.pCore, tDec, 6000)).toBeCloseTo((9_001_000 - 8_999_850) / 6000);
    expect(firstPassage(bars, 1, tDec, 900_000, d)).toBe('hold');
    // Messfenster 10:02:13 … 10:17:12 – ein Treffer um 10:17:13 zählt nicht mehr
    const late = new SecondBars(t10, t10 + 3_600_000);
    late.markAvailable(t10, t10 + 3_600_000);
    late.add(tDec, 9_001_000, 1);
    late.add(t10 + 17 * 60_000 + 12_000, 9_000_000, 1);
    late.add(t10 + 17 * 60_000 + 13_000, 9_020_000, 1);
    late.finish();
    expect(firstPassage(late, 1, tDec, 900_000, d)).toBe('open');
  });
});

// ---------------------------------------------------------------- Placebo

describe('Placebo: Irrfahrt mit zufällig zugeteiltem „Nachschub" ergibt Δ ≈ 0', () => {
  it('Δ_A und Δ_B bleiben nahe 0, auch wenn Ereignisse mit großem Startabstand bevorzugt werden', () => {
    const rnd = rng32(20261207);
    const cell: CalibCell = { id: 'p', sizeRel: 0, v0Share: 0, nK: 1, xAtr: 1 };
    const H = 900_000;
    const c = newCellTallies();
    // 10 unabhängige Tage (je ein eigener Pfad), je 400 Zufallsereignisse
    for (let day = 0; day < 10; day++) {
      const d0 = D + day * 86_400_000;
      const from = d0 - 2 * 3_600_000;
      const to = d0 + 86_400_000;
      const bars = new SecondBars(from, to);
      bars.markAvailable(from, to);
      let p = P;
      for (let t = from; t < to; t += 1000) {
        p += (Math.floor(rnd() * 7) - 3) * TICK;
        bars.add(t, p, 1);
        bars.add(t + 500, p + (rnd() < 0.5 ? -TICK : TICK), 1);
      }
      bars.finish();
      const evs: CalibEvent[] = [];
      const roles: ('event' | 'ctrlA')[] = [];
      for (let k = 0; k < 400; k++) {
        const tF = d0 + 3_600_000 + Math.floor(rnd() * 72_000) * 1000;
        const side = (rnd() < 0.5 ? 1 : 2) as 1 | 2;
        const px = bars.priceAt(tF);
        const ev = buildEvents([ep({ t0: tF, px, side })])[0]!;
        const ctx = eventContext(bars, ev);
        if (ctx.atr === null || ctx.exc === null || ctx.exc > ctx.atr) continue;
        // Zuteilung abhängig vom Startabstand (der Fehler aus B1): Abstand > 0 eher „Ereignis"
        const off = startOffset(bars, side, px, decisionTime(ev), ctx.atr) ?? 0;
        evs.push(ev);
        roles.push(rnd() < (off > 0 ? 0.8 : 0.2) ? 'event' : 'ctrlA');
      }
      const busy = [1, 2].map(
        (s) => new BusyIndex(evs.filter((e, i) => e.side === s && roles[i] === 'event')),
      );
      const blk = `d${day}`;
      evs.forEach((ev, i) => {
        const atr = eventContext(bars, ev).atr!;
        const o = firstPassage(bars, ev.side, decisionTime(ev), H, moveDistance(atr, H, TICK));
        if (o === 'nodata') return;
        if (roles[i] === 'ctrlA') return tallyA(c, blk, 's', o);
        tallyEvent(c, blk, 's', o);
        const draws = drawControlB(
          bars,
          ev,
          cell,
          busy[ev.side - 1]!,
          seedOf(1, ev.tFirst, ev.side, ev.pCore),
          { from: d0, to: d0 + 86_400_000 },
        );
        tallyPairB(
          c,
          blk,
          's',
          o,
          draws.map((d) => firstPassage(bars, ev.side, d.tDec, H, moveDistance(d.atr, H, TICK))),
        );
      });
    }
    const r = compare(
      c,
      [...Array(10).keys()].map((d) => `d${d}`),
    );
    expect(r.nEvents).toBeGreaterThan(1200);
    expect(r.nA).toBeGreaterThan(900);
    expect(r.nEvB).toBeGreaterThan(900);
    expect(Math.abs(r.rateEv! - 0.5)).toBeLessThan(0.04);
    expect(Math.abs(r.deltaA!)).toBeLessThan(0.05);
    expect(Math.abs(r.deltaB!)).toBeLessThan(0.05);
  });
});
