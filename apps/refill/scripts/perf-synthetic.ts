// Lasttest ohne DB: echte aggTrades eines Tages (Vision-Dateien) gegen ein synthetisches Buch im 100-ms-Takt
// (je Nachricht ~180 Stufenänderungen um den letzten Tradepreis, wie gemessen ≈ 1 800 Stufen/s). Misst Laufzeit,
// Heap/RSS und Episodenzahlen der Engine unter Tageslast – die Buchseite ist künstlich, die Werte also nur für
// Laufzeit/Speicher aussagekräftig.
//   node apps/refill/scripts/perf-synthetic.ts <dataDir> <SYMBOL> <YYYY-MM-DD>
import { getSymbol } from '@orderflow/core';
import { RefillEngine, TAIL_MS, WARMUP_MS } from '@orderflow/core/refill';
import { newTradeStats, tradeEvents } from '../src/trade-source.ts';

const [dataDir, sym, day] = process.argv.slice(2);
const spec = getSymbol(sym!);
const D = Date.parse(`${day}T00:00:00Z`);
const from = D - WARMUP_MS;
const to = D + 86_400_000 + TAIL_MS;
const tick = spec.tickRefUnits;
let eps = 0;
let probes = 0;
const eng = new RefillEngine(
  {
    symId: spec.symId,
    tickPx: tick,
    minNotional: 10_000 * 10 ** (spec.priceDecimals + spec.qtyDecimals),
    dayStart: D,
    dayEnd: D + 86_400_000,
    dayIndex: D / 86_400_000,
  },
  { episode: () => eps++, probe: () => probes++ },
);
let rnd = 12345;
const r = () => (rnd = (rnd * 1103515245 + 12345) % 2147483648) / 2147483648;
let u = 1;
let nextMsg = from;
let started = false;
let last = 0;
let rss = 0;
let heap = 0;
const t0 = Date.now();
const ts = newTradeStats();
let n = 0;
for await (const t of tradeEvents(
  spec,
  from,
  to,
  { dataDir, workDir: '/tmp', download: false },
  ts,
)) {
  if (!started) {
    const win = {
      lo: Math.floor((t.px * 0.7) / tick) * tick,
      hi: Math.floor((t.px * 1.3) / tick) * tick,
    };
    const levels = [];
    for (let i = 1; i <= 300; i++) {
      levels.push({ side: 1 as const, px: Math.floor(t.px / tick) * tick - i * tick, q: 100 });
      levels.push({ side: 2 as const, px: Math.floor(t.px / tick) * tick + i * tick, q: 100 });
    }
    eng.book({
      k: 'reset',
      snap: {
        T: t.T - 1,
        u,
        window: win,
        coverage: { bidLo: 0, askHi: Number.MAX_SAFE_INTEGER },
        levels,
      },
      gap: false,
    });
    started = true;
    nextMsg = t.T;
  }
  while (nextMsg <= t.T) {
    const base = Math.floor(last / tick) * tick || Math.floor(t.px / tick) * tick;
    const diffs = [];
    const seen = new Set<number>();
    for (let k = 0; k < 180; k++) {
      const off = Math.floor(r() * 300) + 1;
      const side = r() < 0.5 ? 1 : 2;
      const px = side === 1 ? base - off * tick : base + off * tick;
      if (seen.has(px * 2 + side)) continue;
      seen.add(px * 2 + side);
      diffs.push({ side: side as 1 | 2, px, q: r() < 0.1 ? 0 : 1 + Math.floor(r() * 500) });
    }
    eng.book({
      k: 'msg',
      m: { T: nextMsg, u: u + 1, pu: u, diffs, window: null, entries: [], aux: false },
    });
    u++;
    nextMsg += 100;
  }
  eng.trade(t);
  last = t.px;
  if (++n % 500_000 === 0) {
    const m = process.memoryUsage();
    rss = Math.max(rss, m.rss);
    heap = Math.max(heap, m.heapUsed);
  }
}
const res = eng.finish(to);
const m = process.memoryUsage();
console.log(
  JSON.stringify({
    sym,
    day,
    trades: n,
    runtimeS: (Date.now() - t0) / 1000,
    rssPeakMb: Math.round(Math.max(rss, m.rss) / 1048576),
    heapPeakMb: Math.round(Math.max(heap, m.heapUsed) / 1048576),
    eps,
    probes,
    stats: res.stats,
  }),
);
