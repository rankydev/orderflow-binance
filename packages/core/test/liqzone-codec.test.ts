// Binärformat der Liquidationszonen-Eingaben (OFZ1): Rundlauf, Invarianten, Abdeckung, Fuzz.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  decodeLiq,
  decodeLzInput,
  encodeLzInput,
  LzFormatError,
  type LzInputData,
  type LzInputMeta,
} from '../src/index.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const T0 = 1_780_272_000_000; // 2026-06-01 00:00 UTC

function meta(over: Partial<LzInputMeta> = {}): LzInputMeta {
  return {
    kind: 'liqzone-input',
    sym: 'BTCUSDT',
    from: T0,
    to: T0 + DAY,
    priceDecimals: 2,
    qtyDecimals: 3,
    tickRefUnits: 10,
    gridUnits: 1000,
    oiSince: T0 - 30 * DAY,
    coverage: [
      { from: T0, to: T0 + 600 * MIN, status: 'ok', reason: null },
      { from: T0 + 600 * MIN, to: T0 + 610 * MIN, status: 'none', reason: 'bars_missing' },
      { from: T0 + 610 * MIN, to: T0 + DAY, status: 'partial', reason: 'oi_interp' },
    ],
    dataVersion: 'v1',
    final: true,
    modelHint: 'LZ1',
    ...over,
  };
}

function data(over: Partial<LzInputMeta> = {}): LzInputData {
  const n = 1440;
  const lo = new Int32Array(n);
  const hi = new Int32Array(n);
  const buyQ = new Float64Array(n);
  const sellQ = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    if (i >= 600 && i < 610) continue;
    if (i % 97 === 5) continue; // Minute ohne Handel
    lo[i] = 9_000_000 + i;
    hi[i] = lo[i]! + (i % 300);
    buyQ[i] = 1000 + i;
    sellQ[i] = 2000 + 2 * i;
  }
  const oiTs = Float64Array.from({ length: 289 }, (_, j) => T0 + j * 5 * MIN).filter(
    (t) => t !== T0 + 700 * MIN,
  );
  const oi = Float64Array.from(oiTs, (_, j) => 8_000_000 + j);
  return { meta: meta(over), minutes: { lo, hi, buyQ, sellQ }, oi: { oiTs, oi } };
}

