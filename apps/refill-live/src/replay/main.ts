// Wiedergabe-Werkzeug (R4a lokal): spielt einen aufgezeichneten Symbol-Tag in Ereigniszeit durch den Live-Pfad
// (simulierte DB über dem Buch-Export, Spool-Frames bzw. Vision-Trades mit Sichtbarkeitsmodell, Detector →
// DayPipeline → unveränderter Kern) und vergleicht das Ergebnis mit der Nachrechnung desselben Tages (unveränderter
// Batch-Code auf denselben Rohdaten, Ergebnis im Cache). Misst Laufzeit, RSS/Heap, CPU, Verzug.
//
//   node apps/refill-live/src/replay/main.ts --symbol BTCUSDT --day 2026-12-03 [--trades spool|vision]
//        [--out DIR] [--seed N] [--rest-late-frac F] [--outage HH:MM:SS+SEK] [--start ISO] [--speed X]
//        [--max-diffs-per-poll N] [--no-compare]
// Nur lesend auf: Buch-Export (~/.cache/orderflow-binance/refill-dev), Spool-Export (…/spool-export), Vision-Dateien.
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
  renameSync,
  statfsSync,
} from 'node:fs';
import { writeHeapSnapshot } from 'node:v8';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { getSymbol } from '@orderflow/core';
import { WARMUP_MS, TAIL_MS } from '@orderflow/core/refill';
import { DEFAULT_MIN_USDT } from '../../../refill/src/config.ts';
import { Detector, DEFAULT_LIFESIGN_MS } from '../detector.ts';
import { FileSink } from '../output.ts';
import type { DayResult } from '../pipeline.ts';
import { SpoolReader } from '../spool-reader.ts';
import { runBatchRef, type BatchRefResult } from './batch-ref.ts';
import { compareDay, compareTradeSources, spoolTradeArray, type CompareResult } from './compare.ts';
import { DEFAULT_EXPORT_DIR, loadBookExport, reblockExport } from './export-data.ts';
import { SimBookSource, type SimClock } from './sim-book.ts';
import { SimHealth, SimSpoolWriter, SpoolFeed, VisionFeed, visionMissing } from './sim-trades.ts';

const HOME = process.env.HOME ?? '';
const DAY = 86_400_000;

export interface ReplayOptions {
  symbol: string;
  day: string;
  trades: 'spool' | 'vision';
  out: string;
  exportDir?: string;
  spoolDir?: string;
  dataDir?: string;
  seed?: number;
  restLateFrac?: number;
  restLateMs?: [number, number];
  /** sicherer Abstand des Lebenszeichens (ms), Standard DEFAULT_LIFESIGN_MS */
  lifesignMs?: number;
  /** Recorder-Health: Modell (Standard; weiß nur Neustart/Nachholen des Recorders) oder keine (nur Stillstand) */
  health?: 'recorder' | 'none';
  /** Spool angehalten (Health „nicht gesund", keine neuen Frames) – Test T4 */
  spoolPaused?: { from: number; to: number }[];
  /** Blocklänge des Buchs (Export wird umgepackt; Standard 10 000 = Original) */
  blockMs?: number;
  /** Anfang des Folgetags mitvergleichen (Strang D + 1 über den Tageswechsel; Standard an) */
  nextDayCompare?: boolean;
  /** Takt der Health-Anfragen (pessimistisch: 250 ms = jede Lesung eine frische „gesund"-Antwort) */
  healthEveryMs?: number;
  /** Episoden-Dateien nach dem Vergleich behalten (Standard: löschen) */
  keepFiles?: boolean;
  /** Mindestens so viel freier Platz (GB), sonst kein Start (Standard 10) */
  minFreeGb?: number;
  /** Lauf nach so viel Serverzeit beenden (Messausschnitt) */
  stopAfterMs?: number;
  outages?: { from: number; to: number }[];
  /** Neustart: liveTo (ms); Standard Tagesbeginn */
  start?: number;
  speed?: number;
  maxDiffsPerPoll?: number;
  compare?: boolean;
  log?: (s: string) => void;
  /** Ausgabe der zweiten Tages-Engine (D + 1 ab 23:25) mitrechnen (Mitternachtsmessung) */
  nextDay?: boolean;
}

