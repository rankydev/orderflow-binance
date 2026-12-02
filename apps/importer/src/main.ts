// Importer-CLI (KONZEPT §2.1, §4.1, §4.3). Aufruf aus dem Repo-Wurzelverzeichnis:
//   node --env-file-if-exists=.env apps/importer/src/main.ts <befehl> [optionen]
// Befehle:
//   import   --symbol S (--day D | --from D --to D | --month YYYY-MM) [--dry-run | --db]
//            [--prefer auto|daily|monthly] [--no-neighbours] [--out datei.jsonl] [--resume]
//            [--sidecar | --sidecar-dir DIR] [--data-dir DIR] [--quiet] [--backfill | --online] [--force] [--plan] [--verify-db]
//            [--big-floor-n N]   (nur --dry-run: Untergrenze big_order; mit --db gilt symbol.big_floor_n)
//   download --symbol S --kind aggTrades|klines|metrics (--day D | --from D --to D)
//   oi       --symbol S (--day D | --from D --to D) [--db] [--data-dir DIR] [--concurrency N] [--quiet]
//            Open Interest aus futures/um/daily/metrics (Etappe B2a, oi.ts); Standard Probelauf
//   funding  --symbol S (--month YYYY-MM | --from YYYY-MM --to YYYY-MM) [--db] [--data-dir DIR] [--quiet]
//            Funding-Sätze aus futures/um/monthly/fundingRate (Setup-Labor LAB-1, funding.ts); Standard Probelauf
// Standard ist --dry-run (schreibt nichts); --db schreibt in die Datenbank aus OF_DB_* (.env).
import {
  DIGEST_VERSION,
  getSymbol,
  monthDays,
  parseConfig,
  parseDay,
  RULES_VERSION,
  formatDay,
} from '@orderflow/core';
import { appendFileSync, readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { connect } from '@orderflow/db';
import { downloadFile, HttpStatusError } from './download.ts';
import { repairOpenChunks } from './maintenance.ts';
import {
  assembleDay,
  markRef,
  oiDayLine,
  OiDbWriter,
  readMetricsDay,
  type OiDayRead,
  type OiDbResult,
} from './oi.ts';
import type { FileRef } from './files.ts';
import {
  FundingDbWriter,
  fundingMonthLine,
  readFundingMonth,
  type FundingDbResult,
} from './funding.ts';
import { Importer, type DaySummary, type Prefer } from './pipeline.ts';
import { DryRunWriter } from './writer/dryrun.ts';
import { PlanWriter } from './writer/plan.ts';
import { PostgresWriter } from './writer/postgres.ts';
import type { DayWriter } from './writer/types.ts';

const PKG_VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version: string;
  }
).version;

/**
 * Version der Importer-Software (Herkunft in data_day.importer_version). „Fertig" hängt nicht davon
 * ab, sondern von Daten-/Klassen-Digest, Quelldateien und Vortagseingaben (Review N3);
 * semantische Regeländerungen erzwingt RULES_VERSION (geschützt durch einen Pin-Test).
 */
export const IMPORTER_VERSION = `importer@${PKG_VERSION}+rules${RULES_VERSION}`;

export const USAGE = `Verwendung:
  importer import --symbol BTCUSDT (--day YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD | --month YYYY-MM)
                  [--dry-run | --db] [--prefer auto|daily|monthly] [--no-neighbours]
                  [--out ergebnis.jsonl] [--resume] [--sidecar | --sidecar-dir DIR] [--data-dir DIR] [--quiet]
                  [--big-floor-n N (nur --dry-run)]
  importer download --symbol BTCUSDT --kind aggTrades|klines|metrics (--day YYYY-MM-DD | --from … --to …)
  importer oi --symbol BTCUSDT (--day YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD) [--db]
              [--data-dir DIR] [--concurrency 1…8] [--quiet]   (ohne --db: Probelauf, schreibt nichts in die DB)
  importer funding --symbol BTCUSDT (--month YYYY-MM | --from YYYY-MM --to YYYY-MM) [--db]
                   [--data-dir DIR] [--quiet]   (Monatsarchiv fundingRate; ohne --db: Probelauf)
  importer repair-open-chunks [--dry-run] [--lock-timeout-ms 500] [--attempts 30] [--ignore-open-transactions]`;

