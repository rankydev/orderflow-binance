import { describe, expect, it } from 'vitest';
import type { UTCTimestamp } from 'lightweight-charts';
import {
  clampVolumeWant,
  fmtVolumeCompact,
  paneLayout,
  VOLUME_DEFAULT_MAX_PX,
  VOLUME_DOWN_COLOR,
  VOLUME_MIN_PX,
  VOLUME_UP_COLOR,
  candleBodyWidth,
  volumeColor,
  volumeColumn,
  volumeDefaultHeight,
  volumeHoverText,
  VolumeSeriesView,
  volumeValue,
  withAlpha,
  type VolumeItem,
} from '../src/lib/volume-pane.ts';
import { DOWN_COLOR, UP_COLOR } from '../src/lib/footprint-series.ts';
import {
  FOOTPRINT_DEFAULTS,
  footprintParamsQuery,
  parseFootprintParams,
} from '../src/lib/footprint-options.ts';
import { panelQuery, parsePanelUrl } from '../src/lib/url-state.ts';
import { clampStatsHeight, MAIN_MIN_PX, statsDragResult } from '../src/lib/stats-grid.ts';
import { loadVolumeHeight, storeVolumeHeight, VOLUME_HEIGHT_KEY } from '../src/lib/ui-state.ts';
import type { BarItem } from '../src/lib/types.ts';

function bar(t: number, o: number, c: number, v: number, live = false): BarItem {
  const h = Math.max(o, c) + 1;
  const l = Math.min(o, c) - 1;
  return {
    time: t as UTCTimestamp,
    t,
    open: o / 10,
    high: h / 10,
    low: l / 10,
    close: c / 10,
    o,
    h,
    l,
    c,
    v,
    b: Math.floor(v / 2),
    s: v - Math.floor(v / 2),
    ba: 1,
    sa: 1,
    ...(live ? { live: true } : {}),
  };
}

describe('Volumenbalken: Farbe', () => {
  it('Kerzenfarben des Charts mit Deckkraft', () => {
    expect(withAlpha('#26a69a', 0.5)).toBe('rgba(38, 166, 154, 0.5)');
    expect(VOLUME_UP_COLOR.startsWith(withAlpha(UP_COLOR, 1).slice(0, -2))).toBe(true);
    expect(VOLUME_DOWN_COLOR.startsWith(withAlpha(DOWN_COLOR, 1).slice(0, -2))).toBe(true);
  });
  it('Schluss ≥ Eröffnung grün (auch Doji), sonst rot', () => {
    expect(volumeColor({ o: 100, c: 101 })).toBe(VOLUME_UP_COLOR);
    expect(volumeColor({ o: 100, c: 100 })).toBe(VOLUME_UP_COLOR);
    expect(volumeColor({ o: 100, c: 99 })).toBe(VOLUME_DOWN_COLOR);
  });
});

describe('Volumenbalken: Daten und Ausrichtung', () => {
  it('Wert in Basiswährung (Lots / 10^qtyDecimals)', () => {
    expect(volumeValue(bar(60, 10, 12, 1500), 3)).toBe(1.5);
    expect(volumeValue(bar(60, 10, 12, 7), 0)).toBe(7);
  });
  it('Autoskalierung über [0, Volumen]; Bars ohne Volumenfeld sind Lücken (nichts erfunden)', () => {
    const v = new VolumeSeriesView();
    v.qtyDecimals = 3;
    const it = bar(60, 10, 12, 2500) as VolumeItem;
    expect(v.priceValueBuilder(it)).toEqual([0, 2.5]);
    expect(v.isWhitespace(it)).toBe(false);
    expect(v.isWhitespace({ time: 120 as UTCTimestamp })).toBe(true);
  });
  it('Balken so breit wie der Kerzenkörper der Bibliothek', () => {
    // Werte der Formel optimalCandlestickWidth (lightweight-charts 5.3)
    expect(candleBodyWidth(3, 1)).toBe(3);
    expect(candleBodyWidth(3, 2)).toBe(6);
    expect(candleBodyWidth(6, 1)).toBe(5);
    expect(candleBodyWidth(20, 1)).toBe(16);
    expect(candleBodyWidth(0.5, 2)).toBe(2);
    expect(candleBodyWidth(1, 1)).toBe(1);
  });
  it('Spalte zentriert auf der Bar-Mitte (gleiche Rundung wie die Kerzen)', () => {
    for (const [x, bs, pr] of [
      [100, 20, 1],
      [100.4, 7, 2],
      [55.5, 3, 1.5],
      [10, 0.6, 2],
    ] as const) {
      const [l, r] = volumeColumn(x, bs, pr);
      expect(r - l).toBe(candleBodyWidth(bs, pr));
      const mid = Math.round(x * pr);
      expect(l).toBe(mid - Math.floor((r - l) / 2));
      expect(l).toBeLessThanOrEqual(mid);
      expect(r).toBeGreaterThan(mid);
    }
  });
});

