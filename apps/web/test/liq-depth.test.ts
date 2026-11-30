// Etappe B im Browser: Liquidations-Modell (URL-Rundlauf mit Präfix, Schwelle je Symbol, Marker-Auswahl,
// Naht DB/Live ohne Doppelzählung, Summen je Bar), Liquidations-Ebene mit gefälschter API (Marker,
// Summen, Abdeckung „nicht aufgezeichnet", Live-Ergänzung), Tiefen-Modell (URL, Skalierung, sichtbare
// Zeilen, kumuliert), Zustände der Tiefenleiste.
import {
  BOOK_WIRE_VERSION,
  depthSnapMsg,
  depthView,
  encodeLiq,
  type DepthState,
  type LiqData,
  type LiveLiq,
} from '@orderflow/core/browser';
import { describe, expect, it } from 'vitest';
import {
  barFrac,
  cumulative,
  DEPTH_W_DEFAULT,
  depthParamsQuery,
  parseDepthParams,
  visibleRows,
} from '../src/lib/depth/model.ts';
import { DepthLayer } from '../src/lib/depth/layer.ts';
import {
  LIQ_NONFINAL_TTL_MS,
  LIQ_SEAM_RELOAD_MS,
  LiqLayer,
  type LiqHost,
} from '../src/lib/liq/layer.ts';
import {
  barSums,
  clusterCell,
  clusterCellHyst,
  clusterMarks,
  defaultLiqMin,
  drawnGroups,
  groupOf,
  stepHyst,
  pow2Ceil,
  edgeOf,
  liqKey,
  liqParamsQuery,
  liqRadius,
  liqStepAfter,
  liveTailMarks,
  loadLiqMin,
  parseLiqParams,
  resolveLiqMin,
  selectMarks,
  storeLiqMin,
  type LiqMark,
} from '../src/lib/liq/model.ts';
import { BookLive } from '../src/lib/live.ts';
import { HitGrid } from '../src/lib/bigtrades/model.ts';
import { panelQuery, parsePanelUrl } from '../src/lib/url-state.ts';
import type { BarItem, SymbolInfo } from '../src/lib/types.ts';

const H = 3_600_000;
const T0 = Date.UTC(2026, 10, 30, 0);

function memStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}

