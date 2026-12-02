// Umzug computeTpo nach core (KONZEPT-DAILY-BIAS §7.2, LAB-2a): die Kernfassung rechnet bitgleich wie die
// unveränderte Web-Fassung (Kopie in fixtures/tpo-legacy.ts) – auf zufälligen Tagen mit Lücken,
// Teilblöcken, Tagesversatz und Datenbereich. Der Gleichheitstest auf echten Tagen läuft als Golden-Test
// in apps/research (tpo-move.golden.test.ts).
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import * as core from '../src/index.ts';
import * as legacy from './fixtures/tpo-legacy.ts';

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 6, 1);

const dayArb = fc.record({
  offsetH: fc.constantFrom(0, 2, -3),
  blockMin: fc.constantFrom(5, 15, 30, 60),
  ibMin: fc.constantFrom(30, 60, 90),
  vaPct: fc.constantFrom(60, 70, 100),
  width: fc.constantFrom(1, 7, 100),
  bars: fc.array(
    fc.record({
      m: fc.integer({ min: -30, max: 1470 }),
      o: fc.integer({ min: 9_000, max: 11_000 }),
      d1: fc.integer({ min: 0, max: 300 }),
      d2: fc.integer({ min: 0, max: 300 }),
      c: fc.integer({ min: 0, max: 600 }),
    }),
    { maxLength: 300 },
  ),
  dataTo: fc.option(fc.integer({ min: 0, max: 1440 }), { nil: undefined }),
  dataFrom: fc.option(fc.integer({ min: 0, max: 1440 }), { nil: undefined }),
});

describe('computeTpo: core = Web-Fassung vor dem Umzug', () => {
  it('bitgleich auf zufälligen Tagen', () => {
    fc.assert(
      fc.property(dayArb, (x) => {
        const start = core.tpoDayStart(T0 / DAY, x.offsetH);
        const ms = [...new Set(x.bars.map((b) => b.m))].sort((a, b) => a - b);
        const by = new Map(x.bars.map((b) => [b.m, b]));
        const bars = {
          time: ms.map((m) => (start + m * 60_000) / 1000),
          open: ms.map((m) => by.get(m)!.o),
          high: ms.map((m) => by.get(m)!.o + by.get(m)!.d1),
          low: ms.map((m) => by.get(m)!.o - by.get(m)!.d2),
          close: ms.map(
            (m) =>
              by.get(m)!.o - by.get(m)!.d2 + Math.min(by.get(m)!.c, by.get(m)!.d1 + by.get(m)!.d2),
          ),
        };
        const o = { blockMin: x.blockMin, ibMin: x.ibMin, vaPct: x.vaPct };
        const to = x.dataTo === undefined ? Infinity : start + x.dataTo * 60_000;
        const from = x.dataFrom === undefined ? -Infinity : start + x.dataFrom * 60_000;
        const a = core.computeTpo(bars, start, o, x.width, to, from);
        const b = legacy.computeTpo(bars, start, o, x.width, to, from);
        expect(a).toEqual(b);
      }),
      { numRuns: 300, seed: 20261202 },
    );
  });

  it('Tag- und Block-Helfer unverändert', () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 19_000, max: 21_000 }),
        fc.integer({ min: -12, max: 12 }),
        fc.integer({ min: 0, max: 2 * DAY }),
        fc.constantFrom(5, 30, 60),
        (d, h, dt, bm) => {
          expect(core.tpoDayStart(d, h)).toBe(legacy.tpoDayStart(d, h));
          const t = d * DAY + dt;
          expect(core.tpoDayOf(t, h)).toBe(legacy.tpoDayOf(t, h));
          const s = core.tpoDayStart(d, h);
          expect(core.blockOf(Math.floor(t / 1000), s, bm)).toBe(
            legacy.blockOf(Math.floor(t / 1000), s, bm),
          );
        },
      ),
      { numRuns: 200, seed: 7 },
    );
    expect(core.DAY_MS).toBe(legacy.DAY_MS);
  });
});
