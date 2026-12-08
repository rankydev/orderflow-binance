// Auszählung der CVD-Divergenz (cvd-div-count.ts): Tageszuordnung, Zusammenfassen, Endzustände ohne Aufteilung
// bestätigt/verworfen, Perzentil, Level-Eingabe (nur aus dem Vortag).
import type { DivCandle, DivEvent, DivMarker } from '@orderflow/core/cvd-div';
import { describe, expect, it } from 'vitest';
import { countEvents, levelsByDay, pct } from '../src/cvd-div-count.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const D = 20_600;
const T = D * DAY;

const mk = (id: number, kind: DivMarker['kind'], over: Partial<DivMarker> = {}): DivMarker => ({
  id,
  kind,
  side: 'up',
  art: 'A',
  level: 100,
  band: 1,
  p1: 100,
  e1: T,
  start2: T + 10 * MIN,
  p2: 100,
  e2: T + 10 * MIN,
  dC: -5,
  vol: 100,
  r: -0.05,
  c0: 100,
  atr0: 1,
  x: 3,
  state: 'vorlaeufig',
  tProv: T + 12 * MIN,
  tDecided: null,
  reason: null,
  ...over,
});

describe('countEvents', () => {
  it('zählt je Tag „bekannt", fasst gleiche Seite/Minute zusammen, Entscheidungen ohne Aufteilung', () => {
    const ev: DivEvent[] = [
      {
        type: 'test',
        t: T + 11 * MIN,
        kind: 'pdh',
        side: 'up',
        level: 100,
        second: true,
        e1: T,
        start: T + 10 * MIN,
      },
      { type: 'marker', t: T + 12 * MIN, marker: mk(1, 'pdh') },
      { type: 'marker', t: T + 12 * MIN, marker: mk(2, 'vah') },
      {
        type: 'marker',
        t: T + 14 * MIN,
        marker: mk(1, 'pdh', { state: 'bestaetigt', tDecided: T + 14 * MIN }),
      },
      {
        type: 'marker',
        t: T + 13 * MIN,
        marker: mk(2, 'vah', { state: 'verworfen', reason: 'durchbruch', tDecided: T + 13 * MIN }),
      },
      // Kerzenschluss 00:00 des Folgetags gehört noch zum Tag D
      {
        type: 'test',
        t: T + DAY,
        kind: 'pdl',
        side: 'down',
        level: 100,
        second: false,
        e1: null,
        start: T + DAY - MIN,
      },
      // Tag außerhalb: nicht gezählt
      {
        type: 'marker',
        t: T + DAY + 5 * MIN,
        marker: mk(3, 'val', { tProv: T + DAY + 5 * MIN }),
      },
    ];
    const r = countEvents(ev, new Set([D]));
    expect(r.tests.get(D)).toBe(2);
    expect(r.second.get(D)).toBe(1);
    expect(r.prov.get(D)).toBe(2);
    expect(r.provDedup.get(D)).toBe(1);
    expect(Object.fromEntries(r.finals)).toEqual({ entschieden: 2 });
    expect(r.tToProv).toEqual([1, 1]);
    expect(r.tToDecide.sort()).toEqual([1, 2]);
  });

  it('Entscheidung am Folgetag (außerhalb der Zähltage) zählt für den gezählten Marker', () => {
    const r = countEvents(
      [
        { type: 'marker', t: T + 12 * MIN, marker: mk(1, 'pdh') },
        {
          type: 'marker',
          t: T + DAY + 5 * MIN,
          marker: mk(1, 'pdh', { state: 'abgelaufen', tDecided: T + DAY + 5 * MIN }),
        },
      ],
      new Set([D]),
    );
    expect(Object.fromEntries(r.finals)).toEqual({ abgelaufen: 1 });
  });

  it('offene Marker am Ende zählen als „offen"', () => {
    const r = countEvents(
      [{ type: 'marker', t: T + 12 * MIN, marker: mk(1, 'pdh') }],
      new Set([D]),
    );
    expect(Object.fromEntries(r.finals)).toEqual({ offen: 1 });
  });
});

describe('levelsByDay', () => {
  const day = (d: number, hi: number): { candles: DivCandle[]; profile: null } => ({
    candles: [{ t: d * DAY, h: hi, l: hi - 50, c: hi - 10, buy: 1, sell: 1 }],
    profile: null,
  });

  it('Level von Tag d kommen nur aus d − 1: Änderung an Tag d ändert sie nicht, nur die von d + 1', () => {
    const a = new Map([
      [D - 1, day(D - 1, 1000)],
      [D, day(D, 2000)],
      [D + 1, day(D + 1, 3000)],
    ]);
    const b = new Map(a).set(D, day(D, 9999));
    const la = levelsByDay(a, D, D + 1);
    const lb = levelsByDay(b, D, D + 1);
    expect(la.get(D)).toEqual(lb.get(D));
    expect(la.get(D)).toMatchObject({ day: D, pdh: 1000, pdl: 950 });
    expect(lb.get(D + 1)).toMatchObject({ pdh: 9999 });
  });

  it('fehlender oder leerer Vortag → keine Level', () => {
    const m = new Map([[D, day(D, 2000)]]);
    expect(levelsByDay(m, D, D).get(D)).toEqual({
      day: D,
      pdh: null,
      pdl: null,
      vah: null,
      val: null,
    });
  });
});

describe('pct', () => {
  it('nächster Rang', () => {
    expect(pct([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(pct([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 10)).toBe(1);
    expect(pct([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(pct([], 50)).toBeNaN();
  });
});
