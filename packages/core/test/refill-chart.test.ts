// Refill im Chart (R3, vorläufig): Referenzregel isRefillCandidate und Binärformat RFL1 (Rundlauf, Invarianten,
// ehrliche Kennzeichnung „vorläufig", Abdeckung, Seitenbedeutung).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  decodeLiq,
  decodeRfl,
  encodeRfl,
  isRefillCandidate,
  refillN,
  RFL_EXCLUDE_MASK,
  RFL_RULE,
  RflFormatError,
  type RflData,
  type RflMeta,
} from '../src/index.ts';
import { FLAG } from '../src/refill/types.ts';

const H = 3_600_000;
const T0 = 1_796_256_000_000; // 2026-12-03 00:00 UTC
const U = 100_000; // BTC: 1 USDT = 10^5 price_unit·qty_unit
const TICK = 10;

function meta(over: Partial<RflMeta> = {}): RflMeta {
  return {
    kind: 'refills',
    sym: 'BTCUSDT',
    tf: '1h',
    tfSec: 3600,
    priceDecimals: 2,
    qtyDecimals: 3,
    tickRefUnits: 10,
    from: T0,
    to: T0 + 4 * H,
    rule: RFL_RULE,
    provisional: true,
    minUsdt: 100_000,
    nPct: 50,
    xBp: 2,
    pre: true,
    v0MinUsdt: 0,
    loc: 'all',
    locMissingDays: 0,
    storedMinUsdt: 10_000,
    maxRows: 100,
    total: 2,
    omitted: 0,
    k: null,
    scanned: 1234,
    coverage: [{ from: T0, to: T0 + 4 * H, status: 'ok', reason: null }],
    dataVersion: 'v1',
    final: true,
    ...over,
  };
}

function data(over: Partial<RflMeta> = {}): RflData {
  return {
    meta: meta(over),
    events: {
      ts: Float64Array.from([T0 + 10, T0 + H + 5]),
      dur: Int32Array.from([450, 0]),
      bar: Int32Array.from([T0 / 1000, (T0 + H) / 1000]),
      side: Int32Array.from([1, 2]),
      px: Int32Array.from([5_500_000, 5_510_000]),
      g: Float64Array.from([3000, 2500]),
      v0: Float64Array.from([2000, 100]),
      v1: Float64Array.from([4000, 50]),
      nq: Float64Array.from([5000, 2450]),
      usdt: Float64Array.from([165_000, 137_750]),
      x10: Int32Array.from([5, 0]),
      nTrades: Int32Array.from([12, 3]),
      flags: Int32Array.from([0, FLAG.DEPTH0_PARTIAL]),
    },
    bars: {
      bar: Int32Array.from([T0 / 1000, (T0 + H) / 1000]),
      bidC: Int32Array.from([1, 0]),
      askC: Int32Array.from([0, 1]),
      bidG: Float64Array.from([165_000, 0]),
      askG: Float64Array.from([0, 137_750]),
      bidN: Float64Array.from([275_000, 0]),
      askN: Float64Array.from([0, 134_995]),
    },
  };
}

