// Refill R1 – Nachrechnung und Messlauf (docs/KONZEPT-REFILL.md, RUNBOOK „Refill R1").
// Auf dem Server im Compose-Dienst refill-batch (Profil ops, Rolle of_refill, 768 MB), vom Mac über
// deploy/book.sh refill-…; lokal gegen eine Test-DB (OF_DB_*, OF_REFILL_DB_*).
//
//   main.ts day      --symbol BTCUSDT --date 2026-12-03 [--force] [--allow-degrade]   einen Symbol-Tag ersetzen
//   main.ts backfill --from 2026-11-30 --to 2026-12-10 [--symbol S[,S]] [--redo] [--force] [--allow-degrade]
//                                                     Tage aufsteigend, je Tag alle Symbole; ok-Tage nur mit --redo
//   Ein vorhandener ok/tail_pending-Tag wird nie durch schlechtere Daten ersetzt (Rohdaten teilweise abgelaufen,
//   weniger Buchnachrichten, schlechterer Zustand) – nur mit --allow-degrade. Fehlt die Vision-Datei des Tages,
//   wird nie geschrieben.
//   main.ts measure  --symbol S[,S] --date D[,D] [--out DATEI]            Messlauf R0, schreibt NICHTS in die DB
//   main.ts decide   DATEI…                                                Entscheidungsregel F aus Messergebnissen
//   main.ts calib    --episodes DIR --phase tech|tune|test|followup [--cell ID] [--out DIR] [--data DIR] [--work DIR]
//                    [--download] [--symbol S[,S]] [--reps N]
//                                                     Kalibrierung R2 (docs/REFILL-KALIBRIERUNG.md) auf exportierten
//                                                     Dateien (deploy/refill-export.sh) und Vision-aggTrades, OHNE DB;
//                                                     tech = Blindlauf (nur Anzahlen/Laufzeit, keine Zielgröße)
//   main.ts status   [--days 20]                                           Status, Größen, Lücken (nur lesend)
//   main.ts cand     [--from D] [--to D] [--symbol S[,S]] [--all] [--force]  Tagestabelle der Kandidaten (R3b) aus
//                                                     den gespeicherten Episoden nachfüllen (ohne Rohdaten): je fehlendem,
//                                                     veraltetem, nach einer Wiederholung nicht mehr passendem Tag oder
//                                                     nach geänderten Symbol-Einheiten; --all leitet alle Tage neu ab.
//                                                     day/backfill leiten jeden geschriebenen Tag selbst mit ab; einen
//                                                     nur nicht abgeleiteten Tag ziehen sie NICHT nach (das ist cand).
//
// Schutz des laufenden Betriebs: kein Symbol-Tag beginnt im Ruhefenster (OF_REFILL_QUIET_*, Standard 07:45–09:30
// UTC) oder solange Importer/Finalisierung die Sperre 7042025 halten (geprüft vor JEDEM Symbol-Tag; ein Backfill
// hält dann mit Exit 3 an; beides mit --force übergehbar); höchstens ein Lauf
// (Sperre 7042029); book_diff stundenweise mit Pause; Rolle mit statement_timeout.
import { readFileSync, writeFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { getSymbol, RFL_CAND_DV } from '@orderflow/core';
import {
  decideMinNotional,
  REFILL_RULE_VERSION,
  WARMUP_MS,
  type MeasureResult,
} from '@orderflow/core/refill';
import { connect, type Sql } from '@orderflow/db';
import { inQuiet, parseRefillConfig, type RefillAppConfig } from './config.ts';
import { backfillCand } from './cand.ts';
import { runCalib, type CalibPhase } from './calib.ts';
import { cleanWork } from './work.ts';
import {
  dayBounds,
  IMPORTER_LOCK,
  markRun,
  REFILL_LOCK_KEY,
  runDay,
  type RunDayResult,
} from './run-day.ts';

const DAY = 86_400_000;
const log = (s: string) => console.error(`[refill ${new Date().toISOString().slice(11, 19)}] ${s}`);

function days(from: string, to: string): string[] {
  const a = dayBounds(from).dayStart;
  const b = dayBounds(to).dayStart;
  if (b < a) throw new Error('--to vor --from');
  if ((b - a) / DAY > 62) throw new Error('höchstens 62 Tage je Aufruf');
  const out: string[] = [];
  for (let t = a; t <= b; t += DAY) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
}

function summary(r: RunDayResult): string {
  return (
    `${r.symbol} ${r.day}: ${r.state}, ${r.episodes} Episoden, ${r.probes} Stichproben, ` +
    `${(r.runtimeMs / 1000).toFixed(1)} s, RSS ≤ ${r.rssPeakMb} MB, Heap ≤ ${r.heapPeakMb} MB, ` +
    `Buch ${r.book.msgs} Nachr. (${(r.book.bytes / 1048576).toFixed(0)} MB, Proben ${r.book.snapshotsChecked}/` +
    `${r.book.snapshotMismatches} Abw., REST ${r.book.restChecked}/${r.book.restMismatches} Abw., ` +
    `unentdeckt ${r.book.undetectedGaps}), Trades ${r.trades.used} (${r.trades.files.map((f) => `${f.day}:${f.source}`).join(' ')})`
  );
}

async function takeLock(sql: Sql): Promise<void> {
  const [l] = await sql`SELECT pg_try_advisory_lock(${REFILL_LOCK_KEY}) AS ok`;
  if (!l?.ok) throw new Error('ein anderer Refill-Lauf hält die Sperre 7042029 – abgebrochen');
}

/** Ruhefenster und Importer-Sperre – vor jedem Symbol-Tag; liefert den Grund oder null. */
async function blocked(sql: Sql, cfg: RefillAppConfig, force: boolean): Promise<string | null> {
  if (force) return null;
  if (inQuiet(Date.now(), cfg.quiet))
    return 'Ruhefenster (Finalisierung, OF_REFILL_QUIET_FROM/TO) – später fortsetzen oder --force';
  const [i] = await sql`
    SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND classid = 0
                    AND objid = ${IMPORTER_LOCK} AND objsubid = 1 AND granted) AS held`;
  if (i?.held)
    return 'Importer/Finalisierung hält die Sperre 7042025 – später fortsetzen oder --force';
  return null;
}

async function oneDay(
  sql: Sql,
  sqlRead: Sql,
  cfg: RefillAppConfig,
  symbol: string,
  day: string,
  measure: boolean,
  allowDegrade = false,
): Promise<RunDayResult> {
  const spec = getSymbol(symbol);
  const minUsdt = cfg.minUsdt[symbol];
  if (!minUsdt) throw new Error(`keine Mindestgröße für ${symbol} (OF_REFILL_MIN_USDT)`);
  // Rohdaten vollständig? (Vorlauf vor Tagesbeginn, Aufbewahrung 14 Tage)
  const { dayStart } = dayBounds(day);
  const [cov] = await sql`
    SELECT min(ts) AS a FROM book_diff
     WHERE sym_id = ${spec.symId} AND ts >= ${new Date(dayStart - WARMUP_MS - 3_600_000)}
       AND ts < ${new Date(dayStart + DAY + 3_600_000)}`;
  const a = cov?.a ? (cov.a as Date).getTime() : null;
  if (a === null)
    throw new Error(`${symbol} ${day}: keine book_diff-Daten (Aufbewahrung abgelaufen?)`);
  if (a > dayStart - WARMUP_MS)
    log(
      `${symbol} ${day}: Rohdaten erst ab ${new Date(a).toISOString()} – Episoden davor ohne Buch (Kennzeichen)`,
    );
  // Schutz: Rohdaten unvollständig und ein guter Tag liegt vor → ohne --allow-degrade gar nicht erst rechnen
  if (!measure && a > dayStart - WARMUP_MS && !allowDegrade) {
    const [old] = await sql`
      SELECT state FROM refill_status WHERE sym_id = ${spec.symId} AND day = ${day}::date AND rv = ${REFILL_RULE_VERSION}`;
    if (old && (old.state === 'ok' || old.state === 'tail_pending')) {
      const note = `Rohdaten erst ab ${new Date(a).toISOString()}, gespeichert ist ${old.state as string} – nichts gerechnet (--allow-degrade)`;
      await markRun(sql, spec.symId, day, 'refused', note);
      throw new Error(note);
    }
  }
  if (!measure) await markRun(sql, spec.symId, day, 'running', null);
  try {
    const r = await runDay({
      sql,
      sqlRead,
      spec,
      day,
      minUsdt,
      measure,
      trades: { dataDir: cfg.dataDir, workDir: cfg.workDir, download: cfg.download, log },
      workDir: cfg.workDir,
      pauseMs: cfg.pauseMs,
      log,
      rawFrom: a,
      allowDegrade,
    });
    if (!measure && (r.state === 'failed' || r.state === 'refused'))
      await markRun(sql, spec.symId, day, r.state, r.note ?? null);
    return r;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (!measure) await markRun(sql, spec.symId, day, 'failed', msg.slice(0, 500));
    throw e;
  }
}

async function status(sql: Sql, nDays: number): Promise<void> {
  const rows = await sql`
    SELECT s.name, r.day::text AS day, r.rv, r.state, r.n_episodes, r.n_sampled, r.n_probes, r.f_usdt::text AS f,
           r.written_to, r.started_at, r.finished_at, (r.stats->>'runtimeMs')::int AS ms,
           (r.stats->>'rssPeakMb')::int AS rss, r.stats->'checks' AS checks, r.run_state, r.run_started,
           left(coalesce(r.run_note, ''), 160) AS note
      FROM refill_status r JOIN symbol s USING (sym_id)
     WHERE r.day > current_date - ${nDays}::int ORDER BY r.day, s.name`;
  // Tagestabelle (R3b, ab 0024): cand=ok (für genau diesen Lauf und die aktuellen Einheiten abgeleitet),
  // cand=fehlt (gespeicherter Tag ohne passende Ableitung → `cand` ausführen), cand=- (Tag nicht gespeichert)
  const [hasCand] = await sql`SELECT to_regclass('public.refill_cand_day') IS NOT NULL AS ok`;
  const cand = new Map<string, boolean>();
  if (hasCand?.ok)
    for (const c of await sql`
      SELECT s.name || '|' || r.day::text || '|' || r.rv AS k,
             (c.sym_id IS NOT NULL AND c.src_finished IS NOT DISTINCT FROM r.finished_at
              AND c.tick_ref = s.tick_ref_units AND c.units = s.price_unit * s.qty_unit) AS ok
        FROM refill_status r JOIN symbol s USING (sym_id)
        LEFT JOIN refill_cand_day c ON c.sym_id = r.sym_id AND c.day = r.day AND c.rv = r.rv AND c.dv = ${RFL_CAND_DV}
       WHERE r.day > current_date - ${nDays}::int`)
      cand.set(String(c.k), c.ok === true);
  const candOf = (r: Record<string, unknown>) =>
    !hasCand?.ok
      ? 'cand=-'
      : r.state !== 'ok' && r.state !== 'tail_pending'
        ? 'cand=-'
        : cand.get(`${String(r.name)}|${String(r.day)}|${String(r.rv)}`)
          ? 'cand=ok'
          : 'cand=fehlt';
  let missing = 0;
  for (const r of rows) if (candOf(r) === 'cand=fehlt') missing++;
  for (const r of rows)
    console.log(
      [
        'status',
        r.name,
        r.day,
        `rv${r.rv}`,
        r.state,
        `ep=${r.n_episodes ?? '-'}`,
        `sampled=${r.n_sampled ?? '-'}`,
        `probes=${r.n_probes ?? '-'}`,
        `F=${r.f}`,
        `s=${r.ms === null ? '-' : (r.ms / 1000).toFixed(0)}`,
        `rss=${r.rss ?? '-'}`,
        `checks=${JSON.stringify(r.checks ?? {})}`,
        `run=${r.run_state}@${(r.run_started as Date).toISOString()}`,
        candOf(r),
        r.note,
      ].join('|'),
    );
  const sizes = await sql`
    SELECT h.hypertable_name AS t, pg_size_pretty(hypertable_size(format('%I', h.hypertable_name)::regclass)) AS total,
           (SELECT count(*) FROM timescaledb_information.chunks c WHERE c.hypertable_name = h.hypertable_name) AS chunks,
           (SELECT count(*) FROM timescaledb_information.chunks c WHERE c.hypertable_name = h.hypertable_name AND c.is_compressed) AS compressed
      FROM timescaledb_information.hypertables h WHERE h.hypertable_name IN ('refill_episode', 'refill_probe', 'refill_cand') ORDER BY 1`;
  if (missing)
    console.log(
      `cand_missing|${missing}|gespeicherte Tage ohne passende Tagestabelle – deploy/book.sh refill-cand`,
    );
  for (const s of sizes)
    console.log(`size|${s.t}|${s.total}|chunks=${s.chunks}|columnstore=${s.compressed}`);
  const raw = await sql`
    SELECT s.name, min(d.ts) AS a FROM book_diff d JOIN symbol s USING (sym_id) GROUP BY s.name ORDER BY 1`;
  for (const r of raw) console.log(`book_diff_from|${r.name}|${(r.a as Date).toISOString()}`);
  const gaps = await sql`
    SELECT s.name, g.reason, count(*)::int AS n, sum(extract(epoch FROM g.to_ts - g.from_ts))::int AS secs
      FROM refill_gap g JOIN symbol s USING (sym_id) WHERE g.from_ts > now() - make_interval(days => ${nDays})
     GROUP BY 1, 2 ORDER BY 1, 2`;
  for (const g of gaps) console.log(`gap|${g.name}|${g.reason}|n=${g.n}|s=${g.secs}`);
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values: v, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      symbol: { type: 'string' },
      date: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      days: { type: 'string' },
      out: { type: 'string' },
      redo: { type: 'boolean' },
      'allow-degrade': { type: 'boolean' },
      force: { type: 'boolean' },
      all: { type: 'boolean' },
      'row-bytes': { type: 'string' },
      episodes: { type: 'string' },
      phase: { type: 'string' },
      cell: { type: 'string' },
      data: { type: 'string' },
      work: { type: 'string' },
      download: { type: 'boolean' },
      reps: { type: 'string' },
    },
  });
  if (cmd === 'calib') {
    // nur Dateien, keine DB (kein Passwort nötig)
    const phase = v.phase as CalibPhase | undefined;
    if (!phase || !['tech', 'tune', 'test', 'followup'].includes(phase))
      throw new Error('--phase tech|tune|test|followup fehlt');
    if (!v.episodes) throw new Error('--episodes DIR fehlt (Export von deploy/refill-export.sh)');
    const reps = v.reps === undefined ? undefined : Number(v.reps);
    if (reps !== undefined && !(Number.isInteger(reps) && reps >= 100 && reps <= 100_000))
      throw new Error('--reps in 100 … 100 000');
    const r = await runCalib({
      episodesDir: v.episodes,
      outDir: v.out ?? `refill-calib-${phase}`,
      phase,
      cellId: v.cell,
      symbols: v.symbol?.split(',').map((x) => x.trim()),
      reps,
      trades: {
        dataDir: v.data ?? process.env.OF_DATA_DIR?.trim() ?? 'data',
        workDir: v.work ?? process.env.OF_REFILL_WORK_DIR?.trim() ?? 'data/refill-work',
        download: !!v.download,
        log,
      },
      log,
    });
    log(`calib ${phase}: ${r.summary}`);
    return r.code;
  }
  if (cmd === 'decide') {
    const res = positionals.flatMap((f) => {
      const j = JSON.parse(readFileSync(f, 'utf8')) as MeasureResult | MeasureResult[];
      return Array.isArray(j) ? j : [j];
    });
    const bpr = v['row-bytes'] ? Number(v['row-bytes']) : undefined;
    console.log(
      JSON.stringify(decideMinNotional(res, bpr ? { compressedRowBytes: bpr } : {}), null, 1),
    );
    return 0;
  }
  const cfg = parseRefillConfig(process.env);
  const sql = connect(cfg.db, cfg.db.database, { applicationName: 'orderflow-refill' });
  const sqlRead = connect(cfg.db, cfg.db.database, { applicationName: 'orderflow-refill-read' });
  try {
    if (cmd === 'status') {
      await sql`SET default_transaction_read_only = on`;
      await status(sql, Number(v.days ?? 20));
      return 0;
    }
    const syms = (v.symbol ?? 'BTCUSDT,ETHUSDT').split(',').map((s) => s.trim());
    for (const s of syms) getSymbol(s);
    await sqlRead`SET default_transaction_read_only = on`;
    if (cmd === 'cand') {
      // nur Ableitung aus refill_episode (keine Rohdaten); dieselbe Sperre wie die Nachrechnung
      await takeLock(sql);
      const r = await backfillCand(
        sql,
        syms.map((x) => getSymbol(x).symId),
        v.from ?? '2000-01-01',
        v.to ?? '2999-12-31',
        REFILL_RULE_VERSION,
        !!v.all,
        log,
        () => blocked(sql, cfg, !!v.force),
      );
      log(`cand: ${r.days} Symbol-Tage abgeleitet, ${r.rows} Kandidaten`);
      console.log(JSON.stringify({ cand: r }));
      // wie der Tageslauf: im Ruhefenster bzw. bei gehaltener Importer-Sperre Exit 3 (später erneut aufrufen)
      return r.stopped ? 3 : 0;
    }
    if (cmd === 'measure' || cmd === 'day' || cmd === 'backfill') {
      await takeLock(sql);
      const n = cleanWork(cfg.workDir);
      if (n) log(`Arbeitsverzeichnis: ${n} alte Dateien entfernt`);
    }
    if (cmd === 'measure') {
      if (!v.date) throw new Error('--date fehlt');
      const out: MeasureResult[] = [];
      for (const d of v.date.split(','))
        for (const s of syms) {
          const why = await blocked(sql, cfg, !!v.force);
          if (why) throw new Error(why);
          const r = await oneDay(sql, sqlRead, cfg, s, d.trim(), true);
          log(summary(r));
          out.push(r.measure!);
        }
      const text = JSON.stringify(out, null, 1);
      if (v.out) writeFileSync(v.out, text);
      else console.log(text);
      console.error(JSON.stringify(decideMinNotional(out)));
      return 0;
    }
    if (cmd === 'day' || cmd === 'backfill') {
      const list = cmd === 'day' ? [v.date ?? ''] : days(v.from ?? '', v.to ?? '');
      if (cmd === 'day' && !v.date) throw new Error('--date fehlt');
      const yesterday = new Date(Math.floor(Date.now() / DAY) * DAY - DAY)
        .toISOString()
        .slice(0, 10);
      let rc = 0;
      for (const d of list) {
        if (d > yesterday) throw new Error(`${d}: höchstens gestern (${yesterday})`);
        for (const s of syms) {
          const why = await blocked(sql, cfg, !!v.force);
          if (why) {
            log(`angehalten vor ${s} ${d}: ${why}`);
            return 3;
          }
          if (cmd === 'backfill' && !v.redo) {
            const [st] = await sql`
              SELECT state FROM refill_status
               WHERE sym_id = ${getSymbol(s).symId} AND day = ${d}::date AND rv = ${REFILL_RULE_VERSION}`;
            if (st?.state === 'ok') {
              log(`${s} ${d}: schon ok – übersprungen (--redo zum Wiederholen)`);
              continue;
            }
          }
          try {
            const r = await oneDay(sql, sqlRead, cfg, s, d, false, !!v['allow-degrade']);
            log(summary(r));
            console.log(
              JSON.stringify({
                symbol: s,
                day: d,
                state: r.state,
                episodes: r.episodes,
                sampled: r.sampled,
                note: r.note,
                checks: r.checks,
              }),
            );
            if (r.state === 'failed' || r.state === 'refused') {
              log(`${s} ${d}: ${r.note ?? r.state}`);
              rc = 1;
            }
          } catch (e) {
            log(`${s} ${d}: FEHLER ${e instanceof Error ? e.message : String(e)}`);
            rc = 1;
            if (cmd === 'day') throw e;
          }
        }
      }
      return rc;
    }
    console.error(
      'Verwendung: main.ts day|backfill|cand|measure|decide|calib|status … (siehe Kopf der Datei)',
    );
    return 2;
  } finally {
    await sql`SELECT pg_advisory_unlock_all()`.catch(() => {});
    await sql.end();
    await sqlRead.end();
  }
}

main(process.argv.slice(2)).then(
  (c) => {
    process.exitCode = c;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
