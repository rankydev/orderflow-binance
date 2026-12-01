// Review B2c (H1, M1, M2, M3, L2, L3, L7, L8): Rechen-Worker der geschätzten Liquidationszonen gegen einen
// Fake-Server mit der echten Versionssemantik der API (Version = Inhalt, ETag/304, OI-Verzug, Abdeckung)
// und einem nachgebildeten Browser-Cache (final: max-age, sonst bedingte Anfrage).
import { describe, expect, it } from 'vitest';
import {
  defaultParams,
  encodeLzInput,
  LZ_DAY_MS,
  LZ_NL,
  LzEngine,
  type LzCoverageSpan,
  type LzSide,
} from '@orderflow/core/browser';
import { blockOf } from '../src/lib/liqzone/model.ts';
import {
  lzBlockDiff,
  LZW_FETCH_TIMEOUT_MS,
  LZW_ORPHAN_HOLD_MS,
  LZW_RETRY_MS,
  LzWorkerCore,
  type LzWorkerEnv,
} from '../src/lib/liqzone/worker-core.ts';
import type {
  LzFromWorker,
  LzOriginResult,
  LzTailUpdate,
  LzViewRequest,
  LzViewResult,
} from '../src/lib/liqzone/protocol.ts';
import { LiqZoneHub, lzFetchUpgrading } from '../src/lib/liqzone/hub.ts';
import { FetchLimiter } from '../src/lib/fetch-limiter.ts';
import type { LzFetchInit } from '../src/lib/liqzone/worker-core.ts';
import { decodeLzInput } from '@orderflow/core/browser';

const MIN = 60_000;
const DAY = LZ_DAY_MS;
const G = 1000;
const T0 = Date.UTC(2026, 5, 4); // Blockgrenze (7-Tage-Blöcke ab der Epoche)
const OI_LAG = 90_000;

interface Market {
  n: number;
  lo: Int32Array;
  hi: Int32Array;
  b: Float64Array;
  s: Float64Array;
  oiT: number[];
  oiV: number[];
}

function market(days: number, seed: number, oiEnd = Infinity): Market {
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
    if (T0 + t > oiEnd) break;
    oiT.push(T0 + t);
    oiV.push(oi);
  }
  return { n, lo, hi, b, s, oiT, oiV };
}

