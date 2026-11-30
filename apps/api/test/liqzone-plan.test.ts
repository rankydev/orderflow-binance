// Abdeckung, final und Version der Liquidationszonen-Eingaben (rein).
import { describe, expect, it } from 'vitest';
import { lzCodes, lzSpans, lzVersion, oiSlotsFinal, type OiDayState } from '../src/liqzone-plan.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const D = 20_700;
const T = D * DAY;
const slots = (a: number, b: number, skip: number[] = []) => {
  const out: number[] = [];
  for (let t = a; t <= b; t += 5 * MIN) if (!skip.includes(t)) out.push(t);
  return out;
};
const day = () => ({ hasData: true, immutable: true });

describe('lzCodes/lzSpans', () => {
  it('Rangfolge: not_available > pending > bars_missing > oi_gap > oi_interp > bars_provisional', () => {
    const c = lzCodes({
      from: T,
      to: T + DAY,
      dataFrom: T,
      committedTo: T + 20 * 60 * MIN,
      day: () => ({ hasData: true, immutable: false }),
      holes: [T + 61 * MIN, T + 200 * MIN],
      // erster Punkt 00:10 (davor nichts) → not_available; 01:00 → 01:20 interp (enthält Lücke 01:01);
      // 03:00 → 04:00 gap (enthält Lücke 03:20); letzter Punkt 22:00 → danach pending
      oiTs: [
        ...slots(T + 10 * MIN, T + 60 * MIN),
        ...slots(T + 80 * MIN, T + 180 * MIN),
        ...slots(T + 240 * MIN, T + 22 * 60 * MIN),
      ],
    });
    const s = lzSpans(T, c);
    expect(s.map((x) => [(x.from - T) / MIN, (x.to - T) / MIN, x.reason])).toEqual([
      [0, 10, 'not_available'],
      [10, 60, 'bars_provisional'],
      [60, 61, 'oi_interp'],
      [61, 62, 'bars_missing'],
      [62, 80, 'oi_interp'],
      [80, 180, 'bars_provisional'],
      [180, 200, 'oi_gap'],
      [200, 201, 'bars_missing'],
      [201, 240, 'oi_gap'],
      [240, 1200, 'bars_provisional'],
      [1200, 1440, 'pending'],
    ]);
    expect(s[2]!.status).toBe('partial');
    expect(s[3]!.status).toBe('none');
  });

  it('Live-Tag vor dem Aufzeichnungsbeginn und Tage ohne Stand', () => {
    const c = lzCodes({
      from: T,
      to: T + 2 * DAY,
      dataFrom: 0,
      committedTo: T + 2 * DAY,
      day: (d) =>
        d === D
          ? {
              hasData: true,
              immutable: false,
              live: { recordedFrom: T + 30 * MIN, recordedTo: T + DAY - MIN },
            }
          : undefined,
      holes: [],
      oiTs: slots(T - 5 * MIN, T + 2 * DAY + 5 * MIN),
    });
    expect(lzSpans(T, c).map((x) => [(x.from - T) / MIN, (x.to - T) / MIN, x.reason])).toEqual([
      [0, 30, 'bars_missing'],
      [30, 1439, 'bars_provisional'],
      [1439, 1440, 'pending'],
      [1440, 2880, 'bars_missing'],
    ]);
  });

  it('ohne OI: alles not_available; Datenbeginn schneidet', () => {
    const c = lzCodes({
      from: T,
      to: T + DAY,
      dataFrom: T + DAY,
      committedTo: null,
      day,
      holes: [],
      oiTs: [],
    });
    expect(lzSpans(T, c)).toEqual([
      { from: T, to: T + DAY, status: 'none', reason: 'not_available' },
    ]);
  });
});

describe('oiSlotsFinal und Version', () => {
  const full: OiDayState = { n: 288, first: true, status: null, fp: null };
  it('vollständig oder bestätigt; Slot `to` nötig', () => {
    const m = new Map<number, OiDayState>([
      [D, full],
      [D + 1, { n: 1, first: true, status: null, fp: null }],
    ]);
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d))).toBe(true);
    m.set(D, { ...full, n: 287 });
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d))).toBe(false);
    m.set(D, { ...full, n: 287, status: 'ok' });
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d))).toBe(true);
    m.set(D, { ...full, n: 287, status: 'rejected' });
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d))).toBe(false);
    m.set(D, full);
    m.set(D + 1, { n: 5, first: false, status: null, fp: null });
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d))).toBe(false);
    m.set(D + 1, { n: 5, first: false, status: 'missing', fp: null });
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d))).toBe(true);
  });

  it('Version: final unabhängig von „jetzt", nicht final je Minute neu', () => {
    const v = (final: boolean, nowMinute: number, fp: string | null = null) =>
      lzVersion({
        parts: ['x'],
        d0: D,
        d1: D,
        barDay: () => ({ version: 1, immutable: true }),
        oiDay: () => ({ ...full, fp }),
        final,
        nowMinute,
        oiLast: 5,
      });
    expect(v(true, 1)).toBe(v(true, 2));
    expect(v(false, 1)).not.toBe(v(false, 2));
    expect(v(true, 1, 'ok|a|1')).not.toBe(v(true, 1, 'ok|a|2'));
  });
});