describe('Liquidationen: URL und Schwelle', () => {
  it('lq/lqmin: Rundlauf, ungültige Werte, nur geschrieben wenn an', () => {
    expect(parseLiqParams(new URLSearchParams('lq=1&lqmin=20000'))).toEqual({
      on: true,
      min: 20000,
      cluster: true,
    });
    expect(parseLiqParams(new URLSearchParams('lq=0&lqmin=5'))).toEqual({
      on: false,
      min: null,
      cluster: true,
    });
    expect(parseLiqParams(new URLSearchParams('lqmin=1e4&lqc=0')).cluster).toBe(false);
    expect(liqParamsQuery({ on: true, min: 20000, cluster: true })).toBe('&lq=1&lqmin=20000');
    expect(liqParamsQuery({ on: true, min: 20000, cluster: false })).toBe(
      '&lq=1&lqmin=20000&lqc=0',
    );
    expect(liqParamsQuery({ on: false, min: 20000, cluster: false })).toBe('');
  });
  it('Panel-URL mit Präfix b.: lq/dp nur im eigenen Panel, Rundlauf exakt', () => {
    const q = new URLSearchParams(
      'sym=BTCUSDT&tf=1m&type=fp&r=auto&lq=1&lqmin=50000&b.sym=ETHUSDT&b.tf=5m&b.dp=1&b.dpw=160&b.dps=lin&b.lq=1&b.lqc=0',
    );
    const a = parsePanelUrl(q, '');
    const b = parsePanelUrl(q, 'b.');
    expect(a.lq).toEqual({ on: true, min: 50000, cluster: true });
    expect(parsePanelUrl(q, 'b.').lq).toEqual({ on: true, min: null, cluster: false });
    expect(a.dp.on).toBe(false);
    expect(b.dp).toEqual({ on: true, w: 160, scale: 'lin' });
    const out = (u: typeof a, p: string) =>
      panelQuery({ ...u, btFloor: null, lq: u.lq, dp: u.dp }, p);
    const back = new URLSearchParams(out(a, '') + out(b, 'b.'));
    expect(parsePanelUrl(back, '').lq).toEqual(a.lq);
    expect(parsePanelUrl(back, 'b.').lq).toEqual(b.lq);
    expect(out(b, 'b.')).toContain('&b.lq=1&b.lqc=0');
    expect(parsePanelUrl(back, 'b.').dp).toEqual(b.dp);
    expect(out(b, 'b.')).toContain('&b.dp=1&b.dpw=160&b.dps=lin');
  });
  it('alte Links ohne lq/dp: Ausgabe unverändert (keine neuen Parameter)', () => {
    const q = new URLSearchParams('sym=BTCUSDT&tf=1m&type=fp&r=auto');
    const u = parsePanelUrl(q, '');
    const s = panelQuery({ ...u, btFloor: null }, '');
    expect(s).not.toMatch(/lq|dp=/);
  });
  it('Schwelle: URL vor gespeichert vor Standard; je Symbol gemerkt', () => {
    const st = memStore();
    expect(defaultLiqMin('BTCUSDT')).toBe(10_000);
    expect(defaultLiqMin('ETHUSDT')).toBe(5_000);
    storeLiqMin('BTCUSDT', 20_000, st);
    expect(loadLiqMin('BTCUSDT', st)).toBe(20_000);
    expect(loadLiqMin('ETHUSDT', st)).toBeNull();
    expect(resolveLiqMin('BTCUSDT', 50_000, 20_000)).toBe(50_000);
    expect(resolveLiqMin('BTCUSDT', null, 20_000)).toBe(20_000);
    expect(resolveLiqMin('ETHUSDT', null, null)).toBe(5_000);
    expect(liqStepAfter(10_000, 1)).toBe(20_000);
    expect(liqStepAfter(10_000, -1)).toBe(5_000);
    expect(liqStepAfter(12_345, -1)).toBe(10_000);
  });
});

describe('Liquidationen: Marker und Naht', () => {
  const mk = (T: number, n: number, pos: 1 | 2 = 1): LiqMark => ({
    T,
    pos,
    px: 900_000,
    avgPx: 90_000,
    qty: 1,
    filled: 1,
    notional: n,
    live: false,
  });
  it('Auswahl nach Schwelle, Größe wächst mit Notional (gekappt)', () => {
    const ms = [mk(1, 500), mk(2, 10_000), mk(3, 2_000_000)];
    expect(selectMarks(ms, 10_000).map((m) => m.T)).toEqual([2, 3]);
    expect(liqRadius(10_000, 10_000)).toBe(4);
    expect(liqRadius(40_000, 10_000)).toBe(8);
    expect(liqRadius(1e9, 10_000)).toBe(16);
  });
  it('Live nur ab dem Rand der Antwort, Duplikate einmal', () => {
    const live: LiveLiq[] = [
      { T: 100, pos: 1, px: 1, ap: '10', q: 1000, z: 1000, X: 'FILLED' },
      { T: 200, pos: 2, px: 1, ap: '10', q: 1000, z: 1000, X: 'FILLED' },
      { T: 200, pos: 2, px: 1, ap: '10', q: 1000, z: 1000, X: 'FILLED' },
    ];
    const t = liveTailMarks(live, 150, 3);
    expect(t).toHaveLength(1);
    expect(t[0]!.notional).toBe(10);
    expect(liqKey(t[0]!)).toBe('200|2|1|1000|1000');
    expect(
      edgeOf(
        [
          { from: 0, to: 50, status: 'ok', reason: null },
          { from: 50, to: 90, status: 'none', reason: 'pending' },
        ],
        90,
      ),
    ).toBe(50);
    expect(edgeOf([{ from: 0, to: 90, status: 'ok', reason: null }], 90)).toBe(90);
  });
  it('verspäteter Commit: Rand am Wasserstand – die noch nicht geschriebene Liquidation kommt live, einmal', () => {
    // API: Wasserstand 125 s hinter jetzt → pending ab dem abgerundeten Wasserstand
    const now = 1_800_000_000_000;
    const wm = now - 125_000;
    const edge = wm - (wm % 10_000);
    const cov = [
      { from: now - 3_600_000, to: edge, status: 'ok' as const, reason: null },
      { from: edge, to: now + 60_000, status: 'none' as const, reason: 'pending' as const },
    ];
    expect(edgeOf(cov, now + 60_000)).toBe(edge);
    const late: LiveLiq = {
      T: now - 60_000,
      pos: 1,
      px: 1,
      ap: '600',
      q: 100,
      z: 100,
      X: 'FILLED',
    };
    const tail = liveTailMarks([late, late], edgeOf(cov, now + 60_000), 2);
    expect(tail).toHaveLength(1);
    expect(tail[0]!.T).toBe(now - 60_000);
  });
  it('Summen je Bar: Antwort + Live (Long, Short)', () => {
    const m = barSums(
      [{ bar: [0, 60], longN: [5, 0], shortN: [1, 2] }],
      [mk(61_000, 7, 1), mk(125_000, 3, 2)],
      60,
    );
    expect(m.get(0)).toEqual([5, 1]);
    expect(m.get(60)).toEqual([7, 2]);
    expect(m.get(120)).toEqual([0, 3]);
  });
});

