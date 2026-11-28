// UX-Paket 1 (UX-Review 2026-11-28, P1-5/P2-1/P2-4): Datenstand nie in der Zukunft, Knopf „zum
// aktuellen Stand", Legende eingeklappt und gemerkt.
import { describe, expect, it } from 'vitest';
import {
  dataStand,
  fmtDataStand,
  LEGEND_OPEN_KEY,
  loadLegendOpen,
  storeLegendOpen,
} from '../src/lib/ui-state.ts';
import {
  EDGE_SCROLL_MS,
  lastBarVisible,
  liveEdgeVisible,
  stillInitialView,
} from '../src/lib/controller.ts';

const mem = () => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
};

describe('Legende: eingeklappt, Zustand gemerkt', () => {
  it('Standard zu; auf/zu gespeichert', () => {
    const s = mem();
    expect(loadLegendOpen(s)).toBe(false);
    storeLegendOpen(true, s);
    expect(s.m.get(LEGEND_OPEN_KEY)).toBe('1');
    expect(loadLegendOpen(s)).toBe(true);
    storeLegendOpen(false, s);
    expect(loadLegendOpen(s)).toBe(false);
    expect(loadLegendOpen(null)).toBe(false);
  });
});

describe('Datenstand: nie in der Zukunft', () => {
  // 28.11.2026 20:18:30 UTC; /symbols meldet dataTo tagesgenau = 29.11. 00:00 UTC
  const now = Date.UTC(2026, 10, 28, 20, 18, 30);
  const dataTo = Date.UTC(2026, 10, 29);
  const x = { dataToMs: dataTo, nowMs: now, lastTradeMs: null, liveEdgeMs: 0, lastBarEndMs: 0 };
  it('Fehlerfall des Reviews: ohne weitere Angaben die letzte volle Minute vor jetzt, nicht 00:59', () => {
    const d = dataStand(x)!;
    expect(d).toEqual({ kind: 'minute', ms: Date.UTC(2026, 10, 28, 20, 17) });
    expect(fmtDataStand(d, 'UTC')).toBe('Daten bis 2026-11-28 20:17 UTC');
  });
  it('Live: Zeit des letzten Trades (Sekunden)', () => {
    const t = Date.UTC(2026, 10, 28, 20, 18, 13, 400);
    const d = dataStand({ ...x, lastTradeMs: t })!;
    expect(d).toEqual({ kind: 'trade', ms: t });
    expect(fmtDataStand(d, 'UTC')).toBe('letzter Trade 20:18:13 UTC');
  });
  it('Live-Rand bzw. letzter Bar begrenzen (Recorder hinterher)', () => {
    expect(dataStand({ ...x, liveEdgeMs: Date.UTC(2026, 10, 28, 20, 10) })!.ms).toBe(
      Date.UTC(2026, 10, 28, 20, 9),
    );
    expect(dataStand({ ...x, lastBarEndMs: Date.UTC(2026, 10, 28, 19, 0) })!.ms).toBe(
      Date.UTC(2026, 10, 28, 18, 59),
    );
    // laufende Minute (Ende in der Zukunft) zählt nicht als volle Minute
    expect(dataStand({ ...x, liveEdgeMs: Date.UTC(2026, 10, 28, 20, 19) })!.ms).toBe(
      Date.UTC(2026, 10, 28, 20, 17),
    );
  });
  it('alter Datenstand (dataTo in der Vergangenheit): letzte Minute davor; kein dataTo: nichts', () => {
    expect(dataStand({ ...x, dataToMs: Date.UTC(2026, 10, 20) })!.ms).toBe(
      Date.UTC(2026, 10, 19, 23, 59),
    );
    expect(dataStand({ ...x, dataToMs: 0 })).toBeNull();
  });
  it('nie nach jetzt, in keiner Kombination', () => {
    for (const lt of [null, now - 5000, now + 9000])
      for (const le of [0, now - 120_000, now + 60_000])
        for (const lb of [0, now - 600_000, now + 3_600_000]) {
          const d = dataStand({ ...x, lastTradeMs: lt, liveEdgeMs: le, lastBarEndMs: lb })!;
          expect(d.ms).toBeLessThanOrEqual(now);
        }
  });
});

describe('Knopf „zum aktuellen Stand": sichtbar nur abseits des Live-Rands', () => {
  const n = 2400;
  it('am rechten Rand (letzter Bar sichtbar, Fenster bis Datenende): kein Knopf', () => {
    expect(liveEdgeVisible({ from: 2373.5, to: 2401.5 }, n, true)).toBe(true);
    expect(liveEdgeVisible({ from: 2371, to: n - 1 }, n, true)).toBe(true);
  });
  it('zurückgescrollt oder Fenster in der Historie: Knopf', () => {
    expect(liveEdgeVisible({ from: 771, to: 799 }, n, true)).toBe(false);
    expect(liveEdgeVisible({ from: 2373.5, to: 2401.5 }, n, false)).toBe(false);
  });
  it('Serie lädt (kein Bereich/keine Bars): kein Knopf', () => {
    expect(liveEdgeVisible(null, n, false)).toBe(true);
    expect(liveEdgeVisible({ from: 0, to: 10 }, 0, false)).toBe(true);
  });
  it('gleiche Schwelle wie stillInitialView (8fc9978)', () => {
    for (const to of [2397, 2398.9, 2399, 2400, 2401.5])
      expect(liveEdgeVisible({ from: to - 28, to }, n, true)).toBe(
        stillInitialView(true, { from: to - 28, to }, n),
      );
  });
  it('Bereich ganz rechts hinter dem letzten Bar zählt nicht (wie stillInitialView, 6323ce9)', () => {
    expect(liveEdgeVisible({ from: n, to: n + 28 }, n, true)).toBe(false);
    expect(lastBarVisible({ from: n, to: n + 28 }, n)).toBe(false);
  });
  it('ausstehender Rand-Scroll (Bibliothek übernimmt im nächsten Frame) zählt als sichtbar', () => {
    const t0 = 5_000;
    const until = t0 + EDGE_SCROLL_MS;
    expect(liveEdgeVisible({ from: 771, to: 799 }, n, true, t0 + 10, until)).toBe(true);
    expect(liveEdgeVisible({ from: 771, to: 799 }, n, true, until + 1, until)).toBe(false);
    // Fenster ohne Datenende: auch während eines Rand-Scrolls nicht am Live-Rand
    expect(liveEdgeVisible({ from: 771, to: 799 }, n, false, t0 + 10, until)).toBe(false);
  });
});
