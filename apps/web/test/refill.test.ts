// Etappe R3 im Browser: Refill-Modell (URL-Rundlauf mit Präfix, Mindestgröße je Symbol, Stufen, Marker aus der
// Antwort, Bänder, Summen, Texte ohne „Iceberg") und Refill-Ebene mit gefälschter API (Anfrage nur bei
// Ankündigung durch den Server, Parameter in der URL, Marker, Abdeckung, Teilung bei 422, Start ohne
// sichtbaren Bereich).
import {
  encodeRfl,
  RFL_DEFAULT_N_PCT,
  RFL_RULE,
  type RflCoverageSpan,
  type RflData,
} from '@orderflow/core/browser';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RefillLayer,
  resetRefillBrakes,
  RFL_MAX_PIECES,
  type RflHost,
} from '../src/lib/refill/layer.ts';
import {
  defaultRflMin,
  loadRflMin,
  loadRflV0,
  marksIn,
  marksOf,
  parseRflParams,
  resolveRflMin,
  resolveRflV0,
  RFL_V0_STEPS,
  RFL_LABEL,
  RFL_MIN_STEPS,
  RFL_NOTE,
  RFL_SIDE_TEXT,
  rflBands,
  rflBarSums,
  rflMarkText,
  rflParamsQuery,
  rflRadius,
  rflStepAfter,
  storeRflMin,
  storeRflV0,
} from '../src/lib/refill/model.ts';
import type { SymbolInfo } from '../src/lib/types.ts';
import { parsePanelUrl, panelQuery } from '../src/lib/url-state.ts';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 3, 0);

function memStore() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
  };
}