export class UsageError extends Error {}

export interface ImportArgs {
  symbol: string;
  firstDay: number;
  lastDay: number;
  mode: 'dry-run' | 'db';
  prefer: Prefer;
  neighbours: boolean;
  out?: string;
  resume: boolean;
  sidecar: false | { dir?: string };
  dataDir: string;
  quiet: boolean;
  backfill: boolean;
  /** Fertige Tage trotzdem neu importieren (Resume-Schlüssel ignorieren). */
  force: boolean;
  /** Messoption: Ersatz per DML direkt auf Columnstore-Chunks statt Rowstore-Umweg. */
  directDml: boolean;
  /** Nur anzeigen, was geschrieben/übersprungen/kaskadiert würde (liest die DB, schreibt nichts). */
  plan: boolean;
  /** Nach dem Lauf day_digest_all je Tag gegen data_day.digest prüfen (Review H-e). */
  verifyDb: boolean;
  /** Mehrtägigen historischen DB-Import ohne --backfill ausdrücklich erlauben. */
  online: boolean;
  /** Nur Dry-Run: Untergrenze big_order (ganzzahliges Notional); sonst null (keine big orders). */
  bigFloorN: number | null;
}

function dayRange(v: Record<string, string | boolean | undefined>): [number, number] {
  const day = v.day as string | undefined;
  const from = v.from as string | undefined;
  const to = v.to as string | undefined;
  const month = v.month as string | undefined;
  const given = [
    day !== undefined,
    from !== undefined || to !== undefined,
    month !== undefined,
  ].filter(Boolean);
  if (given.length !== 1)
    throw new UsageError('genau eines von --day, --from/--to, --month angeben');
  if (day) return [parseDay(day), parseDay(day)];
  if (month) return monthDays(month);
  if (!from || !to) throw new UsageError('--from und --to gehören zusammen');
  const a = parseDay(from);
  const b = parseDay(to);
  if (b < a) throw new UsageError('--to liegt vor --from');
  return [a, b];
}