export interface ReplaySummary {
  symbol: string;
  day: string;
  trades: string;
  seed: number;
  start: string;
  lifesignMs: number;
  blockMs: number;
  live: {
    episodes: number;
    probes: number;
    wallMs: number;
    cpuMs: number;
    detectorMs: number;
    simMs: number;
    rssPeakMb: number;
    heapPeakMb: number;
    /** größter Heap nach voller Sammlung (stündlich, nur mit --expose-gc) */
    heapAfterGcMb: number;
    perMinute: { t: string; rssMb: number; heapMb: number; cpuMs: number; buffered: number }[];
    latency: { n: number; meanS: number; maxS: number; p50S: number; p95S: number };
    peakEpisodesPerSec: number;
    bandwidth: { rmin: number; peakPerSec: number; peakKBs: number; perDay: number }[];
    detector: Detector['stats'];
    book: { maxVisLagMs: number; restLate: number; reads: unknown };
    spool: Record<string, unknown> | null;
    result: Omit<DayResult, 'hours'> | null;
    finishedAt: string | null;
  };
  batch: Pick<
    BatchRefResult,
    'state' | 'episodes' | 'probes' | 'runtimeMs' | 'rssPeakMb' | 'heapPeakMb' | 'cpuMs' | 'dataEnd'
  >;
  tradeSources?: Awaited<ReturnType<typeof compareTradeSources>>;
  compare?: CompareResult;
  compareNextDayHead?: CompareResult;
}

function pct(hist: number[], q: number): number {
  const n = hist.reduce((a, b) => a + b, 0);
  let c = 0;
  for (let i = 0; i < hist.length; i++) {
    c += hist[i]!;
    if (c >= q * n) return i;
  }
  return hist.length - 1;
}

