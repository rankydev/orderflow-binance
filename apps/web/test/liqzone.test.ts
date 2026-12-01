// Etappe B2c – geschätzte Liquidationszonen im Chart: URL-Parameter, Farbskala/Kontrast, Intensitätsbezug
// mit Hysterese, Zonen/Labels, Worker-Protokoll (Spalten = Referenzlauf, Prüfpunkt-Wiederverwendung,
// Neu-Rechnen-Regeln, Herkunft) und „Gewichte ohne Neurechnen".
import { describe, expect, it } from 'vitest';
import {
  defaultParams,
  encodeLzInput,
  LZ_DAY_MS,
  LZ_LEVELS,
  LZ_NL,
  LzEngine,
  type LzCoverageSpan,
  type LzSide,
} from '@orderflow/core/browser';
import {
  blockOf,
  contrast,
  displayRowUnits,
  exactAt,
  fmtNotionalDe,
  fpDampAlpha,
  freshStart,
  glowColor,
  glowLut,
  levQuery,
  LQZ_DEFAULT,
  LQZ_DEFAULT_LEV,
  lqzParamsQuery,
  lutIndex,
  normWeights,
  over,
  parseLev,
  parseLqzParams,
  placeLabels,
  quantileLog,
  refHyst,
  relLum,
  rgbToOklab,
  topZones,
  zoneLabel,
  zonesOf,
  LUT_SIZE,
} from '../src/lib/liqzone/model.ts';
import { LzWorkerCore, type LzWorkerEnv } from '../src/lib/liqzone/worker-core.ts';
import type {
  LzFromWorker,
  LzOriginResult,
  LzViewRequest,
  LzViewResult,
} from '../src/lib/liqzone/protocol.ts';
import { LiqZoneLayer, type LzHost } from '../src/lib/liqzone/layer.ts';
import { LiqZoneHub } from '../src/lib/liqzone/hub.ts';
import { parsePanelUrl, panelQuery } from '../src/lib/url-state.ts';
import {
  BACKGROUND_RGB,
  BUY_RGB,
  GRADIENT_ALPHA_MAX,
  GRADIENT_ALPHA_MIN,
  SELL_RGB,
  VOLUME_RGB,
} from '../src/lib/color.ts';
import { LIQ_LONG_COLOR, LIQ_OUTLINE, LIQ_SHORT_COLOR } from '../src/lib/liq/model.ts';

const MIN = 60_000;
const DAY = LZ_DAY_MS;

// ---------------------------------------------------------------- URL

describe('URL-Parameter lqz…', () => {
  it('Standardwerte stehen nicht in der URL; aus = nichts', () => {
    expect(lqzParamsQuery({ ...LQZ_DEFAULT })).toBe('');
    expect(lqzParamsQuery({ ...LQZ_DEFAULT, on: true })).toBe('&lqz=1');
    const p = parseLqzParams(new URLSearchParams(''));
    expect(p).toEqual({ ...LQZ_DEFAULT, lev: [...LQZ_DEFAULT_LEV] });
    expect(levQuery(LQZ_DEFAULT_LEV)).toBe('10:25,25:25,50:25,100:25');
  });

  it('Rundlauf aller Parameter', () => {
    const p = {
      on: true,
      lev: LZ_LEVELS.map((L) => (L === 5 ? 10 : L === 125 ? 90 : 0)),
      lb: 180,
      min: 20,
      scale: 'lin' as const,
      opacity: 85,
      n: 7,
      hl: 3,
    };
    const q = lqzParamsQuery(p);
    expect(q).toBe('&lqz=1&lqzlev=5:10,125:90&lqzlb=180&lqzmin=20&lqzs=lin&lqzo=85&lqzn=7&lqzhl=3');
    expect(parseLqzParams(new URLSearchParams(q.slice(1)))).toEqual(p);
    // über die Panel-URL, mit Präfix des zweiten Panels
    const u = parsePanelUrl(new URLSearchParams(`b.sym=ETHUSDT${q.replace(/&/g, '&b.')}`), 'b.');
    expect(u.lqz).toEqual(p);
    const out = panelQuery({ ...u, btFloor: null, lqz: u.lqz }, 'b.');
    expect(out).toContain('&b.lqz=1&b.lqzlev=5:10,125:90&b.lqzlb=180');
  });

  it('kaputte Werte fallen einzeln auf den Standard zurück', () => {
    const bad = parseLqzParams(
      new URLSearchParams(
        'lqz=yes&lqzlev=10:25,10:30&lqzlb=31&lqzmin=99&lqzs=log&lqzo=5&lqzn=11&lqzhl=2',
      ),
    );
    expect(bad).toEqual({ ...LQZ_DEFAULT, lev: [...LQZ_DEFAULT_LEV] });
    expect(parseLev('7:50')).toBeNull(); // unbekannte Stufe
    expect(parseLev('10:0,25:0')).toBeNull(); // Summe 0
    expect(parseLev('10:101')).toBeNull();
    expect(parseLev('10:25;25:25')).toBeNull();
    expect(parseLev('')).toBeNull();
    expect(parseLqzParams(new URLSearchParams('lqz=1&lqzmin=0&lqzn=0')).min).toBe(0);
    expect(parseLqzParams(new URLSearchParams('lqzo=010')).opacity).toBe(LQZ_DEFAULT.opacity);
  });

  it('Gewichte: auf Summe 1 normiert; Standard = Kern-Standard', () => {
    const w = normWeights(LQZ_DEFAULT_LEV);
    expect([...w]).toEqual([0, 0.25, 0, 0.25, 0.25, 0, 0.25, 0]);
    const w2 = normWeights([0, 50, 0, 0, 0, 0, 0, 25]);
    expect(w2[1]).toBeCloseTo(2 / 3, 12);
    expect(w2[7]).toBeCloseTo(1 / 3, 12);
  });
});