// ---------------------------------------------------------------- Ebene mit gefälschter API

const SYM: SymbolInfo = {
  name: 'BTCUSDT',
  priceDecimals: 1,
  qtyDecimals: 3,
  tickRefUnits: 1,
  tickUnits: 1,
  dataFrom: T0 - 30 * 24 * H,
  dataTo: T0 + 2 * H,
  tileConfigVersion: 1,
  tiles: {},
  liquidations: { available: true, recordingSince: T0 },
};

function liqResponse(from: number, to: number, min: number, edge: number | null): LiqData {
  const cov =
    edge !== null && edge < to
      ? [
          {
            from,
            to: Math.max(from, T0),
            status: 'none' as const,
            reason: 'not_recorded' as const,
          },
          { from: T0, to: edge, status: 'ok' as const, reason: null },
          { from: edge, to, status: 'none' as const, reason: 'pending' as const },
        ].filter((c) => c.to > c.from)
      : [{ from, to, status: 'ok' as const, reason: null }];
  const evs = [
    { ts: T0 + 60_000, pos: 1, n: 50_000 },
    { ts: T0 + 120_000, pos: 2, n: 5_000 },
  ].filter((e) => e.ts >= from && e.ts < to && e.n >= min);
  return {
    meta: {
      kind: 'liquidations',
      sym: 'BTCUSDT',
      tf: '1m',
      tfSec: 60,
      priceDecimals: 1,
      qtyDecimals: 3,
      tickRefUnits: 1,
      from,
      to,
      minUsdt: min,
      maxRows: 20_000,
      total: evs.length,
      omitted: 0,
      k: null,
      recordingSince: T0,
      coverage: cov,
      dataVersion: 'x',
      final: false,
    },
    events: {
      ts: Float64Array.from(evs, (e) => e.ts),
      bar: Int32Array.from(evs, (e) => (e.ts - (e.ts % 60_000)) / 1000),
      pos: Int32Array.from(evs, (e) => e.pos),
      px: Int32Array.from(evs, () => 900_000),
      avgPx: Float64Array.from(evs, (e) => e.n),
      qty: Float64Array.from(evs, () => 1000),
      filled: Float64Array.from(evs, () => 1000),
      notional: Float64Array.from(evs, (e) => e.n),
    },
    bars: (() => {
      const bs = [
        { t: T0 / 1000 + 60, l: 50_000, s: 0, p: 1 },
        { t: T0 / 1000 + 120, l: 0, s: 5_000, p: 2 },
      ].filter((b) => b.t * 1000 >= from && b.t * 1000 < Math.min(to, edge ?? to));
      return {
        bar: Int32Array.from(bs, (b) => b.t),
        longN: Float64Array.from(bs, (b) => b.l),
        shortN: Float64Array.from(bs, (b) => b.s),
        longC: Int32Array.from(bs, (b) => (b.l ? 1 : 0)),
        shortC: Int32Array.from(bs, (b) => (b.s ? 1 : 0)),
        maxN: Float64Array.from(bs, (b) => b.l + b.s),
        maxPos: Int32Array.from(bs, (b) => b.p),
      };
    })(),
  };
}

