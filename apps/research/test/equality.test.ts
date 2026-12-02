// Gleichheit Forschungsbasis ↔ DB (LAB-2a): Export-Format, Vergleich je Tag (Zeilen, VP-Level, bar_1d).
import { describe, expect, it } from 'vitest';
import type { ResearchDay } from '../src/day.ts';
import { compareDay, dbKey, EQUALITY_DAYS, parseExport, researchBar } from '../src/equality.ts';

function rd(): ResearchDay {
  const n = (xs: (number | null)[]) => [...xs, ...new Array(1440 - xs.length).fill(null)];
  return {
    symbol: 'BTCUSDT',
    day: '2026-06-10',
    units: { priceDecimals: 2, qtyDecimals: 3, tickRefUnits: 10, vpRowPx: 1000 },
    vp: { px: [100_000, 101_000, 102_000], buy: [5, 20, 1], sell: [1, 10, 2] },
    agg: {
      o: n([null, 100_500, 101_000]),
      h: n([null, 101_500, 102_100]),
      l: n([null, 100_100, 100_900]),
      c: n([null, 101_000, 102_000]),
      buy: n([null, 7, 9]),
      sell: n([null, 3, 4]),
      dFromHigh: n([]),
      dFromLow: n([]),
    },
  } as unknown as ResearchDay;
}

const EXPORT = [
  'fp|BTCUSDT|2026-06-10|102000|1|2',
  'fp|BTCUSDT|2026-06-10|100000|5|1',
  'fp|BTCUSDT|2026-06-10|101000|20|10',
  'bar|BTCUSDT|2026-06-10|100500|102100|100100|102000|16|7',
  'irgendwas anderes',
  '',
].join('\n');

describe('Gleichheit Rohdatei ↔ DB', () => {
  it('Gleichheitstage: 11 BTC (mit 2026-10-30), 10 ETH', () => {
    expect(EQUALITY_DAYS.BTCUSDT).toHaveLength(11);
    expect(EQUALITY_DAYS.BTCUSDT).toContain('2026-10-30');
    expect(EQUALITY_DAYS.ETHUSDT).toHaveLength(10);
  });

  it('Export lesen (Zeilen sortiert) und gleich erkennen', () => {
    const m = parseExport(EXPORT);
    const d = m.get(dbKey('BTCUSDT', '2026-06-10'))!;
    expect(d.fp.map((r) => r.px)).toEqual([100_000, 101_000, 102_000]);
    expect(researchBar(rd())).toEqual(d.bar);
    const c = compareDay(rd(), d);
    expect(c.equal).toBe(true);
    expect(c.levels.research).toEqual(c.levels.db);
  });

  it('Abweichung in einer Zeile, im Tagesbalken oder fehlender Tag', () => {
    const m = parseExport(EXPORT.replace('101000|20|10', '101000|20|11'));
    const c = compareDay(rd(), m.get(dbKey('BTCUSDT', '2026-06-10')));
    expect(c.equal).toBe(false);
    expect(c.rows.differing).toBe(1);
    const b = parseExport(EXPORT.replace('|16|7', '|16|8'));
    expect(compareDay(rd(), b.get(dbKey('BTCUSDT', '2026-06-10'))).bar).toBe('differs');
    const none = compareDay(rd(), undefined);
    expect(none.equal).toBe(false);
    expect(none.notes.join()).toMatch(/fehlt/);
  });

  it('weist kaputte Exportzeilen ab', () => {
    expect(() => parseExport('fp|BTCUSDT|2026-06-10|1|2')).toThrow(/Feldern/);
    expect(() => parseExport('fp|BTCUSDT|2026-06-10|1.5|2|3')).toThrow(/ganze Zahl/);
    expect(() => parseExport('fp|BTCUSDT|2026-13-10|1|2|3')).toThrow();
  });
});