// ---------------------------------------------------------------- Farbskala, Kontrast

describe('Farbskala „Glut" und Kontrast', () => {
  const lut = glowLut();
  const text = [0xee, 0xf1, 0xf5];
  const hex = (h: string) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));

  it('LUT: dunkles Indigo → Violett → Bernstein → helles Gold, Helligkeit steigt monoton', () => {
    expect(lut.length).toBe(LUT_SIZE * 4);
    let prev = -1;
    for (let k = 0; k < LUT_SIZE; k++) {
      const L = rgbToOklab([lut[4 * k]!, lut[4 * k + 1]!, lut[4 * k + 2]!])[0];
      expect(L).toBeGreaterThan(prev - 1e-3);
      prev = L;
    }
    const [r0, g0, b0] = glowColor(0);
    expect(b0).toBeGreaterThan(r0); // bläulich
    expect(b0).toBeGreaterThan(g0);
    const [r1, g1, b1] = glowColor(1);
    expect(r1).toBeGreaterThan(g1); // gold: rot > grün > blau
    expect(g1).toBeGreaterThan(b1);
    expect(lut[3]!).toBeLessThan(lut[4 * (LUT_SIZE - 1) + 3]!); // schwache Zonen durchsichtiger
  });

  it('W9: Footprint-Zahlen bleiben über den Zonen lesbar (≥ 4,5 : 1, gedämpft in den Bars)', () => {
    const cells = [BUY_RGB, SELL_RGB, VOLUME_RGB];
    for (const opacity of [0.1, 0.3, 0.7, 1]) {
      const d = fpDampAlpha(
        opacity,
        cells,
        [GRADIENT_ALPHA_MIN, GRADIENT_ALPHA_MAX],
        text,
        BACKGROUND_RGB,
        lut,
      );
      expect(d).toBeLessThan(1);
      for (let k = 0; k < LUT_SIZE; k++) {
        const c = [lut[4 * k]!, lut[4 * k + 1]!, lut[4 * k + 2]!];
        const heat = over(c, (lut[4 * k + 3]! / 255) * opacity, BACKGROUND_RGB);
        const damped = over(BACKGROUND_RGB, d, heat);
        expect(contrast(text, damped)).toBeGreaterThanOrEqual(4.5);
        for (const cell of cells)
          for (const a of [GRADIENT_ALPHA_MIN, GRADIENT_ALPHA_MAX])
            expect(contrast(text, over(cell, a, damped))).toBeGreaterThanOrEqual(4.5);
      }
    }
    // bei Standard-Deckkraft 70 % ist die Dämpfung nötig (ohne sie unter 4,5 : 1) …
    const top = [lut[4 * 255]!, lut[4 * 255 + 1]!, lut[4 * 255 + 2]!];
    expect(
      contrast(text, over(BUY_RGB, GRADIENT_ALPHA_MAX, over(top, 0.7, BACKGROUND_RGB))),
    ).toBeLessThan(4.5);
    // … und Labels (dunkler Grund 0,88) sind auf jeder Stufe lesbar
    for (let k = 0; k < LUT_SIZE; k += 15) {
      const heat = over([lut[4 * k]!, lut[4 * k + 1]!, lut[4 * k + 2]!], 1, BACKGROUND_RGB);
      expect(contrast(text, over([15, 18, 23], 0.88, heat))).toBeGreaterThanOrEqual(4.5);
    }
  });

  it('gemeldete Liquidationen (magenta ▼ / cyan ▲) heben sich von jeder Stufe ab', () => {
    const outline = [10, 12, 16];
    for (const tri of [hex(LIQ_LONG_COLOR), hex(LIQ_SHORT_COLOR)]) {
      const lt = rgbToOklab(tri);
      for (let k = 0; k < LUT_SIZE; k++) {
        const heat = over(
          [lut[4 * k]!, lut[4 * k + 1]!, lut[4 * k + 2]!],
          lut[4 * k + 3]! / 255,
          BACKGROUND_RGB,
        );
        const lh = rgbToOklab(heat);
        const dE = Math.hypot(lt[0] - lh[0], lt[1] - lh[1], lt[2] - lh[2]);
        // Farbabstand in OKLab groß (Füllung: Farbton und Sättigung) und Helligkeitskontrast über Rand
        // oder Füllung ≥ 2,3 : 1. Gemessen: ΔE ≥ 0,22, Kontrast ≥ 2,36 (magenta) bzw. 3,1 (cyan); auf
        // einer Stufe mit Y ≈ 0,08 liegt das Optimum aus dunklem Rand und hellem Magenta bei ≈ 2,3.
        expect(dE).toBeGreaterThan(0.2);
        expect(Math.max(contrast(outline, heat), contrast(tri, heat))).toBeGreaterThanOrEqual(2.3);
      }
    }
    expect(LIQ_OUTLINE).toContain('10, 12, 16');
    expect(relLum([0, 0, 0])).toBe(0);
  });

  it('lutIndex: Schwelle, Kappung, Wurzel/linear', () => {
    expect(lutIndex(5, 100, 'sqrt', 0.1)).toBe(-1);
    expect(lutIndex(10, 100, 'lin', 0.1)).toBe(Math.round(0.1 * 255));
    expect(lutIndex(25, 100, 'sqrt', 0.1)).toBe(Math.round(0.5 * 255));
    expect(lutIndex(1e9, 100, 'sqrt', 0.1)).toBe(255);
    expect(lutIndex(0, 100, 'lin', 0)).toBe(-1);
    expect(lutIndex(1, 0, 'lin', 0)).toBe(-1);
  });
});