export async function replay(o: ReplayOptions): Promise<ReplaySummary> {
  const log = o.log ?? ((s: string) => console.error(s));
  const spec = getSymbol(o.symbol);
  const exportDir = o.exportDir ?? DEFAULT_EXPORT_DIR;
  const spoolDir = o.spoolDir ?? join(HOME, '.cache/orderflow-binance/spool-export');
  const dataDir = o.dataDir ?? join(exportDir, 'data');
  const seed = o.seed ?? 1;
  const minUsdt = DEFAULT_MIN_USDT[o.symbol] ?? 10_000;
  const dayStart = Date.parse(`${o.day}T00:00:00Z`);
  const nextDayStr = new Date(dayStart + DAY).toISOString().slice(0, 10);
  const liveTo = o.start ?? dayStart;
  const lifesignMs = o.lifesignMs ?? DEFAULT_LIFESIGN_MS;
  const blockMs = o.blockMs ?? 10_000;
  const upu = 10 ** (spec.priceDecimals + spec.qtyDecimals);
  mkdirSync(o.out, { recursive: true });
  const free = freeGb(o.out);
  if (free < (o.minFreeGb ?? 10))
    throw new Error(
      `nur ${free.toFixed(1)} GB frei in ${o.out} – Lauf nicht gestartet (Grenze ${o.minFreeGb ?? 10} GB)`,
    );
  const work = mkdtempSync(join(o.out, 'work-'));
  const visionOpt = { dataDir, workDir: join(o.out, 'vision-work'), download: false };

  // ---- Nachrechnung (Cache; atomar angelegt, damit parallele Läufe sich nicht stören)
  const x0 = loadBookExport(exportDir, o.symbol, spec.symId, o.day);
  const batchBase = join(o.out, `batch-${o.symbol}-${o.day}`);
  const batch = await cachedBatch(batchBase, log, () => ({
    spec,
    day: o.day,
    minUsdt,
    x: x0,
    dataDir,
    workDir: visionOpt.workDir,
  }));
  const x =
    blockMs === 10_000
      ? x0
      : reblockExport(
          x0,
          blockMs,
          join(o.out, `reblock-${o.symbol}-${o.day}-${blockMs}.bin`),
          spec.tickRefUnits,
        );

  // ---- Live-Pfad
  const clock: SimClock = { now: 0 };
  const book = new SimBookSource(x, clock, {
    seed,
    restLateFrac: o.restLateFrac ?? 0,
    ...(o.restLateMs ? { restLateMs: o.restLateMs } : {}),
    outages: o.outages ?? [],
    maxDiffsPerPoll: o.maxDiffsPerPoll ?? 0,
  });
  const from = liveTo - WARMUP_MS;
  const sinks = new Map<string, FileSink>();
  const tag = `${o.trades}-s${seed}-m${Math.round(lifesignMs / 1000)}-b${blockMs / 1000}${o.health === 'none' ? '-hn' : ''}${o.healthEveryMs ? `-he${o.healthEveryMs}` : ''}${o.start ? `-r${new Date(liveTo).toISOString().slice(11, 19).replace(/:/g, '')}` : ''}`;
  const liveBase = (day: string) => join(o.out, `live-${o.symbol}-${day}-${tag}`);
  let spoolWriter: SimSpoolWriter | null = null;
  let tradeFeed: SpoolFeed | null = null;
  let health: SimHealth;
  if (o.trades === 'spool') {
    const dst = join(work, 'spool');
    spoolWriter = new SimSpoolWriter(spoolDir, dst, o.symbol, from, dayStart + DAY + TAIL_MS, {
      seed: seed + 100,
      flushDelayMs: [20, 400],
    });
    tradeFeed = new SpoolFeed(new SpoolReader({ dir: dst, spec, startT: from }));
    // Health weiß nur, wann der Recorder selbst weg war bzw. nachholte (nicht, wann er stockt)
    health = new SimHealth(spoolWriter.gapOpen, o.spoolPaused ?? []);
  } else health = new SimHealth([], o.spoolPaused ?? []);
  const missingFor = new Map<string, Awaited<ReturnType<typeof visionMissing>>>();
  if (o.trades === 'vision')
    for (const d of [dayStart, dayStart + DAY]) {
      const day = new Date(d).toISOString().slice(0, 10);
      const f = d === dayStart ? from : d - WARMUP_MS;
      missingFor.set(day, await visionMissing(spec, f, d + DAY + TAIL_MS, visionOpt));
    }
  const det = new Detector({
    spec,
    minUsdt,
    book,
    ...(tradeFeed ? { trades: tradeFeed } : {}),
    ...(o.trades === 'vision'
      ? {
          tradeFeedFor: (p: { from: number; to: number; day: string }) => ({
            feed: new VisionFeed(spec, p.from, p.to, visionOpt, seed + 200),
            missing: missingFor.get(p.day) ?? [],
          }),
        }
      : {}),
    liveTo,
    lastDay: o.nextDay === false ? o.day : nextDayStr,
    sinkFor: (day) => {
      const s = new FileSink(liveBase(day), upu);
      sinks.set(day, s);
      return s;
    },
    clock: () => clock.now,
    health: o.health === 'none' ? null : health,
    lifesignMs,
    ...(o.healthEveryMs ? { healthEveryMs: o.healthEveryMs } : {}),
  });

  // Start: sobald Buchdaten nach `from` sichtbar sind (Neustart: zum Zeitpunkt liveTo)
  const S0 = o.start ? Math.max(liveTo, book.visAfter(from)) : book.visAfter(from);
  clock.now = Math.ceil(S0 / 250) * 250;
  const c0 = process.cpuUsage();
  const w0 = performance.now();
  let detMs = 0;
  let simMs = 0;
  let rssPeak = 0;
  let heapPeak = 0;
  let heapAfterGc = 0;
  const perMinute: ReplaySummary['live']['perMinute'] = [];
  let lastMin = Math.floor(clock.now / 60_000);
  let cpuLast = process.cpuUsage();
  const stopAt = book.lastDiffVis + 60_000;
  const nextCmp = o.nextDayCompare !== false && o.nextDay !== false;
  let result: DayResult | undefined;
  let resultAt = 0;
  log(
    `${o.symbol} ${o.day}: Wiedergabe ab ${new Date(clock.now).toISOString()} (${o.trades}, Saat ${seed}, Abstand ${lifesignMs / 1000} s, Blöcke ${blockMs / 1000} s) …`,
  );
  for (let step = 0; clock.now <= stopAt; step++) {
    const s0 = performance.now();
    spoolWriter?.step(clock.now);
    const s1 = performance.now();
    simMs += s1 - s0;
    if (step % 2 === 0) await det.pollBook();
    await det.pollTrades(clock.now);
    detMs += performance.now() - s1;
    if (!result) {
      result = det.results.find((r) => r.day === o.day);
      if (result) {
        resultAt = clock.now;
        if (!nextCmp) break;
      }
    }
    const min = Math.floor(clock.now / 60_000);
    if (min !== lastMin) {
      lastMin = min;
      const m = process.memoryUsage();
      rssPeak = Math.max(rssPeak, m.rss);
      heapPeak = Math.max(heapPeak, m.heapUsed);
      const c = process.cpuUsage(cpuLast);
      cpuLast = process.cpuUsage();
      perMinute.push({
        t: new Date(min * 60_000).toISOString().slice(0, 16),
        rssMb: Math.round(m.rss / 1048576),
        heapMb: Math.round(m.heapUsed / 1048576),
        cpuMs: Math.round((c.user + c.system) / 1000),
        buffered: det.buffered,
      });
      // mit --expose-gc: stündlich nach einer vollen Sammlung messen (gehaltener Heap statt Müll)
      const gc = (globalThis as { gc?: () => void }).gc;
      if (gc && min % 60 === 0) {
        gc();
        heapAfterGc = Math.max(heapAfterGc, process.memoryUsage().heapUsed);
        if (process.env.OF_REPLAY_DEBUG)
          log(`  nach GC: Heap ${Math.round(process.memoryUsage().heapUsed / 1048576)} MB`);
      }
      if (
        gc &&
        process.env.OF_REPLAY_HEAPSNAP &&
        min * 60_000 === Date.parse(process.env.OF_REPLAY_HEAPSNAP)
      ) {
        gc();
        log(
          `  Heap-Abbild: ${writeHeapSnapshot(join(o.out, `heap-${o.symbol}-${min}.heapsnapshot`))}`,
        );
      }
      if (min % 60 === 0 && process.env.OF_REPLAY_DEBUG)
        log(JSON.stringify(det.pipelines.map((p) => p.debug())));
      if (min % 60 === 0)
        log(
          `  ${new Date(clock.now).toISOString().slice(0, 16)} RSS ${Math.round(m.rss / 1048576)} MB, Heap ${Math.round(m.heapUsed / 1048576)} MB`,
        );
    }
    // Ereignisschleife freigeben (Zeitgeber, andere Symbole im selben Prozess) – wie ein Dienst mit echter E/A
    if (step % 400 === 0) await new Promise((r) => setImmediate(r));
    if (o.speed && o.speed > 0) {
      const ahead = (clock.now - S0) / o.speed - (performance.now() - w0);
      if (ahead > 5) await new Promise((r) => setTimeout(r, ahead));
    }
    if (o.stopAfterMs && clock.now - S0 >= o.stopAfterMs) break;
    clock.now += 250;
  }
  const m = process.memoryUsage();
  rssPeak = Math.max(rssPeak, m.rss);
  heapPeak = Math.max(heapPeak, m.heapUsed);
  const cpu = process.cpuUsage(c0);
  const wallMs = performance.now() - w0;
  const sink = sinks.get(o.day)!;
  const counts = sink.close();
  for (const [d, s] of sinks) if (d !== o.day) s.close();
  x.close();
  const lat = sink.latency;
  const classes = sink.rminClasses.map((rmin, i) => {
    let peak = 0;
    let sum = 0;
    for (const c of sink.perSecondClass.values()) {
      peak = Math.max(peak, c[i]!);
      sum += c[i]!;
    }
    // je Episode ≈ 3 Nachrichten (vorläufig, bestätigt, geprüft) zu ≈ 90 B JSON (§6.2)
    return { rmin, peakPerSec: peak, peakKBs: +((peak * 3 * 90) / 1024).toFixed(1), perDay: sum };
  });
  const base = liveBase(o.day);
  const partial: Omit<ReplaySummary, 'batch'> & { batch?: ReplaySummary['batch'] } = {
    symbol: o.symbol,
    day: o.day,
    trades: o.trades,
    seed,
    start: new Date(liveTo).toISOString(),
    lifesignMs,
    blockMs,
    live: {
      episodes: counts.episodes,
      probes: counts.probes,
      wallMs: Math.round(wallMs),
      cpuMs: Math.round((cpu.user + cpu.system) / 1000),
      detectorMs: Math.round(detMs),
      simMs: Math.round(simMs),
      rssPeakMb: Math.round(rssPeak / 1048576),
      heapPeakMb: Math.round(heapPeak / 1048576),
      heapAfterGcMb: Math.round(heapAfterGc / 1048576),
      perMinute,
      latency: {
        n: lat.n,
        meanS: lat.n ? +(lat.sumMs / lat.n / 1000).toFixed(2) : 0,
        maxS: +(lat.maxMs / 1000).toFixed(2),
        p50S: pct(lat.hist, 0.5),
        p95S: pct(lat.hist, 0.95),
      },
      peakEpisodesPerSec: [...sink.perSecond.values()].reduce((a, b) => Math.max(a, b), 0),
      bandwidth: classes,
      detector: det.stats,
      book: {
        maxVisLagMs: book.sim.maxVisLagMs,
        restLate: book.sim.restLate,
        reads: { ...book.reads, load: book.simTables.load },
      },
      spool: spoolWriter
        ? {
            maxLagMs: spoolWriter.maxLagMs,
            gapOpen: spoolWriter.gapOpen,
            lagHist: Object.fromEntries(spoolWriter.lagHist),
            reader: {
              ...tradeFeed!.reader.stats,
              jumps: tradeFeed!.reader.stats.jumps.slice(0, 20),
            },
          }
        : null,
      result: result ? (({ hours: _h, ...r }) => r)(result) : null,
      finishedAt: resultAt ? new Date(resultAt).toISOString() : null,
    },
  };
  if (!result) {
    // Messlauf (z. B. Echtzeit-Ausschnitt): ohne Vergleich
    rmSync(work, { recursive: true, force: true });
    if (!o.keepFiles) removeLiveFiles(o.out, [base, liveBase(nextDayStr)]);
    writeFileSync(`${base}.summary.json`, JSON.stringify(partial, null, 1));
    return partial as ReplaySummary;
  }
  writeFileSync(`${base}.result.json`, JSON.stringify(result, null, 1));
  const summary: ReplaySummary = {
    ...partial,
    live: { ...partial.live, result: (({ hours: _h, ...r }) => r)(result) },
    batch: {
      state: batch.state,
      episodes: batch.episodes,
      probes: batch.probes,
      runtimeMs: batch.runtimeMs,
      rssPeakMb: batch.rssPeakMb,
      heapPeakMb: batch.heapPeakMb,
      cpuMs: batch.cpuMs,
      dataEnd: batch.dataEnd,
    },
  };
  if (o.compare !== false) {
    let tradeDiffT: number[] = [];
    if (o.trades === 'spool') {
      log('  aggId-Vergleich Spool ↔ Vision …');
      const ts = await compareTradeSources(spec, from, batch.dataEnd, spoolDir, visionOpt);
      summary.tradeSources = { ...ts, diffT: ts.diffT.slice(0, 1000) };
      tradeDiffT = ts.diffT;
    }
    summary.compare = await compareDay({
      batchBase,
      liveBase: base,
      batchUpd: { badRanges: batch.badRanges, dayStart, dayEnd: dayStart + DAY },
      liveUpd: {
        badRanges: result.badRanges,
        revocations: result.revocations,
        dayStart,
        dayEnd: dayStart + DAY,
      },
      batchHours: batch.hours,
      liveHours: result.hours,
      batchGaps: batch.gaps,
      liveGaps: result.gaps,
      ctx: {
        tradeDiffT,
        liveLateRanges: lateRanges(result, batch),
        cmpFrom: liveTo,
        batchDataEnd: batch.dataEnd,
        batchTo: dayStart + DAY + TAIL_MS,
      },
    });
    if (nextCmp) {
      // Anfang des Folgetags (Strang D + 1 ab 23:25 über den Tageswechsel): Batch D + 1 auf denselben Rohdaten
      const ds1 = dayStart + DAY;
      const f1 = ds1 - WARMUP_MS;
      const nb = join(o.out, `batch-${o.symbol}-${nextDayStr}-${o.trades}-head`);
      const b1 = await cachedBatch(nb, log, () => ({
        spec,
        day: nextDayStr,
        minUsdt,
        x: loadBookExport(exportDir, o.symbol, spec.symId, o.day),
        dataDir,
        workDir: visionOpt.workDir,
        ...(o.trades === 'spool'
          ? { trades: spoolTradeArray(spoolDir, spec, f1, ds1 + 3_600_000) }
          : {}),
      }));
      const live1 = det.pipelines.find((p) => p.day === nextDayStr);
      const lb1 = liveBase(nextDayStr);
      const rev1 = live1 ? live1.revocationsNow() : [];
      const bad1 = live1 ? live1.badRangesNow() : [];
      summary.compareNextDayHead = await compareDay({
        batchBase: nb,
        liveBase: lb1,
        batchUpd: { badRanges: b1.badRanges, dayStart: ds1, dayEnd: ds1 + DAY },
        liveUpd: { badRanges: bad1, revocations: rev1, dayStart: ds1, dayEnd: ds1 + DAY },
        batchHours: [],
        liveHours: [],
        batchGaps: [],
        liveGaps: [],
        ctx: {
          tradeDiffT: [],
          liveLateRanges: rev1.map((r) => ({
            from: r.from,
            to: r.to,
            side: r.side,
            px: r.px,
            ticks: r.ticks,
          })),
          cmpFrom: ds1,
          cmpTo: ds1 + 6 * 60_000,
          batchDataEnd: Infinity,
          batchTo: Infinity,
        },
      });
    }
  }
  writeFileSync(`${base}.summary.json`, JSON.stringify(summary, null, 1));
  rmSync(work, { recursive: true, force: true });
  if (!o.keepFiles) removeLiveFiles(o.out, [base, liveBase(nextDayStr)]);
  return summary;
}

