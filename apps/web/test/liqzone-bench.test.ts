// Messungen der Liq-Zonen-Ebene (KONZEPT §13.14, Nachreview N7: Mess-Skripte im Repo). Übersprungen,
// außer mit LZ_BENCH=1:
//
//   LZ_BENCH=1 npx vitest run --project unit apps/web/test/liqzone-bench.test.ts
//
// 1. Endstück im Hauptthread, 30 h auf 1m (Canvas als Attrappe, also ohne die Kosten von putImageData):
//    erstes Bild, Frame ohne Änderung, neues Hoch/Tief der laufenden Minute, neue Kerze (jede Minute).
// 2. Worker gegen den Fake-Server mit der Versionssemantik der API (liqzone-fake.ts): Neurechnungen und
//    Downloads in den Szenarien A (OI läuft), B (OI steht seit 30 h), C (W 30, ältere nicht finale Blöcke).
import { afterAll, describe, expect, it, vi } from 'vitest';
import { LiqZoneLayer } from '../src/lib/liqzone/layer.ts';
import { LQZ_DEFAULT } from '../src/lib/liqzone/model.ts';
import { DAY, makeCore, market, MIN, RealServer, T0, view } from './liqzone-fake.ts';

const ON =
  (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env
    .LZ_BENCH === '1';

class FakeCtx {
  createImageData(w: number, h: number) {
    return { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
  }
  putImageData() {}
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

const med = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)]!;
const p95 = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)]!;
const f2 = (x: number) => x.toFixed(2);