describe('LiqLayer mit gefälschter API', () => {
  it('lädt sichtbare Abschnitte, Marker ≥ Schwelle, Summen, „nicht aufgezeichnet", Live-Ergänzung', async () => {
    const urls: string[] = [];
    const edge = T0 + 10 * 60_000;
    const fetchFn = async (u: string) => {
      urls.push(u);
      const p = new URL(u, 'http://x').searchParams;
      const d = liqResponse(Number(p.get('from')), Number(p.get('to')), Number(p.get('min')), edge);
      const b = encodeLiq(d);
      return new Response(b.slice().buffer, { status: 200 });
    };
    const live: LiveLiq[] = [
      { T: edge - 1000, pos: 1, px: 1, ap: '90000', q: 1000, z: 1000, X: 'FILLED' }, // vor dem Rand: in der DB
      { T: edge + 5000, pos: 2, px: 1, ap: '90000', q: 1000, z: 1000, X: 'FILLED' }, // 90 000 USDT Short
    ];
    const items: BarItem[] = [];
    const host: LiqHost = {
      chart: null as never,
      apiBase: '',
      sym: () => SYM,
      tf: () => '1m',
      tfSec: () => 60,
      items: () => items,
      visibleTimeRange: () => [T0 / 1000 - 3600, T0 / 1000 + 1800],
      priceToY: () => 100,
      busy: () => false,
      gestureActive: () => false,
      liveLiqs: () => live,
      liveState: () => 'ok',
    };
    const layer = new LiqLayer(host, fetchFn as never);
    layer.enabled = true;
    layer.sumsWanted = true;
    layer.minUsdt = 10_000;
    layer.frame();
    await new Promise((r) => setTimeout(r, 20));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls[0]).toMatch(/\/api\/v1\/liquidations\?sym=BTCUSDT&tf=1m&from=\d+&to=\d+&min=10000/);
    const ro = layer.readout();
    expect(ro.error).toBe('');
    // 50 000 aus der DB + 90 000 live (ab Rand); 5 000 unter der Schwelle
    expect(ro.markers).toBe(2);
    expect(ro.live).toBe(1);
    expect(ro.coverageNote).toMatch(/^nicht aufgezeichnet vor /);
    expect(layer.barSum(T0 / 1000 + 60)).toEqual([50_000, 0]);
    const liveBar = Math.floor((edge + 5000) / 60_000) * 60;
    expect(layer.barSum(liveBar)).toEqual([0, 90_000]);
    // vor der Aufzeichnung: unbekannt (null), nicht 0
    expect(layer.barSum(T0 / 1000 - 600)).toBeNull();
    // aufgezeichnet, keine Liquidation: 0
    expect(layer.barSum(T0 / 1000 + 300)).toEqual([0, 0]);
    expect(layer.barNote(T0 / 1000 - 600)).toBe('Liquidationen: nicht aufgezeichnet');
    // neue Live-Epoche (Neuverbinden bzw. Wiederkehr des Book-Recorders): nicht finale Abschnitte
    // laufen nach LIQ_SEAM_RELOAD_MS ab (Liquidationen der Ausfallzeit kommen aus der DB)
    const cache = (layer as unknown as { cache: Map<string, { loadedAt: number; final: boolean }> })
      .cache;
    layer.liveChanged(2, 0, edge + 30_000);
    const t = performance.now();
    for (const e of cache.values())
      if (!e.final)
        expect(e.loadedAt).toBeLessThanOrEqual(t - LIQ_NONFINAL_TTL_MS + LIQ_SEAM_RELOAD_MS + 5);
    layer.destroy();
  });

  it('Symbol ohne Aufzeichnung: keine Anfrage', () => {
    let n = 0;
    const host = {
      sym: () => ({ ...SYM, liquidations: { available: false, recordingSince: null } }),
      tf: () => '1m',
      tfSec: () => 60,
      visibleTimeRange: () => [T0 / 1000, T0 / 1000 + 60] as [number, number],
      gestureActive: () => false,
      busy: () => false,
      liveLiqs: () => null,
      liveState: () => 'off' as const,
    } as unknown as LiqHost;
    const layer = new LiqLayer(host, (async () => {
      n++;
      return new Response(null);
    }) as never);
    layer.enabled = true;
    layer.frame();
    expect(n).toBe(0);
    expect(layer.readout().available).toBe(false);
    layer.destroy();
  });
});

