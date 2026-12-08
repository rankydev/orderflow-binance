import { describe, expect, it } from 'vitest';
import {
  draggedSubPanes,
  forwardBarUpdates,
  layoutSubPanes,
  MIN_PANE_PX,
  parseSubPaneToggles,
  SUB_PANE_RANK,
  SUB_PANE_TOGGLES,
  subPaneDefaults,
  subPaneFits,
  subPaneHiddenNote,
  subPaneIndex,
  SUB_PANE_MIN_CHART_PX,
  subPaneTogglesQuery,
} from '../src/lib/sub-panes.ts';
import { clampStatsHeight, MAIN_MIN_PX, statsDefaultHeight } from '../src/lib/stats-grid.ts';
import { clampVolumeWant, volumeDefaultHeight } from '../src/lib/volume-pane.ts';
import { panelQuery, parsePanelUrl } from '../src/lib/url-state.ts';
import { loadPaneHeight, storePaneHeight, VOLUME_HEIGHT_KEY } from '../src/lib/ui-state.ts';

describe('Unterflächen: Reihenfolge der Panes', () => {
  it('Volumen über Stats, unabhängig von der Einschaltfolge', () => {
    const { vol, stats } = SUB_PANE_RANK;
    expect(vol).toBeLessThan(stats);
    // Volumen zuerst: Pane 1; Stats danach: Pane 2
    expect(subPaneIndex(vol, [])).toBe(1);
    expect(subPaneIndex(stats, [vol])).toBe(2);
    // Stats zuerst: Pane 1; Volumen danach rückt davor (Pane 1, Stats wird 2)
    expect(subPaneIndex(stats, [])).toBe(1);
    expect(subPaneIndex(vol, [stats])).toBe(1);
  });
  it('eine dritte Fläche (z. B. Rang 20) kommt ohne Sonderfall dazwischen', () => {
    const { vol, stats } = SUB_PANE_RANK;
    expect(subPaneIndex(20, [vol, stats])).toBe(2);
    expect(subPaneIndex(20, [stats])).toBe(1);
    expect(subPaneIndex(20, [vol])).toBe(2);
  });
});

describe('Unterflächen: Aufteilung der Höhe', () => {
  it('Summe immer genau die Chart-Höhe – auch unter 90 px (Review S4)', () => {
    for (let total = 0; total <= 1500; total += 7) {
      for (const wants of [[], [48], [108, 88], [400, 400], [48, 60, 200]]) {
        const L = layoutSubPanes(total, wants);
        expect(L.main + L.sizes.reduce((a, b) => a + b, 0), `${total} ${wants}`).toBe(total);
        expect(L.sizes).toHaveLength(wants.length);
      }
    }
  });
  it('unter (Flächen + 1) × 30 px: alle Panes gleich hoch, Rest an die Hauptpane', () => {
    expect(layoutSubPanes(80, [48, 60])).toEqual({ main: 28, sizes: [26, 26] });
    expect(layoutSubPanes(89, [48, 60])).toEqual({ main: 31, sizes: [29, 29] });
    expect(layoutSubPanes(59, [48])).toEqual({ main: 30, sizes: [29] });
  });
  it('ab (Flächen + 1) × 30 px: jede Pane mindestens 30 px', () => {
    for (let total = 90; total <= 300; total++) {
      const L = layoutSubPanes(total, [200, 200]);
      expect(L.main).toBeGreaterThanOrEqual(MIN_PANE_PX);
      for (const h of L.sizes) expect(h).toBeGreaterThanOrEqual(MIN_PANE_PX);
    }
  });
  it('Hauptpane behält mindestens max(200 px, 40 %); Flächen von oben nach unten', () => {
    expect(layoutSubPanes(800, [360, 400])).toEqual({ main: 320, sizes: [360, 120] });
    expect(layoutSubPanes(300, [108])).toEqual({ main: 200, sizes: [100] });
    expect(layoutSubPanes(703, [127])).toEqual({ main: 576, sizes: [127] });
    expect(layoutSubPanes(703, [127, 88])).toEqual({ main: 488, sizes: [127, 88] });
    const L = layoutSubPanes(1000, [450, 450]);
    expect(L.main).toBeGreaterThanOrEqual(Math.max(MAIN_MIN_PX, 400));
  });
  it('Verhalten wie vor dem Umbau: nur Stats', () => {
    // vorher: Stats-Pane = clampStatsHeight(Wunsch, Zeilen, Gesamt), Hauptpane = Rest
    for (const total of [183, 300, 520, 703, 1200])
      for (const rows of [1, 4, 12])
        for (const want of [30, 88, 200, 900]) {
          const h = clampStatsHeight(want, rows, total);
          expect(layoutSubPanes(total, [h])).toEqual({ main: total - h, sizes: [h] });
        }
  });
  it('Verhalten wie vor dem Umbau: Volumen + Stats (Formel des alten paneLayout)', () => {
    const oldLayout = (total: number, vol: number, stats: number) => {
      const mainMin = Math.max(MAIN_MIN_PX, Math.ceil(total * 0.4));
      const v = Math.max(30, Math.min(clampVolumeWant(vol, total), total - mainMin - 30));
      const st = Math.max(30, Math.min(stats, total - mainMin - v));
      return { main: total - v - st, sizes: [v, st] };
    };
    for (const total of [300, 520, 703, 1200])
      for (const rows of [1, 4, 12]) {
        const vol = clampVolumeWant(volumeDefaultHeight(total), total);
        const st = clampStatsHeight(statsDefaultHeight(rows), rows, total);
        expect(layoutSubPanes(total, [vol, st])).toEqual(oldLayout(total, vol, st));
      }
  });
});