export function parseImportArgs(
  argv: string[],
  env: Record<string, string | undefined>,
): ImportArgs {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      day: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      month: { type: 'string' },
      'dry-run': { type: 'boolean' },
      db: { type: 'boolean' },
      prefer: { type: 'string' },
      'no-neighbours': { type: 'boolean' },
      out: { type: 'string' },
      resume: { type: 'boolean' },
      sidecar: { type: 'boolean' },
      'sidecar-dir': { type: 'string' },
      'data-dir': { type: 'string' },
      quiet: { type: 'boolean' },
      backfill: { type: 'boolean' },
      force: { type: 'boolean' },
      'direct-dml': { type: 'boolean' },
      plan: { type: 'boolean' },
      'verify-db': { type: 'boolean' },
      online: { type: 'boolean' },
      'big-floor-n': { type: 'string' },
    },
    strict: true,
  });
  if (!v.symbol) throw new UsageError('--symbol fehlt');
  getSymbol(v.symbol);
  if (v.backfill && !v.db) throw new UsageError('--backfill nur mit --db');
  if (v.plan && !v.db) throw new UsageError('--plan liest die Datenbank: nur mit --db');
  if (v['verify-db'] && !v.db) throw new UsageError('--verify-db nur mit --db');
  if (v['dry-run'] && v.db) throw new UsageError('--dry-run und --db schließen sich aus');
  // Mit --db ist die Untergrenze Daten (symbol.big_floor_n); eine zweite Quelle wäre widersprüchlich.
  if (v['big-floor-n'] !== undefined && v.db)
    throw new UsageError('--big-floor-n nur mit --dry-run (mit --db gilt symbol.big_floor_n)');
  let bigFloorN: number | null = null;
  if (v['big-floor-n'] !== undefined) {
    bigFloorN = Number(v['big-floor-n']);
    if (!/^[1-9][0-9]*$/.test(v['big-floor-n']) || !Number.isSafeInteger(bigFloorN))
      throw new UsageError('--big-floor-n: positive Ganzzahl (Notional in price_unit·qty_unit)');
  }
  const prefer = (v.prefer ?? 'auto') as Prefer;
  if (!['auto', 'daily', 'monthly'].includes(prefer))
    throw new UsageError('--prefer auto|daily|monthly');
  if (v.resume && !v.db && !v.out) throw new UsageError('--resume braucht --db oder --out');
  const [firstDay, lastDay] = dayRange(v);
  const mode = v.db ? 'db' : 'dry-run';
  const sidecar: ImportArgs['sidecar'] = v['sidecar-dir']
    ? { dir: v['sidecar-dir'] }
    : v.sidecar
      ? {}
      : false;
  const a: ImportArgs = {
    symbol: v.symbol,
    firstDay,
    lastDay,
    mode,
    prefer,
    neighbours: !v['no-neighbours'],
    resume: !!v.resume,
    sidecar,
    dataDir: v['data-dir'] ?? env.OF_DATA_DIR ?? 'data',
    quiet: !!v.quiet,
    backfill: !!v.backfill,
    force: !!v.force,
    directDml: !!v['direct-dml'],
    plan: !!v.plan,
    verifyDb: !!v['verify-db'],
    online: !!v.online,
    bigFloorN,
  };
  if (v.out) a.out = v.out;
  // Review N5: mehrtägige Importe historischer Tage im laufenden Betrieb (ohne --backfill) wandeln
  // je Tag komprimierte Chunks in den Rowstore und sperren dabei Leser; das ist nur bewusst erlaubt.
  const historical = lastDay < Math.floor(Date.now() / 86_400_000) - 3;
  if (mode === 'db' && !a.plan && !a.backfill && !a.online && lastDay > firstDay && historical) {
    throw new UsageError(
      'mehrtägiger historischer Import: --backfill verwenden (oder --online, wenn Leser-Sperren je Tag akzeptabel sind)',
    );
  }
  return a;
}