// ---------------------------------------------------------------- Tiefe

describe('Tiefe: Modell', () => {
  it('URL dp/dpw/dps: Standard, Grenzen, nur geschrieben wenn an', () => {
    expect(parseDepthParams(new URLSearchParams(''))).toEqual({
      on: false,
      w: DEPTH_W_DEFAULT,
      scale: 'sqrt',
    });
    expect(parseDepthParams(new URLSearchParams('dp=1&dpw=500&dps=x'))).toEqual({
      on: true,
      w: DEPTH_W_DEFAULT,
      scale: 'sqrt',
    });
    expect(depthParamsQuery({ on: true, w: DEPTH_W_DEFAULT, scale: 'sqrt' })).toBe('&dp=1');
    expect(depthParamsQuery({ on: true, w: 120, scale: 'lin' })).toBe('&dp=1&dpw=120&dps=lin');
    expect(depthParamsQuery({ on: false, w: 120, scale: 'lin' })).toBe('');
  });
  it('Skalierung relativ zum sichtbaren Maximum; sichtbare Zeilen; kumuliert ab best', () => {
    expect(barFrac(25, 100, 'lin')).toBe(0.25);
    expect(barFrac(25, 100, 'sqrt')).toBe(0.5);
    expect(barFrac(0, 100, 'sqrt')).toBe(0);
    const d: DepthState = {
      T: 1,
      synced: true,
      grid: 10,
      bb: 1009,
      ba: 1010,
      loRow: 97,
      hiRow: 104,
      bids: new Map([
        [97, 1],
        [98, 2],
        [99, 3],
        [100, 4],
      ]),
      asks: new Map([
        [101, 5],
        [102, 6],
        [104, 7],
      ]),
    };
    const v = depthView(d, 10);
    const vis = visibleRows(v, 985, 1025);
    expect(vis.rows.map((r) => r.px)).toEqual([980, 990, 1000, 1010, 1020]);
    expect(vis.max).toBe(6);
    expect(cumulative(v, 980)).toEqual({ bid: 2 + 3 + 4, ask: 0 });
    expect(cumulative(v, 1020)).toEqual({ bid: 0, ask: 11 });
  });
});