/** FNV-1a über Bytes (Inhaltsversion wie die API: kein „jetzt") */
function fnv(parts: ArrayBufferView[], extra: string): string {
  let h = 0x811c9dc5;
  for (const p of parts) {
    const u = new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
    for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i]!, 0x01000193);
  }
  for (let i = 0; i < extra.length; i++) h = Math.imul(h ^ extra.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

const REASONS = ['ok', 'oi_interp', 'oi_gap', 'bars_missing', 'pending', 'not_available'] as const;

/**
 * Server wie die API: Minuten bis „jetzt" (Inhaltszeit `dataNow`), OI mit Verzug, pending ab
 * min(committed, jüngster OI-Punkt), oi_gap/oi_interp nach Punktabstand, bars_missing (genullt),
 * not_available vor dem Datenbeginn; nicht final innerhalb von 30 Tagen; Version = Inhalt.
 */
class RealServer {
  mk: Market;
  /** Uhr (für final) */
  now: number;
  /** Inhaltszeit: so weit sind Minuten und OI „angekommen" (null = wie now) */
  dataNow: number | null = null;
  dataStart = T0;
  missing = new Set<number>();
  ok = 0;
  notMod = 0;
  calls: { url: string; cache: string; from: number; sym: string }[] = [];
  /** Blockbeginn → Verhalten */
  hang = new Set<number>();
  fail = new Map<number, number>();
  netError = false;
  aborted = 0;
  /** hängende Abrufe fortsetzen */
  waiters: (() => void)[] = [];
  resume(): void {
    this.hang.clear();
    for (const w of this.waiters.splice(0)) w();
  }
  constructor(mk: Market, now: number) {
    this.mk = mk;
    this.now = now;
  }
  get dn(): number {
    return this.dataNow ?? this.now;
  }
  points(): [number, number][] {
    const out: [number, number][] = [];
    this.mk.oiT.forEach((t, i) => {
      if (t <= this.dn - OI_LAG && t >= this.dataStart) out.push([t, this.mk.oiV[i]!]);
    });
    return out;
  }
  build(sym: string, from: number, to: number) {
    const committed = Math.floor(this.dn / MIN) * MIN;
    const pts = this.points();
    const lastOi = pts.length ? pts[pts.length - 1]![0] : -Infinity;
    const nM = (to - from) / MIN;
    const code = new Uint8Array(nM);
    const mark = (a: number, b: number, c: number) => {
      const i0 = Math.max(0, Math.ceil((a - from) / MIN));
      const i1 = Math.min(nM, Math.ceil((b - from) / MIN));
      for (let i = i0; i < i1; i++) if (code[i]! < c) code[i] = c;
    };
    const lo = new Int32Array(nM);
    const hi = new Int32Array(nM);
    const bq = new Float64Array(nM);
    const sq = new Float64Array(nM);
    for (let i = 0; i < nM; i++) {
      const t = from + i * MIN;
      const k = (t - T0) / MIN;
      if (this.missing.has(t)) mark(t, t + MIN, 3);
      if (t >= committed || k < 0 || k >= this.mk.n || t < this.dataStart || this.missing.has(t))
        continue;
      lo[i] = this.mk.lo[k]!;
      hi[i] = this.mk.hi[k]!;
      bq[i] = this.mk.b[k]!;
      sq[i] = this.mk.s[k]!;
    }
    mark(committed, to, 4);
    const ts = pts.map((p) => p[0]);
    if (ts.length === 0) mark(from, to, 5);
    else {
      mark(from, ts[0]!, 5);
      for (let k = 0; k + 1 < ts.length; k++) {
        const d = ts[k + 1]! - ts[k]!;
        if (d > 30 * MIN) mark(ts[k]!, ts[k + 1]!, 2);
        else if (d > 5 * MIN) mark(ts[k]!, ts[k + 1]!, 1);
      }
      mark(lastOi, to, 4);
    }
    mark(from, this.dataStart, 5);
    const coverage: LzCoverageSpan[] = [];
    for (let i = 0; i < nM;) {
      let j = i + 1;
      while (j < nM && code[j] === code[i]) j++;
      const reason = REASONS[code[i]!]!;
      coverage.push({
        from: from + i * MIN,
        to: from + j * MIN,
        status:
          reason === 'ok' ? 'ok' : ['oi_interp', 'oi_gap'].includes(reason) ? 'partial' : 'none',
        reason: reason === 'ok' ? null : reason,
      });
      i = j;
    }
    const inR = pts.filter(([t]) => t >= from && t <= to);
    const oiTs = Float64Array.from(inR, (p) => p[0]);
    const oi = Float64Array.from(inR, (p) => p[1]);
    const final = !code.includes(4) && to < this.now - 30 * DAY;
    const version = fnv(
      [lo, hi, bq, sq, oiTs, oi, code],
      `${sym}|${from}|${to}|${final}|${lastOi <= to + 30 * MIN ? lastOi : 'after'}`,
    );
    return { lo, hi, bq, sq, oiTs, oi, coverage, final, version };
  }
  body(sym: string, from: number, to: number) {
    const x = this.build(sym, from, to);
    const buf = encodeLzInput({
      meta: {
        kind: 'liqzone-input',
        sym,
        from,
        to,
        priceDecimals: 2,
        qtyDecimals: 3,
        tickRefUnits: 10,
        gridUnits: G,
        oiSince: this.dataStart,
        coverage: x.coverage,
        dataVersion: x.version,
        final: x.final,
        modelHint: 'LZ1',
      },
      minutes: { lo: x.lo, hi: x.hi, buyQ: x.bq, sellQ: x.sq },
      oi: { oiTs: x.oiTs, oi: x.oi },
    });
    return { buf: buf.slice().buffer, version: x.version, final: x.final };
  }
  /** Netz: bedingte Anfrage (If-None-Match) */
  async handle(url: string, inm: string | null, cache: string, signal: AbortSignal) {
    const u = new URL(url);
    const sym = u.searchParams.get('sym')!;
    const from = Number(u.searchParams.get('from'));
    const to = Number(u.searchParams.get('to'));
    this.calls.push({ url, cache, from, sym });
    if (this.hang.has(from))
      await new Promise<void>((res, rej) => {
        this.waiters.push(res);
        signal.addEventListener('abort', () => {
          this.aborted++;
          rej(new DOMException('Aborted', 'AbortError'));
        });
      });
    if (this.netError) throw new TypeError('Failed to fetch');
    const st = this.fail.get(from);
    if (st) return { status: st, etag: '', final: false, body: null };
    const b = this.body(sym, from, to);
    if (inm === b.version) {
      this.notMod++;
      return { status: 304, etag: b.version, final: b.final, body: null };
    }
    this.ok++;
    return { status: 200, etag: b.version, final: b.final, body: b.buf };
  }
}

/** Browser-HTTP-Cache: final → max-age (ohne Anfrage), sonst bedingte Anfrage */
function browserFetch(srv: RealServer) {
  const store = new Map<string, { etag: string; final: boolean; body: ArrayBuffer }>();
  return async (
    url: string,
    init: { cache: RequestCache; signal: AbortSignal },
  ): Promise<Response> => {
    if (init.signal.aborted) throw new DOMException('Aborted', 'AbortError');
    const c = store.get(url);
    if (c && c.final && init.cache !== 'no-cache') return new Response(c.body.slice(0));
    const r = await srv.handle(url, c ? c.etag : null, init.cache, init.signal);
    if (r.status === 304) return new Response(c!.body.slice(0));
    if (r.status !== 200)
      return new Response(
        JSON.stringify({
          error: 'x',
          reason: r.status === 422 ? 'liqzones_unavailable' : undefined,
        }),
        {
          status: r.status,
        },
      );
    store.set(url, { etag: r.etag, final: r.final, body: r.body! });
    return new Response(r.body!.slice(0));
  };
}

function makeCore(srv: RealServer) {
  const out: LzFromWorker[] = [];
  const timers: { f: () => void; at: number }[] = [];
  const env: LzWorkerEnv = {
    fetch: browserFetch(srv),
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
  const core = new LzWorkerCore(env);
  /** Uhr bis `end` laufen lassen: Zeitgeber der Reihe nach (Inhalt folgt der Uhr, außer dataNow fest) */
  const run = async (end: number) => {
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > end) break;
      timers.shift();
      srv.now = Math.max(srv.now, t.at);
      t.f();
      await core.idle();
    }
    srv.now = end;
  };
  const views = () => out.filter((m): m is LzViewResult => m.type === 'view');
  /** Inhalt bis „jetzt" abholen (eine Prüfung außer der Reihe), dann ist der Vergleich mit der Referenz fair */
  const sync = async (sym = SYM) => {
    await core.refresh(sym);
    await core.idle();
  };
  return { core, out, timers, run, views, env, sync };
}

const SYM = 'BTCUSDT';
const meta = (sym = SYM, dataStart = T0) => ({
  sym,
  tickRefUnits: 10,
  gridUnits: G,
  dataStart,
  blockDays: 7,
});

function view(over: Partial<LzViewRequest>): LzViewRequest {
  return {
    type: 'view',
    id: 1,
    seq: 1,
    base: 'http://x',
    meta: meta(),
    lb: 7,
    hl: 0,
    from: T0 + 27 * DAY,
    to: T0 + 31 * DAY,
    step: 900_000,
    D: 2000,
    rowLo: 2000,
    rowHi: 4000,
    ...over,
  };
}

