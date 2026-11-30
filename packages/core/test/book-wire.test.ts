// Live-Format Buch/Liquidationen (book-wire.ts): Kanäle, Formprüfung, Zeilenkodierung, Tiefenstand aus
// dem Buch (nur bekannter Bereich), Snapshot + Delta-Rundlauf (Eigenschaftstest), Lücken, Verdichtung.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  BOOK_WIRE_VERSION,
  BookSide,
  buildDepth,
  decodeRows,
  depthDeltaMsg,
  DepthBook,
  depthSnapMsg,
  depthView,
  encodeRows,
  isBookLiveMsgType,
  liqPosOfOrderSide,
  LIQ_LONG,
  LIQ_SHORT,
  NO_COVERAGE,
  parseBookLiveMsg,
  parseChannels,
  parseLiveMsg,
  type DepthState,
} from '../src/index.ts';

function side(levels: [number, number][]): BookSide {
  const s = new BookSide();
  for (const [p, q] of levels) s.set(p, q);
  return s;
}

describe('Kanäle', () => {
  it('parseChannels: Pflicht bars, sortiert, Doppelte erlaubt, Unbekanntes null', () => {
    expect(parseChannels('bars')).toEqual(['bars']);
    expect(parseChannels('depth,bars,liq,liq')).toEqual(['bars', 'liq', 'depth']);
    expect(parseChannels('liq')).toBeNull();
    expect(parseChannels('bars,foo')).toBeNull();
    expect(parseChannels('')).toBeNull();
  });
  it('Seitenbedeutung: Order BUY = Short liquidiert, SELL = Long liquidiert', () => {
    expect(liqPosOfOrderSide(1)).toBe(LIQ_SHORT);
    expect(liqPosOfOrderSide(2)).toBe(LIQ_LONG);
    expect(LIQ_LONG).toBe(1);
    expect(() => liqPosOfOrderSide(3)).toThrow();
  });
  it('neue Typen sind für den alten Parser unbekannt (alter Client verwirft sie nur)', () => {
    const m = { v: 1, t: 'bstat', sym: 'BTCUSDT', serverMs: 1, seq: 1 };
    expect(parseLiveMsg(m)).toBeNull();
    expect(isBookLiveMsgType('bstat')).toBe(true);
    expect(isBookLiveMsgType('tick')).toBe(false);
  });
});

describe('Formprüfung', () => {
  const base = { v: BOOK_WIRE_VERSION, sym: 'BTCUSDT', serverMs: 5 };
  it('liq', () => {
    const ev = { T: 1, pos: 1, px: 900000, ap: '90000.12', q: 10, z: 10, X: 'FILLED' };
    expect(parseBookLiveMsg({ ...base, t: 'liq', ev })).not.toBeNull();
    expect(parseBookLiveMsg({ ...base, t: 'liq', ev: { ...ev, pos: 3 } })).toBeNull();
    expect(parseBookLiveMsg({ ...base, t: 'liq', ev: { ...ev, ap: '1e5' } })).toBeNull();
    expect(parseBookLiveMsg({ ...base, v: 2, t: 'liq', ev })).toBeNull();
  });
  it('dsnap/ddelta', () => {
    const d = {
      ...base,
      t: 'dsnap',
      dseq: 0,
      T: 1,
      synced: true,
      grid: 10,
      bb: 100,
      ba: 101,
      loRow: 5,
      hiRow: 15,
      b: [5, 1, 2, 3],
      a: [],
    };
    expect(parseBookLiveMsg(d)).not.toBeNull();
    expect(parseBookLiveMsg({ ...d, b: [5, 1, 0, 3] })).toBeNull(); // nicht aufsteigend
    expect(parseBookLiveMsg({ ...d, b: [5] })).toBeNull();
    expect(parseBookLiveMsg({ ...d, loRow: null })).toBeNull();
    expect(parseBookLiveMsg({ ...d, t: 'ddelta', b: [5, 0] })).not.toBeNull();
  });
  it('bstat', () => {
    const status = { recorder: true, depthWs: true, synced: false, liqWs: true };
    expect(parseBookLiveMsg({ ...base, t: 'bstat', status })).not.toBeNull();
    expect(parseBookLiveMsg({ ...base, t: 'bstat', status: { ...status, synced: 1 } })).toBeNull();
  });
});