/**
 * Episoden-/Stichproben-Dateien des Live-Laufs und die sortierten Kopien sofort nach dem Vergleich löschen (je Lauf
 * ≈ 0,3–1 GB; Platte schonen). Ergebnis und Zusammenfassung (JSON) bleiben.
 */
function removeLiveFiles(out: string, bases: string[]): void {
  for (const b of bases)
    for (const k of ['episodes', 'probes'])
      for (const f of [`${b}.${k}.tsv`, `${b}.${k}.sorted.tsv`, `${b}.batch.${k}.sorted.tsv`])
        rmSync(f, { force: true });
  void out;
}

/** Freier Platz (GB) im Ausgabeordner; unter `minGb` keinen Lauf beginnen. */
function freeGb(dir: string): number {
  const st = statfsSync(dir);
  return (st.bavail * st.bsize) / 1e9;
}

function lateRanges(result: DayResult, batch: BatchRefResult) {
  return [
    ...result.revocations.map((r) => ({
      from: r.from,
      to: r.to,
      side: r.side,
      px: r.px,
      ticks: r.ticks,
    })),
    ...result.badRanges.filter(
      (r) => !batch.badRanges.some((b) => b.from === r.from && b.to === r.to),
    ),
  ];
}

/** Batch-Ergebnis aus dem Cache oder neu (in temporäre Namen, dann umbenannt). */
async function cachedBatch(
  base: string,
  log: (s: string) => void,
  args: () => Omit<Parameters<typeof runBatchRef>[0], 'outBase'>,
): Promise<BatchRefResult> {
  if (existsSync(`${base}.result.json`))
    return JSON.parse(readFileSync(`${base}.result.json`, 'utf8'));
  const a = args();
  log(`${a.spec.name} ${a.day}: Nachrechnung (unveränderter Batch-Code) …`);
  const tmp = `${base}.tmp${process.pid}`;
  const r = await runBatchRef({ ...a, outBase: tmp });
  for (const k of ['episodes.tsv', 'probes.tsv']) renameSync(`${tmp}.${k}`, `${base}.${k}`);
  writeFileSync(`${base}.result.json`, readFileSync(`${tmp}.result.json`));
  rmSync(`${tmp}.result.json`, { force: true });
  log(`  Batch ${r.state}, ${r.episodes} Episoden, ${(r.runtimeMs / 1000).toFixed(1)} s`);
  return r;
}