async function runImport(argv: string[]): Promise<number> {
  const a = parseImportArgs(argv, process.env);
  const spec = getSymbol(a.symbol);
  const base: DayWriter =
    a.mode === 'db'
      ? new PostgresWriter(parseConfig(process.env).db, spec, {
          backfill: a.backfill && !a.plan,
          directDml: a.directDml,
          readOnly: a.plan,
          log: (s) => console.log(s),
        })
      : new DryRunWriter(a.resume ? a.out : undefined, a.bigFloorN);
  const plan = a.plan ? new PlanWriter(base) : null;
  const writer: DayWriter = plan ?? base;
  // Ctrl-C / SIGTERM: Schreiber geordnet schließen (Backfill-Jobs wieder aktivieren, Lock lösen).
  // kill -9/OOM erreicht das nicht; dann repariert der nächste open() die Jobs (Review N1).
  const onSignal = (sig: NodeJS.Signals) => {
    console.error(`${sig}: schließe den Schreiber …`);
    writer.close().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const log = (s: string) => {
    if (!a.quiet) console.log(s);
  };
  const t0 = performance.now();
  await writer.open();
  let summaries: DaySummary[];
  let verifyFailed = false;
  try {
    const imp = new Importer({
      dataDir: a.dataDir,
      spec,
      firstDay: a.firstDay,
      lastDay: a.lastDay,
      prefer: a.prefer,
      neighbours: a.neighbours,
      writer,
      importerVersion: IMPORTER_VERSION,
      sidecar: a.plan ? false : a.sidecar,
      force: a.force,
      log: (s) => {
        log(s);
      },
      // Ergebnis je Tag sofort anhängen (ein Abbruch verliert keine fertigen Tage)
      onSummary: (s) => {
        if (a.out && !a.plan && !s.skipped) appendFileSync(a.out, JSON.stringify(s) + '\n');
      },
    });
    summaries = await imp.run();
    if (a.verifyDb && base instanceof PostgresWriter) {
      const res = await base.verifyDb(a.firstDay, a.lastDay);
      const bad = res.filter((r) => r.stored !== r.actual);
      const byVersion = new Map<string, number>();
      for (const r of res) {
        const k = `v${r.version ?? '–'}`;
        byVersion.set(k, (byVersion.get(k) ?? 0) + 1);
      }
      // Version < DIGEST_VERSION: Digest stimmt in seiner Version, der Tag hat aber keine Order-Daten
      console.log(
        `verify-db: ${res.length} Tage geprüft, ${bad.length} Abweichungen; Digest-Versionen ${[...byVersion].map(([k, n]) => `${k}=${n}`).join(' ')}` +
          ` (v${DIGEST_VERSION} = mit big_order)`,
      );
      for (const b of bad)
        console.log(`verify-db ABWEICHUNG ${b.day}: data_day=${b.stored} Tabellen=${b.actual}`);
      if (bad.length > 0) verifyFailed = true;
    }
  } finally {
    await writer.close();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
  if (plan) {
    for (const s of summaries) {
      console.log(
        `PLAN ${s.symbol} ${s.day}: ${s.decision}${s.reasons.length ? ` (${s.reasons.join(', ')})` : ''}`,
      );
    }
    for (const x of plan.actions) console.log(`PLAN   ${x}`);
  }
  const wall = (performance.now() - t0) / 1000;
  const rows = summaries.reduce((x, s) => x + s.rows, 0);
  const bad = summaries.filter((s) => s.state === 'final_bad');
  const pend = summaries.reduce((x, s) => x + s.counts.edge_pending, 0);
  const rssMb = Math.round(process.resourceUsage().maxRSS / 1024);
  console.log(
    `${a.mode} ${spec.name} ${formatDay(a.firstDay)}…${formatDay(a.lastDay)}: ${summaries.length} Tage, ` +
      `${rows.toLocaleString('en-US')} aggTrades, ${wall.toFixed(1)} s Wandzeit, ` +
      `${Math.round(rows / wall).toLocaleString('en-US')} rows/s, Spitzen-RSS ${rssMb} MB, ` +
      `final_bad=${bad.length}, edge_pending-Minuten=${pend}`,
  );
  return verifyFailed ? 4 : bad.length > 0 ? 3 : 0;
}

async function runDownload(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      kind: { type: 'string' },
      day: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      'data-dir': { type: 'string' },
    },
    strict: true,
  });
  if (!v.symbol) throw new UsageError('--symbol fehlt');
  getSymbol(v.symbol);
  if (v.kind !== 'aggTrades' && v.kind !== 'klines' && v.kind !== 'metrics')
    throw new UsageError('--kind aggTrades|klines|metrics');
  const [a, b] = dayRange(v);
  const dataDir = v['data-dir'] ?? process.env.OF_DATA_DIR ?? 'data';
  for (let d = a; d <= b; d++) {
    const ref: FileRef = {
      kind: v.kind,
      origin: 'daily',
      symbol: v.symbol,
      period: formatDay(d),
    } as FileRef;
    const r = await downloadFile(dataDir, ref, (s) => console.log(s));
    console.log(`${r.skipped ? 'vorhanden' : 'neu'} ${r.path} ${r.sha256}`);
  }
  return 0;
}

/**
 * Open Interest aus dem Archiv (Etappe B2a). Probelauf (Standard): laden, prüfen, parsen, berichten –
 * nichts in die DB. --db: je Tag eine Transaktion (oi.ts). Fehlende Tage (404) und verworfene Dateien
 * werden protokolliert, nicht abgebrochen; Exit 3, wenn eine Datei verworfen wurde.
 */