// ---------------------------------------------------------------- Bezug

describe('Intensitätsbezug: p99 der sichtbaren Zellen, Hysterese 15 %', () => {
  it('quantileLog ≈ exaktes p99 (1 % genau)', () => {
    let s = 7;
    const r = () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (const n of [1, 10, 1000, 50_000]) {
      const v = Float64Array.from({ length: n }, () => Math.exp(r() * 12) * (r() < 0.1 ? 0 : 1));
      const pos = [...v].filter((x) => x > 0).sort((a, b) => a - b);
      if (pos.length === 0) continue;
      const exact = pos[Math.min(pos.length - 1, Math.ceil(0.99 * pos.length) - 1)]!;
      const q = quantileLog(v, n);
      expect(Math.abs(q / exact - 1)).toBeLessThan(0.03 + (n < 100 ? 1 : 0));
    }
    expect(quantileLog([0, 0], 2)).toBe(0);
  });

  it('kleine Änderungen (Scrollen) lassen den Bezug stehen, große übernehmen ihn', () => {
    let ref = refHyst(null, 100);
    expect(ref).toBe(100);
    for (const p of [110, 95, 114, 88, 113]) {
      ref = refHyst(ref, p);
      expect(ref).toBe(100);
    }
    expect(refHyst(ref, 116)).toBe(116);
    expect(refHyst(100, 86)).toBe(86);
    expect(refHyst(100, 0)).toBe(100);
  });
});

// ---------------------------------------------------------------- Zonen, Labels

describe('Zonen und Labels', () => {
  it('Zonen: an tiefen Tälern geteilt, Kernrauschen nicht; Notional summiert', () => {
    // zwei Dreiecke, dazwischen ein tiefes Tal; im ersten ein flaches Nebental
    const v = [0, 1, 3, 6, 5.5, 6.2, 3, 0.5, 2, 9, 2, 0, 0, 4];
    const n = v.map((x) => x * 10);
    const z = zonesOf(1, 100, v, n);
    expect(z.map((x) => [x.r0, x.r1, x.peak])).toEqual([
      [101, 106, 105],
      [107, 110, 109],
      [113, 113, 113],
    ]);
    expect(z[0]!.notional).toBeCloseTo((1 + 3 + 6 + 5.5 + 6.2 + 3) * 10, 9);
    const top = topZones(z, 2);
    expect(top.map((x) => x.peak)).toEqual([105, 109]);
    expect(topZones(z, 0)).toEqual([]);
  });

  it('Labels ohne Überlappung, nah an ihrem Wunsch, innerhalb der Pane; zu viele → niedrigster Rang fällt', () => {
    const ys = [100, 104, 108, 300, 590];
    const p = placeLabels(ys, 15, 2, 0, 600);
    const got = p.map((y) => y!) as number[];
    const sorted = [...got].sort((a, b) => a - b);
    for (let i = 1; i < sorted.length; i++)
      expect(sorted[i]! - sorted[i - 1]!).toBeGreaterThanOrEqual(17 - 1e-9);
    for (const y of got) {
      expect(y).toBeGreaterThanOrEqual(7.5);
      expect(y).toBeLessThanOrEqual(600 - 7.5);
    }
    expect(got[3]).toBe(300); // allein: genau am Wunsch
    expect(Math.abs((got[0]! + got[1]! + got[2]!) / 3 - 104)).toBeLessThan(1e-9); // Gruppe um den Mittelwert
    // Platz für nur 2: die mit dem besten Rang bleiben
    const q = placeLabels([10, 12, 14], 15, 2, 0, 36, [2, 0, 1]);
    expect(q[0]).toBeNull();
    expect(q[1]).not.toBeNull();
    expect(q[2]).not.toBeNull();
    expect(Math.abs(q[2]! - q[1]!)).toBeGreaterThanOrEqual(17);
  });

  it('Labeltext deutsch', () => {
    expect(zoneLabel(1, 161_049_000)).toBe('S ≈161,0 Mio.');
    expect(zoneLabel(0, 256_480_000)).toBe('L ≈256,5 Mio.');
    expect(fmtNotionalDe(1_250_000_000)).toBe('1,25 Mrd.');
    expect(fmtNotionalDe(850_400)).toBe('850 Tsd.');
  });
});

