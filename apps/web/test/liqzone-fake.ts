// Fake-Server der Liquidationszonen-Eingaben für die Worker-Tests und Messungen: Versionssemantik der API
// (ETag/304, OI-Verzug, Abdeckung, nicht final innerhalb von 30 Tagen) und nachgebildeter Browser-Cache
// (final: max-age, sonst bedingte Anfrage). Dazu die Referenz „Kern am Stück" und Vergleiche.
import { expect } from 'vitest';
import {
  decodeLzInput,
  defaultParams,
  encodeLzInput,
  LZ_DAY_MS,
  LZ_NL,
  LzEngine,
  type LzCoverageSpan,
  type LzSide,
} from '@orderflow/core/browser';
import { blockOf } from '../src/lib/liqzone/model.ts';
import { LzWorkerCore, type LzWorkerEnv } from '../src/lib/liqzone/worker-core.ts';
import type { LzFromWorker, LzViewRequest, LzViewResult } from '../src/lib/liqzone/protocol.ts';

export const MIN = 60_000;
export const DAY = LZ_DAY_MS;
export const G = 1000;
export const T0 = Date.UTC(2026, 5, 4); // Blockgrenze (7-Tage-Blöcke ab der Epoche)
export const OI_LAG = 90_000;

export interface Market {
  n: number;
  lo: Int32Array;
  hi: Int32Array;
  b: Float64Array;
  s: Float64Array;
  oiT: number[];
  oiV: number[];
}

export function market(days: number, seed: number, oiEnd = Infinity): Market {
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
export function fnv(parts: ArrayBufferView[], extra: string): string {
  let h = 0x811c9dc5;
  for (const p of parts) {
    const u = new Uint8Array(p.buffer, p.byteOffset, p.byteLength);
    for (let i = 0; i < u.length; i++) h = Math.imul(h ^ u[i]!, 0x01000193);
  }
  for (let i = 0; i < extra.length; i++) h = Math.imul(h ^ extra.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

export const REASONS = [
  'ok',
  'oi_interp',
  'oi_gap',
  'bars_missing',
  'pending',
  'not_available',
] as const;

/**
 * Server wie die API: Minuten bis „jetzt" (Inhaltszeit `dataNow`), OI mit Verzug, pending ab
 * min(committed, jüngster OI-Punkt), oi_gap/oi_interp nach Punktabstand, bars_missing (genullt),
 * not_available vor dem Datenbeginn; nicht final innerhalb von 30 Tagen; Version = Inhalt.
 */
export class RealServer {
  mk: Market;
  /** Uhr (für final) */
  now: number;
  /** Inhaltszeit: so weit sind Minuten und OI „angekommen" (null = wie now) */
  dataNow: number | null = null;
  dataStart = T0;
  missing = new Set<number>();
  ok = 0;
  notMod = 0;
  /** übertragene Bytes (200) */
  bytes = 0;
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
    this.bytes += b.buf.byteLength;
    return { status: 200, etag: b.version, final: b.final, body: b.buf };
  }
}

/** Browser-HTTP-Cache: final → max-age (ohne Anfrage), sonst bedingte Anfrage */
export function browserFetch(srv: RealServer) {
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

export function makeCore(srv: RealServer) {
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

export const SYM = 'BTCUSDT';
export const meta = (sym = SYM, dataStart = T0) => ({
  sym,
  tickRefUnits: 10,
  gridUnits: G,
  dataStart,
  blockDays: 7,
});

export function view(over: Partial<LzViewRequest>): LzViewRequest {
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
export function reference(srv: RealServer, req: LzViewRequest) {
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

export function cellsOf(r: LzViewResult) {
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

export function expectSameCols(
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
export function expectTailIsCore(r: LzViewResult, e: LzEngine, req: LzViewRequest) {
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

export const NOW = T0 + 30 * DAY + 7 * 3_600_000 + 2 * MIN;