describe('Zeilenkodierung', () => {
  it('Rundlauf', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 1e7 }), { maxLength: 200 }),
        fc.integer({ min: 0, max: 1e9 }),
        (rows, q) => {
          const m = rows.map((r, i) => [r, q + i] as [number, number]);
          const back = decodeRows(encodeRows(m));
          expect(back).toEqual([...m].sort((a, b) => a[0] - b[0]));
        },
      ),
    );
  });
});

describe('buildDepth', () => {
  // Raster 10, best bid 1000, best ask 1001
  const bids = side([
    [1000, 5],
    [995, 2],
    [990, 7],
    [985, 1],
    [950, 100],
  ]);
  const asks = side([
    [1001, 3],
    [1009, 4],
    [1010, 6],
    [1025, 8],
    [1100, 9],
  ]);
  it('nur Zeilen vollständig im bekannten Bereich', () => {
    const d = buildDepth({
      bids,
      asks,
      coverage: { bidLo: 983, askHi: 1024 },
      synced: true,
      T: 7,
      grid: 10,
      bp: 10_000,
    });
    // bidLo 983 → erste ganze Zeile 99 (990..999); askHi 1024 → letzte ganze Zeile 101 (1010..1019)
    expect(d.loRow).toBe(99);
    expect(d.hiRow).toBe(101);
    expect([...d.bids]).toEqual([
      [99, 9],
      [100, 5],
    ]);
    expect([...d.asks]).toEqual([
      [100, 7],
      [101, 6],
    ]);
    expect(d.bb).toBe(1000);
    expect(d.ba).toBe(1001);
  });
  it('Begrenzung um die Mitte (bp) zusätzlich zur Coverage', () => {
    const d = buildDepth({
      bids,
      asks,
      coverage: { bidLo: 0, askHi: 10_000 },
      synced: true,
      T: 7,
      grid: 10,
      bp: 100, // ±1 % von 1000,5 = ±10,005 → [990,5 … 1010,5]
    });
    expect(d.loRow).toBe(100); // 991 → erste ganze Zeile 100
    expect(d.hiRow).toBe(100); // 1010 → Zeile 100 endet bei 1009
  });
  it('schmale Coverage: Zeilen nie außerhalb [loRow, hiRow] (Gebote bis hiRow, Angebote ab loRow)', () => {
    // bb und askHi in derselben Zeile 100 (askHi endet nicht am Zeilenende) → hiRow 99
    const b2 = side([
      [1003, 1],
      [995, 2],
    ]);
    const a2 = side([
      [1004, 1],
      [1006, 3],
    ]);
    const d = buildDepth({
      bids: b2,
      asks: a2,
      coverage: { bidLo: 990, askHi: 1005 },
      synced: true,
      T: 1,
      grid: 10,
      bp: 10_000,
    });
    expect(d.loRow).toBe(99);
    expect(d.hiRow).toBe(99);
    for (const r of [...d.bids.keys(), ...d.asks.keys()]) {
      expect(r).toBeGreaterThanOrEqual(d.loRow!);
      expect(r).toBeLessThanOrEqual(d.hiRow!);
    }
  });
  it('Kurs unter bidLo gefallen: Angebote bleiben bekannt, Gebote unbekannt (Bereich ab best ask)', () => {
    const d = buildDepth({
      bids,
      asks,
      coverage: { bidLo: 1002, askHi: 1024 },
      synced: true,
      T: 1,
      grid: 10,
      bp: 10_000,
    });
    // best bid 1000 < bidLo 1002 → bekannt ab best ask 1001 → erste ganze Zeile 101
    expect(d.loRow).toBe(101);
    expect(d.hiRow).toBe(101);
    expect(d.bids.size).toBe(0);
    expect([...d.asks]).toEqual([[101, 6]]);
  });
  it('Kurs über askHi gestiegen: Gebote bleiben bekannt (Bereich bis best bid)', () => {
    const d = buildDepth({
      bids,
      asks,
      coverage: { bidLo: 980, askHi: 999 },
      synced: true,
      T: 1,
      grid: 10,
      bp: 10_000,
    });
    expect(d.loRow).toBe(98);
    expect(d.hiRow).toBe(99); // best bid 1000 → Zeilen bis 999
    expect(d.asks.size).toBe(0);
    expect([...d.bids]).toEqual([
      [98, 1],
      [99, 9],
    ]);
  });
  it('nicht synchron bzw. ohne Coverage: keine Zeilen', () => {
    const d1 = buildDepth({
      bids,
      asks,
      coverage: { bidLo: 0, askHi: 9999 },
      synced: false,
      T: 1,
      grid: 10,
      bp: 100,
    });
    expect(d1.synced).toBe(false);
    expect(d1.loRow).toBeNull();
    const d2 = buildDepth({
      bids,
      asks,
      coverage: NO_COVERAGE,
      synced: true,
      T: 1,
      grid: 10,
      bp: 100,
    });
    expect(d2.loRow).toBeNull();
    expect(d2.bids.size).toBe(0);
  });
});

