// Forschungs-CLI des Setup-Labors (KONZEPT-DAILY-BIAS §5.2, §7.3) – nur auf dem Mac, schreibt nie in
// eine Datenbank. Aufruf aus dem Repo-Wurzelverzeichnis:
//   node --env-file-if-exists=.env apps/research/src/main.ts <befehl> [optionen]
// Befehle:
//   prepare  --symbol S (--day D | --from D --to D) [--out DIR] [--data-dir DIR] [--prefer auto|daily|monthly] [--quiet]
//            Forschungsdateien je Tag aus den Rohdateien (aggTrades + 1m-Klines) über die Importer-Pipeline
//            mit Minutenabgleich; Ablage und Inhalt: writer.ts, day.ts. Standard --out: <OF_DATA_DIR>/research
//   funding  --symbol S --from YYYY-MM --to YYYY-MM [--out DIR] [--data-dir DIR]
//            Funding-Sätze aus dem Monatsarchiv als Datei der Forschungsbasis (funding.ts); lädt fehlende
//            Monatsdateien vom Binance-Archiv nach <data-dir>/raw/binance-vision (≈ 1 kB je Monat)
//   oi       --symbol S --from YYYY-MM-DD --to YYYY-MM-DD [--out DIR] [--data-dir DIR]
//            Open Interest (5 min) aus dem Tagesarchiv `metrics` als Datei der Forschungsbasis (oi.ts, LAB-2b,
//            Kontextfilter oi_price); lädt fehlende metrics- und Mark-Preis-Kline-Dateien vom Binance-Archiv nach
//            <data-dir>/raw/binance-vision (≈ 42 kB je Symbol-Tag), SHA-256 gegen .CHECKSUM
//   tailfill --symbol S --day D [--out DIR] [--data-dir DIR]
//            Wirkung fehlender Tail-Fills: Tagesprofil aus dem trades-Dump gegen die Forschungsdatei
//            (die vorher mit prepare erzeugt sein muss)
//   equality (--db | --export DATEI) [--symbol S] [--days D,D,…] [--out DIR]
//            Gleichheit Forschungsbasis ↔ DB an den Gleichheitstagen (equality.ts): fp_1d_b100 (Volumen je
//            Zeile, VP-Level) und bar_1d; --db liest OF_DB_* (Wegwerf-DB), --export eine Exportdatei der
//            Produktions-DB. Exit 0 = alle gleich, 3 = Abweichung oder fehlender Tag
import { formatDay, getSymbol, parseConfig, parseDay } from '@orderflow/core';
import { connect } from '@orderflow/db';
import { Importer, IMPORTER_VERSION } from '@orderflow/importer';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';
import type { ResearchDay } from './day.ts';
import { prepareFunding } from './funding.ts';
import { prepareOi } from './oi.ts';
import {
  compareDay,
  dbKey,
  EQUALITY_DAYS,
  parseExport,
  readDbDays,
  type DbDay,
} from './equality.ts';
import { compareProfiles, tradesProfile } from './tailfill.ts';
import { defaultDataDir, defaultResearchDir } from './paths.ts';
import { dayFile, ResearchWriter } from './writer.ts';

export const USAGE = `Verwendung:
  research prepare --symbol BTCUSDT (--day YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD)
                   [--out DIR] [--data-dir DIR] [--prefer auto|daily|monthly] [--quiet]
  research funding --symbol BTCUSDT --from YYYY-MM --to YYYY-MM [--out DIR] [--data-dir DIR]
  research oi --symbol BTCUSDT --from YYYY-MM-DD --to YYYY-MM-DD [--out DIR] [--data-dir DIR]
  research tailfill --symbol BTCUSDT --day YYYY-MM-DD [--out DIR] [--data-dir DIR]
  research equality (--db | --export DATEI) [--symbol BTCUSDT] [--days YYYY-MM-DD,…] [--out DIR]`;

export class UsageError extends Error {}

function dirs(v: { out?: string; 'data-dir'?: string }) {
  const dataDir = v['data-dir'] ?? defaultDataDir();
  // Forschungsbasis: --out, sonst zum ausdrücklich genannten --data-dir, sonst der gemeinsame Ort (paths.ts)
  return {
    dataDir,
    out: v.out ?? (v['data-dir'] ? join(v['data-dir'], 'research') : defaultResearchDir()),
  };
}

