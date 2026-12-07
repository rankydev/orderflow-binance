// R0-Vorstufe ohne Buch: Episodenzahl je Mindestgröße-Kandidat nur aus den aggTrades eines Tages (Vision-Dateien).
// Die Episodentrennung hängt nur von den Trades ab – Zeilen je Tag und damit die Größe lassen sich so schon vor dem
// Export der Buch-Rohdaten bestimmen. Buchwerte (V0, N, …) liefert erst `main.ts measure`.
//   node apps/refill/scripts/count-episodes.ts <dataDir> <SYMBOL> <YYYY-MM-DD>
import { getSymbol } from '@orderflow/core';
import {
  F_CANDIDATES_USDT,
  quantiles,
  RefillEngine,
  TAIL_MS,
  WARMUP_MS,
} from '@orderflow/core/refill';
import { newTradeStats, tradeEvents } from '../src/trade-source.ts';

const [dataDir, sym, day] = process.argv.slice(2);
const spec = getSymbol(sym!);
const D = Date.parse(`${day}T00:00:00Z`);
const per = 10 ** (spec.priceDecimals + spec.qtyDecimals);
const g: number[] = [];
const durs: number[] = [];
const eng = new RefillEngine(
  {
    symId: spec.symId,
    tickPx: spec.tickRefUnits,
    minNotional: Number.MAX_SAFE_INTEGER,
    dayStart: D,
    dayEnd: D + 86_400_000,
    dayIndex: D / 86_400_000,
    probes: false,
    onEnded: (e) => {
      if (!e.inDay) return;
      g.push((e.g * e.px) / per);
      durs.push(e.tLast - e.t0);
    },
  },
  { episode: () => {}, probe: () => {} },
);
const ts = newTradeStats();
const t0 = Date.now();
for await (const t of tradeEvents(
  spec,
  D - WARMUP_MS,
  D + 86_400_000 + TAIL_MS,
  { dataDir: dataDir!, workDir: '/tmp', download: false },
  ts,
))
  eng.trade(t);
eng.finish(D + 86_400_000 + TAIL_MS);
const rows = F_CANDIDATES_USDT.map((f) => ({ fUsdt: f, rows: g.filter((x) => x >= f).length }));
console.log(
  JSON.stringify({
    symbol: sym,
    day,
    trades: ts.used,
    episodesAll: g.length,
    perF: rows,
    gUsdt: quantiles(g.map((x) => Math.round(x))),
    durMs: quantiles(durs),
    runtimeS: (Date.now() - t0) / 1000,
    files: ts.files.map((f) => `${f.day}:${f.source}`),
  }),
);
