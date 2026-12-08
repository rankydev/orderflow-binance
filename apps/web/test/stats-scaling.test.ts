// UX-Paket 1 (UX-Review 2026-11-28, P1-2): Stats-Grid skaliert mit der Pane, gezogene Höhe bleibt.
import { describe, expect, it } from 'vitest';
import {
  clampStatsHeight,
  statsKeptHeight,
  statsHiddenRows,
  formatStat,
  formatStatCompact,
  statsDefaultHeight,
  statsLayout,
  statsMaxHeight,
  statsPaneHeight,
  statsTextMinBs,
  STATS_FONT_MAX_PX,
  STATS_FONT_MIN_PX,
  STATS_ROW_MAX_PX,
  STATS_ROW_MIN_PX,
} from '../src/lib/stats-grid.ts';
import { loadPaneHeight, STATS_HEIGHT_KEY, storePaneHeight } from '../src/lib/ui-state.ts';
import { draggedSubPanes, layoutSubPanes } from '../src/lib/sub-panes.ts';

// gemerkte Stats-Höhe: generische Speicherung der Unterflächen mit dem bisherigen Schlüssel
const loadStatsHeight = (s: Parameters<typeof loadPaneHeight>[2]) =>
  loadPaneHeight(STATS_HEIGHT_KEY, '', s);
const storeStatsHeight = (px: number, s: Parameters<typeof storePaneHeight>[3]) =>
  storePaneHeight(px, STATS_HEIGHT_KEY, '', s);

