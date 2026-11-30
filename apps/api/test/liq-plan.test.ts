// Abdeckung/Unveränderlichkeit der Liquidations-Antwort (liq-plan.ts) und Bar-Spalten (Seitenbedeutung).
import { describe, expect, it } from 'vitest';
import { LIQ_FINAL_MARGIN_MS, liqEdge, liqPlan, thinK } from '../src/liq-plan.ts';
import { barColumns } from '../src/routes/liquidations.ts';

const H = 3_600_000;
const T = 1_764_460_800_000;

describe('liqPlan', () => {
  it('nie aufgezeichnet: alles not_recorded (vor jetzt), danach pending', () => {
    const p = liqPlan(T, T + 4 * H, null, T + 3 * H);
    expect(p.spans).toEqual([
      { from: T, to: T + 3 * H, status: 'none', reason: 'not_recorded' },
      { from: T + 3 * H, to: T + 4 * H, status: 'none', reason: 'pending' },
    ]);
    expect(p.final).toBe(false);
    expect(p.recordingSince).toBeNull();
  });
  it('Beginn, geschlossene und offene Lücke', () => {
    const book = {
      recordingSince: T + H,
      lastWritten: T + 10 * H,
      liqWritten: null,
      liqGaps: [
        { from: T + 2 * H, to: T + 2 * H + 60_000 },
        { from: T + 5 * H, to: null },
      ],
    };
    const p = liqPlan(T, T + 8 * H, book, T + 7 * H);
    expect(p.spans).toEqual([
      { from: T, to: T + H, status: 'none', reason: 'not_recorded' },
      { from: T + H, to: T + 2 * H, status: 'ok', reason: null },
      { from: T + 2 * H, to: T + 2 * H + 60_000, status: 'none', reason: 'gap' },
      { from: T + 2 * H + 60_000, to: T + 5 * H, status: 'ok', reason: null },
      // offene Lücke hat Vorrang vor pending (Ausfall bleibt sichtbar)
      { from: T + 5 * H, to: T + 8 * H, status: 'none', reason: 'gap' },
    ]);
    expect(p.final).toBe(false);
  });
  it('Ausfall des Liquidations-Stroms: Rand eingefroren vor der Lücke, die Lücke bleibt „gap"', () => {
    const book = {
      recordingSince: T,
      lastWritten: T + 9 * H,
      liqWritten: T + 4 * H, // Wasserstand steht (E-Deckel)
      liqGaps: [{ from: T + 4 * H + 30_000, to: null }],
    };
    const edge = T + 4 * H; // eingefroren
    const p = liqPlan(T, T + 6 * H, book, edge);
    expect(p.spans).toEqual([
      { from: T, to: T + 4 * H, status: 'ok', reason: null },
      { from: T + 4 * H, to: T + 4 * H + 30_000, status: 'none', reason: 'pending' },
      { from: T + 4 * H + 30_000, to: T + 6 * H, status: 'none', reason: 'gap' },
    ]);
    expect(p.final).toBe(false);
    // vor der Lücke und genug vor dem Wasserstand: final (unverändert sicher)
    expect(liqPlan(T, T + 3 * H, book, edge).final).toBe(true);
  });
  it('final nur mit Abstand zu last_written und ohne offene Lücke davor', () => {
    const book = { recordingSince: T, lastWritten: T + 2 * H, liqGaps: [], liqWritten: null };
    expect(liqPlan(T, T + H, book, T + 3 * H).final).toBe(true);
    expect(liqPlan(T, T + 2 * H - LIQ_FINAL_MARGIN_MS, book, T + 3 * H).final).toBe(true);
    expect(liqPlan(T, T + 2 * H - LIQ_FINAL_MARGIN_MS + 60_000, book, T + 3 * H).final).toBe(false);
    const open = { ...book, liqGaps: [{ from: T + H / 2, to: null }] };
    expect(liqPlan(T, T + H / 4, open, T + 3 * H).final).toBe(true);
    expect(liqPlan(T, T + H, open, T + 3 * H).final).toBe(false);
  });
  it('Fingerabdruck nur aus Lücken im Bereich', () => {
    const a = {
      recordingSince: T,
      lastWritten: T + 9 * H,
      liqWritten: null,
      liqGaps: [{ from: T + 8 * H, to: null }],
    };
    const b = { ...a, liqGaps: [] };
    expect(liqPlan(T, T + H, a, T + 9 * H).fingerprint).toBe(
      liqPlan(T, T + H, b, T + 9 * H).fingerprint,
    );
  });
  it('liqEdge: 3 s Schreibverzug, auf 10 s abgerundet', () => {
    expect(liqEdge(T + 12_345)).toBe(T);
    expect(liqEdge(T + 13_000)).toBe(T + 10_000);
  });
  it('einzeln verworfene Liquidation (Lücke [t, t]) ist eine Lücke (geschlossen: trotzdem final)', () => {
    const book = {
      recordingSince: T,
      lastWritten: T + 10 * H,
      liqWritten: null,
      liqGaps: [{ from: T + 1000, to: T + 1000 }],
    };
    const p = liqPlan(T, T + H, book, T + 9 * H);
    expect(p.spans.map((x) => x.reason)).toEqual([null, 'gap', null]);
    expect(p.spans[1]).toMatchObject({ from: T + 1000, to: T + 1001 });
    expect(p.final).toBe(true);
  });
  it('final unabhängig von not_recorded/geschlossenen Lücken; nie mit offener Lücke oder pending', () => {
    const book = {
      recordingSince: T + 5 * H,
      lastWritten: T + 6 * H,
      liqWritten: T + 9 * H,
      liqGaps: [{ from: T + 7 * H, to: T + 7 * H + 60_000 }],
    };
    // ganz vor dem Beginn: final (Wasserstand weit dahinter)
    expect(liqPlan(T, T + 2 * H, book, T + 9 * H).final).toBe(true);
    // über Beginn und geschlossene Lücke: final, Wasserstand (nicht last_written) zählt
    expect(liqPlan(T, T + 8 * H, book, T + 9 * H).final).toBe(true);
    // zu nah am Wasserstand
    expect(liqPlan(T, T + 9 * H - 60_000, book, T + 9 * H).final).toBe(false);
    // offene Lücke vor to
    const open = { ...book, liqGaps: [{ from: T + 3 * H, to: null }] };
    expect(liqPlan(T, T + 4 * H, open, T + 9 * H).final).toBe(false);
    // ohne Wasserstand und ohne last_written (nie gelaufen): nie final
    expect(liqPlan(T, T + H, null, T + 9 * H).final).toBe(false);
  });
  it('Rand = min(jetzt − 3 s, Wasserstand), auf 10 s abgerundet', () => {
    const now = T + 3 * H;
    expect(liqEdge(now, { liqWritten: null })).toBe(T + 3 * H - 10_000);
    // Schreiben verspätet (Wasserstand 2 min zurück): Rand bleibt am Wasserstand
    expect(liqEdge(now, { liqWritten: now - 125_000 })).toBe(now - 130_000);
    expect(liqEdge(now, { liqWritten: now })).toBe(T + 3 * H - 10_000);
  });
});

describe('thinK', () => {
  it('größtes k mit Σ min(c, k) ≤ maxRows', () => {
    expect(thinK([1, 2, 3], 10)).toBeNull();
    expect(thinK([5, 5, 1], 7)).toBe(3);
    expect(thinK([10, 10], 5)).toBe(2);
  });
});

describe('barColumns: Orderseite → Position', () => {
  it('BUY (1) = Short liquidiert, SELL (2) = Long liquidiert; größtes je Bar', () => {
    const c = barColumns([
      { bar: 100, side: 1, count: 2, sum: 300, max: 200, over: 1 },
      { bar: 100, side: 2, count: 1, sum: 500, max: 500, over: 1 },
      { bar: 200, side: 1, count: 1, sum: 50, max: 50, over: 0 },
    ]);
    expect([...c.bar]).toEqual([100, 200]);
    expect([...c.longN]).toEqual([500, 0]);
    expect([...c.shortN]).toEqual([300, 50]);
    expect([...c.longC]).toEqual([1, 0]);
    expect([...c.shortC]).toEqual([2, 1]);
    expect([...c.maxN]).toEqual([500, 50]);
    expect([...c.maxPos]).toEqual([1, 2]);
  });
});
