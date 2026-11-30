// Messungen zu Etappe B2b (geschätzte Liquidationszonen, KONZEPT §13.13) auf ECHTEN Daten in einer
// Wegwerf-DB – nie auf der Entwicklungsdatenbank (Port 54320 wird abgelehnt). Erwartet eine migrierte DB
// mit bar_1m (Importer `import`) und oi_5m (Importer `oi`) aus OF_DB_* (Admin-Rolle); legt eine Testrolle
// als Spiegel von of_api an und entfernt sie am Ende.
//   BENCH_LZ_FROM / BENCH_LZ_TO   Bereich der API-Messung (UTC-Tage, Daten in bar_1m)
//   BENCH_LZ_KLINES=<data-dir>    zusätzlich Kernmessung über 180 Tage mit Minuten aus den Binance-1m-Klines
//                                 (futures/um/daily/klines, Taker-Kauf = taker_buy_volume) statt bar_1m
//   BENCH_LZ_K_FROM / _K_TO       Bereich dieser Kernmessung
//   BENCH_LZ_SYMS=BTCUSDT,…       nur diese Symbole
// Ausgabe: JSON-Zeilen je Messung (stdout).
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { brotliCompressSync, constants as zc, gzipSync } from 'node:zlib';
import {
  decodeLzInput,
  defaultParams,
  LZ_DEFAULT_WEIGHTS,
  LZ_NL,
  LzColumnRecorder,
  LzEngine,
  parseConfig,
  weightSum,
  type LzParams,
} from '@orderflow/core';
import { connect } from '@orderflow/db';
import { parseApiConfig } from '../src/config.ts';
import { startApi } from '../src/main.ts';
import { mirrorApiRole } from '../test/api-role.ts';

const DAY = 86_400_000;
const MIN = 60_000;
const H = 3_600_000;
const out = (o: Record<string, unknown>) => console.log(JSON.stringify(o));
const dayMs = (s: string) => Date.parse(`${s}T00:00:00Z`);

const base = parseConfig(process.env).db;
if (base.port === 54320 || !process.env.OF_DB_PORT)
  throw new Error('nur gegen eine Wegwerf-DB laufen lassen (eigener Port)');
const sql = connect(base);
const role = 'of_api_bench_lz';
const pw = randomBytes(12).toString('hex');
await mirrorApiRole(sql, role, pw);
const api = await startApi(
  {
    ...parseApiConfig({
      ...process.env,
      OF_API_DB_USER: role,
      OF_API_DB_PASSWORD: pw,
    }),
    port: 0,
    adminPort: 0,
    pollMs: 1000,
  },
  { logger: false },
);

interface Sym {
  symId: number;
  name: string;
  priceDecimals: number;
  qtyDecimals: number;
  tickRefUnits: number;
}
const syms = (
  await sql<
    {
      sym_id: number;
      name: string;
      price_decimals: number;
      qty_decimals: number;
      tick_ref_units: number;
    }[]
  >`SELECT sym_id, name, price_decimals, qty_decimals, tick_ref_units FROM symbol ORDER BY sym_id`
)
  .filter(
    (r) => !process.env.BENCH_LZ_SYMS || process.env.BENCH_LZ_SYMS.split(',').includes(r.name),
  )
  .map((r): Sym => ({
    symId: r.sym_id,
    name: r.name,
    priceDecimals: r.price_decimals,
    qtyDecimals: r.qty_decimals,
    tickRefUnits: r.tick_ref_units,
  }));

interface Input {
  t0: number;
  lo: Int32Array;
  hi: Int32Array;
  buy: Float64Array;
  sell: Float64Array;
  oiT: number[];
  oiV: number[];
}

