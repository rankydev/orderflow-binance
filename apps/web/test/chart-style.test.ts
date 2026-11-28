// UX-Paket 1 (UX-Review 2026-11-28, P1-4): „Kerzen" und Footprint-Typ sind eine Auswahl.
import { describe, expect, it } from 'vitest';
import {
  chartStyleOf,
  chartStylePatch,
  footprintParamsQuery,
  FOOTPRINT_DEFAULTS,
  parseFootprintParams,
} from '../src/lib/footprint-options.ts';

describe('Darstellung: Kerzen und Footprint-Typ sind eine Auswahl', () => {
  it('immer genau eine aktiv', () => {
    expect(chartStyleOf({ footprint: true, type: 'delta' })).toBe('delta');
    expect(chartStyleOf({ footprint: false, type: 'delta' })).toBe('candles');
    expect(chartStyleOf({ footprint: false, type: 'bidask' })).toBe('candles');
  });
  it('Kerzen merkt den Typ, ein Typ schaltet den Footprint ein', () => {
    expect(chartStylePatch('candles')).toEqual({ footprint: false });
    expect(chartStylePatch('bidask')).toEqual({ footprint: true, type: 'bidask' });
  });
  it('bestehende Links: fp=0&type=bidask → Kerzen, zurück auf Bid×Ask; URL-Form unverändert', () => {
    const o = parseFootprintParams(new URLSearchParams('fp=0&type=bidask'));
    expect(chartStyleOf(o)).toBe('candles');
    expect(footprintParamsQuery(o)).toBe('&fp=0');
    const back = { ...o, ...chartStylePatch(o.type) };
    expect(chartStyleOf(back)).toBe('bidask');
    expect(footprintParamsQuery(back)).toBe('');
    expect(chartStyleOf(FOOTPRINT_DEFAULTS)).toBe('delta');
  });
});