async function runOi(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      day: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      db: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'data-dir': { type: 'string' },
      concurrency: { type: 'string' },
      quiet: { type: 'boolean' },
    },
    strict: true,
  });
  if (!v.symbol) throw new UsageError('--symbol fehlt');
  const spec = getSymbol(v.symbol);
  if (v.db && v['dry-run']) throw new UsageError('--dry-run und --db schließen sich aus');
  const [a, b] = dayRange(v);
  if (a < parseDay(spec.dataFrom))
    throw new UsageError(`--from vor dem Datenbeginn ${spec.dataFrom} von ${spec.name}`);
  const today = Math.floor(Date.now() / 86_400_000);
  if (b >= today)
    throw new UsageError('--to muss vor heute (UTC) liegen: das Archiv erscheint am Folgetag');
  const conc = v.concurrency === undefined ? 4 : Number(v.concurrency);
  if (!Number.isInteger(conc) || conc < 1 || conc > 8) throw new UsageError('--concurrency 1…8');
  const dataDir = v['data-dir'] ?? process.env.OF_DATA_DIR ?? 'data';
  const log = (s: string) => {
    if (!v.quiet) console.log(s);
  };
  const writer = v.db ? new OiDbWriter(parseConfig(process.env).db, IMPORTER_VERSION) : null;
  const t0 = performance.now();
  await writer?.open(spec);
  const tot = {
    days: 0,
    ok: 0,
    missingDays: [] as string[],
    rejected: [] as string[],
    rows: 0,
    dupIdentical: 0,
    dupConflict: 0,
    invalidRows: 0,
    refAt: 0,
    refShifted: 0,
    carried: 0,
    carryConflict: 0,
    timeRefOther: 0,
    keptSlots: 0,
    missingSlots: 0,
    slotGaps: [] as string[],
    downloaded: 0,
    bytes: 0,
    inserted: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    restDiff: 0,
    restFilled: 0,
  };
  try {
    // Vortagsdatei: liefert bei Zeitbezug 'shifted' den Slot 00:00 des ersten Tages
    let prev: OiDayRead | null = await readMetricsDay(dataDir, spec, a - 1, (s) => log(s));
    for (let d = a; d <= b; d += conc) {
      // Mark-Klines des Stapels samt Vortag vorab (je Datei genau ein Download; readMetricsDay nutzt
      // die Vortagsdatei nur, wenn sie lokal vorliegt). 404 ist hier kein Fehler (meldet readMetricsDay).
      await Promise.all(
        Array.from({ length: Math.min(b, d + conc - 1) - d + 2 }, (_, i) =>
          downloadFile(dataDir, markRef(spec, d - 1 + i), (s) => log(s)).catch((e: unknown) => {
            if (!(e instanceof HttpStatusError && e.status === 404)) throw e;
          }),
        ),
      );
      // Laden/Prüfen parallel, Schreiben in Tagesreihenfolge
      const batch: Promise<OiDayRead>[] = [];
      for (let x = d; x <= Math.min(b, d + conc - 1); x++)
        batch.push(readMetricsDay(dataDir, spec, x, (s) => log(s)));
      for (const r of await Promise.all(batch)) {
        const day = r.status === 'ok' ? assembleDay(r.day, r, prev) : null;
        prev = r;
        let res: OiDbResult | null = null;
        if (writer)
          res = await writer.writeDay(
            spec,
            r,
            day ?? { rows: [], missing: [], carried: 0, carryConflict: 0, keep: [] },
          );
        log(oiDayLine(spec, r, day, res));
        tot.days++;
        tot.bytes += r.bytes;
        if (r.downloaded) tot.downloaded++;
        if (r.status === 'missing') tot.missingDays.push(formatDay(r.day));
        if (r.status === 'rejected') tot.rejected.push(`${formatDay(r.day)}: ${r.note}`);
        if (r.parse && day) {
          tot.ok++;
          tot.rows += day.rows.length;
          tot.dupIdentical += r.parse.dupIdentical;
          tot.dupConflict += r.parse.dupConflict;
          tot.invalidRows += r.parse.invalid.length;
          if (r.timeRef?.ref === 'at') tot.refAt++;
          if (r.timeRef?.ref === 'shifted') tot.refShifted++;
          tot.carried += day.carried;
          tot.carryConflict += day.carryConflict;
          tot.timeRefOther += r.timeRef?.other ?? 0;
          tot.missingSlots += day.missing.length;
          if (day.missing.length) tot.slotGaps.push(`${formatDay(r.day)}:${day.missing.length}`);
        }
        if (res) {
          tot.inserted += res.inserted;
          tot.updated += res.updated;
          tot.deleted += res.deleted;
          tot.unchanged += res.unchanged;
          tot.restDiff += res.restDiff;
          tot.restFilled += res.restFilled;
          tot.keptSlots += res.keptSlots;
          for (const x of res.restDiffSamples)
            console.log(`OI ${spec.name} REST≠Archiv ${x.ts}: REST ${x.rest} Archiv ${x.archive}`);
        }
      }
    }
  } finally {
    await writer?.close();
  }
  const wall = (performance.now() - t0) / 1000;
  console.log(
    `OI-SUMMARY ${JSON.stringify({ mode: v.db ? 'db' : 'dry-run', symbol: spec.name, from: formatDay(a), to: formatDay(b), wallS: Math.round(wall * 10) / 10, rssMb: Math.round(process.resourceUsage().maxRSS / 1024), ...tot })}`,
  );
  return tot.rejected.length ? 3 : 0;
}

