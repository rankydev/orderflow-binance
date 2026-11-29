// Split View (Etappe 6): URL-Rundlauf mit zwei Panels (alte Links unverändert; split an/aus; sp),
// gemerktes zweites Panel, Teiler, Fokusregel der Tastatur je Panel, aktives Panel aus dem Druckziel.
import { describe, expect, it } from 'vitest';
import { PanelState } from '../src/lib/panel-state.svelte.ts';
import {
  hasPrefixed,
  loadPref,
  loadStoredB,
  panelKeyFocus,
  panelSlotOf,
  parseSplitUrl,
  roundSp,
  SP_DEFAULT,
  SP_MAX,
  SP_MIN,
  spFromKey,
  spFromPointer,
  splitQuery,
  SPLIT_B_KEY,
  storeB,
  storePref,
} from '../src/lib/split.ts';
import { buildSearch, parseAppUrl } from '../src/lib/url-state.ts';

function mem(): Storage {
  const m = new Map<string, string>();
  return {
    getItem: (k) => m.get(k) ?? null,
    setItem: (k, v) => void m.set(k, v),
    removeItem: (k) => void m.delete(k),
    clear: () => m.clear(),
    key: () => null,
    get length() {
      return m.size;
    },
  };
}

/** Was die App schreibt (App.svelte syncUrl). */
function appSearch(q: string): string {
  const p = new URLSearchParams(q);
  const sv = parseSplitUrl(p);
  const a = PanelState.fromSearch(p, '', mem());
  const panels = [a];
  if (sv.split) {
    const b = hasPrefixed(p, 'b.')
      ? PanelState.fromSearch(p, 'b.', mem())
      : PanelState.fromSearch(new URLSearchParams(a.query('b.')), 'b.', mem());
    panels.push(b);
  }
  return buildSearch(
    panels.map((x, i) => x.query(i === 0 ? '' : 'b.')),
    parseAppUrl(p),
    splitQuery({ split: panels.length > 1, sp: sv.sp }),
  );
}

describe('Split-URL', () => {
  it('alte Links ohne Split bleiben zeichengleich (auch mit tz/debug)', () => {
    for (const q of [
      '?sym=BTCUSDT&tf=1m&type=delta&r=auto',
      '?sym=ETHUSDT&tf=15m&type=bidask&r=50&tz=utc',
      '?sym=BTCUSDT&tf=1m&type=delta&r=auto&view=tpo&tb=15',
      '?sym=BTCUSDT&tf=1m&type=delta&r=auto&debug',
    ]) {
      expect(appSearch(q)).toBe(q);
    }
  });

  it('zwei Panels: Panel 0 ohne Präfix, Panel 1 mit b., split=1&sp vor tz; Rundlauf stabil', () => {
    const q =
      '?sym=BTCUSDT&tf=1m&type=delta&r=auto&view=tpo&b.sym=ETHUSDT&b.tf=15m&b.type=delta&b.r=auto&split=1&sp=0.6&tz=utc';
    const out = appSearch(q);
    expect(out).toBe(q);
    expect(appSearch(out)).toBe(out);
    const p = new URLSearchParams(out);
    expect(PanelState.fromSearch(p, '', mem()).view).toBe('tpo');
    const b = PanelState.fromSearch(p, 'b.', mem());
    expect([b.sym, b.tf, b.view]).toEqual(['ETHUSDT', '15m', 'chart']);
  });

  it('ohne split=1 werden b.-Parameter nicht übernommen (und verschwinden aus der URL)', () => {
    const out = appSearch('?sym=BTCUSDT&tf=1m&type=delta&r=auto&b.sym=ETHUSDT&b.tf=15m');
    expect(out).toBe('?sym=BTCUSDT&tf=1m&type=delta&r=auto');
  });

  it('split=1 ohne b.-Parameter: zweites Panel als Kopie des ersten', () => {
    const out = appSearch('?sym=SOLUSDT&tf=5m&type=bidask&r=auto&split=1');
    expect(out).toBe(
      '?sym=SOLUSDT&tf=5m&type=bidask&r=auto&b.sym=SOLUSDT&b.tf=5m&b.type=bidask&b.r=auto&split=1&sp=0.5',
    );
  });

  it('sp: begrenzt 0,2…0,8, drei Stellen, ungültig = 0,5', () => {
    expect(parseSplitUrl(new URLSearchParams('split=1&sp=0.1')).sp).toBe(SP_MIN);
    expect(parseSplitUrl(new URLSearchParams('split=1&sp=0.95')).sp).toBe(SP_MAX);
    expect(parseSplitUrl(new URLSearchParams('split=1&sp=abc')).sp).toBe(SP_DEFAULT);
    expect(parseSplitUrl(new URLSearchParams('split=1&sp=')).sp).toBe(SP_DEFAULT);
    expect(parseSplitUrl(new URLSearchParams('split=1&sp=0.33333')).sp).toBe(0.333);
    expect(splitQuery({ split: false, sp: 0.3 })).toBe('');
    expect(splitQuery({ split: true, sp: 0.123456 })).toBe('&split=1&sp=0.2');
    expect(roundSp(Number.NaN)).toBe(SP_DEFAULT);
  });

  it('Teiler: Zeiger und Tasten', () => {
    expect(spFromPointer(300, 1000)).toBe(0.3);
    expect(spFromPointer(50, 1000)).toBe(SP_MIN);
    expect(spFromPointer(10, 0)).toBe(SP_DEFAULT);
    expect(spFromKey(0.5, 'ArrowLeft')).toBe(0.48);
    expect(spFromKey(0.79, 'ArrowRight')).toBe(SP_MAX);
    expect(spFromKey(0.3, 'Home')).toBe(SP_MIN);
    expect(spFromKey(0.3, 'Enter')).toBe(SP_DEFAULT);
    expect(spFromKey(0.3, 'a')).toBeNull();
  });

  it('gemerktes zweites Panel (sessionStorage) und Kopplungs-Einstellungen (localStorage)', () => {
    const s = mem();
    expect(loadStoredB(s)).toBeNull();
    storeB(s, { q: '&b.sym=ETHUSDT&b.tf=15m', sp: 0.7 });
    expect(loadStoredB(s)).toEqual({ q: '&b.sym=ETHUSDT&b.tf=15m', sp: 0.7 });
    s.setItem(SPLIT_B_KEY, '{"q":"&sym=X","sp":0.5}'); // ohne Präfix: verworfen
    expect(loadStoredB(s)).toBeNull();
    s.setItem(SPLIT_B_KEY, 'kaputt');
    expect(loadStoredB(s)).toBeNull();
    expect(loadPref(s, 'k', true)).toBe(true);
    storePref(s, 'k', false);
    expect(loadPref(s, 'k', true)).toBe(false);
    expect(loadPref(null, 'k', false)).toBe(false);
  });
});