/** Referenz: Kern am Stück ab Datenbeginn über dieselben Daten wie der Server (bis pending). */
function reference(srv: RealServer, req: LzViewRequest) {
  const p = { ...defaultParams(req.meta.sym, 10), lookbackDays: req.lb, halfLifeDays: req.hl };
  const k = req.D / G;
  const cols = new Map<number, { side: number; dr: number; q: Float32Array }[]>();
  const to = Math.min(req.to, srv.now);
  const e: LzEngine = new LzEngine(p, {
    sampleStepMs: req.step,
    onSample: (t) => {
      if (t < req.from || t > to) return;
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
  // ein großer Block über alles bis zum offenen Block: gleiche Daten wie die Blöcke
  const a = blockOf(req.meta.dataStart);
  const z = blockOf(srv.now) + 7 * DAY;
  const d = decodeLzInput(srv.body(req.meta.sym, a, z).buf);
  const end = d.meta.coverage.find((c) => c.reason === 'pending')?.from ?? z;
  const n = (end - a) / MIN;
  e.pushMinutes(
    a,
    d.minutes.lo.subarray(0, n),
    d.minutes.hi.subarray(0, n),
    d.minutes.buyQ.subarray(0, n),
    d.minutes.sellQ.subarray(0, n),
  );
  e.pushOi(d.oi.oiTs, d.oi.oi);
  e.process();
  return { cols, e, data: d };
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
  // leere Spalten vor dem ersten Zustand (Datenbeginn) hat nur das Ergebnis
  const keys = [...got.keys()].filter((t) => ref.has(t) || got.get(t)!.length > 0);
  expect(keys).toEqual([...ref.keys()]);
  for (const [t, a] of ref) {
    const b = got.get(t)!;
    const key = (x: { side: number; dr: number }) => x.side * 1e9 + x.dr;
    const sa = [...a].sort((x, y) => key(x) - key(y));
    const sb = [...b].sort((x, y) => key(x) - key(y));
    expect(sb.map(key)).toEqual(sa.map(key));
    for (let i = 0; i < sa.length; i++) expect(Array.from(sb[i]!.q)).toEqual(Array.from(sa[i]!.q));
  }
}

/** Endstück des Ergebnisses = Zustand des Kerns bei processedTo (Raster G). */
function expectTailIsCore(r: LzViewResult, e: LzEngine, req: LzViewRequest) {
  expect(r.processedTo).toBe(e.processedTo);
  const k = req.D / G;
  let i = 0;
  for (const side of [0, 1] as LzSide[]) {
    const lv = e.levels(side, e.processedTo, req.rowLo * k, (req.rowHi + 1) * k - 1);
    for (let j = 0; j < lv.rows.length; j++, i++) {
      expect(r.tailSide[i]).toBe(side);
      expect(r.tailRows[i]).toBe(lv.rows[j]);
      for (let l = 0; l < LZ_NL; l++)
        expect(r.tailQ[i * LZ_NL + l]).toBe(Math.fround(lv.q[j * LZ_NL + l]!));
    }
  }
  expect(i).toBe(r.tailRows.length);
}

const NOW = T0 + 30 * DAY + 7 * 3_600_000 + 2 * MIN;

describe('H1: echte Versionssemantik (Version = Inhalt, ETag/304)', { timeout: 60_000 }, () => {
  it('Zeit läuft, kein neuer Inhalt: 0 Neurechnungen, nur 304', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    srv.dataNow = NOW; // Inhalt steht (keine Minuten, kein OI), die Uhr läuft
    const { core, views, run } = makeCore(srv);
    core.handle(view({}));
    await core.idle();
    expect(views().length).toBe(1);
    const ok0 = srv.ok;
    await run(NOW + 30 * MIN);
    expect(views().length).toBe(1);
    expect(srv.ok - ok0).toBe(0);
    expect(srv.notMod).toBeGreaterThan(0);
    expect(core.session.refreshes).toBeGreaterThan(0);
  });

  it('neuer OI-Punkt: nur das Endstück wird gerechnet (Kern gehalten), Ergebnis = Referenz am Stück', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const { core, views, run, sync } = makeCore(srv);
    const req = view({});
    core.handle(req);
    await core.idle();
    const r1 = views().at(-1)!;
    // 30 min Live: Minuten und OI-Punkte kommen (Verzug 90 s)
    await run(NOW + 30 * MIN);
    await sync();
    const rs = views().slice(1);
    expect(rs.length).toBeGreaterThanOrEqual(4);
    expect(rs.length).toBeLessThanOrEqual(7); // höchstens eine Neurechnung je neuem OI-Punkt
    for (const r of rs) {
      expect(r.stats.continued).toBe(true);
      expect(r.stats.days).toBeLessThan((10 * MIN) / DAY);
    }
    const r = rs.at(-1)!;
    expect(r.processedTo).toBeGreaterThan(r1.processedTo);
    const ref = reference(srv, req);
    expectSameCols(cellsOf(r), ref.cols);
    expectTailIsCore(r, ref.e, req);
    // Prüfpunkte vor dem offenen Block blieben (reines Anhängen verwirft keinen)
    expect(core.checkpointTimes(SYM, 7, 0)).toContain(blockOf(NOW));
  });

  it('OI steht: seltener prüfen (Backoff), keine Neurechnung; neuer Punkt beendet den Backoff', async () => {
    const srv = new RealServer(market(40, 11, NOW - 30 * 3_600_000), NOW);
    const { core, views, run, sync, out } = makeCore(srv);
    core.handle(view({}));
    await core.idle();
    const r0 = views()[0]!;
    await run(NOW + 60 * MIN);
    expect(views().length).toBe(1);
    // ohne Backoff wären es 4 Prüfungen je 5 min (48); so: 4 + 5/10/10/…-min-Abstände
    expect(core.session.refreshes).toBeLessThanOrEqual(10);
    // neue Minuten ohne Neurechnung kommen als Endstück-Nachtrag (Abräumen bleibt vollständig)
    const tails = out.filter((m): m is LzTailUpdate => m.type === 'tail');
    expect(tails.length).toBeGreaterThan(0);
    const lastT = tails.at(-1)!.t;
    expect(lastT[lastT.length - 1]).toBeGreaterThan(r0.tailT[r0.tailT.length - 1]!);
    expect(tails.at(-1)!.from).toBeGreaterThanOrEqual(r0.processedTo);
    // OI kommt wieder (Recorder holt auf): nächste Prüfung findet ihn, die Sicht rechnet weiter
    srv.mk = market(40, 11);
    await run(NOW + 100 * MIN);
    await sync();
    const r = views().at(-1)!;
    expect(views().length).toBeGreaterThan(1);
    expectSameCols(cellsOf(r), reference(srv, view({})).cols);
  });

  it('Nachreview N4: Prüfabstand ohne OI höchstens 10 min, neuer Punkt erscheint danach spätestens 11 min später', async () => {
    const srv = new RealServer(market(40, 11, NOW - 30 * 3_600_000), NOW);
    const { core, views, run } = makeCore(srv);
    core.handle(view({}));
    await core.idle();
    // 3 h Stillstand minutenweise: Zeitpunkte der Prüfungen
    const at: number[] = [];
    for (let t = NOW + MIN; t <= NOW + 180 * MIN; t += MIN) {
      const r = core.session.refreshes;
      await run(t);
      if (core.session.refreshes > r) at.push(t);
    }
    let gap = 0;
    for (let i = 1; i < at.length; i++) gap = Math.max(gap, at[i]! - at[i - 1]!);
    expect(gap).toBeLessThanOrEqual(10 * MIN); // vorher 30 min
    expect(at.length).toBeLessThanOrEqual(4 + 2 + 18); // Backoff wirkt weiter
    const n = views().length;
    srv.mk = market(40, 11); // Recorder holt auf
    const t0 = srv.now;
    let t = t0;
    while (views().length === n && t < t0 + 60 * MIN) {
      t += MIN;
      await run(t);
    }
    expect(views().length).toBeGreaterThan(n);
    expect(t - t0).toBeLessThanOrEqual(11 * MIN);
  });

  it('Nachreview N7: Block vor dem offenen nur am ersten Tag jede Runde, sonst höchstens alle 30 min', async () => {
    for (const [now, every] of [
      [NOW, false],
      [T0 + 28 * DAY + 3 * 3_600_000, true],
    ] as const) {
      const srv = new RealServer(market(40, 11), now);
      srv.dataNow = now; // Inhalt steht
      const { core, run } = makeCore(srv);
      core.handle(view({ from: now - 2 * DAY, to: now + DAY }));
      await core.idle();
      const n0 = srv.calls.length;
      await run(now + 60 * MIN);
      const calls = srv.calls.slice(n0);
      const open = calls.filter((c) => c.from === blockOf(now)).length;
      const prev = calls.filter((c) => c.from === blockOf(now) - 7 * DAY).length;
      expect(open).toBeGreaterThanOrEqual(6);
      if (every) expect(prev).toBe(open);
      else expect(prev).toBeLessThanOrEqual(2);
    }
  });

  it('Blockvergleich: Anhängen ändert ab dem Ende, ein nachgefüllter Punkt davor', () => {
    const srv = new RealServer(market(40, 11), NOW);
    const B = blockOf(NOW);
    const a = decodeLzInput(srv.body(SYM, B, B + 7 * DAY).buf);
    srv.now += 10 * MIN;
    const b = decodeLzInput(srv.body(SYM, B, B + 7 * DAY).buf);
    const d = lzBlockDiff(a, b, B);
    const endA = a.meta.coverage.find((c) => c.reason === 'pending')!.from;
    expect(d.engine).toBeGreaterThanOrEqual(endA - 1);
    expect(d.cover).toBe(Number.POSITIVE_INFINITY);
    // fehlender Punkt (1 % fehlen) wird nachgefüllt: Änderung genau davor
    const mk = srv.mk;
    const t = B + 2 * DAY;
    const hole = Array.from({ length: 300 }, (_, i) => t + i * 5 * MIN).find(
      (x) => !mk.oiT.includes(x),
    )!;
    const c = decodeLzInput(srv.body(SYM, B, B + 7 * DAY).buf);
    const j = mk.oiT.findIndex((x) => x > hole);
    mk.oiT.splice(j, 0, hole);
    mk.oiV.splice(j, 0, 8_000_000);
    const e2 = decodeLzInput(srv.body(SYM, B, B + 7 * DAY).buf);
    expect(lzBlockDiff(c, e2, B).engine).toBe(hole - 1);
  });
});

describe('M1/M3/L2/L8: Läufe, Abbruch, Fehler', { timeout: 60_000 }, () => {
  it('hängender Abruf hält andere Sichten nicht auf; Zeitgrenze → Fehler und Wiederholung', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const { core, views, timers, run } = makeCore(srv);
    srv.hang.add(blockOf(NOW)); // offener Block BTC hängt
    core.handle(view({ id: 1 }));
    const other = new RealServer(market(40, 11), NOW);
    // zweite Sicht (Vergangenheit, andere Blöcke) rechnet trotzdem
    core.handle(view({ id: 2, from: T0 + 16 * DAY, to: T0 + 17 * DAY }));
    await new Promise((r) => setTimeout(r, 20));
    expect(views().some((v) => v.id === 2 && v.error === '')).toBe(true);
    expect(views().some((v) => v.id === 1)).toBe(false);
    void other;
    // Zeitgrenze
    expect(timers.some((t) => t.at === NOW + LZW_FETCH_TIMEOUT_MS)).toBe(true);
    srv.hang.clear();
    await run(NOW + LZW_FETCH_TIMEOUT_MS);
    const e1 = views().filter((v) => v.id === 1);
    expect(e1.at(-1)!.error).toMatch(/Zeitüberschreitung/);
    expect(srv.aborted).toBe(1);
    // Wiederholung nach LZW_RETRY_MS
    await run(NOW + LZW_FETCH_TIMEOUT_MS + LZW_RETRY_MS);
    expect(
      views()
        .filter((v) => v.id === 1)
        .at(-1)!.error,
    ).toBe('');
  });

  it('Symbolwechsel während des Laufs: alter Abruf abgebrochen, nur das neue Symbol antwortet', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const { core, views, run } = makeCore(srv);
    for (let B = blockOf(T0 + 19 * DAY); B <= blockOf(NOW); B += 7 * DAY) srv.hang.add(B);
    core.handle(view({ seq: 1 }));
    await new Promise((r) => setTimeout(r, 5));
    srv.hang.clear();
    core.handle(view({ seq: 2, meta: meta('ETHUSDT') }));
    await core.idle();
    expect(srv.aborted).toBeGreaterThan(0);
    const vs = views();
    expect(vs.length).toBe(1);
    expect(vs[0]!.seq).toBe(2);
    expect(vs[0]!.req.meta.sym).toBe('ETHUSDT');
    // nur ETH wird live geprüft
    const n = srv.calls.length;
    await run(NOW + 6 * MIN);
    expect(srv.calls.slice(n).every((c) => c.sym === 'ETHUSDT')).toBe(true);
  });

  it('Schwenken (gleiches Symbol): laufende Abrufe werden nicht abgebrochen, die neue Sicht hängt sich an', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    srv.dataNow = NOW;
    const { core, views } = makeCore(srv);
    for (let B = blockOf(T0 + 19 * DAY); B <= blockOf(NOW); B += 7 * DAY) srv.hang.add(B);
    core.handle(view({ seq: 1 }));
    await new Promise((r) => setTimeout(r, 5));
    core.handle(view({ seq: 2, from: T0 + 27 * DAY + 3_600_000 }));
    await new Promise((r) => setTimeout(r, 5));
    srv.resume();
    await core.idle();
    expect(srv.aborted).toBe(0);
    // jeder Block genau einmal geholt (geteilt), nur das Ergebnis der neuen Sicht
    const per = new Map<number, number>();
    for (const c of srv.calls) per.set(c.from, (per.get(c.from) ?? 0) + 1);
    for (const v of per.values()) expect(v).toBe(1);
    expect(views().map((v) => v.seq)).toEqual([2]);
  });

  it('Nachreview M1: gleiche Ebene schwenkt weg von hängenden Abrufen – neue Sicht rechnet sofort', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    srv.dataNow = NOW;
    const { core, views, run } = makeCore(srv);
    // Region A (Tag 9–10) braucht die Blöcke T0 und T0+7d: beide hängen und belegen beide Plätze
    srv.hang.add(T0);
    srv.hang.add(T0 + 7 * DAY);
    core.handle(view({ seq: 1, from: T0 + 9 * DAY, to: T0 + 10 * DAY }));
    await new Promise((r) => setTimeout(r, 10));
    expect(srv.calls.map((c) => c.from).sort()).toEqual([T0, T0 + 7 * DAY]);
    // dieselbe Ebene schwenkt auf Tag 27–28 (braucht nur spätere Blöcke)
    core.handle(view({ seq: 2, from: T0 + 27 * DAY, to: T0 + 28 * DAY }));
    await new Promise((r) => setTimeout(r, 100));
    const r2 = views().find((v) => v.seq === 2);
    expect(r2?.error).toBe('');
    expect(views().some((v) => v.seq === 1)).toBe(false);
    expect(srv.calls.some((c) => c.from >= T0 + 14 * DAY)).toBe(true);
    // die überholten Abrufe laufen noch kurz (Übernahme möglich), danach abgebrochen
    expect(srv.aborted).toBe(0);
    await run(NOW + LZW_ORPHAN_HOLD_MS);
    expect(srv.aborted).toBe(2);
    expect(core.stats.blocks).toBeGreaterThan(0);
  });

  it('Nachreview M1: Schwenk zurück übernimmt den gehaltenen Abruf (kein zweiter Abruf)', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    srv.dataNow = NOW;
    const { core, views, run } = makeCore(srv);
    srv.hang.add(T0 + 7 * DAY);
    core.handle(view({ seq: 1, from: T0 + 9 * DAY, to: T0 + 10 * DAY }));
    await new Promise((r) => setTimeout(r, 5));
    core.handle(view({ seq: 2, from: T0 + 27 * DAY, to: T0 + 28 * DAY }));
    await new Promise((r) => setTimeout(r, 50));
    core.handle(view({ seq: 3, from: T0 + 9 * DAY + 3_600_000, to: T0 + 10 * DAY }));
    await new Promise((r) => setTimeout(r, 5));
    srv.resume();
    await core.idle();
    await run(NOW + 2 * LZW_ORPHAN_HOLD_MS);
    expect(srv.aborted).toBe(0);
    expect(srv.calls.filter((c) => c.from === T0 + 7 * DAY).length).toBe(1);
    expect(views().at(-1)!.seq).toBe(3);
    expect(views().at(-1)!.error).toBe('');
  });

  it('release während einer Prüfung, dann wieder view: genau eine Prüfkette (L2)', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const { core, timers, run } = makeCore(srv);
    core.handle(view({}));
    await core.idle();
    expect(timers.length).toBe(1);
    // Prüfung startet, Abruf hängt; währenddessen release und neue Sicht
    srv.hang.add(blockOf(NOW));
    const t = timers.shift()!;
    srv.now = t.at;
    t.f();
    await new Promise((r) => setTimeout(r, 5));
    core.handle({ type: 'release', id: 1 });
    srv.hang.clear();
    core.handle(view({ seq: 2 }));
    await core.idle();
    const watchTimers = () => timers.filter((x) => x.at - srv.now >= 59_000);
    expect(watchTimers().length).toBe(1);
    await run(srv.now + 20 * MIN);
    expect(watchTimers().length).toBe(1);
  });

  it('Split View: zwei Ebenen, ein Symbol – eine Prüfung je Runde, beide rechnen nur das Endstück', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const { core, views, run, sync } = makeCore(srv);
    const a = view({ id: 1 });
    const b = view({
      id: 2,
      from: T0 + 29 * DAY,
      step: 300_000,
      D: 1000,
      rowLo: 4000,
      rowHi: 8000,
    });
    core.handle(a);
    core.handle(b);
    await core.idle();
    expect(views().length).toBe(2);
    const n = srv.calls.length;
    await run(NOW + 6 * MIN);
    // eine Prüfrunde: offener Block + Vorgänger, nicht je Ebene
    const per = new Map<number, number>();
    for (const c of srv.calls.slice(n)) per.set(c.from, (per.get(c.from) ?? 0) + 1);
    for (const v of per.values()) expect(v).toBeLessThanOrEqual(2);
    await sync();
    const ra = views()
      .filter((v) => v.id === 1)
      .at(-1)!;
    const rb = views()
      .filter((v) => v.id === 2)
      .at(-1)!;
    expect(ra.stats.continued && rb.stats.continued).toBe(true);
    expectSameCols(cellsOf(ra), reference(srv, a).cols);
    expectSameCols(cellsOf(rb), reference(srv, b).cols);
  });

  it('422: Fehler ohne Wiederholung, weitere Sichten fragen nicht erneut (L8)', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const { core, views, timers } = makeCore(srv);
    for (let B = T0; B <= NOW; B += 7 * DAY) srv.fail.set(B, 422);
    core.handle(view({}));
    await core.idle();
    expect(views().at(-1)!.error).toMatch(/422/);
    const n = srv.calls.length;
    expect(n).toBeGreaterThan(0);
    core.handle(view({ seq: 2, from: T0 + 26 * DAY }));
    core.handle(view({ seq: 3, from: T0 + 25 * DAY }));
    await core.idle();
    expect(srv.calls.length).toBe(n);
    expect(views().at(-1)!.error).toMatch(/422/);
    expect(timers.filter((t) => t.at === srv.now + LZW_RETRY_MS).length).toBe(0);
  });

  it('503 und Netzfehler: Fehler, Wiederholung nach LZW_RETRY_MS, dann Ergebnis', async () => {
    for (const mode of ['503', 'net'] as const) {
      const srv = new RealServer(market(40, 11), NOW);
      const { core, views, run } = makeCore(srv);
      if (mode === '503') srv.fail.set(blockOf(NOW), 503);
      else srv.netError = true;
      core.handle(view({}));
      await core.idle();
      expect(views().at(-1)!.error).not.toBe('');
      srv.fail.clear();
      srv.netError = false;
      srv.dataNow = NOW;
      await run(NOW + LZW_RETRY_MS);
      const r = views().at(-1)!;
      expect(r.error).toBe('');
      expectSameCols(cellsOf(r), reference(srv, view({})).cols);
    }
  });

  it('Herkunft: Sichten haben Vorrang, eine überholte Anfrage antwortet „überholt"', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    srv.dataNow = NOW;
    const { core, out } = makeCore(srv);
    core.handle(view({}));
    await core.idle();
    const o = (seq: number) => ({
      type: 'origin' as const,
      id: 1,
      seq,
      base: 'http://x',
      meta: meta(),
      lb: 7,
      hl: 0,
      t: T0 + 13 * DAY,
      side: 0 as const,
      rowMin: 4000,
      rowMax: 4001,
    });
    // Herkunft weit vor jedem Prüfpunkt (mehrere Blöcke frisch), die Sicht kommt danach und überholt
    core.handle(o(1));
    core.handle(o(2));
    core.handle(view({ seq: 2, from: T0 + 20 * DAY, to: T0 + 22 * DAY }));
    await core.idle();
    const kinds = out
      .slice(1)
      .map((m) =>
        m.type === 'view' ? 'view' : `o${(m as LzOriginResult).seq}:${(m as LzOriginResult).error}`,
      );
    expect(kinds).toContain('o1:überholt');
    expect(kinds).toContain('o2:');
    expect(kinds.indexOf('view')).toBeLessThan(kinds.indexOf('o2:'));
  });
});