const mem = () => {
  const m = new Map<string, string>();
  return {
    m,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
};

describe('Stats-Grid: Zeilenhöhe und Schrift skalieren mit der Pane', () => {
  it('Standardhöhe: Zeilen × 20 + 8 → Zeile 20 px, Schrift 12 px (≥ 11)', () => {
    expect(statsDefaultHeight(4)).toBe(88);
    expect(statsLayout(88, 4)).toEqual({ rowPx: 20, fontPx: 12 });
  });
  it('klein: Untergrenze 16 px Zeile, 11 px Schrift', () => {
    expect(statsLayout(30, 4)).toEqual({ rowPx: STATS_ROW_MIN_PX, fontPx: STATS_FONT_MIN_PX });
  });
  it('hochgezogen: Zeilen wachsen bis 40 px, Schrift bis 18 px; darüber bleiben sie', () => {
    expect(statsLayout(128, 4)).toEqual({ rowPx: 30, fontPx: 18 });
    expect(statsLayout(288, 4)).toEqual({ rowPx: STATS_ROW_MAX_PX, fontPx: STATS_FONT_MAX_PX });
    expect(statsLayout(2000, 4).rowPx).toBe(STATS_ROW_MAX_PX);
  });
  it('monoton in der Höhe', () => {
    let last = { rowPx: 0, fontPx: 0 };
    for (let h = 20; h < 400; h += 3) {
      const l = statsLayout(h, 3);
      expect(l.rowPx).toBeGreaterThanOrEqual(last.rowPx);
      expect(l.fontPx).toBeGreaterThanOrEqual(last.fontPx);
      last = l;
    }
  });
  it('Schrift höchstens so groß, dass eine kompakte Zahl in die Spalte passt (nie unter 11)', () => {
    expect(statsLayout(288, 4, 46).fontPx).toBe(13); // 46 × 0,94 / (5,5 × 0,6) = 13,1
    expect(statsLayout(288, 4, 200).fontPx).toBe(18);
    expect(statsLayout(288, 4, 10).fontPx).toBe(11);
  });
  it('Textschwelle an die Schrift gekoppelt: größere Schrift → breiterer Bar nötig', () => {
    expect(statsTextMinBs(6.6)).toBeCloseTo((3 * 6.6 + 2) / 0.94, 6);
    expect(statsTextMinBs(10)).toBeGreaterThan(statsTextMinBs(6.6));
  });
});

describe('Stats-Grid: kompakte Zahlen statt gar keiner', () => {
  it('Formen', () => {
    expect(formatStatCompact(1_234_567, 'qty', 3)).toBe('1.2K');
    expect(formatStatCompact(-2_745_000, 'qty', 3)).toBe('-2.7K');
    expect(formatStatCompact(45_600_000, 'qty', 3)).toBe('46K');
    expect(formatStatCompact(1.5e9, 'qty', 3)).toBe('1.5M');
    expect(formatStatCompact(15_400, 'qty', 3)).toBe('15');
    expect(formatStatCompact(-5000, 'qty', 3)).toBe('-5.0');
    expect(formatStatCompact(999_600, 'qty', 0)).toBe('1.0M');
    expect(formatStatCompact(987, 'count', 3)).toBe('987');
    expect(formatStatCompact(1234, 'count', 3)).toBe('1.2K');
    expect(formatStatCompact(-44.4, 'pct', 3)).toBe('-44%');
    expect(formatStatCompact(2.54, 'ratio', 3)).toBe('2.5');
    expect(formatStatCompact(Number.NaN, 'qty', 3)).toBe('–');
  });
  it('nie länger als die volle Form', () => {
    for (const v of [1, 12, 123, 1234, 12345, 123456, 1234567, 12345678, -98765432, 1.5e9])
      for (const u of ['qty', 'count', 'pct', 'ratio'] as const)
        expect(formatStatCompact(v, u, 3).length).toBeLessThanOrEqual(formatStat(v, u, 3).length);
  });
});

describe('Stats-Pane-Höhe: gezogene Höhe bleibt', () => {
  const base = { created: false, rows: 4, prevRows: 4, stored: null, current: 88 };
  it('Einschalten: gemerkte Höhe, sonst Standard', () => {
    expect(statsPaneHeight({ ...base, created: true, prevRows: 0 })).toBe(88);
    expect(statsPaneHeight({ ...base, created: true, prevRows: 0, stored: 288 })).toBe(288);
  });
  it('andere Optionen (gleiche Zeilenzahl): nie setzen', () => {
    expect(statsPaneHeight(base)).toBeNull();
    expect(statsPaneHeight({ ...base, stored: 288, current: 288 })).toBeNull();
  });
  it('Zeilenzahl geändert: ohne gezogene Höhe Standard; mit gezogener Höhe nur, wenn sie zu klein ist', () => {
    expect(statsPaneHeight({ ...base, rows: 6 })).toBe(128);
    expect(statsPaneHeight({ ...base, rows: 6, stored: 288, current: 288 })).toBeNull();
    expect(statsPaneHeight({ ...base, rows: 10, stored: 100, current: 100 })).toBe(168);
  });
  it('localStorage: nur plausible ganze Werte; Fehler im Speicher werden geschluckt', () => {
    const s = mem();
    expect(loadStatsHeight(s)).toBeNull();
    storeStatsHeight(287.6, s);
    expect(s.m.get(STATS_HEIGHT_KEY)).toBe('288');
    expect(loadStatsHeight(s)).toBe(288);
    s.m.set(STATS_HEIGHT_KEY, '20');
    expect(loadStatsHeight(s)).toBeNull();
    s.m.set(STATS_HEIGHT_KEY, 'abc');
    expect(loadStatsHeight(s)).toBeNull();
    const bad = {
      getItem: () => {
        throw new Error('x');
      },
      setItem: () => {
        throw new Error('x');
      },
    };
    expect(loadStatsHeight(bad)).toBeNull();
    expect(() => storeStatsHeight(100, bad)).not.toThrow();
    expect(loadStatsHeight(null)).toBeNull();
  });
});

describe('Stats-Pane-Höhe: Grenzen beim Anwenden', () => {
  it('höchstens Zeilen × 40 + 8 (kein Leerraum), mindestens alle Zeilen mit 16 px', () => {
    expect(statsMaxHeight(4)).toBe(168);
    expect(clampStatsHeight(288, 4, 900)).toBe(168);
    expect(clampStatsHeight(60, 6, 900)).toBe(104);
    expect(clampStatsHeight(120, 4, 900)).toBe(120);
  });
  it('Hauptpane behält max(200 px, 40 %); reicht der Rest nicht, werden Zeilen abgeschnitten', () => {
    expect(clampStatsHeight(168, 4, 300)).toBe(100); // 300 − 200
    expect(clampStatsHeight(700, 16, 600)).toBe(360); // 600 − 240, 16 Zeilen brauchten 264 … 648
    expect(clampStatsHeight(700, 16, 400)).toBe(200); // need 264 > Platz 200 → Chart hat Vorrang
    expect(clampStatsHeight(168, 4, 210)).toBe(30); // Mindesthöhe der Bibliothek
    expect(clampStatsHeight(500, 4, 0)).toBe(168); // Chart noch ohne Höhe
  });
  it('gespeicherte Werte außerhalb 30…4000 werden verworfen', () => {
    const s = mem();
    s.m.set(STATS_HEIGHT_KEY, '29');
    expect(loadStatsHeight(s)).toBeNull();
    s.m.set(STATS_HEIGHT_KEY, '4001');
    expect(loadStatsHeight(s)).toBeNull();
    s.m.set(STATS_HEIGHT_KEY, '4000');
    expect(loadStatsHeight(s)).toBe(4000);
  });
});

describe('Stats-Trenner: „gezogen"-Erkennung', () => {
  const m = (h: number) => new Map([['stats', h]]);
  it('unter 2 px Änderung oder ohne Ausgangshöhe: kein Ziehen', () => {
    expect(draggedSubPanes(new Map(), m(200))).toEqual([]);
    expect(draggedSubPanes(m(88), m(89))).toEqual([]);
    expect(draggedSubPanes(m(88), m(86.5))).toEqual([]);
  });
  it('gezogen: Höhe merken, höchstens Zeilen × 40 + 8', () => {
    expect(draggedSubPanes(m(88), m(120.4))).toEqual(['stats']);
    expect(statsKeptHeight(120.4, 4)).toBe(120);
    expect(statsKeptHeight(288, 4)).toBe(168);
    expect(statsKeptHeight(100, 4)).toBe(100);
  });
});

describe('Stats-Trenner: sofort begrenzt, gekürzte Zeilen erkennbar', () => {
  /** angewandte Höhe nach dem Ziehen: gemerkte Höhe, begrenzt, verteilt (wie im Controller) */
  const applied = (h: number, rows: number, total: number) =>
    layoutSubPanes(total, [clampStatsHeight(statsKeptHeight(h, rows), rows, total)]).sizes[0];
  it('über die Grenze gezogen: sofort auf die Grenze (nicht erst bei der nächsten Größenänderung)', () => {
    // 4 Zeilen, Chart 900 px: höchstens 168 px
    expect(applied(300, 4, 900)).toBe(168);
    // Hauptpane behält max(200, 40 %): bei 400 px Chart höchstens 200 px Stats
    expect(applied(160, 6, 400)).toBe(160);
    expect(applied(230, 6, 400)).toBe(200);
    // innerhalb der Grenzen: bleibt
    expect(applied(120, 4, 900)).toBe(120);
  });
  it('ausgeblendete Zeilen: was bei der Zeilenhöhe nicht ganz in die Pane passt', () => {
    expect(statsHiddenRows(88, 4, 20)).toBe(0);
    expect(statsHiddenRows(72, 4, 16)).toBe(0); // 4 × 16 = 64 ≤ 72
    expect(statsHiddenRows(100, 16, 16)).toBe(10); // 6 Zeilen passen
    expect(statsHiddenRows(30, 16, 16)).toBe(15);
    expect(statsHiddenRows(0, 4, 16)).toBe(4);
    expect(statsHiddenRows(100, 0, 16)).toBe(0);
  });
});