describe.skipIf(!ON)('Messung Liq-Zonen (LZ_BENCH=1)', { timeout: 600_000 }, () => {
  afterAll(() => vi.useRealTimers());

  it('Endstück 30 h auf 1m: erstes Bild, Frame, neues Hoch/Tief, neue Kerze', () => {
    const G0 = globalThis as unknown as { OffscreenCanvas?: unknown };
    G0.OffscreenCanvas = class {
      width: number;
      height: number;
      constructor(w: number, h: number) {
        this.width = w;
        this.height = h;
      }
      getContext() {
        return new FakeCtx();
      }
    };
    let x = 7;
    const r = () => (x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    const now0 = Math.floor(Date.UTC(2026, 11, 1, 12) / MIN) * MIN + 20_000;
    let now = now0;
    vi.useFakeTimers({ toFake: ['Date'], now });
    const nowMin = Math.floor(now / MIN) * MIN;
    const pt = nowMin - 30 * 3_600_000;
    const from = nowMin - 60 * 3_600_000;
    const G = 1000;
    const P = 6_000_000;
    const items: unknown[] = [];
    for (let t = from; t <= nowMin + 60 * MIN; t += MIN)
      items.push({ time: t / 1000, t: t / 1000, open: 1, high: 1, low: 1, close: 1 });
    const live: { ts: number; low: number; high: number; buyQ: number; sellQ: number }[] = [];
    let p = P;
    for (let t = nowMin - 240 * MIN; t <= nowMin; t += MIN) {
      p += Math.round((r() - 0.5) * 3000);
      live.push({ ts: t, low: p - 2000, high: p + 2000, buyQ: 5, sellQ: 5 });
    }
    let liveRev = 0;
    const nCols = (pt - from) / MIN + 1;
    const rowLo = Math.floor((P * 0.85) / G);
    const rowHi = Math.floor((P * 1.15) / G);
    const off = new Int32Array(2 * nCols + 1);
    const rows: number[] = [];
    for (let c = 0; c < nCols; c++)
      for (let s = 0; s < 2; s++) {
        for (let rr = rowLo; rr <= rowHi; rr += 7)
          if (s === 0 ? rr < P / G : rr > P / G) rows.push(rr);
        off[2 * c + 1 + s] = rows.length;
      }
    const q = new Float32Array(rows.length * 8).map(() => r() * 100);
    const tailRows: number[] = [];
    const tailSide: number[] = [];
    for (let rr = rowLo; rr <= rowHi; rr++) {
      tailRows.push(rr);
      tailSide.push(rr < P / G ? 0 : 1);
    }
    const tailQ = new Float32Array(tailRows.length * 8).map(() => r() * 100);
    const tT: number[] = [];
    const tLo: number[] = [];
    const tHi: number[] = [];
    let pp = P;
    for (let t = pt; t < nowMin - 240 * MIN; t += MIN) {
      pp += Math.round((r() - 0.5) * 3000);
      tT.push(t);
      tLo.push(pp - 2000);
      tHi.push(pp + 2000);
    }
    const ds = from - 100 * DAY;
    const meta = { sym: 'BTCUSDT', tickRefUnits: 10, gridUnits: G, dataStart: ds, blockDays: 7 };
    const data = {
      type: 'view',
      id: 1,
      seq: 1,
      key: 'BTCUSDT|30|0',
      req: { meta, lb: 30, hl: 0, from, to: nowMin + 60 * MIN, step: MIN, D: G, rowLo, rowHi },
      t0: from,
      nCols,
      off,
      rows: Int32Array.from(rows),
      q,
      processedTo: pt,
      oi: 1,
      open: new Float64Array(16),
      tailRows: Int32Array.from(tailRows),
      tailSide: Uint8Array.from(tailSide),
      tailQ,
      tailT: Float64Array.from(tT),
      tailLo: Int32Array.from(tLo),
      tailHi: Int32Array.from(tHi),
      evT: new Float64Array(0),
      evSide: new Uint8Array(0),
      evRow: new Int32Array(0),
      evQ: new Float32Array(0),
      coverage: [],
      pendingFrom: null,
      stats: {},
      error: '',
    };
    const H = 800;
    const pTop = (P * 1.06) / 100;
    const pBot = (P * 0.94) / 100;
    const host = {
      chart: { timeScale: () => ({ logicalToCoordinate: (l: number) => l }) },
      apiBase: 'http://x',
      hub: {
        view: () => {},
        register: () => 1,
        release: () => {},
        unregister: () => {},
        origin: () => new Promise(() => {}),
        error: '',
      },
      sym: () => ({
        name: 'BTCUSDT',
        priceDecimals: 2,
        qtyDecimals: 3,
        tickRefUnits: 10,
        tickUnits: 10,
        dataFrom: ds,
        dataTo: nowMin,
        tileConfigVersion: 1,
        tiles: {},
        liqZones: { available: true, oiSince: ds, gridUnits: G },
      }),
      tfSec: () => 60,
      items: () => items,
      visibleTimeRange: () => [(nowMin - 32 * 3_600_000) / 1000, nowMin / 1000] as [number, number],
      priceToY: (price: number) => ((pTop - price) / (pTop - pBot)) * H,
      coordinateToPrice: (y: number) => pTop - (y / H) * (pTop - pBot),
      rowUnits: () => G,
      gestureActive: () => true,
      liveMinutes: () => live.map((b) => ({ ...b })).sort((a, b) => a.ts - b.ts),
      liveRev: () => liveRev,
      depthWidth: () => 0,
      footprintNumbers: () => false,
      blockDays: () => 7,
      refreshHover: () => {},
    };
    const layer = new LiqZoneLayer(host as never);
    layer.set({ ...LQZ_DEFAULT, on: true });
    const L = layer as unknown as Record<string, unknown> & {
      drawHeat(s: unknown): void;
      drawLabels(s: unknown): void;
    };
    L.sentAt = performance.now() + 1e9; // keine Anfragen
    L.data = data;
    const scope = {
      context: new FakeCtx(),
      mediaSize: { width: 1920, height: H },
      bitmapSize: { width: 1920, height: H },
      horizontalPixelRatio: 1,
      verticalPixelRatio: 1,
    };
    const frame = () => {
      const t0 = performance.now();
      L.drawHeat(scope);
      L.drawLabels(scope);
      return performance.now() - t0;
    };
    const first = frame();
    const steady: number[] = [];
    for (let i = 0; i < 50; i++) steady.push(frame());
    const ticks: number[] = [];
    for (let i = 0; i < 30; i++) {
      const b = live[live.length - 1]!;
      b.low -= 1500; // neues Tief/Hoch der laufenden Minute
      b.high += 1500;
      liveRev++;
      ticks.push(frame());
    }
    const full0 = layer.counters.tailFull;
    const candles: number[] = [];
    for (let i = 0; i < 30; i++) {
      // eine Minute später: neue Kerze, neue Live-Minute
      now += MIN;
      vi.setSystemTime(now);
      const b = live[live.length - 1]!;
      live.push({ ts: b.ts + MIN, low: b.low + 500, high: b.high + 500, buyQ: 5, sellQ: 5 });
      liveRev++;
      candles.push(frame());
    }
    const full = layer.counters.tailFull - full0;
    console.log(
      `Endstück 30 h auf 1m (${tT.length + live.length} Minuten, ${tailRows.length} Zeilen): ` +
        `erstes Bild ${first.toFixed(1)} ms; Frame ohne Änderung ${f2(med(steady))} / P95 ${f2(p95(steady))} ms; ` +
        `neues Hoch/Tief ${f2(med(ticks))} / P95 ${f2(p95(ticks))} ms; ` +
        `neue Kerze ${f2(med(candles))} / P95 ${f2(p95(candles))} ms (Vollaufbauten: ${full} von 30)`,
    );
    vi.useRealTimers();
    expect(first).toBeGreaterThan(0);
  });

  it('Worker: Neurechnungen und Downloads in den Szenarien A, B, C', async () => {
    const NOW = T0 + 30 * DAY + 7 * 3_600_000 + 2 * MIN;
    const scen = [
      { name: 'A: OI läuft, W 7, Sicht am Live-Rand (30 min)', oiEnd: Infinity, lb: 7, mins: 30 },
      {
        name: 'B: OI steht seit 30 h, W 7 (30 min)',
        oiEnd: NOW - 30 * 3_600_000,
        lb: 7,
        mins: 30,
      },
      { name: 'C: W 30, ältere nicht finale Blöcke (40 min)', oiEnd: Infinity, lb: 30, mins: 40 },
    ];
    for (const sc of scen) {
      const srv = new RealServer(market(40, 11, sc.oiEnd), NOW);
      const { core, views, run } = makeCore(srv);
      core.handle(view({ lb: sc.lb, step: 300_000, from: NOW - 4 * DAY, to: NOW + DAY }));
      await core.idle();
      const v0 = views().length;
      const ok0 = srv.ok;
      const nm0 = srv.notMod;
      const b0 = srv.bytes;
      const r0 = core.session.refreshes;
      await run(NOW + sc.mins * MIN);
      const rs = views().slice(v0);
      const days = rs.reduce((a, r) => a + r.stats.days, 0);
      const ms = rs.reduce((a, r) => a + r.stats.computeMs, 0);
      console.log(
        `${sc.name}: Neurechnungen ${rs.length} (${days.toFixed(2)} Tage, ${ms.toFixed(0)} ms, ` +
          `fortgesetzt ${rs.filter((r) => r.stats.continued).length}), Prüfrunden ${core.session.refreshes - r0}, ` +
          `Downloads 200 ${srv.ok - ok0} (${((srv.bytes - b0) / 2 ** 20).toFixed(1)} MB) / 304 ${srv.notMod - nm0}`,
      );
    }
  });
});