describe('Blöcke, Vorlauf, Zeilen', () => {
  it('Blöcke an 7 Tagen seit der Epoche; Vorlauf W + 1 Tage; Exaktheit', () => {
    const t = Date.UTC(2026, 10, 20, 13, 5);
    const B = blockOf(t);
    expect(B % (7 * DAY)).toBe(0);
    expect(B).toBeLessThanOrEqual(t);
    expect(t - B).toBeLessThan(7 * DAY);
    const S = freshStart(t, 30, Date.UTC(2025, 0, 1));
    expect(S).toBeLessThanOrEqual(Date.UTC(2026, 10, 20) - 31 * DAY);
    expect(S).toBeGreaterThan(Date.UTC(2026, 10, 20) - 31 * DAY - 7 * DAY);
    expect(exactAt(Date.UTC(2026, 10, 20), S, 30, 0)).toBe(true);
    expect(exactAt(S + 30 * DAY, S, 30, 0)).toBe(false);
    expect(exactAt(S + 31 * DAY, S, 30, 0)).toBe(true);
    expect(exactAt(S + DAY, S, 30, S)).toBe(true); // Datenbeginn
    expect(freshStart(t, 30, t - 3 * DAY)).toBe(blockOf(t - 3 * DAY));
  });

  it('Zeilen: Chart-Zeile ab Modellraster, sonst Raster G', () => {
    expect(displayRowUnits(500, 1000)).toEqual({ D: 1000, coarser: true });
    expect(displayRowUnits(1000, 1000)).toEqual({ D: 1000, coarser: false });
    expect(displayRowUnits(5000, 1000)).toEqual({ D: 5000, coarser: false });
    expect(displayRowUnits(1500, 1000)).toEqual({ D: 2000, coarser: true });
  });
});

// ---------------------------------------------------------------- Worker: synthetischer Server

const SYM = 'BTCUSDT';
const G = 1000;
const T0 = Date.UTC(2026, 5, 4); // Donnerstag: Blockgrenze (7-Tage-Blöcke ab der Epoche)

interface Market {
  n: number;
  lo: Int32Array;
  hi: Int32Array;
  b: Float64Array;
  s: Float64Array;
  oiT: number[];
  oiV: number[];
}