describe('Volumenbalken: kompakte Achsenwerte', () => {
  it.each([
    [0, '0'],
    [0.0421, '0.0421'],
    [0.5, '0.5'],
    [2.5, '2.5'],
    [12.5, '12.5'],
    [950, '950'],
    [999.4, '999'],
    [1000, '1K'],
    [1200, '1.2K'],
    [1250, '1.25K'],
    [12_500, '12.5K'],
    [250_000, '250K'],
    [3_400_000, '3.4M'],
    [1_250_000_000, '1.25B'],
  ])('%d → %s', (v, s) => {
    expect(fmtVolumeCompact(v)).toBe(s);
  });
  it('Grenzen runden nicht auf „1000K"', () => {
    expect(fmtVolumeCompact(999_999)).toBe('1M');
    expect(fmtVolumeCompact(999.999)).toBe('1K');
  });
  it('typische Achsenschritte bleiben unterscheidbar', () => {
    const ticks = [0, 250, 500, 750, 1000, 1250, 1500, 1750, 2000, 2500, 5000, 7500, 10_000];
    const labels = ticks.map(fmtVolumeCompact);
    expect(new Set(labels).size).toBe(ticks.length);
  });
});

describe('Volumenbalken: Tooltip', () => {
  it('exakter Wert mit Einheit (Basiswährung), Richtung, live gekennzeichnet', () => {
    expect(volumeHoverText(bar(60, 10, 12, 1234567), 3, 'BTC')).toBe(
      'Volumen 1 234.567 BTC (Bid + Ask) · Kerze steigend',
    );
    expect(volumeHoverText(bar(60, 12, 10, 5, true), 3, 'ETH')).toBe(
      'Volumen 0.005 ETH (Bid + Ask) · Kerze fallend · vorläufig (live)',
    );
  });
});

describe('Volumenbalken: Höhe und Aufteilung', () => {
  it('Standard ≈ 18 % der Chart-Höhe, begrenzt', () => {
    expect(volumeDefaultHeight(600)).toBe(108);
    expect(volumeDefaultHeight(200)).toBe(VOLUME_MIN_PX);
    expect(volumeDefaultHeight(2000)).toBe(VOLUME_DEFAULT_MAX_PX);
  });
  it('gezogene Höhe: mindestens MIN, höchstens 45 %', () => {
    expect(clampVolumeWant(10, 800)).toBe(VOLUME_MIN_PX);
    expect(clampVolumeWant(500, 800)).toBe(360);
    expect(clampVolumeWant(200, 800)).toBe(200);
  });
  it('Gesamthöhe bleibt konstant; die Hauptpane gibt ab', () => {
    for (const total of [300, 520, 800, 1400]) {
      for (const stats of [null, 60, 300]) {
        for (const vol of [null, 48, 108, 400]) {
          const L = paneLayout(total, vol, stats);
          expect(L.main + L.vol + L.stats).toBe(total);
          if (vol === null) expect(L.vol).toBe(0);
          if (stats === null) expect(L.stats).toBe(0);
        }
      }
    }
  });
  it('Hauptpane behält mindestens max(200 px, 40 %)', () => {
    const L = paneLayout(800, 360, 400);
    expect(L).toEqual({ main: 320, vol: 360, stats: 120 });
    expect(L.main).toBeGreaterThanOrEqual(MAIN_MIN_PX);
    const small = paneLayout(300, 108, null);
    expect(small.main).toBe(200);
    expect(small.vol).toBe(100);
  });
  it('Stats-Grid berücksichtigt die Volumenhöhe (reserviert)', () => {
    // 1000 px: Hauptpane ≥ 400; ohne Volumen höchstens 600, mit 150 px Volumen höchstens 450
    expect(clampStatsHeight(2000, 20, 1000)).toBe(600);
    expect(clampStatsHeight(2000, 20, 1000, 150)).toBe(450);
    // alte Aufrufe ohne reserviert unverändert
    expect(clampStatsHeight(88, 4, 1000)).toBe(clampStatsHeight(88, 4, 1000, 0));
    expect(statsDragResult(88, 500, 20, 1000, 150)).toEqual({ keep: 500, apply: 450 });
  });
});