describe('Tiefenleiste: Zustände und Hover', () => {
  const st: DepthState = {
    T: 1,
    synced: true,
    grid: 10,
    bb: 900_000,
    ba: 900_010,
    loRow: 89_990,
    hiRow: 90_010,
    bids: new Map([[89_999, 5000]]),
    asks: new Map([[90_001, 7000]]),
  };
  function layer(state: 'ok' | 'down' | 'nosync') {
    const b = new BookLive('BTCUSDT');
    b.apply(
      {
        v: BOOK_WIRE_VERSION,
        t: 'bstat',
        sym: 'BTCUSDT',
        serverMs: 1,
        status: { recorder: true, depthWs: true, synced: true, liqWs: true },
      },
      0,
    );
    b.apply(depthSnapMsg('BTCUSDT', st, 0, 1), 0);
    const l = new DepthLayer({
      sym: () => SYM,
      priceToY: (p) => (91_000 - p) * 10,
      coordinateToPrice: (y) => 91_000 - y / 10,
      rowUnits: () => 10,
      bookLive: () => b,
      uiState: () => state,
      atLiveEdge: () => true,
    });
    l.enabled = true;
    // Spalte wie nach einem Zeichnen (900 px Pane, 90 px Leiste)
    (l as unknown as { colX: number; paneW: number }).colX = 810;
    (l as unknown as { colX: number; paneW: number }).paneW = 900;
    return l;
  }
  it('ok: Zeile, Menge, Notional, kumuliert; außerhalb unbekannt', () => {
    const l = layer('ok');
    const y = (91_000 - 89_999.5) * 10; // Gebotszeile 89 990–90 000
    const t = l.hoverText(850, y);
    expect(t).toMatch(/^Tiefe jetzt 89999\.0–90000\.0/);
    expect(t).toMatch(/Bid 5\.000 BTC \(≈ 449 998 USDT\)|Bid 5\.000 BTC \(≈ 449.998 USDT\)/);
    expect(t).toMatch(/L2/);
    expect(l.hoverText(850, (91_000 - 90_500) * 10)).toMatch(/unbekannt/);
    expect(l.hoverText(100, y)).toBe(''); // außerhalb der Leiste
    expect(l.readout().rows).toBe(2);
  });
  it('Book-Recorder weg / nicht synchron: Zustand statt Werte', () => {
    expect(layer('down').hoverText(850, 100)).toMatch(/Book-Recorder nicht erreichbar/);
    expect(layer('nosync').hoverText(850, 100)).toMatch(/nicht synchron/);
    expect(layer('down').readout().label).toBe('Book-Recorder nicht erreichbar');
  });
});

describe('Tiefenleiste: Zeichenkosten bei weit entferntem bekanntem Bereich', () => {
  it('Schraffur auf die Pane begrenzt (nicht proportional zur Entfernung)', () => {
    const b = new BookLive('BTCUSDT');
    b.apply(
      {
        v: BOOK_WIRE_VERSION,
        t: 'bstat',
        sym: 'BTCUSDT',
        serverMs: 1,
        status: { recorder: true, depthWs: true, synced: true, liqWs: true },
      },
      0,
    );
    const st: DepthState = {
      T: 1,
      synced: true,
      grid: 10,
      bb: 900_000,
      ba: 900_010,
      loRow: 89_990,
      hiRow: 90_010,
      bids: new Map([[89_999, 5000]]),
      asks: new Map([[90_001, 7000]]),
    };
    b.apply(depthSnapMsg('BTCUSDT', st, 0, 1), 0);
    // sichtbar 1 000–1 024 USDT, bekannte Tiefe bei 90 000: y der Tiefe ≈ −3,5 Mio. px
    const l = new DepthLayer({
      sym: () => SYM,
      priceToY: (p) => (1024 - p) * 25,
      coordinateToPrice: (y) => 1024 - y / 25,
      rowUnits: () => 10,
      bookLive: () => b,
      uiState: () => 'ok',
      atLiveEdge: () => true,
    });
    l.enabled = true;
    let lines = 0;
    const ctx = new Proxy(
      {},
      {
        get: (_t, k) =>
          k === 'lineTo' ? () => lines++ : k === 'measureText' ? () => ({ width: 10 }) : () => {},
        set: () => true,
      },
    ) as unknown as CanvasRenderingContext2D;
    (l as unknown as { draw: (s: unknown) => void }).draw({
      context: ctx,
      horizontalPixelRatio: 1,
      verticalPixelRatio: 1,
      mediaSize: { width: 900, height: 600 },
      bitmapSize: { width: 900, height: 600 },
    });
    expect(lines).toBeGreaterThan(0);
    expect(lines).toBeLessThan(200);
  });
});