beforeEach(() => resetRefillBrakes());
describe('Refill: URL, Mindestgröße, Stufen', () => {
  it('rf…: Rundlauf, Standardwerte fehlen in der URL, ungültige Werte fallen auf den Standard', () => {
    const p = parseRflParams(
      new URLSearchParams('rf=1&rfmin=250000&rfn=25&rfx=5&rfpre=0&rfv0=10000&rfloc=levels'),
    );
    expect(p).toEqual({
      on: true,
      min: 250_000,
      nPct: 25,
      xBp: 5,
      pre: false,
      v0Min: 10_000,
      loc: 'levels',
    });
    expect(rflParamsQuery(p)).toBe(
      '&rf=1&rfmin=250000&rfn=25&rfx=5&rfpre=0&rfv0=10000&rfloc=levels',
    );
    expect(rflParamsQuery({ ...p, v0Min: 0 })).toContain('&rfv0=0');
    const d = parseRflParams(new URLSearchParams('rf=1'));
    expect(d).toEqual({
      on: true,
      min: null,
      nPct: RFL_DEFAULT_N_PCT,
      xBp: 2,
      pre: true,
      v0Min: null,
      loc: 'all',
    });
    expect(rflParamsQuery(d)).toBe('&rf=1');
    expect(rflParamsQuery({ ...d, on: false, min: 500_000 })).toBe('');
    const bad = parseRflParams(new URLSearchParams('rf=1&rfmin=5000&rfn=-1&rfx=0&rfv0=-5&rfloc=x'));
    expect(bad).toEqual({
      on: true,
      min: null,
      nPct: RFL_DEFAULT_N_PCT,
      xBp: 2,
      pre: true,
      v0Min: null,
      loc: 'all',
    });
  });

  it('je Panel mit Präfix (Split View)', () => {
    const q = new URLSearchParams('sym=BTCUSDT&b.sym=ETHUSDT&b.rf=1&b.rfmin=200000');
    expect(parsePanelUrl(q).rf.on).toBe(false);
    const b = parsePanelUrl(q, 'b.');
    expect(b.rf).toMatchObject({ on: true, min: 200_000 });
    const out = panelQuery(
      {
        sym: 'ETHUSDT',
        tf: '1m',
        r: 'auto',
        fpo: b.fpo,
        prof: b.prof,
        bt: b.bt,
        btFloor: null,
        rf: b.rf,
        view: 'chart',
        tpo: b.tpo,
      },
      'b.',
    );
    expect(out).toContain('&b.rf=1&b.rfmin=200000');
  });

  it('Mindestgröße: URL vor gespeichert (je Symbol) vor Standard', () => {
    const kv = memStore();
    expect(loadRflMin('BTCUSDT', kv)).toBeNull();
    storeRflMin('BTCUSDT', 500_000, kv);
    expect(loadRflMin('BTCUSDT', kv)).toBe(500_000);
    expect(loadRflMin('ETHUSDT', kv)).toBeNull();
    expect(resolveRflMin('BTCUSDT', 200_000, 500_000)).toBe(200_000);
    expect(resolveRflMin('BTCUSDT', null, 500_000)).toBe(500_000);
    expect(resolveRflMin('ETHUSDT', null, null)).toBe(defaultRflMin('ETHUSDT'));
    kv.setItem('ofb.refill.min.SOLUSDT', '9999');
    expect(loadRflMin('SOLUSDT', kv)).toBeNull(); // unter dem Boden (F) ungültig
  });

  it('„sichtbar vorher ≥": URL vor gespeichert (je Symbol) vor 0', () => {
    const kv = memStore();
    expect(loadRflV0('BTCUSDT', kv)).toBeNull();
    storeRflV0('BTCUSDT', 50_000, kv);
    expect(loadRflV0('BTCUSDT', kv)).toBe(50_000);
    expect(loadRflV0('ETHUSDT', kv)).toBeNull();
    expect(resolveRflV0(0, 50_000)).toBe(0);
    expect(resolveRflV0(null, 50_000)).toBe(50_000);
    expect(resolveRflV0(null, null)).toBe(0);
    expect(RFL_V0_STEPS[0]).toBe(0);
  });

  it('marksIn: Marker-Objekte nur für den Ausschnitt', () => {
    const d = response(T0, T0 + H, [
      ev(T0 + 1000, 1, 5_500_000, 3000, 1, 1),
      ev(T0 + 2000, 2, 5_500_000, 3000, 1, 1),
      ev(T0 + 3000, 1, 5_500_000, 3000, 1, 1),
    ]);
    expect(marksIn(d.events, 2, T0 + 1500, T0 + 3000).map((m) => m.T)).toEqual([T0 + 2000]);
    expect(marksIn(d.events, 2, -Infinity, Infinity)).toHaveLength(3);
  });

  it('Stufen 1-2-5 ab 10 000, Schritt nach oben/unten', () => {
    expect(RFL_MIN_STEPS.slice(0, 4)).toEqual([10_000, 20_000, 50_000, 100_000]);
    expect(rflStepAfter(RFL_MIN_STEPS, 100_000, 1)).toBe(200_000);
    expect(rflStepAfter(RFL_MIN_STEPS, 100_000, -1)).toBe(50_000);
    expect(rflStepAfter(RFL_MIN_STEPS, 10_000, -1)).toBe(10_000);
    expect(rflStepAfter(RFL_MIN_STEPS, 150_000, 1)).toBe(200_000);
  });

  it('Größe der Raute wächst mit G (Fläche), gekappt', () => {
    expect(rflRadius(100_000, 100_000)).toBe(3.5);
    expect(rflRadius(400_000, 100_000)).toBe(7);
    expect(rflRadius(1e9, 100_000)).toBe(14);
  });

  it('Texte: „Refill (Schätzung, vorläufig)", gehandelt / sichtbar vorher / Nachschub, nie „Iceberg"', () => {
    const m = marksOf(response(T0, T0 + 2 * H, [ev(T0 + 1000, 1, 5_500_000, 3000, 0, 1000)]))[0]!;
    const t = rflMarkText(m, 'BTC', 3, 2, '2026-12-03 00:00:01 UTC');
    expect(t.startsWith(RFL_LABEL)).toBe(true);
    expect(t).toContain(RFL_SIDE_TEXT[1]);
    expect(t).toContain('gehandelt 3,00 BTC');
    expect(t).toContain('sichtbar vorher 0,000 (Stufe vorher nicht sichtbar)');
    expect(t).toContain('Nachschub ≥ 4,00 BTC');
    expect(t).toContain(RFL_NOTE);
    for (const s of [t, RFL_NOTE, RFL_LABEL, ...Object.values(RFL_SIDE_TEXT)])
      expect(s.toLowerCase()).not.toContain('iceberg');
  });
});

