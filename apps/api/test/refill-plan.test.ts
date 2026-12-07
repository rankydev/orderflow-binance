// Abdeckung, Unveränderlichkeit, Ausdünnung und Vorschlag der Refill-Antwort (rein, refill-plan.ts) sowie der
// SQL-Aufbau (nur geprüfte Literale, Ortsfilter nur auf Wunsch).
import { describe, expect, it } from 'vitest';
import {
  refillPlan,
  refillSuggestTo,
  refillThinK,
  type RefillDay,
  type RefillInfo,
} from '../src/refill-plan.ts';
import { refillSql } from '../src/routes/refills.ts';

const H = 3_600_000;
const DAY = 86_400_000;
const D = 20_700 * DAY;
const NOW = D + 10 * DAY;

const day = (state: string, f: number | null = 10_000, fp = state): RefillDay => ({
  state,
  fUsdt: f,
  rows: 1,
  fp,
  derived: true,
});

function info(days: [number, RefillDay][], gaps: RefillInfo['gaps'] = []): RefillInfo {
  return { days: new Map(days.map(([d, x]) => [Math.floor(d / DAY), x])), gaps };
}

describe('refillPlan', () => {
  it('ok-Tage, Lücke, nicht gerechneter Tag, laufender Tag', () => {
    const i = info(
      [
        [D, day('ok')],
        [D + DAY, day('tail_pending', 20_000)],
        [D + 2 * DAY, day('none', null)],
      ],
      [{ from: D + H, to: D + 2 * H, reason: 'book_invalid' }],
    );
    const p = refillPlan(D, D + 4 * DAY, i, D + 3 * DAY + H);
    expect(p.spans).toEqual([
      { from: D, to: D + H, status: 'ok', reason: null },
      { from: D + H, to: D + 2 * H, status: 'none', reason: 'gap' },
      { from: D + 2 * H, to: D + 2 * DAY, status: 'ok', reason: null },
      { from: D + 2 * DAY, to: D + 3 * DAY, status: 'none', reason: 'not_computed' },
      { from: D + 3 * DAY, to: D + 4 * DAY, status: 'none', reason: 'pending' },
    ]);
    expect(p.final).toBe(false);
    expect(p.storedMinUsdt).toBe(20_000);
    expect(p.storedDays).toEqual([D / DAY, D / DAY + 1]);
  });

  it('final nur, wenn alle berührten Tage ok und abgeschlossen sind', () => {
    const i = info([
      [D, day('ok')],
      [D + DAY, day('ok')],
    ]);
    expect(refillPlan(D, D + 2 * DAY, i, NOW).final).toBe(true);
    expect(refillPlan(D + H, D + 2 * H, i, NOW).final).toBe(true);
    expect(refillPlan(D, D + 3 * DAY, i, NOW).final).toBe(false);
    expect(refillPlan(D, D + DAY, null, NOW).final).toBe(false);
    expect(refillPlan(D, D + DAY, null, NOW).spans).toEqual([
      { from: D, to: D + DAY, status: 'none', reason: 'not_computed' },
    ]);
  });

  it('Fingerabdruck ändert sich nach Mitternacht (laufender Tag wird abgeschlossen), auch ohne neue Statuszeile', () => {
    const i = info([[D, day('ok')]]);
    const before = refillPlan(D, D + 2 * DAY, i, D + DAY + H);
    const after = refillPlan(D, D + 2 * DAY, i, D + 2 * DAY + H);
    expect(before.spans.at(-1)!.reason).toBe('pending');
    expect(after.spans.at(-1)!.reason).toBe('not_computed');
    expect(before.fingerprint).not.toBe(after.fingerprint);
  });

  it('tail_pending: gespeichert, aber nicht final; tail_open-Lücke als gap', () => {
    const i = info(
      [[D, day('tail_pending')]],
      [{ from: D + DAY - 30_000, to: D + DAY, reason: 'tail_open' }],
    );
    const p = refillPlan(D, D + DAY, i, NOW);
    expect(p.final).toBe(false);
    expect(p.storedDays).toEqual([D / DAY]);
    expect(p.spans).toEqual([
      { from: D, to: D + DAY - 30_000, status: 'ok', reason: null },
      { from: D + DAY - 30_000, to: D + DAY, status: 'none', reason: 'gap' },
    ]);
  });

  it('Fingerabdruck ändert sich mit einer Wiederholung (anderes Ende des Laufs) und mit Lücken', () => {
    const a = refillPlan(D, D + DAY, info([[D, day('ok', 10_000, 'ok|1')]]), NOW);
    const b = refillPlan(D, D + DAY, info([[D, day('ok', 10_000, 'ok|2')]]), NOW);
    const c = refillPlan(
      D,
      D + DAY,
      info([[D, day('ok', 10_000, 'ok|1')]], [{ from: D, to: D, reason: 'trades_gap' }]),
      NOW,
    );
    expect(a.fingerprint).not.toBe(b.fingerprint);
    expect(a.fingerprint).not.toBe(c.fingerprint);
    // eine Lücke [t, t] zählt als [t, t + 1)
    expect(c.spans[0]).toEqual({ from: D, to: D + 1, status: 'none', reason: 'gap' });
  });
});