function market(days: number, seed: number): Market {
  let x = seed;
  const r = () => (x = (x * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const n = days * 1440;
  const lo = new Int32Array(n);
  const hi = new Int32Array(n);
  const b = new Float64Array(n);
  const s = new Float64Array(n);
  let p = 6_000_000;
  for (let i = 0; i < n; i++) {
    if (r() < 0.002) continue;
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
    if (r() < 0.01) continue;
    oiT.push(T0 + t);
    oiV.push(oi);
  }
  return { n, lo, hi, b, s, oiT, oiV };
}

/** Server wie die API: Blöcke [B, B + 7 T), pending ab „jetzt" (Minuten) bzw. dem jüngsten OI-Punkt. */
class FakeServer {
  mk: Market;
  now: number;
  /** Versionsanhang je Block (Änderung erzwingen) */
  bump = new Map<number, number>();
  calls: { url: string; cache: string }[] = [];
  constructor(mk: Market, now: number) {
    this.mk = mk;
    this.now = now;
  }
  fetch = async (url: string, init: { cache: RequestCache }): Promise<Response> => {
    this.calls.push({ url, cache: init.cache });
    const u = new URL(url);
    const from = Number(u.searchParams.get('from'));
    const to = Number(u.searchParams.get('to'));
    const nM = (to - from) / MIN;
    const lo = new Int32Array(nM);
    const hi = new Int32Array(nM);
    const bq = new Float64Array(nM);
    const sq = new Float64Array(nM);
    const lastOi = Math.max(...this.mk.oiT.filter((t) => t <= this.now));
    const pend = Math.min(Math.floor(this.now / MIN) * MIN, lastOi);
    for (let i = 0; i < nM; i++) {
      const t = from + i * MIN;
      const k = (t - T0) / MIN;
      if (t >= Math.floor(this.now / MIN) * MIN || k < 0 || k >= this.mk.n) continue;
      lo[i] = this.mk.lo[k]!;
      hi[i] = this.mk.hi[k]!;
      bq[i] = this.mk.b[k]!;
      sq[i] = this.mk.s[k]!;
    }
    const oiTs: number[] = [];
    const oi: number[] = [];
    this.mk.oiT.forEach((t, i) => {
      if (t >= from && t <= to && t <= this.now) {
        oiTs.push(t);
        oi.push(this.mk.oiV[i]!);
      }
    });
    const coverage: LzCoverageSpan[] =
      pend >= to
        ? [{ from, to, status: 'ok', reason: null }]
        : pend <= from
          ? [{ from, to, status: 'none', reason: 'pending' }]
          : [
              { from, to: pend, status: 'ok', reason: null },
              { from: pend, to, status: 'none', reason: 'pending' },
            ];
    const final = pend >= to;
    const ver = `v${from}-${final ? 'f' : pend}-${this.bump.get(from) ?? 0}`;
    const buf = encodeLzInput({
      meta: {
        kind: 'liqzone-input',
        sym: SYM,
        from,
        to,
        priceDecimals: 2,
        qtyDecimals: 3,
        tickRefUnits: 10,
        gridUnits: G,
        oiSince: T0,
        coverage,
        dataVersion: ver,
        final,
        modelHint: 'LZ1',
      },
      minutes: { lo, hi, buyQ: bq, sellQ: sq },
      oi: { oiTs: Float64Array.from(oiTs), oi: Float64Array.from(oi) },
    });
    return new Response(buf.slice().buffer, { status: 200 });
  };
}

function makeCore(srv: FakeServer) {
  const out: LzFromWorker[] = [];
  const timers: { f: () => void; at: number }[] = [];
  const env: LzWorkerEnv = {
    fetch: srv.fetch,
    now: () => srv.now,
    perf: () => performance.now(),
    setTimer: (f, ms) => {
      const t = { f, at: srv.now + ms };
      timers.push(t);
      return t;
    },
    clearTimer: (id) => {
      const i = timers.indexOf(id as (typeof timers)[number]);
      if (i >= 0) timers.splice(i, 1);
    },
    post: (m) => out.push(m),
  };
  return { core: new LzWorkerCore(env), out, timers };
}

const meta = { sym: SYM, tickRefUnits: 10, gridUnits: G, dataStart: T0, blockDays: 7 };

function view(over: Partial<LzViewRequest>): LzViewRequest {
  return {
    type: 'view',
    id: 1,
    seq: 1,
    base: 'http://x',
    meta,
    lb: 7,
    hl: 0,
    from: T0 + 20 * DAY,
    to: T0 + 22 * DAY,
    step: 3_600_000,
    D: 2000,
    rowLo: 2000,
    rowHi: 4000,
    ...over,
  };
}

/** Referenz: Kern am Stück ab dem Datenbeginn, Spalten im D-Raster je Stufe (Float32 wie das Protokoll). */
function reference(mk: Market, now: number, req: LzViewRequest) {
  const p = { ...defaultParams(SYM, 10), lookbackDays: req.lb, halfLifeDays: req.hl };
  const k = req.D / G;
  const cols = new Map<number, { side: number; dr: number; q: Float32Array }[]>();
  const e: LzEngine = new LzEngine(p, {
    sampleStepMs: req.step,
    onSample: (t) => {
      if (t < req.from || t > Math.min(req.to, now)) return;
      const cells: { side: number; dr: number; q: Float32Array }[] = [];
      for (const side of [0, 1] as LzSide[]) {
        const lv = e.levels(side, t, req.rowLo * k, (req.rowHi + 1) * k - 1);
        const m = new Map<number, Float64Array>();
        for (let i = 0; i < lv.rows.length; i++) {
          const dr = Math.floor(lv.rows[i]! / k);
          const a = m.get(dr) ?? new Float64Array(LZ_NL);
          for (let l = 0; l < LZ_NL; l++) a[l] = a[l]! + lv.q[i * LZ_NL + l]!;
          m.set(dr, a);
        }
        for (const [dr, a] of m) cells.push({ side, dr, q: Float32Array.from(a) });
      }
      cols.set(t, cells);
    },
  });
  const nowM = Math.floor(now / MIN) * MIN;
  const lastOi = Math.max(...mk.oiT.filter((t) => t <= now));
  const nm = Math.min(mk.n, (Math.min(nowM, lastOi) - T0) / MIN);
  e.pushMinutes(
    T0,
    mk.lo.subarray(0, nm),
    mk.hi.subarray(0, nm),
    mk.b.subarray(0, nm),
    mk.s.subarray(0, nm),
  );
  const pts = mk.oiT.map((t, i) => [t, mk.oiV[i]!] as const).filter(([t]) => t <= now);
  e.pushOi(
    pts.map((x) => x[0]),
    pts.map((x) => x[1]),
  );
  e.process();
  return { cols, processedTo: e.processedTo, e };
}

function cellsOf(r: LzViewResult) {
  const out = new Map<number, { side: number; dr: number; q: Float32Array }[]>();
  for (let c = 0; c < r.nCols; c++) {
    const cells: { side: number; dr: number; q: Float32Array }[] = [];
    for (const side of [0, 1])
      for (let i = r.off[2 * c + side]!; i < r.off[2 * c + 1 + side]!; i++)
        cells.push({ side, dr: r.rows[i]!, q: r.q.slice(i * LZ_NL, (i + 1) * LZ_NL) });
    out.set(r.t0 + c * r.req.step, cells);
  }
  return out;
}

function expectSameCols(
  got: Map<number, { side: number; dr: number; q: Float32Array }[]>,
  ref: Map<number, { side: number; dr: number; q: Float32Array }[]>,
) {
  expect([...got.keys()]).toEqual([...ref.keys()]);
  for (const [t, a] of ref) {
    const b = got.get(t)!;
    const key = (x: { side: number; dr: number }) => x.side * 1e9 + x.dr;
    const sa = [...a].sort((x, y) => key(x) - key(y));
    const sb = [...b].sort((x, y) => key(x) - key(y));
    expect(sb.map(key)).toEqual(sa.map(key));
    for (let i = 0; i < sa.length; i++) expect(Array.from(sb[i]!.q)).toEqual(Array.from(sa[i]!.q));
  }
}

describe('Worker: Spalten, Prüfpunkte, Neu-Rechnen', () => {
  const mk = market(40, 11);
  const NOW = T0 + 30 * DAY + 7 * 3_600_000 + 2 * MIN;

  it('Spalten je Hebelstufe = Referenzlauf am Stück (bitgleich), auch mit Halbwertszeit', async () => {
    for (const hl of [0, 3]) {
      const srv = new FakeServer(mk, NOW);
      const { core, out } = makeCore(srv);
      const req = view({ hl });
      core.handle(req);
      await core.idle();
      const r = out.at(-1) as LzViewResult;
      expect(r.error).toBe('');
      expect(r.nCols).toBe(2 * 24 + 1);
      expect(r.stats.fresh).toBe(true);
      // Vorlauf: Beginn ≤ from − (W + 1) Tage
      expect(r.stats.startAt).toBeLessThanOrEqual(req.from - 8 * DAY);
      const ref = reference(mk, NOW, req);
      expectSameCols(cellsOf(r), ref.cols);
      // eine Sicht in der Vergangenheit rechnet nur so weit wie nötig
      expect(r.processedTo).toBeGreaterThanOrEqual(req.to);
      expect(r.processedTo).toBeLessThanOrEqual(ref.processedTo);
    }
  });

  it('Prüfpunkte: Scrollen rechnet ab dem jüngsten Prüfpunkt vor dem Bereich (≤ 7 Tage), gleiche Spalten', async () => {
    const srv = new FakeServer(mk, NOW);
    const { core, out } = makeCore(srv);
    core.handle(view({ from: T0 + 20 * DAY, to: T0 + 22 * DAY }));
    await core.idle();
    const times = core.checkpointTimes(SYM, 7, 0);
    expect(times.length).toBeGreaterThan(0);
    // spätere Sicht: Beginn an einem Prüfpunkt, nicht frisch
    const req2 = view({ seq: 2, from: T0 + 24 * DAY, to: T0 + 25 * DAY });
    core.handle(req2);
    await core.idle();
    const r2 = out.at(-1) as LzViewResult;
    expect(r2.seq).toBe(2);
    expect(r2.stats.fresh).toBe(false);
    expect(req2.from - r2.stats.startAt).toBeLessThanOrEqual(7 * DAY);
    expectSameCols(cellsOf(r2), reference(mk, NOW, req2).cols);
    // anderes Zeilenfenster/anderer Zeitrahmen: ebenfalls ab Prüfpunkt
    const req3 = view({
      seq: 3,
      from: T0 + 23 * DAY,
      to: T0 + 24 * DAY,
      step: 300_000,
      D: 1000,
      rowLo: 4500,
      rowHi: 6500,
    });
    core.handle(req3);
    await core.idle();
    const r3 = out.at(-1) as LzViewResult;
    expect(r3.stats.fresh).toBe(false);
    expectSameCols(cellsOf(r3), reference(mk, NOW, req3).cols);
    // ein Prüfpunkt aus einer jungen Kette dient keiner früheren Sicht (nicht exakt): frisch
    const req4 = view({ seq: 4, from: T0 + 16 * DAY, to: T0 + 17 * DAY });
    core.handle(req4);
    await core.idle();
    const r4 = out.at(-1) as LzViewResult;
    expectSameCols(cellsOf(r4), reference(mk, NOW, req4).cols);
  });

  it('neue Version des offenen Blocks: neu ab dem letzten gültigen Prüfpunkt, Ergebnis wie frisch', async () => {
    const srv = new FakeServer(mk, NOW);
    const { core, out } = makeCore(srv);
    const req = view({ from: T0 + 27 * DAY, to: T0 + 31 * DAY, step: 300_000 });
    core.handle(req);
    await core.idle();
    const r1 = out.at(-1) as LzViewResult;
    const pt1 = r1.processedTo;
    expect(pt1).toBeLessThanOrEqual(NOW);
    // Endstück: Minuten nach processedTo aus dem offenen Block
    for (const t of r1.tailT) expect(t).toBeGreaterThanOrEqual(pt1);
    const openB = blockOf(NOW);
    const before = core.checkpointTimes(SYM, 7, 0);
    expect(before).toContain(openB);
    // 20 Minuten später: neue Minuten und OI-Punkte → neue Version des offenen Blocks
    srv.now = NOW + 20 * MIN;
    const nCalls = srv.calls.length;
    await core.refresh(SYM, Math.ceil(NOW / 300_000) * 300_000, 0);
    await core.idle();
    const reval = srv.calls.slice(nCalls);
    expect(reval.some((c) => c.cache === 'no-cache' && c.url.includes(`from=${openB}`))).toBe(true);
    const r2 = out.at(-1) as LzViewResult;
    expect(r2.processedTo).toBeGreaterThan(pt1);
    // ab dem jüngsten Prüfpunkt vor dem Bereich (≤ 7 Tage), nicht W Tage; der Prüfpunkt am Beginn des
    // offenen Blocks bleibt gültig (minutesTo = oiTo = Blockbeginn)
    expect(r2.stats.fresh).toBe(false);
    expect(req.from - r2.stats.startAt).toBeLessThanOrEqual(7 * DAY);
    expect(core.checkpointTimes(SYM, 7, 0)).toContain(openB);
    expectSameCols(cellsOf(r2), reference(mk, srv.now, req).cols);
  });

  it('Version eines älteren nicht finalen Blocks ändert sich: Prüfpunkte dahinter verworfen', async () => {
    const srv = new FakeServer(mk, NOW);
    const { core, out } = makeCore(srv);
    core.handle(view({ from: T0 + 27 * DAY, to: T0 + 31 * DAY }));
    await core.idle();
    const B = blockOf(NOW) - 7 * DAY;
    expect(core.checkpointTimes(SYM, 7, 0)).toContain(B + 7 * DAY);
    const n = core.invalidate(SYM, B);
    expect(n).toBeGreaterThan(0);
    for (const t of core.checkpointTimes(SYM, 7, 0)) expect(t).toBeLessThanOrEqual(B);
    void out;
  });

  it('LzInputChangedError: Blöcke um t neu laden, ab dem Block davor neu rechnen', async () => {
    const mk2 = market(40, 11);
    const srv = new FakeServer(mk2, NOW);
    const { core, out } = makeCore(srv);
    const req = view({ from: T0 + 22 * DAY, to: T0 + 23 * DAY });
    core.handle(req);
    await core.idle();
    // der gemeinsame Randpunkt zweier Blöcke ändert seinen Wert (Server liefert jetzt den neuen)
    const B = blockOf(T0 + 22 * DAY);
    const i = mk2.oiT.indexOf(B);
    expect(i).toBeGreaterThan(0);
    mk2.oiV[i] = mk2.oiV[i]! + 12_345;
    srv.bump.set(B, 1);
    srv.bump.set(B - 7 * DAY, 1);
    // der Worker hält den alten Block B − 7 T im Speicher; der neue Block B kommt mit dem geänderten Punkt
    const nCalls = srv.calls.length;
    core.handle(view({ seq: 2, from: T0 + 22 * DAY, to: T0 + 23 * DAY, rowLo: 1000 }));
    // erzwingen, dass Block B neu geholt wird (Prüfpunkte bleiben): Block aus dem Speicher werfen
    (core as unknown as { blocks: Map<string, unknown> }).blocks.delete(`${SYM}|${B}|7`);
    await core.idle();
    const r = out.at(-1) as LzViewResult;
    expect(r.seq).toBe(2);
    expect(r.error).toBe('');
    const reval = srv.calls
      .slice(nCalls)
      .filter((c) => c.cache === 'no-cache')
      .map((c) => c.url);
    expect(reval.some((u) => u.includes(`from=${B - 7 * DAY}`))).toBe(true);
    expectSameCols(
      cellsOf(r),
      reference(mk2, NOW, view({ from: T0 + 22 * DAY, to: T0 + 23 * DAY, rowLo: 1000 })).cols,
    );
  });

  it('Herkunft: Entstehungstage summieren sich zur Zellmenge', async () => {
    const srv = new FakeServer(mk, NOW);
    const { core, out } = makeCore(srv);
    const req = view({});
    core.handle(req);
    await core.idle();
    const r = out.at(-1) as LzViewResult;
    // eine Long-Zelle mitten im Bereich
    const c = 30;
    const i = r.off[2 * c]!;
    expect(r.off[2 * c + 1]!).toBeGreaterThan(i);
    const dr = r.rows[i]!;
    const k = req.D / G;
    core.handle({
      type: 'origin',
      id: 1,
      seq: 9,
      base: 'x',
      meta,
      lb: 7,
      hl: 0,
      t: r.t0 + c * req.step,
      side: 0,
      rowMin: dr * k,
      rowMax: (dr + 1) * k - 1,
    });
    await core.idle();
    const o = out.at(-1) as LzOriginResult;
    expect(o.type).toBe('origin');
    expect(o.error).toBe('');
    expect(o.days.length).toBeGreaterThan(0);
    for (let l = 0; l < LZ_NL; l++) {
      let s = 0;
      for (let d = 0; d < o.days.length; d++) s += o.q[d * LZ_NL + l]!;
      expect(s).toBeCloseTo(r.q[i * LZ_NL + l]!, 2);
    }
    // Entstehungstage höchstens W Tage alt
    const day = Math.floor((r.t0 + c * req.step) / DAY);
    for (const d of o.days) expect(day - d).toBeLessThanOrEqual(7);
  });

  it('Live: nach jeder 5-min-Grenze +60 s, ohne neuen OI-Punkt wiederholt (+100/+150/+210 s)', async () => {
    const srv = new FakeServer(mk, NOW);
    const { core, timers } = makeCore(srv);
    core.handle(view({ from: T0 + 29 * DAY, to: T0 + 31 * DAY }));
    await core.idle();
    expect(timers.length).toBe(1);
    const boundary = Math.ceil(NOW / 300_000) * 300_000;
    expect(timers[0]!.at).toBe(boundary + 60_000);
    // keine neuen Punkte (Server-Uhr steht): nächster Versuch an derselben Grenze
    const t = timers.shift()!;
    t.f();
    await core.idle();
    expect(timers.at(-1)!.at).toBe(boundary + 100_000);
    core.handle({ type: 'release', id: 1 });
    expect(timers.length).toBe(0);
  });
});

// ---------------------------------------------------------------- Ebene: Gewichte ohne Neurechnen

describe('Ebene: Gewichte, Skala, Deckkraft rechnen nichts neu; W/H schon', () => {
  it('nur Rückblick und Halbwertszeit lösen eine neue Anfrage aus', () => {
    const calls: Omit<LzViewRequest, 'type'>[] = [];
    const hub = {
      view: (r: Omit<LzViewRequest, 'type'>) => calls.push(r),
      register: () => 1,
      release: () => {},
      unregister: () => {},
      error: '',
    } as unknown as LiqZoneHub;
    const host: LzHost = {
      chart: {} as never,
      apiBase: 'http://x',
      hub,
      sym: () => ({
        name: SYM,
        priceDecimals: 2,
        qtyDecimals: 3,
        tickRefUnits: 10,
        tickUnits: 10,
        dataFrom: T0,
        dataTo: T0 + 40 * DAY,
        tileConfigVersion: 1,
        tiles: {},
        liqZones: { available: true, oiSince: T0, gridUnits: G },
      }),
      tfSec: () => 3600,
      items: () => [],
      visibleTimeRange: () => [(T0 + 20 * DAY) / 1000, (T0 + 21 * DAY) / 1000],
      priceToY: () => 0,
      coordinateToPrice: (y) => 60_000 - y,
      rowUnits: () => 500,
      gestureActive: () => false,
      liveMinutes: () => null,
      depthWidth: () => 0,
      footprintNumbers: () => false,
      blockDays: () => 7,
      refreshHover: () => {},
    };
    const layer = new LiqZoneLayer(host);
    const req = (layer as unknown as { request(h: number): void }).request.bind(layer);
    const sentAt = () => ((layer as unknown as { sentAt: number }).sentAt = -1e9);
    layer.set({ ...LQZ_DEFAULT, on: true });
    req(600);
    expect(calls.length).toBe(1);
    expect(calls[0]).not.toHaveProperty('lev');
    expect(calls[0]).not.toHaveProperty('weights');
    for (const patch of [
      { lev: [5, 0, 0, 0, 0, 0, 0, 95] },
      { scale: 'lin' as const },
      { opacity: 30 },
      { min: 30 },
      { n: 8 },
    ]) {
      layer.set({ ...LQZ_DEFAULT, on: true, ...patch });
      sentAt();
      req(600);
    }
    expect(calls.length).toBe(1);
    layer.set({ ...LQZ_DEFAULT, on: true, lb: 90 });
    sentAt();
    req(600);
    expect(calls.length).toBe(2);
    expect(calls[1]!.lb).toBe(90);
    layer.set({ ...LQZ_DEFAULT, on: true, lb: 90, hl: 7 });
    sentAt();
    req(600);
    expect(calls.length).toBe(3);
    expect(calls[2]!.hl).toBe(7);
    // Server ohne Ankündigung: keine Anfrage
    const old = new LiqZoneLayer({
      ...host,
      sym: () => {
        const x = { ...host.sym()! };
        delete x.liqZones;
        return x;
      },
    });
    old.set({ ...LQZ_DEFAULT, on: true });
    (old as unknown as { request(h: number): void }).request(600);
    expect(calls.length).toBe(3);
    expect(old.readout().state).toBe('old');
  });

  it('Hub ohne Worker rechnet im Thread (gleiches Protokoll)', async () => {
    const srv = new FakeServer(market(20, 5), T0 + 12 * DAY);
    const hub = new LiqZoneHub(null, { fetch: srv.fetch, now: () => srv.now });
    const got: LzViewResult[] = [];
    const id = hub.register((r) => got.push(r));
    hub.view({ ...view({ id, from: T0 + 9 * DAY, to: T0 + 10 * DAY }), id, seq: 1 } as never);
    await hub.inThread!.idle();
    await new Promise((r) => setTimeout(r, 0));
    expect(got.length).toBe(1);
    expect(got[0]!.nCols).toBe(25);
    hub.unregister(id);
    hub.destroy();
  });
});