describe('Unterflächen: Trenner-Erkennung', () => {
  const m = (o: Record<string, number>) => new Map(Object.entries(o));
  it('Trenner Kurs/Volumen: nur Volumen verändert', () => {
    expect(draggedSubPanes(m({ vol: 127, stats: 88 }), m({ vol: 179, stats: 88 }))).toEqual([
      'vol',
    ]);
  });
  it('Trenner Volumen/Stats: beide verändert', () => {
    expect(draggedSubPanes(m({ vol: 127, stats: 88 }), m({ vol: 100, stats: 115 }))).toEqual([
      'vol',
      'stats',
    ]);
  });
  it('unter 2 px (Rundung) und neue Flächen zählen nicht', () => {
    expect(draggedSubPanes(m({ vol: 127 }), m({ vol: 128, stats: 300 }))).toEqual([]);
    expect(draggedSubPanes(m({}), m({ vol: 50 }))).toEqual([]);
  });
});

describe('Unterflächen: Live-Änderungen', () => {
  it('jede Änderung geht an jede Serie, in Reihenfolge, mit historical; fehlende Ziele übersprungen', () => {
    const log: string[] = [];
    const t = (name: string) => ({
      update: (item: { id: number }, hist?: boolean) => log.push(`${name}:${item.id}:${hist}`),
    });
    forwardBarUpdates(
      [
        { item: { id: 1 }, historical: false },
        { item: { id: 2 }, historical: true },
      ],
      [t('candle'), null, t('vol'), undefined, t('fp')],
    );
    expect(log).toEqual([
      'candle:1:false',
      'vol:1:false',
      'fp:1:false',
      'candle:2:true',
      'vol:2:true',
      'fp:2:true',
    ]);
  });
});