describe('refillThinK', () => {
  it('null, wenn alles passt; sonst größtes k mit Σ min(c, k) ≤ max', () => {
    expect(refillThinK([3, 4], 7)).toBeNull();
    expect(refillThinK([6000, 6000], 10_000)).toBe(5000);
    expect(refillThinK([1, 1, 100], 10)).toBe(8);
    for (const counts of [[5, 9, 2, 40], [1000], [3, 3, 3, 3, 3]]) {
      const k = refillThinK(counts, 10)!;
      const s = (m: number) => counts.reduce((a, c) => a + Math.min(c, m), 0);
      expect(s(k)).toBeLessThanOrEqual(10);
      expect(s(k + 1)).toBeGreaterThan(10);
    }
  });
});

describe('refillSuggestTo', () => {
  const hours: [number, number][] = [
    [D, 4],
    [D + H, 4],
    [D + 2 * H, 4],
    [D + 3 * H, 4],
  ];
  it('größtes ausgerichtetes Ende in der Grenze', () => {
    expect(refillSuggestTo(hours, D, 60_000, 8)).toBe(D + 2 * H);
    expect(refillSuggestTo(hours, D, 4 * H, 8)).toBeNull(); // auf 4 h abgerundet = from
    expect(refillSuggestTo(hours, D, 60_000, 3)).toBeNull();
  });
});

describe('refillSql', () => {
  const q = {
    symId: 1,
    from: D,
    to: D + DAY,
    days: [D / DAY],
    tfSec: 60,
    tickUnits: 10,
    unitsPerUsdt: 100_000,
    minUsdt: 100_000,
    nPct: 50,
    xBp: 2,
    pre: true,
    v0MinUsdt: 0,
    maxRows: 10_000,
    levels: null,
  };
  it('Regel als ganzzahlige Bedingungen, Ortsfilter nur auf Wunsch', () => {
    const { text, params } = refillSql(q);
    expect(params).toEqual([1, `{${D / DAY}}`]);
    // nur gespeicherte Tage (M1)
    expect(text).toContain('floor(extract(epoch FROM e.t0))::int8 / 86400 = ANY($2::int8[])');
    expect(text).toContain('e.g * e.px::int8 >= 10000000000');
    expect(text).toContain('e.x10::int8 * 100000 < 2 * e.px::int8');
    expect(text).toContain('(e.g - (e.v0 - e.v1)) * 100 >= 50 * e.g');
    expect(text).toContain('FROM refill_cand e');
    expect(text).toContain(
      'e.ub >= least(15, greatest(0, floor(log(2::numeric, greatest((100000::numeric) / 10000, 1)))))',
    );
    expect(refillSql({ ...q, source: 'episode' }).text).toContain(
      '(e.g - (e.v0 - e.v1_1)) * 100 >= 50 * e.g',
    );
    expect(text).toContain('AND e.v0 > 0');
    expect(text).toContain('(e.flags & 33551) = 0');
    expect(text).not.toContain('bar_1m');
    expect(refillSql({ ...q, pre: false }).text).not.toContain('e.v0 > 0');
    expect(text).not.toContain('e.v0 * e.px');
    expect(refillSql({ ...q, v0MinUsdt: 5000 }).text).toContain('e.v0 * e.px::int8 >= 500000000');
    const lv = {
      d0: 20_701,
      pdh: [5_600_000],
      pdl: [5_400_000],
      vah: [null],
      val: [null],
      mFrom: D,
      hi4: [5_520_000, null],
      lo4: [5_480_000, null],
    };
    const l = refillSql({ ...q, levels: lv });
    // kein Verbund und keine Fensterfunktion in der Abfrage: Zugriff per Index in Feld-Parametern
    expect(l.text).not.toContain('bar_1m');
    expect(l.text).not.toContain('JOIN');
    // Tageszuordnung abgerundet (23:59:59,5 gehört zum selben Tag), Minuten ebenso
    expect(l.text).toContain('floor(extract(epoch FROM e.t0))::int8 / 86400 - 20701 + 1');
    expect(l.text).toContain(`floor(extract(epoch FROM e.t0))::int8 / 60 - ${D / 60_000} + 1`);
    expect(l.params).toEqual([
      1,
      '{5600000}',
      '{5400000}',
      '{NULL}',
      '{NULL}',
      '{5520000,NULL}',
      '{5480000,NULL}',
      `{${D / DAY}}`,
    ]);
    expect(l.text).toContain('= ANY($8::int8[])');
  });
  it('wirft bei nicht ganzzahligen Werten (kein SQL aus Zeichenketten)', () => {
    expect(() => refillSql({ ...q, nPct: 1.5 })).toThrow();
    expect(() =>
      refillSql({
        ...q,
        levels: {
          d0: 1,
          pdh: [Number.NaN],
          pdl: [1],
          vah: [1],
          val: [1],
          mFrom: D,
          hi4: [],
          lo4: [],
        },
      }),
    ).toThrow();
  });
});
