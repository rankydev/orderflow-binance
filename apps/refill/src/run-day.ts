// Ein Symbol-Tag nachrechnen: Buchstrom (DB) und aggTrades (Vision-Dateien) nach T zusammenführen, Engine,
// Ausgabe in Zwischendateien und dann in EINER Transaktion den Tag ersetzen (idempotent) – oder im Messlauf nur
// Verteilungen liefern (schreibt nichts in die DB).
import { closeSync, createReadStream, mkdirSync, openSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import type { SymbolSpec } from '@orderflow/core';
import {
  RefillEngine,
  RefillMeasure,
  REFILL_RULE_VERSION,
  FLAG,
  RULE,
  TAIL_MS,
  WARMUP_MS,
  type EpisodeRow,
  type MeasureResult,
  type ProbeRow,
  type RefillDayResult,
} from '@orderflow/core/refill';
import type { Sql } from '@orderflow/db';
import { bookEvents, dbBookStore, newBookStats, type BookSourceStats } from './book-source.ts';
import { deriveCandDay } from './cand.ts';
import { feed } from './merge-loop.ts';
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
/**
 * Wie weit der Buchstrom über das Datenende hinaus gelesen wird, um die nächste Probe zu sehen (periodic alle 60 s,
 * REST alle 5 min; 15 min Reserve gegen eine Verbindungspause). Nur Probe, keine Episoden.
 */
export const PROBE_LOOKAHEAD_MS = 15 * 60_000;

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
  /** Beginn der book_diff-Daten im Abfragefenster (für den Schutz gegen Verschlechterung) */
  rawFrom?: number | null;
  /** einen vorhandenen ok/tail_pending-Tag auch durch schlechtere Daten ersetzen */
  allowDegrade?: boolean;
}

export interface RunDayResult {
  symbol: string;
  day: string;
  state: 'ok' | 'tail_pending' | 'failed' | 'refused' | 'measured';
  note?: string;
  episodes: number;
  sampled: number;
  rawFrom: number | null;
  rawLate: boolean;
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
        symId: spec.symId,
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
      // Buch über das Datenende hinaus lesen: die nächste Probe nach Tagesende entscheidet, ob die letzten Episoden
      // des Tages aus einem falschen Buch stammen (Nachlauf, höchstens 15 min; die Engine bekommt nur bis `to`)
      to + PROBE_LOOKAHEAD_MS,
      bstats,
      o.pauseMs,
    )[Symbol.asyncIterator]();
    const tradeIt = tradeEvents(spec, from, to, o.trades, tstats)[Symbol.asyncIterator]();
    const endT = await feed(eng, bookIt, tradeIt, {
      to,
      dayStart,
      missing: tstats.missing,
      onTick: sample,
      closeBook: false,
    });
    // Nachlauf nur für die Proben: weiterlesen, bis eine Probe nach dem Datenende bestanden hat oder eine
    // abweicht (dann liegt ein Zeitraum in bstats.badRanges, writeDay kennzeichnet die betroffenen Zeilen)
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
    // nach dem Ende erkannte Abweichungen auch als Lücke des Tages vermerken
    for (const r of lateBad) {
      const a = Math.max(r.from, dayStart);
      const b = Math.min(r.to, dayEnd);
      if (a <= b) res.gaps.push({ from: a, to: b, reason: r.reason });
    }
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
    const rawLate =
      o.rawFrom === undefined || o.rawFrom === null || o.rawFrom > dayStart - WARMUP_MS;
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
      sampled: res.stats.episodesSampled,
      rawFrom: o.rawFrom ?? null,
      rawLate,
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
        badRanges: bstats.badRanges.length,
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
    // Nie bei fehlender Tradedatei schreiben; gute Tage nie still durch schlechtere ersetzen (Rohdaten abgelaufen)
    if (state === 'failed') {
      result.note = `Vision-Datei ${day} fehlt – nichts geschrieben`;
      return result;
    }
    const why = await degradeReason(o.sql, spec.symId, day, result, state);
    if (why && !o.allowDegrade) {
      result.state = 'refused';
      result.note = `schlechter als der gespeicherte Tag (${why}) – nichts geschrieben; übergehen mit --allow-degrade`;
      return result;
    }
    await writeDay(o.sql, spec.symId, day, res, epSpool!, prSpool!, bstats.badRanges, {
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
  bad: readonly { from: number; to: number }[],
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
    // Probe-Abweichung erst nach dem Abschluss früherer Episoden erkannt: Zeitraum seit der letzten guten Probe
    // nachträglich kennzeichnen (±30 s wie jede Buchlücke)
    for (const r of bad) {
      const lo = new Date(r.from - RULE.GAP_GUARD_MS);
      const hi = new Date(r.to + RULE.GAP_GUARD_MS);
      await tx`UPDATE refill_episode SET flags = flags | ${FLAG.GAP_BOOK}
                WHERE sym_id = ${symId} AND rv = ${rv} AND t0 >= ${a} AND t0 < ${b} AND t0 <= ${hi} AND t_last >= ${lo}`;
      await tx`UPDATE refill_probe SET flags = flags | ${FLAG.GAP_BOOK}
                WHERE sym_id = ${symId} AND rv = ${rv} AND ts >= ${a} AND ts < ${b} AND ts BETWEEN ${lo} AND ${hi}`;
    }
    await tx`
      INSERT INTO refill_status (sym_id, day, rv, state, src, min_notional, f_usdt, written_to, n_episodes,
                                 n_sampled, n_probes, started_at, finished_at, params, stats, run_state,
                                 run_started, run_note)
      VALUES (${symId}, ${day}::date, ${rv}, ${m.state}, 1, ${m.minNotional}, ${m.minUsdt},
              ${new Date(Math.min(m.endT, dayEnd))}, ${m.result.episodes}, ${m.result.sampled}, ${pr.rows},
              now() - make_interval(secs => ${m.result.runtimeMs / 1000}), now(),
              ${tx.json(params as never)}, ${tx.json(JSON.parse(JSON.stringify(stats)) as never)}, 'done',
              now() - make_interval(secs => ${m.result.runtimeMs / 1000}), NULL)
      ON CONFLICT (sym_id, day, rv) DO UPDATE SET
        state = EXCLUDED.state, src = EXCLUDED.src, min_notional = EXCLUDED.min_notional,
        f_usdt = EXCLUDED.f_usdt, written_to = EXCLUDED.written_to, n_episodes = EXCLUDED.n_episodes,
        n_sampled = EXCLUDED.n_sampled, n_probes = EXCLUDED.n_probes, started_at = EXCLUDED.started_at,
        finished_at = EXCLUDED.finished_at, params = EXCLUDED.params, stats = EXCLUDED.stats,
        run_state = 'done', run_note = NULL`;
    // Tagestabelle der Kandidaten (R3b) in derselben Transaktion: konsistent mit den Episoden und refill_status
    await deriveCandDay(tx as unknown as Parameters<typeof deriveCandDay>[0], symId, day, rv);
  });
}

