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
import { SimBookTables, type BookVisModel, type SimClock } from '../src/replay/sim-book.ts';
import { DbBookSource, type BookTables, type DbBookSourceOptions } from '../src/db-source.ts';
import { ArrayFeed, SimHealth } from '../src/replay/sim-trades.ts';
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
  /** sicherer Abstand des Lebenszeichens (Standard wie der Dienst) */
  lifesignMs?: number;
  /** Health: Zeiträume ohne Antwort bzw. „nicht gesund"; null = keine Health (nur Stillstand) */
  health?: { down?: { from: number; to: number }[]; notOk?: { from: number; to: number }[] } | null;
  stallMs?: number;
  maxBuffered?: number;
  lookbackMs?: number;
  /** Ring des Detektors (Test des Nachlesens) */
  bookRingMs?: number;
  /** Leseprotokoll (z. B. snapLookbackMs 0 = reiner Cursor, Gegenprobe) */
  db?: DbBookSourceOptions;
  /** Tabellenlesungen verändern (z. B. Zeilen doppelt liefern) */
  wrapTables?: (t: BookTables) => BookTables;
}

export async function liveDays(
  s: Synth,
  firstDay: string,
  o: LiveOpts = {},
): Promise<{ days: Map<string, DayOut & { r: DayResult }>; det: Detector }> {
  const dayStart = Date.parse(`${firstDay}T00:00:00Z`);
  const liveTo = o.liveTo ?? dayStart;
  const clock: SimClock = { now: 0 };
  const tables = new SimBookTables(s.x, clock, { seed: o.seed ?? 1, ...o.vis });
  const book = new DbBookSource(o.wrapTables ? o.wrapTables(tables) : tables, {
    ...(o.vis?.maxDiffsPerPoll ? { maxDiffs: o.vis.maxDiffsPerPoll } : {}),
    ...o.db,
  });
  const feed = new ArrayFeed(s.trades, o.tradeLag);
  const health =
    o.health === null ? null : new SimHealth(o.health?.down ?? [], o.health?.notOk ?? []);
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
    ...(o.lifesignMs !== undefined ? { lifesignMs: o.lifesignMs } : {}),
    ...(o.stallMs !== undefined ? { stallMs: o.stallMs } : {}),
    ...(o.maxBuffered !== undefined ? { maxBuffered: o.maxBuffered } : {}),
    health,
  });
  const from = liveTo - WARMUP_MS;
  clock.now = Math.max(liveTo === dayStart ? -Infinity : liveTo, tables.visAfter(from));
  clock.now = Math.ceil(clock.now / 250) * 250;
  const lastT = s.trades[s.trades.length - 1]!;
  const end =
    Math.max(tables.lastVis, lastT.T + (o.tradeLag ? o.tradeLag(lastT) : 300)) + 40 * 60_000;
  let maxBuf = 0;
  for (let i = 0; clock.now <= end; i++) {
    if (i % 2 === 0) await det.pollBook();
    await det.pollTrades(clock.now);
    maxBuf = Math.max(maxBuf, det.buffered);
    if (det.pipelines.length === 0 && det.results.length) break;
    clock.now += 250;
  }
  det.stats.maxBuffered = Math.max(det.stats.maxBuffered, maxBuf);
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