try {
  const from = dayMs(process.env.BENCH_LZ_FROM ?? '2026-08-01');
  const to = dayMs(process.env.BENCH_LZ_TO ?? '2026-11-01');
  for (const s of syms) {
    // --- API: 7-Tage-Blöcke (kalt: erster Abruf ohne Server-Cache; warm: zweiter Abruf aus dem Cache)
    const parts: Input[] = [];
    for (let a = from; a < to; a += 7 * DAY) {
      const b = Math.min(to, a + 7 * DAY);
      const u = `${api.url}/api/v1/liqzones/input?sym=${s.name}&from=${a}&to=${b}`;
      const t0 = performance.now();
      const res = await fetch(u);
      const buf = new Uint8Array(await res.arrayBuffer());
      const ms = performance.now() - t0;
      const t1 = performance.now();
      const res2 = await fetch(u, { headers: { 'accept-encoding': 'gzip' } });
      const gz = new Uint8Array(await res2.arrayBuffer());
      const ms2 = performance.now() - t1;
      const d = decodeLzInput(buf);
      const br5 = brotliCompressSync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: 5 } }).length;
      const br11 = brotliCompressSync(buf, { params: { [zc.BROTLI_PARAM_QUALITY]: 11 } }).length;
      out({
        m: 'api',
        sym: s.name,
        from: new Date(a).toISOString().slice(0, 10),
        days: (b - a) / DAY,
        status: res.status,
        final: d.meta.final,
        raw: buf.length,
        gzip6: gzipSync(buf, { level: 6 }).length,
        servedGzip: res2.headers.get('content-encoding') === 'gzip' && gz.length === buf.length,
        br5,
        br11,
        msCold: Math.round(ms * 10) / 10,
        msWarm: Math.round(ms2 * 10) / 10,
        coverage: d.meta.coverage
          .filter((c) => c.reason !== null)
          .map((c) => [c.reason, (c.to - c.from) / MIN]),
        oiPoints: d.header.m,
      });
      parts.push({
        t0: a,
        lo: d.minutes.lo,
        hi: d.minutes.hi,
        buy: d.minutes.buyQ,
        sell: d.minutes.sellQ,
        oiT: [...d.oi.oiTs],
        oiV: [...d.oi.oi],
      });
    }
    const inp = concat(parts);
    // --- Kern auf bar_1m (DB): 30 und 60 Tage Rechenumfang, Varianten
    const p0 = defaultParams(s.name, s.tickRefUnits);
    for (const [days, over] of [
      [30, {}],
      [60, {}],
      [60, { sharp: true }],
      [60, { halfLifeDays: 3 }],
    ] as [number, Partial<LzParams>][])
      measureCore(s, 'bar_1m', slice(inp, inp.t0, inp.t0 + days * DAY), { ...p0, ...over });
    analyse(s, 'bar_1m', inp, p0);
    columnsMeasure(s, 'bar_1m', inp, p0);
    // --- Kern auf Klines (optional): 180 Tage
    const kdir = process.env.BENCH_LZ_KLINES;
    if (kdir) {
      const kf = dayMs(process.env.BENCH_LZ_K_FROM ?? '2026-05-01');
      const kt = dayMs(process.env.BENCH_LZ_K_TO ?? '2026-11-27');
      const k = await klineInput(s, kdir, kf, kt);
      compareKlines(s, k, inp);
      for (const [days, over] of [
        [30, {}],
        [180, {}],
        [180, { lookbackDays: 180 }],
        [180, { sharp: true }],
      ] as [number, Partial<LzParams>][])
        measureCore(s, 'klines', slice(k, kt - days * DAY, kt), { ...p0, ...over });
      independence(s, k, p0, 20);
      independence(s, k, { ...p0, halfLifeDays: 7, lookbackDays: 30 }, 20);
      analyse(s, 'klines', k, p0);
      columnsMeasure(s, 'klines', k, p0);
    }
  }
} finally {
  await api.close();
  await sql.unsafe(`DROP OWNED BY ${role}`);
  await sql.unsafe(`DROP ROLE IF EXISTS ${role}`);
  await sql.end();
}

