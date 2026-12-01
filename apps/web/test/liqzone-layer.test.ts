// Review B2c (M3, M4, M5, L1, L5, L6): Ebene der geschätzten Liquidationszonen im Hauptthread.
//  - Endstück gegen den Kern: Stand bei processedTo, abgeräumt durch die Minuten danach, ist genau der
//    Zustand des Kerns, wenn das OI-Fenster danach keinen Zugang und keinen Rückgang bringt (ΔOI = 0);
//  - das inkrementell gemalte Endstück-Bild = Neuaufbau = Werte je Halbspalte (colValues);
//  - Aussetzen, Symbol ohne Zonen und Symbolwechsel geben die Sicht im Worker frei;
//  - Herkunft entprellt, nur die jüngste; Labels über ihre Kennung; keine alten Labels nach einem
//    Zeitrahmenwechsel; Zellbudget → gröbere Zeilen.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  defaultParams,
  LZ_DAY_MS,
  LZ_NL,
  LzEngine,
  type LiveBar,
  type LzSide,
} from '@orderflow/core/browser';
import { LiqZoneLayer, type LzHost } from '../src/lib/liqzone/layer.ts';
import { glowLut, LQZ_DEFAULT, lutIndex, LUT_SIZE, normWeights } from '../src/lib/liqzone/model.ts';
import type { LiqZoneHub } from '../src/lib/liqzone/hub.ts';
import {
  LZ_BUDGET_ERROR,
  type LzTailUpdate,
  type LzViewRequest,
  type LzViewResult,
} from '../src/lib/liqzone/protocol.ts';

const MIN = 60_000;
const DAY = LZ_DAY_MS;
const G = 1000;
const T0 = Date.UTC(2026, 5, 4);

// ---------------------------------------------------------------- Canvas-Attrappe (ImageData behalten)

class FakeCtx {
  last: { data: Uint8ClampedArray; width: number; height: number } | null = null;
  createImageData(w: number, h: number) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  }
  putImageData(img: { data: Uint8ClampedArray; width: number; height: number }) {
    this.last = img;
  }
  drawImage() {}
  save() {}
  restore() {}
  fillRect() {}
  strokeRect() {}
  measureText() {
    return { width: 50 };
  }
  fillText() {}
  beginPath() {}
  rect() {}
  fill() {}
  clip() {}
  moveTo() {}
  lineTo() {}
  stroke() {}
  setLineDash() {}
}
const G0 = globalThis as unknown as { OffscreenCanvas?: unknown };
let savedOC: unknown;
beforeEach(() => {
  savedOC = G0.OffscreenCanvas;
  G0.OffscreenCanvas = class {
    width: number;
    height: number;
    ctx = new FakeCtx();
    constructor(w: number, h: number) {
      this.width = w;
      this.height = h;
    }
    getContext() {
      return this.ctx;
    }
  };
});
afterEach(() => {
  G0.OffscreenCanvas = savedOC;
  vi.useRealTimers();
});

/** Farbe → LUT-Stufe (gleiche Packung wie die Ebene: RGBA little endian) */
function lutIndexOfColor(): Map<number, number> {
  const l = glowLut();
  const m = new Map<number, number>();
  const v = new DataView(new ArrayBuffer(4));
  for (let k = 0; k < LUT_SIZE; k++) {
    for (let c = 0; c < 4; c++) v.setUint8(c, l[4 * k + c]!);
    m.set(v.getUint32(0, true), k);
  }
  return m;
}

// ---------------------------------------------------------------- Markt und Kern