// ---------------------------------------------------------------- Antworten

function ev(t: number, side: 1 | 2, px: number, g: number, v0: number, v1: number) {
  return { t, side, px, g, v0, v1, n: g - (v0 - v1) };
}

function response(
  from: number,
  to: number,
  evs: ReturnType<typeof ev>[],
  coverage?: RflCoverageSpan[],
  tf = '1m',
): RflData {
  const tfSec = tf === '1m' ? 60 : 3600;
  const tfMs = tfSec * 1000;
  const U = 1e5;
  const bars = new Map<
    number,
    { bc: number; ac: number; bg: number; ag: number; bn: number; an: number }
  >();
  for (const e of evs) {
    const b = (e.t - (e.t % tfMs)) / 1000;
    const x = bars.get(b) ?? { bc: 0, ac: 0, bg: 0, ag: 0, bn: 0, an: 0 };
    if (e.side === 1) {
      x.bc++;
      x.bg += (e.g * e.px) / U;
      x.bn += (e.n * e.px) / U;
    } else {
      x.ac++;
      x.ag += (e.g * e.px) / U;
      x.an += (e.n * e.px) / U;
    }
    bars.set(b, x);
  }
  const bt = [...bars.keys()].sort((a, b) => a - b);
  const cov = coverage ?? [{ from, to, status: 'ok' as const, reason: null }];
  return {
    meta: {
      kind: 'refills',
      sym: 'BTCUSDT',
      tf,
      tfSec,
      priceDecimals: 2,
      qtyDecimals: 3,
      tickRefUnits: 10,
      from,
      to,
      rule: RFL_RULE,
      provisional: true,
      minUsdt: 100_000,
      nPct: 50,
      xBp: 2,
      pre: false,
      v0MinUsdt: 0,
      loc: 'all',
      locMissingDays: 0,
      storedMinUsdt: 10_000,
      maxRows: 10_000,
      total: evs.length,
      omitted: 0,
      k: null,
      scanned: 100,
      coverage: cov,
      dataVersion: 'v',
      final: !cov.some((c) => c.reason === 'pending'),
    },
    events: {
      ts: Float64Array.from(evs, (e) => e.t),
      dur: Int32Array.from(evs, () => 500),
      bar: Int32Array.from(evs, (e) => (e.t - (e.t % tfMs)) / 1000),
      side: Int32Array.from(evs, (e) => e.side),
      px: Int32Array.from(evs, (e) => e.px),
      g: Float64Array.from(evs, (e) => e.g),
      v0: Float64Array.from(evs, (e) => e.v0),
      v1: Float64Array.from(evs, (e) => e.v1),
      nq: Float64Array.from(evs, (e) => e.n),
      usdt: Float64Array.from(evs, (e) => (e.g * e.px) / U),
      x10: Int32Array.from(evs, () => 0),
      nTrades: Int32Array.from(evs, () => 3),
      flags: Int32Array.from(evs, () => 0),
    },
    bars: {
      bar: Int32Array.from(bt),
      bidC: Int32Array.from(bt, (b) => bars.get(b)!.bc),
      askC: Int32Array.from(bt, (b) => bars.get(b)!.ac),
      bidG: Float64Array.from(bt, (b) => bars.get(b)!.bg),
      askG: Float64Array.from(bt, (b) => bars.get(b)!.ag),
      bidN: Float64Array.from(bt, (b) => bars.get(b)!.bn),
      askN: Float64Array.from(bt, (b) => bars.get(b)!.an),
    },
  };
}

