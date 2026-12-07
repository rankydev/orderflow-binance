// Ein Symbol-Tag nachrechnen: Buchstrom (DB) und aggTrades (Vision-Dateien) nach T zusammenführen, Engine,
// Ausgabe in Zwischendateien und dann in EINER Transaktion den Tag ersetzen (idempotent) – oder im Messlauf nur
// Verteilungen liefern (schreibt nichts in die DB).
import { closeSync, createReadStream, mkdirSync, openSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { SymbolSpec } from '@orderflow/core';
import {
  bookEventT,
  RefillEngine,
  RefillMeasure,
  REFILL_RULE_VERSION,
  RULE,
  TAIL_MS,
  WARMUP_MS,
  type EpisodeRow,
  type MeasureResult,
  type ProbeRow,
  type RefillBookEvent,
  type RefillDayResult,
  type TradeIn,
} from '@orderflow/core/refill';
import type { Sql } from '@orderflow/db';
import { bookEvents, dbBookStore, newBookStats, type BookSourceStats } from './book-source.ts';
import {
  EPISODE_COLS,
  episodeText,
  GAP_COLS,
  gapText,
  HOUR_COLS,
  hourText,
  PROBE_COLS,
  probeText,
} from './rows.ts';
import {
  newTradeStats,
  tradeEvents,
  type TradeSourceOptions,
  type TradeSourceStats,
} from './trade-source.ts';

const DAY = 86_400_000;

/** Eigene Sperre: höchstens ein Nachrechnungslauf gleichzeitig (Schlüssel neben 7042025–7042028). */
export const REFILL_LOCK_KEY = 7_042_029;
/** Sperre des Importers bzw. der Finalisierung (apps/importer IMPORTER_LOCK_KEY). */
export const IMPORTER_LOCK = 7_042_025;

export interface RunDayOptions {
  /** Verbindung für Abfragen und Schreiben */
  sql: Sql;
  /** zweite Verbindung nur für den book_diff-Cursor */
  sqlRead: Sql;
  spec: SymbolSpec;
  day: string;
  minUsdt: number;
  measure: boolean;
  trades: TradeSourceOptions;
  workDir: string;
  pauseMs: number;
  log: (s: string) => void;
}

export interface RunDayResult {
  symbol: string;
  day: string;
  state: 'ok' | 'tail_pending' | 'failed' | 'measured';
  episodes: number;
  probes: number;
  runtimeMs: number;
  rssPeakMb: number;
  heapPeakMb: number;
  engine: RefillDayResult['stats'];
  book: BookSourceStats;
  trades: Omit<TradeSourceStats, 'files'> & { files: { day: string; source: string }[] };
  checks: Record<string, unknown>;
  measure?: MeasureResult;
}

class Spool {
  private fd: number;
  private buf: string[] = [];
  private len = 0;
  rows = 0;
  readonly path: string;
  constructor(path: string) {
    this.path = path;
    this.fd = openSync(path, 'w', 0o600);
  }
  add(s: string): void {
    this.buf.push(s);
    this.len += s.length;
    this.rows++;
    if (this.len > 1 << 20) this.flush();
  }
  flush(): void {
    if (this.buf.length) writeSync(this.fd, this.buf.join(''));
    this.buf = [];
    this.len = 0;
  }
  close(): void {
    this.flush();
    closeSync(this.fd);
  }
}

export function dayBounds(day: string): { dayStart: number; dayEnd: number } {
  const dayStart = Date.parse(`${day}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(dayStart))
    throw new Error(`Tag ungültig: ${day}`);
  return { dayStart, dayEnd: dayStart + DAY };
}

export async function runDay(o: RunDayOptions): Promise<RunDayResult> {
  const t0 = Date.now();
  const { spec, day } = o;
  const { dayStart, dayEnd } = dayBounds(day);
  const from = dayStart - WARMUP_MS;
  const to = dayEnd + TAIL_MS;
  const notionalPerUsdt = 10 ** (spec.priceDecimals + spec.qtyDecimals);
  const minNotional = Math.round(o.minUsdt * notionalPerUsdt);
  const measure = o.measure
    ? new RefillMeasure({
        symbol: spec.name,
        day,
        notionalPerUsdt,
        lotsPerUnit: 10 ** spec.qtyDecimals,
      })
    : null;
  mkdirSync(o.workDir, { recursive: true });
  const base = join(o.workDir, `refill-${spec.name}-${day}-${process.pid}`);
  const epSpool = measure ? null : new Spool(`${base}.episodes.tsv`);
  const prSpool = measure ? null : new Spool(`${base}.probes.tsv`);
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
      // Messlauf: alle Kandidaten ab dem kleinsten zählen (die Verteilung je F wird daraus gefiltert)
      minNotional: measure ? 1_000 * notionalPerUsdt : minNotional,
      dayStart,
      dayEnd,
      dayIndex: dayStart / DAY,
      probes: true,
      ...(measure ? { onEnded: (e) => measure.ended(e) } : {}),
    },
    {
      episode: (r: EpisodeRow) => (measure ? measure.episode(r) : epSpool!.add(episodeText(r))),
      probe: (r: ProbeRow) => (measure ? measure.probe() : prSpool!.add(probeText(r))),
    },
  );
  const bstats = newBookStats();
  const tstats = newTradeStats();
  try {
    const bookIt = bookEvents(
      dbBookStore(o.sql, o.sqlRead, spec.symId, bstats),
      from,
      to,
      bstats,
      o.pauseMs,
    )[Symbol.asyncIterator]();
    const tradeIt = tradeEvents(spec, from, to, o.trades, tstats)[Symbol.asyncIterator]();
    let b = await bookIt.next();
    let t = await tradeIt.next();
    let bc = -Infinity;
    let tc = -Infinity;
    let k = 0;
    let missingSeen = 0;
    const dataEnd = () => {
      let e = to;
      for (const m of tstats.missing)
        if (m.to > dayStart) e = Math.min(e, Math.max(m.from, dayStart));
      return e;
    };
    const pendingGaps: RefillBookEvent[] = [];
    for (;;) {
      // fehlende Tradedateien als Lücke (Kennzeichen GAP_DETECTOR), eingeordnet bei ihrem Beginn
      while (missingSeen < tstats.missing.length) {
        const m = tstats.missing[missingSeen++]!;
        pendingGaps.push({
          k: 'gap',
          from: m.from,
          to: m.to,
          reason: 'trades_missing',
          book: false,
        });
      }
      const bt = b.done ? Infinity : Math.max(bookEventT(b.value), bc);
      const tt = t.done ? Infinity : Math.max((t.value as TradeIn).T, tc);
      const nt = Math.min(bt, tt);
      while (
        pendingGaps.length &&
        bookEventT(pendingGaps[0]!) <= nt &&
        bookEventT(pendingGaps[0]!) < to
      ) {
        const g = pendingGaps.shift()!;
        eng.book(g);
        bc = Math.max(bc, bookEventT(g));
      }
      // Datenende: ab dem ersten fehlenden Tradetag nach Tagesbeginn nichts mehr verarbeiten (auch kein Buch),
      // damit offene Messpunkte als tail_open enden statt mit fehlenden Trades gerechnet zu werden
      if (Math.min(bt, tt) >= dataEnd()) break;
      if (bt <= tt) {
        eng.book(b.value as RefillBookEvent);
        bc = bt;
        b = await bookIt.next();
      } else {
        eng.trade(t.value as TradeIn);
        tc = tt;
        t = await tradeIt.next();
      }
      if (++k % 200_000 === 0) sample();
    }
    // vorzeitig beendete Quellen schließen (offener book_diff-Cursor blockiert sonst die Verbindung)
    await bookIt.return?.(undefined);
    await tradeIt.return?.(undefined);
    const endT = dataEnd();
    const res = eng.finish(endT);
    sample();
    epSpool?.close();
    prSpool?.close();
    // Plausibilität: Σ G aller Episoden (nach t0) gegen Σ Trades (nach T) je Seite – Unterschied nur durch
    // Episoden über die Tagesgrenze
    const sums: Record<string, number> = {};
    for (const h of res.hours) {
      const s = h.side === 1 ? 'bid' : 'ask';
      sums[`gAll_${s}`] = (sums[`gAll_${s}`] ?? 0) + h.gAll;
      sums[`qTrades_${s}`] = (sums[`qTrades_${s}`] ?? 0) + h.qTrades;
    }
    const dayMissing = tstats.missing.some((m) => m.day === day);
    const state: RunDayResult['state'] = measure
      ? 'measured'
      : dayMissing
        ? 'failed'
        : res.stats.tailOpen > 0 || endT < to
          ? 'tail_pending'
          : 'ok';
    const result: RunDayResult = {
      symbol: spec.name,
      day,
      state,
      episodes: res.stats.episodesStored,
      probes: res.stats.probes,
      runtimeMs: Date.now() - t0,
      rssPeakMb: Math.round(rssPeak / 1048576),
      heapPeakMb: Math.round(heapPeak / 1048576),
      engine: res.stats,
      book: bstats,
      trades: { ...tstats, files: tstats.files.map((f) => ({ day: f.day, source: f.source })) },
      checks: {
        ...sums,
        snapshotMismatches: bstats.snapshotMismatches,
        restMismatches: bstats.restMismatches,
        undetectedGaps: bstats.undetectedGaps,
        gaps: res.gaps.length,
      },
    };
    if (measure) {
      result.measure = measure.result({
        runtimeMs: result.runtimeMs,
        rssPeakMb: result.rssPeakMb,
        heapPeakMb: result.heapPeakMb,
        bookMsgs: res.stats.bookMsgs,
        trades: res.stats.trades,
        checks: result.checks,
      });
      return result;
    }
    await writeDay(o.sql, spec.symId, day, res, epSpool!, prSpool!, {
      state,
      minNotional,
      minUsdt: o.minUsdt,
      endT,
      result,
    });
    result.runtimeMs = Date.now() - t0;
    return result;
  } finally {
    if (epSpool) rmSync(epSpool.path, { force: true });
    if (prSpool) rmSync(prSpool.path, { force: true });
  }
}

/** Den Tag in einer Transaktion ersetzen: komprimierte Chunks entpacken, löschen, COPY, Status. */
async function writeDay(
  sql: Sql,
  symId: number,
  day: string,
  res: RefillDayResult,
  ep: Spool,
  pr: Spool,
  m: { state: string; minNotional: number; minUsdt: number; endT: number; result: RunDayResult },
): Promise<void> {
  const { dayStart, dayEnd } = dayBounds(day);
  const a = new Date(dayStart);
  const b = new Date(dayEnd);
  const rv = REFILL_RULE_VERSION;
  const params = {
    rv,
    rule: RULE,
    warmupMs: WARMUP_MS,
    tailMs: TAIL_MS,
    minUsdt: m.minUsdt,
  };
  const stats = { ...m.result, measure: undefined };
  await sql.begin(async (tx) => {
    await tx`SET LOCAL statement_timeout = '600s'`;
    await tx`SELECT of_refill_open_day(${day}::date)`;
    await tx`DELETE FROM refill_episode WHERE sym_id = ${symId} AND t0 >= ${a} AND t0 < ${b} AND rv = ${rv}`;
    await tx`DELETE FROM refill_probe WHERE sym_id = ${symId} AND ts >= ${a} AND ts < ${b} AND rv = ${rv}`;
    await tx`DELETE FROM refill_hour WHERE sym_id = ${symId} AND day = ${day}::date AND rv = ${rv}`;
    await tx`DELETE FROM refill_gap WHERE sym_id = ${symId} AND from_ts >= ${a} AND from_ts < ${b} AND rv = ${rv}`;
    const copyFile = async (table: string, cols: string[], path: string) => {
      const w = await tx.unsafe(`COPY ${table} (${cols.join(', ')}) FROM STDIN`).writable();
      await pipeline(createReadStream(path), w);
    };
    const copyText = async (table: string, cols: string[], text: string) => {
      if (!text) return;
      const w = await tx.unsafe(`COPY ${table} (${cols.join(', ')}) FROM STDIN`).writable();
      w.end(text);
      await new Promise<void>((res2, rej) => {
        w.on('finish', () => res2());
        w.on('error', rej);
      });
    };
    if (ep.rows) await copyFile('refill_episode', EPISODE_COLS, ep.path);
    if (pr.rows) await copyFile('refill_probe', PROBE_COLS, pr.path);
    await copyText(
      'refill_hour',
      HOUR_COLS,
      res.hours.map((h) => hourText(symId, day, rv, h)).join(''),
    );
    await copyText('refill_gap', GAP_COLS, res.gaps.map((g) => gapText(symId, rv, g)).join(''));
    await tx`
      INSERT INTO refill_status (sym_id, day, rv, state, src, min_notional, f_usdt, written_to, n_episodes,
                                 n_probes, started_at, finished_at, params, stats, note)
      VALUES (${symId}, ${day}::date, ${rv}, ${m.state}, 1, ${m.minNotional}, ${m.minUsdt},
              ${new Date(Math.min(m.endT, dayEnd))}, ${ep.rows}, ${pr.rows},
              now() - make_interval(secs => ${m.result.runtimeMs / 1000}), now(),
              ${tx.json(params as never)}, ${tx.json(JSON.parse(JSON.stringify(stats)) as never)}, NULL)
      ON CONFLICT (sym_id, day) DO UPDATE SET
        rv = EXCLUDED.rv, state = EXCLUDED.state, src = EXCLUDED.src, min_notional = EXCLUDED.min_notional,
        f_usdt = EXCLUDED.f_usdt, written_to = EXCLUDED.written_to, n_episodes = EXCLUDED.n_episodes,
        n_probes = EXCLUDED.n_probes, started_at = EXCLUDED.started_at, finished_at = EXCLUDED.finished_at,
        params = EXCLUDED.params, stats = EXCLUDED.stats, note = NULL`;
  });
}

/** Status „running" (sichtbar während des Laufs) bzw. „failed" mit Grund. */
export async function markStatus(
  sql: Sql,
  symId: number,
  day: string,
  state: 'running' | 'failed',
  minUsdt: number,
  minNotional: number,
  note: string | null,
): Promise<void> {
  await sql`
    INSERT INTO refill_status (sym_id, day, rv, state, src, min_notional, f_usdt, started_at, note)
    VALUES (${symId}, ${day}::date, ${REFILL_RULE_VERSION}, ${state}, 1, ${minNotional}, ${minUsdt}, now(), ${note})
    ON CONFLICT (sym_id, day) DO UPDATE SET state = EXCLUDED.state, note = EXCLUDED.note,
      started_at = CASE WHEN EXCLUDED.state = 'running' THEN now() ELSE refill_status.started_at END,
      finished_at = CASE WHEN EXCLUDED.state = 'failed' THEN now() ELSE NULL END`;
}
