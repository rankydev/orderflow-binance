// Kalibrierung R2 (packages/core/src/refill/calib.ts): Ereignisbildung, Preisverlauf, Zielgröße, Kontrollen,
// Bootstrap, Auswahl- und Entscheidungsregel – mit den Randfällen aus der Präregistrierung (docs/REFILL-KALIBRIERUNG.md).
import { describe, expect, it } from 'vitest';
import {
  addOutcome,
  blockOf,
  bootstrap,
  buildEvents,
  BusyIndex,
  CALIB,
  CALIB_GRID,
  CALIB_TEST_DAYS,
  CALIB_TUNE_DAYS,
  calibCells,
  compare,
  decide,
  decisionTime,
  drawControlB,
  emptyTally,
  eventContext,
  eventsOfDay,
  excursionBeyond,
  firstPassage,
  FLAG,
  holdRate,
  moveDistance,
  newCellTallies,
  roleIn,
  SecondBars,
  selectCell,
  seedOf,
  sizeStratum,
  spanUnits,
  tallyA,
  tallyB,
  tallyEvB,
  tallyEvent,
  type CalibCell,
  type CalibEpisode,
  type CalibEvent,
  type CellSummary,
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

describe('Zellenraster und Tagesaufteilung', () => {
  it('24 Zellen, eindeutige Kennungen, alle Kombinationen', () => {
    const c = calibCells();
    expect(c).toHaveLength(
      CALIB_GRID.sizeRel.length *
        CALIB_GRID.v0Share.length *
        CALIB_GRID.nK.length *
        CALIB_GRID.xAtr.length,
    );
    expect(new Set(c.map((x) => x.id)).size).toBe(c.length);
  });
  it('Einstell- und Prüftage überschneiden sich nicht, 3.12. und 6.12. sind Einstelltage', () => {
    const tune = new Set<string>(CALIB_TUNE_DAYS);
    for (const d of CALIB_TEST_DAYS) expect(tune.has(d)).toBe(false);
    expect(tune.has('2026-12-03')).toBe(true);
    expect(tune.has('2026-12-06')).toBe(true);
  });
});

describe('Ereignisbildung', () => {
  it('fasst benachbarte Stufen und kurz aufeinanderfolgende Episoden derselben Seite zusammen', () => {
    const evs = buildEvents([
      ep({ t0: D + 1000, px: P, g: 100, v0: 50, v1: 40 }), // N = 100 − 10 = 90
      ep({ t0: D + 5000, px: P - TICK, g: 300, v0: 20, v1: 0 }), // N = 280, neue Stufe
      ep({ t0: D + 20_000, px: P, g: 50, v0: 40, v1: 60 }), // N = 70, Stufe schon gezählt
    ]);
    expect(evs).toHaveLength(1);
    const e = evs[0]!;
    expect(e.nEp).toBe(3);
    expect(e.g).toBe(450);
    expect(e.n).toBe(90 + 280 + 70);
    expect(e.v0).toBe(50 + 20); // V0 der ersten Episode je Stufe
    expect(e.pCore).toBe(P - TICK); // größtes G
    expect(e.pMin).toBe(P - TICK);
    expect(e.pMax).toBe(P);
    expect(e.tFirst).toBe(D + 1000);
    expect(decisionTime(e)).toBe(D + 20_500 + CALIB.GAP_MS);
    expect(e.invalid).toBe(false);
  });

  it('N je Episode wird bei 0 abgeschnitten (Rückzug zählt nicht negativ)', () => {
    const [e] = buildEvents([
      ep({ t0: D, px: P, g: 10, v0: 100, v1: 0 }), // G − R = 10 − 100 < 0 → 0
      ep({ t0: D + 1000, px: P, g: 10, v0: 0, v1: 5 }), // 15
    ]);
    expect(e!.n).toBe(15);
  });

  it('trennt bei Pause > GAP_MS, bei Breite > SPAN_BP, nach MAX_DUR_MS und nach Seite', () => {
    const span = spanUnits(P);
    expect(span).toBe(1800); // 2 Bp von 90 000 = 18 USDT
    const evs = buildEvents([
      ep({ t0: D, px: P }),
      ep({ t0: D + 500 + CALIB.GAP_MS + 1, px: P }), // Pause zu lang
      ep({ t0: D + 500 + CALIB.GAP_MS + 2, px: P + span + TICK }), // zu breit → eigenes
      ep({ t0: D + 500 + CALIB.GAP_MS + 3, px: P, side: 2 }), // andere Seite
    ]);
    expect(evs).toHaveLength(4);
    // genau an der Pausengrenze: noch dasselbe
    expect(
      buildEvents([ep({ t0: D, px: P }), ep({ t0: D + 500 + CALIB.GAP_MS, px: P })]),
    ).toHaveLength(1);
    // Höchstdauer: Episoden alle 20 s über 11 min → zwei Ereignisse
    const long: CalibEpisode[] = [];
    for (let t = 0; t <= 660_000; t += 20_000) long.push(ep({ t0: D + t, px: P }));
    const l = buildEvents(long);
    expect(l).toHaveLength(2);
    expect(l[1]!.tFirst - l[0]!.tFirst).toBeGreaterThan(CALIB.MAX_DUR_MS);
  });

  it('eine ungültige Episode (Lücke, Coverage, fehlende Buchwerte) macht das ganze Ereignis ungültig', () => {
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
    // nicht ausschließende Kennzeichen (z. B. V0_NULL, SPLIT) bleiben gültig
    const [ok] = buildEvents([ep({ t0: D, px: P, flags: FLAG.SPLIT | FLAG.AGE_CENSORED })]);
    expect(ok!.invalid).toBe(false);
  });

  it('verlangt nach t0 sortierte Eingabe', () => {
    expect(() => buildEvents([ep({ t0: D + 10, px: P }), ep({ t0: D, px: P })])).toThrow(
      /sortiert/,
    );
  });

  it('wählt bei mehreren offenen Ereignissen das mit dem spätesten t_last', () => {
    const span = spanUnits(P);
    const evs = buildEvents([
      ep({ t0: D, px: P, tLast: D + 100 }),
      ep({ t0: D + 1000, px: P + span + TICK, tLast: D + 3000 }), // zu weit vom ersten → eigenes
      ep({ t0: D + 4000, px: P + span / 2 }), // passt zu beiden, spätestes t_last = zweites
    ]);
    expect(evs).toHaveLength(2);
    expect(evs.find((e) => e.pMin === P)!.nEp).toBe(1);
    expect(evs.find((e) => e.pMax === P + span + TICK)!.nEp).toBe(2);
  });
});

describe('Tagesgrenzen', () => {
  const mk = (tFirst: number, tLast = tFirst + 1000) =>
    ({ ...buildEvents([ep({ t0: tFirst, px: P, tLast })])[0]! }) as CalibEvent;
  const day0 = D;
  const day1 = D + 86_400_000;
  it('Ereignisse anderer Tage zählen nicht; ohne Nachbartag wird die Grenze ausgeschlossen und gezählt', () => {
    const evs = [
      mk(day0 - 5000),
      mk(day0 + 1000),
      mk(day0 + 60_000),
      mk(day1 - 10_000),
      mk(day1 + 1000),
    ];
    const both = eventsOfDay(evs, day0, day1, true, true);
    expect(both.events).toHaveLength(3);
    expect(both.otherDay).toBe(2);
    expect(both.boundary).toBe(0);
    const none = eventsOfDay(evs, day0, day1, false, false);
    expect(none.events.map((e) => e.tFirst)).toEqual([day0 + 60_000]);
    expect(none.boundary).toBe(2);
  });
  it('ein Ereignis über Mitternacht gehört zum Tag seiner ersten Episode', () => {
    const evs = buildEvents([ep({ t0: day1 - 2000, px: P }), ep({ t0: day1 + 10_000, px: P })]);
    expect(evs).toHaveLength(1);
    expect(eventsOfDay(evs, day0, day1, true, true).events).toHaveLength(1);
    expect(eventsOfDay(evs, day1, day1 + 86_400_000, true, true).events).toHaveLength(0);
  });
});

describe('Sekunden-Preisverlauf', () => {
  it('Bereichsabfragen stimmen mit der direkten Rechnung überein', () => {
    const from = D;
    const b = new SecondBars(from, from + 5000 * 1000);
    b.markAvailable(from, from + 5000 * 1000);
    let x = 1;
    const rnd = () => (x = (x * 48271) % 2147483647) / 2147483647;
    for (let i = 0; i < 5000; i++)
      if (rnd() < 0.7) b.add(from + i * 1000 + 5, Math.floor(rnd() * 1000), 1);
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

  it('ATR und Volumen: nur mit voller Abdeckung und genug Minuten mit Handel', () => {
    const from = D - 7_200_000;
    const b = new SecondBars(from, D + 3_600_000);
    b.markAvailable(from, D + 3_600_000);
    // jede Minute: Spanne 100 (Preise P und P + 100), Notional je Trade P · 2
    for (let t = from; t < D + 3_600_000; t += 30_000) {
      b.add(t, P, 1);
      b.add(t + 1000, P + 100, 1);
    }
    b.finish();
    expect(b.atrBefore(D, 60, 30)).toBe(100);
    expect(b.volumeBefore(D, 3_600_000)).toBe((120 * 2 * (P + P + 100)) / 2);
    // Fenster vor dem Datenbeginn → null
    expect(b.atrBefore(from + 30 * 60_000, 60, 30)).toBeNull();
    expect(b.volumeBefore(from + 1000, 3_600_000)).toBeNull();
    // zu wenige Minuten mit Handel
    const q = new SecondBars(from, D);
    q.markAvailable(from, D);
    for (let m = 0; m < 10; m++) q.add(D - 3_600_000 + m * 60_000, P, 1);
    q.finish();
    expect(q.atrBefore(D, 60, 30)).toBeNull();
  });

  it('fehlende Datei in der Stunde davor → kein Kontext', () => {
    const from = D - 7_200_000;
    const b = new SecondBars(from, D);
    b.markAvailable(from, D - 1_800_000);
    for (let t = from; t < D; t += 10_000) b.add(t, P, 1);
    b.finish();
    expect(b.atrBefore(D, 60, 30)).toBeNull();
    expect(b.volumeBefore(D, 3_600_000)).toBeNull();
  });
});

describe('Zielgröße: was kommt zuerst', () => {
  const from = D;
  const to = D + 7_200_000;
  const H = 300_000;
  function path(moves: [number, number][], avail: [number, number] = [from, to]): SecondBars {
    const b = new SecondBars(from, to);
    b.markAvailable(avail[0], avail[1]);
    for (const [t, p] of moves) b.add(t, p, 1);
    b.finish();
    return b;
  }
  it('Halt, Durchbruch, offen – je Seite', () => {
    const up = path([[D + 10_000, P + 500]]);
    expect(firstPassage(up, 1, P, D, H, 400)).toBe('hold');
    expect(firstPassage(up, 2, P, D, H, 400)).toBe('break');
    expect(firstPassage(up, 1, P, D, H, 600)).toBe('open');
    const dn = path([[D + 10_000, P - 500]]);
    expect(firstPassage(dn, 1, P, D, H, 400)).toBe('break');
    expect(firstPassage(dn, 2, P, D, H, 400)).toBe('hold');
  });
  it('was zuerst kommt, zählt', () => {
    const b = path([
      [D + 10_000, P - 500],
      [D + 20_000, P + 500],
    ]);
    expect(firstPassage(b, 1, P, D, H, 400)).toBe('break');
    expect(firstPassage(b, 2, P, D, H, 400)).toBe('hold');
  });
  it('Halt und Durchbruch in derselben Sekunde → gleichzeitig (zählt halb)', () => {
    const b = path([
      [D + 10_000, P - 500],
      [D + 10_400, P + 500],
    ]);
    expect(firstPassage(b, 1, P, D, H, 400)).toBe('tie');
    const t = emptyTally();
    addOutcome(t, 'tie');
    addOutcome(t, 'hold');
    addOutcome(t, 'open');
    expect(holdRate(t)).toBe(0.75);
  });
  it('Treffer erst nach dem Horizont → offen; Sekunde des Starts zählt nicht', () => {
    const b = path([
      [D + 400, P + 500],
      [D + H + 2000, P + 500],
    ]);
    expect(firstPassage(b, 1, P, D, H, 400)).toBe('open');
  });
  it('Datenende vor dem vollen Horizont oder fehlende Datei im Fenster → nodata', () => {
    const end = path([[D + 10_000, P + 500]], [from, D + 200_000]);
    expect(firstPassage(end, 1, P, D, H, 400)).toBe('nodata');
    const hole = new SecondBars(from, to);
    hole.markAvailable(from, D + 100_000);
    hole.markAvailable(D + 150_000, to);
    hole.finish();
    expect(firstPassage(hole, 1, P, D, H, 400)).toBe('nodata');
    // außerhalb des Bereichs
    expect(firstPassage(end, 1, P, to - 1000, H, 400)).toBe('nodata');
  });
  it('Ausschlag jenseits der Stufe', () => {
    const b = path([
      [D + 1000, P - 300],
      [D + 2000, P + 900],
    ]);
    expect(excursionBeyond(b, 1, P, D, D + 5000)).toBe(300);
    expect(excursionBeyond(b, 2, P, D, D + 5000)).toBe(900);
    expect(excursionBeyond(b, 2, P, D + 3000, D + 5000)).toBe(0);
  });
  it('Betrag d wächst mit √H und hat eine Untergrenze in Ticks', () => {
    expect(moveDistance(100, 60_000, TICK)).toBe(50);
    expect(moveDistance(100, 900_000, TICK)).toBeCloseTo(0.5 * 100 * Math.sqrt(15));
    expect(moveDistance(1, 60_000, TICK)).toBe(CALIB.D_MIN_TICKS * TICK);
  });
});

describe('Rollen in einer Zelle und Kontrolle B', () => {
  const cell: CalibCell = { id: 't', sizeRel: 1e-4, v0Share: 0.1, nK: 1, xAtr: 0.5 };
  const base = (o: Partial<CalibEvent>): CalibEvent => ({
    ...buildEvents([ep({ t0: D, px: P })])[0]!,
    ...o,
  });
  const ctx = { atr: 1000, vol: 1e12, exc: 0 };
  it('Ereignis, Kontrolle A oder keines', () => {
    expect(roleIn(base({ g: 100, notional: 1e9, v0: 50, n: 60 }), ctx, cell)).toBe('event');
    expect(roleIn(base({ g: 100, notional: 1e9, v0: 50, n: 0 }), ctx, cell)).toBe('ctrlA');
    expect(roleIn(base({ g: 100, notional: 1e9, v0: 50, n: 30 }), ctx, cell)).toBeNull(); // 0 < N < k · V0
    expect(roleIn(base({ g: 100, notional: 1e7, v0: 50, n: 60 }), ctx, cell)).toBeNull(); // zu klein
    expect(roleIn(base({ g: 100, notional: 1e9, v0: 5, n: 60 }), ctx, cell)).toBeNull(); // V0 < 10 % G
    expect(
      roleIn(base({ g: 100, notional: 1e9, v0: 50, n: 60 }), { ...ctx, exc: 600 }, cell),
    ).toBeNull();
    expect(roleIn(base({ notional: 1e9, v0: 50, n: 60, invalid: true }), ctx, cell)).toBeNull();
    expect(roleIn(base({ notional: 1e9, v0: 50, n: 60 }), { ...ctx, atr: null }, cell)).toBeNull();
  });
  it('Größenklasse wie refill_cand.ub', () => {
    expect(sizeStratum(10_000 * 1e5, 1e5)).toBe(0);
    expect(sizeStratum(40_000 * 1e5, 1e5)).toBe(2);
    expect(sizeStratum(1e15 * 1e5, 1e5)).toBe(15);
  });
  it('zieht deterministisch Berührungen derselben Stufe, nicht zu nah, nicht in belegten Fenstern', () => {
    const from = D - 3 * 3_600_000;
    const to = D + 3 * 3_600_000;
    const bars = new SecondBars(from, to);
    bars.markAvailable(from, to);
    for (let t = from; t < to; t += 1000) {
      bars.add(t, P - 100, 1);
      bars.add(t + 1, P + 100, 1);
    }
    bars.finish();
    const ev = base({ tFirst: D, tLast: D + 1000, pCore: P, pMin: P, pMax: P });
    expect(eventContext(bars, ev).atr).toBe(200);
    const busy = new BusyIndex([ev]);
    const seed = seedOf(1, ev.tFirst, ev.side, ev.pCore);
    const a = drawControlB(bars, ev, cell, busy, seed);
    const b = drawControlB(bars, ev, cell, busy, seed);
    expect(a).toEqual(b);
    expect(a).toHaveLength(CALIB.B_PER_EVENT);
    for (const d of a) {
      expect(Math.abs(d.tau - D)).toBeGreaterThanOrEqual(CALIB.B_MIN_DIST_MS);
      expect(Math.abs(d.tau - D)).toBeLessThanOrEqual(CALIB.B_WINDOW_MS);
      expect(d.tDec - d.tau).toBe(decisionTime(ev) - ev.tFirst);
    }
    // nur im Tag des Ereignisses
    const day = drawControlB(bars, ev, cell, busy, seed, { from: D, to: D + 86_400_000 });
    for (const d of day) expect(d.tau).toBeGreaterThanOrEqual(D);
    expect(
      drawControlB(bars, ev, cell, busy, seed, { from: D + 7_200_000, to: D + 86_400_000 }),
    ).toEqual([]);
    // eine Stufe, an der nie gehandelt wurde → keine Ziehung
    expect(drawControlB(bars, { ...ev, pCore: P + 5000 }, cell, busy, seed)).toEqual([]);
    // alles belegt → keine Ziehung
    const wide = base({ tFirst: D - 4 * 3_600_000, tLast: D + 4 * 3_600_000, pMin: P, pMax: P });
    expect(drawControlB(bars, ev, cell, new BusyIndex([wide]), seed)).toEqual([]);
    // Lücke der Erkennung über das ganze Fenster → keine Ziehung
    expect(
      drawControlB(
        bars,
        ev,
        cell,
        new BusyIndex([ev], [{ from: D - 2 * 3_600_000, to: D + 2 * 3_600_000 }]),
        seed,
      ),
    ).toEqual([]);
  });
});

describe('Vergleich, Bootstrap, Auswahl, Entscheidung', () => {
  function tallies(
    evHold: number,
    evBrk: number,
    aHold: number,
    aBrk: number,
    bHold: number,
    bBrk: number,
  ) {
    const c = newCellTallies();
    const blocks: string[] = [];
    for (let k = 0; k < 12; k++) {
      const blk = `2026-12-0${2 + (k % 4)}#${k % 6}`;
      if (!blocks.includes(blk)) blocks.push(blk);
      for (let i = 0; i < evHold; i++) {
        tallyEvent(c, blk, 'BTC|1|3', 'hold');
        tallyEvB(c, blk, 'BTC|1|3', 'hold');
      }
      for (let i = 0; i < evBrk; i++) {
        tallyEvent(c, blk, 'BTC|1|3', 'break');
        tallyEvB(c, blk, 'BTC|1|3', 'break');
      }
      for (let i = 0; i < aHold; i++) tallyA(c, blk, 'BTC|1|3', 'hold');
      for (let i = 0; i < aBrk; i++) tallyA(c, blk, 'BTC|1|3', 'break');
      for (let i = 0; i < bHold; i++) tallyB(c, blk, 'BTC|1|3', 'hold');
      for (let i = 0; i < bBrk; i++) tallyB(c, blk, 'BTC|1|3', 'break');
    }
    return { c, blocks };
  }
  it('Kontrolle A wird auf die Schichten der Ereignisse standardisiert', () => {
    const c = newCellTallies();
    // Schicht x: Ereignisse 10 (Quote 0,8), A Quote 0,5; Schicht y: Ereignisse 0, A Quote 0 (darf nicht zählen)
    for (let i = 0; i < 8; i++) tallyEvent(c, 'b', 'x', 'hold');
    for (let i = 0; i < 2; i++) tallyEvent(c, 'b', 'x', 'break');
    tallyA(c, 'b', 'x', 'hold');
    tallyA(c, 'b', 'x', 'break');
    for (let i = 0; i < 50; i++) tallyA(c, 'b', 'y', 'break');
    // Schicht z: Ereignisse ohne A → nicht für A verglichen
    tallyEvent(c, 'b', 'z', 'break');
    const r = compare(c, ['b']);
    expect(r.rateA).toBe(0.5);
    expect(r.deltaA).toBeCloseTo(0.3);
    expect(r.evNoA).toBe(1);
    expect(r.rateEv).toBeCloseTo(8 / 11);
  });
  it('Kontrolle B ist gepaart: nur Ereignisse mit Ziehungen, jedes Ereignis zählt einmal', () => {
    const c = newCellTallies();
    tallyEvent(c, 'b', 'x', 'hold'); // ohne Ziehungen: zählt nicht für Δ_B
    tallyEvent(c, 'b', 'x', 'break');
    tallyEvB(c, 'b', 'x', 'break');
    for (const o of ['hold', 'hold', 'break'] as const) tallyB(c, 'b', 'x', o, 1 / 3);
    const r = compare(c, ['b']);
    expect(r.nEvB).toBe(1);
    expect(r.nB).toBeCloseTo(1);
    expect(r.rateB).toBeCloseTo(2 / 3);
    expect(r.deltaB).toBeCloseTo(-2 / 3);
    expect(r.rateEv).toBe(0.5);
  });
  it('Bootstrap ist deterministisch; klare Unterschiede ergeben ein positives unteres Ende', () => {
    const { c, blocks } = tallies(30, 10, 20, 20, 20, 20);
    const a = bootstrap(c, blocks, 500);
    const b = bootstrap(c, blocks, 500);
    expect(a).toEqual(b);
    expect(a.point.deltaA).toBeCloseTo(0.25);
    expect(a.deltaA![0]).toBeGreaterThan(0);
    expect(a.deltaB![0]).toBeGreaterThan(0);
  });
  it('blockOf: UTC-Tag und 4-h-Abschnitt', () => {
    expect(blockOf(D)).toBe('2026-12-03#0');
    expect(blockOf(D + 86_400_000 - 1)).toBe('2026-12-03#5');
    expect(blockOf(D + 86_400_000)).toBe('2026-12-04#0');
  });
  it('Auswahl verlangt genug Ereignisse und ein positives unteres Ende; sonst kein Standard', () => {
    const good = tallies(30, 10, 20, 20, 20, 20);
    const flat = tallies(20, 20, 20, 20, 20, 20);
    const cells = calibCells();
    const sum = (x: typeof good, i: number, per: number): CellSummary => ({
      cell: cells[i]!,
      boot: CALIB.HORIZONS_MS.map(() => bootstrap(x.c, x.blocks, 300)),
      eventsPerSymDay: per,
    });
    expect(selectCell([sum(flat, 0, 100), sum(good, 1, 100)]).cell?.id).toBe(cells[1]!.id);
    expect(selectCell([sum(flat, 0, 100), sum(good, 1, 5)]).cell).toBeNull(); // zu wenige
    expect(selectCell([sum(flat, 0, 100)]).reason).toMatch(/kein Standard/);
    const s = sum(good, 1, 100);
    const v = decide(s, { BTCUSDT: s.boot[1]!.point, ETHUSDT: s.boot[1]!.point }, 4, 4);
    expect(v.standard).toBe(true);
    const w = decide(s, { BTCUSDT: s.boot[1]!.point }, 2, 4);
    expect(w.standard).toBe(false);
    expect(w.checks.filter((x) => !x.ok).map((x) => x.name)).toEqual(['beide Symbole', 'Tage']);
    const f = sum(flat, 0, 100);
    expect(decide(f, { BTCUSDT: f.boot[1]!.point, ETHUSDT: f.boot[1]!.point }, 4, 4).standard).toBe(
      false,
    );
  });
});