async function runPrepare(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      day: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      out: { type: 'string' },
      'data-dir': { type: 'string' },
      prefer: { type: 'string' },
      quiet: { type: 'boolean' },
    },
    strict: true,
  });
  if (!v.symbol) throw new UsageError('--symbol fehlt');
  const spec = getSymbol(v.symbol);
  if ((v.day === undefined) === (v.from === undefined && v.to === undefined))
    throw new UsageError('genau eines von --day, --from/--to angeben');
  if (v.day === undefined && (!v.from || !v.to))
    throw new UsageError('--from und --to gehören zusammen');
  const a = parseDay(v.day ?? v.from!);
  const b = parseDay(v.day ?? v.to!);
  if (b < a) throw new UsageError('--to liegt vor --from');
  if (a < parseDay(spec.dataFrom))
    throw new UsageError(`--from vor dem Datenbeginn ${spec.dataFrom}`);
  const prefer = (v.prefer ?? 'auto') as 'auto' | 'daily' | 'monthly';
  if (!['auto', 'daily', 'monthly'].includes(prefer))
    throw new UsageError('--prefer auto|daily|monthly');
  const { dataDir, out } = dirs(v);
  const log = (s: string) => {
    if (!v.quiet || s.startsWith('RESEARCH ')) console.log(s);
  };
  const writer = new ResearchWriter(out, spec, log);
  const t0 = performance.now();
  await writer.open();
  try {
    const imp = new Importer({
      dataDir,
      spec,
      firstDay: a,
      lastDay: b,
      prefer,
      neighbours: true,
      writer,
      importerVersion: IMPORTER_VERSION,
      sidecar: false,
      force: true,
      log: (s) => {
        if (!v.quiet) console.log(s);
      },
    });
    await imp.run();
  } catch (e) {
    const dropped = writer.discard();
    if (dropped.length)
      console.error(`Abbruch: offene Tage nicht geschrieben: ${dropped.join(', ')}`);
    throw e;
  } finally {
    await writer.close();
  }
  const w = writer.written;
  const ex = w.filter((x) => !x.usable);
  const tl = (r: 'A' | 'B') =>
    w
      .filter((x) => x.usable && x.regime === r && x.tailLossPct !== null)
      .sort((p, q) => Math.abs(q.tailLossPct!) - Math.abs(p.tailLossPct!));
  const top = (r: 'A' | 'B') =>
    tl(r)
      .slice(0, 3)
      .map((x) => `${x.day}:${x.tailLossPct!.toFixed(4)}%`);
  console.log(
    `RESEARCH-SUMMARY ${JSON.stringify({
      symbol: spec.name,
      from: formatDay(a),
      to: formatDay(b),
      out,
      days: w.length,
      usable: w.length - ex.length,
      excluded: ex.map((x) => `${x.day}: ${x.excluded.join('; ')}`),
      mismatchDaysA: w.filter((x) => x.regime === 'A' && x.counts.mismatch > 0).length,
      mismatchMinutesA: w
        .filter((x) => x.regime === 'A')
        .reduce((s, x) => s + x.counts.mismatch, 0),
      tailLossTopA: top('A'),
      tailLossOver01PctA: tl('A').filter((x) => x.tailLossPct! > 0.1).length,
      tailLossTopB: top('B'),
      edgePending: w
        .filter((x) => x.edge0Pending || x.edge1439Pending)
        .map((x) => `${x.day}:${x.edge0Pending ? '0' : ''}${x.edge1439Pending ? '1439' : ''}`),
      bytes: w.reduce((s, x) => s + x.bytes, 0),
      wallS: Math.round((performance.now() - t0) / 100) / 10,
      rssMb: Math.round(process.resourceUsage().maxRSS / 1024),
    })}`,
  );
  return 0;
}

export function readResearchDay(out: string, symbol: string, day: string): ResearchDay {
  const path = dayFile(out, symbol, day);
  if (!existsSync(path))
    throw new UsageError(`Forschungsdatei fehlt: ${path} (zuerst research prepare)`);
  return JSON.parse(gunzipSync(readFileSync(path)).toString('utf8')) as ResearchDay;
}

async function runTailfill(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      day: { type: 'string' },
      out: { type: 'string' },
      'data-dir': { type: 'string' },
    },
    strict: true,
  });
  if (!v.symbol || !v.day) throw new UsageError('--symbol und --day angeben');
  const spec = getSymbol(v.symbol);
  const day = parseDay(v.day);
  const { dataDir, out } = dirs(v);
  const d = readResearchDay(out, spec.name, formatDay(day));
  const path = join(
    dataDir,
    'raw/binance-vision/futures/um/daily/trades',
    spec.name,
    `${spec.name}-trades-${formatDay(day)}.zip`,
  );
  if (!existsSync(path)) throw new UsageError(`trades-Dump fehlt: ${path}`);
  const { profile, trades, ids } = await tradesProfile(path, spec, day, d.units.vpRowPx);
  console.log(`TAILFILL ${JSON.stringify(compareProfiles(d, profile, trades, ids))}`);
  return 0;
}