function concat(ps: Input[]): Input {
  const n = ps.reduce((a, p) => a + p.lo.length, 0);
  const r: Input = {
    t0: ps[0]!.t0,
    lo: new Int32Array(n),
    hi: new Int32Array(n),
    buy: new Float64Array(n),
    sell: new Float64Array(n),
    oiT: [],
    oiV: [],
  };
  let o = 0;
  for (const p of ps) {
    r.lo.set(p.lo, o);
    r.hi.set(p.hi, o);
    r.buy.set(p.buy, o);
    r.sell.set(p.sell, o);
    o += p.lo.length;
    p.oiT.forEach((t, i) => {
      if (r.oiT.length && r.oiT[r.oiT.length - 1]! >= t) return;
      r.oiT.push(t);
      r.oiV.push(p.oiV[i]!);
    });
  }
  return r;
}

function slice(x: Input, a: number, b: number): Input {
  const i0 = (a - x.t0) / MIN;
  const i1 = (b - x.t0) / MIN;
  const keep = x.oiT.map((t, i) => [t, x.oiV[i]!] as const).filter(([t]) => t >= a && t <= b);
  return {
    t0: a,
    lo: x.lo.subarray(i0, i1),
    hi: x.hi.subarray(i0, i1),
    buy: x.buy.subarray(i0, i1),
    sell: x.sell.subarray(i0, i1),
    oiT: keep.map((k) => k[0]),
    oiV: keep.map((k) => k[1]),
  };
}

function gc(): void {
  (globalThis as { gc?: () => void }).gc?.();
}

function measureCore(s: Sym, src: string, x: Input, p: LzParams): void {
  gc();
  const h0 = process.memoryUsage().heapUsed;
  const t0 = performance.now();
  const e = new LzEngine(p, { events: false });
  e.pushMinutes(x.t0, x.lo, x.hi, x.buy, x.sell);
  e.pushOi(x.oiT, x.oiV);
  e.process();
  const ms = performance.now() - t0;
  const h1 = process.memoryUsage().heapUsed;
  const t1 = performance.now();
  const l = e.levels(0);
  const sh = e.levels(1);
  const readMs = performance.now() - t1;
  gc();
  const h2 = process.memoryUsage().heapUsed;
  out({
    m: 'core',
    sym: s.name,
    src,
    days: x.lo.length / 1440,
    W: p.lookbackDays,
    sharp: p.sharp,
    halfLife: p.halfLifeDays,
    ms: Math.round(ms),
    readMs: Math.round(readMs * 10) / 10,
    heapDeltaMB: Math.round(((h1 - h0) / 1e6) * 10) / 10,
    heapRetainedMB: Math.round(((h2 - h0) / 1e6) * 10) / 10,
    rssMB: Math.round(process.memoryUsage().rss / 1e6),
    fields: e.fieldCount,
    stateMB: Math.round((e.stateBytes / 1e6) * 10) / 10,
    openRows: [l.rows.length, sh.rows.length],
    stats: e.stats,
  });
}