describe('Volumenbalken: URL-Zustand', () => {
  it('Standard an; alte Links ohne vb bleiben unverändert (an, nichts geschrieben)', () => {
    expect(FOOTPRINT_DEFAULTS.volBars).toBe(true);
    const old = new URLSearchParams('sym=BTCUSDT&tf=1h&type=delta&r=auto&sg=1');
    const u = parsePanelUrl(old);
    expect(u.fpo.volBars).toBe(true);
    expect(footprintParamsQuery(u.fpo)).toBe('&sg=1');
  });
  it('vb=0 = aus, Rundreise; vb=1 und Unsinn = Standard (an)', () => {
    const off = parseFootprintParams(new URLSearchParams('vb=0'));
    expect(off.volBars).toBe(false);
    expect(footprintParamsQuery(off)).toBe('&vb=0');
    expect(parseFootprintParams(new URLSearchParams(footprintParamsQuery(off))).volBars).toBe(
      false,
    );
    expect(parseFootprintParams(new URLSearchParams('vb=1')).volBars).toBe(true);
    expect(parseFootprintParams(new URLSearchParams('vb=x')).volBars).toBe(true);
  });
  it('je Panel: zweites Panel mit Präfix b., Panels unabhängig', () => {
    const q = new URLSearchParams('sym=BTCUSDT&tf=1m&b.sym=ETHUSDT&b.tf=5m&b.vb=0');
    const a = parsePanelUrl(q, '');
    const b = parsePanelUrl(q, 'b.');
    expect(a.fpo.volBars).toBe(true);
    expect(b.fpo.volBars).toBe(false);
    const out = panelQuery(
      {
        sym: b.sym,
        tf: b.tf,
        r: b.r,
        fpo: b.fpo,
        prof: b.prof,
        bt: b.bt,
        btFloor: null,
        view: b.view,
        tpo: b.tpo,
      },
      'b.',
    );
    expect(out).toContain('&b.vb=0');
  });
});

describe('Volumenbalken: gemerkte Höhe', () => {
  function mem(): Pick<Storage, 'getItem' | 'setItem'> {
    const m = new Map<string, string>();
    return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => void m.set(k, v) };
  }
  it('je Seite, zweites Panel ohne eigene Höhe übernimmt die erste', () => {
    const s = mem();
    expect(loadVolumeHeight(s)).toBeNull();
    storeVolumeHeight(140.4, s);
    expect(loadVolumeHeight(s)).toBe(140);
    expect(loadVolumeHeight(s, `${VOLUME_HEIGHT_KEY}.b`)).toBe(140);
    storeVolumeHeight(90, s, `${VOLUME_HEIGHT_KEY}.b`);
    expect(loadVolumeHeight(s, `${VOLUME_HEIGHT_KEY}.b`)).toBe(90);
    expect(loadVolumeHeight(s)).toBe(140);
  });
  it('Ungültiges wird ignoriert', () => {
    const s = mem();
    s.setItem(VOLUME_HEIGHT_KEY, 'abc');
    expect(loadVolumeHeight(s)).toBeNull();
    s.setItem(VOLUME_HEIGHT_KEY, '5');
    expect(loadVolumeHeight(s)).toBeNull();
  });
});