async function runFundingCmd(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      out: { type: 'string' },
      'data-dir': { type: 'string' },
    },
    strict: true,
  });
  if (!v.symbol || !v.from || !v.to) throw new UsageError('--symbol, --from und --to angeben');
  getSymbol(v.symbol);
  const { dataDir, out } = dirs(v);
  const r = await prepareFunding({ symbol: v.symbol, from: v.from, to: v.to, dataDir, out });
  if (!r.written) {
    for (const b of r.bad)
      console.error(`FUNDING ${v.symbol} ${b.month} ${b.status}: ${b.note ?? ''}`);
    console.error('nichts geschrieben: nicht alle Monate gelesen und geprüft');
    return 3;
  }
  const m = r.manifest!;
  console.log(
    `RESEARCH-FUNDING ${JSON.stringify({ symbol: m.symbol, from: m.from, to: m.to, rows: m.rows, intervals: m.intervals, gaps: m.gaps.length, seriesGaps: m.seriesGaps.length, sha256: m.sha256 })}`,
  );
  return m.gaps.length || m.seriesGaps.length ? 3 : 0;
}

async function runOiCmd(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      out: { type: 'string' },
      'data-dir': { type: 'string' },
      quiet: { type: 'boolean' },
    },
    strict: true,
  });
  if (!v.symbol || !v.from || !v.to) throw new UsageError('--symbol, --from und --to angeben');
  getSymbol(v.symbol);
  const { dataDir, out } = dirs(v);
  const t0 = performance.now();
  const r = await prepareOi({
    symbol: v.symbol,
    from: v.from,
    to: v.to,
    dataDir,
    out,
    log: v.quiet ? () => {} : (s) => console.log(s),
  });
  const m = r.manifest;
  console.log(
    `RESEARCH-OI ${JSON.stringify({ symbol: m.symbol, from: m.from, to: m.to, rows: m.rows, missingSlots: m.missingSlots, missingDays: m.missingDays, rejectedDays: m.rejectedDays, sha256: m.sha256, downloadedDays: r.downloaded, seconds: Math.round((performance.now() - t0) / 1000) })}`,
  );
  return m.rejectedDays.length ? 3 : 0;
}

async function runEquality(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      db: { type: 'boolean' },
      export: { type: 'string' },
      symbol: { type: 'string' },
      days: { type: 'string' },
      out: { type: 'string' },
      'data-dir': { type: 'string' },
    },
    strict: true,
  });
  if (!!v.db === !!v.export) throw new UsageError('genau eines von --db, --export angeben');
  const syms = v.symbol ? [getSymbol(v.symbol).name] : Object.keys(EQUALITY_DAYS);
  const only = v.days?.split(',').map((d) => formatDay(parseDay(d.trim())));
  const { out } = dirs(v);
  let dbDays = new Map<string, DbDay>();
  if (v.export) dbDays = parseExport(readFileSync(v.export, 'utf8'));
  else {
    const sql = connect(parseConfig(process.env).db, undefined, {
      applicationName: 'research-equality',
    });
    try {
      for (const s of syms)
        for (const [k, d] of await readDbDays(sql, s, only ?? EQUALITY_DAYS[s]!)) dbDays.set(k, d);
    } finally {
      await sql.end();
    }
  }
  let bad = 0;
  for (const s of syms)
    for (const day of only ?? EQUALITY_DAYS[s]!) {
      const c = compareDay(readResearchDay(out, s, day), dbDays.get(dbKey(s, day)));
      if (!c.equal) bad++;
      console.log(
        `EQUALITY ${c.equal ? 'GLEICH ' : 'ANDERS '} ${s} ${day} Zeilen ${c.rows.research}/${c.rows.db} abweichend ${c.rows.differing} · VP-Level ${JSON.stringify(c.levels.research)}${JSON.stringify(c.levels.research) === JSON.stringify(c.levels.db) ? '' : ` ≠ DB ${JSON.stringify(c.levels.db)}`} · bar_1d ${c.bar}${c.notes.length ? ` · ${c.notes.join(' · ')}` : ''}`,
      );
    }
  console.log(
    `EQUALITY-SUMMARY ${JSON.stringify({ source: v.export ? `export ${v.export}` : 'db', days: syms.reduce((n, s) => n + (only ?? EQUALITY_DAYS[s]!).length, 0), differing: bad })}`,
  );
  return bad ? 3 : 0;
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'equality') return await runEquality(rest);
    if (cmd === 'prepare') return await runPrepare(rest);
    if (cmd === 'tailfill') return await runTailfill(rest);
    if (cmd === 'funding') return await runFundingCmd(rest);
    if (cmd === 'oi') return await runOiCmd(rest);
    console.error(USAGE);
    return 2;
  } catch (e) {
    if (e instanceof UsageError || (e instanceof TypeError && 'code' in e)) {
      console.error(`${e.message}\n\n${USAGE}`);
      return 2;
    }
    throw e;
  }
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      console.error(err instanceof Error ? (err.stack ?? err.message) : err);
      process.exitCode = 1;
    },
  );
}