const stateArb = fc
  .record({
    synced: fc.boolean(),
    lo: fc.integer({ min: 0, max: 50 }),
    span: fc.integer({ min: 0, max: 50 }),
    bids: fc.dictionary(
      fc.integer({ min: 0, max: 100 }).map(String),
      fc.integer({ min: 1, max: 9 }),
    ),
    asks: fc.dictionary(
      fc.integer({ min: 0, max: 100 }).map(String),
      fc.integer({ min: 1, max: 9 }),
    ),
    T: fc.integer({ min: 0, max: 1e6 }),
  })
  .map((x): DepthState => ({
    T: x.T,
    synced: x.synced,
    grid: 10,
    bb: x.synced ? 500 : null,
    ba: x.synced ? 510 : null,
    loRow: x.synced ? x.lo : null,
    hiRow: x.synced ? x.lo + x.span : null,
    bids: new Map(Object.entries(x.bids).map(([k, v]) => [Number(k), v])),
    asks: new Map(Object.entries(x.asks).map(([k, v]) => [Number(k), v])),
  }));

describe('DepthBook: dsnap + ddelta', () => {
  it('Rundlauf über eine Folge von Ständen (Sender-Diff = Empfänger-Stand)', () => {
    fc.assert(
      fc.property(fc.array(stateArb, { minLength: 1, maxLength: 20 }), (states) => {
        const rx = new DepthBook('BTCUSDT');
        let seq = 0;
        expect(rx.apply(depthSnapMsg('BTCUSDT', states[0]!, seq, 1))).toBe('ok');
        for (let i = 1; i < states.length; i++) {
          const m = depthDeltaMsg('BTCUSDT', states[i - 1]!, states[i]!, seq + 1, 1);
          if (!m) continue;
          seq++;
          expect(parseBookLiveMsg(JSON.parse(JSON.stringify(m)))).not.toBeNull();
          expect(rx.apply(m)).toBe('ok');
        }
        const last = states[states.length - 1]!;
        expect(rx.state.bids).toEqual(last.bids);
        expect(rx.state.asks).toEqual(last.asks);
        expect(rx.state.loRow).toBe(last.loRow);
        expect(rx.state.synced).toBe(last.synced);
        // Weiterverteilung (Hub): snapshot mit eigener Folgenummer ergibt denselben Stand
        const rx2 = new DepthBook('BTCUSDT');
        rx2.apply(rx.snapshot(42));
        expect(rx2.state.bids).toEqual(last.bids);
        expect(rx2.dseq).toBe(42);
      }),
    );
  });
  it('Lücke, Duplikat, ohne Snapshot, falsches Symbol', () => {
    const a: DepthState = {
      T: 1,
      synced: true,
      grid: 10,
      bb: 1,
      ba: 2,
      loRow: 0,
      hiRow: 5,
      bids: new Map([[0, 1]]),
      asks: new Map(),
    };
    const b = { ...a, bids: new Map([[0, 2]]) };
    const rx = new DepthBook('BTCUSDT');
    expect(rx.apply(depthDeltaMsg('BTCUSDT', a, b, 1, 1)!)).toBe('nosnap');
    rx.apply(depthSnapMsg('BTCUSDT', a, 0, 1));
    expect(rx.apply(depthDeltaMsg('BTCUSDT', a, b, 2, 1)!)).toBe('gap');
    expect(rx.apply(depthDeltaMsg('BTCUSDT', a, b, 1, 1)!)).toBe('ok');
    expect(rx.apply(depthDeltaMsg('BTCUSDT', a, b, 1, 1)!)).toBe('duplicate');
    expect(rx.apply(depthSnapMsg('ETHUSDT', a, 0, 1))).toBe('invalid');
    expect(depthDeltaMsg('BTCUSDT', a, a, 3, 1)).toBeNull();
  });
});

