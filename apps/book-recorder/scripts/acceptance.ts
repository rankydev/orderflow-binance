// Abnahme eines lokalen Probelaufs des Orderbuch-Recorders (Etappe A) – kein Test, nicht in
// `npm test`. Liest nur (Health per GET, DB-Sitzung read-only), außer mit --compress (nur auf einer
// Wegwerf-DB: wandelt die Chunks des Laufs in den Columnstore, um die komprimierte Größe zu messen).
//
//   node scripts/acceptance.ts watch  --minutes 20 [--health http://127.0.0.1:7702/health] [--pid <pid>] [--out samples.csv]
//   node scripts/acceptance.ts report --from <ISO> --to <ISO> [--compress] [--rss-limit-mb 512] [--samples samples.csv]
//
// watch: alle 10 s Health + RSS/CPU des Prozesses (ps) als CSV.
// report: je Symbol Nachrechnen (book_1m ← book_diff), Schnappschuss- und Ketten-Probe, Selbst-
//   prüfungen (aus book_status.details), Lücken, Liquidationen; Größen je Tabelle (roh, mit
//   --compress auch komprimiert), Hochrechnung pro Tag/Monat und für die Aufbewahrung der
//   Rohdaten; Kosten zweier Zwischenstufen ohne Rohdaten (1-s-Aggregat je Zeile, Lebenslauf großer
//   Stufen) aus den gespeicherten Diffs. Exit 0 nur, wenn alle Kriterien erfüllt sind:
//   0 unentdeckte Sequenzlücken, 0 Abweichungen, alle Selbstprüfungen bestanden (≥ 1), RSS unter
//   der Grenze, Schreibrückstand begrenzt (Warteschlange nie über 50 % der Grenze, keine Verluste).
import { getSymbol, MinuteAggregator, parseConfig, type BookMsg } from '@orderflow/core';
import { connect } from '@orderflow/db';
// --compress wandelt Chunks um: nur auf einer Test-/Probe-DB (Muster *_test*, *_probe*)
import { assertTestDatabase } from '@orderflow/importer';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { loadBlocks, loadGaps, loadSnaps, snapBefore, verifyRange } from '../src/store.ts';

const { positionals, values: v } = parseArgs({
  allowPositionals: true,
  options: {
    minutes: { type: 'string', default: '20' },
    health: { type: 'string', default: 'http://127.0.0.1:7702/health' },
    pid: { type: 'string' },
    out: { type: 'string', default: 'samples.csv' },
    samples: { type: 'string' },
    from: { type: 'string' },
    to: { type: 'string' },
    compress: { type: 'boolean', default: false },
    'rss-limit-mb': { type: 'string', default: '512' },
    'row-ticks': { type: 'string', default: '10' },
    symbols: { type: 'string', default: 'BTCUSDT,ETHUSDT' },
  },
});

interface Sample {
  t: number;
  healthy: boolean;
  rssMb: number;
  heapMb: number;
  cpu: number | null;
  queueBytes: number;
  writes: number;
  depthMsgs: number;
}

async function watch(): Promise<number> {
  const until = Date.now() + Number(v.minutes) * 60_000;
  writeFileSync(v.out!, 't,healthy,rssMb,heapMb,cpu,queueBytes,writes,depthMsgs,reasons\n');
  let n = 0;
  while (Date.now() < until) {
    let line: string;
    try {
      const r = await fetch(v.health!, { signal: AbortSignal.timeout(5000) });
      const txt = await r.text();
      writeFileSync(`${v.out!}.last.json`, txt);
      const h = JSON.parse(txt) as {
        healthy: boolean;
        rssMb: number;
        heapUsedMb: number;
        reasons: string[];
        writer: { queueBytes: number; writes: number };
        depthWs: { messages: number };
      };
      let cpu: number | null = null;
      if (v.pid) {
        const ps = execFileSync('ps', ['-o', '%cpu=', '-p', v.pid]).toString().trim();
        cpu = Number(ps);
      }
      line = `${Date.now()},${h.healthy},${h.rssMb},${h.heapUsedMb},${cpu ?? ''},${h.writer.queueBytes},${h.writer.writes},${h.depthWs.messages},"${h.reasons.join('; ')}"\n`;
    } catch (e) {
      line = `${Date.now()},false,,,,,,,"health: ${String(e).slice(0, 80)}"\n`;
    }
    appendFileSync(v.out!, line);
    if (++n % 30 === 0) console.log(line.trim());
    await sleep(10_000);
  }
  return 0;
}