describe('OFZ1', () => {
  it('Rundlauf, 8-Byte-Ausrichtung, eigenes Magic', () => {
    const d = data();
    const u8 = encodeLzInput(d);
    expect(u8.length % 8).toBe(0);
    expect(new TextDecoder().decode(u8.subarray(0, 4))).toBe('OFZ1');
    const r = decodeLzInput(u8);
    expect(r.meta).toEqual(d.meta);
    expect(r.header.n).toBe(1440);
    expect(r.header.m).toBe(288);
    expect([...r.minutes.lo]).toEqual([...d.minutes.lo]);
    expect([...r.minutes.sellQ]).toEqual([...d.minutes.sellQ]);
    expect([...r.oi.oiTs]).toEqual([...d.oi.oiTs]);
    expect([...r.oi.oi]).toEqual([...d.oi.oi]);
    // ArrayBuffer und unausgerichtete Kopie
    expect(decodeLzInput(u8.slice().buffer).meta.dataVersion).toBe('v1');
    const shifted = new Uint8Array(u8.length + 3);
    shifted.set(u8, 3);
    expect(decodeLzInput(shifted.subarray(3)).header.m).toBe(288);
    // anderes Format liest es nicht
    expect(() => decodeLiq(u8)).toThrow();
  });

  it('Header-Invarianten', () => {
    const bad: [Partial<LzInputMeta>, RegExp][] = [
      [{ from: T0 + MIN }, /ausgerichtet/],
      [
        { final: true, coverage: [{ from: T0, to: T0 + DAY, status: 'none', reason: 'pending' }] },
        /pending/,
      ],
      [{ coverage: [{ from: T0, to: T0 + DAY - MIN, status: 'ok', reason: null }] }, /deckt/],
      [
        { coverage: [{ from: T0, to: T0 + DAY, status: 'ok', reason: 'oi_gap' as never }] },
        /ok mit Grund/,
      ],
      [{ coverage: [{ from: T0, to: T0 + DAY, status: 'none', reason: 'oi_gap' }] }, /passt nicht/],
      [
        { coverage: [{ from: T0, to: T0 + DAY, status: 'partial', reason: 'neu' as never }] },
        /Grund/,
      ],
      [{ gridUnits: 0 }, /gridUnits/],
      [{ oiSince: T0 + 1 }, /oiSince/],
      [{ modelHint: 'LZ2' as never }, /modelHint/],
    ];
    for (const [o, re] of bad) expect(() => encodeLzInput(data(o))).toThrow(re);
  });

  it('Inhalts-Invarianten', () => {
    const mut = (f: (d: LzInputData) => void) => {
      const d = data();
      f(d);
      return () => encodeLzInput(d);
    };
    expect(mut((d) => (d.minutes.hi[0] = d.minutes.lo[0]! - 1))).toThrow(/Low\/High/);
    expect(mut((d) => (d.minutes.lo[5] = 1))).toThrow(/ohne Umsatz/);
    expect(mut((d) => (d.minutes.buyQ[0] = 1.5))).toThrow(/Menge/);
    expect(
      mut((d) => ((d.minutes.buyQ[600] = 1), (d.minutes.lo[600] = 1), (d.minutes.hi[600] = 1))),
    ).toThrow(/bars_missing/);
    expect(mut((d) => (d.oi.oiTs[3] = d.oi.oiTs[2]!))).toThrow(/aufsteigend/);
    expect(mut((d) => (d.oi.oiTs[3] = d.oi.oiTs[3]! + 1))).toThrow(/Raster/);
    expect(mut((d) => (d.oi.oi[3] = 0))).toThrow(/Wert/);
    expect(
      mut((d) => {
        d.minutes.lo = d.minutes.lo.subarray(1);
      }),
    ).toThrow(/Länge|n passt/);
  });

  it('Decoder: künftige Gründe erlaubt, kaputte Daten abgelehnt', () => {
    const u8 = encodeLzInput(data());
    const hlen = new DataView(u8.buffer).getUint32(4, true);
    const json = new TextDecoder().decode(u8.subarray(8, 8 + hlen));
    const patched = json.replace('"reason":"oi_interp"', '"reason":"oi_neuxyz"');
    expect(patched.length).toBe(json.length);
    const v = u8.slice();
    v.set(new TextEncoder().encode(patched), 8);
    expect(decodeLzInput(v).meta.coverage[2]!.reason).toBe('oi_neuxyz');
    expect(() => decodeLzInput(u8.subarray(0, u8.length - 8))).toThrow(LzFormatError);
    const tail = new Uint8Array(u8.length + 8);
    tail.set(u8);
    expect(() => decodeLzInput(tail)).toThrow(/Bytes nach/);
    const magic = u8.slice();
    magic[3] = 0x32;
    expect(() => decodeLzInput(magic)).toThrow(/Magic/);
  });

  it('Fuzz: Rundlauf beliebiger gültiger Eingaben; Bitkipper nie ein stiller Erfolg mit falscher Länge', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 3 }),
        fc.array(
          fc.record({
            lo: fc.integer({ min: 1, max: 2_000_000_000 }),
            w: fc.integer({ min: 0, max: 10_000 }),
            b: fc.integer({ min: 0, max: 2 ** 40 }),
            s: fc.integer({ min: 0, max: 2 ** 40 }),
          }),
          { maxLength: 50 },
        ),
        fc.uniqueArray(fc.integer({ min: 0, max: 288 * 3 }), { maxLength: 40 }),
        fc.integer({ min: 0, max: 1_000_000 }),
        (days, rows, slots, flip) => {
          const n = days * 1440;
          const lo = new Int32Array(n);
          const hi = new Int32Array(n);
          const buyQ = new Float64Array(n);
          const sellQ = new Float64Array(n);
          rows.forEach((r, k) => {
            const i = (k * 7919) % n;
            if (r.b + r.s === 0) return;
            lo[i] = r.lo;
            hi[i] = Math.min(2 ** 31 - 1, r.lo + r.w);
            buyQ[i] = r.b;
            sellQ[i] = r.s;
          });
          const ts = slots
            .filter((x) => x <= 288 * days)
            .sort((a, b) => a - b)
            .map((x) => T0 + x * 5 * MIN);
          const d: LzInputData = {
            meta: meta({
              to: T0 + days * DAY,
              final: false,
              coverage: [{ from: T0, to: T0 + days * DAY, status: 'none', reason: 'pending' }],
            }),
            minutes: { lo, hi, buyQ, sellQ },
            oi: { oiTs: Float64Array.from(ts), oi: Float64Array.from(ts, (_, j) => j + 1) },
          };
          const u8 = encodeLzInput(d);
          const r = decodeLzInput(u8);
          expect(
            Buffer.from(r.minutes.buyQ.buffer, r.minutes.buyQ.byteOffset, n * 8).equals(
              Buffer.from(buyQ.buffer),
            ),
          ).toBe(true);
          expect([...r.oi.oiTs]).toEqual(ts);
          // ein beliebiges Byte kippen: entweder Fehler oder dieselbe Spaltenstruktur
          const v = u8.slice();
          const pos = flip % v.length;
          v[pos] = v[pos]! ^ 0x41;
          try {
            const x = decodeLzInput(v);
            expect(x.header.n).toBe(n);
            expect(x.header.m).toBe(ts.length);
          } catch (e) {
            expect(e).toBeInstanceOf(LzFormatError);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