/** „YYYY-MM" → laufender Monatsindex (Jahr·12 + Monat − 1). */
function monthIndex(m: string, what: string): number {
  const x = /^(\d{4})-(\d{2})$/.exec(m);
  if (!x || +x[2]! < 1 || +x[2]! > 12)
    throw new UsageError(`${what}: YYYY-MM erwartet, nicht ${m}`);
  return +x[1]! * 12 + +x[2]! - 1;
}
const monthOfIndex = (i: number) =>
  `${Math.floor(i / 12)}-${String((i % 12) + 1).padStart(2, '0')}`;

/**
 * Funding-Sätze aus dem Monatsarchiv (Setup-Labor LAB-1). Probelauf (Standard): laden, prüfen,
 * parsen, berichten – nichts in die DB. --db: je Monat eine Transaktion (funding.ts). Fehlende Monate
 * (404) und verworfene Dateien werden protokolliert, nicht abgebrochen; Exit 3, wenn eine Datei
 * verworfen wurde. Prüft zusätzlich die Übergänge zwischen den Monaten des Laufs.
 */
async function runFunding(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      symbol: { type: 'string' },
      month: { type: 'string' },
      from: { type: 'string' },
      to: { type: 'string' },
      db: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'data-dir': { type: 'string' },
      quiet: { type: 'boolean' },
    },
    strict: true,
  });
  if (!v.symbol) throw new UsageError('--symbol fehlt');
  const spec = getSymbol(v.symbol);
  if (v.db && v['dry-run']) throw new UsageError('--dry-run und --db schließen sich aus');
  if ((v.month === undefined) === (v.from === undefined && v.to === undefined))
    throw new UsageError('genau eines von --month, --from/--to angeben');
  if (v.month === undefined && (!v.from || !v.to))
    throw new UsageError('--from und --to gehören zusammen');
  const a = monthIndex(v.month ?? v.from!, '--month/--from');
  const b = monthIndex(v.month ?? v.to!, '--month/--to');
  if (b < a) throw new UsageError('--to liegt vor --from');
  const now = new Date();
  if (b >= now.getUTCFullYear() * 12 + now.getUTCMonth())
    throw new UsageError(
      '--to muss vor dem laufenden Monat (UTC) liegen: das Monatsarchiv erscheint am Folgemonat',
    );
  const dataDir = v['data-dir'] ?? process.env.OF_DATA_DIR ?? 'data';
  const log = (s: string) => {
    if (!v.quiet) console.log(s);
  };
  const writer = v.db ? new FundingDbWriter(parseConfig(process.env).db, IMPORTER_VERSION) : null;
  const t0 = performance.now();
  await writer?.open(spec);
  const tot = {
    months: 0,
    ok: 0,
    missingMonths: [] as string[],
    rejected: [] as string[],
    rows: 0,
    dupIdentical: 0,
    expNotation: 0,
    missingSettlements: 0,
    gaps: [] as string[],
    intervals: [] as number[],
    downloaded: 0,
    inserted: 0,
    updated: 0,
    deleted: 0,
    unchanged: 0,
    restDiff: 0,
    restSame: 0,
  };
  let prevLast: { month: string; ts: number } | null = null;
  try {
    for (let i = a; i <= b; i++) {
      const r = await readFundingMonth(dataDir, spec, monthOfIndex(i), log);
      let res: FundingDbResult | null = null;
      if (writer) res = await writer.writeMonth(spec, r);
      log(fundingMonthLine(spec, r, res));
      tot.months++;
      if (r.downloaded) tot.downloaded++;
      if (r.status === 'missing') tot.missingMonths.push(r.month);
      if (r.status === 'rejected') tot.rejected.push(`${r.month}: ${r.note}`);
      if (r.parse) {
        tot.ok++;
        tot.rows += r.parse.rows.length;
        tot.dupIdentical += r.parse.dupIdentical;
        tot.expNotation += r.parse.expNotation;
        tot.missingSettlements += r.missing;
        for (const g of r.gaps) tot.gaps.push(`${r.month}: ${g}`);
        for (const x of r.parse.rows)
          if (x.intervalH !== null && !tot.intervals.includes(x.intervalH))
            tot.intervals.push(x.intervalH);
        const first = r.parse.rows[0];
        const last = r.parse.rows[r.parse.rows.length - 1];
        // Übergang zum Vormonat: die Monatsränder prüft monthGaps; hier nur, ob beide Dateien da sind
        if (prevLast && first && prevLast.month !== monthOfIndex(i - 1))
          tot.gaps.push(`${r.month}: Vormonat fehlt oder verworfen`);
        if (last) prevLast = { month: r.month, ts: last.ts };
      }
      if (res) {
        tot.inserted += res.inserted;
        tot.updated += res.updated;
        tot.deleted += res.deleted;
        tot.unchanged += res.unchanged;
        tot.restDiff += res.restDiff;
        tot.restSame += res.restSame;
        if (res.refused) tot.rejected.push(`${r.month}: ${res.refused}`);
        for (const x of res.restDiffSamples)
          console.log(
            `FUNDING ${spec.name} REST≠Archiv ${x.ts}: REST ${x.rest} Archiv ${x.archive}`,
          );
      }
    }
  } finally {
    await writer?.close();
  }
  const wall = (performance.now() - t0) / 1000;
  console.log(
    `FUNDING-SUMMARY ${JSON.stringify({ mode: v.db ? 'db' : 'dry-run', symbol: spec.name, from: monthOfIndex(a), to: monthOfIndex(b), wallS: Math.round(wall * 10) / 10, ...tot })}`,
  );
  return tot.rejected.length ? 3 : 0;
}

