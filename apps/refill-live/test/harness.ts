// Testhilfe: derselbe künstliche Symbol-Tag über die Nachrechnung (unveränderter Batch-Code, runBatchRef) und über den
// Live-Pfad (simulierte DB mit Sichtbarkeitsmodell, Trades mit Verzug, Detector → DayPipeline); Vergleich nach der
// Nachbearbeitung der Kennzeichen (wie writeDay bzw. Widerruf).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSymbol } from '@orderflow/core';
import { WARMUP_MS, type HourRow, type TradeIn } from '@orderflow/core/refill';
import { Detector } from '../src/detector.ts';
import { MemSink } from '../src/output.ts';
import type { DayResult } from '../src/pipeline.ts';
import { runBatchRef, type BatchRefResult } from '../src/replay/batch-ref.ts';
import {
  applyEpisodeFlags,
  applyProbeFlags,
  parsePgTs,
  type FlagUpdate,
} from '../src/replay/compare.ts';
import { SimBookSource, type BookVisModel, type SimClock } from '../src/replay/sim-book.ts';
import { ArrayFeed } from '../src/replay/sim-trades.ts';
import type { Synth } from './synth.ts';

export const SPEC = getSymbol('BTCUSDT');
export const MIN_USDT = 10_000;
const DAY = 86_400_000;

export interface DayOut {
  episodes: string[];
  probes: string[];
  hours: HourRow[];
  gaps: unknown[];
}

const key = (l: string) => {
  const c = l.split('\t');
  return [parsePgTs(c[1]!), Number(c[2]), Number(c[3])] as const;
};
const sortRows = (a: string[]) =>
  a.sort((x, y) => {
    const p = key(x);
    const q = key(y);
    return p[0] - q[0] || p[1] - q[1] || p[2] - q[2] || (x < y ? -1 : x > y ? 1 : 0);
  });

function post(
  ep: string[],
  pr: string[],
  upd: FlagUpdate,
  hours: HourRow[],
  from: number,
): { episodes: string[]; probes: string[]; hours: HourRow[] } {
  const hs = hours.map((h) => ({ ...h }));
  const episodes = ep
    .filter((l) => key(l)[0] >= from)
    .map((l) => {
      const c = l.replace(/\n$/, '').split('\t');
      applyEpisodeFlags(c, upd, (hour, side) => {
        const h = hs.find((x) => x.hour === hour && x.side === side);
        if (h) h.nStoredInvalid++;
      });
      return c.join('\t');
    });
  const probes = pr
    .filter((l) => parsePgTs(l.split('\t')[1]!) >= from)
    .map((l) => {
      const c = l.replace(/\n$/, '').split('\t');
      applyProbeFlags(c, upd);
      return c.join('\t');
    });
  return { episodes: sortRows(episodes), probes: probes.sort(), hours: hs };
}

export async function batchDay(
  s: Synth,
  day: string,
  from = -Infinity,
): Promise<DayOut & { r: BatchRefResult }> {
  const dir = mkdtempSync(join(tmpdir(), 'ofb-rl-batch-'));
  try {
    const base = join(dir, 'b');
    const r = await runBatchRef({
      spec: SPEC,
      day,
      minUsdt: MIN_USDT,
      x: s.x,
      dataDir: dir,
      workDir: dir,
      outBase: base,
      trades: s.trades,
    });
    const read = (k: string) =>
      readFileSync(`${base}.${k}.tsv`, 'utf8').split('\n').filter(Boolean);
    const dayStart = Date.parse(`${day}T00:00:00Z`);
    const p = post(
      read('episodes'),
      read('probes'),
      { badRanges: r.badRanges, dayStart, dayEnd: dayStart + DAY },
      r.hours,
      from,
    );
    return { ...p, gaps: r.gaps, r };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface LiveOpts {
  seed?: number;
  liveTo?: number;
  lastDay?: string;
  vis?: Partial<BookVisModel>;
  tradeLag?: (t: TradeIn) => number;
  /** Lebenszeichen ohne Blick auf den nächsten Trade (Spool „gesund", aber stockend) */
  trustBook?: boolean;
  lookbackMs?: number;
  /** Ring des Detektors (Test des Nachlesens) */
  bookRingMs?: number;
}

export async function liveDays(
  s: Synth,
  firstDay: string,
  o: LiveOpts = {},
): Promise<{ days: Map<string, DayOut & { r: DayResult }>; det: Detector }> {
  const dayStart = Date.parse(`${firstDay}T00:00:00Z`);
  const liveTo = o.liveTo ?? dayStart;
  const clock: SimClock = { now: 0 };
  const book = new SimBookSource(s.x, clock, { seed: o.seed ?? 1, ...o.vis });
  const feed = new ArrayFeed(s.trades, o.tradeLag, o.trustBook ?? false);
  const sinks = new Map<string, MemSink>();
  const det = new Detector({
    spec: SPEC,
    minUsdt: MIN_USDT,
    book,
    trades: feed,
    liveTo,
    lastDay: o.lastDay ?? firstDay,
    sinkFor: (d) => {
      const m = new MemSink();
      sinks.set(d, m);
      return m;
    },
    clock: () => clock.now,
    ...(o.lookbackMs !== undefined ? { lookbackMs: o.lookbackMs } : {}),
    ...(o.bookRingMs !== undefined ? { bookRingMs: o.bookRingMs } : {}),
  });
  const from = liveTo - WARMUP_MS;
  clock.now = Math.max(liveTo === dayStart ? -Infinity : liveTo, book.visAfter(from));
  clock.now = Math.ceil(clock.now / 250) * 250;
  const end = book.lastVis + 10 * 60_000;
  for (let i = 0; clock.now <= end; i++) {
    if (i % 2 === 0) await det.pollBook();
    await det.pollTrades(clock.now);
    if (det.pipelines.length === 0 && det.results.length) break;
    clock.now += 250;
  }
  const days = new Map<string, DayOut & { r: DayResult }>();
  for (const r of det.results) {
    const ds = Date.parse(`${r.day}T00:00:00Z`);
    const m = sinks.get(r.day)!;
    const p = post(
      m.episodes,
      m.probes,
      { badRanges: r.badRanges, revocations: r.revocations, dayStart: ds, dayEnd: ds + DAY },
      r.hours,
      r.emitFrom,
    );
    days.set(r.day, { ...p, gaps: r.gaps, r });
  }
  return { days, det };
}

/** Stunden ab der vollen Stunde nach `from` (Neustart: davor unvollständig). */
export const hoursFrom = (h: HourRow[], from: number, dayStart: number) =>
  h.filter((x) => x.hour >= Math.ceil((from - dayStart) / 3_600_000));