/** Zeitreihe: offene Zeilen, „erklärt", Bänder-Datenmenge, Abräum-Ereignisse, stärkste Zonen. */
function analyse(s: Sym, src: string, x: Input, p: LzParams): void {
  const g = LZ_DEFAULT_WEIGHTS;
  const G = p.gridUnits;
  const rows: number[][] = [[], []];
  const expl: number[][] = [[], []];
  const explDay = new Map<number, [number, number]>();
  let colBytesH = 0;
  let cols = 0;
  const dist: number[][] = [[], []];
  const hit7: number[] = [0, 0, 0, 0];
  const pending: { side: number; row: number; t: number }[] = [];
  let lastClose = 0;
  const e: LzEngine = new LzEngine(p, {
    sampleStepMs: H,
    onSample: (t) => {
      if (t < x.t0 + p.lookbackDays * DAY) return; // Einschwingen
      const oi = e.oi ?? 0;
      for (const side of [0, 1] as const) {
        const w = e.weighted(side, g, t);
        let n = 0;
        let bestRow = 0;
        let best = 0;
        for (let i = 0; i < w.rows.length; i++)
          if (w.w[i]! > 0) {
            n++;
            if (w.w[i]! > best) {
              best = w.w[i]!;
              bestRow = w.rows[i]!;
            }
          }
        rows[side]!.push(n);
        colBytesH += n * 8;
        const ex = weightSum(e.openByLevel(side, t), g) / oi;
        expl[side]!.push(ex);
        if (t % DAY === 0) {
          const d = explDay.get(t) ?? [0, 0];
          d[side] = ex;
          explDay.set(t, d);
          if (best > 0 && lastClose > 0) {
            dist[side]!.push((((bestRow + 0.5) * G) / lastClose - 1) * 100);
            pending.push({ side, row: bestRow, t });
          }
        }
      }
      cols++;
    },
  });
  // Abräumen der stärksten Zone innerhalb von 7 Tagen (aus den Minuten selbst geprüft)
  const step = 1440;
  for (let i = 0; i < x.lo.length; i += step) {
    const j = Math.min(x.lo.length, i + step);
    e.pushMinutes(
      x.t0 + i * MIN,
      x.lo.subarray(i, j),
      x.hi.subarray(i, j),
      x.buy.subarray(i, j),
      x.sell.subarray(i, j),
    );
    e.pushOi(
      x.oiT.filter((t) => t >= x.t0 + i * MIN && t <= x.t0 + j * MIN),
      x.oiV.filter((_, k) => x.oiT[k]! >= x.t0 + i * MIN && x.oiT[k]! <= x.t0 + j * MIN),
    );
    for (let k = j - 1; k >= i; k--)
      if (x.buy[k]! + x.sell[k]! > 0) {
        lastClose = (x.lo[k]! + x.hi[k]!) / 2;
        break;
      }
    e.process();
  }
  for (const z of pending) {
    const i0 = (z.t - x.t0) / MIN;
    const i1 = Math.min(x.lo.length, i0 + 7 * 1440);
    let hit = false;
    for (let i = i0; i < i1 && !hit; i++) {
      if (x.buy[i]! + x.sell[i]! === 0) continue;
      if (z.side === 0 ? Math.floor(x.lo[i]! / G) <= z.row : Math.floor(x.hi[i]! / G) >= z.row)
        hit = true;
    }
    hit7[z.side * 2] = hit7[z.side * 2]! + (hit ? 1 : 0);
    hit7[z.side * 2 + 1] = hit7[z.side * 2 + 1]! + 1;
  }
  const ev = e.takeEvents();
  const q = (a: number[], f: number) => {
    const v = [...a].sort((u, w) => u - w);
    return v.length
      ? Math.round(v[Math.min(v.length - 1, Math.floor(f * v.length))]! * 1000) / 1000
      : null;
  };
  const days = (x.lo.length - p.lookbackDays * 1440) / 1440;
  let evW = 0;
  for (let i = 0; i < ev.t.length; i++) {
    let w = 0;
    for (let l = 0; l < LZ_NL; l++) w += g[l]! * ev.q[i * LZ_NL + l]!;
    if (w > 0) evW++;
  }
  out({
    m: 'analyse',
    sym: s.name,
    src,
    days: x.lo.length / 1440,
    afterWarmupDays: days,
    openRowsLong: { p50: q(rows[0]!, 0.5), p95: q(rows[0]!, 0.95), max: q(rows[0]!, 1) },
    openRowsShort: { p50: q(rows[1]!, 0.5), p95: q(rows[1]!, 0.95), max: q(rows[1]!, 1) },
    explainedLong: { p05: q(expl[0]!, 0.05), p50: q(expl[0]!, 0.5), p95: q(expl[0]!, 0.95) },
    explainedShort: { p05: q(expl[1]!, 0.05), p50: q(expl[1]!, 0.5), p95: q(expl[1]!, 0.95) },
    explainedDaily: [...explDay.entries()]
      .filter((_, i) => i % 7 === 0)
      .map(([t, v]) => [
        new Date(t).toISOString().slice(0, 10),
        Math.round(v[0] * 1000) / 1000,
        Math.round(v[1] * 1000) / 1000,
      ]),
    columnSeriesHourlyMBPerDay: Math.round(((colBytesH / cols) * 24) / 1e4) / 100,
    clearEventsPerDay: Math.round(ev.t.length / (x.lo.length / 1440)),
    clearEventsWeightedPerDay: Math.round(evW / (x.lo.length / 1440)),
    strongestLongDistPct: { p10: q(dist[0]!, 0.1), p50: q(dist[0]!, 0.5), p90: q(dist[0]!, 0.9) },
    strongestShortDistPct: { p10: q(dist[1]!, 0.1), p50: q(dist[1]!, 0.5), p90: q(dist[1]!, 0.9) },
    strongestHitWithin7d: { long: `${hit7[0]}/${hit7[1]}`, short: `${hit7[2]}/${hit7[3]}` },
  });
}