describe('Kaskaden bündeln (nur Darstellung)', () => {
  const mk = (T: number, pos: 1 | 2, avgPx: number, n: number): LiqMark => ({
    T,
    pos,
    px: Math.round(avgPx * 100),
    avgPx,
    qty: 1,
    filled: 1,
    notional: n,
    live: false,
  });
  const T = Date.UTC(2026, 10, 30, 15, 0);
  const cascade = [
    mk(T + 1_000, 1, 59_000, 10_000),
    mk(T + 2_000, 1, 58_998, 40_000),
    mk(T + 61_000, 1, 58_990, 20_000), // nächste Minute
    mk(T + 3_000, 2, 58_999, 5_000), // Short daneben: nie gemischt
  ];
  it('Raster an Daten verankert: Zweierpotenzen aus Bar-Abstand und px je USDT', () => {
    expect(clusterCell(4, 2)).toEqual({ kT: 4, kP: 8 }); // 16 px: 4 Bars, 8 USDT
    expect(clusterCell(40, 32)).toEqual({ kT: 1, kP: 0.5 });
    expect(pow2Ceil(3)).toBe(4);
    expect(pow2Ceil(0.3)).toBe(0.5);
  });
  it('Long und Short getrennt; Summe, Spannen, Position (größtes Ereignis, VWAP)', () => {
    const g = clusterMarks(cascade, 60, { kT: 4, kP: 16 });
    expect(g).toHaveLength(2);
    const L = g.find((x) => x.pos === 1)!;
    expect(L.members).toHaveLength(3);
    expect(L.sum).toBe(70_000);
    expect(L.T).toBe(T + 2_000);
    expect(L.max.notional).toBe(40_000);
    expect(L.px).toBeCloseTo((59_000 * 10_000 + 58_998 * 40_000 + 58_990 * 20_000) / 70_000, 6);
    expect([L.pxMin, L.pxMax, L.t0, L.t1]).toEqual([58_990, 59_000, T + 1_000, T + 61_000]);
    expect(g.find((x) => x.pos === 2)!.members).toHaveLength(1);
  });
  it('Hineinzoomen löst Bündel auf (kleinere Zellen)', () => {
    const coarse = clusterMarks(cascade, 60, clusterCell(2, 1));
    const fine = clusterMarks(cascade, 60, clusterCell(80, 40));
    expect(coarse.filter((g) => g.pos === 1)).toHaveLength(1);
    expect(fine.filter((g) => g.pos === 1)).toHaveLength(3);
    // Summen bleiben: Σ der Bündel = Σ der Einzelnen
    const sum = (gs: { sum: number }[]) => gs.reduce((a, g) => a + g.sum, 0);
    expect(sum(coarse)).toBe(sum(fine));
    expect(sum(coarse)).toBe(cascade.reduce((a, m) => a + m.notional, 0));
  });
  it('stabil: ein neues Ereignis ändert nur die eigene Zelle, Reihenfolge der Eingabe egal', () => {
    const cell = { kT: 1, kP: 4 };
    const a = clusterMarks(cascade, 60, cell);
    const b = clusterMarks([...cascade].reverse(), 60, cell);
    expect(b).toEqual(a);
    const plus = clusterMarks([...cascade, mk(T + 300_000, 1, 58_500, 99_000)], 60, cell);
    const key = (g: { pos: number; T: number; sum: number }) => `${g.pos}|${g.T}|${g.sum}`;
    expect(plus.map(key).filter((k) => !a.map(key).includes(k))).toEqual([
      `1|${T + 300_000}|99000`,
    ]);
  });
  it('Kosten: 1 000 Ereignisse einer Kaskade in unter 5 ms gebündelt', () => {
    const many: LiqMark[] = [];
    for (let i = 0; i < 1000; i++)
      many.push(mk(T + i * 120, i % 3 === 0 ? 2 : 1, 59_000 - i * 0.7, 1_000 + (i % 50) * 100));
    const t0 = performance.now();
    const g = clusterMarks(many, 60, clusterCell(8, 3));
    const ms = performance.now() - t0;
    expect(g.reduce((a, x) => a + x.members.length, 0)).toBe(1000);
    expect(g.length).toBeLessThan(200);
    expect(ms).toBeLessThan(5);
  });
  it('Hysterese: Stufe wechselt erst ≥ 15 % jenseits der Grenze (Autoskalierung springt nicht)', () => {
    expect(stepHyst(null, 3)).toBe(4);
    expect(stepHyst(4, 4.5)).toBe(4); // 12,5 % über 4: bleibt
    expect(stepHyst(4, 4.7)).toBe(8); // 17,5 % über: wechselt
    expect(stepHyst(4, 1.8)).toBe(4); // knapp unter 2: bleibt
    expect(stepHyst(4, 1.7)).toBe(2); // < 2 / 1,15: wechselt
    expect(stepHyst(1, 0.2, 1)).toBe(1); // Zeit: mindestens eine Bar
    // kleine Änderung der px je USDT (Autoskalierung beim Scrollen): Zelle bleibt
    const a = clusterCellHyst(null, 10, 2);
    expect(clusterCellHyst(a, 10, 1.9)).toEqual(a);
    expect(clusterCellHyst(a, 10, 2.1)).toEqual(a);
    expect(clusterCell(10, 2.1)).not.toEqual(clusterCell(10, 1.9)); // ohne Hysterese: Sprung
  });
  it('Kosten bei 5 000 sichtbaren Markern (Kappung vor dem Bündeln würde Summen verfälschen)', () => {
    const many: LiqMark[] = [];
    for (let i = 0; i < 5000; i++)
      many.push(
        mk(T + i * 700, i % 4 === 0 ? 2 : 1, 59_000 - (i % 400) * 1.3, 500 + (i % 97) * 300),
      );
    const t0 = performance.now();
    const g = clusterMarks(many, 60, clusterCell(6, 2));
    const ms = performance.now() - t0;
    expect(g.reduce((a, x) => a + x.members.length, 0)).toBe(5000);
    expect(ms).toBeLessThan(25);
  });
});