describe('isRefillCandidate (vorläufige Regel)', () => {
  const r = { minUsdt: 100_000, nPct: 50, xBp: 2, pre: true, v0MinUsdt: 0 };
  const base = { px: 5_500_000, g: 3000, v0: 2000, v1: 4000, x10: 5, flags: 0 };

  it('Grundfall und jede Bedingung einzeln', () => {
    expect(isRefillCandidate(base, r, TICK, U)).toBe(true);
    // Größe: G · P = 165 000 USDT
    expect(isRefillCandidate(base, { ...r, minUsdt: 165_000 }, TICK, U)).toBe(true);
    expect(isRefillCandidate(base, { ...r, minUsdt: 165_001 }, TICK, U)).toBe(false);
    // Preis hält: x10 · Tick < xBp/10^4 · P — Grenze 110 Ticks bei 55 000 und 2 Bp
    expect(isRefillCandidate({ ...base, x10: 109 }, r, TICK, U)).toBe(true);
    expect(isRefillCandidate({ ...base, x10: 110 }, r, TICK, U)).toBe(false);
    expect(isRefillCandidate({ ...base, v1: 0 }, r, TICK, U)).toBe(false);
    // Nachschub: N = G − (V0 − V1); 50 %-Grenze genau
    expect(isRefillCandidate({ ...base, v0: 5500, v1: 4000 }, r, TICK, U)).toBe(true); // N = 1500
    expect(isRefillCandidate({ ...base, v0: 5501, v1: 4000 }, r, TICK, U)).toBe(false); // N = 1499
    expect(isRefillCandidate({ ...base, v0: 7000, v1: 4000 }, { ...r, nPct: 0 }, TICK, U)).toBe(
      false,
    ); // N = 0: nie
    // vorher sichtbar
    expect(isRefillCandidate({ ...base, v0: 0 }, r, TICK, U)).toBe(false);
    expect(isRefillCandidate({ ...base, v0: 0 }, { ...r, pre: false }, TICK, U)).toBe(true);
    // sichtbar vorher ≥: V0 · P = 2 BTC · 55 000 = 110 000 USDT
    expect(isRefillCandidate(base, { ...r, v0MinUsdt: 110_000 }, TICK, U)).toBe(true);
    expect(isRefillCandidate(base, { ...r, v0MinUsdt: 110_001 }, TICK, U)).toBe(false);
    // fehlende Werte
    for (const k of ['v0', 'v1', 'x10'] as const)
      expect(isRefillCandidate({ ...base, [k]: null }, { ...r, pre: false }, TICK, U)).toBe(false);
  });

  it('ungültige Kennzeichen und Stichprobe unter F schließen aus, Teil-Kennzeichen nicht', () => {
    for (const f of [
      FLAG.GAP_BOOK,
      FLAG.GAP_TRADES,
      FLAG.GAP_DETECTOR,
      FLAG.COVERAGE_OUT,
      FLAG.NO_BOOK,
      FLAG.TAIL_OPEN,
      FLAG.SAMPLED_BELOW_F,
    ]) {
      expect(RFL_EXCLUDE_MASK & f).toBe(f);
      expect(isRefillCandidate({ ...base, flags: f }, r, TICK, U)).toBe(false);
    }
    for (const f of [
      FLAG.V0_NULL,
      FLAG.SPLIT,
      FLAG.SPLIT_CONT,
      FLAG.AGE_CENSORED,
      FLAG.DEPTH0_PARTIAL,
      FLAG.DEPTH1_PARTIAL,
      FLAG.BAND_PARTIAL,
      FLAG.ROW_PARTIAL,
      FLAG.LOOKBACK_SHORT,
    ])
      expect(isRefillCandidate({ ...base, flags: f }, r, TICK, U)).toBe(true);
  });

  it('Eigenschaft: ein Kandidat hat immer N > 0, V1 > 0 und N ≥ nPct · G', () => {
    fc.assert(
      fc.property(
        fc.record({
          px: fc.integer({ min: 1, max: 10_000_000 }),
          g: fc.integer({ min: 1, max: 1_000_000 }),
          v0: fc.option(fc.integer({ min: 0, max: 1_000_000 })),
          v1: fc.option(fc.integer({ min: 0, max: 1_000_000 })),
          x10: fc.option(fc.integer({ min: 0, max: 2000 })),
          flags: fc.constantFrom(0, 16, 2048, 1, 32768),
        }),
        fc.record({
          minUsdt: fc.integer({ min: 0, max: 1_000_000 }),
          nPct: fc.integer({ min: 0, max: 500 }),
          xBp: fc.integer({ min: 1, max: 50 }),
          pre: fc.boolean(),
          v0MinUsdt: fc.integer({ min: 0, max: 1_000_000 }),
        }),
        (e, q) => {
          if (!isRefillCandidate(e, q, TICK, U)) return;
          const n = refillN(e.g, e.v0!, e.v1!);
          expect(n).toBeGreaterThan(0);
          expect(e.v1!).toBeGreaterThan(0);
          expect(n * 100).toBeGreaterThanOrEqual(q.nPct * e.g);
          expect(e.flags & RFL_EXCLUDE_MASK).toBe(0);
        },
      ),
    );
  });
});