function market(days: number, seed: number) {
  let x = seed;
  const r = () => (x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const n = days * 1440;
  const lo = new Int32Array(n);
  const hi = new Int32Array(n);
  const b = new Float64Array(n);
  const s = new Float64Array(n);
  let p = 6_000_000;
  for (let i = 0; i < n; i++) {
    const a = p;
    p = Math.max(3_000_000, p + Math.round((r() - 0.5) * 16_000));
    lo[i] = Math.min(a, p) - Math.round(r() * 6000);
    hi[i] = Math.max(a, p) + Math.round(r() * 6000);
    b[i] = 1 + Math.floor(r() * 3000);
    s[i] = 1 + Math.floor(r() * 3000);
  }
  const oiT: number[] = [];
  const oiV: number[] = [];
  let oi = 8_000_000;
  for (let t = 0; t <= n * MIN; t += 5 * MIN) {
    oi = Math.max(1_000_000, oi + Math.round((r() - 0.48) * 40_000));
    oiT.push(T0 + t);
    oiV.push(oi);
  }
  return { n, lo, hi, b, s, oiT, oiV };
}

/**
 * Kern bis pt (OI bis pt), danach ein OI-Fenster (pt, pt + 25 min] mit gleichem OI (ΔOI = 0): nur
 * Abräumen. Liefert Endstück-Daten wie der Worker (Stand bei pt im Fenster, Minuten danach) und den
 * Zustand des Kerns je Minute danach.
 */
function scenario() {
  const mk = market(10, 3);
  const pt = T0 + 8 * DAY + 7 * 3_600_000;
  const end = pt + 25 * MIN;
  const p = defaultParams('BTCUSDT', 10);
  const rowLo = 5200;
  const rowHi = 6800;
  const states = new Map<number, { side: number; row: number; q: Float64Array }[]>();
  const e = new LzEngine(p, {
    sampleStepMs: MIN,
    onSample: (t) => {
      if (t <= pt || t > end) return;
      const cells: { side: number; row: number; q: Float64Array }[] = [];
      for (const side of [0, 1] as LzSide[]) {
        const lv = e.levels(side, t, rowLo, rowHi);
        for (let i = 0; i < lv.rows.length; i++)
          cells.push({ side, row: lv.rows[i]!, q: lv.q.slice(i * LZ_NL, (i + 1) * LZ_NL) });
      }
      states.set(t, cells);
    },
  });
  const nm = (end - T0) / MIN;
  e.pushMinutes(
    T0,
    mk.lo.subarray(0, nm),
    mk.hi.subarray(0, nm),
    mk.b.subarray(0, nm),
    mk.s.subarray(0, nm),
  );
  const k = mk.oiT.indexOf(pt);
  e.pushOi(mk.oiT.slice(0, k + 1), mk.oiV.slice(0, k + 1));
  expect(e.process()).toBe(pt);
  // Stand bei pt (wie der Worker: Zeilen G, je Seite)
  const tailRows: number[] = [];
  const tailSide: number[] = [];
  const tailQ: number[] = [];
  for (const side of [0, 1] as LzSide[]) {
    const lv = e.levels(side, pt, rowLo, rowHi);
    for (let i = 0; i < lv.rows.length; i++) {
      tailRows.push(lv.rows[i]!);
      tailSide.push(side);
      for (let l = 0; l < LZ_NL; l++) tailQ.push(lv.q[i * LZ_NL + l]!);
    }
  }
  // ΔOI = 0 bis end: nur Abräumen
  e.pushOi([end], [mk.oiV[k]!]);
  expect(e.process()).toBe(end);
  const tT: number[] = [];
  const tLo: number[] = [];
  const tHi: number[] = [];
  for (let t = pt; t < end; t += MIN) {
    const i = (t - T0) / MIN;
    tT.push(t);
    tLo.push(mk.lo[i]!);
    tHi.push(mk.hi[i]!);
  }
  const step = MIN;
  const from = pt - 60 * MIN;
  const meta = { sym: 'BTCUSDT', tickRefUnits: 10, gridUnits: G, dataStart: T0, blockDays: 7 };
  const data: LzViewResult = {
    type: 'view',
    id: 1,
    seq: 1,
    key: 'BTCUSDT|30|0',
    req: { meta, lb: 30, hl: 0, from, to: end + 30 * MIN, step, D: G, rowLo, rowHi },
    t0: from,
    nCols: 61,
    off: new Int32Array(2 * 61 + 1),
    rows: new Int32Array(0),
    q: new Float32Array(0),
    processedTo: pt,
    oi: mk.oiV[k]!,
    open: new Float64Array(2 * LZ_NL),
    tailRows: Int32Array.from(tailRows),
    tailSide: Uint8Array.from(tailSide),
    tailQ: Float32Array.from(tailQ),
    tailT: Float64Array.from(tT),
    tailLo: Int32Array.from(tLo),
    tailHi: Int32Array.from(tHi),
    evT: new Float64Array(0),
    evSide: new Uint8Array(0),
    evRow: new Int32Array(0),
    evQ: new Float32Array(0),
    coverage: [],
    pendingFrom: null,
    stats: {} as LzViewResult['stats'],
    error: '',
  };
  return { mk, pt, end, data, states, rowLo, rowHi };
}

interface HubSpy {
  views: Omit<LzViewRequest, 'type'>[];
  releases: number[];
  origins: unknown[];
  listener: ((r: LzViewResult | LzTailUpdate) => void) | null;
}

function host(
  data: LzViewResult,
  over: Partial<LzHost> = {},
): { host: LzHost; spy: HubSpy; setLive(b: LiveBar[]): void } {
  const spy: HubSpy = { views: [], releases: [], origins: [], listener: null };
  const hub = {
    view: (r: Omit<LzViewRequest, 'type'>) => spy.views.push(r),
    register: (f: (r: LzViewResult | LzTailUpdate) => void) => {
      spy.listener = f;
      return 1;
    },
    release: (id: number) => spy.releases.push(id),
    unregister: () => {},
    origin: (r: unknown) => {
      spy.origins.push(r);
      return new Promise(() => {});
    },
    error: '',
  } as unknown as LiqZoneHub;
  const t0 = data.t0;
  const step = data.req.step;
  const items: { time: number; t: number; high: number; low: number }[] = [];
  for (let t = t0; t <= data.req.to; t += step)
    items.push({ time: t / 1000, t: t / 1000, high: 1, low: 1 });
  let live: LiveBar[] = [];
  let liveRev = 0;
  const pTop = ((data.req.rowHi + 1) * G) / 100;
  const pBot = (data.req.rowLo * G) / 100;
  const H = 800;
  const h: LzHost = {
    chart: { timeScale: () => ({ logicalToCoordinate: (l: number) => l * 4 }) } as never,
    apiBase: 'http://x',
    hub,
    sym: () => ({
      name: 'BTCUSDT',
      priceDecimals: 2,
      qtyDecimals: 3,
      tickRefUnits: 10,
      tickUnits: 10,
      dataFrom: T0,
      dataTo: T0 + 10 * DAY,
      tileConfigVersion: 1,
      tiles: {},
      liqZones: { available: true, oiSince: T0, gridUnits: G },
    }),
    tfSec: () => step / 1000,
    items: () => items as never,
    visibleTimeRange: () => [t0 / 1000, data.req.to / 1000],
    priceToY: (price) => ((pTop - price) / (pTop - pBot)) * H,
    coordinateToPrice: (y) => pTop - (y / H) * (pTop - pBot),
    rowUnits: () => G,
    gestureActive: () => true,
    liveMinutes: () => live,
    liveRev: () => liveRev,
    depthWidth: () => 0,
    footprintNumbers: () => false,
    blockDays: () => 7,
    refreshHover: () => {},
    ...over,
  };
  return {
    host: h,
    spy,
    setLive: (b) => {
      live = b;
      liveRev++;
    },
  };
}

type LayerPriv = {
  data: LzViewResult | null;
  sentAt: number;
  seq: number;
  colValues(j: number, rv: [number, number]): { long: Float64Array; short: Float64Array } | null;
  drawHeat(s: unknown): void;
  drawLabels(s: unknown): void;
  tail: {
    canvas: { ctx: FakeCtx; width: number };
    j0: number;
    j1: number;
    y0: number;
    h: number;
  } | null;
  labelPlan: unknown[];
  labelsOut: unknown[];
  ref: number | null;
};

const scope = () => ({
  context: new FakeCtx(),
  mediaSize: { width: 1200, height: 800 },
  bitmapSize: { width: 1200, height: 800 },
  horizontalPixelRatio: 1,
  verticalPixelRatio: 1,
});

describe('Endstück (Review M4)', () => {
  it('Endstück gegen Kern: Stand bei processedTo, abgeräumt durch die Minuten danach = Zustand des Kerns', () => {
    const sc = scenario();
    const { host: h } = host(sc.data);
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as LayerPriv;
    L.data = sc.data;
    const w = normWeights(LQZ_DEFAULT.lev);
    const rv: [number, number] = [sc.rowLo, sc.rowHi];
    let checked = 0;
    let cleared = 0;
    for (const [t, cells] of sc.states) {
      // Halbspalte mit τ = t (rechte Hälfte des Bars davor)
      const j = 2 * ((t - sc.data.t0) / MIN) - 1;
      const v = L.colValues(j, rv)!;
      const want = {
        long: new Float64Array(rv[1] - rv[0] + 1),
        short: new Float64Array(rv[1] - rv[0] + 1),
      };
      for (const c of cells) {
        let x = 0;
        for (let l = 0; l < LZ_NL; l++) x += w[l]! * Math.fround(c.q[l]!);
        (c.side === 0 ? want.long : want.short)[c.row - rv[0]] = x;
      }
      for (let i = 0; i < want.long.length; i++) {
        expect(v.long[i]).toBeCloseTo(want.long[i]!, 6);
        expect(v.short[i]).toBeCloseTo(want.short[i]!, 6);
        if (want.long[i] === 0 && sc.data.tailRows.includes(rv[0] + i)) cleared++;
      }
      checked++;
    }
    expect(checked).toBe(25);
    expect(cleared).toBeGreaterThan(0); // das Abräumen kommt tatsächlich vor
  });

  it('Bild = Werte je Halbspalte; neues Tief malt nur ab seiner Halbspalte und gleicht dem Neuaufbau', () => {
    const sc = scenario();
    // Uhr: kurz nach dem Ende des Endstücks (Halbspalten danach sind „Zukunft")
    vi.useFakeTimers({ toFake: ['Date'], now: sc.end + 30 * MIN });
    const { host: h, setLive } = host(sc.data);
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as LayerPriv;
    L.sentAt = performance.now() + 1e9;
    L.data = sc.data;
    const inv = lutIndexOfColor();
    const thr = LQZ_DEFAULT.min / 100;
    const check = () => {
      L.drawHeat(scope());
      const im = L.tail!;
      const img = im.canvas.ctx.last!;
      const px = new Uint32Array(img.data.buffer);
      const W = img.width; // Zeilenlänge der Leinwand (mit Vorrat für neue Kerzen)
      let bad = 0;
      for (let j = im.j0; j < im.j1; j++) {
        const v = L.colValues(j, [sc.rowLo, sc.rowHi])!;
        for (let y = 0; y < im.h; y++) {
          const r = sc.rowHi - (im.y0 + y);
          const want = lutIndex(
            v.long[r - sc.rowLo]! + v.short[r - sc.rowLo]!,
            L.ref!,
            'sqrt',
            thr,
          );
          const c = px[y * W + (j - im.j0)]!;
          const got = c === 0 ? -1 : inv.get(c)!;
          if (Math.abs(got - want) > (want < 0 || got < 0 ? 0 : 1)) bad++;
        }
      }
      return bad;
    };
    expect(check()).toBe(0);
    // Live: Minuten nach dem Endstück, eine davon mit tiefem Tief (räumt Long-Zeilen ab)
    const bars: LiveBar[] = [];
    for (let t = sc.end; t < sc.end + 20 * MIN; t += MIN) {
      const i = (t - T0) / MIN;
      bars.push({
        ts: t,
        open: 0,
        high: sc.mk.hi[i]!,
        low: sc.mk.lo[i]!,
        close: 0,
        buyQ: 1,
        sellQ: 1,
        buyA: 1,
        sellA: 1,
        firstAgg: 0,
        lastAgg: 0,
      });
    }
    setLive(bars);
    expect(check()).toBe(0);
    const tailBefore = L.tail;
    bars[bars.length - 1] = {
      ...bars[bars.length - 1]!,
      low: bars[bars.length - 1]!.low - 300_000,
    };
    setLive([...bars]);
    expect(check()).toBe(0);
    expect(L.tail).toBe(tailBefore); // gleiches Bild, nur ab der Änderung neu gemalt
  });

  it('Nachreview M2: neue Kerze erweitert das Endstück-Bild nach rechts, Bild = Vollaufbau', () => {
    const sc = scenario();
    const live = (until: number): LiveBar[] => {
      const bars: LiveBar[] = [];
      for (let t = sc.end; t < until; t += MIN) {
        const i = (t - T0) / MIN;
        bars.push({
          ts: t,
          open: 0,
          high: sc.mk.hi[i]! + (t === until - MIN ? 200_000 : 0),
          low: sc.mk.lo[i]!,
          close: 0,
          buyQ: 1,
          sellQ: 1,
          buyA: 1,
          sellA: 1,
          firstAgg: 0,
          lastAgg: 0,
        });
      }
      return bars;
    };
    const pixels = (L: LayerPriv) => {
      const im = L.tail!;
      const img = im.canvas.ctx.last!;
      const px = new Uint32Array(img.data.buffer);
      const out: number[] = [];
      for (let y = 0; y < im.h; y++)
        for (let j = im.j0; j < im.j1; j++) out.push(px[y * img.width + (j - im.j0)]!);
      return { j0: im.j0, j1: im.j1, y0: im.y0, out };
    };
    let now = sc.end + 3 * MIN + 20_000;
    vi.useFakeTimers({ toFake: ['Date'], now });
    const { host: h, setLive } = host(sc.data);
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as LayerPriv;
    L.sentAt = performance.now() + 1e9;
    L.data = sc.data;
    setLive(live(sc.end + 3 * MIN));
    L.drawHeat(scope());
    expect(layer.counters.tailFull).toBe(1);
    const img0 = L.tail;
    for (let k = 4; k <= 9; k++) {
      // eine Minute später: neue Kerze (jEnd + 2, jFuture + 2), neue Live-Minute mit neuem Hoch
      now = sc.end + k * MIN + 20_000;
      vi.setSystemTime(now);
      setLive(live(sc.end + k * MIN));
      L.drawHeat(scope());
      expect(L.tail).toBe(img0);
      expect(layer.counters.tailFull).toBe(1);
      // Vergleich: neue Ebene, Vollaufbau beim selben Stand
      const { host: h2, setLive: setLive2 } = host(sc.data);
      const full = new LiqZoneLayer(h2);
      full.set({ ...LQZ_DEFAULT, on: true });
      const F = full as unknown as LayerPriv;
      F.sentAt = performance.now() + 1e9;
      F.data = sc.data;
      setLive2(live(sc.end + k * MIN));
      F.drawHeat(scope());
      expect(F.ref).toBe(L.ref);
      expect(pixels(L)).toEqual(pixels(F));
    }
  });
});

describe('Sicht freigeben, Herkunft, Labels, Budget', () => {
  it('Review 3: drawingCells nur, wenn die Ebene Zellen zeichnet (nicht beim Laden, nicht aus)', () => {
    const sc = scenario();
    vi.useFakeTimers({ toFake: ['Date'], now: sc.end + 30 * MIN });
    const { host: h } = host(sc.data);
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as LayerPriv;
    L.sentAt = performance.now() + 1e9;
    // an, aber noch keine Daten (lädt): Profil behält seine Value-Area-Fläche
    L.drawHeat(scope());
    expect(layer.drawingCells).toBe(false);
    L.data = sc.data;
    L.drawHeat(scope());
    expect(layer.drawingCells).toBe(true);
    layer.set({ ...LQZ_DEFAULT, on: false });
    expect(layer.drawingCells).toBe(false);
  });

  const sc = scenario();

  it('Aussetzen (TPO), Ebene aus, Symbolwechsel und Symbol ohne Zonen geben die Sicht frei (M5)', () => {
    let avail = true;
    const { host: h, spy } = host(sc.data, {
      sym: () => ({
        name: 'BTCUSDT',
        priceDecimals: 2,
        qtyDecimals: 3,
        tickRefUnits: 10,
        tickUnits: 10,
        dataFrom: T0,
        dataTo: T0 + 10 * DAY,
        tileConfigVersion: 1,
        tiles: {},
        liqZones: { available: avail, oiSince: T0, gridUnits: G },
      }),
      gestureActive: () => false,
    });
    const layer = new LiqZoneLayer(h);
    const L = layer as unknown as LayerPriv;
    layer.set({ ...LQZ_DEFAULT, on: true });
    const draw = () => {
      L.sentAt = -1e9;
      L.drawHeat(scope());
    };
    draw();
    expect(spy.views.length).toBe(1);
    layer.suspended = true;
    expect(spy.releases.length).toBe(1);
    draw();
    expect(spy.views.length).toBe(1);
    layer.suspended = false;
    draw();
    expect(spy.views.length).toBe(2);
    layer.resetForSymbol();
    expect(spy.releases.length).toBe(2);
    draw();
    expect(spy.views.length).toBe(3);
    avail = false; // Symbol ohne Zonen
    draw();
    expect(spy.releases.length).toBe(3);
    draw();
    expect(spy.releases.length).toBe(3); // nicht je Frame
  });

  it('Herkunft: entprellt, nur die jüngste Zeile wird angefragt (M3)', () => {
    vi.useFakeTimers();
    const { host: h, spy } = host(sc.data);
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as LayerPriv;
    L.sentAt = performance.now() + 1e9;
    L.data = sc.data;
    L.drawHeat(scope());
    // über viele Zeilen des Endstücks fahren
    const tSec = (sc.pt + 10 * MIN) / 1000;
    let hits = 0;
    for (let y = 0; y < 800; y += 3) if (layer.hoverText(400, y, tSec)) hits++;
    expect(hits).toBeGreaterThan(5);
    expect(spy.origins.length).toBe(0);
    vi.advanceTimersByTime(200);
    expect(spy.origins.length).toBe(1);
  });

  it('kein passendes Ergebnis (Zeitrahmenwechsel): keine alten Labels (L6)', () => {
    let tf = 60;
    const { host: h } = host(sc.data, { tfSec: () => tf });
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true, n: 5 });
    const L = layer as unknown as LayerPriv;
    L.sentAt = performance.now() + 1e9;
    L.data = sc.data;
    L.drawHeat(scope());
    expect(L.labelPlan.length).toBeGreaterThan(0);
    tf = 300;
    L.drawHeat(scope());
    expect(L.labelPlan.length).toBe(0);
    expect(layer.readout().labels.length).toBe(0);
  });

  it('D3: Labels enden am Ende der Zonen, nicht am rechten Chartrand; ohne Zone im Bild keine', () => {
    let shift = 0;
    const { host: h } = host(sc.data, {
      chart: {
        timeScale: () => ({ logicalToCoordinate: (l: number) => l * 4 - shift }),
      } as never,
    });
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true, n: 5 });
    const L = layer as unknown as LayerPriv & {
      labelBoxes: { x: number; w: number }[];
      zoneEndX: number;
    };
    L.sentAt = performance.now() + 1e9;
    L.data = sc.data;
    L.drawHeat(scope());
    L.drawLabels(scope());
    expect(L.labelBoxes.length).toBeGreaterThan(0);
    // Daten enden weit links vom rechten Rand (1200 px): Labels enden dort
    expect(L.zoneEndX).toBeLessThan(600);
    for (const b of L.labelBoxes) expect(b.x + b.w).toBeLessThanOrEqual(L.zoneEndX);
    // Zonen ganz links aus dem Bild geschoben: keine Labels
    shift = 10_000;
    L.drawHeat(scope());
    L.drawLabels(scope());
    expect(L.labelBoxes.length).toBe(0);
  });

  it('Zellbudget überschritten: neue Anfrage mit gröberen Zeilen (L1)', () => {
    const { host: h, spy } = host(sc.data, { gestureActive: () => false });
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as LayerPriv;
    L.sentAt = -1e9;
    L.drawHeat(scope());
    expect(spy.views.length).toBe(1);
    const D0 = spy.views[0]!.D;
    spy.listener!({ ...sc.data, seq: L.seq, nCols: 0, error: LZ_BUDGET_ERROR });
    L.sentAt = -1e9;
    L.drawHeat(scope());
    expect(spy.views.length).toBe(2);
    expect(spy.views[1]!.D).toBe(2 * D0);
    expect(layer.readout().gridNote).toMatch(/gröber/);
  });

  it('Nachreview N6: nach dem Zurückzoomen wieder feiner, ohne Pendeln an der Grenze', () => {
    let vis: [number, number] = [sc.data.t0 / 1000, sc.data.req.to / 1000];
    const { host: h, spy } = host(sc.data, {
      gestureActive: () => false,
      visibleTimeRange: () => vis,
    });
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as LayerPriv;
    const draw = () => {
      L.sentAt = -1e9;
      L.drawHeat(scope());
    };
    draw();
    const D0 = spy.views[0]!.D;
    const span = vis[1] - vis[0];
    spy.listener!({ ...sc.data, seq: L.seq, nCols: 0, error: LZ_BUDGET_ERROR });
    draw();
    expect(spy.views.at(-1)!.D).toBe(2 * D0);
    // etwas enger (Fläche > halbe Fehlerfläche): bleibt grob
    vis = [vis[0] + span * 0.2, vis[1]];
    draw();
    expect(spy.views.at(-1)!.D).toBe(2 * D0);
    // deutlich enger (Zeitraum ein Viertel): wieder fein
    vis = [vis[1] - span / 4, vis[1]];
    draw();
    expect(spy.views.at(-1)!.D).toBe(D0);
    expect(layer.readout().gridNote).not.toMatch(/gröber/);
    // wieder ganz weit: grob erst nach erneutem Budgetfehler (kein Raten)
    vis = [sc.data.t0 / 1000, sc.data.req.to / 1000];
    draw();
    expect(spy.views.at(-1)!.D).toBe(D0);
  });
});