describe('aktives Panel und Tastatur', () => {
  const el = (slot: string | null, ctrl = false) => ({
    closest: (sel: string): { getAttribute: (n: string) => string | null } | null => {
      if (sel === '[data-global]') return slot === 'g' ? { getAttribute: () => '' } : null;
      if (sel === '[data-panel-slot]') return slot === null ? null : { getAttribute: () => slot };
      if (sel === '[data-chart-control]') return ctrl ? { getAttribute: () => null } : null;
      return null;
    },
  });

  it('Druck/Fokus in ein Panel → dessen Index', () => {
    expect(panelSlotOf(el('1'))).toBe(1);
    expect(panelSlotOf(el('0'))).toBe(0);
    expect(panelSlotOf(el(null))).toBeNull();
    expect(panelSlotOf(null)).toBeNull();
    expect(panelSlotOf(el('x'))).toBeNull();
    // app-weite Elemente (Split, Zeitzone, „⋯") aktivieren kein Panel
    expect(panelSlotOf(el('g'))).toBeNull();
  });

  it('Tastenkürzel nur im aktiven Panel; ohne Fokus (body) wirkt das aktive', () => {
    const t = el('0');
    // Fokus im eigenen Chart
    expect(panelKeyFocus({ active: true, target: t, isBody: false, inOwnChart: true })).toBe(true);
    expect(panelKeyFocus({ active: false, target: t, isBody: false, inOwnChart: true })).toBe(
      false,
    );
    // ohne Fokus: nur das aktive von zwei Panels
    const both = [true, false].map((active) =>
      panelKeyFocus({ active, target: null, isBody: true, inOwnChart: false }),
    );
    expect(both).toEqual([true, false]);
    // Fokus im anderen Panel bzw. in der Werkzeugleiste: nicht dieses
    expect(panelKeyFocus({ active: true, target: el('1'), isBody: false, inOwnChart: false })).toBe(
      false,
    );
    // Bedienelement im Chart (Eigenschaften-Leiste): nie
    expect(
      panelKeyFocus({ active: true, target: el('0', true), isBody: false, inOwnChart: true }),
    ).toBe(false);
  });
});