/**
 * Laufzustand (running/failed/refused) – getrennt von den gespeicherten Daten: state, Zähler und Statistik eines
 * geschriebenen Tages bleiben unverändert, bis ein Lauf ihn tatsächlich ersetzt.
 */
export async function markRun(
  sql: Sql,
  symId: number,
  day: string,
  run: 'running' | 'failed' | 'refused',
  note: string | null,
): Promise<void> {
  await sql`
    INSERT INTO refill_status (sym_id, day, rv, state, src, run_state, run_started, run_note)
    VALUES (${symId}, ${day}::date, ${REFILL_RULE_VERSION}, 'none', 1, ${run}, now(), ${note})
    ON CONFLICT (sym_id, day, rv) DO UPDATE SET run_state = EXCLUDED.run_state, run_note = EXCLUDED.run_note,
      run_started = CASE WHEN EXCLUDED.run_state = 'running' THEN now() ELSE refill_status.run_started END`;
}

/** Ist der neue Lauf schlechter als der gespeicherte Tag? (null = nicht schlechter bzw. nichts gespeichert) */
export async function degradeReason(
  sql: Sql,
  symId: number,
  day: string,
  r: RunDayResult,
  state: string,
): Promise<string | null> {
  const [old] = await sql`
    SELECT state, (stats->'book'->>'msgs')::bigint AS msgs, (stats->>'rawLate')::boolean AS raw_late
      FROM refill_status WHERE sym_id = ${symId} AND day = ${day}::date AND rv = ${REFILL_RULE_VERSION}`;
  if (!old || (old.state !== 'ok' && old.state !== 'tail_pending')) return null;
  const rank = (s: string) => (s === 'ok' ? 2 : s === 'tail_pending' ? 1 : 0);
  if (rank(state) < rank(old.state as string))
    return `Zustand ${state} statt ${old.state as string}`;
  if (r.rawLate && old.raw_late === false)
    return 'Rohdaten beginnen nach dem Vorlauf (Aufbewahrung abgelaufen?)';
  if (old.msgs !== null && r.book.msgs < Number(old.msgs))
    return `weniger Buchnachrichten (${r.book.msgs} < ${Number(old.msgs)})`;
  return null;
}