function readSamples(path: string): Sample[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .trim()
    .split('\n')
    .slice(1)
    .map((l) => l.split(','))
    .filter((c) => c[2] !== '')
    .map((c) => ({
      t: Number(c[0]),
      healthy: c[1] === 'true',
      rssMb: Number(c[2]),
      heapMb: Number(c[3]),
      cpu: c[4] === '' ? null : Number(c[4]),
      queueBytes: Number(c[5]),
      writes: Number(c[6]),
      depthMsgs: Number(c[7]),
    }));
}

/**
 * Zwischenstufen ohne Rohdaten, aus den Diffs geschätzt: (a) 1-s-Aggregat je Zeile wie book_1m
 * (Zeilen je Sekunde = Zeilen mit Menge oder Änderung; mit demselben Aggregator, Minute → Sekunde
 * skaliert über eine Zeitverschiebung ist nicht möglich, daher eigene Zählung), (b) Lebenslauf
 * großer Stufen (Notional ≥ Schwelle, Ende bei < Schwelle/2).
 */
function intermediate(
  msgs: BookMsg[],
  snap0: { levels: { side: number; px: number; q: number }[] },
  rowPx: number,
  pxDec: number,
  qDec: number,
  thrUsd: number,
) {
  const book = new Map<number, number>();
  for (const l of snap0.levels) book.set(l.px * 2 + l.side, l.q);
  const rows = new Map<number, number>();
  const rowKey = (k: number) => Math.floor(Math.floor(k / 2) / rowPx) * 2 + (k % 2);
  for (const [k, q] of book) rows.set(rowKey(k), (rows.get(rowKey(k)) ?? 0) + q);
  let sec = -1;
  let rowSeconds = 0;
  let changedRowSeconds = 0;
  let seconds = 0;
  const changed = new Set<number>();
  const usd = (px: number, q: number) => (px / 10 ** pxDec) * (q / 10 ** qDec);
  const open = new Map<number, number>();
  let lifecycles = 0;
  let lifeSamples = 0; // Zwischenstände (neues Maximum) – Obergrenze für Ereigniszeilen
  for (const m of msgs) {
    const s = Math.floor(m.T / 1000);
    if (s !== sec) {
      if (sec >= 0) {
        seconds++;
        let occ = 0;
        for (const q of rows.values()) if (q > 0) occ++;
        const extra = [...changed].filter((r) => !(rows.get(r)! > 0)).length;
        rowSeconds += occ + extra;
        changedRowSeconds += changed.size;
      }
      changed.clear();
      sec = s;
    }
    for (const l of [...m.diffs, ...m.entries]) {
      const k = l.px * 2 + l.side;
      const old = book.get(k) ?? 0;
      if (l.q) book.set(k, l.q);
      else book.delete(k);
      const rk = rowKey(k);
      rows.set(rk, (rows.get(rk) ?? 0) + l.q - old);
      changed.add(rk);
      const n = usd(l.px, l.q);
      if (open.has(k)) {
        if (n < thrUsd / 2) open.delete(k);
        else if (l.q > open.get(k)!) {
          open.set(k, l.q);
          lifeSamples++;
        }
      } else if (n >= thrUsd) {
        open.set(k, l.q);
        lifecycles++;
      }
    }
    if (m.window) {
      for (const k of [...book.keys()]) {
        const px = Math.floor(k / 2);
        if (px < m.window.lo || px > m.window.hi) {
          const rk = rowKey(k);
          rows.set(rk, (rows.get(rk) ?? 0) - book.get(k)!);
          book.delete(k);
          open.delete(k);
        }
      }
    }
  }
  return { seconds, rowSeconds, changedRowSeconds, lifecycles, lifeSamples };
}

