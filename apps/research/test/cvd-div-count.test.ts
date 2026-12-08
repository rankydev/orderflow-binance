// Auszählung der CVD-Divergenz (cvd-div-count.ts): Tageszuordnung, Zusammenfassen, Endzustände, Perzentil.
import type { DivEvent, DivMarker } from '@orderflow/core/cvd-div';
import { describe, expect, it } from 'vitest';
import { countEvents, pct } from '../src/cvd-div-count.ts';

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
  state: 'vorlaeufig',
  tProv: T + 12 * MIN,
  tDecided: null,
  reason: null,
  ...over,
});

describe('countEvents', () => {
  it('zählt je Tag „bekannt", fasst gleiche Seite/Art/Zeitpunkt zusammen, Endzustand je Marker', () => {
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
      { type: 'marker', t: T + 12 * MIN, marker: mk(2, 'hi4') },
      {
        type: 'marker',
        t: T + 14 * MIN,
        marker: mk(1, 'pdh', { state: 'bestaetigt', tDecided: T + 14 * MIN }),
      },
      {
        type: 'marker',
        t: T + 13 * MIN,
        marker: mk(2, 'hi4', { state: 'verworfen', reason: 'durchbruch', tDecided: T + 13 * MIN }),
      },
      // Kerzenschluss 00:00 des Folgetags gehört noch zum Tag D
      {
        type: 'test',
        t: T + DAY,
        kind: 'hi4',
        side: 'up',
        level: 100,
        second: false,
        e1: null,
        start: T + DAY - MIN,
      },
      // Tag außerhalb: nicht gezählt
      { type: 'marker', t: T + DAY + 5 * MIN, marker: mk(3, 'vah', { tProv: T + DAY + 5 * MIN }) },
    ];
    const r = countEvents(ev, new Set([D]));
    expect(r.tests.get(D)).toBe(2);
    expect(r.second.get(D)).toBe(1);
    expect(r.prov.get(D)).toBe(2);
    expect(r.provDedup.get(D)).toBe(1);
    expect(Object.fromEntries(r.finals)).toEqual({ bestaetigt: 1, 'verworfen:durchbruch': 1 });
    expect(r.tToProv).toEqual([1, 1]);
    expect(r.tToDecide.sort()).toEqual([1, 2]);
  });

  it('offene Marker am Ende zählen als „offen"', () => {
    const r = countEvents(
      [{ type: 'marker', t: T + 12 * MIN, marker: mk(1, 'pdh') }],
      new Set([D]),
    );
    expect(Object.fromEntries(r.finals)).toEqual({ offen: 1 });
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