/**
 * Heatmap-Spalten für ein Chart: (a) 5-min-Spalten, Zeilen ±5 % um den Kurs der Spalte, (b) 1-h-Spalten
 * ohne Fenster. Zeit für Kern + Spalten über den ganzen Bereich, Größe je Tag (Int32 Zeile + Float32 Menge).
 */
function columnsMeasure(s: Sym, src: string, x: Input, p: LzParams): void {
  for (const [stepMs, pct] of [
    [5 * MIN, 5],
    [15 * MIN, 5],
    [H, 0],
  ] as const) {
    let price = 0;
    const G = p.gridUnits;
    const rec = new LzColumnRecorder(
      LZ_DEFAULT_WEIGHTS,
      pct > 0
        ? () => [
            Math.floor((price * (1 - pct / 100)) / G),
            Math.floor((price * (1 + pct / 100)) / G),
          ]
        : null,
    );
    const t0 = performance.now();
    const e: LzEngine = new LzEngine(p, {
      events: false,
      sampleStepMs: stepMs,
      onSample: (t) => {
        const i = (t - x.t0) / MIN - 1;
        for (let k = i; k >= 0; k--)
          if (x.buy[k]! + x.sell[k]! > 0) {
            price = (x.lo[k]! + x.hi[k]!) / 2;
            break;
          }
        rec.sample(e, t);
      },
    });
    e.pushMinutes(x.t0, x.lo, x.hi, x.buy, x.sell);
    e.pushOi(x.oiT, x.oiV);
    e.process();
    const ms = performance.now() - t0;
    const c = rec.take();
    const days = x.lo.length / 1440;
    out({
      m: 'columns',
      sym: s.name,
      src,
      days,
      stepMin: stepMs / MIN,
      windowPct: pct || null,
      ms: Math.round(ms),
      columns: c.t.length,
      cells: c.rows.length,
      cellsPerColumn: Math.round(c.rows.length / c.t.length),
      MBPerDay: Math.round(((c.rows.length * 8 + c.t.length * 24) / days / 1e6) * 100) / 100,
    });
  }
}

/** Bitgleichheit bei Rechenbeginn S und S + shift Tage, verglichen ab S + shift + W + 1 Tage. */
function independence(s: Sym, x: Input, p: LzParams, shift: number): void {
  const snaps = (start: number) => {
    const m = new Map<number, Buffer>();
    const y = slice(x, start, x.t0 + x.lo.length * MIN);
    const e: LzEngine = new LzEngine(p, {
      events: false,
      sampleStepMs: H,
      onSample: (t) => {
        const a = e.levels(0, t);
        const b = e.levels(1, t);
        m.set(
          t,
          Buffer.concat([
            Buffer.from(a.rows.buffer),
            Buffer.from(a.q.buffer),
            Buffer.from(b.rows.buffer),
            Buffer.from(b.q.buffer),
          ]),
        );
      },
    });
    e.pushMinutes(y.t0, y.lo, y.hi, y.buy, y.sell);
    e.pushOi(y.oiT, y.oiV);
    e.process();
    return m;
  };
  const A = snaps(x.t0);
  const B = snaps(x.t0 + shift * DAY);
  const from = x.t0 + (shift + p.lookbackDays + 1) * DAY;
  let same = 0;
  let diff = 0;
  let early = 0;
  for (const [t, a] of A) {
    const b = B.get(t);
    if (!b) continue;
    if (t < from) {
      if (!a.equals(b)) early++;
      continue;
    }
    if (a.equals(b)) same++;
    else diff++;
  }
  out({
    m: 'independence',
    sym: s.name,
    W: p.lookbackDays,
    halfLife: p.halfLifeDays,
    shiftDays: shift,
    same,
    diff,
    differentBeforeLimit: early,
  });
}

