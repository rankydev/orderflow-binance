// Prüf- und Rekonstruktionswerkzeug für die Orderbuch-Daten (nur lesend; OF_DB_* der Verbindung,
// auf dem Server im ops-Container als of_admin, lokal gegen eine Test-DB).
//
//   book-check.ts verify      --symbol BTCUSDT --from 2026-11-29T10:00Z --to 2026-11-29T12:00Z [--window-min 15]
//       Rohdaten → book_1m nachrechnen und vergleichen, Schnappschuss-Probe, Ketten-Probe (Sequenzlücken).
//       Exit 0 nur ohne Abweichung und ohne unentdeckte Lücke.
//   book-check.ts reconstruct --symbol BTCUSDT --at 2026-11-29T10:15:30.250Z [--json]
//       gefenstertes Buch (±Fenster) zum Zeitpunkt t aus dem letzten Schnappschuss + Diffs.
//   book-check.ts sizes
//       Größe der Tabellen (roh/komprimiert) und Zeilen je Symbol und Tag.
import { formatDecimal, getSymbol, parseConfig, SYMBOLS } from '@orderflow/core';
import { connect } from '@orderflow/db';
import { parseArgs } from 'node:util';
import { reconstructAt } from '../replay.ts';
import { loadBlocks, loadGaps, snapBefore, verifyRange } from '../store.ts';

const MIN = 60_000;

function time(s: string | undefined, what: string): number {
  const t = s ? Date.parse(s) : NaN;
  if (!Number.isFinite(t))
    throw new Error(`${what}: Zeitpunkt (ISO, UTC) fehlt oder ungültig: ${s}`);
  return t;
}