describe('Format RFL1', () => {
  it('Rundlauf mit Seitenbedeutung und Kennzeichnung', () => {
    const d = decodeRfl(encodeRfl(data()));
    expect(d.header.side).toEqual({ '1': 'bid', '2': 'ask' });
    expect(d.meta.provisional).toBe(true);
    expect(d.meta.rule).toBe(RFL_RULE);
    expect([...d.events.px]).toEqual([5_500_000, 5_510_000]);
    expect([...d.events.nq]).toEqual([5000, 2450]);
    expect([...d.bars.askN]).toEqual([0, 134_995]);
    expect(d.meta).toEqual(meta());
  });

  it('leere Antwort und ausgedünnte Antwort', () => {
    const e = data({ total: 0 });
    const empty: RflData = {
      meta: e.meta,
      events: Object.fromEntries(
        Object.entries(e.events).map(([k, v]) => [k, (v as Float64Array).slice(0, 0)]),
      ) as unknown as RflData['events'],
      bars: Object.fromEntries(
        Object.entries(e.bars).map(([k, v]) => [k, (v as Float64Array).slice(0, 0)]),
      ) as unknown as RflData['bars'],
    };
    expect(decodeRfl(encodeRfl(empty)).events.ts.length).toBe(0);
    expect(decodeRfl(encodeRfl(data({ total: 5, omitted: 3, k: 1 }))).meta.k).toBe(1);
  });

  it('lehnt Unstimmiges ab', () => {
    const bad = (over: Partial<RflMeta>) => () => encodeRfl(data(over));
    expect(bad({ provisional: false })).toThrow(RflFormatError);
    expect(bad({ total: 3 })).toThrow(/total\/omitted/);
    expect(bad({ omitted: 1, total: 3, k: null })).toThrow(/k ungültig/);
    expect(bad({ minUsdt: 200_000 })).toThrow(/unter minUsdt/);
    expect(bad({ loc: 'x' as 'all' })).toThrow(/loc/);
    expect(
      bad({
        coverage: [{ from: T0, to: T0 + 4 * H, status: 'none', reason: 'pending' }],
      }),
    ).toThrow(/final trotz/);
    expect(bad({ coverage: [{ from: T0, to: T0 + 2 * H, status: 'ok', reason: null }] })).toThrow(
      /deckt/,
    );
    const x = data();
    x.events.flags[0] = FLAG.SAMPLED_BELOW_F;
    expect(() => encodeRfl(x)).toThrow(/ausgeschlossenes Kennzeichen/);
    const y = data();
    y.events.v0[0] = 0;
    expect(() => encodeRfl(y)).toThrow(/V0 = 0 trotz pre/);
    const z = data();
    z.events.v1[1] = 0;
    expect(() => encodeRfl(z)).toThrow(/kein Kandidat/);
  });

  it('Decoder nimmt provisional: false an (künftige kalibrierte Regel), Encoder schreibt nur true', () => {
    const u8 = encodeRfl(data());
    const dv = new DataView(u8.buffer, u8.byteOffset);
    const hlen = dv.getUint32(4, true);
    const h = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + hlen))) as Record<
      string,
      unknown
    >;
    h.provisional = false;
    let json = JSON.stringify(h);
    json += ' '.repeat((8 - ((8 + json.length) % 8)) % 8);
    const hdr = new TextEncoder().encode(json);
    const out = new Uint8Array(8 + hdr.length + (u8.length - 8 - hlen));
    out.set(u8.subarray(0, 8));
    new DataView(out.buffer).setUint32(4, hdr.length, true);
    out.set(hdr, 8);
    out.set(u8.subarray(8 + hlen), 8 + hdr.length);
    expect(decodeRfl(out).meta.provisional).toBe(false);
  });

  it('Decoder liest ältere Antworten ohne v0MinUsdt/locMissingDays (Browser-Cache)', () => {
    const u8 = encodeRfl(data());
    const dv = new DataView(u8.buffer, u8.byteOffset);
    const hlen = dv.getUint32(4, true);
    const h = JSON.parse(new TextDecoder().decode(u8.subarray(8, 8 + hlen))) as Record<
      string,
      unknown
    >;
    delete h.v0MinUsdt;
    delete h.locMissingDays;
    let json = JSON.stringify(h);
    json += ' '.repeat((8 - ((8 + json.length) % 8)) % 8);
    const hdr = new TextEncoder().encode(json);
    const out = new Uint8Array(8 + hdr.length + (u8.length - 8 - hlen));
    out.set(u8.subarray(0, 8));
    new DataView(out.buffer).setUint32(4, hdr.length, true);
    out.set(hdr, 8);
    out.set(u8.subarray(8 + hlen), 8 + hdr.length);
    const d = decodeRfl(out);
    expect(d.meta.v0MinUsdt).toBe(0);
    expect(d.meta.locMissingDays).toBe(0);
  });

  it('sichtbar vorher ≥ wird geprüft', () => {
    // zweites Ereignis: V0 0,1 BTC · 55 100 = 5 510 USDT
    expect(() => encodeRfl(data({ v0MinUsdt: 5_511 }))).toThrow(/V0 unter v0MinUsdt/);
    expect(decodeRfl(encodeRfl(data({ v0MinUsdt: 5_510 }))).meta.v0MinUsdt).toBe(5_510);
  });

  it('fremdes Magic und Restbytes', () => {
    const u8 = encodeRfl(data());
    expect(() => decodeLiq(u8)).toThrow(/Magic/);
    const longer = new Uint8Array(u8.length + 8);
    longer.set(u8);
    expect(() => decodeRfl(longer)).toThrow(/Bytes nach/);
    const c = u8.slice();
    c[0] = 0;
    expect(() => decodeRfl(c)).toThrow(/Magic/);
  });
});
