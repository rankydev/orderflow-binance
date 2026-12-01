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
  const full: OiDayState = { n: 288, first: true, nx: null, status: null, fp: null };
  const OLD = T + 40 * DAY; // „jetzt" weit hinter dem REST-Horizont
  it('vollständig oder bestätigt; Slot `to` nötig', () => {
    const m = new Map<number, OiDayState>([
      [D, full],
      [D + 1, { n: 1, first: true, nx: null, status: null, fp: null }],
    ]);
    const f = (now = OLD) => oiSlotsFinal(T, T + DAY, (d) => m.get(d), now);
    expect(f()).toBe(true);
    m.set(D, { ...full, n: 287 });
    expect(f()).toBe(false);
    m.set(D, { ...full, n: 287, status: 'ok' });
    expect(f()).toBe(true);
    m.set(D, { ...full, n: 287, status: 'rejected' });
    expect(f()).toBe(false);
    m.set(D, full);
    m.set(D + 1, { n: 5, first: false, nx: null, status: null, fp: null });
    expect(f()).toBe(false);
    // 00:00 des Folgetags fehlt: Folgetag UND Tag D (Datei von D kann den Slot liefern) bestätigt
    m.set(D + 1, { n: 5, first: false, nx: null, status: 'missing', fp: null });
    expect(f()).toBe(false);
    m.set(D, { ...full, status: 'ok' });
    expect(f()).toBe(true);
  });

  it('bestätigt erst jenseits des REST-Horizonts (30 Tage), sonst kann REST noch nachfüllen', () => {
    const m = new Map<number, OiDayState>([
      [D, { ...full, n: 287, status: 'ok' }],
      [D + 1, { n: 1, first: true, nx: null, status: null, fp: null }],
    ]);
    const slotMax = T + DAY - 5 * MIN;
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d), slotMax + 30 * DAY)).toBe(false);
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d), slotMax + 30 * DAY + 1)).toBe(true);
  });

  it('fehlender 00:00-Slot am Anfang braucht auch die Bestätigung von d0 − 1', () => {
    const m = new Map<number, OiDayState>([
      [D, { n: 287, first: false, nx: null, status: 'ok', fp: null }],
      [D + 1, { n: 1, first: true, nx: null, status: null, fp: null }],
    ]);
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d), OLD)).toBe(false);
    m.set(D - 1, { ...full, status: 'ok' });
    expect(oiSlotsFinal(T, T + DAY, (d) => m.get(d), OLD)).toBe(true);
  });

  it('fehlende Kerzen werden unabhängig vom Rang gemerkt (auch unter pending)', () => {
    const missing = new Uint8Array(1440);
    const c = lzCodes(
      {
        from: T,
        to: T + DAY,
        dataFrom: 0,
        committedTo: T + 10 * MIN,
        day,
        holes: [T + 20 * MIN],
        oiTs: slots(T - 5 * MIN, T + DAY + 5 * MIN),
      },
      missing,
    );
    expect(c[20]).toBe(5); // pending
    expect(missing[20]).toBe(1);
    expect(missing.reduce((a, b) => a + b, 0)).toBe(1);
  });

  it('Version hängt nur vom Inhalt ab: keine Uhrzeit, jüngster OI-Punkt nur bis to + 30 min', () => {
    const to = (D + 1) * DAY;
    const v = (
      final: boolean,
      oiLast: number | null,
      fp: string | null = null,
      version = 1,
      n = full.n,
    ) =>
      lzVersion({
        parts: ['x'],
        d0: D,
        d1: D,
        to,
        barDay: () => ({ version, immutable: final }),
        oiDay: () => ({ ...full, n, fp }),
        final,
        oiLast,
      });
    // gleicher Inhalt → gleiche Version (die Funktion kennt keine Uhrzeit mehr)
    expect(v(false, to - 5 * MIN)).toBe(v(false, to - 5 * MIN));
    expect(v(true, 1)).toBe(v(true, 2));
    expect(v(true, 1, 'ok|a|1')).not.toBe(v(true, 1, 'ok|a|2'));
    // neue Minuten des Live-Tages (Tagesversion), neue OI-Punkte (Punkte je Tag) → neue Version
    expect(v(false, to - 5 * MIN, null, 2)).not.toBe(v(false, to - 5 * MIN));
    expect(v(false, to - 5 * MIN, null, 1, 100)).not.toBe(v(false, to - 5 * MIN));
    // jüngster Punkt: im Bereich und als Nachbar bis to + 30 min Teil des Inhalts, danach nicht mehr
    expect(v(false, to - 5 * MIN)).not.toBe(v(false, to - 10 * MIN));
    expect(v(false, to + 30 * MIN)).not.toBe(v(false, to + 25 * MIN));
    expect(v(false, to + 35 * MIN)).toBe(v(false, to + 3 * DAY));
    expect(v(false, null)).not.toBe(v(false, to + 35 * MIN));
  });

  it('Nachreview N2: Tagesstand des Vortags d0 − 1 (Anschluss des ersten Tages) geht in die Version ein', () => {
    const to = (D + 1) * DAY;
    const v = (prev: number | null) =>
      lzVersion({
        parts: ['x'],
        d0: D,
        d1: D,
        to,
        barDay: (d) =>
          d === D - 1
            ? prev === null
              ? null
              : { version: prev, immutable: true }
            : { version: 1, immutable: false },
        oiDay: () => full,
        final: false,
        oiLast: to - 5 * MIN,
      });
    expect(v(3)).toBe(v(3));
    expect(v(3)).not.toBe(v(4));
    expect(v(null)).not.toBe(v(3));
  });

  it('Nachreview N3: weitere Punkte am Tag d1 + 1 ändern die Version nicht, der Nachbar bis 00:30 schon', () => {
    const to = (D + 1) * DAY;
    const v = (next: OiDayState) =>
      lzVersion({
        parts: ['x'],
        d0: D,
        d1: D,
        to,
        barDay: () => ({ version: 1, immutable: false }),
        oiDay: (d) => (d === D + 1 ? next : full),
        final: false,
        oiLast: to + 3 * DAY,
      });
    const a = { n: 10, first: true, nx: 300, status: null, fp: null };
    expect(v({ ...a, n: 11 })).toBe(v(a)); // ein neuer Punkt am Nachmittag
    expect(v({ ...a, nx: null })).not.toBe(v(a)); // Nachbar fehlt (Fenster > 30 min)
    expect(v({ ...a, nx: 600 })).not.toBe(v(a));
    expect(v({ ...a, first: false })).not.toBe(v(a)); // Punkt um 00:00 = to
    expect(v({ ...a, fp: 'ok|x|1' })).not.toBe(v(a)); // Manifest (final)
  });
});