describe('Unterflächen: URL-Schalter', () => {
  it('Tabelle: Volumenbalken mit Parameter vb, Standard an', () => {
    expect(SUB_PANE_TOGGLES.map((t) => [t.id, t.param, t.def])).toEqual([
      ['vol', 'vb', true],
      ['cvd', 'cvd', false],
    ]);
    expect(subPaneDefaults()).toEqual({ vol: true, cvd: false });
  });
  it('alte Links ohne vb: an, und die geschriebene Form bleibt exakt gleich', () => {
    const old = 'sym=BTCUSDT&tf=1h&type=delta&r=auto&sg=1&pm=daily';
    const u = parsePanelUrl(new URLSearchParams(old));
    expect(u.panes.vol).toBe(true);
    expect(subPaneTogglesQuery(u.panes)).toBe('');
    const q = panelQuery({ ...u, btFloor: null });
    expect(q).not.toContain('vb');
    const rest: Partial<typeof u> = { ...u };
    delete rest.panes;
    expect(panelQuery({ ...(rest as typeof u), btFloor: null })).toBe(q);
  });
  it('vb=0 = aus, Rundreise; vb=1 und Unsinn = an', () => {
    const off = parseSubPaneToggles(new URLSearchParams('vb=0'));
    expect(off.vol).toBe(false);
    expect(subPaneTogglesQuery(off)).toBe('&vb=0');
    expect(parseSubPaneToggles(new URLSearchParams(subPaneTogglesQuery(off))).vol).toBe(false);
    expect(parseSubPaneToggles(new URLSearchParams('vb=1')).vol).toBe(true);
    expect(parseSubPaneToggles(new URLSearchParams('vb=x')).vol).toBe(true);
  });
  it('vb steht direkt nach den Footprint-/Stats-Parametern (gleiche Stelle wie im ersten Stand)', () => {
    const u = parsePanelUrl(new URLSearchParams('sym=BTCUSDT&tf=1m&sg=1&sgr=delta&vb=0'));
    expect(panelQuery({ ...u, btFloor: null })).toContain('&sg=1&sgr=delta&vb=0');
  });
  it('je Panel: zweites Panel mit Präfix b., Panels unabhängig', () => {
    const q = new URLSearchParams('sym=BTCUSDT&tf=1m&b.sym=ETHUSDT&b.tf=5m&b.vb=0');
    const a = parsePanelUrl(q, '');
    const b = parsePanelUrl(q, 'b.');
    expect(a.panes.vol).toBe(true);
    expect(b.panes.vol).toBe(false);
    expect(panelQuery({ ...b, btFloor: null }, 'b.')).toContain('&b.vb=0');
    expect(panelQuery({ ...a, btFloor: null }, '')).not.toContain('vb');
  });
});

describe('Unterflächen: gemerkte Höhe je Seite', () => {
  function mem(): Pick<Storage, 'getItem' | 'setItem'> {
    const m = new Map<string, string>();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
  }
  it('Seite A und B getrennt; B ohne eigene Höhe übernimmt A', () => {
    const s = mem();
    expect(loadPaneHeight(VOLUME_HEIGHT_KEY, '', s)).toBeNull();
    storePaneHeight(140.4, VOLUME_HEIGHT_KEY, '', s);
    expect(loadPaneHeight(VOLUME_HEIGHT_KEY, '', s)).toBe(140);
    expect(loadPaneHeight(VOLUME_HEIGHT_KEY, '.b', s)).toBe(140);
    storePaneHeight(90, VOLUME_HEIGHT_KEY, '.b', s);
    expect(loadPaneHeight(VOLUME_HEIGHT_KEY, '.b', s)).toBe(90);
    expect(loadPaneHeight(VOLUME_HEIGHT_KEY, '', s)).toBe(140);
  });
  it('Ungültiges wird ignoriert, Speicherfehler werfen nicht', () => {
    const s = mem();
    s.setItem(VOLUME_HEIGHT_KEY, 'abc');
    expect(loadPaneHeight(VOLUME_HEIGHT_KEY, '', s)).toBeNull();
    s.setItem(VOLUME_HEIGHT_KEY, '5');
    expect(loadPaneHeight(VOLUME_HEIGHT_KEY, '', s)).toBeNull();
    const bad = {
      getItem: () => {
        throw new Error('x');
      },
      setItem: () => {
        throw new Error('x');
      },
    };
    expect(loadPaneHeight(VOLUME_HEIGHT_KEY, '', bad)).toBeNull();
    expect(() => storePaneHeight(100, VOLUME_HEIGHT_KEY, '', bad)).not.toThrow();
  });
});

describe('Unterflächen: sehr kleine Fenster (H7)', () => {
  it('Volumen erst ab 260 px Chart-Höhe; Stats ohne Schwelle; unbekannte Höhe = anlegen', () => {
    expect(SUB_PANE_MIN_CHART_PX.vol).toBe(260);
    expect(subPaneFits('vol', 259)).toBe(false);
    expect(subPaneFits('vol', 260)).toBe(true);
    expect(subPaneFits('vol', 0)).toBe(true);
    expect(subPaneFits('stats', 40)).toBe(true);
  });
  it('Hinweis nennt Fläche und Schwelle, leer ohne ausgeblendete Fläche', () => {
    expect(subPaneHiddenNote([])).toBe('');
    expect(subPaneHiddenNote(['vol'])).toBe(
      'Volumenbalken (unter 260 px) ausgeblendet: Chart zu niedrig (Fenster vergrößern)',
    );
  });
});