describe('Refill: Antwort → Marker, Bänder, Summen', () => {
  it('marksOf: Preis in USDT, Seite, Gewicht G · P', () => {
    const d = response(T0, T0 + H, [ev(T0 + 5, 2, 5_512_340, 2000, 100, 80)]);
    const [m] = marksOf(d);
    expect(m).toMatchObject({ T: T0 + 5, pos: 2, avgPx: 55_123.4, notional: 110_246.8, nq: 1980 });
  });

  it('Bänder zusammengefasst (nicht berechnet, Lücke, laufender Tag); Summen je Bar addiert', () => {
    const a: RflCoverageSpan[] = [
      { from: 0, to: 10, status: 'none', reason: 'not_computed' },
      { from: 10, to: 20, status: 'ok', reason: null },
    ];
    const b: RflCoverageSpan[] = [
      { from: 20, to: 25, status: 'none', reason: 'gap' },
      { from: 25, to: 30, status: 'none', reason: 'pending' },
    ];
    expect(rflBands([b, a])).toEqual([
      { from: 0, to: 10, reason: 'not_computed' },
      { from: 20, to: 25, reason: 'gap' },
      { from: 25, to: 30, reason: 'pending' },
    ]);
    const s = rflBarSums([
      response(T0, T0 + H, [ev(T0, 1, 100_000, 10, 1, 1), ev(T0 + 1, 2, 100_000, 10, 1, 1)]).bars,
      response(T0, T0 + H, [ev(T0 + 2, 1, 100_000, 30, 1, 1)]).bars,
    ]);
    expect(s.get(T0 / 1000)).toEqual({ bidC: 2, askC: 1, bidG: 40 * 1, askG: 10 });
  });
});

// ---------------------------------------------------------------- Ebene

const SYM: SymbolInfo = {
  name: 'BTCUSDT',
  priceDecimals: 2,
  qtyDecimals: 3,
  tickRefUnits: 10,
  tickUnits: 10,
  dataFrom: T0 - 2 * 24 * H,
  dataTo: T0 + 24 * H,
  tileConfigVersion: 1,
  tiles: {},
  refills: { available: true, days: 1, from: T0, to: T0 + 24 * H },
};

function host(over: Partial<RflHost> = {}): RflHost {
  return {
    chart: null as never,
    apiBase: '',
    sym: () => SYM,
    tf: () => '1m',
    tfSec: () => 60,
    items: () => [],
    visibleTimeRange: () => [T0 / 1000 + 3600, T0 / 1000 + 7200],
    priceToY: () => 100,
    busy: () => false,
    gestureActive: () => false,
    ...over,
  };
}

const tick = (ms = 20) => new Promise((r) => setTimeout(r, ms));

