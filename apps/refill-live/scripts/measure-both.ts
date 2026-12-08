// Messplan §7.2 (a): BTC und ETH desselben Tages gleichzeitig in EINEM Prozess durch den Live-Pfad (Spool), mit
// Höchstgeschwindigkeit, einschließlich der Mitternacht (zweiter Tages-Strang ab 23:25). Gemessen: Wandzeit, CPU,
// RSS/Heap (Spitze, je Sekunde Wandzeit abgetastet). CPU je Symbol und Ereignisminute liefern die Einzelläufe
// (replay/main.ts); hier nur Summen, weil sich beide Schleifen an jedem await abwechseln. Für die Container-Grenzen zusätzlich mit begrenztem Heap starten:
//   node --max-old-space-size=256 apps/refill-live/scripts/measure-both.ts 2026-12-03 [out]
import { join } from 'node:path';
import { replay } from '../src/replay/main.ts';

const day = process.argv[2] ?? '2026-12-03';
const out =
  process.argv[3] ?? join(process.env.HOME ?? '', '.cache/orderflow-binance/refill-live-replay');
let rss = 0;
let heap = 0;
let ext = 0;
let heapGc = 0;
let n = 0;
const tick = setInterval(() => {
  const gc = (globalThis as { gc?: () => void }).gc;
  if (gc && ++n % 10 === 0) {
    gc();
    heapGc = Math.max(heapGc, process.memoryUsage().heapUsed);
    if (process.env.OF_REPLAY_DEBUG)
      console.error(`nach GC ${Math.round(process.memoryUsage().heapUsed / 1048576)} MB`);
  }
  const m = process.memoryUsage();
  rss = Math.max(rss, m.rss);
  heap = Math.max(heap, m.heapUsed);
  ext = Math.max(ext, m.external + m.arrayBuffers);
}, 1000);
const c0 = process.cpuUsage();
const w0 = performance.now();
const res = await Promise.all(
  ['BTCUSDT', 'ETHUSDT'].map((symbol) =>
    replay({
      symbol,
      day,
      trades: 'spool',
      out,
      compare: false,
      log: () => {},
      ...(process.env.OF_LIFESIGN_MS ? { lifesignMs: Number(process.env.OF_LIFESIGN_MS) } : {}),
      nextDayCompare: false,
    }),
  ),
);
clearInterval(tick);
const cpu = process.cpuUsage(c0);
console.log(
  JSON.stringify(
    {
      day,
      wallS: +((performance.now() - w0) / 1000).toFixed(1),
      cpuS: +((cpu.user + cpu.system) / 1e6).toFixed(1),
      rssPeakMb: Math.round(rss / 1048576),
      heapPeakMb: Math.round(heap / 1048576),
      heapAfterGcMb: Math.round(heapGc / 1048576),
      externalPeakMb: Math.round(ext / 1048576),
      maxOldSpace: process.execArgv.find((a) => a.startsWith('--max-old-space-size')) ?? null,
      perSymbol: res.map((r) => ({
        symbol: r.symbol,
        episodes: r.live.episodes,
        latency: r.live.latency,
        peakEpisodesPerSec: r.live.peakEpisodesPerSec,
      })),
    },
    null,
    1,
  ),
);