describe('Daten: Blockgrenzen, Abdeckung, Datenbeginn, Verdrängung', { timeout: 60_000 }, () => {
  it('OI endet in einem früheren Block: Endstück über Blockgrenzen, Stand = Kern', async () => {
    const end = blockOf(NOW) - 2 * DAY; // im Block vor dem offenen
    const srv = new RealServer(market(40, 11, end), NOW);
    const { core, views } = makeCore(srv);
    const req = view({ from: T0 + 24 * DAY });
    core.handle(req);
    await core.idle();
    const r = views().at(-1)!;
    expect(r.error).toBe('');
    expect(r.processedTo).toBeLessThanOrEqual(end);
    expect(blockOf(r.processedTo)).toBeLessThan(blockOf(NOW));
    // Endstück: alle Minuten mit Kerze ab processedTo bis jetzt, über die Blockgrenze
    const want: number[] = [];
    for (let t = r.processedTo; t < Math.floor(NOW / MIN) * MIN; t += MIN) {
      const k = (t - T0) / MIN;
      if (srv.mk.b[k]! + srv.mk.s[k]! > 0) want.push(t);
    }
    expect(Array.from(r.tailT)).toEqual(want);
    const ref = reference(srv, req);
    expectSameCols(cellsOf(r), ref.cols);
    expectTailIsCore(r, ref.e, req);
  });

  it('Abdeckung oi_gap und bars_missing: im Ergebnis, Spalten = Referenz', async () => {
    const mk = market(40, 11);
    // OI-Lücke 2 h am Tag 28, fehlende Minuten am Tag 29
    const g0 = T0 + 28 * DAY + 3 * 3_600_000;
    for (let i = mk.oiT.length - 1; i >= 0; i--)
      if (mk.oiT[i]! > g0 && mk.oiT[i]! < g0 + 2 * 3_600_000) {
        mk.oiT.splice(i, 1);
        mk.oiV.splice(i, 1);
      }
    const srv = new RealServer(mk, NOW);
    const m0 = T0 + 29 * DAY + 600 * MIN;
    for (let i = 0; i < 20; i++) srv.missing.add(m0 + i * MIN);
    const { core, views } = makeCore(srv);
    const req = view({});
    core.handle(req);
    await core.idle();
    const r = views().at(-1)!;
    const gap = r.coverage.find((c) => c.reason === 'oi_gap')!;
    expect(gap.from).toBeLessThanOrEqual(g0 + 5 * MIN);
    expect(gap.to).toBeGreaterThanOrEqual(g0 + 2 * 3_600_000 - 5 * MIN);
    expect(r.coverage).toContainEqual({ from: m0, to: m0 + 20 * MIN, reason: 'bars_missing' });
    expectSameCols(cellsOf(r), reference(srv, req).cols);
  });

  it('Datenbeginn mitten im Block: not_available davor, Spalten = Referenz ab Datenbeginn', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const ds = T0 + 3 * DAY + 12 * 3_600_000;
    srv.dataStart = ds;
    const { core, views } = makeCore(srv);
    const req = view({
      meta: meta(SYM, ds),
      from: T0 + 2 * DAY,
      to: T0 + 9 * DAY,
      step: 3_600_000,
    });
    core.handle(req);
    await core.idle();
    const r = views().at(-1)!;
    expect(r.error).toBe('');
    expect(r.coverage[0]).toEqual({ from: req.from - req.step, to: ds, reason: 'not_available' });
    expectSameCols(cellsOf(r), reference(srv, req).cols);
  });

  it('verdrängter nicht finaler Block kommt mit neuer Version: Prüfpunkte dahinter gelten nicht (L3)', async () => {
    const mk = market(40, 11);
    const srv = new RealServer(mk, NOW);
    srv.dataNow = NOW;
    const { core, views } = makeCore(srv);
    core.handle(view({ from: T0 + 22 * DAY, to: T0 + 23 * DAY }));
    await core.idle();
    const B = blockOf(T0 + 15 * DAY); // nicht final (jünger als 30 Tage)
    expect(core.checkpointTimes(SYM, 7, 0)).toContain(B + 7 * DAY);
    // Block verdrängt (LRU), am Server wird ein Loch gefüllt (neuer Inhalt, neue Version)
    (core as unknown as { blocks: Map<string, unknown> }).blocks.delete(`${SYM}|${B}|7`);
    const hole = Array.from({ length: 2000 }, (_, i) => B + 3 * DAY + i * 5 * MIN).find(
      (x) => !mk.oiT.includes(x),
    )!;
    const j = mk.oiT.findIndex((x) => x > hole);
    mk.oiT.splice(j, 0, hole);
    mk.oiV.splice(j, 0, 7_900_000);
    // eine frühere Sicht lädt B neu (aus dem Browser-Cache: Revalidierung → neue Version)
    core.handle(view({ seq: 2, from: T0 + 15 * DAY, to: T0 + 16 * DAY }));
    await core.idle();
    expect(core.checkpointTimes(SYM, 7, 0)).not.toContain(B + 14 * DAY);
    // die Sicht danach rechnet mit dem neuen Inhalt (nicht aus einem veralteten Prüfpunkt)
    const req = view({ seq: 3, from: T0 + 22 * DAY, to: T0 + 23 * DAY });
    core.handle(req);
    await core.idle();
    const r = views().at(-1)!;
    expect(r.seq).toBe(3);
    expectSameCols(cellsOf(r), reference(srv, req).cols);
  });

  it('Abräum-Ereignisse nur auf Wunsch (L7)', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    srv.dataNow = NOW;
    const { core, views } = makeCore(srv);
    core.handle(view({}));
    await core.idle();
    expect(views().at(-1)!.evT.length).toBe(0);
    core.handle(view({ seq: 2, events: true }));
    await core.idle();
    expect(views().at(-1)!.evT.length).toBeGreaterThan(0);
  });
});

