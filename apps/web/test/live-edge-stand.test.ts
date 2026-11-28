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
  EdgeScrollMark,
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

describe('Datenstand: nie in der Zukunft, nie frischer als belegt', () => {
  // 28.11.2026 20:18:30 UTC; /symbols meldet dataTo tagesgenau = 29.11. 00:00 UTC
  const now = Date.UTC(2026, 10, 28, 20, 18, 30);
  const dataTo = Date.UTC(2026, 10, 29);
  const x = { dataToMs: dataTo, nowMs: now, lastTradeMs: null, evidenceEndMs: 0 };
  it('Fehlerfall des Reviews (00:59 des Folgetags): ohne Beleg nur der Tag, nicht „jetzt − 1 min"', () => {
    const d = dataStand(x)!;
    expect(d.kind).toBe('day');
    expect(d.ms).toBeLessThanOrEqual(now);
    expect(fmtDataStand(d, 'UTC')).toBe('Daten bis 2026-11-28 UTC (tagesgenau)');
  });
  it('tagesgenau immer als UTC-Datum, auch in einer Zone östlich oder westlich von UTC', () => {
    const d = dataStand(x)!;
    // 2026-11-28 23:59:59.999 UTC ist in Zürich schon der 29.11. 00:59 – angezeigt wird der UTC-Tag
    expect(fmtDataStand(d, 'Europe/Zurich')).toBe('Daten bis 2026-11-28 UTC (tagesgenau)');
    expect(fmtDataStand(d, 'Asia/Tokyo')).toBe('Daten bis 2026-11-28 UTC (tagesgenau)');
    expect(fmtDataStand(d, 'America/New_York')).toBe('Daten bis 2026-11-28 UTC (tagesgenau)');
    // minutengenaue Stände bleiben in der Anzeigezone
    expect(
      fmtDataStand({ kind: 'minute', ms: Date.UTC(2026, 10, 28, 23, 30) }, 'Europe/Zurich'),
    ).toBe('Daten bis 2026-11-29 00:30 UTC+1');
  });
  it('ohne Live, Fenster in der Historie: zuvor gesehener Beleg bleibt, sonst tagesgenau', () => {
    // Controller.dataEvidenceMs merkt den größten Beleg je Serie; hier z. B. Live-Rand − 1 min von früher
    const seen = Date.UTC(2026, 10, 28, 19, 40);
    expect(dataStand({ ...x, evidenceEndMs: seen })).toEqual({
      kind: 'minute',
      ms: Date.UTC(2026, 10, 28, 19, 39),
    });
    expect(dataStand(x)!.kind).toBe('day');
  });
  it('Live: Zeit des letzten Trades (Sekunden)', () => {
    const t = Date.UTC(2026, 10, 28, 20, 18, 13, 400);
    const d = dataStand({ ...x, lastTradeMs: t, evidenceEndMs: Date.UTC(2026, 10, 28, 20, 18) })!;
    expect(d).toEqual({ kind: 'trade', ms: t });
    expect(fmtDataStand(d, 'UTC')).toBe('letzter Trade 20:18:13 UTC');
  });
  it('Live getrennt: belegtes Ende (Live-Rand − 1 min bzw. letzter endgültiger Bar)', () => {
    const d = dataStand({ ...x, evidenceEndMs: Date.UTC(2026, 10, 28, 20, 9) })!;
    expect(d).toEqual({ kind: 'minute', ms: Date.UTC(2026, 10, 28, 20, 8) });
    expect(fmtDataStand(d, 'UTC')).toBe('Daten bis 2026-11-28 20:08 UTC');
  });
  it('alter Datenstand (dataTo in der Vergangenheit) kappt den Beleg; kein dataTo: nichts', () => {
    expect(
      dataStand({
        ...x,
        dataToMs: Date.UTC(2026, 10, 20),
        evidenceEndMs: Date.UTC(2026, 10, 19, 23, 0),
      })!.ms,
    ).toBe(Date.UTC(2026, 10, 19, 22, 59));
    expect(dataStand({ ...x, dataToMs: 0 })).toBeNull();
  });
  it('nie nach jetzt, in keiner Kombination', () => {
    for (const lt of [null, now - 5000, now + 9000])
      for (const ev of [0, now - 600_000, now + 3_600_000]) {
        const d = dataStand({ ...x, lastTradeMs: lt, evidenceEndMs: ev })!;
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

describe('Rand-Scroll-Marke: eine Nutzergeste gewinnt', () => {
  it('gesetzt, im nächsten Frame verlängert, danach abgelaufen', () => {
    const m = new EdgeScrollMark();
    const g = m.mark(1000);
    expect(m.pending(1000 + EDGE_SCROLL_MS - 1)).toBe(true);
    m.frame(g, 1016);
    expect(m.untilMs).toBe(1016 + EDGE_SCROLL_MS);
    expect(m.pending(1016 + EDGE_SCROLL_MS)).toBe(false);
  });
  it('Geste innerhalb der Marke: sofort beendet, die Frame-Verlängerung setzt sie nicht wieder', () => {
    const m = new EdgeScrollMark();
    const g = m.mark(1000);
    m.cancel(); // onBegin der Geste
    expect(m.pending(1001)).toBe(false);
    m.frame(g, 1016);
    expect(m.pending(1017)).toBe(false);
    expect(stillInitialView(true, { from: 771, to: 799 }, 2400, 1017, m.untilMs)).toBe(false);
  });
  it('neuere Marke: die Verlängerung der älteren ändert nichts', () => {
    const m = new EdgeScrollMark();
    const g1 = m.mark(1000);
    const g2 = m.mark(1100);
    m.frame(g1, 5000);
    expect(m.untilMs).toBe(1100 + EDGE_SCROLL_MS);
    m.frame(g2, 1116);
    expect(m.untilMs).toBe(1116 + EDGE_SCROLL_MS);
  });
});
