// Vergleichsergebnis der Nachrechnung für einen Symbol-Tag OHNE Datenbank: derselbe Ablauf wie runDay
// (apps/refill/src/run-day.ts, Zeilen „const eng = new RefillEngine…" bis „res.gaps.push(…lateBad)") mit den
// unveränderten Bausteinen bookEvents (Buch aus dem Export über exportBookStore), tradeEvents (Vision-Dateien,
// ohne Download), feed (merge-loop.ts) und RefillEngine. Statt writeDay werden die Zeilen in Dateien geschrieben; das
// nachträgliche UPDATE der Kennzeichen (bstats.badRanges) wendet der Vergleich auf beide Seiten gleich an.
// Abweichung von runDay nur in der Ein-/Ausgabe (Export statt book_diff-Cursor, Dateien statt COPY).
import { writeFileSync } from 'node:fs';
import type { SymbolSpec } from '@orderflow/core';
import {
  RefillEngine,
  TAIL_MS,
  WARMUP_MS,
  type EpisodeRow,
  type ProbeRow,
  type TradeIn,
} from '@orderflow/core/refill';
import { bookEvents, newBookStats } from '../../../refill/src/book-source.ts';
import { feed } from '../../../refill/src/merge-loop.ts';
import { dayBounds, PROBE_LOOKAHEAD_MS } from '../../../refill/src/run-day.ts';
import { newTradeStats, tradeEvents } from '../../../refill/src/trade-source.ts';
import { FileSink } from '../output.ts';
import { exportBookStore, type BookExport } from './export-data.ts';

const DAY = 86_400_000;

export interface BatchRefResult {
  symbol: string;
  day: string;
  state: 'ok' | 'tail_pending' | 'failed';
  dataEnd: number;
  hours: ReturnType<RefillEngine['finish']>['hours'];
  gaps: ReturnType<RefillEngine['finish']>['gaps'];
  badRanges: { from: number; to: number; reason: string }[];
  engine: ReturnType<RefillEngine['finish']>['stats'];
  book: ReturnType<typeof newBookStats>;
  trades: {
    files: { day: string; source: string }[];
    rows: number;
    used: number;
    missing: unknown[];
  };
  episodes: number;
  probes: number;
  runtimeMs: number;
  rssPeakMb: number;
  heapPeakMb: number;
  cpuMs: number;
}

export async function runBatchRef(o: {
  spec: SymbolSpec;
  day: string;
  minUsdt: number;
  x: BookExport;
  dataDir: string;
  workDir: string;
  outBase: string;
  /** Tests: Trades aus einem Feld statt aus Vision-Dateien (ohne fehlende Tage) */
  trades?: readonly TradeIn[];
}): Promise<BatchRefResult> {
  const t0 = Date.now();
  const c0 = process.cpuUsage();
  const { spec, day } = o;
  const { dayStart, dayEnd } = dayBounds(day);
  const from = dayStart - WARMUP_MS;
  const to = dayEnd + TAIL_MS;
  const notionalPerUsdt = 10 ** (spec.priceDecimals + spec.qtyDecimals);
  const minNotional = Math.round(o.minUsdt * notionalPerUsdt);
  const sink = new FileSink(o.outBase);
  let rssPeak = 0;
  let heapPeak = 0;
  const sample = () => {
    const m = process.memoryUsage();
    rssPeak = Math.max(rssPeak, m.rss);
    heapPeak = Math.max(heapPeak, m.heapUsed);
  };
  const eng = new RefillEngine(
    {
      symId: spec.symId,
      tickPx: spec.tickRefUnits,
      minNotional,
      dayStart,
      dayEnd,
      dayIndex: dayStart / DAY,
      probes: true,
    },
    {
      episode: (r: EpisodeRow) => sink.episode(r, NaN),
      probe: (r: ProbeRow) => sink.probe(r),
    },
  );
  const bstats = newBookStats();
  const tstats = newTradeStats();
  const bookIt = bookEvents(exportBookStore(o.x), from, to + PROBE_LOOKAHEAD_MS, bstats, 0)[
    Symbol.asyncIterator
  ]();
  const arr = o.trades;
  const tradeIt = (
    arr
      ? (async function* () {
          for (const t of arr) {
            if (t.T >= to) return;
            if (t.T >= from) yield t;
          }
        })()
      : tradeEvents(
          spec,
          from,
          to,
          { dataDir: o.dataDir, workDir: o.workDir, download: false },
          tstats,
        )
  )[Symbol.asyncIterator]();
  const endT = await feed(eng, bookIt, tradeIt, {
    to,
    dayStart,
    missing: tstats.missing,
    onTick: sample,
    closeBook: false,
  });
  const badBefore = bstats.badRanges.length;
  try {
    while (bstats.lastGoodT < endT && bstats.badRanges.length === badBefore) {
      const r = await bookIt.next();
      if (r.done) break;
    }
  } finally {
    await bookIt.return?.(undefined);
  }
  const lateBad = bstats.badRanges.slice(badBefore);
  const res = eng.finish(endT);
  for (const r of lateBad) {
    const a = Math.max(r.from, dayStart);
    const b = Math.min(r.to, dayEnd);
    if (a <= b) res.gaps.push({ from: a, to: b, reason: r.reason });
  }
  sample();
  const n = sink.close();
  const dayMissing = tstats.missing.some((m) => m.day === day);
  const state = dayMissing ? 'failed' : res.stats.tailOpen > 0 || endT < to ? 'tail_pending' : 'ok';
  const cpu = process.cpuUsage(c0);
  const out: BatchRefResult = {
    symbol: spec.name,
    day,
    state,
    dataEnd: endT,
    hours: res.hours,
    gaps: res.gaps,
    badRanges: bstats.badRanges,
    engine: res.stats,
    book: bstats,
    trades: {
      files: tstats.files.map((f) => ({ day: f.day, source: f.source })),
      rows: tstats.rows,
      used: tstats.used,
      missing: tstats.missing,
    },
    episodes: n.episodes,
    probes: n.probes,
    runtimeMs: Date.now() - t0,
    rssPeakMb: Math.round(rssPeak / 1048576),
    heapPeakMb: Math.round(heapPeak / 1048576),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
  };
  writeFileSync(`${o.outBase}.result.json`, JSON.stringify(out, null, 1));
  return out;
}