async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  const { values: v } = parseArgs({
    args: rest,
    options: {
      symbol: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      at: { type: 'string' },
      'row-ticks': { type: 'string' },
      'window-min': { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const cfg = parseConfig(process.env).db;
  const sql = connect(cfg, cfg.database, { applicationName: 'orderflow-book-check' });
  try {
    await sql`SET default_transaction_read_only = on`;
    if (cmd === 'sizes') {
      const rows = await sql`
        SELECT h.hypertable_name AS t,
               pg_size_pretty(hypertable_size(format('%I', h.hypertable_name)::regclass)) AS total,
               (SELECT pg_size_pretty(sum(before_compression_total_bytes)) FROM chunk_columnstore_stats(format('%I', h.hypertable_name)::regclass)) AS before,
               (SELECT pg_size_pretty(sum(after_compression_total_bytes)) FROM chunk_columnstore_stats(format('%I', h.hypertable_name)::regclass)) AS after
          FROM timescaledb_information.hypertables h
         WHERE h.hypertable_name IN ('book_diff', 'book_snap', 'book_1m', 'liq_event')`;
      for (const r of rows) console.log(JSON.stringify(r));
      const per = await sql`
        SELECT 'book_1m' AS t, sym_id, ts::date AS day, count(*)::int AS n FROM book_1m GROUP BY 2, 3
        UNION ALL SELECT 'book_diff', sym_id, ts::date, count(*)::int FROM book_diff GROUP BY 2, 3
        UNION ALL SELECT 'liq_event', sym_id, ts::date, count(*)::int FROM liq_event GROUP BY 2, 3
        ORDER BY 1, 2, 3`;
      for (const r of per) console.log(JSON.stringify(r));
      return 0;
    }
    if (!v.symbol) throw new Error('--symbol fehlt');
    const spec = getSymbol(v.symbol);
    // Zeilenhöhe: gespeicherte Spalte book_1m.h (sonst --row-ticks bzw. 10 Ticks)
    const [hr] =
      await sql`SELECT h FROM book_1m WHERE sym_id = ${spec.symId} ORDER BY ts DESC LIMIT 1`;
    const rowPx = v['row-ticks']
      ? Number(v['row-ticks']) * spec.tickRefUnits
      : ((hr?.h as number | undefined) ?? 10 * spec.tickRefUnits);
    if (cmd === 'reconstruct') {
      const t = time(v.at, '--at');
      const s = await snapBefore(sql, spec.symId, t);
      if (!s) throw new Error('kein Schnappschuss vor t');
      const gaps = (await loadGaps(sql, spec.symId, s.snap.T, t)).filter(
        (g) => (g.stream === 'book' || g.stream === 'diff') && g.from >= s.snap.T && g.from <= t,
      );
      if (gaps.length)
        throw new Error(
          `zwischen Schnappschuss und t liegt eine Lücke: ${JSON.stringify(gaps[0])}`,
        );
      const msgs = (await loadBlocks(sql, spec.symId, s.snap.T, t + 1)).flat();
      const snap = reconstructAt(s.snap, msgs, t);
      const fmt = (px: number) => formatDecimal(px, spec.priceDecimals);
      const out = {
        symbol: spec.name,
        at: new Date(t).toISOString(),
        stateT: new Date(snap.T).toISOString(),
        u: snap.u,
        fromSnapshot: { kind: s.kind, T: new Date(s.snap.T).toISOString(), u: s.snap.u },
        window: [fmt(snap.window.lo), fmt(snap.window.hi)],
        completeRange: {
          bidsFrom: fmt(Math.min(snap.coverage.bidLo, 2 ** 52)),
          asksTo: fmt(snap.coverage.askHi),
        },
        bids: snap.levels
          .filter((l) => l.side === 1)
          .reverse()
          .map((l) => [fmt(l.px), formatDecimal(l.q, spec.qtyDecimals)]),
        asks: snap.levels
          .filter((l) => l.side === 2)
          .map((l) => [fmt(l.px), formatDecimal(l.q, spec.qtyDecimals)]),
      };
      if (v.json) console.log(JSON.stringify(out));
      else {
        console.log(
          `${out.symbol} @ ${out.at}: Zustand nach u=${out.u} (T ${out.stateT}), aus ${out.fromSnapshot.kind}-Schnappschuss ${out.fromSnapshot.T}`,
        );
        console.log(
          `Fenster ${out.window.join(' … ')}, vollständig: Gebote ab ${out.completeRange.bidsFrom}, Angebote bis ${out.completeRange.asksTo}`,
        );
        console.log(
          `beste Gebote: ${out.bids
            .slice(0, 5)
            .map((x) => x.join('×'))
            .join('  ')}`,
        );
        console.log(
          `beste Angebote: ${out.asks
            .slice(0, 5)
            .map((x) => x.join('×'))
            .join('  ')}`,
        );
        console.log(`${out.bids.length} Gebots-, ${out.asks.length} Angebotsstufen im Fenster`);
      }
      return 0;
    }
    if (cmd === 'verify') {
      const from = time(v.from, '--from');
      const to = time(v.to, '--to');
      const win = Number(v['window-min'] ?? 15) * MIN;
      const tot = {
        symbol: spec.name,
        from: new Date(from).toISOString(),
        to: new Date(to).toISOString(),
        windows: 0,
        msgs: 0,
        aux: 0,
        chainOk: 0,
        chainOverlap: 0,
        undetectedGaps: 0,
        snapshotsChecked: 0,
        snapshotMismatches: 0,
        restChecked: 0,
        restLevelsCompared: 0,
        restMismatches: 0,
        restUndetected: 0,
        restSkipped: 0,
        resets: 0,
        invalidations: 0,
        minutesCompared: 0,
        minutesEqual: 0,
        minutesDiffer: 0,
        minutesSkipped: 0,
        rowsCompared: 0,
        skippedReasons: {} as Record<string, number>,
        examples: [] as unknown[],
      };
      for (let a = from; a < to; a += win) {
        const r = await verifyRange(sql, spec.symId, rowPx, a, Math.min(to, a + win));
        tot.windows++;
        tot.msgs += r.msgs;
        tot.aux += r.aux;
        tot.chainOk += r.chainOk;
        tot.chainOverlap += r.chainOverlap;
        tot.undetectedGaps += r.undetectedGaps.length;
        tot.snapshotsChecked += r.snapshotsChecked;
        tot.snapshotMismatches += r.snapshotMismatches.length;
        tot.restChecked += r.restChecked;
        tot.restLevelsCompared += r.restLevelsCompared;
        tot.restMismatches += r.restMismatches.length;
        tot.restUndetected += r.restUndetected;
        tot.restSkipped += r.restSkipped;
        tot.resets += r.resets;
        tot.invalidations += r.invalidations;
        tot.minutesCompared += r.minutesCompared;
        tot.minutesEqual += r.minutesEqual;
        tot.minutesDiffer += r.minutesDiffer.length;
        tot.minutesSkipped += r.minutesSkipped;
        tot.rowsCompared += r.rowsCompared;
        for (const [k, n] of Object.entries(r.skippedReasons))
          tot.skippedReasons[k] = (tot.skippedReasons[k] ?? 0) + n;
        for (const x of [
          ...r.undetectedGaps,
          ...r.snapshotMismatches,
          ...r.restMismatches,
          ...r.minutesDiffer,
        ])
          if (tot.examples.length < 10) tot.examples.push(x);
      }
      console.log(JSON.stringify(tot, null, 1));
      return tot.undetectedGaps === 0 &&
        tot.snapshotMismatches === 0 &&
        tot.minutesDiffer === 0 &&
        tot.restUndetected === 0
        ? 0
        : 1;
    }
    console.error('Verwendung: book-check.ts verify|reconstruct|sizes … (siehe Kopf der Datei)');
    void SYMBOLS;
    return 2;
  } finally {
    await sql.end();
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
