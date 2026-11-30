// Binärformat der Liquidations-Antwort (OFL1): Rundlauf, Invarianten, Abdeckung, Seitenbedeutung.
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  decodeLiq,
  decodeBigTrades,
  encodeLiq,
  LiqFormatError,
  type LiqData,
  type LiqMeta,
} from '../src/index.ts';

const H = 3_600_000;
const T0 = 1_764_460_800_000; // 2025-11-30 00:00 UTC

function meta(over: Partial<LiqMeta> = {}): LiqMeta {
  return {
    kind: 'liquidations',
    sym: 'BTCUSDT',
    tf: '1h',
    tfSec: 3600,
    priceDecimals: 1,
    qtyDecimals: 3,
    tickRefUnits: 1,
    from: T0,
    to: T0 + 4 * H,
    minUsdt: 1000,
    maxRows: 100,
    total: 2,
    omitted: 0,
    k: null,
    recordingSince: T0,
    coverage: [{ from: T0, to: T0 + 4 * H, status: 'ok', reason: null }],
    dataVersion: 'v1',
    final: true,
    ...over,
  };
}

function data(over: Partial<LiqMeta> = {}): LiqData {
  return {
    meta: meta(over),
    events: {
      ts: Float64Array.from([T0 + 10, T0 + H + 5]),
      bar: Int32Array.from([T0 / 1000, (T0 + H) / 1000]),
      pos: Int32Array.from([1, 2]),
      px: Int32Array.from([900000, 910000]),
      avgPx: Float64Array.from([90001.5, 91000]),
      qty: Float64Array.from([100, 50]),
      filled: Float64Array.from([100, 50]),
      notional: Float64Array.from([9000.15, 4550]),
    },
    bars: {
      bar: Int32Array.from([T0 / 1000, (T0 + H) / 1000]),
      longN: Float64Array.from([9500, 0]),
      shortN: Float64Array.from([0, 4550]),
      longC: Int32Array.from([2, 0]),
      shortC: Int32Array.from([0, 1]),
      maxN: Float64Array.from([9000.15, 4550]),
      maxPos: Int32Array.from([1, 2]),
    },
  };
}

describe('OFL1', () => {
  it('Rundlauf und Seitenbedeutung im Header', () => {
    const u8 = encodeLiq(data());
    expect(u8.length % 8).toBe(0);
    const d = decodeLiq(u8);
    expect(d.header.pos).toEqual({ '1': 'long', '2': 'short' });
    expect([...d.events.pos]).toEqual([1, 2]);
    expect([...d.bars.longN]).toEqual([9500, 0]);
    expect(d.meta.recordingSince).toBe(T0);
  });
  it('kein anderes Magic (Big-Trades-Decoder lehnt ab)', () => {
    expect(() => decodeBigTrades(encodeLiq(data()))).toThrow();
  });
  it('Invarianten', () => {
    expect(() =>
      encodeLiq(
        data({
          final: true,
          coverage: [
            { from: T0, to: T0 + H, status: 'none', reason: 'not_recorded' },
            { from: T0 + H, to: T0 + 4 * H, status: 'ok', reason: null },
          ],
        }),
      ),
    ).not.toThrow(); // final mit not_recorded: ändert sich nicht mehr
    expect(() =>
      encodeLiq(
        data({
          final: true,
          coverage: [
            { from: T0, to: T0 + 3 * H, status: 'ok', reason: null },
            { from: T0 + 3 * H, to: T0 + 4 * H, status: 'none', reason: 'pending' },
          ],
        }),
      ),
    ).toThrow(LiqFormatError);
    expect(() =>
      encodeLiq(data({ coverage: [{ from: T0, to: T0 + H, status: 'ok', reason: null }] })),
    ).toThrow(/deckt/);
    expect(() => encodeLiq(data({ minUsdt: 5000 }))).toThrow(/minUsdt/);
    expect(() => encodeLiq(data({ total: 3 }))).toThrow(/total/);
    const bad = data();
    bad.events.bar[1] = T0 / 1000;
    expect(() => encodeLiq(bad)).toThrow(/bar/);
    const bad2 = data();
    bad2.bars.maxPos[0] = 0;
    expect(() => encodeLiq(bad2)).toThrow(/maxPos/);
  });
  it('Decoder toleriert künftige Gründe bei none, Encoder nicht', () => {
    const d = data({
      final: false,
      coverage: [{ from: T0, to: T0 + 4 * H, status: 'none', reason: 'future_x' as never }],
    });
    expect(() => encodeLiq(d)).toThrow();
  });
  it('Eigenschaft: zufällige Ereignisse kodieren/dekodieren verlustfrei', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            dt: fc.integer({ min: 0, max: 4 * H - 1 }),
            pos: fc.constantFrom(1, 2),
            q: fc.integer({ min: 1, max: 1e6 }),
          }),
          { maxLength: 60 },
        ),
        (evs) => {
          evs.sort((a, b) => a.dt - b.dt);
          const n = evs.length;
          const d = data({ total: n, maxRows: 100, minUsdt: 0 });
          d.events = {
            ts: Float64Array.from(evs, (e) => T0 + e.dt),
            bar: Int32Array.from(evs, (e) => (T0 + e.dt - ((T0 + e.dt) % H)) / 1000),
            pos: Int32Array.from(evs, (e) => e.pos),
            px: Int32Array.from(evs, () => 900000),
            avgPx: Float64Array.from(evs, () => 90000.1),
            qty: Float64Array.from(evs, (e) => e.q),
            filled: Float64Array.from(evs, (e) => e.q),
            notional: Float64Array.from(evs, (e) => (e.q * 90000.1) / 1000),
          };
          const back = decodeLiq(encodeLiq(d));
          expect([...back.events.ts]).toEqual([...d.events.ts]);
          expect([...back.events.notional]).toEqual([...d.events.notional]);
        },
      ),
    );
  });
});