function units(v: string, dec: number): number {
  const [i, f = ''] = v.split('.');
  if (f.length > dec && /[1-9]/.test(f.slice(dec)))
    throw new Error(`mehr Stellen als ${dec}: ${v}`);
  return Number(i) * 10 ** dec + Number((f + '0'.repeat(dec)).slice(0, dec));
}

async function klineInput(s: Sym, dir: string, a: number, b: number): Promise<Input> {
  const n = (b - a) / MIN;
  const r: Input = {
    t0: a,
    lo: new Int32Array(n),
    hi: new Int32Array(n),
    buy: new Float64Array(n),
    sell: new Float64Array(n),
    oiT: [],
    oiV: [],
  };
  for (let d = a; d < b; d += DAY) {
    const day = new Date(d).toISOString().slice(0, 10);
    const f = join(
      dir,
      'raw/binance-vision/futures/um/daily/klines',
      s.name,
      '1m',
      `${s.name}-1m-${day}.zip`,
    );
    if (!existsSync(f)) throw new Error(`fehlt: ${f}`);
    const csv = execFileSync('unzip', ['-p', f], { maxBuffer: 1 << 26 }).toString('utf8');
    for (const line of csv.split('\n')) {
      const c = line.split(',');
      if (c.length < 10 || !/^\d+$/.test(c[0]!)) continue;
      const t = Number(c[0]);
      const i = (t - a) / MIN;
      if (i < 0 || i >= n) continue;
      const vol = units(c[5]!, s.qtyDecimals);
      const tb = units(c[9]!, s.qtyDecimals);
      if (vol === 0) continue;
      r.lo[i] = units(c[3]!, s.priceDecimals);
      r.hi[i] = units(c[2]!, s.priceDecimals);
      r.buy[i] = tb;
      r.sell[i] = vol - tb;
    }
  }
  for (const row of await sql<{ t: string; oi: string }[]>`
      SELECT (extract(epoch FROM ts) * 1000)::int8 AS t, oi FROM oi_5m
       WHERE sym_id = ${s.symId} AND ts >= ${new Date(a)} AND ts <= ${new Date(b)} ORDER BY ts`) {
    r.oiT.push(Number(row.t));
    r.oiV.push(Number(row.oi));
  }
  return r;
}

/** Klines gegen bar_1m auf den überlappenden Minuten. */
function compareKlines(s: Sym, k: Input, b: Input): void {
  let both = 0;
  let same = 0;
  let sameLoHi = 0;
  let onlyK = 0;
  let onlyB = 0;
  const a = Math.max(k.t0, b.t0);
  const e = Math.min(k.t0 + k.lo.length * MIN, b.t0 + b.lo.length * MIN);
  for (let t = a; t < e; t += MIN) {
    const i = (t - k.t0) / MIN;
    const j = (t - b.t0) / MIN;
    const vk = k.buy[i]! + k.sell[i]! > 0;
    const vb = b.buy[j]! + b.sell[j]! > 0;
    if (vk && vb) {
      both++;
      if (k.lo[i] === b.lo[j] && k.hi[i] === b.hi[j]) {
        sameLoHi++;
        if (k.buy[i] === b.buy[j] && k.sell[i] === b.sell[j]) same++;
      }
    } else if (vk) onlyK++;
    else if (vb) onlyB++;
  }
  out({
    m: 'klines-vs-bar_1m',
    sym: s.name,
    minutes: (e - a) / MIN,
    both,
    sameLoHi,
    sameAll: same,
    onlyKlines: onlyK,
    onlyBars: onlyB,
  });
}