/** Offene Chunks aus dem Columnstore zurückholen (Migration 0015, siehe maintenance.ts). */
async function runRepairOpenChunks(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      'dry-run': { type: 'boolean' },
      'lock-timeout-ms': { type: 'string' },
      attempts: { type: 'string' },
      'ignore-open-transactions': { type: 'boolean' },
    },
    strict: true,
  });
  const sql = connect(parseConfig(process.env).db, undefined, {
    applicationName: 'orderflow-repair-open-chunks',
  });
  try {
    const t0 = performance.now();
    const res = await repairOpenChunks(sql, {
      dryRun: !!v['dry-run'],
      lockTimeoutMs: v['lock-timeout-ms'] ? Number(v['lock-timeout-ms']) : undefined,
      attempts: v.attempts ? Number(v.attempts) : undefined,
      ignoreOpenTransactions: !!v['ignore-open-transactions'],
      log: (s) => console.log(s),
    });
    const held = res.reduce((m, r) => Math.max(m, r.convertMs ?? 0), 0);
    console.log(
      `repair-open-chunks: ${res.length} Chunks ${v['dry-run'] ? 'gefunden (dry-run)' : 'in den Rowstore gewandelt'}, längste Sperre ${held} ms, gesamt ${Math.round(performance.now() - t0)} ms`,
    );
    return 0;
  } finally {
    await sql.end();
  }
}

export async function main(argv: string[]): Promise<number> {
  const [cmd, ...rest] = argv;
  try {
    if (cmd === 'import') return await runImport(rest);
    if (cmd === 'download') return await runDownload(rest);
    if (cmd === 'repair-open-chunks') return await runRepairOpenChunks(rest);
    if (cmd === 'oi') return await runOi(rest);
    if (cmd === 'funding') return await runFunding(rest);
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
