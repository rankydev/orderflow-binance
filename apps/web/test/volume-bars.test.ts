import { describe, expect, it } from 'vitest';
// ausgelieferter Code der Bibliothek (npm workspaces: im Wurzel-node_modules) als Text
import libSrc from '../../../node_modules/lightweight-charts/dist/lightweight-charts.development.mjs?raw';
import type { UTCTimestamp } from 'lightweight-charts';
import {
  candleBodyWidth,
  clampVolumeWant,
  columnLeft,
  fmtVolumeCompact,
  VOLUME_DEFAULT_MAX_PX,
  VOLUME_DOWN_COLOR,
  VOLUME_MIN_PX,
  VOLUME_UP_COLOR,
  volumeColor,
  volumeDefaultHeight,
  volumeHoverText,
  VolumeSeriesView,
  volumeValue,
  withAlpha,
  type VolumeItem,
} from '../src/lib/volume-pane.ts';
import { DOWN_COLOR, UP_COLOR } from '../src/lib/footprint-series.ts';
import { baseAsset } from '../src/lib/format.ts';
import type { BarItem } from '../src/lib/types.ts';

function bar(t: number, o: number, c: number, v: number, live = false): VolumeItem {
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

describe('Volumenbalken: Daten', () => {
  it('Wert in Basiswährung (Lots / 10^qtyDecimals)', () => {
    expect(volumeValue(bar(60, 10, 12, 1500), 3)).toBe(1.5);
    expect(volumeValue(bar(60, 10, 12, 7), 0)).toBe(7);
  });
  it('Autoskalierung über [0, Volumen]; Bars ohne Volumenfeld sind Lücken (nichts erfunden)', () => {
    const v = new VolumeSeriesView();
    v.qtyDecimals = 3;
    const it = bar(60, 10, 12, 2500);
    expect(v.priceValueBuilder(it)).toEqual([0, 2.5]);
    expect(v.isWhitespace(it)).toBe(false);
    expect(v.isWhitespace({ time: 120 as UTCTimestamp })).toBe(true);
  });
  it('N1: kein Zusammenfassen – Balken, Skala und Tooltip zeigen dieselben Einzelwerte', () => {
    const view = new VolumeSeriesView();
    view.qtyDecimals = 0;
    // ohne conflationReducer fasst die Bibliothek eine Custom Series nie zusammen
    expect('conflationReducer' in view).toBe(false);
    // die Skala (Autoskalierung über priceValueBuilder) und die gezeichneten Balken nutzen denselben
    // Wert je Bar; der höchste gezeichnete Balken reicht genau bis zum Skalenmaximum, nie darüber
    const items = [5, 30, 12, 7, 30, 1].map((v, i) => bar(60 * (i + 1), 10, i % 2 ? 9 : 12, v));
    const max = Math.max(...items.map((it) => view.priceValueBuilder(it)[1]!));
    const toY = (p: number) => 100 - (p / max) * 100; // Skala 0 … max auf 100 px
    view.update({
      bars: items.map((it, i) => ({ x: 5 + i, time: it.time, originalData: it, barColor: '' })),
      barSpacing: 0.3, // weit herausgezoomt: mehrere Bars je Pixelspalte
      visibleRange: { from: 0, to: items.length },
      conflationFactor: 4,
    } as never);
    const m = mockTarget();
    view.renderer().draw(m.target as never, toY as never, true);
    expect(m.rects).toHaveLength(items.length);
    expect(Math.min(...m.rects.map((r) => r.y))).toBe(0);
    for (const r of m.rects) expect(r.y).toBeGreaterThanOrEqual(0);
    // Tooltip = Wert des Bars unter dem Zeiger, gleich dem Balken
    expect(volumeHoverText(items[1]!, 0, 'BTC')).toContain('Volumen 30 BTC');
  });
});

// Kerzenbreite der Bibliothek: Funktion optimalCandlestickWidth aus dem ausgelieferten Code (keine Kopie)
// plus die Paritätskorrektur des Kerzen-Renderers, deren Vorhandensein ebenfalls im Code geprüft wird.
function libCandleWidth(bs: number, pr: number): number {
  const m = /function optimalCandlestickWidth\(barSpacing, pixelRatio\) \{[\s\S]*?\n\}\n/.exec(
    libSrc,
  );
  if (!m) throw new Error('optimalCandlestickWidth nicht gefunden');
  const f = new Function(`${m[0]}; return optimalCandlestickWidth;`)() as (
    a: number,
    b: number,
  ) => number;
  let w = f(bs, pr);
  const wick = Math.floor(pr);
  if (w >= 2 && wick % 2 !== w % 2) w--;
  return w;
}

describe('Volumenbalken: Breite und Lage wie die Kerzenkörper', () => {
  it('der Kerzen-Renderer der Bibliothek korrigiert die Parität (Voraussetzung des Vergleichs)', () => {
    expect(libSrc).toContain('if ((wickWidth % 2) !== (this._private__barWidth % 2))');
  });
  it('gleich breit wie die Kerze der Bibliothek über alle Zoomstufen, DPR 1 / 1.5 / 2 / 3', () => {
    for (const pr of [1, 1.25, 1.5, 2, 3]) {
      for (let bs = 0.1; bs <= 120; bs += 0.37) {
        expect(candleBodyWidth(bs, pr), `bs ${bs} pr ${pr}`).toBe(libCandleWidth(bs, pr));
      }
    }
  });
  it('bekannte Werte (Review S3): 46 px bei DPR 1 → 35, 20 px → 15', () => {
    expect(candleBodyWidth(46, 1)).toBe(35);
    expect(candleBodyWidth(20, 1)).toBe(15);
    expect(candleBodyWidth(3, 2)).toBe(6);
    expect(candleBodyWidth(6, 1)).toBe(5);
    expect(candleBodyWidth(46, 2)).toBe(72);
    expect(candleBodyWidth(1, 1)).toBe(1);
  });
  it('linker Rand wie bei den Kerzen: round(x · pr) − ⌊w / 2⌋', () => {
    expect(columnLeft(100, 35, 1)).toBe(83);
    expect(columnLeft(100.4, 6, 2)).toBe(198);
    expect(columnLeft(55.5, 3, 1.5)).toBe(82);
  });
});

/** Attrappe des Zeichenkontexts: protokolliert fillRect mit der jeweils gesetzten Farbe. */
function mockTarget(hpr = 1, vpr = 1) {
  const rects: { color: string; x: number; y: number; w: number; h: number }[] = [];
  let colorSets = 0;
  const ctx = {
    _fill: '',
    set fillStyle(v: string) {
      this._fill = v;
      colorSets++;
    },
    get fillStyle() {
      return this._fill;
    },
    fillRect(x: number, y: number, w: number, h: number) {
      rects.push({ color: this._fill, x, y, w, h });
    },
  };
  const target = {
    useBitmapCoordinateSpace(cb: (s: unknown) => void) {
      cb({
        context: ctx,
        horizontalPixelRatio: hpr,
        verticalPixelRatio: vpr,
        bitmapSize: { width: 1000, height: 100 },
        mediaSize: { width: 1000 / hpr, height: 100 / vpr },
      });
    },
    useMediaCoordinateSpace() {},
  };
  return { rects, target, colorSets: () => colorSets };
}

/** Preis → y: Grundlinie 0 bei y = 100, 1 Einheit = 10 px. */
const priceToY = (p: number) => 100 - p * 10;

function draw(view: VolumeSeriesView, items: VolumeItem[], from = 0, to = items.length, bs = 10) {
  view.update({
    bars: items.map((it, i) => ({
      x: 5 + i * bs,
      time: it.time as never,
      originalData: it,
      barColor: '',
    })),
    barSpacing: bs,
    visibleRange: { from, to },
    conflationFactor: 1,
  } as never);
  const m = mockTarget();
  view.renderer().draw(m.target as never, priceToY as never, true);
  return m;
}

describe('Volumenbalken: Zeichnen (Renderer mit Attrappen-Kontext)', () => {
  const view = new VolumeSeriesView();
  view.qtyDecimals = 0;
  it('Grundlinie bei 0, Höhe = Volumen, Breite und Lage wie der Kerzenkörper', () => {
    const { rects } = draw(view, [bar(60, 10, 12, 3)]);
    const w = candleBodyWidth(10, 1);
    expect(rects).toEqual([{ color: VOLUME_UP_COLOR, x: 5 - Math.floor(w / 2), y: 70, w, h: 30 }]);
  });
  it('Volumen 0 wird übersprungen; kleinstes Volumen mindestens 1 px hoch', () => {
    const { rects } = draw(view, [bar(60, 10, 12, 0), bar(120, 10, 9, 0.001 as never)]);
    expect(rects).toHaveLength(1);
    expect(rects[0]!.h).toBe(1);
    expect(rects[0]!.y).toBe(99);
    expect(rects[0]!.color).toBe(VOLUME_DOWN_COLOR);
  });
  it('nur der sichtbare Bereich', () => {
    const items = [1, 2, 3, 4, 5].map((v, i) => bar(60 * (i + 1), 10, 12, v));
    expect(draw(view, items, 1, 3).rects.map((r) => r.h)).toEqual([20, 30]);
    // Bereich über das Datenende hinaus wird begrenzt
    expect(draw(view, items, 3, 99).rects.map((r) => r.h)).toEqual([40, 50]);
  });
  it('S2: ein Durchgang in Zeitfolge, Farbe nur bei Wechsel – keine Farbe wird zuletzt bevorzugt', () => {
    const items = [bar(60, 10, 12, 1), bar(120, 12, 9, 1), bar(180, 9, 11, 1), bar(240, 11, 13, 1)];
    const m = draw(view, items, 0, 4, 0.5);
    expect(m.rects.map((r) => r.color)).toEqual([
      VOLUME_UP_COLOR,
      VOLUME_DOWN_COLOR,
      VOLUME_UP_COLOR,
      VOLUME_UP_COLOR,
    ]);
    expect(m.colorSets()).toBe(3);
  });
  it('ohne Daten oder ohne sichtbaren Bereich: nichts', () => {
    const v = new VolumeSeriesView();
    const m = mockTarget();
    v.renderer().draw(m.target as never, priceToY as never, true);
    expect(m.rects).toHaveLength(0);
    v.update({ bars: [], barSpacing: 6, visibleRange: null, conflationFactor: 1 } as never);
    v.renderer().draw(m.target as never, priceToY as never, true);
    expect(m.rects).toHaveLength(0);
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
    expect(new Set(ticks.map(fmtVolumeCompact)).size).toBe(ticks.length);
  });
});

describe('Volumenbalken: Tooltip und Einheit', () => {
  it('exakter Wert mit Einheit (Basiswährung), Richtung, live gekennzeichnet', () => {
    expect(volumeHoverText(bar(60, 10, 12, 1234567) as BarItem, 3, 'BTC')).toBe(
      'Volumen 1 234.567 BTC (Bid + Ask) · Kerze steigend',
    );
    expect(volumeHoverText(bar(60, 12, 10, 5, true) as BarItem, 3, 'ETH')).toBe(
      'Volumen 0.005 ETH (Bid + Ask) · Kerze fallend · vorläufig (live)',
    );
  });
  it('Basiswährung: Metadaten vor Name; Quote und Testzusatz entfallen', () => {
    expect(baseAsset({ name: 'BTCUSDT' })).toBe('BTC');
    expect(baseAsset({ name: '1000PEPEUSDT' })).toBe('1000PEPE');
    expect(baseAsset({ name: 'ETHUSDC' })).toBe('ETH');
    expect(baseAsset({ name: 'BTCUSDT-SYN90' })).toBe('BTC');
    expect(baseAsset({ name: 'BTCFDUSD' })).toBe('BTC');
    expect(baseAsset({ name: 'XYZ' })).toBe('XYZ');
    expect(baseAsset({ name: 'USDT' })).toBe('USDT');
    expect(baseAsset({ name: 'BTCUSDT', baseAsset: 'XBT' })).toBe('XBT');
  });
});

describe('Volumenbalken: Höhe', () => {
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
});