async function report(): Promise<number> {
  const from = Date.parse(v.from ?? '');
  const to = Date.parse(v.to ?? '');
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from)
    throw new Error('--from/--to (ISO) angeben');
  const durS = (to - from) / 1000;
  const cfg = parseConfig(process.env).db;
  const sql = connect(cfg, cfg.database, { applicationName: 'orderflow-book-acceptance' });
  const out: Record<string, unknown> = {
    from: new Date(from).toISOString(),
    to: new Date(to).toISOString(),
    durationMin: +(durS / 60).toFixed(1),
  };
  let ok = true;
  const fail = (why: string) => {
    ok = false;
    const f = (out.failures ??= []) as string[];
    f.push(why);
  };
  try {
    const [mk] =
      await sql`SELECT coalesce(shobj_description(oid, 'pg_database') LIKE '%orderflow:production%', false) AS prod FROM pg_database WHERE datname = current_database()`;
    if (v.compress && mk!.prod) throw new Error('--compress verweigert: Produktionsdatenbank');
    if (v.compress) await assertTestDatabase(sql);
    if (!v.compress) await sql`SET default_transaction_read_only = on`;
    const rowTicks = Number(v['row-ticks']);
    const syms: Record<string, unknown> = {};
    const est1s = {
      rowSeconds: 0,
      changedRowSeconds: 0,
      lifecycles: 0,
      lifeSamples: 0,
      seconds: 0,
    };
    for (const name of v.symbols!.split(',')) {
      const spec = getSymbol(name.trim());
      const rowPx = rowTicks * spec.tickRefUnits;
      const agg = {
        msgs: 0,
        chainOk: 0,
        chainOverlap: 0,
        undetectedGaps: 0,
        snapshotsChecked: 0,
        snapshotMismatches: 0,
        restChecked: 0,
        restLevelsCompared: 0,
        restMismatches: 0,
        restUndetected: 0,
        viewErrors: 0,
        minutesCompared: 0,
        minutesEqual: 0,
        minutesDiffer: 0,
        minutesSkipped: 0,
        rowsCompared: 0,
        skipped: {} as Record<string, number>,
        examples: [] as unknown[],
      };
      for (let a = from; a < to; a += 10 * 60_000) {
        const r = await verifyRange(sql, spec.symId, rowPx, a, Math.min(to, a + 10 * 60_000));
        agg.msgs += r.msgs;
        agg.chainOk += r.chainOk;
        agg.chainOverlap += r.chainOverlap;
        agg.undetectedGaps += r.undetectedGaps.length;
        agg.snapshotsChecked += r.snapshotsChecked;
        agg.snapshotMismatches += r.snapshotMismatches.length;
        agg.restChecked += r.restChecked;
        agg.restLevelsCompared += r.restLevelsCompared;
        agg.restMismatches += r.restMismatches.length;
        agg.restUndetected += r.restUndetected;
        agg.minutesCompared += r.minutesCompared;
        agg.minutesEqual += r.minutesEqual;
        agg.minutesDiffer += r.minutesDiffer.length;
        agg.minutesSkipped += r.minutesSkipped;
        agg.rowsCompared += r.rowsCompared;
        for (const [k, n] of Object.entries(r.skippedReasons))
          agg.skipped[k] = (agg.skipped[k] ?? 0) + n;
        for (const x of [...r.undetectedGaps, ...r.snapshotMismatches, ...r.minutesDiffer])
          if (agg.examples.length < 5) agg.examples.push(x);
      }
      if (agg.undetectedGaps) fail(`${name}: ${agg.undetectedGaps} unentdeckte Sequenzlücken`);
      if (agg.snapshotMismatches)
        fail(`${name}: ${agg.snapshotMismatches} Schnappschüsse nicht rekonstruierbar`);
      if (agg.minutesDiffer) fail(`${name}: ${agg.minutesDiffer} Minuten weichen ab`);
      if (agg.minutesCompared < 1) fail(`${name}: keine Minute verglichen`);
      // Selbstprüfungen über Neustarts hinweg aus der DB: jeder REST-Prüfstand ist eine Prüfung,
      // eine Abweichung steht als book-Lücke check_mismatch, ein Fensterstrom-Fehler als window_mismatch
      const [ck] = await sql`
        SELECT (SELECT count(*)::int FROM book_snap WHERE sym_id = ${spec.symId} AND kind = 'rest' AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS rest,
               (SELECT count(*)::int FROM book_gap WHERE sym_id = ${spec.symId} AND reason = 'check_mismatch' AND from_ts >= ${new Date(from)} AND from_ts < ${new Date(to)}) AS failed,
               (SELECT count(*)::int FROM book_gap WHERE sym_id = ${spec.symId} AND reason = 'window_mismatch' AND stream = 'diff' AND from_ts >= ${new Date(from)} AND from_ts < ${new Date(to)}) AS view_err`;
      agg.viewErrors = ck!.view_err as number;
      if (!((ck!.rest as number) >= 1))
        fail(`${name}: keine Selbstprüfung (REST-Prüfstand) im Zeitraum`);
      if (ck!.failed) fail(`${name}: ${ck!.failed as number} Selbstprüfungen mit Abweichung`);
      if (ck!.view_err) fail(`${name}: ${ck!.view_err as number} Fensterstrom-Fehler`);
      if (agg.restMismatches)
        fail(`${name}: ${agg.restMismatches} REST-Prüfstände weichen von der Rekonstruktion ab`);
      if (agg.restChecked < 1) fail(`${name}: kein REST-Prüfstand nachgerechnet`);
      const [st] = await sql`SELECT details FROM book_status WHERE sym_id = ${spec.symId}`;
      const sync = (st?.details as { sync?: Record<string, number> } | undefined)?.sync ?? {};
      const gaps = await loadGaps(sql, spec.symId, from, to);
      const [cnt] = await sql`
        SELECT (SELECT count(*)::int FROM liq_event WHERE sym_id = ${spec.symId} AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS liq,
               (SELECT count(*)::int FROM book_1m WHERE sym_id = ${spec.symId} AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS m1,
               (SELECT count(*)::int FROM book_diff WHERE sym_id = ${spec.symId} AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS blocks,
               (SELECT coalesce(sum(octet_length(data)), 0)::bigint FROM book_diff WHERE sym_id = ${spec.symId} AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS diff_bytes,
               (SELECT coalesce(sum(n_msg), 0)::bigint FROM book_diff WHERE sym_id = ${spec.symId} AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS n_msg,
               (SELECT coalesce(sum(n_lev), 0)::bigint FROM book_diff WHERE sym_id = ${spec.symId} AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS n_lev,
               (SELECT count(*)::int FROM book_snap WHERE sym_id = ${spec.symId} AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS snaps,
               (SELECT coalesce(sum(octet_length(data)), 0)::bigint FROM book_snap WHERE sym_id = ${spec.symId} AND ts >= ${new Date(from)} AND ts < ${new Date(to)}) AS snap_bytes`;
      // Zwischenstufen aus den Diffs (erste 10 min, Speicher)
      const s0 = await snapBefore(sql, spec.symId, from + 60_000);
      let inter = null;
      if (s0) {
        const end = Math.min(to, s0.snap.T + 10 * 60_000);
        const msgs = (await loadBlocks(sql, spec.symId, s0.snap.T, end))
          .flat()
          .filter((m) => m.u > s0.snap.u && m.T < end);
        inter = intermediate(
          msgs,
          s0.snap,
          rowPx,
          spec.priceDecimals,
          spec.qtyDecimals,
          name === 'BTCUSDT' ? 500_000 : 250_000,
        );
        for (const k of Object.keys(est1s) as (keyof typeof est1s)[]) est1s[k] += inter[k];
      }
      void loadSnaps;
      void MinuteAggregator;
      syms[name] = {
        verify: agg,
        selfChecks: {
          restSnapshots: ck!.rest,
          failedGaps: ck!.failed,
          lastProcess: {
            passed: sync.checksPassed,
            failed: sync.checksFailed,
            skipped: sync.checksSkipped,
            learnedLevels: sync.learnedLevels,
          },
        },
        sync: {
          applied: sync.applied,
          duplicates: sync.duplicates,
          gaps: sync.gaps,
          resyncs: sync.resyncs,
          overlapApplied: sync.overlapApplied,
        },
        gaps: gaps.map((g) => ({
          stream: g.stream,
          reason: g.reason,
          from: new Date(g.from).toISOString(),
          to: g.to ? new Date(g.to).toISOString() : null,
        })),
        rows: cnt,
        rates: {
          msgPerS: +(Number(cnt!.n_msg) / durS).toFixed(2),
          levelsPerS: +(Number(cnt!.n_lev) / durS).toFixed(1),
          diffBytesPerS: Math.round(Number(cnt!.diff_bytes) / durS),
          diffMBPerDay: +(((Number(cnt!.diff_bytes) / durS) * 86_400) / 1e6).toFixed(1),
          snapMBPerDay: +(((Number(cnt!.snap_bytes) / durS) * 86_400) / 1e6).toFixed(1),
          book1mRowsPerMin: +((cnt!.m1 as number) / (durS / 60)).toFixed(0),
          liqPerHour: +((cnt!.liq as number) / (durS / 3600)).toFixed(1),
        },
        intermediate: inter,
      };
    }
    out.symbols = syms;
    // Tabellengrößen (Hypertables gesamt, inkl. Index/TOAST) – Probelauf-DB enthält nur diesen Lauf
    const sizes = await sql`
      SELECT hypertable_name AS t, hypertable_size(format('%I', hypertable_name)::regclass)::bigint AS bytes
        FROM timescaledb_information.hypertables WHERE hypertable_name IN ('book_diff', 'book_snap', 'book_1m', 'liq_event')`;
    const sz: Record<string, unknown> = {};
    for (const r of sizes)
      sz[r.t as string] = {
        bytes: Number(r.bytes),
        mbPerDay: +(((Number(r.bytes) / durS) * 86_400) / 1e6).toFixed(1),
      };
    if (v.compress) {
      for (const t of ['book_1m', 'liq_event']) {
        const chunks =
          await sql`SELECT format('%I.%I', chunk_schema, chunk_name) AS c FROM timescaledb_information.chunks WHERE hypertable_name = ${t} AND NOT is_compressed`;
        for (const c of chunks)
          await sql.unsafe('CALL convert_to_columnstore($1::regclass)', [c.c as string]);
        const [cs] =
          await sql`SELECT sum(before_compression_total_bytes)::bigint AS b, sum(after_compression_total_bytes)::bigint AS a FROM chunk_columnstore_stats(${t}::regclass)`;
        const [rows] = await sql.unsafe(`SELECT count(*)::bigint AS n FROM ${t}`);
        sz[`${t}_columnstore`] = {
          before: Number(cs!.b ?? 0),
          after: Number(cs!.a ?? 0),
          bytesPerRow: rows!.n ? +(Number(cs!.a) / Number(rows!.n)).toFixed(2) : null,
          mbPerDay: +(((Number(cs!.a ?? 0) / durS) * 86_400) / 1e6).toFixed(2),
        };
      }
    }
    out.sizes = sz;
    const perDay = (x: number) => (x / durS) * 86_400;
    const bpr =
      (sz.book_1m_columnstore as { bytesPerRow?: number } | undefined)?.bytesPerRow ?? null;
    out.intermediateEstimate = {
      note: 'aus den ersten ≤10 min je Symbol; Bytes/Zeile wie book_1m im Columnstore (gemessen) – Schätzung',
      oneSecondRowsPerDay: Math.round((est1s.rowSeconds / Math.max(1, est1s.seconds)) * 86_400),
      oneSecondChangedOnlyRowsPerDay: Math.round(
        (est1s.changedRowSeconds / Math.max(1, est1s.seconds)) * 86_400,
      ),
      oneSecondMBPerDay: bpr
        ? +(((est1s.rowSeconds / Math.max(1, est1s.seconds)) * 86_400 * bpr) / 1e6).toFixed(0)
        : null,
      oneSecondChangedOnlyMBPerDay: bpr
        ? +(((est1s.changedRowSeconds / Math.max(1, est1s.seconds)) * 86_400 * bpr) / 1e6).toFixed(
            0,
          )
        : null,
      bigLevelLifecyclesPerDay: Math.round(
        (est1s.lifecycles / Math.max(1, est1s.seconds)) * 86_400,
      ),
      bigLevelMaxUpdatesPerDay: Math.round(
        (est1s.lifeSamples / Math.max(1, est1s.seconds)) * 86_400,
      ),
      bigLevelMBPerDayAt48B: +(
        ((est1s.lifecycles / Math.max(1, est1s.seconds)) * 86_400 * 48) /
        1e6
      ).toFixed(2),
    };
    void perDay;
    // Proben des Prozesses
    const smp = v.samples ? readSamples(v.samples) : [];
    if (smp.length) {
      const rss = Math.max(...smp.map((s) => s.rssMb));
      const cpu = smp.filter((s) => s.cpu !== null).map((s) => s.cpu!);
      const q = Math.max(...smp.map((s) => s.queueBytes));
      out.process = {
        samples: smp.length,
        rssMaxMb: rss,
        rssLastMb: smp.at(-1)!.rssMb,
        heapMaxMb: Math.max(...smp.map((s) => s.heapMb)),
        cpuAvgPct: cpu.length ? +(cpu.reduce((a, b) => a + b, 0) / cpu.length).toFixed(1) : null,
        cpuMaxPct: cpu.length ? Math.max(...cpu) : null,
        queueMaxBytes: q,
        unhealthySamples: smp.filter((s) => !s.healthy).length,
        writesPerMin: +(
          (smp.at(-1)!.writes - smp[0]!.writes) /
          ((smp.at(-1)!.t - smp[0]!.t) / 60_000)
        ).toFixed(1),
        depthMsgPerS: +(
          (smp.at(-1)!.depthMsgs - smp[0]!.depthMsgs) /
          ((smp.at(-1)!.t - smp[0]!.t) / 1000)
        ).toFixed(2),
      };
      if (rss >= Number(v['rss-limit-mb'])) fail(`RSS ${rss} MB ≥ ${v['rss-limit-mb']} MB`);
      if (q > 24 * 1024 ** 2) fail(`Schreib-Warteschlange bis ${q} Bytes (> 50 % der Grenze)`);
      const lastPath = `${v.samples!}.last.json`;
      if (existsSync(lastPath)) {
        const h = JSON.parse(readFileSync(lastPath, 'utf8')) as {
          writer: {
            dropped: Record<string, number>;
            errors: number;
            rows: unknown;
            writeMsAvg: number;
            writeMsMax: number;
          };
          rest: unknown;
          depthWs: unknown;
          liqWs: unknown;
        };
        out.lastHealth = { writer: h.writer, rest: h.rest, depthWs: h.depthWs, liqWs: h.liqWs };
        const lost = Object.values(h.writer.dropped).reduce((a, b) => a + b, 0);
        if (lost) fail(`Schreiber hat ${lost} Einträge verworfen`);
      }
    } else fail('keine Prozess-Proben (--samples)');
  } finally {
    await sql.end();
  }
  out.ok = ok;
  console.log(JSON.stringify(out, null, 1));
  return ok ? 0 : 1;
}

const cmd = positionals[0];
(cmd === 'watch' ? watch() : cmd === 'report' ? report() : Promise.resolve(2)).then(
  (c) => {
    if (c === 2) console.error('Verwendung: acceptance.ts watch|report … (siehe Kopf)');
    process.exitCode = c;
  },
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exitCode = 1;
  },
);