describe('RefillLayer mit gefälschter API', () => {
  it('lädt sichtbare Abschnitte mit allen Regelparametern, Marker, Abdeckung, Bar-Hinweis', async () => {
    const urls: string[] = [];
    const fetchFn = async (u: string) => {
      urls.push(u);
      const p = new URL(u, 'http://x').searchParams;
      const from = Number(p.get('from'));
      const to = Number(p.get('to'));
      const evs = [
        ev(T0 + H + 61_000, 1, 5_500_000, 3000, 2000, 4000),
        ev(T0 + H + 62_000, 2, 5_500_100, 2000, 5000, 4000),
      ].filter((e) => e.t >= from && e.t < to);
      const cov: RflCoverageSpan[] =
        from < T0
          ? [
              { from, to: T0, status: 'none', reason: 'not_computed' },
              { from: T0, to, status: 'ok', reason: null },
            ]
          : [{ from, to, status: 'ok', reason: null }];
      return new Response(encodeRfl(response(from, to, evs, cov)).slice().buffer, { status: 200 });
    };
    const layer = new RefillLayer(
      host({ visibleTimeRange: () => [T0 / 1000 - 1800, T0 / 1000 + 7200] }),
      fetchFn as never,
    );
    layer.enabled = true;
    layer.params = {
      on: true,
      min: 200_000,
      nPct: 25,
      xBp: 5,
      pre: false,
      v0Min: 25_000,
      loc: 'levels',
    };
    layer.frame();
    await tick();
    expect(urls.length).toBeGreaterThan(0);
    expect(urls[0]).toMatch(
      /\/api\/v1\/refills\?sym=BTCUSDT&tf=1m&from=\d+&to=\d+&min=200000&npct=25&xbp=5&pre=0&v0min=25000&loc=levels$/,
    );
    const ro = layer.readout();
    expect(ro.error).toBe('');
    expect(ro.markers).toBe(2);
    expect([ro.bid, ro.ask]).toEqual([1, 1]);
    expect(ro.coverageNote).toBe('nicht berechnet');
    expect(layer.barNote((T0 + H + 60_000) / 1000)).toBe('Refill (vorläufig): 1 Bid / 1 Ask');
    expect(layer.barNote(T0 / 1000 - 600)).toBe('Refill: nicht berechnet');
    layer.destroy();
  });

  it('älterer Server (kein refills in /symbols) oder keine berechneten Tage: keine Anfrage', () => {
    const old: SymbolInfo = { ...SYM };
    delete old.refills;
    const syms: SymbolInfo[] = [
      old,
      { ...SYM, refills: null },
      { ...SYM, refills: { available: false, days: 0, from: null, to: null } },
    ];
    for (const sym of syms) {
      let n = 0;
      const layer = new RefillLayer(host({ sym: () => sym }), (async () => {
        n++;
        return new Response(null);
      }) as never);
      layer.enabled = true;
      layer.frame();
      expect(n).toBe(0);
      expect(layer.readout().available).toBe(false);
      layer.destroy();
    }
  });

  it('aus: keine Anfrage', () => {
    let n = 0;
    const layer = new RefillLayer(host(), (async () => {
      n++;
      return new Response(null);
    }) as never);
    layer.frame();
    expect(n).toBe(0);
    layer.destroy();
  });

  it('noch kein sichtbarer Bereich: lädt kurz danach von selbst (nicht erst nach 60 s)', async () => {
    let vis: [number, number] | null = null;
    const urls: string[] = [];
    const layer = new RefillLayer(host({ visibleTimeRange: () => vis }), (async (u: string) => {
      urls.push(u);
      const p = new URL(u, 'http://x').searchParams;
      return new Response(
        encodeRfl(response(Number(p.get('from')), Number(p.get('to')), [])).slice().buffer,
      );
    }) as never);
    layer.enabled = true;
    layer.frame();
    await tick();
    expect(urls.length).toBe(0);
    vis = [T0 / 1000 + 3600, T0 / 1000 + 7200];
    await tick(400);
    expect(urls.length).toBeGreaterThan(0);
    layer.destroy();
  });

  it('Geste: Bedarf erst danach, auch wenn schon eine spätere Prüfung ansteht', async () => {
    let gesture = false;
    const urls: string[] = [];
    const layer = new RefillLayer(host({ gestureActive: () => gesture }), (async (u: string) => {
      urls.push(u);
      const p = new URL(u, 'http://x').searchParams;
      return new Response(
        encodeRfl(response(Number(p.get('from')), Number(p.get('to')), [])).slice().buffer,
      );
    }) as never);
    layer.enabled = true;
    layer.frame(); // lädt und setzt die 60-s-Prüfung
    await tick();
    const n0 = urls.length;
    layer.params = { ...layer.params, min: 500_000 };
    gesture = true;
    layer.frame(); // während der Geste: nur vormerken
    await tick();
    expect(urls.length).toBe(n0);
    gesture = false;
    await tick(400);
    expect(urls.length).toBeGreaterThan(n0);
    expect(urls[urls.length - 1]).toContain('min=500000');
    layer.destroy();
  });

  /**
   * Nachgebildeter Server: R Zeilen je Minute, Grenze LIMIT gelesene Zeilen (422 mit suggestTo wie die API:
   * größtes minutengenaues Ende, das passt); je 10 Minuten ein Kandidat.
   */
  function rowServer(rowsPerMin: number, limit: number, urls: string[]) {
    return (async (u: string) => {
      urls.push(u);
      if (urls.length > 200) throw new Error(`Schleife: ${urls.slice(-4).join(' ; ')}`);
      const p = new URL(u, 'http://x').searchParams;
      const from = Number(p.get('from'));
      const to = Number(p.get('to'));
      const mins = (to - from) / 60_000;
      if (mins * rowsPerMin > limit) {
        const fit = Math.floor(limit / rowsPerMin);
        return new Response(
          JSON.stringify({
            reason: 'source_rows_exceeded',
            suggestTo: fit > 0 ? from + fit * 60_000 : null,
          }),
          { status: 422 },
        );
      }
      const evs = [];
      for (let t = Math.ceil(from / 600_000) * 600_000; t < to; t += 600_000)
        evs.push(ev(t + 1000, 1, 5_500_000, 3000, 1, 1));
      return new Response(encodeRfl(response(from, to, evs)).slice().buffer);
    }) as never;
  }
  const CH = 60_000_000; // 1m-Abschnitt = 1 000 Bars
  const c0 = Math.floor(T0 / CH);

  it('422: Teilung am sichtbaren Bereich – das Sichtbare wird geladen, der Rest zurückgestellt (M5)', async () => {
    const urls: string[] = [];
    // sichtbar: die letzten 70–10 Minuten des Abschnitts; der Server schafft 200 Minuten je Anfrage
    const end = (c0 + 1) * CH;
    const vis: [number, number] = [(end - 70 * 60_000) / 1000, (end - 11 * 60_000) / 1000];
    const layer = new RefillLayer(host({ visibleTimeRange: () => vis }), rowServer(10, 2000, urls));
    layer.enabled = true;
    layer.frame();
    await tick(200);
    const ro = layer.readout();
    expect(ro.error).toBe('');
    expect(ro.loading).toBe(0);
    // je 10 Minuten ein Kandidat im Sichtbaren: alle geladen
    expect(ro.markers).toBe(6);
    // der Teil davor ist zurückgestellt (Band), nicht endgültig abgelehnt
    expect(layer.barNote((end - 300 * 60_000) / 1000)).toMatch(/Hineinscrollen/);
    // nicht der ganze Abschnitt von vorn: wenige Anfragen
    expect(urls.length).toBeLessThanOrEqual(10);
    // Hineinscrollen weiter links: der zurückgestellte Teil wird dort geteilt und geladen
    vis[0] -= 300 * 60;
    vis[1] -= 300 * 60;
    layer.frame();
    await tick(200);
    const r2 = layer.readout();
    expect(r2.error).toBe('');
    expect(r2.loading).toBe(0);
    expect(r2.markers).toBe(6);
    layer.destroy();
  });

  it('teilbares 422 im Nachbarabschnitt: zurückgestellt, beim Hineinscrollen sofort geladen (M4)', async () => {
    const urls: string[] = [];
    const vis: [number, number] = [
      (c0 * CH + 300 * 60_000) / 1000,
      (c0 * CH + 359 * 60_000) / 1000,
    ];
    const layer = new RefillLayer(host({ visibleTimeRange: () => vis }), rowServer(10, 6000, urls));
    layer.enabled = true;
    layer.frame();
    await tick(200);
    expect(layer.readout().markers).toBe(6);
    // der sichtbare Abschnitt passte nicht (1 000 min > 600), die Nachbarn auch nicht: zurückgestellt, kein Fehler
    expect(layer.readout().error).toBe('');
    // in den Nachbarabschnitt c0 + 1 springen (vorher abgelehnt): ohne 5-min-Sperre geladen
    vis[0] = ((c0 + 1) * CH + 500 * 60_000) / 1000;
    vis[1] = ((c0 + 1) * CH + 559 * 60_000) / 1000;
    layer.frame();
    await tick(200);
    const ro = layer.readout();
    expect(ro.error).toBe('');
    expect(ro.loading).toBe(0);
    expect(ro.markers).toBe(6);
    expect(
      urls.some((u) => Number(new URL(u, 'http://x').searchParams.get('from')) >= (c0 + 1) * CH),
    ).toBe(true);
    layer.destroy();
  });

  it('langsamer Server (503): Bremse der ganzen Ebene – keine Anfragenflut, auch nicht durch Gesten/frame()', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      let ok = false;
      const urls: string[] = [];
      const layer = new RefillLayer(
        host({ visibleTimeRange: () => [T0 / 1000 + 600, T0 / 1000 + 1200] }),
        (async (u: string) => {
          urls.push(u);
          if (!ok)
            return new Response('zu langsam', { status: 503, headers: { 'Retry-After': '2' } });
          const p = new URL(u, 'http://x').searchParams;
          return new Response(
            encodeRfl(response(Number(p.get('from')), Number(p.get('to')), [])).slice().buffer,
          );
        }) as never,
      );
      layer.enabled = true;
      // 120 s lang alle 100 ms frame() (Gestenende, Auswertung, Zeichnen)
      for (let t = 0; t < 120_000; t += 100) {
        layer.frame();
        await vi.advanceTimersByTimeAsync(100);
      }
      // ohne Bremse: 3 Abschnitte × (0, 2, 6, 36, 38, 42, 72, …) s ≈ 25 Anfragen; mit Bremse höchstens 2 je Runde,
      // Runden nach 2, 4, 8, 16, 32, 60 s …
      expect(urls.length).toBeLessThanOrEqual(14);
      const per = new Map<string, number>();
      for (const u of urls) per.set(u, (per.get(u) ?? 0) + 1);
      expect(Math.max(...per.values())).toBeLessThanOrEqual(8);
      // Server wieder schnell: nach der laufenden Wartezeit wird geladen, die Bremse löst sich
      ok = true;
      await vi.advanceTimersByTimeAsync(61_000);
      layer.frame();
      await vi.advanceTimersByTimeAsync(1000);
      expect(layer.readout().loading).toBe(0);
      layer.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Bremse gemeinsam für beide Panels (Split View); 2xx dazwischen setzt die Steigerung nicht zurück', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    try {
      const left: string[] = [];
      const right: string[] = [];
      // linkes Panel (BTCUSDT): Server überlastet (503); rechtes Panel: wechselt alle 2 s das Symbol und bekommt
      // sofort 200 (wie aus dem Browser-Cache) – erzeugt also laufend neue Anfragen und Erfolge
      const server = (async (u: string) => {
        const p = new URL(u, 'http://x').searchParams;
        if (p.get('sym') === SYM.name) {
          left.push(u);
          return new Response('zu langsam', { status: 503 });
        }
        right.push(u);
        return new Response(
          encodeRfl({
            ...response(Number(p.get('from')), Number(p.get('to')), []),
            meta: {
              ...response(Number(p.get('from')), Number(p.get('to')), []).meta,
              sym: p.get('sym')!,
            },
          }).slice().buffer,
        );
      }) as never;
      let t = 0;
      const vis = () => [T0 / 1000 + 600, T0 / 1000 + 1200] as [number, number];
      const a = new RefillLayer(host({ visibleTimeRange: vis }), server);
      const b = new RefillLayer(
        host({
          visibleTimeRange: vis,
          sym: () => ({ ...SYM, name: `R${Math.floor(t / 2000)}USDT` }),
        }),
        server,
      );
      a.enabled = true;
      b.enabled = true;
      for (; t < 120_000; t += 100) {
        a.frame();
        b.frame();
        await vi.advanceTimersByTimeAsync(100);
      }
      // links: Steigerung bis 60 s trotz der Erfolge rechts (≈ 2 Anfragen je Runde nach 2, 4, 8, 16, 32, 60 s …)
      expect(left.length).toBeLessThanOrEqual(14);
      // rechts: in den Pausen der gemeinsamen Bremse nichts Neues – ohne gemeinsame Bremse ≈ 60 Symbolwechsel
      expect(right.length).toBeLessThanOrEqual(16);
      a.destroy();
      b.destroy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Teilungsplan wird verdichtet (M6): altes Hin- und Herscrollen sperrt den Abschnitt nicht', async () => {
    const urls: string[] = [];
    const vis: [number, number] = [0, 0];
    const layer = new RefillLayer(host({ visibleTimeRange: () => vis }), rowServer(10, 400, urls));
    layer.enabled = true;
    // 20 Sprünge an verschiedene Stellen desselben Abschnitts: jedes Mal Schnitte am sichtbaren Bereich
    for (let i = 0; i < 20; i++) {
      const m = 30 + i * 45;
      vis[0] = (c0 * CH + m * 60_000) / 1000;
      vis[1] = (c0 * CH + (m + 19) * 60_000) / 1000;
      layer.frame();
      await tick(500);
      const ro = layer.readout();
      expect(ro.error).toBe('');
      expect([i, ro.loading, ro.markers]).toEqual([i, 0, 2]);
    }
    layer.destroy();
  }, 30_000);

  it('endgültig abgelehnter Abschnitt: Band „nicht geladen", Fehler bleibt trotz späterer Erfolge', async () => {
    let ok = 0;
    const layer = new RefillLayer(
      host({ visibleTimeRange: () => [T0 / 1000 + 600, T0 / 1000 + 1200] }),
      (async (u: string) => {
        const p = new URL(u, 'http://x').searchParams;
        const from = Number(p.get('from'));
        const to = Number(p.get('to'));
        // der sichtbare Abschnitt: 500 (endgültig); Nachbarn: geladen
        if (from <= T0 + 600_000 && to > T0 + 600_000)
          return new Response(JSON.stringify({ error: 'kaputt' }), { status: 400 });
        ok++;
        return new Response(encodeRfl(response(from, to, [])).slice().buffer);
      }) as never,
    );
    layer.enabled = true;
    layer.frame();
    await tick(100);
    expect(ok).toBeGreaterThan(0);
    const ro = layer.readout();
    expect(ro.error).toMatch(/^Refill: HTTP 400/);
    expect(ro.coverageNote).toContain('nicht geladen');
    expect(ro.markers).toBe(0);
    expect(layer.barNote(T0 / 1000 + 600)).toMatch(/^Refill: nicht geladen/);
    layer.destroy();
  });

  it('422 ohne mögliche Teilung (Stückgrenze erreicht): Band „nicht geladen" mit Hinweis', async () => {
    const urls: string[] = [];
    const layer = new RefillLayer(
      host({ visibleTimeRange: () => [T0 / 1000 + 600, T0 / 1000 + 1200] }),
      (async (u: string) => {
        urls.push(u);
        const p = new URL(u, 'http://x').searchParams;
        const from = Number(p.get('from'));
        const to = Number(p.get('to'));
        // immer zu groß: halbieren bis zur Stückgrenze
        const mid = from + Math.floor((to - from) / 2 / 60_000) * 60_000;
        return new Response(
          JSON.stringify({ reason: 'source_rows_exceeded', suggestTo: mid > from ? mid : null }),
          { status: 422 },
        );
      }) as never,
    );
    layer.enabled = true;
    layer.frame();
    await tick(300);
    const ro = layer.readout();
    expect(ro.error).toContain('Bereich zu groß');
    expect(ro.coverageNote).toContain('nicht geladen');
    // höchstens RFL_MAX_PIECES Stücke im sichtbaren Abschnitt, Nachbarn ungeteilt (je eine Anfrage)
    expect(urls.length).toBeGreaterThan(RFL_MAX_PIECES);
    expect(urls.length).toBeLessThanOrEqual(4 + 2 * RFL_MAX_PIECES);
    layer.destroy();
  });
});