describe('Gewichtung fortgesetzter Ergebnisse', () => {
  it('übernimmt alte Zellwerte nur aus derselben Rechenkette (Review-Nachtrag)', () => {
    const sc = scenario();
    const { host: h, spy } = host(sc.data);
    const layer = new LiqZoneLayer(h);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as LayerPriv & { weighted(): Float32Array };
    // erste Anfrage, damit die Ebene registriert ist
    L.sentAt = -1e9;
    L.drawHeat(scope());
    const res = (q: number, chain: number, continued: boolean): LzViewResult => ({
      ...sc.data,
      seq: L.seq,
      nCols: 2,
      off: Int32Array.from([0, 1, 1, 2, 2]),
      rows: Int32Array.from([5500, 5500]),
      q: new Float32Array(16).fill(q),
      stats: { ...sc.data.stats, continued, chain },
    });
    spy.listener!(res(1, 1, false));
    expect(L.weighted()[0]).toBeCloseTo(1, 6);
    // fortgesetzt, aber aus einer anderen Kette (z. B. nach einem verworfenen Ergebnis): neu gewichten
    spy.listener!(res(2, 2, true));
    expect(L.weighted()[0]).toBeCloseTo(2, 6);
    // dieselbe Kette: alte Zellen übernommen, neue gerechnet
    spy.listener!({
      ...res(2, 2, true),
      nCols: 3,
      off: Int32Array.from([0, 1, 1, 2, 2, 3, 3]),
      rows: Int32Array.from([5500, 5500, 5500]),
      q: new Float32Array(24).fill(2),
    });
    expect(Array.from(L.weighted())).toEqual([2, 2, 2].map((x) => Math.fround(x)));
  });
});