function parseOutage(s: string, day: string): { from: number; to: number } {
  const [t, sec] = s.split('+') as [string, string];
  const from = Date.parse(`${day}T${t}Z`);
  return { from, to: from + Number(sec) * 1000 };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const { values } = parseArgs({
    options: {
      symbol: { type: 'string', default: 'BTCUSDT' },
      day: { type: 'string', default: '2026-12-03' },
      trades: { type: 'string', default: 'spool' },
      out: { type: 'string', default: join(HOME, '.cache/orderflow-binance/refill-live-replay') },
      seed: { type: 'string', default: '1' },
      'rest-late-frac': { type: 'string', default: '0' },
      'rest-late-ms': { type: 'string', default: '5000,90000' },
      'lifesign-ms': { type: 'string', default: String(DEFAULT_LIFESIGN_MS) },
      health: { type: 'string', default: 'recorder' },
      'block-ms': { type: 'string', default: '10000' },
      'no-next-day-compare': { type: 'boolean', default: false },
      'stop-after-min': { type: 'string' },
      'health-every-ms': { type: 'string' },
      'keep-files': { type: 'boolean', default: false },
      outage: { type: 'string', multiple: true, default: [] },
      start: { type: 'string' },
      speed: { type: 'string', default: '0' },
      'max-diffs-per-poll': { type: 'string', default: '0' },
      'no-compare': { type: 'boolean', default: false },
      'no-next-day': { type: 'boolean', default: false },
    },
  });
  const trades = values.trades === 'vision' ? 'vision' : 'spool';
  const s = await replay({
    symbol: values.symbol!,
    day: values.day!,
    trades,
    out: values.out!,
    seed: Number(values.seed),
    restLateFrac: Number(values['rest-late-frac']),
    restLateMs: values['rest-late-ms']!.split(',').map(Number) as [number, number],
    lifesignMs: Number(values['lifesign-ms']),
    health: values.health === 'none' ? 'none' : 'recorder',
    blockMs: Number(values['block-ms']),
    nextDayCompare: !values['no-next-day-compare'],
    keepFiles: values['keep-files'],
    ...(values['health-every-ms'] ? { healthEveryMs: Number(values['health-every-ms']) } : {}),
    ...(values['stop-after-min'] ? { stopAfterMs: Number(values['stop-after-min']) * 60_000 } : {}),
    outages: (values.outage as string[]).map((x) => parseOutage(x, values.day!)),
    ...(values.start ? { start: Date.parse(values.start) } : {}),
    speed: Number(values.speed),
    maxDiffsPerPoll: Number(values['max-diffs-per-poll']),
    compare: !values['no-compare'],
    nextDay: !values['no-next-day'],
  });
  const c = s.compare;
  const lines = [
    `${s.symbol} ${s.day} (${s.trades}, Saat ${s.seed}, Start ${s.start})`,
    `  live: ${s.live.episodes} Episoden, Wand ${(s.live.wallMs / 1000).toFixed(1)} s, CPU ${(s.live.cpuMs / 1000).toFixed(1)} s (Detektor ${(s.live.detectorMs / 1000).toFixed(1)} s, Simulation ${(s.live.simMs / 1000).toFixed(1)} s), RSS ${s.live.rssPeakMb} MB, Heap ${s.live.heapPeakMb} MB`,
    `  Verzug nach t_last + 30 s: Mittel ${s.live.latency.meanS} s, p50 ${s.live.latency.p50S} s, p95 ${s.live.latency.p95S} s, max ${s.live.latency.maxS} s`,
    s.batch
      ? `  batch: ${s.batch.state}, ${s.batch.episodes} Episoden, ${(s.batch.runtimeMs / 1000).toFixed(1)} s`
      : '  (Messausschnitt ohne Vergleich)',
  ];
  const rl = s.live.result?.live;
  if (rl)
    lines.push(
      `  verspätete Trades (verworfen): ${rl.lateTrades} (nach Abschluss ${rl.lateAfterClose}), Stillstände ${rl.stalls}, späte REST-Proben (Rückschau) ${rl.lateRestChecked}, probe_late ${rl.probeLate}`,
    );
  if (s.tradeSources)
    lines.push(
      `  Spool↔Vision: nur Vision ${s.tradeSources.onlyVision}, nur Spool ${s.tradeSources.onlySpool}, Felder ${s.tradeSources.fieldDiffs} (REST-gefüllt ${s.tradeSources.restFilled})`,
    );
  if (c)
    lines.push(
      `  Episoden: batch ${c.episodes.batch}, live ${c.episodes.live}, gleich ${c.episodes.equal}, abweichend ${c.episodes.diffs}, davon still ${c.episodes.silent} ${JSON.stringify(c.episodes.byCategory)}`,
      `  Stunden: ${c.hours.compared} verglichen, Zähler gleich ${c.hours.countersEqual}, Hash gleich ${c.hours.hashEqual}; Stichproben gleich ${c.probes.equal}/${c.probes.batch} (live ${c.probes.live}); Lücken gleich ${c.gapsEqual}`,
    );
  const n = s.compareNextDayHead;
  if (n)
    lines.push(
      `  Folgetag 00:00–00:06: batch ${n.episodes.batch}, live ${n.episodes.live}, gleich ${n.episodes.equal}, abweichend ${n.episodes.diffs}, still ${n.episodes.silent} ${JSON.stringify(n.episodes.byCategory)}`,
    );
  console.log(lines.join('\n'));
}