describe('M2: Abfragen über den Hub (Begrenzer im Hauptthread)', () => {
  it('Worker fragt über Nachrichten, der Hub ruft fetchFn (dringend/Hintergrund) und überträgt den Puffer', async () => {
    const srv = new RealServer(market(20, 5), T0 + 12 * DAY);
    const bf = browserFetch(srv);
    const seen: { url: string; urgent: boolean }[] = [];
    // Worker-Attrappe: der Kern läuft „im Worker" (eigene Nachrichten), fetch über postMessage
    let toMain: ((m: unknown) => void) | null = null;
    const fake = {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      postMessage(m: unknown, tr?: Transferable[]) {
        void tr;
        const msg = m as { type: string };
        if (msg.type === 'fetched') onFetched(msg as never);
        else core.handle(msg as never);
      },
      terminate() {},
    };
    const pending = new Map<number, (r: Response) => void>();
    let rid = 0;
    const onFetched = (m: { rid: number; status: number; body: ArrayBuffer | null }) =>
      pending.get(m.rid)?.(new Response(m.body, { status: m.status }));
    const core = new LzWorkerCore({
      fetch: (url, init) =>
        new Promise((res) => {
          const id = ++rid;
          pending.set(id, res);
          toMain!({ type: 'fetch', rid: id, url, cache: init.cache, urgent: init.urgent });
        }),
      now: () => srv.now,
      perf: () => 0,
      setTimer: () => 0,
      clearTimer: () => {},
      post: (m) => toMain!(m),
    });
    const hub = new LiqZoneHub(
      () => fake as never,
      undefined,
      (url, init) => {
        seen.push({ url, urgent: init.urgent });
        return bf(url, init);
      },
    );
    const got: LzViewResult[] = [];
    toMain = (m) => fake.onmessage!({ data: m } as MessageEvent);
    const id = hub.register((r) => {
      if (r.type === 'view') got.push(r);
    });
    hub.view({ ...view({ id, from: T0 + 9 * DAY, to: T0 + 10 * DAY }), id, seq: 1 } as never);
    for (let i = 0; i < 50 && got.length === 0; i++) await new Promise((r) => setTimeout(r, 2));
    expect(got.length).toBe(1);
    expect(got[0]!.error).toBe('');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((s) => s.urgent)).toBe(true);
    hub.destroy();
  });
});