describe('depthView: Verdichtung auf das Zeilenraster', () => {
  const d: DepthState = {
    T: 1,
    synced: true,
    grid: 10,
    bb: 1005,
    ba: 1012,
    loRow: 97, // 970
    hiRow: 104, // bis 1049
    bids: new Map([
      [97, 1],
      [98, 2],
      [99, 3],
      [100, 4],
    ]),
    asks: new Map([
      [101, 5],
      [102, 6],
      [104, 7],
    ]),
  };
  it('R = Raster: Zeilen 1:1', () => {
    const v = depthView(d, 10);
    expect(v.h).toBe(10);
    expect(v.coarser).toBe(false);
    expect(v.rows.length).toBe(7);
    expect(v.lo).toBe(970);
    expect(v.hi).toBe(1050);
  });
  it('R = 2 · Raster: Summen, Randzeilen nur vollständig', () => {
    const v = depthView(d, 20);
    // Anzeigezeilen 49 (980..999) … 51 (1020..1039); 48 (960..979) nur halb bekannt, 52 (1040..1059) auch
    expect(v.lo).toBe(980);
    expect(v.hi).toBe(1040);
    expect(v.rows).toEqual([
      { px: 980, bid: 5, ask: 0 },
      { px: 1000, bid: 4, ask: 5 },
      { px: 1020, bid: 0, ask: 6 },
    ]);
  });
  it('R feiner als das Raster → Raster, coarser; kein Vielfaches → aufgerundet, coarser', () => {
    const v = depthView(d, 5);
    expect(v.h).toBe(10);
    expect(v.coarser).toBe(true);
    expect(depthView(d, 15).h).toBe(20);
    expect(depthView(d, 15).coarser).toBe(true);
    expect(depthView(d, 20).coarser).toBe(false);
  });
  it('Summe bleibt (Eigenschaft): Σ verdichtet ≤ Σ Raster, gleich wenn alles in ganzen Zeilen', () => {
    fc.assert(
      fc.property(stateArb, fc.integer({ min: 1, max: 8 }), (s, k) => {
        const v = depthView(s, 10 * k);
        const sum = v.rows.reduce((a, r) => a + r.bid + r.ask, 0);
        let all = 0;
        for (const [r, q] of [...s.bids, ...s.asks])
          if (s.loRow !== null && r >= s.loRow && r <= s.hiRow!) all += q;
        expect(sum).toBeLessThanOrEqual(all);
        if (k === 1 && s.synced) expect(sum).toBe(all);
      }),
    );
  });
});