describe('Kaskaden: Hover', () => {
  const mk = (T: number, n: number, avgPx: number): LiqMark => ({
    T,
    pos: 1,
    px: Math.round(avgPx * 100),
    avgPx,
    qty: 1,
    filled: 1,
    notional: n,
    live: false,
  });
  function hoverOf(g: ReturnType<typeof groupOf>, minUsdt: number): string {
    const layer = new LiqLayer({
      sym: () => SYM,
      tf: () => '1m',
      tfSec: () => 60,
    } as unknown as LiqHost);
    layer.minUsdt = minUsdt;
    const grid = new HitGrid(32);
    grid.add(0, 100, 100, 10);
    (layer as unknown as { layout: unknown }).layout = {
      groups: [g],
      x: Float64Array.of(100),
      y: Float64Array.of(100),
      r: Float64Array.of(10),
      grid,
    };
    return layer.hoverText(100, 100);
  }
  it('Σ ≥ Schwelle; gleicher Tag: Datum einmal; über Tagesgrenze: Datum an Anfang und Ende', () => {
    const t = Date.UTC(2026, 10, 30, 12, 0, 5);
    const one = hoverOf(groupOf([mk(t, 20_000, 59_000), mk(t + 65_000, 30_000, 58_990)]), 10_000);
    expect(one).toMatch(
      /^Liquidations-Kaskade Long liquidiert \(Zwangsverkauf\) ×2: Σ ≥ 10K 50\s000 USDT/,
    );
    expect(one).toMatch(/Zeit 2026-11-30 \d\d:00:05–\d\d:01:10 /);
    expect(one).toMatch(/unvollständig laut Börse/);
    const two = hoverOf(
      groupOf([mk(t, 20_000, 59_000), mk(t + 86_400_000 * 2, 30_000, 58_990)]),
      10_000,
    );
    expect(two).toMatch(/Zeit 2026-11-30 \d\d:00:05 – 2026-12-02 \d\d:00:05 /);
  });
});

describe('Kaskaden: Kappung erst nach dem Filter auf den sichtbaren Bereich', () => {
  it('große Gruppen in den Zusatzzellen verdrängen keine sichtbaren', () => {
    const g = (T: number, sum: number) =>
      groupOf([{ T, pos: 1, px: 1, avgPx: 100, qty: 1, filled: 1, notional: sum, live: false }]);
    const vis = [g(1_000, 10), g(2_000, 20), g(3_000, 30)];
    const outside = [g(-5_000, 1e9), g(9_000, 1e9)];
    const d = drawnGroups([...outside, ...vis], 0, 5_000, 2);
    expect(d.map((x) => x.T).sort()).toEqual([2_000, 3_000]);
    expect(drawnGroups([...outside, ...vis], 0, 5_000, 10)).toHaveLength(3);
  });
});