describe('Nachreview N5: Vorrang der Sichten bei den Worker-Plätzen und im Begrenzer', () => {
  /** Abrufe von Hand beantworten */
  function manual(srv: RealServer) {
    const bf = browserFetch(srv);
    const started: { url: string; init: LzFetchInit; go: () => void }[] = [];
    const core = new LzWorkerCore({
      fetch: (url, init) =>
        new Promise<Response>((res, rej) => {
          const s = { url, init, go: () => void bf(url, init).then(res, rej) };
          started.push(s);
          init.signal.addEventListener('abort', () =>
            rej(new DOMException('Aborted', 'AbortError')),
          );
        }),
      now: () => srv.now,
      perf: () => 0,
      setTimer: () => 0,
      clearTimer: () => {},
      post: () => {},
    });
    return { core, started };
  }
  const from = (u: string) => Number(new URL(u).searchParams.get('from'));

  it('freier Platz geht an die Sicht, nicht an die ältere Hintergrund-Prüfung', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const { core, started } = manual(srv);
    const m = meta();
    const bg = { revalidate: true, urgent: false };
    const p1 = core.block(m, 'http://x', T0, bg);
    const p2 = core.block(m, 'http://x', T0 + 7 * DAY, bg);
    const p3 = core.block(m, 'http://x', T0 + 14 * DAY, bg); // wartet (älter)
    await new Promise((r) => setTimeout(r, 0));
    const p4 = core.block(m, 'http://x', T0 + 21 * DAY, { urgent: true }); // Sicht (jünger)
    await new Promise((r) => setTimeout(r, 0));
    expect(started.map((s) => from(s.url))).toEqual([T0, T0 + 7 * DAY]);
    started[0]!.go();
    await p1;
    await new Promise((r) => setTimeout(r, 0));
    expect(from(started[2]!.url)).toBe(T0 + 21 * DAY);
    expect(started[2]!.init.urgent).toBe(true);
    for (const s of started.slice(1)) s.go();
    await Promise.all([p2, p4]);
    await new Promise((r) => setTimeout(r, 0));
    started.at(-1)!.go();
    await p3;
  });

  it('Sicht hängt sich an eine laufende Prüfung: urgentLater wird erfüllt', async () => {
    const srv = new RealServer(market(40, 11), NOW);
    const { core, started } = manual(srv);
    const m = meta();
    const p1 = core.block(m, 'http://x', T0, { revalidate: true, urgent: false });
    await new Promise((r) => setTimeout(r, 0));
    expect(started[0]!.init.urgent).toBe(false);
    let raised = false;
    void started[0]!.init.urgentLater!.then(() => (raised = true));
    const p2 = core.block(m, 'http://x', T0, { revalidate: true, urgent: true });
    await new Promise((r) => setTimeout(r, 0));
    expect(raised).toBe(true);
    expect(started.length).toBe(1);
    started[0]!.go();
    expect(await p2).toBe(await p1);
  });

  it('Hub: angehobene Prüfung überholt im Begrenzer eine jüngere dringende Abfrage, eine Netzabfrage', async () => {
    const net: { url: string; go: () => void }[] = [];
    const lim = new FetchLimiter({
      capacity: () => 1,
      isActive: () => true,
      now: () => 0,
      later: (f) => f(),
      fetchFn: (url, init) =>
        new Promise<Response>((res, rej) => {
          net.push({ url, go: () => res(new Response('x')) });
          init.signal?.addEventListener('abort', () =>
            rej(new DOMException('Aborted', 'AbortError')),
          );
        }),
    });
    const ff = (u: string, i: { cache: RequestCache; signal: AbortSignal; urgent: boolean }) =>
      lim.fetch(u, { signal: i.signal, cache: i.cache }, { panel: null, urgent: i.urgent });
    const ac = () => new AbortController().signal;
    const busy = ff('http://x/busy', { cache: 'default', signal: ac(), urgent: true });
    let up!: () => void;
    const later = new Promise<void>((r) => (up = r));
    let ups = 0;
    const bg = lzFetchUpgrading(
      ff,
      'http://x/bg',
      { cache: 'no-cache', signal: ac(), urgent: false },
      later,
      () => ups++,
    );
    const other = ff('http://x/other', { cache: 'default', signal: ac(), urgent: true });
    up();
    await new Promise((r) => setTimeout(r, 0));
    expect(ups).toBe(1);
    net[0]!.go();
    await busy;
    await new Promise((r) => setTimeout(r, 0));
    // ohne Anhebung käme „other" (dringend) vor „bg" (Hintergrund)
    expect(net.map((n) => n.url)).toEqual(['http://x/busy', 'http://x/bg']);
    net[1]!.go();
    expect(await (await bg).text()).toBe('x');
    await new Promise((r) => setTimeout(r, 0));
    net[2]!.go();
    await other;
    expect(net.length).toBe(3);
  });
});
